// Server-only. Standalone inventory item writes for ChatGPT / MCP:
//   create_inventory_item  — a normal item (status 'new', exactly like the
//     inventory form's create) or a Historical Insert (the form's Historical
//     import: owned + one synthetic acquisition deal, no cash), WITHOUT any
//     Buy / Sell / Trade draft;
//   update_inventory_item  — partial update of the fields the item form edits.
// Writes go only through the SECURITY INVOKER RPCs create_inventory_item_v1 /
// update_inventory_item_v1 (20261216000000) with the caller's RLS client;
// identity comes only from the token. Idempotent per mutation_id (the
// database replays the saved result) and retried on transient failures with
// the SAME request (writeRetry).
//
// Field rules are shared with create_operation_draft (itemFields.ts, strict
// policy = the inventory form's rules). Protected financial / lifecycle data
// (status, sold date, acquisition / Value In / cost basis, deals, cash,
// listings, leads) is never writable here — those keep their own workflows.
//
// Outcomes: CREATED / APPLIED / NO_CHANGE / REVIEW_REQUIRED (nothing
// written: ambiguity, conflicting stored facts, a possible duplicate, a
// near-duplicate brand, missing required facts) / REJECTED (invalid; nothing
// written). Results return the item as SAVED (read back), not the request.

import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { executeIdempotentMutation, type IdempotentMutationOptions } from '../writeRetry';
import {
  ITEM_CONDITIONS, ITEM_DESCRIPTION_MAX, ITEM_NOTES_MAX, ci, clean, findPossibleDuplicates, isMigrationPending, loadItemLookups,
  maxItemYear, parseWeight, prepareHistorical, prepareItemFields, resolveBrand, resolveItemType, resolveTag, weightView,
  HISTORICAL_DEAL_TYPE, type DuplicateCandidate, type HistoricalInsertInput, type ItemFieldsInput, type ItemLookups, type WeightInput,
} from './itemFields';
import { readInventoryCard, itemUrl, type InventoryCard } from './inventoryCard';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Inputs that look like protected financial / lifecycle data — refused with the workflow that owns them. */
export const PROTECTED_ITEM_FIELDS: Record<string, string> = {
  status: 'Item status follows operations and listings (manage_listing, Buy/Sell/Trade in GT).',
  sold_date: 'The sold date is set by the Sell/Trade operation.',
  value_in: 'Value In / cost is set by the acquisition operation (or historical_insert.value_in when creating a Historical Insert).',
  value_out: 'Value Out is set by the Sell/Trade operation.',
  cost_basis: 'Cost basis comes from the acquisition operation and item expenses.',
  acquisition_value: 'Value In / cost is set by the acquisition operation.',
  acquisition_date: 'The acquired date is the acquisition operation\'s date (historical_insert.acquisition_date only when creating a Historical Insert).',
  acquired_date: 'The acquired date is the acquisition operation\'s date.',
  purchase_price: 'Value In / cost is set by the acquisition operation.',
  realized_profit: 'Realized profit is computed from completed operations.',
  profit: 'Profit is computed from operations.',
  expenses: 'Item expenses are recorded as Expense operations in GT.',
  cash: 'Cash is posted only by operations.',
  deal_id: 'Deals are created by operations.',
  listing: 'Listings are managed with manage_listing.',
  listings: 'Listings are managed with manage_listing.',
  listing_status: 'Listings are managed with manage_listing.',
  asking_price: 'Asking prices are listing terms — use manage_listing.',
  lead_id: 'Leads are managed with record_lead_interaction.',
  user_id: 'Ownership comes from the signed-in user only.',
  id: 'Use item_id to choose the item.',
  photos: 'Photos are uploaded in GT (ChatGPT cannot attach files to an item).',
};

function protectedFieldsIn(input: object): string[] {
  return Object.keys(input).filter((k) => k in PROTECTED_ITEM_FIELDS);
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>).sort().reduce<Record<string, unknown>>((acc, k) => {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) acc[k] = canonical(val);
      return acc;
    }, {});
  }
  return v;
}
export const requestHash = (v: unknown) => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');

const fmtCad = (n: number) => `C$${Number(n).toLocaleString('en-CA', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export interface InventoryWriteContext {
  source?: 'MCP' | 'UI';
  clientLabel?: string | null;
  appOrigin?: string | null;
  retry?: IdempotentMutationOptions;
  now?: Date;
}

async function mutationExists(client: SupabaseClient, mutationId: string): Promise<boolean> {
  const { data, error } = await client.from('inventory_item_mutations').select('id').eq('mutation_id', mutationId).maybeSingle();
  if (error) return false; // ledger not there yet (migration pending) → the RPC call reports it
  return !!data;
}

function dbCode(message: string, codes: readonly string[]): string {
  return codes.find((c) => message.startsWith(c) || message.includes(`${c}:`)) ?? 'WRITE_FAILED';
}
const MIGRATION_PENDING_MESSAGE =
  'Guitar Tracker\'s database does not have the inventory item write functions yet (migration 20261216000000_inventory_item_writes.sql is not applied). Nothing was saved. Ask the user to apply it, or edit the item in GT.';

function itemLine(c: InventoryCard): string {
  return `#${c.item_id} ${[c.year, c.brand, c.model].filter(Boolean).join(' ')}${c.color ? ` — ${c.color}` : ''}`;
}
function cardLines(c: InventoryCard): string[] {
  const lines: string[] = [];
  const push = (label: string, v: string | number | null | undefined) => { if (v != null && v !== '') lines.push(`${label}: ${v}`); };
  push('Type', [c.category, c.type].filter(Boolean).join(' / ') || null);
  push('Serial', c.serial_number);
  push('Condition', c.condition);
  push('Purpose', c.purpose);
  push('Est. sold value', c.estimated_sold_value != null ? fmtCad(c.estimated_sold_value) : null);
  push('Weight', c.weight?.display);
  push('Tags', c.tags.length ? c.tags.join(', ') : null);
  push('Status', c.status);
  return lines;
}

// ═══════════════════════════════════════════════════════════════════════
// create_inventory_item
// ═══════════════════════════════════════════════════════════════════════

export interface CreateInventoryItemInput extends ItemFieldsInput {
  mutation_id: string;
  /** Record an item the user ALREADY OWNS (pre-app) with its own historical acquisition. Omit for a normal new item. */
  historical_insert?: HistoricalInsertInput | null;
  /** The user confirmed this is NOT one of the possible duplicates returned earlier. */
  confirm_not_duplicate?: boolean | null;
}

export type CreateInventoryItemStatus = 'CREATED' | 'REVIEW_REQUIRED' | 'REJECTED';

export interface CreateInventoryItemResult {
  result: CreateInventoryItemStatus;
  /** true = this mutation_id had already created the item (nothing new written). */
  replayed: boolean;
  item_id?: number;
  /** The item as saved (read back). */
  item?: InventoryCard;
  historical_insert?: { deal_id: number; deal_type: string; acquisition_date: string; acquisition_date_defaulted: boolean; value_in: number; method: string; cash_posted: false } | null;
  acquisition_date?: string | null;
  /** Required fields that are still unknown (REVIEW_REQUIRED MISSING_REQUIRED_FIELDS) — ask the user; never invent them. */
  missing?: string[];
  /** Optional facts left empty — fine; add them later with update_inventory_item when known. */
  empty_optional_fields?: string[];
  possible_duplicates?: DuplicateCandidate[];
  brand_candidates?: { id: number; name: string }[];
  url?: string | null;
  headline: string;
  lines: string[];
  warnings: string[];
  reason?: string;
  message?: string;
}

function createRejected(reason: string, message: string, warnings: string[] = []): CreateInventoryItemResult {
  return { result: 'REJECTED', replayed: false, headline: '🔴 Inventory item: REJECTED', lines: [message], warnings, reason, message };
}
function createReview(reason: string, message: string, extra: Partial<CreateInventoryItemResult> = {}, warnings: string[] = []): CreateInventoryItemResult {
  return { result: 'REVIEW_REQUIRED', replayed: false, headline: '🟡 Inventory item: REVIEW REQUIRED — nothing saved', lines: [message], warnings, reason, message, ...extra };
}

const CREATE_DB_CODES = ['MUTATION_ID_REUSED', 'VALIDATION_ERROR', 'NOT_AUTHENTICATED'] as const;

export async function createInventoryItem(client: SupabaseClient, input: CreateInventoryItemInput, ctx: InventoryWriteContext = {}): Promise<CreateInventoryItemResult> {
  if (typeof input.mutation_id !== 'string' || !UUID_RE.test(input.mutation_id)) return createRejected('VALIDATION_ERROR', 'mutation_id must be a UUID (one per new item; reuse it on retries).');
  const prot = protectedFieldsIn(input);
  if (prot.length) return createRejected('PROTECTED_FIELD', `${prot.join(', ')} cannot be set here. ${prot.map((k) => PROTECTED_ITEM_FIELDS[k]).join(' ')}`);

  const replay = await mutationExists(client, input.mutation_id);
  const lookups = await loadItemLookups(client);
  const prepared = prepareItemFields(lookups, input, { mode: 'strict', label: 'Item', now: ctx.now });
  if (!prepared.ok) {
    if (prepared.reason === 'BRAND_REVIEW') return createReview('BRAND_REVIEW', prepared.message, { brand_candidates: prepared.candidates });
    return createRejected(prepared.reason, prepared.message);
  }
  const warnings = [...prepared.warnings];

  const isHistorical = input.historical_insert != null;
  let historical: ReturnType<typeof prepareHistorical> | null = null;
  const missing = [...prepared.missing];
  if (isHistorical) {
    historical = prepareHistorical(input.historical_insert, 'Item', ctx.now, prepared.request.year);
    if (!historical.ok && historical.reason === 'VALIDATION_ERROR') return createRejected('VALIDATION_ERROR', historical.message);
    if (!historical.ok && historical.reason === 'MISSING') {
      missing.push(...historical.missing);
      if (historical.message) warnings.push(historical.message);
    }
  }
  if (missing.length) {
    return createReview('MISSING_REQUIRED_FIELDS',
      `Guitar Tracker needs ${missing.join(', ')} to create this item (the same fields the inventory form requires). Ask the user — never guess them — then re-send the same request with the same mutation_id plus the missing values.`,
      { missing }, warnings);
  }

  // Possible duplicate of an item already in GT (skipped for a retry of an already-applied request).
  if (!replay && !input.confirm_not_duplicate) {
    const dups = await findPossibleDuplicates(client, lookups, prepared.request);
    if (dups.length) {
      return createReview('POSSIBLE_DUPLICATE',
        `This may already be in Guitar Tracker: ${dups.map((d) => `${d.label} (${d.status}, same ${d.matched_on === 'serial_number' ? 'serial number' : 'brand + model'})`).join('; ')}. Use update_inventory_item on the existing item, or — only if the user confirms it is a different physical item — re-send with confirm_not_duplicate: true.`,
        { possible_duplicates: dups }, warnings);
    }
  }

  const histReq = historical && historical.ok ? historical.request : null;
  const p_request = {
    mutation_id: input.mutation_id, request_hash: requestHash({ ...input, mutation_id: undefined }), source: ctx.source ?? 'MCP',
    client_label: ctx.clientLabel ?? null, item: prepared.request, historical: histReq,
  };
  const { response: { data, error }, attempts, exhausted } = await executeIdempotentMutation(
    'create_inventory_item_v1', () => client.rpc('create_inventory_item_v1', { p_request }), ctx.retry);
  if (error) {
    if (isMigrationPending(error)) return createRejected('MIGRATION_PENDING', MIGRATION_PENDING_MESSAGE, warnings);
    const code = dbCode(error.message, CREATE_DB_CODES);
    const detail = error.message.replace(/^[A-Z_]+:\s*/, '');
    return createRejected(code, code === 'WRITE_FAILED'
      ? `Could not save the item${exhausted ? ` after ${attempts} attempts` : ''}: ${error.message}. Nothing was saved; retry with the SAME mutation_id.`
      : code === 'MUTATION_ID_REUSED' ? `${detail}. Use a new mutation_id for a new item.` : detail, warnings);
  }
  const r = data as { status: 'OK' | 'REPLAY'; item_id: number; historical: { deal_id: number; deal_type: string; acquisition_date: string; value_in: number; method: string } | null };
  const replayed = r.status === 'REPLAY' && attempts === 1;
  const card = await readInventoryCard(client, r.item_id, ctx.appOrigin);
  // Defaulted = the request carried no acquisition_date (deterministic from the input, so a replay reports the same).
  const dateDefaulted = !clean(input.historical_insert?.acquisition_date ?? null);
  const hist = r.historical ? { ...r.historical, acquisition_date_defaulted: dateDefaulted, value_in: Number(r.historical.value_in), cash_posted: false as const } : null;

  const OPTIONAL: [keyof InventoryCard, string][] = [['year', 'year'], ['color', 'color'], ['serial_number', 'serial_number'], ['weight', 'weight'], ['description', 'description'], ['notes', 'notes']];
  const emptyOptional = card ? OPTIONAL.filter(([k]) => card[k] == null).map(([, n]) => n) : [];
  if (card && !card.supports_weight_and_description && (input.weight != null || clean(input.description))) {
    warnings.push('Weight / description could not be stored (database migration pending).');
  }

  const lines: string[] = card ? [itemLine(card), ...cardLines(card)] : [`Item #${r.item_id}`];
  if (hist) lines.push(`Historical Insert: ${hist.deal_type} · acquired ${hist.acquisition_date}${hist.acquisition_date_defaulted ? ' (default — real date unknown)' : ''} · Value In ${fmtCad(hist.value_in)} · no cash posted`);
  else lines.push('Status: new — a normal item; no acquisition operation and no cash were recorded (exactly like creating it in the inventory form).');
  const url = card?.url ?? itemUrl(ctx.appOrigin, r.item_id);
  if (url) lines.push(url);

  return {
    result: 'CREATED', replayed, item_id: r.item_id, ...(card ? { item: card } : {}),
    historical_insert: hist, acquisition_date: hist?.acquisition_date ?? null,
    empty_optional_fields: emptyOptional, url,
    headline: replayed ? '⚪ Inventory item already created (same mutation_id)' : hist ? '🟢 Inventory item created (Historical Insert)' : '🟢 Inventory item created',
    lines, warnings,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// update_inventory_item
// ═══════════════════════════════════════════════════════════════════════

export const TEXT_MODES = ['append', 'replace'] as const;
export type TextMode = (typeof TEXT_MODES)[number];
export interface TextChange { mode: TextMode; text: string }

/** Stored identity facts: changing or clearing a non-empty one needs the field in confirm_overwrite. */
export const CONFLICT_CHECKED_FIELDS = ['brand', 'model', 'year', 'color', 'serial_number', 'weight', 'description', 'notes'] as const;
export type ConflictCheckedField = (typeof CONFLICT_CHECKED_FIELDS)[number];

export interface UpdateInventoryItemInput {
  mutation_id: string;
  item_id: number;
  brand?: string;
  model?: string;
  year?: number | null;
  color?: string | null;
  category?: string;
  type?: string;
  condition?: string;
  purpose?: string;
  serial_number?: string | null;
  weight?: WeightInput | null;
  estimated_sold_value?: number;
  /** append adds a new paragraph (never destroys existing text); replace overwrites; null clears. */
  description?: TextChange | null;
  notes?: TextChange | null;
  tags_add?: string[];
  tags_remove?: string[];
  /** Fields whose existing non-empty value the user explicitly asked to change / clear. */
  confirm_overwrite?: ConflictCheckedField[];
  confirm_new_brand?: boolean;
}

export type UpdateInventoryItemStatus = 'APPLIED' | 'NO_CHANGE' | 'REVIEW_REQUIRED' | 'REJECTED';

export interface FieldChange { field: string; before: unknown; after: unknown }
export interface FieldConflict { field: ConflictCheckedField; stored: unknown; requested: unknown }

export interface UpdateInventoryItemResult {
  result: UpdateInventoryItemStatus;
  replayed: boolean;
  item_id?: number;
  /** Field-by-field before → after, from the saved item. */
  changes?: FieldChange[];
  tags_added?: string[];
  tags_removed?: string[];
  /** REVIEW_REQUIRED CONFLICTING_VALUE: stored facts the request would change — ask the user. */
  conflicts?: FieldConflict[];
  brand_candidates?: { id: number; name: string }[];
  /** The item as saved after the update (read back). */
  item?: InventoryCard;
  url?: string | null;
  headline: string;
  lines: string[];
  warnings: string[];
  reason?: string;
  message?: string;
}

function updRejected(reason: string, message: string, warnings: string[] = []): UpdateInventoryItemResult {
  return { result: 'REJECTED', replayed: false, headline: '🔴 Item update: REJECTED', lines: [message], warnings, reason, message };
}
function updReview(reason: string, message: string, extra: Partial<UpdateInventoryItemResult> = {}): UpdateInventoryItemResult {
  return { result: 'REVIEW_REQUIRED', replayed: false, headline: '🟡 Item update: REVIEW REQUIRED — nothing saved', lines: [message], warnings: [], reason, message, ...extra };
}

const UPDATE_DB_CODES = ['MUTATION_ID_REUSED', 'VALIDATION_ERROR', 'PROTECTED_FIELD', 'ITEM_NOT_FOUND', 'CONCURRENT_UPDATE', 'NOT_AUTHENTICATED'] as const;

const sameText = (a: string | null | undefined, b: string | null | undefined) => ci(a) === ci(b);
const normSerial = (s: string | null | undefined) => ci(s).replace(/[\s-]+/g, '');

interface Plan {
  set: Record<string, unknown>;
  expected: Record<string, unknown>;
  tagsAdd: { id: number; name: string }[];
  tagsRemove: { id: number; name: string }[];
  conflicts: FieldConflict[];
  warnings: string[];
}

/** Pure: the update plan from the stored row + request. Throws { reject } / { review } as plain objects. */
export function planItemUpdate(
  l: ItemLookups,
  row: Record<string, unknown>,
  currentTagIds: number[],
  input: UpdateInventoryItemInput,
  now: Date = new Date(),
): Plan | { reject: { reason: string; message: string } } | { review: { reason: string; message: string; candidates?: { id: number; name: string }[] } } {
  const confirm = new Set(input.confirm_overwrite ?? []);
  const set: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  const conflicts: FieldConflict[] = [];
  const warnings: string[] = [];
  const has = (k: keyof UpdateInventoryItemInput) => Object.prototype.hasOwnProperty.call(input, k) && input[k] !== undefined;
  const supportsNew = 'weight_kg' in row && 'description' in row;
  const touch = (col: string, value: unknown) => { set[col] = value; expected[col] = row[col] ?? null; };
  /** Stored non-empty + different → conflict unless confirmed. Returns true when the change may proceed. */
  const guard = (field: ConflictCheckedField, stored: unknown, requested: unknown, equal: boolean): boolean => {
    if (equal) return false;
    if (stored != null && stored !== '' && !confirm.has(field)) { conflicts.push({ field, stored, requested }); return false; }
    return true;
  };

  if (has('brand')) {
    const name = clean(input.brand);
    if (!name) return { reject: { reason: 'VALIDATION_ERROR', message: 'brand cannot be cleared.' } };
    const b = resolveBrand(l, name);
    if (b.kind === 'SIMILAR' && !input.confirm_new_brand) {
      return { review: { reason: 'BRAND_REVIEW', candidates: b.candidates, message: `Brand "${name}" is not a Guitar Tracker brand but is close to ${b.candidates.map((c) => `"${c.name}"`).join(', ')}. Use the existing brand name, or — only if the user confirms it is a different brand — re-send with confirm_new_brand: true.` } };
    }
    const storedName = l.brands.find((x) => x.id === row.brand_id)?.name ?? null;
    const equal = b.kind === 'EXISTING' && b.id === row.brand_id;
    if (guard('brand', storedName, name, equal)) {
      if (b.kind === 'EXISTING') touch('brand_id', b.id);
      else { set.brand_name = name; expected.brand_id = row.brand_id; warnings.push(`New brand "${name}" will be created.`); }
    }
  }
  if (has('model')) {
    const m = clean(input.model);
    if (!m) return { reject: { reason: 'VALIDATION_ERROR', message: 'model cannot be cleared.' } };
    if (m.length > 200) return { reject: { reason: 'VALIDATION_ERROR', message: 'model is too long (max 200 characters).' } };
    if (guard('model', row.model, m, m === row.model)) touch('model', m);
  }
  if (has('year')) {
    const y = input.year ?? null;
    const maxYear = maxItemYear(now);
    if (y != null && (!Number.isInteger(y) || y < 1900 || y > maxYear)) return { reject: { reason: 'VALIDATION_ERROR', message: `year must be a whole number between 1900 and ${maxYear}, or null to clear.` } };
    if (guard('year', row.year, y, (row.year ?? null) === y)) touch('year', y);
  }
  if (has('color')) {
    const c = clean(input.color ?? null);
    if (guard('color', row.color, c, (row.color ?? null) === c)) touch('color', c);
  }
  if (has('serial_number')) {
    const s = clean(input.serial_number ?? null);
    if (s && s.length > 100) return { reject: { reason: 'VALIDATION_ERROR', message: 'serial_number is too long (max 100 characters).' } };
    const equal = s == null ? row.serial_number == null : (row.serial_number != null && normSerial(row.serial_number as string) === normSerial(s));
    if (guard('serial_number', row.serial_number, s, equal)) touch('serial_number', s);
  }
  if (has('weight')) {
    if (!supportsNew) return { reject: { reason: 'MIGRATION_PENDING', message: MIGRATION_PENDING_MESSAGE } };
    const w = parseWeight(input.weight ?? null);
    if ('error' in w) return { reject: { reason: 'VALIDATION_ERROR', message: w.error } };
    const stored = row.weight_kg == null ? null : Number(row.weight_kg);
    if (guard('weight', weightView(stored)?.display ?? null, weightView(w.kg)?.display ?? null, stored === w.kg)) touch('weight_kg', w.kg);
  }
  if (has('category') || has('type')) {
    if (!clean(input.type ?? null)) return { reject: { reason: 'VALIDATION_ERROR', message: 'Give type (optionally with category) to change the item type; the category follows the type. The type cannot be cleared.' } };
    const t = resolveItemType(l, clean(input.category ?? null), clean(input.type ?? null));
    if (t.subtype_id == null) {
      const cat = clean(input.category ?? null) ? l.categories.find((c) => ci(c.name) === ci(input.category) || ci(c.name).replace(/s$/, '') === ci(input.category).replace(/s$/, '')) : null;
      const options = (cat ? l.subtypes.filter((s) => s.category_id === cat.id) : l.subtypes).map((s) => s.name).join(', ');
      return { reject: { reason: 'INVALID_REFERENCE', message: `"${[clean(input.category ?? null), clean(input.type ?? null)].filter(Boolean).join(' / ')}" is not a Guitar Tracker type. Use one of: ${options}.` } };
    }
    if (t.note) warnings.push(`Type "${clean(input.type ?? null)}" saved as the GT type "${l.subtypes.find((s) => s.id === t.subtype_id)?.name}".`);
    if (row.item_subtype_id !== t.subtype_id) touch('item_subtype_id', t.subtype_id);
  }
  if (has('condition')) {
    const c = ITEM_CONDITIONS.find((x) => ci(x) === ci(input.condition)) ?? null;
    if (!c) return { reject: { reason: clean(input.condition ?? null) ? 'INVALID_REFERENCE' : 'VALIDATION_ERROR', message: `condition must be one of ${ITEM_CONDITIONS.join(', ')} (it cannot be cleared).` } };
    if (row.condition !== c) touch('condition', c);
  }
  if (has('purpose')) {
    const p = l.purposes.find((x) => ci(x.name) === ci(input.purpose)) ?? null;
    if (!p) return { reject: { reason: clean(input.purpose ?? null) ? 'INVALID_REFERENCE' : 'VALIDATION_ERROR', message: `purpose must be one of ${l.purposes.map((x) => x.name).join(', ')} (it cannot be cleared).` } };
    if (row.purpose_id !== p.id) touch('purpose_id', p.id);
  }
  if (has('estimated_sold_value')) {
    const v = input.estimated_sold_value;
    if (v == null || !(Number.isFinite(v) && v > 0 && v <= 10_000_000)) return { reject: { reason: 'VALIDATION_ERROR', message: 'estimated_sold_value must be greater than 0 (it is required and cannot be cleared).' } };
    if (row.estimated_sold_value == null || Number(row.estimated_sold_value) !== v) touch('estimated_sold_value', v);
  }
  for (const field of ['description', 'notes'] as const) {
    if (!has(field)) continue;
    if (field === 'description' && !supportsNew) return { reject: { reason: 'MIGRATION_PENDING', message: MIGRATION_PENDING_MESSAGE } };
    const max = field === 'description' ? ITEM_DESCRIPTION_MAX : ITEM_NOTES_MAX;
    const change = input[field];
    const stored = (row[field] as string | null) ?? null;
    let next: string | null;
    if (change === null) next = null;
    else {
      if (!change || !TEXT_MODES.includes(change.mode) || typeof change.text !== 'string') return { reject: { reason: 'VALIDATION_ERROR', message: `${field} must be { mode: "append" | "replace", text } or null to clear.` } };
      const text = clean(change.text);
      if (!text) return { reject: { reason: 'VALIDATION_ERROR', message: `${field}.text is empty (use null to clear).` } };
      if (change.mode === 'append') {
        if (stored && ci(stored).includes(ci(text))) { warnings.push(`${field}: that text is already there — not appended again.`); continue; }
        next = stored ? `${stored.trimEnd()}\n\n${text}` : text;
      } else next = text;
    }
    if (next && next.length > max) return { reject: { reason: 'VALIDATION_ERROR', message: `${field} would be too long (max ${max} characters).` } };
    if (sameText(stored, next) && (stored ?? null) === (next ?? null)) continue;
    // append never overwrites; replace / clear of existing text needs confirmation.
    const destructive = !(change && change.mode === 'append');
    if (destructive ? guard(field, stored, next, false) : true) touch(field, next);
  }

  const tagsAdd: { id: number; name: string }[] = [];
  const tagsRemove: { id: number; name: string }[] = [];
  for (const name of input.tags_add ?? []) {
    if (!clean(name)) continue;
    const t = resolveTag(l, name);
    if (!t) return { reject: { reason: 'INVALID_REFERENCE', message: `Tag "${clean(name)}" does not exist in Guitar Tracker (tags are managed in GT). Existing tags: ${l.tags.map((x) => x.name).join(', ')}.` } };
    if (currentTagIds.includes(t.id)) { warnings.push(`Tag "${t.name}" is already on the item.`); continue; }
    if (!tagsAdd.some((x) => x.id === t.id)) tagsAdd.push(t);
  }
  for (const name of input.tags_remove ?? []) {
    if (!clean(name)) continue;
    const t = resolveTag(l, name);
    if (!t || !currentTagIds.includes(t.id)) { warnings.push(`Tag "${clean(name)}" is not on the item — nothing to remove.`); continue; }
    if (tagsAdd.some((x) => x.id === t.id)) return { reject: { reason: 'VALIDATION_ERROR', message: `Tag "${t.name}" is both added and removed.` } };
    if (!tagsRemove.some((x) => x.id === t.id)) tagsRemove.push(t);
  }

  return { set, expected, tagsAdd, tagsRemove, conflicts, warnings };
}

const COLUMN_TO_FIELD: Record<string, string> = {
  brand_id: 'brand', item_subtype_id: 'type', purpose_id: 'purpose', weight_kg: 'weight',
};

function cardValue(card: InventoryCard | null, field: string): unknown {
  if (!card) return null;
  switch (field) {
    case 'brand': return card.brand;
    case 'type': return [card.category, card.type].filter(Boolean).join(' / ') || null;
    case 'purpose': return card.purpose;
    case 'weight': return card.weight?.display ?? null;
    default: return (card as unknown as Record<string, unknown>)[field] ?? null;
  }
}

export async function updateInventoryItem(client: SupabaseClient, input: UpdateInventoryItemInput, ctx: InventoryWriteContext = {}): Promise<UpdateInventoryItemResult> {
  if (typeof input.mutation_id !== 'string' || !UUID_RE.test(input.mutation_id)) return updRejected('VALIDATION_ERROR', 'mutation_id must be a UUID (one per logical update; reuse it on retries).');
  if (!Number.isInteger(input.item_id) || input.item_id <= 0) return updRejected('VALIDATION_ERROR', 'item_id must be a positive item id (from search_inventory / get_item_context).');
  const prot = protectedFieldsIn(input);
  if (prot.length) return updRejected('PROTECTED_FIELD', `${prot.join(', ')} cannot be changed here. ${prot.map((k) => PROTECTED_ITEM_FIELDS[k]).join(' ')}`);
  const badConfirm = (input.confirm_overwrite ?? []).filter((f) => !(CONFLICT_CHECKED_FIELDS as readonly string[]).includes(f));
  if (badConfirm.length) return updRejected('VALIDATION_ERROR', `confirm_overwrite accepts only ${CONFLICT_CHECKED_FIELDS.join(', ')}.`);

  const replay = await mutationExists(client, input.mutation_id);
  const lookups = await loadItemLookups(client);
  const hash = requestHash({ ...input, mutation_id: undefined });

  for (let pass = 1; pass <= 2; pass++) {
    const before = await readInventoryCard(client, input.item_id, ctx.appOrigin);
    if (!before) return updRejected('ITEM_NOT_FOUND', `Item #${input.item_id} was not found (it does not exist or is not yours). Use search_inventory to find the right item.`);

    let p_request: Record<string, unknown>;
    let plan: Plan | null = null;
    if (replay) {
      // A retry of an applied update: the database replays the saved result; nothing is re-planned.
      p_request = { mutation_id: input.mutation_id, request_hash: hash, item_id: input.item_id, set: {}, expected: {}, tags_add: [], tags_remove: [] };
    } else {
      const [{ data: row, error: rowErr }, { data: tagRows, error: tagErr }] = await Promise.all([
        client.from('inventory_items').select('*').eq('id', input.item_id).maybeSingle(),
        client.from('inventory_item_tags').select('tag_id').eq('item_id', input.item_id),
      ]);
      if (rowErr || tagErr) throw new Error(`inventory item read: ${(rowErr ?? tagErr)!.message}`);
      if (!row) return updRejected('ITEM_NOT_FOUND', `Item #${input.item_id} was not found.`);
      const planned = planItemUpdate(lookups, row as Record<string, unknown>, (tagRows ?? []).map((t) => t.tag_id as number), input, ctx.now);
      if ('reject' in planned) return updRejected(planned.reject.reason, planned.reject.message);
      if ('review' in planned) return updReview(planned.review.reason, planned.review.message, { item_id: input.item_id, brand_candidates: planned.review.candidates, item: before, url: before.url });
      plan = planned;
      if (plan.conflicts.length) {
        return updReview('CONFLICTING_VALUE',
          `The item already has a different value for ${plan.conflicts.map((c) => `${c.field} (stored: ${JSON.stringify(c.stored)}, new: ${JSON.stringify(c.requested)})`).join('; ')}. Nothing was saved. Ask the user which is right; if they confirm the change, re-send the same request with the same mutation_id plus confirm_overwrite: [${plan.conflicts.map((c) => `"${c.field}"`).join(', ')}]. (To ADD text to description/notes use mode "append" — it never overwrites.)`,
          { item_id: input.item_id, conflicts: plan.conflicts, item: before, url: before.url });
      }
      if (Object.keys(plan.set).length === 0 && plan.tagsAdd.length === 0 && plan.tagsRemove.length === 0) {
        return {
          result: 'NO_CHANGE', replayed: false, item_id: input.item_id, changes: [], tags_added: [], tags_removed: [], item: before, url: before.url,
          headline: '⚪ Item update: NO CHANGE (already saved that way)', lines: [itemLine(before), ...cardLines(before)], warnings: plan.warnings,
        };
      }
      p_request = {
        mutation_id: input.mutation_id, request_hash: hash, source: ctx.source ?? 'MCP', client_label: ctx.clientLabel ?? null,
        item_id: input.item_id, set: plan.set, expected: plan.expected,
        tags_add: plan.tagsAdd.map((t) => t.id), tags_remove: plan.tagsRemove.map((t) => t.id),
      };
    }

    const { response: { data, error }, attempts, exhausted } = await executeIdempotentMutation(
      'update_inventory_item_v1', () => client.rpc('update_inventory_item_v1', { p_request }), ctx.retry);
    if (error) {
      if (isMigrationPending(error)) return updRejected('MIGRATION_PENDING', MIGRATION_PENDING_MESSAGE);
      const code = dbCode(error.message, UPDATE_DB_CODES);
      if (code === 'CONCURRENT_UPDATE' && pass === 1) continue; // the item changed under us: re-read and decide again, once
      const detail = error.message.replace(/^[A-Z_]+:\s*/, '');
      return updRejected(code, code === 'WRITE_FAILED'
        ? `Could not save the update${exhausted ? ` after ${attempts} attempts` : ''}: ${error.message}. Nothing was saved; retry with the SAME mutation_id.`
        : code === 'MUTATION_ID_REUSED' ? `${detail}. Use a new mutation_id for a new update.`
        : code === 'ITEM_NOT_FOUND' ? `Item #${input.item_id} was not found.` : detail);
    }
    const r = data as { status: 'OK' | 'REPLAY'; item_id: number; changed_fields: string[]; tags_added: number[]; tags_removed: number[]; before: Record<string, unknown> };
    const replayed = r.status === 'REPLAY' && attempts === 1;
    const after = await readInventoryCard(client, input.item_id, ctx.appOrigin);
    const fields = Array.from(new Set((r.changed_fields ?? []).map((c) => COLUMN_TO_FIELD[c] ?? c)));
    const changes: FieldChange[] = fields.map((f) => ({ field: f, before: replay ? null : cardValue(before, f), after: cardValue(after, f) }));
    const tagName = (id: number) => lookups.tags.find((t) => t.id === id)?.name ?? `#${id}`;
    const tagsAdded = (r.tags_added ?? []).map(tagName);
    const tagsRemoved = (r.tags_removed ?? []).map(tagName);

    const lines: string[] = after ? [itemLine(after)] : [`Item #${input.item_id}`];
    for (const c of changes) {
      const show = (v: unknown) => (v == null || v === '' ? '—' : typeof v === 'string' && v.length > 80 ? `${v.slice(0, 77)}…` : String(v));
      lines.push(replay ? `${c.field}: ${show(c.after)}` : `${c.field}: ${show(c.before)} → ${show(c.after)}`);
    }
    if (tagsAdded.length) lines.push(`Tags added: ${tagsAdded.join(', ')}`);
    if (tagsRemoved.length) lines.push(`Tags removed: ${tagsRemoved.join(', ')}`);
    if (after?.url) lines.push(after.url);

    return {
      result: 'APPLIED', replayed, item_id: input.item_id, changes, tags_added: tagsAdded, tags_removed: tagsRemoved,
      ...(after ? { item: after } : {}), url: after?.url ?? itemUrl(ctx.appOrigin, input.item_id),
      headline: replayed ? '⚪ Item update already applied (same mutation_id)' : '🟢 Item updated',
      lines, warnings: plan?.warnings ?? [],
    };
  }
  return updRejected('CONCURRENT_UPDATE', 'The item kept changing while it was being updated. Nothing was saved; read it again with get_item_context and retry with a NEW mutation_id.');
}

export { HISTORICAL_DEAL_TYPE };
