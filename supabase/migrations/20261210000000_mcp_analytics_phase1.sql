-- MCP analytics phase 1 — expose existing deterministic Business Coach
-- analytics to the MCP read path (ChatGPT reasoning), with NO new analytics
-- semantics. Purely additive: no applied function is redefined, no table is
-- created, and Business Coach (runAnalytics -> build_analytics_snapshot_v2_13,
-- advice generation, Listing Advice) is completely untouched.
--
-- Contents
--   1. _correct_hybrid_recent_reason_codes_v2_2(jsonb)
--        The v2.2 Hybrid reason-code correction, extracted VERBATIM from
--        build_analytics_snapshot_v2_2's inline expression into a reusable
--        pure JSON function. build_analytics_snapshot_v2_2 itself is not
--        changed (it keeps its own inline copy).
--   2. _build_open_inventory_decision_evidence_v2_12(int)
--        Open Inventory Decision Support with its EFFECTIVE current
--        semantics: _build_open_inventory_decision_support_snapshot_v2 (v2.1)
--        -> v2.2 correction -> v2.12 Hybrid comparable-DOM enrichment
--        (_enrich_hybrid_comparable_dom_signals_v2_12, reused as-is). This is
--        exactly target_user_open_inventory_evidence as every snapshot from
--        v2.12 through v2.13 carries it — without running the 13-layer
--        snapshot chain (and without v2.0's unrelated Purpose Overview).
--        scripts/test-mcp-analytics-phase1.ts asserts byte-equality against
--        build_analytics_snapshot_v2_13's own section.
--   3. build_listing_evidence_v1_1(int, boolean)
--        Listing Evidence v1.0's body VERBATIM (20261012000001), with ONE
--        source change — liquidity_context is read from (2) instead of
--        build_analytics_snapshot_v2_1 (liquidity_cohort is never touched by
--        the v2.2/v2.12 corrections, so liquidity_context is unchanged) —
--        plus, only when p_include_decision_evidence, the corrected OIDS
--        object as top-level open_inventory_decision_evidence. OIDS is
--        computed ONCE per call either way (Listing Evidence already needed
--        it for liquidity_context). schema_version '1.1'. v1.0 is untouched
--        and still serves /api/listing-analysis-export, /listings and
--        get_lead_activity's item set.
--   4. _build_performance_findings_evidence_v2_13(int)
--        The four TARGET-USER snapshot sections the seven realized-
--        performance Insights rules read (acquisition, inventory
--        segmentation, deal channel, listing channel), from their own
--        builders (v2.3/v2.4/v2.5/v2.6) plus v2.11's per-platform timing
--        merge for the target side (copied verbatim from
--        build_analytics_snapshot_v2_11). Byte-equality with
--        build_analytics_snapshot_v2_13's sections is asserted by the test.
--   5. Self-scoped SECURITY DEFINER wrappers (the 20261013000000 pattern):
--        build_listing_evidence_v1_1_for_current_user(boolean)
--        pattern_discovery_evidence_v2_13_for_current_user()
--        performance_findings_evidence_v2_13_for_current_user()
--        build_listing_demand_evidence_v1_1_for_current_user(date, date, int)
--      Identity comes ONLY from get_app_user_id() (auth.uid() of the
--      caller's own JWT). No wrapper takes a user id. Each raises if the
--      caller has no app_users row (instead of silently computing for NULL).
--      Shared-population evidence (OIDS comparable cohorts) is returned only
--      as aggregate cohort statistics — the per-item rows are always the
--      caller's own items (see each builder's own user_id filter).
--
-- Security note on SECURITY DEFINER: identical reasoning to 20261013000000 —
-- the inner builders are service_role-only and SECURITY INVOKER, so an
-- INVOKER wrapper would fail with "permission denied"; DEFINER is safe here
-- only because no wrapper accepts any identity parameter.

-- ─── 1. v2.2 Hybrid reason-code correction as a pure function ─────────────
CREATE OR REPLACE FUNCTION public._correct_hybrid_recent_reason_codes_v2_2(
  p_item_decision_evidence jsonb
)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
AS $$
  SELECT COALESCE(jsonb_agg(corrected ORDER BY item_ord), '[]'::jsonb)
  FROM (
    SELECT
      item_ord,
      item || jsonb_build_object(
        'reason_codes',
        (
          SELECT COALESCE(jsonb_agg(
            CASE (code #>> '{}')
              WHEN 'HYBRID_RECENT_INSUFFICIENT_HISTORY' THEN
                to_jsonb(
                  CASE
                    WHEN (item -> 'ownership_age_days') = 'null'::jsonb THEN 'HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY'
                    ELSE 'HYBRID_RECENT_ITEM'
                  END
                )
              ELSE code
            END
            ORDER BY code_ord
          ), '[]'::jsonb)
          FROM jsonb_array_elements(item -> 'reason_codes') WITH ORDINALITY AS rc(code, code_ord)
        )
      ) AS corrected
    FROM jsonb_array_elements(COALESCE(p_item_decision_evidence, '[]'::jsonb)) WITH ORDINALITY AS t(item, item_ord)
  ) sub
$$;

REVOKE ALL ON FUNCTION public._correct_hybrid_recent_reason_codes_v2_2(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._correct_hybrid_recent_reason_codes_v2_2(jsonb) TO service_role;

COMMENT ON FUNCTION public._correct_hybrid_recent_reason_codes_v2_2(jsonb) IS
  'Pure JSON form of the v2.2 Hybrid reason-code correction (verbatim from '
  'build_analytics_snapshot_v2_2): HYBRID_RECENT_INSUFFICIENT_HISTORY -> '
  'HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY (ownership_age_days null) or '
  'HYBRID_RECENT_ITEM. Nothing else changes. Used by '
  '_build_open_inventory_decision_evidence_v2_12.';

-- ─── 2. OIDS with effective (v2.2 + v2.12) semantics ──────────────────────
CREATE OR REPLACE FUNCTION public._build_open_inventory_decision_evidence_v2_12(
  p_target_user_id int
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH raw AS MATERIALIZED (
    SELECT public._build_open_inventory_decision_support_snapshot_v2(p_target_user_id) AS ev
  )
  SELECT raw.ev || jsonb_build_object(
    'item_decision_evidence',
    public._enrich_hybrid_comparable_dom_signals_v2_12(
      public._correct_hybrid_recent_reason_codes_v2_2(raw.ev -> 'item_decision_evidence')
    )
  )
  FROM raw
$$;

REVOKE ALL ON FUNCTION public._build_open_inventory_decision_evidence_v2_12(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._build_open_inventory_decision_evidence_v2_12(int) TO service_role;

COMMENT ON FUNCTION public._build_open_inventory_decision_evidence_v2_12(int) IS
  'Open Inventory Decision Support evidence (target_user_open_inventory_'
  'evidence) with the effective v2.12 semantics: v2.1 builder -> v2.2 '
  'Hybrid reason-code correction -> v2.12 Hybrid comparable-DOM codes. '
  'Identical to build_analytics_snapshot_v2_13''s own section, without '
  'the snapshot chain. SECURITY INVOKER, service_role only.';

-- ─── 3. Listing Evidence v1.1 ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.build_listing_evidence_v1_1(
  p_target_user_id int,
  p_include_decision_evidence boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
WITH

-- ── Listing-capable channels, deterministic order. is_listing_platform is
-- the sole authority for "can this channel have item listings" — never
-- inferred from channel name. ────────────────────────────────────────────
channels AS (
  SELECT id AS channel_id, name AS channel_name, sort_order
  FROM public.deal_channels
  WHERE is_listing_platform = true
),

-- ── Target user's open items. Canonical definition, byte-identical to
-- Analytics' own target_base: user_id = target AND NOT is_realized. ─────
base_items AS (
  SELECT
    ai.item_id, ai.item_display_name, ai.brand_id, ai.brand_name,
    ai.category_id, ai.category_name, ai.type_id, ai.type_name,
    ai.current_purpose_id AS purpose_id, ai.current_purpose_name AS purpose_name,
    ai.purpose_policy_status, ai.disposition_mode,
    ai.acquisition_value, ai.acquisition_method, ai.acquisition_date,
    ai.is_historical_import, ai.has_lifecycle_date_issue,
    ai.estimated_sold_value, ai.item_expenses_total,
    (ai.acquisition_value + ai.item_expenses_total)                        AS cost_basis,
    CASE WHEN ai.estimated_sold_value IS NOT NULL AND ai.acquisition_value IS NOT NULL
         THEN ai.estimated_sold_value - (ai.acquisition_value + ai.item_expenses_total) END AS estimated_net_upside,
    CASE
      WHEN ai.acquisition_value IS NULL OR ai.estimated_sold_value IS NULL THEN NULL
      WHEN ai.acquisition_value = 0 THEN
        CASE WHEN (ai.estimated_sold_value - (ai.acquisition_value + ai.item_expenses_total)) > 0 THEN 100 END
      ELSE ROUND((ai.estimated_sold_value - (ai.acquisition_value + ai.item_expenses_total)) / ai.acquisition_value * 100, 2)
    END                                                                     AS estimated_upside_percent,
    CASE WHEN NOT ai.is_historical_import AND ai.holding_days IS NOT NULL AND NOT ai.has_lifecycle_date_issue
         THEN ai.holding_days END                                          AS reliable_ownership_age_days,
    CASE
      WHEN ai.purpose_policy_status = 'mapped' AND ai.current_purpose_name = 'Business' THEN 'business'
      WHEN ai.purpose_policy_status = 'mapped' AND ai.current_purpose_name = 'Hybrid'   THEN 'hybrid'
      WHEN ai.purpose_policy_status = 'mapped' AND ai.current_purpose_name = 'Personal' THEN 'personal'
      ELSE 'unclassified'
    END                                                                     AS purpose_bucket
  FROM public.analytics_item_lifecycle_v2 ai
  WHERE ai.user_id = p_target_user_id AND NOT ai.is_realized
),

-- Scoped to items that are still open (INNER JOIN base_items): see the
-- "STALE ACTIVE LISTINGS" note above.
active_listings AS (
  SELECT
    il.id, il.inventory_item_id AS item_id, c.channel_id, c.channel_name, c.sort_order,
    il.asking_price, il.listed_at,
    (CURRENT_DATE - il.listed_at)                                          AS current_listing_age_days
  FROM public.item_listings il
  JOIN channels c ON c.channel_id = il.deal_channel_id
  JOIN base_items bi ON bi.item_id = il.inventory_item_id
  WHERE il.user_id = p_target_user_id AND il.status = 'active'
),
stale_active_listings AS (
  SELECT il.id
  FROM public.item_listings il
  JOIN public.deal_channels dc ON dc.id = il.deal_channel_id
  WHERE il.user_id = p_target_user_id AND il.status = 'active' AND dc.is_listing_platform = true
    AND NOT EXISTS (SELECT 1 FROM base_items bi WHERE bi.item_id = il.inventory_item_id)
),
active_listings_bucketed AS (
  SELECT
    al.*,
    CASE
      WHEN current_listing_age_days IS NULL THEN NULL
      WHEN current_listing_age_days < 0 THEN 'INVALID'
      WHEN current_listing_age_days < 14 THEN 'LT_14'
      WHEN current_listing_age_days <= 30 THEN 'D14_30'
      WHEN current_listing_age_days <= 60 THEN 'D31_60'
      WHEN current_listing_age_days <= 90 THEN 'D61_90'
      ELSE 'D90_PLUS'
    END AS age_bucket
  FROM active_listings al
),
active_listings_joined AS (
  SELECT alb.*, bi.category_id, bi.category_name, bi.type_id, bi.type_name,
         bi.purpose_id, bi.purpose_name, bi.purpose_bucket,
         bi.acquisition_value, bi.cost_basis, bi.estimated_sold_value, bi.estimated_net_upside
  FROM active_listings_bucketed alb
  JOIN base_items bi ON bi.item_id = alb.item_id
),

-- ── Per-item active-listing rollups ───────────────────────────────────────
item_active_rollup AS (
  SELECT
    item_id,
    COUNT(*)                                                                AS active_channel_count,
    COALESCE(jsonb_agg(
      jsonb_build_object(
        'channel_id', channel_id, 'channel_name', channel_name,
        'asking_price', asking_price, 'currency', 'CAD',
        'listed_at', listed_at, 'current_listing_age_days', current_listing_age_days,
        'listing_age_bucket', age_bucket
      ) ORDER BY sort_order
    ), '[]'::jsonb)                                                         AS active_listings_json,
    string_agg(channel_name, ' + ' ORDER BY sort_order)                     AS channel_combination_label,
    jsonb_agg(channel_id ORDER BY sort_order)                               AS channel_id_combination,
    jsonb_agg(channel_name ORDER BY sort_order)                             AS channel_name_combination,
    SUM(asking_price)                                                       AS item_total_asking_value
  FROM active_listings_bucketed
  GROUP BY item_id
),

-- ── Previous (completed) listing cycles per item+channel. 'ended' only —
-- cancelled rows were never real listing attempts (matches the
-- listing_cycle_count precedent in 20260829000000). ─────────────────────
previous_cycles_rollup AS (
  SELECT il.inventory_item_id AS item_id,
    jsonb_agg(jsonb_build_object('channel_id', c.channel_id, 'channel_name', c.channel_name, 'completed_cycle_count', cnt) ORDER BY c.sort_order) AS previous_cycles_json
  FROM (
    SELECT inventory_item_id, deal_channel_id, COUNT(*) AS cnt
    FROM public.item_listings
    WHERE user_id = p_target_user_id AND status = 'ended'
    GROUP BY inventory_item_id, deal_channel_id
  ) il
  JOIN channels c ON c.channel_id = il.deal_channel_id
  GROUP BY il.inventory_item_id
),

-- ── Comparable DOM reuse + OIDS decision evidence (v1.1). Reads Open
-- Inventory Decision Support ONCE, straight from its own builder
-- (_build_open_inventory_decision_support_snapshot_v2 — the function v2_1
-- embeds), then applies the v2.2 Hybrid reason-code correction and the
-- v2.12 Hybrid comparable-DOM enrichment, i.e. exactly the
-- item_decision_evidence every snapshot from v2.12 onward carries — see
-- _build_open_inventory_decision_evidence_v2_12 below. liquidity_cohort
-- is untouched by both corrections, so liquidity_context is identical to
-- v1.0's (which read v2_1). ────────────────────────────────────────────
oids AS MATERIALIZED (
  SELECT public._build_open_inventory_decision_evidence_v2_12(p_target_user_id) AS ev
),
item_decision_rows AS (
  SELECT
    (elem->>'item_id')::bigint AS item_id,
    COALESCE((elem->>'comparable_evidence_available')::boolean, false) AS comparable_evidence_available,
    (elem->'liquidity_cohort'->>'median_days_on_market')::numeric AS comparable_median_dom,
    (elem->'liquidity_cohort'->>'p75_days_on_market')::numeric   AS comparable_p75_dom
  FROM oids,
       jsonb_array_elements(ev -> 'item_decision_evidence') AS elem
),

-- ══════════════════════════════════════════════════════════════════════
-- population_summary
-- ══════════════════════════════════════════════════════════════════════
purpose_labels AS (
  SELECT purpose_bucket FROM (VALUES ('business'),('hybrid'),('personal'),('unclassified')) v(purpose_bucket)
),
pop_by_purpose AS (
  SELECT
    pl.purpose_bucket,
    COUNT(bi.item_id) AS open_item_count,
    COUNT(bi.item_id) FILTER (WHERE iar.item_id IS NOT NULL) AS listed_item_count,
    COUNT(bi.item_id) FILTER (WHERE iar.item_id IS NULL) AS unlisted_item_count
  FROM purpose_labels pl
  LEFT JOIN base_items bi ON bi.purpose_bucket = pl.purpose_bucket
  LEFT JOIN item_active_rollup iar ON iar.item_id = bi.item_id
  GROUP BY pl.purpose_bucket
),
population_summary AS (
  SELECT jsonb_build_object(
    'open_item_count', (SELECT COUNT(*) FROM base_items),
    'distinct_listed_item_count', (SELECT COUNT(*) FROM item_active_rollup),
    'distinct_unlisted_open_item_count', (SELECT COUNT(*) FROM base_items) - (SELECT COUNT(*) FROM item_active_rollup),
    'active_channel_listing_count', (SELECT COUNT(*) FROM active_listings_bucketed),
    'cross_listed_item_count', (SELECT COUNT(*) FROM item_active_rollup WHERE active_channel_count >= 2),
    'total_active_asking_value', (SELECT SUM(asking_price) FROM active_listings_bucketed),
    'listed_cost_basis', (SELECT SUM(bi.cost_basis) FROM base_items bi JOIN item_active_rollup iar ON iar.item_id = bi.item_id),
    'listed_estimated_sold_value', (SELECT SUM(bi.estimated_sold_value) FROM base_items bi JOIN item_active_rollup iar ON iar.item_id = bi.item_id),
    'listed_estimated_equity', (SELECT SUM(bi.estimated_net_upside) FROM base_items bi JOIN item_active_rollup iar ON iar.item_id = bi.item_id),
    'listing_age_coverage', jsonb_build_object(
      'age_available_count', (SELECT COUNT(*) FROM active_listings_bucketed WHERE current_listing_age_days IS NOT NULL AND current_listing_age_days >= 0),
      'age_missing_count',   (SELECT COUNT(*) FROM active_listings_bucketed WHERE current_listing_age_days IS NULL),
      'age_invalid_count',   (SELECT COUNT(*) FROM active_listings_bucketed WHERE current_listing_age_days < 0)
    ),
    'stale_active_listings_excluded_count', (SELECT COUNT(*) FROM stale_active_listings),
    'open_item_count_by_purpose',     (SELECT COALESCE(jsonb_agg(jsonb_build_object('purpose_bucket', purpose_bucket, 'item_count', open_item_count) ORDER BY purpose_bucket), '[]'::jsonb) FROM pop_by_purpose),
    'listed_item_count_by_purpose',   (SELECT COALESCE(jsonb_agg(jsonb_build_object('purpose_bucket', purpose_bucket, 'item_count', listed_item_count) ORDER BY purpose_bucket), '[]'::jsonb) FROM pop_by_purpose),
    'unlisted_item_count_by_purpose', (SELECT COALESCE(jsonb_agg(jsonb_build_object('purpose_bucket', purpose_bucket, 'item_count', unlisted_item_count) ORDER BY purpose_bucket), '[]'::jsonb) FROM pop_by_purpose)
  ) AS obj
),

-- ══════════════════════════════════════════════════════════════════════
-- channel_summary
-- ══════════════════════════════════════════════════════════════════════
channel_category_breakdown AS (
  SELECT channel_id, jsonb_agg(jsonb_build_object('category_id', category_id, 'category_name', category_name, 'listed_item_count', item_count, 'asking_value', asking_value, 'cost_basis', cost_basis, 'estimated_sold_value', estimated_sold_value) ORDER BY category_name NULLS LAST) AS breakdown
  FROM (
    SELECT channel_id, category_id, category_name, COUNT(*) AS item_count, SUM(asking_price) AS asking_value, SUM(cost_basis) AS cost_basis, SUM(estimated_sold_value) AS estimated_sold_value
    FROM active_listings_joined GROUP BY channel_id, category_id, category_name
  ) x GROUP BY channel_id
),
channel_type_breakdown AS (
  SELECT channel_id, jsonb_agg(jsonb_build_object('type_id', type_id, 'type_name', type_name, 'listed_item_count', item_count, 'asking_value', asking_value, 'cost_basis', cost_basis, 'estimated_sold_value', estimated_sold_value) ORDER BY type_name NULLS LAST) AS breakdown
  FROM (
    SELECT channel_id, type_id, type_name, COUNT(*) AS item_count, SUM(asking_price) AS asking_value, SUM(cost_basis) AS cost_basis, SUM(estimated_sold_value) AS estimated_sold_value
    FROM active_listings_joined GROUP BY channel_id, type_id, type_name
  ) x GROUP BY channel_id
),
channel_purpose_breakdown AS (
  SELECT channel_id, jsonb_agg(jsonb_build_object('purpose_bucket', purpose_bucket, 'listed_item_count', item_count, 'asking_value', asking_value, 'cost_basis', cost_basis, 'estimated_sold_value', estimated_sold_value) ORDER BY purpose_bucket) AS breakdown
  FROM (
    SELECT channel_id, purpose_bucket, COUNT(*) AS item_count, SUM(asking_price) AS asking_value, SUM(cost_basis) AS cost_basis, SUM(estimated_sold_value) AS estimated_sold_value
    FROM active_listings_joined GROUP BY channel_id, purpose_bucket
  ) x GROUP BY channel_id
),
channel_age_bucket_breakdown AS (
  SELECT channel_id, jsonb_agg(jsonb_build_object('bucket_code', age_bucket, 'item_count', item_count) ORDER BY age_bucket) AS breakdown
  FROM (
    SELECT channel_id, age_bucket, COUNT(*) AS item_count
    FROM active_listings_bucketed WHERE age_bucket IS NOT NULL GROUP BY channel_id, age_bucket
  ) x GROUP BY channel_id
),
channel_summary_rows AS (
  SELECT
    c.channel_id, c.channel_name, c.sort_order,
    COUNT(al.item_id)                                                       AS listed_item_count,
    SUM(al.asking_price)                                                    AS asking_value,
    SUM(al.cost_basis)                                                      AS cost_basis,
    SUM(al.estimated_sold_value)                                            AS estimated_sold_value,
    SUM(al.estimated_net_upside)                                            AS estimated_equity,
    COUNT(al.current_listing_age_days) FILTER (WHERE al.current_listing_age_days >= 0) AS listing_age_sample_size,
    ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY al.current_listing_age_days) FILTER (WHERE al.current_listing_age_days >= 0)::numeric, 2)  AS median_current_listing_age_days,
    ROUND(PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY al.current_listing_age_days) FILTER (WHERE al.current_listing_age_days >= 0)::numeric, 2) AS p75_current_listing_age_days,
    MAX(al.current_listing_age_days) FILTER (WHERE al.current_listing_age_days >= 0)   AS oldest_current_listing_age_days
  FROM channels c
  LEFT JOIN active_listings_joined al ON al.channel_id = c.channel_id
  GROUP BY c.channel_id, c.channel_name, c.sort_order
),
channel_summary AS (
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'channel_id', r.channel_id, 'channel_name', r.channel_name,
      'listed_item_count', r.listed_item_count, 'asking_value', r.asking_value,
      'cost_basis', r.cost_basis, 'estimated_sold_value', r.estimated_sold_value, 'estimated_equity', r.estimated_equity,
      'listing_age_sample_size', r.listing_age_sample_size,
      'median_current_listing_age_days', r.median_current_listing_age_days,
      'p75_current_listing_age_days', r.p75_current_listing_age_days,
      'oldest_current_listing_age_days', r.oldest_current_listing_age_days,
      'category_breakdown', COALESCE(ccb.breakdown, '[]'::jsonb),
      'type_breakdown', COALESCE(ctb.breakdown, '[]'::jsonb),
      'purpose_breakdown', COALESCE(cpb.breakdown, '[]'::jsonb),
      'listing_age_bucket_breakdown', COALESCE(cab.breakdown, '[]'::jsonb)
    ) ORDER BY r.sort_order
  ), '[]'::jsonb) AS arr
  FROM channel_summary_rows r
  LEFT JOIN channel_category_breakdown ccb ON ccb.channel_id = r.channel_id
  LEFT JOIN channel_type_breakdown ctb ON ctb.channel_id = r.channel_id
  LEFT JOIN channel_purpose_breakdown cpb ON cpb.channel_id = r.channel_id
  LEFT JOIN channel_age_bucket_breakdown cab ON cab.channel_id = r.channel_id
),

-- ══════════════════════════════════════════════════════════════════════
-- category_channel_matrix
-- ══════════════════════════════════════════════════════════════════════
category_channel_rows AS (
  SELECT category_id, category_name, channel_id, channel_name,
         COUNT(*) AS listed_item_count, SUM(asking_price) AS asking_value,
         SUM(cost_basis) AS cost_basis, SUM(estimated_sold_value) AS estimated_sold_value
  FROM active_listings_joined
  GROUP BY category_id, category_name, channel_id, channel_name
),
category_totals AS (
  SELECT bi.category_id, bi.category_name, COUNT(*) AS distinct_listed_item_count
  FROM base_items bi
  JOIN item_active_rollup iar ON iar.item_id = bi.item_id
  GROUP BY bi.category_id, bi.category_name
),
category_channel_matrix AS (
  SELECT jsonb_build_object(
    'rows', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'category_id', category_id, 'category_name', category_name,
        'channel_id', channel_id, 'channel_name', channel_name,
        'listed_item_count', listed_item_count, 'asking_value', asking_value,
        'cost_basis', cost_basis, 'estimated_sold_value', estimated_sold_value
      ) ORDER BY category_name NULLS LAST, channel_id), '[]'::jsonb) FROM category_channel_rows),
    'category_totals', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'category_id', category_id, 'category_name', category_name,
        'distinct_listed_item_count', distinct_listed_item_count
      ) ORDER BY category_name NULLS LAST), '[]'::jsonb) FROM category_totals)
  ) AS obj
),

-- ══════════════════════════════════════════════════════════════════════
-- cross_listing_evidence
-- ══════════════════════════════════════════════════════════════════════
cross_listing_buckets AS (
  SELECT
    CASE WHEN active_channel_count >= 3 THEN '3_plus' ELSE active_channel_count::text END AS bucket_label,
    COUNT(*) AS item_count
  FROM item_active_rollup
  GROUP BY 1
),
cross_listing_combinations AS (
  SELECT channel_combination_label, channel_id_combination, channel_name_combination, COUNT(*) AS item_count
  FROM item_active_rollup
  GROUP BY channel_combination_label, channel_id_combination, channel_name_combination
),
cross_listing_evidence AS (
  SELECT jsonb_build_object(
    'by_active_channel_count', (SELECT COALESCE(jsonb_agg(jsonb_build_object('active_channel_count', bucket_label, 'item_count', item_count) ORDER BY bucket_label), '[]'::jsonb) FROM cross_listing_buckets),
    'max_active_channel_count', (SELECT COALESCE(MAX(active_channel_count), 0) FROM item_active_rollup),
    'combinations', (SELECT COALESCE(jsonb_agg(jsonb_build_object('channel_ids', channel_id_combination, 'channel_names', channel_name_combination, 'label', channel_combination_label, 'item_count', item_count) ORDER BY item_count DESC, channel_combination_label), '[]'::jsonb) FROM cross_listing_combinations)
  ) AS obj
),

-- ══════════════════════════════════════════════════════════════════════
-- listed_items (one row per distinct listed item)
-- ══════════════════════════════════════════════════════════════════════
listed_items AS (
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'item_id', bi.item_id, 'item_display_name', bi.item_display_name,
      'brand_id', bi.brand_id, 'brand_name', bi.brand_name,
      'category_id', bi.category_id, 'category_name', bi.category_name,
      'type_id', bi.type_id, 'type_name', bi.type_name,
      'purpose_id', bi.purpose_id, 'purpose_name', bi.purpose_name,
      'disposition_mode', bi.disposition_mode,
      'acquisition_value', bi.acquisition_value,
      'inventory_expenses', bi.item_expenses_total,
      'cost_basis', bi.cost_basis,
      'estimated_sold_value', bi.estimated_sold_value,
      'estimated_net_upside', bi.estimated_net_upside,
      'estimated_upside_percent', bi.estimated_upside_percent,
      'acquisition_method', bi.acquisition_method,
      'is_historical_import', bi.is_historical_import,
      'acquisition_date', bi.acquisition_date,
      'reliable_ownership_age_days', bi.reliable_ownership_age_days,
      'active_channel_count', iar.active_channel_count,
      'active_listings', iar.active_listings_json,
      'previous_listing_cycles_by_channel', COALESCE(pcr.previous_cycles_json, '[]'::jsonb),
      'liquidity_context', jsonb_build_object(
        'comparable_evidence_available', COALESCE(idr.comparable_evidence_available, false),
        'comparable_median_dom', idr.comparable_median_dom,
        'comparable_p75_dom', idr.comparable_p75_dom
      )
    ) ORDER BY bi.item_id
  ), '[]'::jsonb) AS arr
  FROM base_items bi
  JOIN item_active_rollup iar ON iar.item_id = bi.item_id
  LEFT JOIN previous_cycles_rollup pcr ON pcr.item_id = bi.item_id
  LEFT JOIN item_decision_rows idr ON idr.item_id = bi.item_id
),

-- ══════════════════════════════════════════════════════════════════════
-- unlisted_open_inventory
-- ══════════════════════════════════════════════════════════════════════
unlisted_item_row AS (
  SELECT
    jsonb_build_object(
      'item_id', bi.item_id, 'item_display_name', bi.item_display_name,
      'brand_id', bi.brand_id, 'brand_name', bi.brand_name,
      'category_id', bi.category_id, 'category_name', bi.category_name,
      'type_id', bi.type_id, 'type_name', bi.type_name,
      'purpose_id', bi.purpose_id, 'purpose_name', bi.purpose_name,
      'disposition_mode', bi.disposition_mode,
      'acquisition_value', bi.acquisition_value,
      'inventory_expenses', bi.item_expenses_total,
      'cost_basis', bi.cost_basis,
      'estimated_sold_value', bi.estimated_sold_value,
      'estimated_net_upside', bi.estimated_net_upside,
      'estimated_upside_percent', bi.estimated_upside_percent,
      'acquisition_method', bi.acquisition_method,
      'is_historical_import', bi.is_historical_import,
      'acquisition_date', bi.acquisition_date,
      'reliable_ownership_age_days', bi.reliable_ownership_age_days,
      'liquidity_context', jsonb_build_object(
        'comparable_evidence_available', COALESCE(idr.comparable_evidence_available, false),
        'comparable_median_dom', idr.comparable_median_dom,
        'comparable_p75_dom', idr.comparable_p75_dom
      )
    ) AS row_json,
    bi.item_id, bi.purpose_bucket
  FROM base_items bi
  LEFT JOIN item_active_rollup iar ON iar.item_id = bi.item_id
  LEFT JOIN item_decision_rows idr ON idr.item_id = bi.item_id
  WHERE iar.item_id IS NULL
),
personal_counts AS (
  SELECT
    (SELECT COUNT(*) FROM base_items WHERE purpose_bucket = 'personal') AS personal_open_item_count,
    (SELECT COUNT(*) FROM base_items bi JOIN item_active_rollup iar ON iar.item_id = bi.item_id WHERE bi.purpose_bucket = 'personal') AS personal_listed_item_count,
    (SELECT COUNT(*) FROM unlisted_item_row WHERE purpose_bucket = 'personal') AS personal_unlisted_item_count
),
unlisted_open_inventory AS (
  SELECT jsonb_build_object(
    'business', (SELECT COALESCE(jsonb_agg(row_json ORDER BY item_id), '[]'::jsonb) FROM unlisted_item_row WHERE purpose_bucket = 'business'),
    'hybrid', (SELECT COALESCE(jsonb_agg(row_json ORDER BY item_id), '[]'::jsonb) FROM unlisted_item_row WHERE purpose_bucket = 'hybrid'),
    'unclassified', (SELECT COALESCE(jsonb_agg(row_json ORDER BY item_id), '[]'::jsonb) FROM unlisted_item_row WHERE purpose_bucket = 'unclassified'),
    'personal_summary', (SELECT jsonb_build_object(
        'personal_open_item_count', personal_open_item_count,
        'personal_listed_item_count', personal_listed_item_count,
        'personal_unlisted_item_count', personal_unlisted_item_count,
        'excluded_from_listing_candidate_analysis', true
      ) FROM personal_counts)
  ) AS obj
),

-- ══════════════════════════════════════════════════════════════════════
-- purpose_semantics — read live from analytics_purpose_policy, never
-- hardcoded here.
-- ══════════════════════════════════════════════════════════════════════
purpose_policy_rows AS (
  SELECT lower(ip.name) AS purpose_bucket, app.disposition_mode, app.description,
         app.realization_priority_order, app.active_realization_flag, app.expected_holding_policy
  FROM public.item_purposes ip
  JOIN public.analytics_purpose_policy app ON app.purpose_id = ip.id
),
purpose_semantics AS (
  SELECT jsonb_build_object(
    'business', (SELECT jsonb_build_object('disposition_mode', disposition_mode, 'description', description, 'realization_priority_order', realization_priority_order, 'active_realization_flag', active_realization_flag, 'expected_holding_policy', expected_holding_policy) FROM purpose_policy_rows WHERE purpose_bucket = 'business'),
    'hybrid', (SELECT jsonb_build_object('disposition_mode', disposition_mode, 'description', description, 'realization_priority_order', realization_priority_order, 'active_realization_flag', active_realization_flag, 'expected_holding_policy', expected_holding_policy) FROM purpose_policy_rows WHERE purpose_bucket = 'hybrid'),
    'personal', (SELECT jsonb_build_object('disposition_mode', disposition_mode, 'description', description, 'realization_priority_order', realization_priority_order, 'active_realization_flag', active_realization_flag, 'expected_holding_policy', expected_holding_policy) FROM purpose_policy_rows WHERE purpose_bucket = 'personal'),
    'guardrails', jsonb_build_array(
      'UNLISTED_HYBRID_DOES_NOT_IMPLY_IT_SHOULD_BE_LISTED',
      'PERSONAL_INVENTORY_IS_NOT_A_LISTING_OPTIMIZATION_TARGET',
      'ESTIMATED_SOLD_VALUE_IS_A_USER_ESTIMATE',
      'LISTING_AGE_IS_DESCRIPTIVE_EVIDENCE_NOT_PROOF_PRICE_IS_WRONG',
      'CROSS_LISTING_COVERAGE_IS_DESCRIPTIVE_NOT_A_RECOMMENDATION_TO_LIST_EVERYWHERE'
    )
  ) AS obj
),

-- ══════════════════════════════════════════════════════════════════════
-- reconciliation — every check computed from an INDEPENDENT query path,
-- never by re-deriving the same number twice.
-- ══════════════════════════════════════════════════════════════════════
recon_rows AS (
  SELECT 'listed_plus_unlisted_equals_open' AS check_name,
         (SELECT COUNT(*) FROM base_items) AS expected,
         (SELECT COUNT(*) FROM item_active_rollup) + (SELECT COUNT(*) FROM base_items bi WHERE NOT EXISTS (SELECT 1 FROM item_active_rollup iar WHERE iar.item_id = bi.item_id)) AS actual
  UNION ALL
  SELECT 'listed_item_count_is_distinct_by_item',
         (SELECT COUNT(DISTINCT item_id) FROM item_active_rollup),
         (SELECT COUNT(*) FROM item_active_rollup)
  UNION ALL
  SELECT 'active_channel_listing_count_is_item_channel_exposures',
         (SELECT COUNT(*) FROM public.item_listings il JOIN public.deal_channels dc ON dc.id = il.deal_channel_id WHERE il.user_id = p_target_user_id AND il.status = 'active' AND dc.is_listing_platform = true) - (SELECT COUNT(*) FROM stale_active_listings),
         (SELECT COUNT(*) FROM active_listings_bucketed)
  UNION ALL
  SELECT 'per_channel_active_count_equals_distinct_listed_items',
         (SELECT COUNT(*) FROM active_listings_bucketed),
         (SELECT COUNT(DISTINCT (item_id, channel_id)) FROM active_listings_bucketed)
  UNION ALL
  SELECT 'cross_listing_buckets_sum_to_distinct_listed_items',
         (SELECT COUNT(*) FROM item_active_rollup),
         (SELECT COALESCE(SUM(item_count), 0) FROM cross_listing_buckets)
  UNION ALL
  SELECT 'category_distinct_totals_not_double_counted',
         (SELECT COUNT(*) FROM item_active_rollup),
         (SELECT COALESCE(SUM(distinct_listed_item_count), 0) FROM category_totals)
  UNION ALL
  SELECT 'item_level_active_arrays_reconcile_to_channel_totals',
         (SELECT COUNT(*) FROM active_listings_bucketed),
         (SELECT COALESCE(SUM(active_channel_count), 0) FROM item_active_rollup)
  UNION ALL
  SELECT 'purpose_listed_unlisted_totals_reconcile_to_open_inventory',
         (SELECT COUNT(*) FROM base_items),
         (SELECT COALESCE(SUM(open_item_count), 0) FROM pop_by_purpose)
  UNION ALL
  SELECT 'ended_cancelled_listings_never_appear_as_active',
         0,
         (SELECT COUNT(*) FROM public.item_listings WHERE user_id = p_target_user_id AND status IN ('ended', 'cancelled') AND id IN (SELECT id FROM active_listings_bucketed))
  UNION ALL
  SELECT 'cross_listed_item_appears_once_in_listed_items_with_multiple_nested_listings',
         (SELECT COUNT(*) FROM item_active_rollup WHERE active_channel_count >= 2),
         (SELECT COUNT(*) FROM item_active_rollup WHERE jsonb_array_length(active_listings_json) >= 2)
),
reconciliation AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object('check', check_name, 'expected', expected, 'actual', actual, 'passed', (expected = actual)) ORDER BY check_name), '[]'::jsonb) AS arr
  FROM recon_rows
)

SELECT jsonb_build_object(
  'schema_version', '1.1',
  'generated_at', to_jsonb(now()),
  'evidence_scope', 'target_user_inventory_population',
  'listing_age_semantics', jsonb_build_object(
    'definition', 'current_listing_age_days = today (CURRENT_DATE, server date) minus the current active listing cycle''s listed_at on that channel. Never ownership age, first-ever historical listing, acquisition age, or global item DOM from another channel.',
    'timezone_convention', 'CURRENT_DATE (matches analytics_item_lifecycle''s own {platform}_current_listing_age_days convention, 20260829000000)',
    'buckets', jsonb_build_array(
      jsonb_build_object('code', 'LT_14', 'label', '< 14 days', 'min_days', 0, 'max_days', 13),
      jsonb_build_object('code', 'D14_30', 'label', '14-30 days', 'min_days', 14, 'max_days', 30),
      jsonb_build_object('code', 'D31_60', 'label', '31-60 days', 'min_days', 31, 'max_days', 60),
      jsonb_build_object('code', 'D61_90', 'label', '61-90 days', 'min_days', 61, 'max_days', 90),
      jsonb_build_object('code', 'D90_PLUS', 'label', '90+ days', 'min_days', 91, 'max_days', null)
    )
  ),
  'population_summary', (SELECT obj FROM population_summary),
  'channel_summary', (SELECT arr FROM channel_summary),
  'category_channel_matrix', (SELECT obj FROM category_channel_matrix),
  'cross_listing_evidence', (SELECT obj FROM cross_listing_evidence),
  'listed_items', (SELECT arr FROM listed_items),
  'unlisted_open_inventory', (SELECT obj FROM unlisted_open_inventory),
  'purpose_semantics', (SELECT obj FROM purpose_semantics),
  'reconciliation', (SELECT arr FROM reconciliation),
  'module_limitations', jsonb_build_array(
    'EVIDENCE_ONLY_NO_RECOMMENDATIONS',
    'CURRENCY_NOT_TRACKED_PER_LISTING_ASSUMED_CAD',
    'ESTIMATED_SOLD_VALUE_IS_A_USER_ESTIMATE',
    'HISTORICAL_IMPORT_ACQUISITION_DATE_MAY_BE_UNRELIABLE',
    'LISTING_AGE_IS_DESCRIPTIVE_NOT_A_PRICING_SIGNAL',
    'CROSS_LISTING_COVERAGE_IS_DESCRIPTIVE_ONLY',
    'COMPARABLE_DOM_REUSED_FROM_ANALYTICS_v2_13_NOT_RECOMPUTED',
    'STALE_ACTIVE_LISTINGS_ON_CLOSED_ITEMS_EXCLUDED_SEE_POPULATION_SUMMARY'
  )
)
|| CASE WHEN p_include_decision_evidence
        THEN jsonb_build_object('open_inventory_decision_evidence', (SELECT ev FROM oids))
        ELSE '{}'::jsonb END;
$$;

REVOKE ALL ON FUNCTION public.build_listing_evidence_v1_1(int, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.build_listing_evidence_v1_1(int, boolean) TO service_role;

COMMENT ON FUNCTION public.build_listing_evidence_v1_1(int, boolean) IS
  'Listing Evidence v1.1 — Listing Evidence v1.0 verbatim (same fields, '
  'same values) except schema_version ''1.1'', liquidity_context read from '
  '_build_open_inventory_decision_evidence_v2_12 (identical liquidity '
  'cohorts), and — only when p_include_decision_evidence — the corrected '
  'OIDS object as open_inventory_decision_evidence. OIDS is computed once '
  'per call. SECURITY INVOKER, service_role only; see '
  'build_listing_evidence_v1_1_for_current_user for the MCP path.';

-- ─── 4. Target-user realized-performance sections (Insights inputs) ───────
CREATE OR REPLACE FUNCTION public._build_performance_findings_evidence_v2_13(
  p_target_user_id int
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
WITH
acq AS MATERIALIZED (SELECT public._build_acquisition_economics_snapshot_v2(p_target_user_id) AS j),
seg AS MATERIALIZED (SELECT public._build_inventory_segmentation_snapshot_v2(p_target_user_id) AS j),
dch AS MATERIALIZED (SELECT public._build_deal_channel_snapshot_v2(p_target_user_id) AS j),
lch AS MATERIALIZED (SELECT public._build_listing_channel_exposure_snapshot_v2(p_target_user_id) AS j),
-- v210 / timing mirror build_analytics_snapshot_v2_11's own CTE names so the
-- target-side merge below is a verbatim copy of v2.11's.
v210 AS MATERIALIZED (
  SELECT jsonb_build_object('target_user_listing_channel_evidence', lch.j -> 'target_user_listing_channel_evidence') AS snapshot
  FROM lch
),
timing AS MATERIALIZED (
  SELECT public._build_per_platform_listing_to_exit_timing_v2_11(p_target_user_id) AS payload
),
-- ── verbatim from 20260822000000_build_analytics_snapshot_v2_11.sql ──
target_pooled_old AS (
  SELECT (elem ->> 'listing_channel_id')::bigint AS listing_channel_id, elem AS row_json
  FROM v210
  CROSS JOIN LATERAL jsonb_array_elements(v210.snapshot -> 'target_user_listing_channel_evidence' -> 'performance_by_listing_channel') AS elem
),
target_pooled_timing AS (
  SELECT
    (elem ->> 'listing_channel_id')::bigint AS listing_channel_id,
    (elem - 'listing_channel_id' - 'listing_channel_name') AS timing_json
  FROM timing
  CROSS JOIN LATERAL jsonb_array_elements(timing.payload -> 'target_pooled') AS elem
),
target_pooled_enriched AS (
  SELECT COALESCE(jsonb_agg(o.row_json || COALESCE(t.timing_json, '{}'::jsonb) ORDER BY o.row_json ->> 'listing_channel_name'), '[]'::jsonb) AS arr
  FROM target_pooled_old o
  LEFT JOIN target_pooled_timing t ON t.listing_channel_id = o.listing_channel_id
),

target_purpose_old AS (
  SELECT
    (elem ->> 'listing_channel_id')::bigint AS listing_channel_id,
    (elem ->> 'current_purpose_id')::bigint AS current_purpose_id,
    (elem ->> 'purpose_policy_status')      AS purpose_policy_status,
    elem AS row_json
  FROM v210
  CROSS JOIN LATERAL jsonb_array_elements(v210.snapshot -> 'target_user_listing_channel_evidence' -> 'performance_by_listing_channel_by_purpose') AS elem
),
target_purpose_timing AS (
  SELECT
    (elem ->> 'listing_channel_id')::bigint AS listing_channel_id,
    (elem ->> 'current_purpose_id')::bigint AS current_purpose_id,
    (elem ->> 'purpose_policy_status')      AS purpose_policy_status,
    (elem - 'listing_channel_id' - 'listing_channel_name' - 'current_purpose_id' - 'current_purpose_name' - 'purpose_policy_status') AS timing_json
  FROM timing
  CROSS JOIN LATERAL jsonb_array_elements(timing.payload -> 'target_by_purpose') AS elem
),
target_purpose_enriched AS (
  SELECT COALESCE(jsonb_agg(o.row_json || COALESCE(t.timing_json, '{}'::jsonb)
           ORDER BY
             CASE o.purpose_policy_status WHEN 'mapped' THEN 0 WHEN 'missing_purpose' THEN 1 WHEN 'missing_policy' THEN 2 ELSE 3 END,
             o.row_json ->> 'current_purpose_name',
             o.row_json ->> 'listing_channel_name'
         ), '[]'::jsonb) AS arr
  FROM target_purpose_old o
  LEFT JOIN target_purpose_timing t
    ON t.listing_channel_id = o.listing_channel_id
   AND t.current_purpose_id IS NOT DISTINCT FROM o.current_purpose_id
   AND t.purpose_policy_status = o.purpose_policy_status
)
SELECT jsonb_build_object(
  'analytics_definition_version', '2.13',
  'generated_at', to_jsonb(now()),
  'target_user_acquisition_evidence', (SELECT j -> 'target_user_acquisition_evidence' FROM acq),
  'target_user_inventory_segmentation_evidence', (SELECT j -> 'target_user_inventory_segmentation_evidence' FROM seg),
  'target_user_deal_channel_evidence', (SELECT j -> 'target_user_deal_channel_evidence' FROM dch),
  'target_user_listing_channel_evidence',
    (SELECT snapshot -> 'target_user_listing_channel_evidence' FROM v210)
    || jsonb_build_object(
         'performance_by_listing_channel', (SELECT arr FROM target_pooled_enriched),
         'performance_by_listing_channel_by_purpose', (SELECT arr FROM target_purpose_enriched)
       )
)
$$;

REVOKE ALL ON FUNCTION public._build_performance_findings_evidence_v2_13(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._build_performance_findings_evidence_v2_13(int) TO service_role;

COMMENT ON FUNCTION public._build_performance_findings_evidence_v2_13(int) IS
  'The four target_user_* sections the seven realized-performance Insights '
  'rules read, exactly as build_analytics_snapshot_v2_13 carries them '
  '(v2.3/v2.4/v2.5/v2.6 builders + v2.11 target-side per-platform timing), '
  'without the snapshot chain. Target-user sections only — the builders'' '
  'shared sections are computed internally and discarded. SECURITY '
  'INVOKER, service_role only.';

-- ─── 5. Self-scoped MCP wrappers ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.build_listing_evidence_v1_1_for_current_user(
  p_include_decision_evidence boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user int := public.get_app_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No Guitar Tracker user for the current session';
  END IF;
  RETURN public.build_listing_evidence_v1_1(v_user, COALESCE(p_include_decision_evidence, false));
END;
$$;

REVOKE ALL ON FUNCTION public.build_listing_evidence_v1_1_for_current_user(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.build_listing_evidence_v1_1_for_current_user(boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.build_listing_evidence_v1_1_for_current_user(boolean) IS
  'Self-scoped wrapper over build_listing_evidence_v1_1 for the MCP '
  'get_inventory_analysis tool. Always the CALLING user (get_app_user_id()); '
  'no user id parameter exists.';

CREATE OR REPLACE FUNCTION public.pattern_discovery_evidence_v2_13_for_current_user()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user int := public.get_app_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No Guitar Tracker user for the current session';
  END IF;
  RETURN public._build_pattern_discovery_evidence_v2_13(v_user);
END;
$$;

REVOKE ALL ON FUNCTION public.pattern_discovery_evidence_v2_13_for_current_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pattern_discovery_evidence_v2_13_for_current_user() TO authenticated, service_role;

COMMENT ON FUNCTION public.pattern_discovery_evidence_v2_13_for_current_user() IS
  'Self-scoped wrapper over _build_pattern_discovery_evidence_v2_13 (target-'
  'user realized items only) for the MCP get_performance_patterns tool. '
  'Always the CALLING user; no user id parameter exists.';

CREATE OR REPLACE FUNCTION public.performance_findings_evidence_v2_13_for_current_user()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user int := public.get_app_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No Guitar Tracker user for the current session';
  END IF;
  RETURN public._build_performance_findings_evidence_v2_13(v_user);
END;
$$;

REVOKE ALL ON FUNCTION public.performance_findings_evidence_v2_13_for_current_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.performance_findings_evidence_v2_13_for_current_user() TO authenticated, service_role;

COMMENT ON FUNCTION public.performance_findings_evidence_v2_13_for_current_user() IS
  'Self-scoped wrapper over _build_performance_findings_evidence_v2_13 for '
  'the MCP get_performance_patterns tool (Insights performance findings). '
  'Returns target-user sections only. Always the CALLING user.';

CREATE OR REPLACE FUNCTION public.build_listing_demand_evidence_v1_1_for_current_user(
  p_start_date  date,
  p_end_date    date,
  p_trend_weeks int DEFAULT 4
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user int := public.get_app_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No Guitar Tracker user for the current session';
  END IF;
  RETURN public.build_listing_demand_evidence_v1_1(v_user, p_start_date, p_end_date, p_trend_weeks);
END;
$$;

REVOKE ALL ON FUNCTION public.build_listing_demand_evidence_v1_1_for_current_user(date, date, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.build_listing_demand_evidence_v1_1_for_current_user(date, date, int) TO authenticated, service_role;

COMMENT ON FUNCTION public.build_listing_demand_evidence_v1_1_for_current_user(date, date, int) IS
  'Self-scoped wrapper over build_listing_demand_evidence_v1_1 (all '
  'validation — date order, trend weeks 4/8/12 — stays in the builder) for '
  'the MCP get_listing_demand tool. Always the CALLING user.';
