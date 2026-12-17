-- Inventory item writes for ChatGPT / MCP (create_inventory_item,
-- update_inventory_item) + item weight & description + draft v2.
--
-- PURELY ADDITIVE: two nullable columns, one new ledger table, new
-- functions. No applied function is redefined — create_operation_draft (v1),
-- create_item_with_historical_import and every operation RPC stay exactly as
-- they are. The application falls back to the v1 draft RPC (legacy shape)
-- while this migration is not applied yet, and the two new MCP tools answer
-- MIGRATION_PENDING instead of writing.
--
-- ── 1. Columns ───────────────────────────────────────────────────────────
-- inventory_items.weight_kg   numeric(7,3) — canonical storage unit is the
--   KILOGRAM (gram precision). There was no weight column before (no
--   migration, type, form or tool ever had one). Pounds are accepted at the
--   edges (MCP input, the item form) and converted: 1 lb = 0.45359237 kg.
-- inventory_items.description text — factual specs / what is included
--   ("HSH, locking tremolo. Gigbag."), separate from free-form notes. Until
--   now create_operation_draft merged a description into notes.
--
-- ── 2. inventory_item_mutations ──────────────────────────────────────────
-- Idempotency ledger for the two item RPCs (same model as operation_drafts:
-- mutation_id + request_hash + saved result; same id + same request ->
-- REPLAY, same id + different request -> MUTATION_ID_REUSED). Written only
-- by the RPCs (transaction-local app.inventory_item_write guard, exactly the
-- app.operation_draft_write mechanism of 20261031000000).
--
-- ── 3. Functions (all SECURITY INVOKER: every write runs under the caller's
-- own RLS, identity only from get_app_user_id(); no function takes a user id)
--   _inventory_item_resolve_brand(jsonb, text)        brand_id | brand_name
--   _inventory_item_check(jsonb, text)                shared field validation
--   _inventory_item_insert(jsonb, text)               normal item, status 'new'
--   _inventory_item_insert_historical(jsonb, text)    REUSES the unchanged
--        create_item_with_historical_import (status owned + one synthetic
--        'in' deal: Historical Purchase / Trade / Import, value in, the
--        given acquisition date, NO cash_flow), then sets weight /
--        description / tags in the same transaction
--   create_inventory_item_v1(jsonb)                   idempotent create
--   update_inventory_item_v1(jsonb)                   idempotent partial update
--   create_operation_draft_v2(jsonb)                  v1 + weight/description
--        on incoming items + outgoing_new_items (historical inserts)
--
-- ── Historical Insert vs drafts ──────────────────────────────────────────
-- A Historical Insert records inventory the user ALREADY OWNS (pre-app) with
-- its own acquisition operation. An incoming draft item is acquired BY the
-- planned operation itself when it is finalized — a historical insert there
-- would record a second acquisition, so incoming items never take one. The
-- app's own model puts historical creation on the GIVING side (the Trade /
-- Sell forms embed the inventory form, with its Historical import box, for
-- outgoing items). create_operation_draft_v2 mirrors that: outgoing_new_items
-- are created as owned historical inventory and become outgoing items of the
-- draft. The draft itself still has no completed-operation effect; a
-- discarded draft keeps them (they are real inventory, created_by_draft is
-- false).

-- ─── 1. Columns ───────────────────────────────────────────────────────────

ALTER TABLE public.inventory_items ADD COLUMN weight_kg numeric(7,3);
ALTER TABLE public.inventory_items ADD COLUMN description text;
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_weight_kg_range CHECK (weight_kg IS NULL OR (weight_kg > 0 AND weight_kg <= 500));
ALTER TABLE public.inventory_items
  ADD CONSTRAINT inventory_items_description_length CHECK (description IS NULL OR length(description) <= 4000);

COMMENT ON COLUMN public.inventory_items.weight_kg IS
  'Item weight in kilograms (canonical unit, gram precision). Pounds are converted at input (1 lb = 0.45359237 kg).';
COMMENT ON COLUMN public.inventory_items.description IS
  'Factual specs / what is included (separate from free-form notes).';

-- ─── 2. Mutation ledger ───────────────────────────────────────────────────

CREATE TABLE public.inventory_item_mutations (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      int         NOT NULL DEFAULT public.get_app_user_id() REFERENCES public.app_users(id),
  mutation_id  uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('CREATE', 'UPDATE')),
  item_id      bigint,
  request_hash text        NOT NULL,
  source       text        NOT NULL CHECK (source IN ('MCP', 'UI')),
  client_label text,
  result       jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_item_mutations_unique UNIQUE (user_id, mutation_id)
);

COMMENT ON TABLE public.inventory_item_mutations IS
  'Idempotency ledger of create_inventory_item_v1 / update_inventory_item_v1 (saved result per mutation_id). '
  'Written only by those RPCs.';

ALTER TABLE public.inventory_item_mutations ENABLE ROW LEVEL SECURITY;
CREATE POLICY "inventory_item_mutations: select own" ON public.inventory_item_mutations FOR SELECT TO authenticated
  USING (user_id = public.get_app_user_id());
CREATE POLICY "inventory_item_mutations: insert own" ON public.inventory_item_mutations FOR INSERT TO authenticated
  WITH CHECK (user_id = public.get_app_user_id());
REVOKE ALL ON public.inventory_item_mutations FROM anon, authenticated;
GRANT SELECT, INSERT ON public.inventory_item_mutations TO authenticated;
GRANT ALL ON public.inventory_item_mutations TO service_role;

CREATE OR REPLACE FUNCTION public.inventory_item_mutations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(current_setting('app.inventory_item_write', true), '') <> 'on' THEN
    RAISE EXCEPTION 'INVENTORY_ITEM_RPC_ONLY: inventory item mutations are recorded only by their RPCs';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_inventory_item_mutations_guard
  BEFORE INSERT ON public.inventory_item_mutations
  FOR EACH ROW EXECUTE FUNCTION public.inventory_item_mutations_guard();

-- ─── 3. Shared item helpers ───────────────────────────────────────────────
-- Item request shape (built by src/lib/inventory/itemFields.ts, which
-- resolves names to ids): { brand_id | brand_name, model, year, color,
-- serial_number, item_subtype_id, condition, purpose_id,
-- estimated_sold_value, weight_kg, description, notes, tag_ids [bigint] }.

-- Brand: an existing id, or a name — an existing brand (case-insensitive) is
-- reused; a name that does not exist yet is created, as the inventory form
-- does on save. (Near-duplicate names are caught before this, in the
-- service, and returned for review.)
CREATE OR REPLACE FUNCTION public._inventory_item_resolve_brand(p_item jsonb, p_label text)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_brand_id bigint := (p_item->>'brand_id')::bigint;
  v_name     text := NULLIF(btrim(p_item->>'brand_name'), '');
BEGIN
  IF v_brand_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.id = v_brand_id) THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: %: brand % not found', p_label, v_brand_id;
    END IF;
    RETURN v_brand_id;
  END IF;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: % needs a brand', p_label;
  END IF;
  SELECT b.id INTO v_brand_id FROM public.brands b WHERE lower(b.name) = lower(v_name) ORDER BY b.id LIMIT 1;
  IF v_brand_id IS NULL THEN
    INSERT INTO public.brands (name) VALUES (v_name) ON CONFLICT (name) DO NOTHING RETURNING id INTO v_brand_id;
    IF v_brand_id IS NULL THEN
      SELECT b.id INTO v_brand_id FROM public.brands b WHERE b.name = v_name;
    END IF;
  END IF;
  RETURN v_brand_id;
END;
$$;

-- Field validation shared by every item write here (the database-side floor;
-- the service applies the inventory form's own rules — required fields,
-- year <= next year — before calling). Only checks keys that are present.
CREATE OR REPLACE FUNCTION public._inventory_item_check(p_item jsonb, p_label text)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_year int;
  v_num  numeric;
BEGIN
  IF p_item ? 'model' AND NULLIF(btrim(p_item->>'model'), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: % needs a model', p_label;
  END IF;
  v_year := (p_item->>'year')::int;
  IF v_year IS NOT NULL AND (v_year < 1900 OR v_year > 2100) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: year must be between 1900 and 2100', p_label;
  END IF;
  v_num := (p_item->>'estimated_sold_value')::numeric;
  IF v_num IS NOT NULL AND (v_num <= 0 OR v_num > 10000000) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: estimated_sold_value must be greater than 0', p_label;
  END IF;
  v_num := (p_item->>'weight_kg')::numeric;
  IF v_num IS NOT NULL AND (v_num <= 0 OR v_num > 500) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: weight must be greater than 0 and at most 500 kg', p_label;
  END IF;
  IF (p_item->>'condition') IS NOT NULL AND (p_item->>'condition') NOT IN ('Mint', 'Excellent', 'Very Good', 'Good', 'Fair') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: condition must be Mint, Excellent, Very Good, Good or Fair', p_label;
  END IF;
  IF (p_item->>'item_subtype_id') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.item_subtypes st WHERE st.id = (p_item->>'item_subtype_id')::bigint AND st.is_active) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: item type not found', p_label;
  END IF;
  IF (p_item->>'purpose_id') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.item_purposes pu WHERE pu.id = (p_item->>'purpose_id')::bigint AND pu.is_active) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: purpose not found', p_label;
  END IF;
  IF length(p_item->>'description') > 4000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: description is too long (max 4000 characters)', p_label;
  END IF;
  IF jsonb_typeof(COALESCE(p_item->'tag_ids', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: tag_ids must be an array', p_label;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(COALESCE(p_item->'tag_ids', '[]'::jsonb)) x
    WHERE NOT EXISTS (SELECT 1 FROM public.inventory_tags t WHERE t.id = (x)::bigint AND t.is_active)) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: tag not found', p_label;
  END IF;
END;
$$;

-- A normal item, exactly as the inventory form creates one: status 'new',
-- no acquisition operation, no cash. Unknown facts stay NULL.
CREATE OR REPLACE FUNCTION public._inventory_item_insert(p_item jsonb, p_label text)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_brand_id bigint;
  v_item_id  bigint;
BEGIN
  IF NULLIF(btrim(p_item->>'model'), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: % needs a model', p_label;
  END IF;
  PERFORM public._inventory_item_check(p_item, p_label);
  v_brand_id := public._inventory_item_resolve_brand(p_item, p_label);

  INSERT INTO public.inventory_items (
    user_id, brand_id, model, year, color, serial_number, item_subtype_id, condition, purpose_id,
    estimated_sold_value, weight_kg, description, notes, status
  ) VALUES (
    public.get_app_user_id(), v_brand_id, btrim(p_item->>'model'), (p_item->>'year')::int, NULLIF(btrim(p_item->>'color'), ''),
    NULLIF(btrim(p_item->>'serial_number'), ''), (p_item->>'item_subtype_id')::bigint, p_item->>'condition',
    (p_item->>'purpose_id')::bigint, (p_item->>'estimated_sold_value')::numeric, (p_item->>'weight_kg')::numeric,
    NULLIF(btrim(p_item->>'description'), ''), NULLIF(btrim(p_item->>'notes'), ''), 'new'
  ) RETURNING id INTO v_item_id;

  INSERT INTO public.inventory_item_tags (item_id, tag_id)
  SELECT v_item_id, t.id FROM public.inventory_tags t
  WHERE t.is_active AND t.id IN (SELECT (x)::bigint FROM jsonb_array_elements_text(COALESCE(p_item->'tag_ids', '[]'::jsonb)) x)
  ON CONFLICT DO NOTHING;

  RETURN v_item_id;
END;
$$;

-- A Historical Insert: the UNCHANGED create_item_with_historical_import does
-- the item (status owned) + its one synthetic acquisition deal (deal_date =
-- the given acquisition date, deal_type by method, deal_items 'in' with the
-- value in, cash 0, no cash_flow) — then weight / description / tags, in the
-- caller's transaction. p_hist: { acquisition_date, value_in, method }.
CREATE OR REPLACE FUNCTION public._inventory_item_insert_historical(p_item jsonb, p_hist jsonb, p_label text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_brand_id bigint;
  v_r        jsonb;
  v_item_id  bigint;
  v_date     date;
  v_value    numeric;
  v_method   text := COALESCE(NULLIF(p_hist->>'method', ''), 'unknown');
BEGIN
  IF p_hist IS NULL OR jsonb_typeof(p_hist) <> 'object' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: historical insert details are required', p_label;
  END IF;
  IF NULLIF(btrim(p_item->>'model'), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: % needs a model', p_label;
  END IF;
  v_date := (p_hist->>'acquisition_date')::date;
  v_value := (p_hist->>'value_in')::numeric;
  IF v_date IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: acquisition_date is required for a Historical Insert', p_label;
  END IF;
  IF v_value IS NULL OR v_value <= 0 OR v_value > 10000000 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: %: value_in must be greater than 0 for a Historical Insert', p_label;
  END IF;
  PERFORM public._inventory_item_check(p_item, p_label);
  v_brand_id := public._inventory_item_resolve_brand(p_item, p_label);

  v_r := public.create_item_with_historical_import(
    p_brand_id             => v_brand_id,
    p_item_subtype_id      => (p_item->>'item_subtype_id')::bigint,
    p_model                => btrim(p_item->>'model'),
    p_serial_number        => NULLIF(btrim(p_item->>'serial_number'), ''),
    p_year                 => (p_item->>'year')::int,
    p_color                => NULLIF(btrim(p_item->>'color'), ''),
    p_condition            => p_item->>'condition',
    p_collection_type      => NULL,
    p_estimated_sold_value => (p_item->>'estimated_sold_value')::numeric,
    p_notes                => NULLIF(btrim(p_item->>'notes'), ''),
    p_acquisition_date     => v_date,
    p_value_in             => v_value,
    p_purpose_id           => (p_item->>'purpose_id')::bigint,
    p_historical_acquisition_method => v_method
  );
  v_item_id := (v_r->>'item_id')::bigint;

  UPDATE public.inventory_items
  SET weight_kg = (p_item->>'weight_kg')::numeric, description = NULLIF(btrim(p_item->>'description'), '')
  WHERE id = v_item_id AND user_id = public.get_app_user_id();

  INSERT INTO public.inventory_item_tags (item_id, tag_id)
  SELECT v_item_id, t.id FROM public.inventory_tags t
  WHERE t.is_active AND t.id IN (SELECT (x)::bigint FROM jsonb_array_elements_text(COALESCE(p_item->'tag_ids', '[]'::jsonb)) x)
  ON CONFLICT DO NOTHING;

  RETURN jsonb_build_object('item_id', v_item_id, 'deal_id', (v_r->>'deal_id')::bigint,
    'acquisition_date', v_date, 'value_in', v_value, 'method', v_method,
    'deal_type', CASE v_method WHEN 'purchase' THEN 'Historical Purchase' WHEN 'trade' THEN 'Historical Trade' ELSE 'Historical Import' END);
END;
$$;

-- ─── 4. create_inventory_item_v1 ─────────────────────────────────────────
-- p_request: mutation_id, request_hash, source 'MCP'|'UI', client_label,
--   item {…item request shape…}, historical null | { acquisition_date,
--   value_in, method 'purchase'|'trade'|'unknown' }.
-- One transaction: the item (+ its historical acquisition deal) + tags +
-- the ledger row, or nothing.

CREATE OR REPLACE FUNCTION public.create_inventory_item_v1(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid      int := public.get_app_user_id();
  v_mutation uuid;
  v_existing record;
  v_item     jsonb := p_request->'item';
  v_hist     jsonb := NULLIF(p_request->'historical', 'null'::jsonb);
  v_item_id  bigint;
  v_h        jsonb;
  v_result   jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED';
  END IF;
  BEGIN
    v_mutation := (p_request->>'mutation_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id must be a UUID';
  END;
  IF v_mutation IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id is required';
  END IF;
  IF NULLIF(p_request->>'request_hash', '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: request_hash is required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('inventory-item:' || v_uid::text || ':' || v_mutation::text, 0));
  SELECT m.kind, m.item_id, m.request_hash, m.result INTO v_existing
  FROM public.inventory_item_mutations m WHERE m.user_id = v_uid AND m.mutation_id = v_mutation;
  IF FOUND THEN
    IF v_existing.kind <> 'CREATE' OR v_existing.request_hash IS DISTINCT FROM (p_request->>'request_hash') THEN
      RAISE EXCEPTION 'MUTATION_ID_REUSED: this mutation_id was already used for a different request';
    END IF;
    RETURN v_existing.result || jsonb_build_object('status', 'REPLAY');
  END IF;

  IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: item is required';
  END IF;

  IF v_hist IS NULL THEN
    v_item_id := public._inventory_item_insert(v_item, 'item');
    v_result := jsonb_build_object('item_id', v_item_id, 'historical', NULL);
  ELSE
    v_h := public._inventory_item_insert_historical(v_item, v_hist, 'item');
    v_item_id := (v_h->>'item_id')::bigint;
    v_result := jsonb_build_object('item_id', v_item_id, 'historical', v_h);
  END IF;

  PERFORM set_config('app.inventory_item_write', 'on', true);
  INSERT INTO public.inventory_item_mutations (user_id, mutation_id, kind, item_id, request_hash, source, client_label, result)
  VALUES (v_uid, v_mutation, 'CREATE', v_item_id, p_request->>'request_hash',
          CASE WHEN p_request->>'source' = 'UI' THEN 'UI' ELSE 'MCP' END, NULLIF(p_request->>'client_label', ''), v_result);
  PERFORM set_config('app.inventory_item_write', '', true);

  RETURN v_result || jsonb_build_object('status', 'OK');
END;
$$;

-- ─── 5. update_inventory_item_v1 ─────────────────────────────────────────
-- p_request: mutation_id, request_hash, source, client_label, item_id,
--   expected { column: value-as-read } — every column the update touches,
--     as the service read it; any difference -> CONCURRENT_UPDATE (nothing
--     written; the service re-reads and decides again),
--   set { column: new value (JSON null clears) } — only these columns
--     change; allowed: brand_id | brand_name, model, year, color,
--     serial_number, item_subtype_id, condition, purpose_id,
--     estimated_sold_value, weight_kg, description, notes,
--   tags_add [tag id], tags_remove [tag id].
-- status, sold_date, acquisition / value in, cost basis, deals, cash,
-- listings and leads are NOT columns this function can touch.

CREATE OR REPLACE FUNCTION public.update_inventory_item_v1(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid      int := public.get_app_user_id();
  v_mutation uuid;
  v_existing record;
  v_item_id  bigint := (p_request->>'item_id')::bigint;
  v_set      jsonb := COALESCE(p_request->'set', '{}'::jsonb);
  v_expected jsonb := COALESCE(p_request->'expected', '{}'::jsonb);
  v_add      bigint[];
  v_remove   bigint[];
  v_row      jsonb;
  v_key      text;
  v_brand_id bigint;
  v_allowed  text[] := ARRAY['brand_id', 'brand_name', 'model', 'year', 'color', 'serial_number', 'item_subtype_id', 'condition',
                             'purpose_id', 'estimated_sold_value', 'weight_kg', 'description', 'notes'];
  v_added    bigint[];
  v_removed  bigint[];
  v_changed  text[];
  v_result   jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED';
  END IF;
  BEGIN
    v_mutation := (p_request->>'mutation_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id must be a UUID';
  END;
  IF v_mutation IS NULL OR NULLIF(p_request->>'request_hash', '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id and request_hash are required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('inventory-item:' || v_uid::text || ':' || v_mutation::text, 0));
  SELECT m.kind, m.item_id, m.request_hash, m.result INTO v_existing
  FROM public.inventory_item_mutations m WHERE m.user_id = v_uid AND m.mutation_id = v_mutation;
  IF FOUND THEN
    IF v_existing.kind <> 'UPDATE' OR v_existing.request_hash IS DISTINCT FROM (p_request->>'request_hash') THEN
      RAISE EXCEPTION 'MUTATION_ID_REUSED: this mutation_id was already used for a different request';
    END IF;
    RETURN v_existing.result || jsonb_build_object('status', 'REPLAY');
  END IF;

  IF jsonb_typeof(v_set) <> 'object' OR jsonb_typeof(v_expected) <> 'object' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: set and expected must be objects';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(v_set) LOOP
    IF NOT (v_key = ANY (v_allowed)) THEN
      RAISE EXCEPTION 'PROTECTED_FIELD: % cannot be changed here', v_key;
    END IF;
  END LOOP;
  IF v_set ? 'brand_id' AND v_set ? 'brand_name' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: give brand_id or brand_name, not both';
  END IF;
  IF (v_set ? 'brand_id' AND v_set->'brand_id' = 'null'::jsonb) OR (v_set ? 'brand_name' AND NULLIF(btrim(v_set->>'brand_name'), '') IS NULL) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: brand cannot be cleared';
  END IF;
  IF v_set ? 'model' AND NULLIF(btrim(v_set->>'model'), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: model cannot be cleared';
  END IF;
  v_add := ARRAY(SELECT (x)::bigint FROM jsonb_array_elements_text(COALESCE(p_request->'tags_add', '[]'::jsonb)) x);
  v_remove := ARRAY(SELECT (x)::bigint FROM jsonb_array_elements_text(COALESCE(p_request->'tags_remove', '[]'::jsonb)) x);
  IF v_add && v_remove THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a tag cannot be added and removed at once';
  END IF;
  PERFORM public._inventory_item_check(v_set || jsonb_build_object('tag_ids', to_jsonb(v_add)), 'item');

  -- Own item only (RLS + explicit owner), locked for the compare-and-set.
  SELECT to_jsonb(i) INTO v_row FROM public.inventory_items i WHERE i.id = v_item_id AND i.user_id = v_uid FOR UPDATE;
  IF v_row IS NULL THEN
    RAISE EXCEPTION 'ITEM_NOT_FOUND: item %', v_item_id;
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(v_expected) LOOP
    IF (v_row->v_key) IS DISTINCT FROM (v_expected->v_key) THEN
      RAISE EXCEPTION 'CONCURRENT_UPDATE: % changed since it was read', v_key;
    END IF;
  END LOOP;

  IF v_set ? 'brand_id' OR v_set ? 'brand_name' THEN
    v_brand_id := public._inventory_item_resolve_brand(v_set, 'item');
  END IF;

  UPDATE public.inventory_items i SET
    brand_id             = COALESCE(v_brand_id, i.brand_id),
    model                = CASE WHEN v_set ? 'model' THEN btrim(v_set->>'model') ELSE i.model END,
    year                 = CASE WHEN v_set ? 'year' THEN (v_set->>'year')::int ELSE i.year END,
    color                = CASE WHEN v_set ? 'color' THEN NULLIF(btrim(v_set->>'color'), '') ELSE i.color END,
    serial_number        = CASE WHEN v_set ? 'serial_number' THEN NULLIF(btrim(v_set->>'serial_number'), '') ELSE i.serial_number END,
    item_subtype_id      = CASE WHEN v_set ? 'item_subtype_id' THEN (v_set->>'item_subtype_id')::bigint ELSE i.item_subtype_id END,
    condition            = CASE WHEN v_set ? 'condition' THEN v_set->>'condition' ELSE i.condition END,
    purpose_id           = CASE WHEN v_set ? 'purpose_id' THEN (v_set->>'purpose_id')::bigint ELSE i.purpose_id END,
    estimated_sold_value = CASE WHEN v_set ? 'estimated_sold_value' THEN (v_set->>'estimated_sold_value')::numeric ELSE i.estimated_sold_value END,
    weight_kg            = CASE WHEN v_set ? 'weight_kg' THEN (v_set->>'weight_kg')::numeric ELSE i.weight_kg END,
    description          = CASE WHEN v_set ? 'description' THEN NULLIF(btrim(v_set->>'description'), '') ELSE i.description END,
    notes                = CASE WHEN v_set ? 'notes' THEN NULLIF(btrim(v_set->>'notes'), '') ELSE i.notes END,
    updated_at           = CASE WHEN v_set = '{}'::jsonb THEN i.updated_at ELSE now() END
  WHERE i.id = v_item_id AND i.user_id = v_uid;

  WITH d AS (
    DELETE FROM public.inventory_item_tags t WHERE t.item_id = v_item_id AND t.tag_id = ANY (v_remove) RETURNING t.tag_id
  ) SELECT COALESCE(array_agg(tag_id ORDER BY tag_id), '{}') INTO v_removed FROM d;
  WITH a AS (
    INSERT INTO public.inventory_item_tags (item_id, tag_id)
    SELECT v_item_id, t.id FROM public.inventory_tags t WHERE t.is_active AND t.id = ANY (v_add)
    ON CONFLICT DO NOTHING RETURNING tag_id
  ) SELECT COALESCE(array_agg(tag_id ORDER BY tag_id), '{}') INTO v_added FROM a;

  SELECT COALESCE(array_agg(k ORDER BY k), '{}') INTO v_changed
  FROM (SELECT CASE WHEN k = 'brand_name' THEN 'brand_id' ELSE k END AS k FROM jsonb_object_keys(v_set) k) s;

  v_result := jsonb_build_object('item_id', v_item_id, 'changed_fields', to_jsonb(v_changed),
    'tags_added', to_jsonb(v_added), 'tags_removed', to_jsonb(v_removed),
    'before', (SELECT COALESCE(jsonb_object_agg(k, v_row->k), '{}'::jsonb) FROM unnest(v_changed) k));

  PERFORM set_config('app.inventory_item_write', 'on', true);
  INSERT INTO public.inventory_item_mutations (user_id, mutation_id, kind, item_id, request_hash, source, client_label, result)
  VALUES (v_uid, v_mutation, 'UPDATE', v_item_id, p_request->>'request_hash',
          CASE WHEN p_request->>'source' = 'UI' THEN 'UI' ELSE 'MCP' END, NULLIF(p_request->>'client_label', ''), v_result);
  PERFORM set_config('app.inventory_item_write', '', true);

  RETURN v_result || jsonb_build_object('status', 'OK');
END;
$$;

-- ─── 6. create_operation_draft_v2 ────────────────────────────────────────
-- create_operation_draft (v1, 20261031000000) unchanged in every rule, plus:
--   incoming_items[] use _inventory_item_insert (status 'new' — adds
--     weight_kg / description; same validation);
--   outgoing_new_items [{ item {…}, historical {…} }] — items the user GIVES
--     that are not in GT yet: created first as owned historical inventory
--     (_inventory_item_insert_historical), then outgoing items of the draft
--     like any outgoing_item_ids entry (created_by_draft false).
-- Same idempotency (the operation_drafts mutation id, shared with v1).

CREATE OR REPLACE FUNCTION public.create_operation_draft_v2(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid       int := public.get_app_user_id();
  v_mutation  uuid;
  v_type      text := p_request->>'operation_type';
  v_out       bigint[];
  v_in        jsonb := COALESCE(p_request->'incoming_items', '[]'::jsonb);
  v_new_out   jsonb := COALESCE(p_request->'outgoing_new_items', '[]'::jsonb);
  v_paid      numeric := COALESCE((p_request->>'cash_paid')::numeric, 0);
  v_received  numeric := COALESCE((p_request->>'cash_received')::numeric, 0);
  v_channel   bigint := (p_request->>'deal_channel_id')::bigint;
  v_lead_id   bigint := (p_request->>'lead_id')::bigint;
  v_existing  record;
  v_draft_id  bigint;
  v_item      jsonb;
  v_item_id   bigint;
  v_status    text;
  v_in_ids    bigint[] := '{}';
  v_new_ids   bigint[] := '{}';
  v_hist      jsonb := '[]'::jsonb;
  v_h         jsonb;
  v_pos       int := 0;
  v_result    jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'NOT_AUTHENTICATED';
  END IF;
  BEGIN
    v_mutation := (p_request->>'mutation_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id must be a UUID';
  END;
  IF v_mutation IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: mutation_id is required';
  END IF;

  -- Same lock key as v1: a mutation id is serialized across both versions.
  PERFORM pg_advisory_xact_lock(hashtextextended('operation-draft:' || v_uid::text || ':' || v_mutation::text, 0));
  SELECT d.id, d.request_hash, d.result INTO v_existing
  FROM public.operation_drafts d WHERE d.user_id = v_uid AND d.mutation_id = v_mutation;
  IF FOUND THEN
    IF v_existing.request_hash IS DISTINCT FROM (p_request->>'request_hash') THEN
      RAISE EXCEPTION 'MUTATION_ID_REUSED: this mutation_id already created draft % from a different request', v_existing.id;
    END IF;
    RETURN v_existing.result || jsonb_build_object('status', 'REPLAY');
  END IF;

  IF v_type IS NULL OR v_type NOT IN ('BUY', 'SELL', 'TRADE') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: operation_type must be BUY, SELL or TRADE';
  END IF;
  IF jsonb_typeof(v_in) <> 'array' OR jsonb_typeof(v_new_out) <> 'array'
     OR jsonb_typeof(COALESCE(p_request->'outgoing_item_ids', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: outgoing_item_ids, outgoing_new_items and incoming_items must be arrays';
  END IF;
  v_out := ARRAY(SELECT (x)::bigint FROM jsonb_array_elements_text(COALESCE(p_request->'outgoing_item_ids', '[]'::jsonb)) x);
  IF cardinality(v_out) <> (SELECT count(DISTINCT x) FROM unnest(v_out) x) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: an outgoing item is listed twice';
  END IF;
  IF cardinality(v_out) + jsonb_array_length(v_new_out) > 20 OR jsonb_array_length(v_in) > 20 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: at most 20 outgoing and 20 incoming items';
  END IF;
  IF v_type = 'BUY' AND (cardinality(v_out) + jsonb_array_length(v_new_out) > 0 OR jsonb_array_length(v_in) = 0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a Buy draft needs at least one incoming item and no outgoing items';
  END IF;
  IF v_type = 'SELL' AND (jsonb_array_length(v_in) > 0 OR cardinality(v_out) + jsonb_array_length(v_new_out) = 0) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a Sell draft needs at least one outgoing item and no incoming items';
  END IF;
  IF v_type = 'TRADE' AND cardinality(v_out) + jsonb_array_length(v_new_out) + jsonb_array_length(v_in) = 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: a Trade draft needs at least one item';
  END IF;
  PERFORM public._operation_draft_check_cash(v_type, v_paid, v_received);
  IF v_channel IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.deal_channels dc WHERE dc.id = v_channel) THEN
    RAISE EXCEPTION 'INVALID_CHANNEL: channel % not found', v_channel;
  END IF;

  -- Existing outgoing items: the caller's own, currently owned / listed.
  FOREACH v_item_id IN ARRAY v_out LOOP
    SELECT i.status INTO v_status FROM public.inventory_items i WHERE i.id = v_item_id AND i.user_id = v_uid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ITEM_NOT_FOUND: item %', v_item_id;
    END IF;
    IF v_status NOT IN ('owned', 'listed') THEN
      RAISE EXCEPTION 'ITEM_NOT_AVAILABLE: item % is %, not owned or listed', v_item_id, v_status;
    END IF;
  END LOOP;

  -- The lead must be on an EXISTING outgoing item (a just-created historical
  -- item has no leads).
  PERFORM public._operation_draft_check_lead(v_uid, v_lead_id, v_out);

  -- Outgoing items not in GT yet: owned historical inventory (one synthetic
  -- acquisition each, no cash), then outgoing like the rest.
  v_pos := 0;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_new_out) LOOP
    v_pos := v_pos + 1;
    v_h := public._inventory_item_insert_historical(v_item->'item', v_item->'historical', 'outgoing new item ' || v_pos);
    v_new_ids := v_new_ids || (v_h->>'item_id')::bigint;
    v_hist := v_hist || v_h;
  END LOOP;
  v_out := v_out || v_new_ids;

  PERFORM set_config('app.operation_draft_write', 'on', true);

  INSERT INTO public.operation_drafts (
    user_id, operation_type, proposed_date, deal_channel_id, contact_name, lead_id, cash_paid, cash_received,
    notes, source, client_label, mutation_id, request_hash
  ) VALUES (
    v_uid, v_type, (p_request->>'proposed_date')::date, v_channel, NULLIF(btrim(p_request->>'contact_name'), ''), v_lead_id,
    v_paid, v_received, NULLIF(btrim(p_request->>'notes'), ''),
    CASE WHEN p_request->>'source' = 'UI' THEN 'UI' ELSE 'MCP' END, NULLIF(p_request->>'client_label', ''),
    v_mutation, p_request->>'request_hash'
  ) RETURNING id INTO v_draft_id;

  v_pos := 0;
  FOREACH v_item_id IN ARRAY v_out LOOP
    INSERT INTO public.operation_draft_items (draft_id, user_id, item_id, direction, created_by_draft, position)
    VALUES (v_draft_id, v_uid, v_item_id, 'out', false, v_pos);
    v_pos := v_pos + 1;
  END LOOP;

  -- Incoming: new inventory items with the existing status 'new'.
  v_pos := 0;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_in) LOOP
    v_pos := v_pos + 1;
    v_item_id := public._inventory_item_insert(v_item, 'incoming item ' || v_pos);
    INSERT INTO public.operation_draft_items (draft_id, user_id, item_id, direction, created_by_draft, position)
    VALUES (v_draft_id, v_uid, v_item_id, 'in', true, v_pos - 1);
    v_in_ids := v_in_ids || v_item_id;
  END LOOP;

  v_result := jsonb_build_object(
    'draft_id', v_draft_id, 'operation_type', v_type, 'outgoing_item_ids', to_jsonb(v_out),
    'incoming_item_ids', to_jsonb(v_in_ids), 'lead_id', v_lead_id,
    'created_outgoing_item_ids', to_jsonb(v_new_ids), 'historical_inserts', v_hist);
  UPDATE public.operation_drafts SET result = v_result WHERE id = v_draft_id;
  PERFORM set_config('app.operation_draft_write', '', true);

  RETURN v_result || jsonb_build_object('status', 'OK');
END;
$$;

-- ─── 7. Grants ────────────────────────────────────────────────────────────
-- INVOKER functions: they can do nothing the caller's own RLS does not allow.

REVOKE ALL ON FUNCTION public._inventory_item_resolve_brand(jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._inventory_item_check(jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._inventory_item_insert(jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._inventory_item_insert_historical(jsonb, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_inventory_item_v1(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_inventory_item_v1(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_operation_draft_v2(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.inventory_item_mutations_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._inventory_item_resolve_brand(jsonb, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._inventory_item_check(jsonb, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._inventory_item_insert(jsonb, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._inventory_item_insert_historical(jsonb, jsonb, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_inventory_item_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_inventory_item_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_operation_draft_v2(jsonb) TO authenticated, service_role;
