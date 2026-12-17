// Server-only. Operation DRAFTS — a planned Buy / Sell / Trade captured from
// ChatGPT/MCP (create_operation_draft tool) and finished in the GT UI.
//
// One operation model, two control surfaces: a draft lives in
// operation_drafts / operation_draft_items (20261031000000) and is
// finalized by the UNCHANGED operation RPCs (finalize_operation_draft).
// Nothing here touches deals / deal_items / cash_flow / listings / leads:
// creating a draft has no completed-operation effect at all.
//
// Capture is permissive, finalization strict:
//   - outgoing items are existing items by id (id is authoritative; never
//     created or duplicated from a description) — owned / listed only;
//   - incoming items become ordinary inventory items with the existing
//     status 'new' — brand + model required, every other fact optional and
//     left empty when unknown (no placeholders). A fact GT cannot store as
//     given (an unknown type / purpose / condition / tag) is kept verbatim
//     in the item notes and reported as a warning, never guessed. Field
//     rules (incl. weight, description) are the shared ones in
//     src/lib/inventory/itemFields.ts ('capture' policy);
//   - incoming items never take a Historical Insert: the planned operation
//     itself is their acquisition when it is finalized, so a historical
//     acquisition would be a second one (REJECTED, explained);
//   - outgoing_new_items: items the user GIVES that are not in GT yet are
//     existing (pre-app) inventory — created as owned Historical Inserts
//     (the inventory form's rules, 'strict' policy) and then planned as
//     outgoing like outgoing_item_ids. This mirrors the GT forms, where the
//     outgoing side's embedded item form carries the Historical import box;
//   - cash terms are planning data on the draft only; Value In / Value Out
//     are allocated by the user in the finalization form.
// The winning lead is optional: lead_id, or the one eligible lead on the
// outgoing items whose contact name matches exactly — never mutated here.
//
// Database: create_operation_draft_v2 (20261216000000). While that migration
// is not applied, a request without v2-only facts (weight,
// outgoing_new_items) falls back to the unchanged v1 RPC in its legacy shape
// (description merged into notes); one with them is REJECTED MIGRATION_PENDING.
//
// Idempotent per mutation_id (the database replays the saved result) and
// retried on transient failures with the SAME request (writeRetry).

import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { executeIdempotentMutation, type IdempotentMutationOptions } from '../writeRetry';
import { normalizeContactName } from '../leads/contactName';
import { leadItemName } from '../leads/leadFormat';
import {
  ITEM_CONDITIONS, ci, clean, findPossibleDuplicates, isMigrationPending, loadItemLookups, prepareHistorical, prepareItemFields,
  resolveItemType, type HistoricalInsertInput, type ItemFieldsInput, type ItemLookups, type ItemRequest, type DuplicateCandidate,
} from '../inventory/itemFields';

export { resolveItemType };

export const DRAFT_OPERATION_TYPES = ['BUY', 'SELL', 'TRADE'] as const;
export type DraftOperationType = (typeof DRAFT_OPERATION_TYPES)[number];
export const DRAFT_ITEM_CONDITIONS = ITEM_CONDITIONS;
export const DRAFT_MAX_ITEMS = 20;

export interface DraftIncomingItemInput extends ItemFieldsInput {
  brand: string;
  model: string;
  /** Not allowed on incoming items (see module header) — present only to explain the rejection. */
  historical_insert?: HistoricalInsertInput | null;
}

/** An item the user gives that is not in GT yet: existing inventory, recorded as a Historical Insert. */
export interface DraftOutgoingNewItemInput extends ItemFieldsInput {
  brand: string;
  model: string;
  historical_insert: HistoricalInsertInput;
  /** The user confirmed it is not one of the possible duplicates returned earlier. */
  confirm_not_duplicate?: boolean | null;
}

export interface CreateOperationDraftInput {
  mutation_id: string;
  operation_type: DraftOperationType;
  /** Planned / proposed date (may be in the future). YYYY-MM-DD, or an ISO date-time (Toronto date is used). */
  occurred_on?: string | null;
  channel?: string | null;
  contact_name?: string | null;
  lead_id?: number | null;
  outgoing_item_ids?: number[] | null;
  outgoing_new_items?: DraftOutgoingNewItemInput[] | null;
  incoming_items?: DraftIncomingItemInput[] | null;
  cash_paid?: number | null;
  cash_received?: number | null;
  notes?: string | null;
}

export interface DraftContext {
  source?: 'MCP' | 'UI';
  clientLabel?: string | null;
  /** Origin used to build the GT link in the result (e.g. https://guitar-tracker-dusky.vercel.app). */
  appOrigin?: string | null;
  retry?: IdempotentMutationOptions;
  /** Test seam for "today" (year / acquisition-date rules). */
  now?: Date;
}

export type LeadResolution =
  | { kind: 'GIVEN'; lead_id: number }
  | { kind: 'MATCHED'; lead_id: number; contact_name: string | null }
  | { kind: 'AMBIGUOUS'; candidate_lead_ids: number[] }
  | { kind: 'NONE' };

export interface DraftItemSummary {
  item_id: number;
  label: string;
  status: string | null;
  /** Fields the finalization will require that are still empty (incoming items only). */
  missing?: string[];
}

export interface DraftHistoricalInsert {
  item_id: number;
  deal_id: number;
  deal_type: string;
  acquisition_date: string;
  /** true = no acquisition_date was given; the historical default (HISTORICAL_DEFAULT_ACQUISITION_DATE) was used. */
  acquisition_date_defaulted: boolean;
  value_in: number;
  cash_posted: false;
}

export interface CreateOperationDraftResult {
  result: 'CREATED' | 'REVIEW_REQUIRED' | 'REJECTED';
  /** true = this mutation_id had already created the draft (nothing new written). */
  replayed: boolean;
  draft_id?: number;
  operation_type?: DraftOperationType;
  status?: 'DRAFT';
  outgoing_item_ids: number[];
  incoming_item_ids: number[];
  lead_id?: number | null;
  lead_resolution?: LeadResolution;
  outgoing?: DraftItemSummary[];
  incoming?: DraftItemSummary[];
  /** outgoing_new_items created as owned Historical Inserts (existing inventory; kept if the draft is discarded). */
  historical_inserts?: DraftHistoricalInsert[];
  /** REVIEW_REQUIRED: what needs the user's decision (nothing was written). */
  missing?: string[];
  possible_duplicates?: DuplicateCandidate[];
  brand_candidates?: { id: number; name: string }[];
  url?: string | null;
  /** e.g. "🟢 Draft Trade created" — show it, then `lines`. */
  headline: string;
  lines: string[];
  warnings: string[];
  reason?: string;
  message?: string;
}

const TYPE_LABEL: Record<DraftOperationType, string> = { BUY: 'Buy', SELL: 'Sell', TRADE: 'Trade' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNEL_ALIASES: Record<string, string> = {
  'facebook marketplace': 'marketplace', 'fb marketplace': 'marketplace', facebook: 'marketplace', fb: 'marketplace', fbm: 'marketplace',
};
/** Database error codes raised by the draft RPCs (RAISE EXCEPTION '<CODE>: …'). */
const DB_CODES = [
  'MUTATION_ID_REUSED', 'VALIDATION_ERROR', 'ITEM_NOT_FOUND', 'ITEM_NOT_AVAILABLE', 'INVALID_CHANNEL',
  'LEAD_NOT_FOUND', 'LEAD_NOT_ON_OUTGOING_ITEM', 'LEAD_NOT_ELIGIBLE', 'NOT_AUTHENTICATED',
] as const;

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>).sort().reduce<Record<string, unknown>>((acc, k) => {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined && val !== null) acc[k] = canonical(val);
      return acc;
    }, {});
  }
  return v;
}
const sha256 = (v: unknown) => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');

/** Planned date: YYYY-MM-DD kept as given (no timezone shift); an ISO date-time → its Toronto calendar date. */
export function draftDate(value: string | null | undefined): string | null | 'INVALID' {
  if (value == null || value.trim() === '') return null;
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const t = Date.parse(`${v}T12:00:00Z`);
    return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v ? 'INVALID' : v;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) return 'INVALID';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date(t));
}

export function formatCad(n: number): string {
  return `C$${Number(n).toLocaleString('en-CA', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function rejected(reason: string, message: string, warnings: string[] = []): CreateOperationDraftResult {
  return { result: 'REJECTED', replayed: false, outgoing_item_ids: [], incoming_item_ids: [], headline: '🔴 Draft: REJECTED', lines: [message], warnings, reason, message };
}

function reviewRequired(reason: string, message: string, extra: Partial<CreateOperationDraftResult> = {}, warnings: string[] = []): CreateOperationDraftResult {
  return { result: 'REVIEW_REQUIRED', replayed: false, outgoing_item_ids: [], incoming_item_ids: [], headline: '🟡 Draft: REVIEW REQUIRED — nothing saved', lines: [message], warnings, reason, message, ...extra };
}

async function loadChannels(client: SupabaseClient): Promise<{ id: number; name: string }[]> {
  const { data, error } = await client.from('deal_channels').select('id, name').eq('is_active', true);
  if (error) throw new Error(`deal_channels: ${error.message}`);
  return (data ?? []) as { id: number; name: string }[];
}

/** v1 RPC item shape (before 20261216000000): no weight / description columns — description joins the notes, as v1 always did. */
function legacyIncoming(r: ItemRequest): Record<string, unknown> {
  const { weight_kg: _w, description, notes, ...rest } = r;
  return { ...rest, notes: [description, notes].filter(Boolean).join('\n\n') || null };
}

const HISTORICAL_ON_INCOMING =
  'Incoming items cannot be Historical Inserts: the planned operation itself is their acquisition when the draft is finalized, so a historical acquisition would record it twice. ' +
  'An item the user ALREADY OWNS and GIVES in this deal goes in outgoing_new_items (with historical_insert); an item the user owns that is not part of a deal is created with create_inventory_item.';

/** The one eligible lead on the outgoing items with exactly this contact name (and channel, when given). */
async function matchLead(client: SupabaseClient, outgoing: number[], contactName: string | null, channelName: string | null): Promise<LeadResolution> {
  if (!contactName || outgoing.length === 0) return { kind: 'NONE' };
  const { data, error } = await client.from('item_leads').select('id, contact_name, source_channel, status, deal_id').in('inventory_item_id', outgoing);
  if (error) throw new Error(`item_leads: ${error.message}`);
  const want = normalizeContactName(contactName);
  const hits = (data ?? []).filter((r) => r.deal_id == null && r.status !== 'COMPLETED'
    && r.contact_name && normalizeContactName(r.contact_name as string) === want
    && (!channelName || ci(r.source_channel as string) === ci(channelName)));
  if (hits.length === 1) return { kind: 'MATCHED', lead_id: Number(hits[0].id), contact_name: hits[0].contact_name as string };
  if (hits.length > 1) return { kind: 'AMBIGUOUS', candidate_lead_ids: hits.map((h) => Number(h.id)).sort((a, b) => a - b) };
  return { kind: 'NONE' };
}

const REQUIRED_AT_FINALIZE: [string, string][] = [['item_subtype_id', 'type'], ['condition', 'condition'], ['purpose_id', 'purpose'], ['estimated_sold_value', 'estimated sold value']];

/** Display summaries for the draft's items (read-only, the caller's own rows). */
export async function summarizeDraftItems(client: SupabaseClient, ids: number[]): Promise<Map<number, DraftItemSummary>> {
  const out = new Map<number, DraftItemSummary>();
  if (ids.length === 0) return out;
  const { data: items, error } = await client.from('inventory_items')
    .select('id, year, model, color, brand_id, status, item_subtype_id, condition, purpose_id, estimated_sold_value').in('id', ids);
  if (error) throw new Error(`inventory_items: ${error.message}`);
  const brandIds = Array.from(new Set((items ?? []).map((i) => i.brand_id as number)));
  const { data: brands } = brandIds.length ? await client.from('brands').select('id, name').in('id', brandIds) : { data: [] };
  const brandName = new Map((brands ?? []).map((b) => [b.id as number, b.name as string]));
  for (const it of items ?? []) {
    const base = leadItemName(it.year as number | null, brandName.get(it.brand_id as number) ?? null, it.model as string, it.id as number);
    const missing = REQUIRED_AT_FINALIZE.filter(([k]) => (it as Record<string, unknown>)[k] == null).map(([, label]) => label);
    out.set(it.id as number, { item_id: it.id as number, label: it.color ? `${base} — ${it.color}` : base, status: it.status as string, missing });
  }
  return out;
}

/**
 * outgoing_new_items → v2 RPC entries. The inventory form's strict rules
 * (a real, owned item is created at once): required fields, an explicit
 * Historical Insert (acquisition date + Value In), no near-duplicate brand,
 * and no possible duplicate of an item already in GT (that one must be given
 * by id in outgoing_item_ids instead). Anything open → REVIEW_REQUIRED,
 * nothing written. Skipped for a retry of an already-created draft.
 */
async function prepareOutgoingNew(
  client: SupabaseClient, lookups: ItemLookups, items: DraftOutgoingNewItemInput[], mutationId: string, now?: Date,
): Promise<{ items: { item: ItemRequest; historical: unknown }[]; warnings: string[] } | CreateOperationDraftResult> {
  if (items.length === 0) return { items: [], warnings: [] };
  const { data: existing } = await client.from('operation_drafts').select('id').eq('mutation_id', mutationId).maybeSingle();
  const out: { item: ItemRequest; historical: unknown }[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const label = `Outgoing new item ${i + 1}`;
    const it = items[i];
    const p = prepareItemFields(lookups, it, { mode: 'strict', label, now });
    if (!p.ok) {
      if (p.reason === 'BRAND_REVIEW') return reviewRequired('BRAND_REVIEW', p.message, { brand_candidates: p.candidates });
      return rejected(p.reason, p.message);
    }
    const h = prepareHistorical(it.historical_insert, label, now, p.request.year);
    if (!h.ok && h.reason === 'VALIDATION_ERROR') return rejected('VALIDATION_ERROR', h.message);
    const missing = [...p.missing, ...(!h.ok && h.reason === 'MISSING' ? h.missing : [])];
    if (missing.length) {
      return reviewRequired('MISSING_REQUIRED_FIELDS',
        `${label} (${clean(it.brand)} ${clean(it.model)}) is recorded now as existing inventory, so Guitar Tracker needs ${missing.join(', ')} (the inventory form's Historical import fields). Ask the user — never guess — then re-send the same request with the same mutation_id.${!h.ok && h.reason === 'MISSING' && h.message ? ` ${h.message}` : ''}`,
        { missing: missing.map((m) => `outgoing_new_items[${i}].${m}`) });
    }
    if (!existing && !it.confirm_not_duplicate) {
      const dups = await findPossibleDuplicates(client, lookups, p.request);
      if (dups.length) {
        return reviewRequired('POSSIBLE_DUPLICATE',
          `${label} may already be in Guitar Tracker: ${dups.map((d) => `${d.label} (${d.status})`).join('; ')}. Give an owned item by id in outgoing_item_ids instead, or — only if the user confirms it is a different physical item — re-send with confirm_not_duplicate: true on that item.`,
          { possible_duplicates: dups });
      }
    }
    out.push({ item: p.request, historical: h.ok ? h.request : null });
    warnings.push(...p.warnings);
  }
  return { items: out, warnings };
}

export async function createOperationDraft(client: SupabaseClient, input: CreateOperationDraftInput, ctx: DraftContext = {}): Promise<CreateOperationDraftResult> {
  // ── Shape ──────────────────────────────────────────────────────────────
  if (typeof input.mutation_id !== 'string' || !UUID_RE.test(input.mutation_id)) return rejected('VALIDATION_ERROR', 'mutation_id must be a UUID (one per logical draft; reuse it on retries).');
  if (!DRAFT_OPERATION_TYPES.includes(input.operation_type)) return rejected('VALIDATION_ERROR', 'operation_type must be BUY, SELL or TRADE.');
  const type = input.operation_type;
  const outgoing = (input.outgoing_item_ids ?? []).map(Number);
  const outgoingNewIn = input.outgoing_new_items ?? [];
  const incomingIn = input.incoming_items ?? [];
  const outCount = outgoing.length + outgoingNewIn.length;
  if (outgoing.some((n) => !Number.isInteger(n) || n <= 0)) return rejected('VALIDATION_ERROR', 'outgoing_item_ids must be positive item ids.');
  if (new Set(outgoing).size !== outgoing.length) return rejected('VALIDATION_ERROR', 'An outgoing item is listed twice.');
  if (outCount > DRAFT_MAX_ITEMS || incomingIn.length > DRAFT_MAX_ITEMS) return rejected('VALIDATION_ERROR', `At most ${DRAFT_MAX_ITEMS} outgoing and ${DRAFT_MAX_ITEMS} incoming items.`);
  if (type === 'BUY' && (outCount > 0 || incomingIn.length === 0)) return rejected('VALIDATION_ERROR', 'A Buy draft needs at least one incoming item and no outgoing items.');
  if (type === 'SELL' && (incomingIn.length > 0 || outCount === 0)) return rejected('VALIDATION_ERROR', 'A Sell draft needs at least one outgoing item and no incoming items.');
  if (type === 'TRADE' && outCount + incomingIn.length === 0) return rejected('VALIDATION_ERROR', 'A Trade draft needs at least one item.');
  const histIdx = incomingIn.findIndex((it) => it?.historical_insert != null);
  if (histIdx >= 0) return rejected('HISTORICAL_NOT_ALLOWED_ON_INCOMING', `Incoming item ${histIdx + 1}: ${HISTORICAL_ON_INCOMING}`);
  const cashPaid = input.cash_paid ?? 0;
  const cashReceived = input.cash_received ?? 0;
  for (const [k, v] of [['cash_paid', cashPaid], ['cash_received', cashReceived]] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 10_000_000) return rejected('VALIDATION_ERROR', `${k} must be 0 or a positive amount.`);
  }
  if (type === 'BUY' && cashReceived > 0) return rejected('VALIDATION_ERROR', 'A Buy draft has no cash received.');
  if (type === 'SELL' && cashPaid > 0) return rejected('VALIDATION_ERROR', 'A Sell draft has no cash paid.');
  const date = draftDate(input.occurred_on);
  if (date === 'INVALID') return rejected('VALIDATION_ERROR', 'occurred_on must be YYYY-MM-DD (or an ISO date-time).');
  const notes = clean(input.notes);
  if (notes && notes.length > 4000) return rejected('VALIDATION_ERROR', 'notes are too long (max 4000 characters).');
  const contactName = clean(input.contact_name);
  if (contactName && contactName.length > 200) return rejected('VALIDATION_ERROR', 'contact_name is too long.');
  if (input.lead_id != null && (!Number.isInteger(input.lead_id) || input.lead_id <= 0)) return rejected('VALIDATION_ERROR', 'lead_id must be a positive id.');

  // ── Names → ids ────────────────────────────────────────────────────────
  const [channels, lookups] = await Promise.all([loadChannels(client), loadItemLookups(client)]);
  let channel: { id: number; name: string } | null = null;
  if (clean(input.channel)) {
    const want = CHANNEL_ALIASES[ci(input.channel)] ?? ci(input.channel);
    channel = channels.find((c) => ci(c.name) === want) ?? null;
    if (!channel) return rejected('INVALID_CHANNEL', `Channel "${clean(input.channel)}" is not a Guitar Tracker channel. Use one of: ${channels.map((c) => c.name).join(', ')}.`);
  }
  const warnings: string[] = [];
  const incoming: ItemRequest[] = [];
  for (let i = 0; i < incomingIn.length; i++) {
    const p = prepareItemFields(lookups, incomingIn[i], { mode: 'capture', label: `Incoming item ${i + 1}`, now: ctx.now });
    if (!p.ok) {
      if (p.reason === 'BRAND_REVIEW') return reviewRequired('BRAND_REVIEW', p.message, { brand_candidates: p.candidates });
      return rejected(p.reason, p.message);
    }
    incoming.push(p.request);
    warnings.push(...p.warnings);
  }
  const outgoingNew = await prepareOutgoingNew(client, lookups, outgoingNewIn, input.mutation_id, ctx.now);
  if ('result' in outgoingNew) return outgoingNew;
  warnings.push(...outgoingNew.warnings);

  // ── Lead (optional; never mutated while draft) ─────────────────────────
  const leadResolution: LeadResolution = input.lead_id != null
    ? { kind: 'GIVEN', lead_id: input.lead_id }
    : await matchLead(client, outgoing, contactName, channel?.name ?? null);
  const leadId = leadResolution.kind === 'GIVEN' || leadResolution.kind === 'MATCHED' ? leadResolution.lead_id : null;
  if (leadResolution.kind === 'AMBIGUOUS') warnings.push(`Several open leads match "${contactName}" (${leadResolution.candidate_lead_ids.map((x) => `#${x}`).join(', ')}) — no lead linked; pick the winning lead in GT when finalizing.`);

  // Outgoing items already planned in another open draft (allowed — alternative proposals — but worth saying).
  if (outgoing.length) {
    const { data: others } = await client.from('operation_draft_items').select('item_id, draft_id, operation_drafts!inner(status)')
      .in('item_id', outgoing).eq('direction', 'out').eq('operation_drafts.status', 'OPEN');
    for (const o of others ?? []) warnings.push(`Item #${o.item_id} is also the outgoing item of open draft #${o.draft_id}.`);
  }

  // The hash covers the caller's request (not resolved ids), so a retry replays even if lookups changed meanwhile.
  // outgoing_new_items joins the hash only when present, so hashes of drafts created before it existed are unchanged.
  const requestHash = sha256({
    operation_type: type, occurred_on: date, channel: channel?.name ?? null, contact_name: contactName, lead_id: input.lead_id ?? null,
    outgoing_item_ids: outgoing, incoming_items: incomingIn, cash_paid: cashPaid, cash_received: cashReceived, notes,
    ...(outgoingNewIn.length ? { outgoing_new_items: outgoingNewIn } : {}),
  });
  const base = {
    mutation_id: input.mutation_id, request_hash: requestHash, source: ctx.source ?? 'MCP', client_label: ctx.clientLabel ?? null,
    operation_type: type, proposed_date: date, deal_channel_id: channel?.id ?? null, contact_name: contactName, lead_id: leadId,
    cash_paid: cashPaid, cash_received: cashReceived, notes, outgoing_item_ids: outgoing,
  };
  const v2Request = { ...base, incoming_items: incoming, outgoing_new_items: outgoingNew.items };

  let { response: { data, error }, attempts, exhausted } = await executeIdempotentMutation(
    'create_operation_draft_v2', () => client.rpc('create_operation_draft_v2', { p_request: v2Request }), ctx.retry);
  if (error && isMigrationPending(error)) {
    // Database without 20261216000000: the unchanged v1 RPC, when nothing v2-only was asked for.
    const v2Only = [
      ...(outgoingNewIn.length ? ['outgoing_new_items'] : []),
      ...(incoming.some((r) => r.weight_kg != null) ? ['weight'] : []),
    ];
    if (v2Only.length) return rejected('MIGRATION_PENDING', `${v2Only.join(' and ')} need database migration 20261216000000_inventory_item_writes.sql, which is not applied yet. Nothing was saved. Re-send without ${v2Only.join(' / ')} (add them later in GT), or ask the user to apply the migration.`, warnings);
    const v1Request = { ...base, incoming_items: incoming.map(legacyIncoming) };
    ({ response: { data, error }, attempts, exhausted } = await executeIdempotentMutation(
      'create_operation_draft', () => client.rpc('create_operation_draft', { p_request: v1Request }), ctx.retry));
  }
  if (error) {
    const code = DB_CODES.find((c) => error.message.startsWith(c) || error.message.includes(`${c}:`)) ?? 'WRITE_FAILED';
    const detail = error.message.replace(/^[A-Z_]+:\s*/, '');
    const message = code === 'WRITE_FAILED'
      ? `Could not save the draft${exhausted ? ` after ${attempts} attempts` : ''}: ${error.message}. Nothing was saved; retry with the SAME mutation_id.`
      : code === 'MUTATION_ID_REUSED' ? `${detail}. Use a new mutation_id for a new draft.` : detail;
    return rejected(code, message, warnings);
  }
  const r = data as {
    status: 'OK' | 'REPLAY'; draft_id: number; outgoing_item_ids: number[]; incoming_item_ids: number[]; lead_id: number | null;
    created_outgoing_item_ids?: number[]; historical_inserts?: { item_id: number; deal_id: number; deal_type: string; acquisition_date: string; value_in: number }[];
  };
  // The RPC creates outgoing_new_items in input order, so index i is input item i.
  const historicalInserts: DraftHistoricalInsert[] = (r.historical_inserts ?? []).map((h, i) => ({
    item_id: Number(h.item_id), deal_id: Number(h.deal_id), deal_type: h.deal_type, acquisition_date: h.acquisition_date,
    acquisition_date_defaulted: !clean(input.outgoing_new_items?.[i]?.historical_insert?.acquisition_date ?? null),
    value_in: Number(h.value_in), cash_posted: false,
  }));
  const createdOut = new Set((r.created_outgoing_item_ids ?? []).map(Number));
  // REPLAY on a later attempt = this call's own earlier attempt committed (response lost): it is this call's write.
  const replayed = r.status === 'REPLAY' && attempts === 1;

  const summaries = await summarizeDraftItems(client, [...r.outgoing_item_ids, ...r.incoming_item_ids]);
  const out = r.outgoing_item_ids.map((id) => summaries.get(id) ?? { item_id: id, label: `Item #${id}`, status: null });
  const inc = r.incoming_item_ids.map((id) => summaries.get(id) ?? { item_id: id, label: `Item #${id}`, status: 'new' });
  const url = ctx.appOrigin ? `${ctx.appOrigin.replace(/\/$/, '')}/operations/drafts/${r.draft_id}` : null;

  const lines: string[] = [`Draft #${r.draft_id}`];
  if (out.length) lines.push('OUT', ...out.map((s) => `#${s.item_id} ${s.label}${createdOut.has(s.item_id) ? ' (recorded now as existing inventory — Historical Insert)' : ''}`));
  if (inc.length) lines.push('IN', ...inc.map((s) => `#${s.item_id} ${s.label} (new)`));
  if (cashReceived > 0) lines.push(`Cash received: ${formatCad(cashReceived)}`);
  if (cashPaid > 0) lines.push(`Cash paid: ${formatCad(cashPaid)}`);
  if (date) lines.push(`Proposed date: ${date}`);
  if (channel || contactName) lines.push([channel?.name, contactName].filter(Boolean).join(' · '));
  if (r.lead_id) lines.push(`Lead: #${r.lead_id} (completed only when the operation is finalized)`);
  for (const h of historicalInserts) lines.push(`Historical Insert #${h.item_id}: ${h.deal_type} · acquired ${h.acquisition_date}${h.acquisition_date_defaulted ? ' (default — real date unknown)' : ''} · Value In ${formatCad(h.value_in)} · no cash posted`);
  lines.push('Status: DRAFT — not completed. Finish (photos, specs, values, economics) and finalize in Guitar Tracker.');
  if (url) lines.push(url);

  return {
    result: 'CREATED', replayed, draft_id: r.draft_id, operation_type: type, status: 'DRAFT',
    outgoing_item_ids: r.outgoing_item_ids, incoming_item_ids: r.incoming_item_ids, lead_id: r.lead_id, lead_resolution: leadResolution,
    outgoing: out, incoming: inc, historical_inserts: historicalInserts, url,
    headline: replayed ? `⚪ Draft ${TYPE_LABEL[type]} already created (same mutation_id)` : `🟢 Draft ${TYPE_LABEL[type]} created`,
    lines, warnings,
  };
}
