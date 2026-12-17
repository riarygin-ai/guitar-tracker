// Shared inventory-item field rules for every MCP write that creates or
// changes an item: create_inventory_item, update_inventory_item and
// create_operation_draft (incoming items + outgoing_new_items). One place
// resolves names to ids (brand, category/type, purpose, tags), validates
// values and converts weight — the draft tool no longer keeps its own copy.
//
// Two policies over the same rules:
//   strict  — the inventory form's own rules (standalone create, Historical
//             Insert, update): brand, model, type, condition, purpose and
//             estimated sold value are required; an unknown type / condition
//             / purpose / tag is an INVALID_REFERENCE (nothing written).
//   capture — operation-draft incoming items ("capture permissive,
//             finalization strict"): only brand + model required; a fact GT
//             cannot store as given is kept verbatim in the item notes and
//             reported as a warning, never guessed.
// Reference data is never created silently: tags are admin-managed and only
// existing ones are used; a brand name close to an existing brand ("Fender
// USA" vs "Fender") needs review instead of becoming a near-duplicate.
//
// Pure except loadItemLookups (one batch of RLS-scoped reads).

import type { SupabaseClient } from '@supabase/supabase-js';

export const ITEM_CONDITIONS = ['Mint', 'Excellent', 'Very Good', 'Good', 'Fair'] as const;
export const WEIGHT_UNITS = ['kg', 'lb'] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];
export const LB_TO_KG = 0.45359237;
export const ITEM_WEIGHT_MAX_KG = 500;
export const ITEM_DESCRIPTION_MAX = 4000;
export const ITEM_NOTES_MAX = 10000;
export const ITEM_VALUE_MAX = 10_000_000;
export const HISTORICAL_METHODS = ['purchase', 'trade', 'unknown'] as const;
export type HistoricalMethod = (typeof HISTORICAL_METHODS)[number];

export const ci = (s: string | null | undefined) => (s ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export const clean = (s: string | null | undefined) => { const t = (s ?? '').trim(); return t ? t : null; };
const singular = (s: string) => s.replace(/s$/, '');
const alnum = (s: string) => ci(s).replace(/[^a-z0-9]+/g, '');

// ── Weight ───────────────────────────────────────────────────────────────
// Canonical storage: kilograms, gram precision (inventory_items.weight_kg numeric(7,3)).

export interface WeightInput { value: number; unit: WeightUnit }

/** kg (3 decimals) from a value in kg or lb. */
export function weightToKg(value: number, unit: WeightUnit): number {
  const kg = unit === 'lb' ? value * LB_TO_KG : value;
  return Math.round(kg * 1000) / 1000;
}
export function kgToLb(kg: number): number {
  return Math.round((kg / LB_TO_KG) * 100) / 100;
}
export interface WeightView { kg: number; lb: number; display: string }
export function weightView(kg: number | string | null | undefined): WeightView | null {
  if (kg == null || kg === '') return null;
  const n = Number(kg);
  if (!Number.isFinite(n) || n <= 0) return null;
  const lb = kgToLb(n);
  return { kg: n, lb, display: `${n.toLocaleString('en-CA', { maximumFractionDigits: 3 })} kg (${lb.toLocaleString('en-CA', { maximumFractionDigits: 2 })} lb)` };
}
/** Validated weight in kg, or an error message. */
export function parseWeight(w: WeightInput | null | undefined): { kg: number | null } | { error: string } {
  if (w == null) return { kg: null };
  if (typeof w !== 'object' || !WEIGHT_UNITS.includes(w.unit) || typeof w.value !== 'number' || !Number.isFinite(w.value) || w.value <= 0) {
    return { error: 'weight must be { value: a positive number, unit: "kg" | "lb" } (omit it when unknown).' };
  }
  const kg = weightToKg(w.value, w.unit);
  if (kg <= 0 || kg > ITEM_WEIGHT_MAX_KG) return { error: `weight must be greater than 0 and at most ${ITEM_WEIGHT_MAX_KG} kg.` };
  return { kg };
}

/** The inventory form's year rule: 1900 … next calendar year. */
export function maxItemYear(now: Date = new Date()): number {
  return now.getFullYear() + 1;
}

// ── Lookups ──────────────────────────────────────────────────────────────

export interface ItemLookups {
  brands: { id: number; name: string }[];
  categories: { id: number; name: string }[];
  subtypes: { id: number; name: string; category_id: number }[];
  purposes: { id: number; name: string }[];
  tags: { id: number; name: string }[];
}

export async function loadItemLookups(client: SupabaseClient): Promise<ItemLookups> {
  const [br, cat, st, pu, tg] = await Promise.all([
    client.from('brands').select('id, name'),
    client.from('item_categories').select('id, name').eq('is_active', true),
    client.from('item_subtypes').select('id, name, category_id').eq('is_active', true),
    client.from('item_purposes').select('id, name').eq('is_active', true),
    client.from('inventory_tags').select('id, name').eq('is_active', true),
  ]);
  const err = br.error ?? cat.error ?? st.error ?? pu.error ?? tg.error;
  if (err) throw new Error(`lookups: ${err.message}`);
  return {
    brands: (br.data ?? []) as ItemLookups['brands'], categories: (cat.data ?? []) as ItemLookups['categories'],
    subtypes: (st.data ?? []) as ItemLookups['subtypes'], purposes: (pu.data ?? []) as ItemLookups['purposes'],
    tags: (tg.data ?? []) as ItemLookups['tags'],
  };
}

/**
 * Category / type → item_subtype_id. Exact (case-insensitive) type name; or,
 * within the given category, the ONE type whose name appears as a word of
 * the text ("Distortion pedal" in Pedals → Pedal). Otherwise unresolved.
 */
export function resolveItemType(l: Pick<ItemLookups, 'categories' | 'subtypes'>, category: string | null, type: string | null):
  { subtype_id: number | null; note: string | null; warning: string | null } {
  if (!category && !type) return { subtype_id: null, note: null, warning: null };
  const cat = category ? l.categories.find((c) => ci(c.name) === ci(category) || singular(ci(c.name)) === singular(ci(category))) ?? null : null;
  const pool = cat ? l.subtypes.filter((s) => s.category_id === cat.id) : l.subtypes;
  const shown = `${category ?? ''}${category && type ? ' / ' : ''}${type ?? ''}`;
  if (type) {
    const exact = pool.filter((s) => ci(s.name) === ci(type));
    if (exact.length === 1) return { subtype_id: exact[0].id, note: null, warning: null };
    if (cat) {
      const words = new Set(ci(type).split(/[^a-z0-9]+/).filter(Boolean).map(singular));
      const partial = pool.filter((s) => s.name.toLowerCase() !== 'other' && words.has(singular(ci(s.name))));
      if (partial.length === 1) return { subtype_id: partial[0].id, note: `Type: ${type}`, warning: null };
    }
  }
  const options = (cat ? pool : l.subtypes).map((s) => s.name).join(', ');
  return {
    subtype_id: null,
    note: `Category / type (as captured): ${shown}`,
    warning: `Item type "${shown}" is not a Guitar Tracker type — left empty (set it in GT${options ? `; types: ${options}` : ''}).`,
  };
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

export type BrandResolution =
  | { kind: 'EXISTING'; id: number; name: string }
  | { kind: 'NEW'; name: string }
  | { kind: 'SIMILAR'; name: string; candidates: { id: number; name: string }[] };

/**
 * Same name (case/space-insensitive) or same letters+digits ("E.S.P." = "ESP")
 * → that brand. A name that contains / is contained in an existing brand, or
 * is a near-spelling of one, → SIMILAR (review). Otherwise NEW (created on
 * save, as the inventory form does).
 */
export function resolveBrand(l: Pick<ItemLookups, 'brands'>, name: string): BrandResolution {
  const want = clean(name) ?? '';
  const exact = l.brands.filter((b) => ci(b.name) === ci(want)).sort((a, b) => a.id - b.id);
  if (exact.length) return { kind: 'EXISTING', id: exact[0].id, name: exact[0].name };
  const key = alnum(want);
  const same = l.brands.filter((b) => alnum(b.name) === key && key.length > 0).sort((a, b) => a.id - b.id);
  if (same.length) return { kind: 'EXISTING', id: same[0].id, name: same[0].name };
  const candidates = l.brands.filter((b) => {
    const k = alnum(b.name);
    if (!k || !key) return false;
    if (Math.min(k.length, key.length) >= 3 && (k.includes(key) || key.includes(k))) return true;
    const maxDist = Math.min(k.length, key.length) >= 5 ? 2 : Math.min(k.length, key.length) >= 3 ? 1 : 0;
    return maxDist > 0 && levenshtein(k, key) <= maxDist;
  }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 5);
  if (candidates.length) return { kind: 'SIMILAR', name: want, candidates };
  return { kind: 'NEW', name: want };
}

/** Existing tag by name (case-insensitive), or null. */
export function resolveTag(l: Pick<ItemLookups, 'tags'>, name: string): { id: number; name: string } | null {
  return l.tags.find((t) => ci(t.name) === ci(name)) ?? null;
}

// ── Item fields → database request ──────────────────────────────────────

export interface ItemFieldsInput {
  brand?: string | null;
  model?: string | null;
  year?: number | null;
  color?: string | null;
  category?: string | null;
  type?: string | null;
  condition?: string | null;
  purpose?: string | null;
  serial_number?: string | null;
  weight?: WeightInput | null;
  estimated_sold_value?: number | null;
  description?: string | null;
  notes?: string | null;
  tags?: string[] | null;
  /** The user confirmed a brand name that is close to an existing brand is really a different, new brand. */
  confirm_new_brand?: boolean | null;
}

/** The item request the database functions take (_inventory_item_insert & co.). */
export interface ItemRequest {
  brand_id?: number;
  brand_name?: string;
  model: string;
  year: number | null;
  color: string | null;
  serial_number: string | null;
  item_subtype_id: number | null;
  condition: string | null;
  purpose_id: number | null;
  estimated_sold_value: number | null;
  weight_kg: number | null;
  description: string | null;
  notes: string | null;
  tag_ids: number[];
}

export type PreparedItem =
  | {
      ok: true;
      request: ItemRequest;
      /** Display data for results. */
      brand: BrandResolution;
      typeName: string | null;
      purposeName: string | null;
      tagNames: string[];
      warnings: string[];
      /** strict: required fields that are still empty (the caller returns REVIEW_REQUIRED). */
      missing: string[];
    }
  | { ok: false; reason: 'VALIDATION_ERROR' | 'INVALID_REFERENCE' | 'BRAND_REVIEW'; message: string; candidates?: { id: number; name: string }[] };

export function prepareItemFields(
  l: ItemLookups,
  it: ItemFieldsInput,
  opts: { mode: 'strict' | 'capture'; label: string; now?: Date },
): PreparedItem {
  const { mode, label } = opts;
  const brand = clean(it.brand);
  const model = clean(it.model);
  if (!brand) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label} needs a brand.` };
  if (!model) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label} needs a model.` };
  if (model.length > 200) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: model is too long (max 200 characters).` };
  const maxYear = maxItemYear(opts.now);
  if (it.year != null && (!Number.isInteger(it.year) || it.year < 1900 || it.year > maxYear)) {
    return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: year must be a whole number between 1900 and ${maxYear} (omit it when unknown).` };
  }
  if (it.estimated_sold_value != null && !(Number.isFinite(it.estimated_sold_value) && it.estimated_sold_value > 0 && it.estimated_sold_value <= ITEM_VALUE_MAX)) {
    return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: estimated_sold_value must be greater than 0 (omit it when unknown).` };
  }
  const w = parseWeight(it.weight);
  if ('error' in w) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: ${w.error}` };
  const description = clean(it.description);
  if (description && description.length > ITEM_DESCRIPTION_MAX) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: description is too long (max ${ITEM_DESCRIPTION_MAX} characters).` };

  const warnings: string[] = [];
  const captured: string[] = [];
  const missing: string[] = [];
  const shownLabel = `${brand} ${model}`;

  // Brand: never a silent near-duplicate.
  const b = resolveBrand(l, brand);
  if (b.kind === 'SIMILAR' && !it.confirm_new_brand) {
    return {
      ok: false, reason: 'BRAND_REVIEW', candidates: b.candidates,
      message: `${label}: brand "${brand}" is not a Guitar Tracker brand but is close to ${b.candidates.map((c) => `"${c.name}"`).join(', ')}. Use the existing brand name, or — only if the user confirms it is a different brand — re-send with confirm_new_brand: true.`,
    };
  }
  if (b.kind === 'EXISTING' && b.name !== brand) warnings.push(`${shownLabel}: brand saved as the existing "${b.name}".`);
  if (b.kind === 'NEW' || b.kind === 'SIMILAR') warnings.push(`${shownLabel}: new brand "${brand}" will be created (no existing brand matched).`);

  // Category / type.
  const t = resolveItemType(l, clean(it.category), clean(it.type));
  let subtypeId = t.subtype_id;
  if (subtypeId == null && (clean(it.category) || clean(it.type))) {
    if (mode === 'strict') {
      const cat = clean(it.category) ? l.categories.find((c) => ci(c.name) === ci(it.category) || singular(ci(c.name)) === singular(ci(it.category))) : null;
      const sameName = !cat && clean(it.type) ? l.subtypes.filter((s) => ci(s.name) === ci(it.type)) : [];
      if (sameName.length > 1) {
        const cats = sameName.map((s) => l.categories.find((c) => c.id === s.category_id)?.name).filter(Boolean).join(', ');
        return { ok: false, reason: 'INVALID_REFERENCE', message: `${label}: type "${clean(it.type)}" exists in several categories (${cats}) — send category too.` };
      }
      const options = (cat ? l.subtypes.filter((s) => s.category_id === cat.id) : l.subtypes).map((s) => s.name).join(', ');
      return { ok: false, reason: 'INVALID_REFERENCE', message: `${label}: "${[clean(it.category), clean(it.type)].filter(Boolean).join(' / ')}" is not a Guitar Tracker type. Use one of: ${options}.` };
    }
    if (t.note) captured.push(t.note);
    if (t.warning) warnings.push(`${shownLabel}: ${t.warning}`);
  } else if (t.note) {
    if (mode === 'capture') captured.push(t.note);
    else warnings.push(`${shownLabel}: type "${clean(it.type)}" saved as the GT type "${l.subtypes.find((s) => s.id === subtypeId)?.name}".`);
  }
  if (subtypeId == null) subtypeId = null;
  if (mode === 'strict' && subtypeId == null) missing.push('type');

  // Condition.
  let condition: string | null = null;
  if (clean(it.condition)) {
    condition = ITEM_CONDITIONS.find((c) => ci(c) === ci(it.condition)) ?? null;
    if (!condition) {
      if (mode === 'strict') return { ok: false, reason: 'INVALID_REFERENCE', message: `${label}: condition "${clean(it.condition)}" is not one of ${ITEM_CONDITIONS.join(', ')}.` };
      captured.push(`Condition (as captured): ${clean(it.condition)}`);
      warnings.push(`${shownLabel}: condition "${clean(it.condition)}" is not one of ${ITEM_CONDITIONS.join(', ')} — left empty.`);
    }
  }
  if (mode === 'strict' && !condition) missing.push('condition');

  // Purpose.
  let purposeId: number | null = null;
  if (clean(it.purpose)) {
    purposeId = l.purposes.find((p) => ci(p.name) === ci(it.purpose))?.id ?? null;
    if (purposeId == null) {
      if (mode === 'strict') return { ok: false, reason: 'INVALID_REFERENCE', message: `${label}: purpose "${clean(it.purpose)}" is not one of ${l.purposes.map((p) => p.name).join(', ')}.` };
      captured.push(`Purpose (as captured): ${clean(it.purpose)}`);
      warnings.push(`${shownLabel}: purpose "${clean(it.purpose)}" is not one of ${l.purposes.map((p) => p.name).join(', ')} — left empty.`);
    }
  }
  if (mode === 'strict' && purposeId == null) missing.push('purpose');
  if (mode === 'strict' && it.estimated_sold_value == null) missing.push('estimated_sold_value');

  // Tags: existing only (admin-managed reference data).
  const tagIds: number[] = [];
  const tagNames: string[] = [];
  for (const tag of it.tags ?? []) {
    if (!clean(tag)) continue;
    const hit = resolveTag(l, tag);
    if (hit) { if (!tagIds.includes(hit.id)) { tagIds.push(hit.id); tagNames.push(hit.name); } continue; }
    if (mode === 'strict') return { ok: false, reason: 'INVALID_REFERENCE', message: `${label}: tag "${clean(tag)}" does not exist in Guitar Tracker (tags are managed in GT). Existing tags: ${l.tags.map((x) => x.name).join(', ')}.` };
    warnings.push(`${shownLabel}: tag "${clean(tag)}" does not exist in GT — not added (tags are managed in GT).`);
  }

  const notes = [clean(it.notes), captured.length ? captured.join('\n') : null].filter(Boolean).join('\n\n') || null;
  if (notes && notes.length > ITEM_NOTES_MAX) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: notes are too long (max ${ITEM_NOTES_MAX} characters).` };

  return {
    ok: true,
    request: {
      ...(b.kind === 'EXISTING' ? { brand_id: b.id } : { brand_name: brand }),
      model, year: it.year ?? null, color: clean(it.color), serial_number: clean(it.serial_number),
      item_subtype_id: subtypeId, condition, purpose_id: purposeId,
      estimated_sold_value: it.estimated_sold_value ?? null, weight_kg: w.kg, description, notes, tag_ids: tagIds,
    },
    brand: b,
    typeName: subtypeId != null ? l.subtypes.find((s) => s.id === subtypeId)?.name ?? null : null,
    purposeName: purposeId != null ? l.purposes.find((p) => p.id === purposeId)?.name ?? null : null,
    tagNames,
    warnings,
    missing,
  };
}

// ── Historical Insert ────────────────────────────────────────────────────

export interface HistoricalInsertInput {
  /** YYYY-MM-DD — when the user actually acquired the item (required, never guessed). */
  acquisition_date?: string | null;
  /** Value In (CAD, > 0) — what the item cost / was valued at when acquired (required, never guessed). */
  value_in?: number | null;
  /** How it was acquired: purchase → Historical Purchase, trade → Historical Trade, unknown (default) → Historical Import. */
  acquisition_method?: HistoricalMethod | null;
}

export interface HistoricalRequest { acquisition_date: string; value_in: number; method: HistoricalMethod }

/** Toronto calendar date (YYYY-MM-DD). */
export function torontoToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(now);
}

/**
 * The inventory form's Historical import rules, unchanged: an explicit
 * acquisition date (the date the synthetic acquisition deal carries — the
 * item's acquired date everywhere in GT) and a Value In > 0 are required;
 * the deal type comes from the method (default unknown). Never defaulted or
 * inferred. A date in the future cannot be a past acquisition.
 */
/**
 * Acquisition date of a Historical Insert whose real date is unknown.
 *
 * Convention found in the existing data (2026-12-16, 101 historical
 * acquisitions): an unknown day is recorded as JANUARY 1 of the estimated
 * year — 60 of 101 sit on a Jan-1 date (2025-01-01 ×32, 2024-01-01 ×18,
 * 2023-01-01 ×8, 2022/2026-01-01 ×1), but no single date is the one default
 * (each Jan-1 date stands for a different year). When not even the year is
 * known, 2024-01-01 is used. A known year only → send YYYY-01-01 explicitly.
 * Only ever applied to Historical Inserts — never to purchases or incoming
 * trade items (their date is the operation's date).
 */
export const HISTORICAL_DEFAULT_ACQUISITION_DATE = '2024-01-01';

export function prepareHistorical(h: HistoricalInsertInput | null | undefined, label: string, now: Date = new Date(), itemYear?: number | null):
  { ok: true; request: HistoricalRequest; defaulted: boolean } | { ok: false; reason: 'VALIDATION_ERROR'; message: string } | { ok: false; reason: 'MISSING'; missing: string[]; message?: string } {
  const missing: string[] = [];
  const given = clean(h?.acquisition_date ?? null);
  const defaulted = !given;
  const date = given ?? HISTORICAL_DEFAULT_ACQUISITION_DATE;
  if (h?.value_in == null) missing.push('historical_insert.value_in');
  // The default must not predate the item itself (e.g. a 2025 model cannot have been owned since 2024-01-01).
  if (defaulted && itemYear != null && itemYear > Number(HISTORICAL_DEFAULT_ACQUISITION_DATE.slice(0, 4))) {
    missing.push('historical_insert.acquisition_date');
    return { ok: false, reason: 'MISSING', missing, message: `${label}: the default acquisition date ${HISTORICAL_DEFAULT_ACQUISITION_DATE} is before the item's year ${itemYear} — ask the user for the acquisition date (or year → ${itemYear}-01-01).` };
  }
  if (missing.length) return { ok: false, reason: 'MISSING', missing };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) {
    return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: historical_insert.acquisition_date must be a real date, YYYY-MM-DD.` };
  }
  if (date > torontoToday(now)) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: historical_insert.acquisition_date cannot be in the future (a Historical Insert records an item the user already owns).` };
  if (!(Number.isFinite(h!.value_in) && (h!.value_in as number) > 0 && (h!.value_in as number) <= ITEM_VALUE_MAX)) {
    return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: historical_insert.value_in must be greater than 0.` };
  }
  const method = (h?.acquisition_method ?? 'unknown') as HistoricalMethod;
  if (!HISTORICAL_METHODS.includes(method)) return { ok: false, reason: 'VALIDATION_ERROR', message: `${label}: historical_insert.acquisition_method must be purchase, trade or unknown.` };
  return { ok: true, request: { acquisition_date: date, value_in: h!.value_in as number, method }, defaulted };
}

export const HISTORICAL_DEAL_TYPE: Record<HistoricalMethod, string> = {
  purchase: 'Historical Purchase', trade: 'Historical Trade', unknown: 'Historical Import',
};

// ── Possible duplicates ──────────────────────────────────────────────────

export interface DuplicateCandidate { item_id: number; label: string; status: string; matched_on: 'serial_number' | 'brand_model' }

/**
 * Items of the caller (RLS) that may be the same physical item: the same
 * serial number (any status — it may have been sold and come back), or the
 * same brand + model (+ color when both have one) among items still in
 * inventory (new / owned / listed).
 */
export async function findPossibleDuplicates(
  client: SupabaseClient,
  l: Pick<ItemLookups, 'brands'>,
  req: Pick<ItemRequest, 'brand_id' | 'model' | 'color' | 'serial_number'>,
  excludeItemId?: number,
): Promise<DuplicateCandidate[]> {
  const out = new Map<number, DuplicateCandidate>();
  const brandName = (id: number) => l.brands.find((b) => b.id === id)?.name ?? '';
  const label = (r: { id: number; brand_id: number; model: string; year: number | null; color: string | null }) =>
    `#${r.id} ${[r.year, brandName(r.brand_id), r.model].filter(Boolean).join(' ')}${r.color ? ` — ${r.color}` : ''}`;
  const serial = clean(req.serial_number);
  if (serial) {
    const { data, error } = await client.from('inventory_items').select('id, brand_id, model, year, color, status, serial_number').ilike('serial_number', serial.replace(/[%_\\]/g, (m) => `\\${m}`));
    if (error) throw new Error(`inventory_items (serial): ${error.message}`);
    for (const r of data ?? []) {
      if (r.id === excludeItemId || ci(r.serial_number as string) !== ci(serial)) continue;
      out.set(r.id as number, { item_id: r.id as number, label: label(r as never), status: r.status as string, matched_on: 'serial_number' });
    }
  }
  if (req.brand_id != null) {
    const { data, error } = await client.from('inventory_items').select('id, brand_id, model, year, color, status')
      .eq('brand_id', req.brand_id).in('status', ['new', 'owned', 'listed']);
    if (error) throw new Error(`inventory_items (brand/model): ${error.message}`);
    for (const r of data ?? []) {
      if (r.id === excludeItemId || out.has(r.id as number) || alnum(r.model as string) !== alnum(req.model)) continue;
      if (clean(req.color) && clean(r.color as string | null) && ci(req.color) !== ci(r.color as string)) continue;
      out.set(r.id as number, { item_id: r.id as number, label: label(r as never), status: r.status as string, matched_on: 'brand_model' });
    }
  }
  return Array.from(out.values()).sort((a, b) => a.item_id - b.item_id);
}

/** Missing-schema error from PostgREST: the RPC / column this build needs is not in the database yet. */
export function isMigrationPending(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST202' || error.code === '42883' || error.code === 'PGRST204' || error.code === '42703'
    || /Could not find the function|function .* does not exist/i.test(error.message ?? '');
}
