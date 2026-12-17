/**
 * test-mcp-inventory-items.ts
 *
 * create_inventory_item / update_inventory_item / create_operation_draft item
 * fields / get_item_context read-back — through the REAL MCP route
 * (src/app/api/mcp/[[...path]]/route.ts: OAuth resource -> withSupabase
 * auth:'user' -> McpServer tools/list + tools/call) with real local-Supabase
 * user tokens (two users), plus pure checks of the shared field rules.
 *
 *   P  — pure: weight conversion, brand resolution, historical rules, migration-pending detection, update planning
 *   D  — discovery: 18 tools, schemas, annotations, anonymous rejected
 *   C  — standalone create: normal / historical / missing / invalid / duplicate / brand / retries / protected
 *   H  — historical acquisition date consistency with the inventory form's own RPC
 *   U  — update: serial, weight, description/notes append+replace, tags, multi-field, omitted, clearing,
 *        conflicts, protected fields, retries, concurrency
 *   X  — cross-user isolation
 *   R  — read-after-write through get_item_context (card + Copy Item Context text)
 *   O  — operation drafts: incoming weight/description, Historical Insert rules, outgoing_new_items
 *
 * Self-cleaning dedicated fixture; synthetic names only. Local Supabase only (safety-gated).
 * Requires migration 20261216000000 applied to the LOCAL database.
 *
 * Usage:  npx tsx scripts/test-mcp-inventory-items.ts
 */

import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
  assertLocalSupabaseUrl, assertLocalSupabaseIsRunning,
} from './setup-analytics-test-fixtures';
import {
  weightToKg, kgToLb, weightView, resolveBrand, prepareHistorical, isMigrationPending, prepareItemFields, type ItemLookups,
  HISTORICAL_DEFAULT_ACQUISITION_DATE,
} from '../src/lib/inventory/itemFields';
import { buildItemContext as buildListingContext, listingItemFromRow, SYSTEM_PROMPT, LISTING_INSTRUCTIONS } from '../src/lib/openai';
import { planItemUpdate } from '../src/lib/inventory/inventoryItemWriteService';
import { buildItemContext } from '../src/lib/itemContext';

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) { passed++; console.log(`  PASS: ${label}`); }
  else { failed++; console.log(`  FAIL: ${label}`, detail !== undefined ? JSON.stringify(detail).slice(0, 900) : ''); }
}
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const A_EMAIL = 'mcp-inventory-a@example.test';
const B_EMAIL = 'mcp-inventory-b@example.test';
const PASSWORD = 'Mcp-Inventory-Local-Only-1!';
const TAG = 'MCPINV';
const uuid = () => crypto.randomUUID();

let routePost: (req: Request) => Promise<Response>;
async function mcp(token: string, method: string, params: Record<string, unknown>): Promise<Any> {
  const res = await routePost(new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  }));
  const text = await res.text();
  if (res.status !== 200) return { httpStatus: res.status, text };
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  const msg = JSON.parse(line ? line.slice(6) : text);
  return msg.error ? { rpcError: msg.error } : msg.result;
}
async function call(token: string, name: string, args: Record<string, unknown>): Promise<Any> {
  const result = await mcp(token, 'tools/call', { name, arguments: args });
  const text: string = result?.content?.[0]?.text ?? JSON.stringify(result);
  let json: Any = null;
  try { json = JSON.parse(text); } catch { /* error text */ }
  return { ...(json ?? {}), _text: text, _isError: result?.isError === true || !!result?.rpcError, _raw: result };
}

async function ensureUser(admin: SupabaseClient, email: string): Promise<number> {
  const { data: created } = await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  let authId = created?.user?.id;
  if (!authId) {
    const { data } = await admin.auth.admin.listUsers({ perPage: 1000 });
    authId = data?.users.find((u) => u.email === email)?.id;
  }
  if (!authId) throw new Error(`auth user ${email}`);
  for (let i = 0; i < 20; i++) {
    const { data } = await admin.from('app_users').select('id').eq('auth_user_id', authId).maybeSingle();
    if (data) return data.id as number;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('app_users row never appeared');
}
async function signIn(email: string): Promise<{ token: string; client: SupabaseClient }> {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await c.auth.signInWithPassword({ email, password: PASSWORD });
  if (error || !data.session) throw new Error(`sign-in ${email}: ${error?.message}`);
  return { token: data.session.access_token, client: c };
}

async function cleanup(admin: SupabaseClient, userId: number) {
  await admin.from('inventory_item_mutations').delete().eq('user_id', userId);
  await admin.from('operation_drafts').delete().eq('user_id', userId); // items cascade
  const { data: items } = await admin.from('inventory_items').select('id').eq('user_id', userId);
  const ids = (items ?? []).map((r) => r.id as number);
  if (ids.length) await admin.from('deal_items').delete().in('item_id', ids);
  await admin.from('cash_flow').delete().eq('user_id', userId);
  await admin.from('deals').delete().eq('user_id', userId);
  if (ids.length) await admin.from('inventory_items').delete().in('id', ids);
}

// ── P: pure ──────────────────────────────────────────────────────────────
function pureChecks() {
  console.log('\n[P1 — weight: kg canonical, lb converted]');
  check('8.2 lb → 3.719 kg (gram precision)', weightToKg(8.2, 'lb') === 3.719);
  check('3.719 kg → 8.2 lb (round trip to 0.01 lb)', kgToLb(3.719) === 8.2);
  check('kg kept as given (3 decimals)', weightToKg(3.65, 'kg') === 3.65 && weightToKg(3.6554, 'kg') === 3.655);
  check('weightView shows both units', weightView(3.719)?.display === '3.719 kg (8.2 lb)' && weightView(null) === null && weightView(0) === null);

  console.log('\n[P2 — brand resolution never creates silent near-duplicates]');
  const l = { brands: [{ id: 1, name: 'Fender' }, { id: 2, name: 'Gibson' }, { id: 3, name: 'ESP' }, { id: 4, name: 'PRS' }] };
  check('exact (case-insensitive) → existing', JSON.stringify(resolveBrand(l, 'fender')) === JSON.stringify({ kind: 'EXISTING', id: 1, name: 'Fender' }));
  check('same letters/digits ("E.S.P.") → existing ESP', resolveBrand(l, 'E.S.P.').kind === 'EXISTING');
  check('"Fender USA" → SIMILAR (review), candidates include Fender', (() => { const r = resolveBrand(l, 'Fender USA'); return r.kind === 'SIMILAR' && r.candidates.some((c) => c.name === 'Fender'); })());
  check('misspelling "Gibsen" → SIMILAR', resolveBrand(l, 'Gibsen').kind === 'SIMILAR');
  check('unrelated "Ibanez" → NEW', resolveBrand(l, 'Ibanez').kind === 'NEW');

  console.log('\n[P3 — Historical Insert: explicit date or the historical default; value always explicit]');
  const now = new Date('2026-12-16T12:00:00Z');
  const ok = prepareHistorical({ acquisition_date: '2019-05-04', value_in: 900, acquisition_method: 'purchase' }, 'Item', now);
  check('valid → request with method', ok.ok && ok.request.acquisition_date === '2019-05-04' && ok.request.value_in === 900 && ok.request.method === 'purchase');
  const def = prepareHistorical({ acquisition_date: '2019-05-04', value_in: 900 }, 'Item', now);
  check('method defaults to unknown (= Historical Import), like the form', def.ok && def.request.method === 'unknown');
  const miss = prepareHistorical({}, 'Item', now);
  check('no value → MISSING value_in only (the date has a default; value never does)', !miss.ok && miss.reason === 'MISSING' && JSON.stringify(miss.missing) === JSON.stringify(['historical_insert.value_in']));
  check('historical default is 2024-01-01 (Jan-1 convention of the existing data)', HISTORICAL_DEFAULT_ACQUISITION_DATE === '2024-01-01');
  const dflt = prepareHistorical({ value_in: 400 }, 'Item', now);
  check('no acquisition_date → default date, defaulted: true', dflt.ok && dflt.request.acquisition_date === '2024-01-01' && dflt.defaulted === true);
  check('explicit date → used as given, defaulted: false', ok.ok && ok.defaulted === false);
  const yr = prepareHistorical({ value_in: 400 }, 'Item', now, 2025);
  check('default would predate the item\'s year (2025 model) → MISSING acquisition_date with an explanation', !yr.ok && yr.reason === 'MISSING' && yr.missing.includes('historical_insert.acquisition_date') && /before the item's year 2025/.test((yr as { message?: string }).message ?? ''));
  check('item year 2024 or earlier → default is fine', prepareHistorical({ value_in: 400 }, 'Item', now, 2024).ok);

  console.log('\n[P7 — AI listing generation context: Description public, Notes private]');
  const rowBase = { model: 'Telecaster', year: 2019, color: 'Blue', condition: 'Excellent', serial_number: 'MX1', estimated_sold_value: '1450', weight_kg: '3.719' };
  const withDesc = buildListingContext(listingItemFromRow({ ...rowBase, description: 'Maple neck, two humbuckers. Includes gig bag.', notes: 'Paid C$900 from Dave in Mississauga; target margin 40%.' }, 'Fender', 'Electric Guitar'));
  check('Description is sent as the clearly labelled public source', /Item description \(public, seller-provided facts\):\nMaple neck, two humbuckers\. Includes gig bag\./.test(withDesc), withDesc);
  check('with a Description, private Notes are NOT sent at all (no paid price / contact / margin)', !/Paid C\$900|Dave|margin/.test(withDesc), withDesc);
  check('weight is sent in kg and lb', /Weight: 3\.719 kg \(8\.2 lb\)/.test(withDesc), withDesc);
  const legacy = buildListingContext(listingItemFromRow({ ...rowBase, description: null, notes: 'Neck pickup swapped. Paid C$900.' }, 'Fender', 'Electric Guitar'));
  check('no Description (legacy item) → Notes sent marked PRIVATE / not for publication', /Private seller notes \(INTERNAL — not for publication/.test(legacy) && !/Item description/.test(legacy), legacy);
  const none = buildListingContext(listingItemFromRow({ ...rowBase }, 'Fender', 'Electric Guitar'));
  check('neither → no notes/description block', !/notes|description/i.test(none.replace(/Serial number.*$/m, '')), none);
  check('system prompt: Item Description is source #1; Private Seller Notes rules forbid price/cost/acquisition/contact/business disclosure', /1\. Item Description — the most important source/.test(SYSTEM_PROMPT) && /Private Seller Notes/.test(SYSTEM_PROMPT) && /Never disclose: what the seller paid/.test(SYSTEM_PROMPT) && /contact names/.test(SYSTEM_PROMPT) && /business plans/.test(SYSTEM_PROMPT) && !/1\. Seller Notes/.test(SYSTEM_PROMPT));
  check('built-in channel instructions no longer tell the model to mine "seller notes"', !Object.values(LISTING_INSTRUCTIONS).some((t) => /seller notes/i.test(t)));
  check('future date rejected', !prepareHistorical({ acquisition_date: '2027-01-02', value_in: 5 }, 'Item', now).ok);
  check('impossible date rejected', !prepareHistorical({ acquisition_date: '2019-02-30', value_in: 5 }, 'Item', now).ok);
  check('value_in 0 rejected', !prepareHistorical({ acquisition_date: '2019-02-03', value_in: 0 }, 'Item', now).ok);

  console.log('\n[P4 — migration-pending detection]');
  check('PGRST202 (function not found) / 42703 (column missing) → pending', isMigrationPending({ code: 'PGRST202' }) && isMigrationPending({ code: '42703' }) && !isMigrationPending({ code: 'P0001', message: 'VALIDATION_ERROR: x' }));

  console.log('\n[P5 — field preparation policies]');
  const L: ItemLookups = {
    brands: [{ id: 1, name: 'Fender' }], categories: [{ id: 1, name: 'Guitars' }, { id: 2, name: 'Amps' }, { id: 3, name: 'Pedals' }],
    subtypes: [{ id: 3, name: 'Electric Guitar', category_id: 1 }, { id: 7, name: 'Pedal', category_id: 3 }, { id: 10, name: 'Pedal', category_id: 2 }],
    purposes: [{ id: 1, name: 'Business' }], tags: [{ id: 1, name: 'Original Case' }],
  };
  const strictMissing = prepareItemFields(L, { brand: 'Fender', model: 'Strat' }, { mode: 'strict', label: 'Item', now });
  check('strict: brand+model only → ok with missing type/condition/purpose/estimated_sold_value', strictMissing.ok && JSON.stringify(strictMissing.missing) === JSON.stringify(['type', 'condition', 'purpose', 'estimated_sold_value']));
  const capture = prepareItemFields(L, { brand: 'Fender', model: 'Strat', condition: 'Beat up', tags: ['Sticker'] }, { mode: 'capture', label: 'Item', now });
  check('capture: unknown condition / tag → warning + note, never guessed', capture.ok && capture.request.condition === null && /Beat up/.test(capture.request.notes ?? '') && capture.warnings.length === 2);
  const strictBad = prepareItemFields(L, { brand: 'Fender', model: 'Strat', condition: 'Beat up' }, { mode: 'strict', label: 'Item', now });
  check('strict: unknown condition → INVALID_REFERENCE', !strictBad.ok && strictBad.reason === 'INVALID_REFERENCE');
  const ambiguous = prepareItemFields(L, { brand: 'Fender', model: 'X', type: 'Pedal' }, { mode: 'strict', label: 'Item', now });
  check('strict: type in two categories without category → asks for the category', !ambiguous.ok && /several categories/.test(ambiguous.message));
  check('year above next year rejected (form rule)', !prepareItemFields(L, { brand: 'Fender', model: 'X', year: 2028 }, { mode: 'strict', label: 'Item', now }).ok);

  console.log('\n[P6 — update planning]');
  const row = { id: 9, brand_id: 1, model: 'Strat', year: 2010, color: null, serial_number: 'US123', item_subtype_id: 3, condition: 'Good', purpose_id: 1, estimated_sold_value: 1500, weight_kg: null, description: 'Old desc', notes: 'Note A' };
  const p1 = planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, color: 'Sunburst', serial_number: 'US124', notes: { mode: 'append', text: 'Note B' } }, now) as Any;
  check('filling an empty field applies; changing a stored serial is a conflict; append never conflicts', p1.set.color === 'Sunburst' && !('serial_number' in p1.set) && p1.conflicts[0]?.field === 'serial_number' && p1.set.notes === 'Note A\n\nNote B');
  const p2 = planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, serial_number: 'us 123' }, now) as Any;
  check('same serial in another format → no change, no conflict', Object.keys(p2.set).length === 0 && p2.conflicts.length === 0);
  const p3 = planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, description: { mode: 'replace', text: 'New desc' } }, now) as Any;
  check('replace of existing description needs confirm_overwrite', p3.conflicts[0]?.field === 'description');
  const p4 = planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, description: { mode: 'replace', text: 'New desc' }, confirm_overwrite: ['description'] }, now) as Any;
  check('…and applies when confirmed', p4.set.description === 'New desc' && p4.expected.description === 'Old desc');
  const p5 = planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, notes: { mode: 'append', text: 'note a' } }, now) as Any;
  check('append of text already present → not appended twice', Object.keys(p5.set).length === 0);
  check('condition cannot be cleared', 'reject' in (planItemUpdate(L, row, [], { mutation_id: uuid(), item_id: 9, condition: null as unknown as string }, now) as Any));
}

async function main() {
  assertLocalSupabaseUrl(SUPABASE_URL);
  await assertLocalSupabaseIsRunning(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = SUPABASE_ANON_KEY;
  routePost = (await import('../src/app/api/mcp/[[...path]]/route')).POST;
  pureChecks();

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error: probe } = await admin.from('inventory_items').select('weight_kg, description').limit(1);
  if (probe) throw new Error(`Local database lacks migration 20261216000000 (${probe.message}). Apply it locally first.`);
  const A = await ensureUser(admin, A_EMAIL);
  const B = await ensureUser(admin, B_EMAIL);
  await cleanup(admin, A); await cleanup(admin, B);
  try {
    const { token: tA, client: cA } = await signIn(A_EMAIL);
    const { token: tB } = await signIn(B_EMAIL);
    const itemRow = async (id: number) => (await admin.from('inventory_items').select('*').eq('id', id).maybeSingle()).data as Any;
    const dealsOf = async (id: number) => ((await admin.from('deal_items').select('direction, total_value, notes, deals(deal_date, deal_type, cash_paid, cash_received, fees, notes, user_id)').eq('item_id', id)).data ?? []) as Any[];
    const cashCount = async (u: number) => ((await admin.from('cash_flow').select('id').eq('user_id', u)).data ?? []).length;
    const tagsOf = async (id: number) => ((await admin.from('inventory_item_tags').select('inventory_tags(name)').eq('item_id', id)).data ?? []).map((r: Any) => r.inventory_tags.name).sort();
    const cashBefore = await cashCount(A);

    // ── D: discovery ──────────────────────────────────────────────────────
    console.log('\n[D — tool registration and discovery through the real route]');
    const list = await mcp(tA, 'tools/list', {});
    const tools: Any[] = list.tools ?? [];
    const names = tools.map((t) => t.name);
    check('tools/list has 18 tools incl. create_inventory_item and update_inventory_item', tools.length === 18 && names.includes('create_inventory_item') && names.includes('update_inventory_item'), names);
    const ct = tools.find((t) => t.name === 'create_inventory_item');
    const ut = tools.find((t) => t.name === 'update_inventory_item');
    const cp = Object.keys(ct?.inputSchema?.properties ?? {});
    const up = Object.keys(ut?.inputSchema?.properties ?? {});
    check('create schema exposes every form field + weight, description, historical_insert', ['mutation_id', 'brand', 'model', 'category', 'type', 'year', 'color', 'condition', 'purpose', 'serial_number', 'weight', 'estimated_sold_value', 'description', 'notes', 'tags', 'historical_insert', 'confirm_new_brand', 'confirm_not_duplicate'].every((k) => cp.includes(k)), cp);
    check('create schema: required = mutation_id, brand, model', JSON.stringify([...(ct?.inputSchema?.required ?? [])].sort()) === JSON.stringify(['brand', 'model', 'mutation_id']), ct?.inputSchema?.required);
    check('create schema: historical_insert has acquisition_date + value_in (+ method)', ['acquisition_date', 'value_in', 'acquisition_method'].every((k) => k in (ct?.inputSchema?.properties?.historical_insert?.properties ?? {})));
    check('update schema exposes partial fields + tags_add/remove + confirm_overwrite', ['mutation_id', 'item_id', 'brand', 'model', 'year', 'color', 'type', 'condition', 'purpose', 'serial_number', 'weight', 'estimated_sold_value', 'description', 'notes', 'tags_add', 'tags_remove', 'confirm_overwrite'].every((k) => up.includes(k)), up);
    check('neither schema exposes status / sold_date / value_in / cost fields', !['status', 'sold_date', 'value_in', 'cost_basis', 'asking_price'].some((k) => cp.includes(k) || up.includes(k)));
    check('annotations: write, non-destructive, idempotent', [ct, ut].every((t) => t?.annotations?.readOnlyHint === false && t?.annotations?.destructiveHint === false && t?.annotations?.idempotentHint === true));
    check('descriptions tell ChatGPT the sources and to never invent', [ct, ut].every((t) => /serial number visible/.test(t?.description) && /scale reading/.test(t?.description) && /NEVER invent/.test(t?.description)));
    const dt = tools.find((t) => t.name === 'create_operation_draft');
    check('required facts are NOT schema-required (so a missing one is asked, never guessed): historical date/value, outgoing-new type/condition/purpose/estimate', !(ct?.inputSchema?.properties?.historical_insert?.required ?? []).length && JSON.stringify(dt?.inputSchema?.properties?.outgoing_new_items?.items?.required?.sort()) === JSON.stringify(['brand', 'historical_insert', 'model']), dt?.inputSchema?.properties?.outgoing_new_items?.items?.required);
    check('create_operation_draft: incoming weight + description, outgoing_new_items with historical_insert', 'weight' in (dt?.inputSchema?.properties?.incoming_items?.items?.properties ?? {}) && 'description' in (dt?.inputSchema?.properties?.incoming_items?.items?.properties ?? {}) && 'historical_insert' in (dt?.inputSchema?.properties?.outgoing_new_items?.items?.properties ?? {}));
    const anon = await mcp('', 'tools/call', { name: 'create_inventory_item', arguments: { mutation_id: uuid(), brand: 'Fender', model: 'X' } });
    check('anonymous request rejected (401 before any tool runs)', anon.httpStatus === 401, anon);

    // ── C: standalone create ──────────────────────────────────────────────
    console.log('\n[C1 — standalone NORMAL item]');
    const k1 = uuid();
    const normalArgs = {
      mutation_id: k1, brand: 'Fender', model: `${TAG} Telecaster Deluxe`, category: 'Guitars', type: 'Electric Guitar', year: 2019, color: 'Daphne Blue',
      condition: 'Excellent', purpose: 'Business', serial_number: 'MX19001122', weight: { value: 8.2, unit: 'lb' }, estimated_sold_value: 1450,
      description: 'Two humbuckers, maple neck. Includes gig bag.', notes: 'Seller says setup done in 2025.', tags: ['Gig Bag'],
    };
    const c1 = await call(tA, 'create_inventory_item', normalArgs);
    const r1 = await itemRow(c1.item_id);
    check('CREATED with item_id, not replayed', c1.result === 'CREATED' && c1.replayed === false && Number.isInteger(c1.item_id), c1._text);
    check('status new — same initial status as the inventory form', r1?.status === 'new');
    check('every field saved (brand, model, type, year, color, condition, purpose, serial, ESV, description, notes)', r1.model === `${TAG} Telecaster Deluxe` && r1.year === 2019 && r1.color === 'Daphne Blue' && r1.condition === 'Excellent' && r1.serial_number === 'MX19001122' && Number(r1.estimated_sold_value) === 1450 && /humbuckers/.test(r1.description) && /setup done/.test(r1.notes) && r1.item_subtype_id != null && r1.purpose_id != null, r1);
    check('weight 8.2 lb stored as 3.719 kg', Number(r1.weight_kg) === 3.719, r1.weight_kg);
    check('tags saved', JSON.stringify(await tagsOf(c1.item_id)) === JSON.stringify(['Gig Bag']));
    check('no acquisition operation, no cash (normal create has no financial effect)', (await dealsOf(c1.item_id)).length === 0 && (await cashCount(A)) === cashBefore);
    check('result returns the SAVED card (weight kg+lb, serial, tags, url)', c1.item?.weight?.kg === 3.719 && c1.item?.weight?.lb === 8.2 && c1.item?.serial_number === 'MX19001122' && JSON.stringify(c1.item?.tags) === JSON.stringify(['Gig Bag']) && c1.url === `http://localhost:3000/inventory/${c1.item_id}`, c1.item);
    check('historical_insert null; acquisition_date null; headline + lines', c1.historical_insert === null && c1.acquisition_date === null && /created/.test(c1.headline) && c1.lines.length > 2);
    check('ledger row recorded (kind CREATE, source MCP)', ((await admin.from('inventory_item_mutations').select('kind, source, item_id').eq('mutation_id', k1)).data ?? [])[0]?.item_id === c1.item_id);

    console.log('\n[C2 — duplicate request retries]');
    const c1b = await call(tA, 'create_inventory_item', normalArgs);
    check('same mutation_id + same request → replay of the same item (no second item)', c1b.result === 'CREATED' && c1b.replayed === true && c1b.item_id === c1.item_id);
    check('still exactly one such item', ((await admin.from('inventory_items').select('id').eq('model', `${TAG} Telecaster Deluxe`)).data ?? []).length === 1);
    const c1c = await call(tA, 'create_inventory_item', { ...normalArgs, color: 'Black' });
    check('same mutation_id + different request → REJECTED MUTATION_ID_REUSED', c1c.result === 'REJECTED' && c1c.reason === 'MUTATION_ID_REUSED' && c1c._isError, c1c._text);

    console.log('\n[C3 — protection against unintended duplicate items]');
    const dup = await call(tA, 'create_inventory_item', { ...normalArgs, mutation_id: uuid(), model: `${TAG} Tele (relisted)` });
    check('same serial number → REVIEW_REQUIRED POSSIBLE_DUPLICATE naming the existing item, nothing written', dup.result === 'REVIEW_REQUIRED' && dup.reason === 'POSSIBLE_DUPLICATE' && dup.possible_duplicates?.[0]?.item_id === c1.item_id && !(await admin.from('inventory_items').select('id').eq('model', `${TAG} Tele (relisted)`)).data?.length, dup._text);
    const dup2 = await call(tA, 'create_inventory_item', { ...normalArgs, mutation_id: uuid(), serial_number: undefined, weight: undefined });
    check('same brand + model + color still in inventory → POSSIBLE_DUPLICATE', dup2.result === 'REVIEW_REQUIRED' && dup2.possible_duplicates?.[0]?.matched_on === 'brand_model', dup2._text);
    const dupOk = await call(tA, 'create_inventory_item', { ...normalArgs, mutation_id: uuid(), serial_number: 'MX19009999', color: 'Daphne Blue', confirm_not_duplicate: true });
    check('confirm_not_duplicate: true (user confirmed a different item) → CREATED', dupOk.result === 'CREATED', dupOk._text);

    console.log('\n[C4 — missing required info / invalid reference data / brand review]');
    const kMiss = uuid();
    const miss = await call(tA, 'create_inventory_item', { mutation_id: kMiss, brand: 'Gibson', model: `${TAG} Les Paul Studio`, color: 'Ebony' });
    check('only brand/model known → REVIEW_REQUIRED MISSING_REQUIRED_FIELDS listing type, condition, purpose, estimated_sold_value; nothing written', miss.result === 'REVIEW_REQUIRED' && miss.reason === 'MISSING_REQUIRED_FIELDS' && JSON.stringify(miss.missing) === JSON.stringify(['type', 'condition', 'purpose', 'estimated_sold_value']) && !(await admin.from('inventory_items').select('id').eq('model', `${TAG} Les Paul Studio`)).data?.length, miss._text);
    const missDone = await call(tA, 'create_inventory_item', { mutation_id: kMiss, brand: 'Gibson', model: `${TAG} Les Paul Studio`, color: 'Ebony', type: 'Electric Guitar', condition: 'Very Good', purpose: 'Personal', estimated_sold_value: 1300 });
    const missRow = await itemRow(missDone.item_id);
    check('re-sent with the same mutation_id + the values → CREATED; unknown optional facts stay empty (no year/serial/weight invented)', missDone.result === 'CREATED' && missRow.year === null && missRow.serial_number === null && missRow.weight_kg === null && missRow.description === null && missDone.empty_optional_fields.includes('weight') && missDone.empty_optional_fields.includes('serial_number'), missDone._text);
    const badType = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Bad`, type: 'Ukulele', condition: 'Good', purpose: 'Business', estimated_sold_value: 100 });
    check('unknown type → REJECTED INVALID_REFERENCE listing GT types', badType.result === 'REJECTED' && badType.reason === 'INVALID_REFERENCE' && /Electric Guitar/.test(badType.message), badType._text);
    const badTag = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Bad`, type: 'Electric Guitar', condition: 'Good', purpose: 'Business', estimated_sold_value: 100, tags: ['Hardshell Case'] });
    check('unknown tag → REJECTED INVALID_REFERENCE (tags are never created)', badTag.result === 'REJECTED' && badTag.reason === 'INVALID_REFERENCE' && /Original Case/.test(badTag.message), badTag._text);
    const badPurpose = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Bad`, type: 'Electric Guitar', condition: 'Good', purpose: 'Flip', estimated_sold_value: 100 });
    check('unknown purpose → REJECTED INVALID_REFERENCE', badPurpose.result === 'REJECTED' && badPurpose.reason === 'INVALID_REFERENCE');
    const badCond = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Bad`, type: 'Electric Guitar', condition: 'Beat', purpose: 'Business', estimated_sold_value: 100 });
    check('invalid condition → rejected by the schema (enum)', badCond._isError, badCond._text);
    check('nothing written by any rejected call', !(await admin.from('inventory_items').select('id').eq('model', `${TAG} Bad`)).data?.length);
    const brandsBefore = ((await admin.from('brands').select('id')).data ?? []).length;
    const nearBrand = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender USA', model: `${TAG} Brand`, type: 'Electric Guitar', condition: 'Good', purpose: 'Business', estimated_sold_value: 100 });
    check('near-duplicate brand ("Fender USA") → REVIEW_REQUIRED BRAND_REVIEW with candidates; no brand created', nearBrand.result === 'REVIEW_REQUIRED' && nearBrand.reason === 'BRAND_REVIEW' && nearBrand.brand_candidates.some((b: Any) => b.name === 'Fender') && ((await admin.from('brands').select('id')).data ?? []).length === brandsBefore, nearBrand._text);
    const weightBad = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Bad`, type: 'Electric Guitar', condition: 'Good', purpose: 'Business', estimated_sold_value: 100, weight: { value: 0, unit: 'kg' } });
    check('weight 0 rejected', weightBad._isError);

    console.log('\n[C5 — protected financial / lifecycle fields]');
    const prot = await call(tA, 'create_inventory_item', { mutation_id: uuid(), brand: 'Fender', model: `${TAG} Prot`, type: 'Electric Guitar', condition: 'Good', purpose: 'Business', estimated_sold_value: 100, status: 'owned', value_in: 500 });
    check('status / value_in on create → REJECTED PROTECTED_FIELD (Value In only via historical_insert)', prot.result === 'REJECTED' && prot.reason === 'PROTECTED_FIELD' && /historical_insert\.value_in/.test(prot.message), prot._text);

    // ── H: historical ─────────────────────────────────────────────────────
    console.log('\n[H1 — standalone HISTORICAL INSERT]');
    const hArgs = {
      mutation_id: uuid(), brand: 'Gibson', model: `${TAG} SG Standard`, category: 'Guitars', type: 'Electric Guitar', year: 2015, color: 'Heritage Cherry',
      condition: 'Very Good', purpose: 'Personal', estimated_sold_value: 1600, serial_number: '150012345', weight: { value: 3.2, unit: 'kg' },
      description: 'Original hardshell case.', tags: ['Original Case'],
      historical_insert: { acquisition_date: '2018-07-14', value_in: 1100, acquisition_method: 'purchase' },
    };
    const h1 = await call(tA, 'create_inventory_item', hArgs);
    const h1row = await itemRow(h1.item_id);
    const h1deals = await dealsOf(h1.item_id);
    check('CREATED (Historical Insert); status owned (as the form\'s Historical import)', h1.result === 'CREATED' && h1row?.status === 'owned' && /Historical Insert/.test(h1.headline), h1._text);
    check('exactly ONE acquisition operation: Historical Purchase, dated acquisition_date, Value In 1100, cash 0', h1deals.length === 1 && h1deals[0].direction === 'in' && Number(h1deals[0].total_value) === 1100 && h1deals[0].deals.deal_type === 'Historical Purchase' && h1deals[0].deals.deal_date === '2018-07-14' && Number(h1deals[0].deals.cash_paid) === 0 && Number(h1deals[0].deals.cash_received) === 0, h1deals);
    check('no cash movement posted', (await cashCount(A)) === cashBefore);
    check('result: historical_insert + acquisition_date + cash_posted false', h1.historical_insert?.deal_type === 'Historical Purchase' && h1.acquisition_date === '2018-07-14' && h1.historical_insert?.value_in === 1100 && h1.historical_insert?.cash_posted === false);
    check('weight / description / tags also saved on a historical item', Number(h1row.weight_kg) === 3.2 && h1row.description === 'Original hardshell case.' && JSON.stringify(await tagsOf(h1.item_id)) === JSON.stringify(['Original Case']));
    const h1b = await call(tA, 'create_inventory_item', hArgs);
    check('retry → replay; still one acquisition deal', h1b.replayed === true && h1b.item_id === h1.item_id && (await dealsOf(h1.item_id)).length === 1);
    const hMiss = await call(tA, 'create_inventory_item', { ...hArgs, mutation_id: uuid(), serial_number: 'OTHER-1', model: `${TAG} SG Two`, historical_insert: { acquisition_method: 'trade' } });
    check('historical without value_in → REVIEW_REQUIRED for value_in only (never defaulted)', hMiss.result === 'REVIEW_REQUIRED' && JSON.stringify(hMiss.missing) === JSON.stringify(['historical_insert.value_in']), hMiss._text);
    const hDefArgs = { ...hArgs, mutation_id: uuid(), serial_number: 'OTHER-D', model: `${TAG} SG Default`, historical_insert: { value_in: 650, acquisition_method: 'trade' } };
    const hDef = await call(tA, 'create_inventory_item', hDefArgs);
    const hDefDeals = await dealsOf(hDef.item_id);
    check('historical without acquisition_date → CREATED on the default 2024-01-01; result says acquisition_date_defaulted: true', hDef.result === 'CREATED' && hDef.acquisition_date === '2024-01-01' && hDef.historical_insert?.acquisition_date === '2024-01-01' && hDef.historical_insert?.acquisition_date_defaulted === true && hDef.lines.some((l: string) => /2024-01-01 \(default — real date unknown\)/.test(l)), hDef._text);
    check('default-dated item: ONE Historical Trade deal on 2024-01-01, value 650, no cash', hDefDeals.length === 1 && hDefDeals[0].deals.deal_date === '2024-01-01' && hDefDeals[0].deals.deal_type === 'Historical Trade' && Number(hDefDeals[0].total_value) === 650 && (await cashCount(A)) === cashBefore, hDefDeals);
    const hDefReplay = await call(tA, 'create_inventory_item', hDefArgs);
    check('retry of the default-dated request → replay, still reports defaulted: true', hDefReplay.replayed === true && hDefReplay.historical_insert?.acquisition_date_defaulted === true);
    check('explicit date → acquisition_date_defaulted: false', h1.historical_insert?.acquisition_date_defaulted === false);
    const hNewModel = await call(tA, 'create_inventory_item', { ...hArgs, mutation_id: uuid(), serial_number: 'OTHER-Y', model: `${TAG} SG 2025`, year: 2025, historical_insert: { value_in: 650 } });
    check('2025 model without a date → REVIEW_REQUIRED (default 2024-01-01 would predate it); nothing written', hNewModel.result === 'REVIEW_REQUIRED' && hNewModel.missing.includes('historical_insert.acquisition_date') && !(await admin.from('inventory_items').select('id').eq('model', `${TAG} SG 2025`)).data?.length, hNewModel._text);
    const normalNoDate = await call(tA, 'create_inventory_item', { ...normalArgs, mutation_id: uuid(), model: `${TAG} Normal No Default`, serial_number: 'NND-1' });
    check('normal (non-historical) item never gets the default: no deal, acquisition_date null', normalNoDate.result === 'CREATED' && normalNoDate.acquisition_date === null && (await dealsOf(normalNoDate.item_id)).length === 0, normalNoDate._text);
    const hFuture = await call(tA, 'create_inventory_item', { ...hArgs, mutation_id: uuid(), serial_number: 'OTHER-2', model: `${TAG} SG Three`, historical_insert: { acquisition_date: '2099-01-01', value_in: 10 } });
    check('historical acquisition in the future → REJECTED', hFuture.result === 'REJECTED', hFuture._text);
    const hUnknown = await call(tA, 'create_inventory_item', { ...hArgs, mutation_id: uuid(), serial_number: 'OTHER-3', model: `${TAG} SG Four`, historical_insert: { acquisition_date: '2017-03-01', value_in: 700 } });
    check('method omitted → Historical Import (the form\'s default "Unknown")', hUnknown.historical_insert?.deal_type === 'Historical Import' && (await dealsOf(hUnknown.item_id))[0]?.deals.deal_type === 'Historical Import', hUnknown._text);

    console.log('\n[H2 — acquisition date consistency with the inventory form\'s own Historical import]');
    const { data: brandG } = await admin.from('brands').select('id').eq('name', 'Gibson').single();
    const { data: sub } = await admin.from('item_subtypes').select('id').eq('name', 'Electric Guitar').single();
    const { data: pur } = await admin.from('item_purposes').select('id').eq('name', 'Personal').single();
    const { data: formRes, error: formErr } = await cA.rpc('create_item_with_historical_import', {
      p_brand_id: brandG!.id, p_item_subtype_id: sub!.id, p_model: `${TAG} SG via form`, p_serial_number: null, p_year: 2015, p_color: 'Heritage Cherry',
      p_condition: 'Very Good', p_collection_type: null, p_estimated_sold_value: 1600, p_notes: null, p_acquisition_date: '2018-07-14', p_value_in: 1100,
      p_purpose_id: pur!.id, p_historical_acquisition_method: 'purchase',
    });
    const formDeals = await dealsOf((formRes as Any)?.item_id);
    const strip = (d: Any) => ({ direction: d.direction, total_value: Number(d.total_value), notes: d.notes, deal: { ...d.deals, cash_paid: Number(d.deals.cash_paid), cash_received: Number(d.deals.cash_received), fees: Number(d.deals.fees) } });
    check('MCP historical deal is identical to the form RPC\'s (date, type, value, cash, fees, notes)', !formErr && JSON.stringify(strip(formDeals[0])) === JSON.stringify(strip(h1deals[0])), { form: formDeals.map(strip), mcp: h1deals.map(strip) });
    const formRow = await itemRow((formRes as Any).item_id);
    check('same item status as the form path (owned)', formRow.status === h1row.status);
    const ctx1 = await call(tA, 'get_item_context', { item_id: h1.item_id });
    check('acquired date everywhere = acquisition_date (card + Copy Item Context "Acquired:")', ctx1.item?.acquired_date === '2018-07-14' && ctx1.item?.historical_acquisition?.acquisition_date === '2018-07-14' && /Acquired: 2018-07-14/.test(ctx1.item_context), ctx1.item);
    const { data: lifecycle } = await admin.from('analytics_item_lifecycle_v2').select('acquisition_date, is_historical_import, acquisition_value').eq('item_id', h1.item_id).maybeSingle();
    check('analytics lifecycle sees the same acquisition date / historical flag / value as for form-created historical items', lifecycle?.acquisition_date === '2018-07-14' && lifecycle?.is_historical_import === true && Number(lifecycle?.acquisition_value) === 1100, lifecycle);

    // ── U: update ─────────────────────────────────────────────────────────
    const id = c1.item_id as number;
    const upd = (args: Record<string, unknown>) => call(tA, 'update_inventory_item', { mutation_id: uuid(), item_id: id, ...args });
    console.log('\n[U1 — serial number (fill / conflict / confirm)]');
    const fill = await call(tA, 'update_inventory_item', { mutation_id: uuid(), item_id: missDone.item_id, serial_number: '021230456' });
    check('empty serial filled directly (APPLIED, before → after)', fill.result === 'APPLIED' && (await itemRow(missDone.item_id)).serial_number === '021230456' && fill.changes.some((c: Any) => c.field === 'serial_number' && c.before === null && c.after === '021230456'), fill._text);
    const conflict = await upd({ serial_number: 'MX19001199' });
    check('different stored serial → REVIEW_REQUIRED CONFLICTING_VALUE, nothing written', conflict.result === 'REVIEW_REQUIRED' && conflict.reason === 'CONFLICTING_VALUE' && conflict.conflicts[0].stored === 'MX19001122' && (await itemRow(id)).serial_number === 'MX19001122', conflict._text);
    const fixed = await upd({ serial_number: 'MX19001199', confirm_overwrite: ['serial_number'] });
    check('confirm_overwrite → APPLIED', fixed.result === 'APPLIED' && (await itemRow(id)).serial_number === 'MX19001199', fixed._text);

    console.log('\n[U2 — weight update + retrieval]');
    const w1 = await upd({ weight: { value: 3.6, unit: 'kg' }, confirm_overwrite: ['weight'] });
    check('weight changed (kg), returned in kg + lb', w1.result === 'APPLIED' && Number((await itemRow(id)).weight_kg) === 3.6 && w1.item.weight.lb === 7.94, w1._text);
    const w2 = await upd({ weight: { value: 7.94, unit: 'lb' } });
    check('same weight in the other unit (within a gram) → conflict unless equal; 7.94 lb = 3.602 kg → conflict', w2.result === 'REVIEW_REQUIRED' && w2.conflicts[0].field === 'weight', w2._text);
    const w3 = await upd({ weight: { value: 3.6, unit: 'kg' } });
    check('identical weight → NO_CHANGE', w3.result === 'NO_CHANGE', w3._text);

    console.log('\n[U3 — description and notes append / replace]');
    const before = await itemRow(id);
    const app = await upd({ notes: { mode: 'append', text: 'Neck pickup swapped for a Seymour Duncan (seller message 2026-12-15).' } });
    const afterApp = await itemRow(id);
    check('append keeps existing notes and adds a paragraph', app.result === 'APPLIED' && afterApp.notes === `${before.notes}\n\nNeck pickup swapped for a Seymour Duncan (seller message 2026-12-15).`, afterApp.notes);
    const appAgainKey = uuid();
    const appArgs = { mutation_id: appAgainKey, item_id: id, description: { mode: 'append', text: 'Frets 90%.' } };
    const a1 = await call(tA, 'update_inventory_item', appArgs);
    const a2 = await call(tA, 'update_inventory_item', appArgs);
    const descAfter = (await itemRow(id)).description as string;
    check('retry of an append with the same mutation_id → replay, appended ONCE', a1.result === 'APPLIED' && a2.result === 'APPLIED' && a2.replayed === true && descAfter.split('Frets 90%.').length === 2, { descAfter, a2: a2._text });
    const rep = await upd({ description: { mode: 'replace', text: 'Replaced description.' } });
    check('replace of existing description → REVIEW_REQUIRED (would destroy text)', rep.result === 'REVIEW_REQUIRED' && rep.conflicts[0].field === 'description');
    const rep2 = await upd({ description: { mode: 'replace', text: 'Replaced description.' }, confirm_overwrite: ['description'] });
    check('replace with confirm_overwrite → APPLIED', rep2.result === 'APPLIED' && (await itemRow(id)).description === 'Replaced description.');

    console.log('\n[U4 — tags add / remove without touching others]');
    const t1 = await upd({ tags_add: ['Original Case', 'COA'] });
    check('add two tags; existing Gig Bag kept', t1.result === 'APPLIED' && JSON.stringify(await tagsOf(id)) === JSON.stringify(['COA', 'Gig Bag', 'Original Case']) && JSON.stringify(t1.tags_added.sort()) === JSON.stringify(['COA', 'Original Case']), t1._text);
    const t2 = await upd({ tags_remove: ['Gig Bag'] });
    check('remove one tag; the others untouched', t2.result === 'APPLIED' && JSON.stringify(await tagsOf(id)) === JSON.stringify(['COA', 'Original Case']));
    const t3 = await upd({ tags_add: ['Case Candy'], tags_remove: ['Missing Parts'] });
    check('removing a tag that is not on the item → warning only; add applied', t3.result === 'APPLIED' && t3.warnings.some((w: string) => /not on the item/.test(w)));
    const t4 = await upd({ tags_add: ['Brand New Tag'] });
    check('unknown tag on update → REJECTED INVALID_REFERENCE', t4.result === 'REJECTED' && t4.reason === 'INVALID_REFERENCE');

    console.log('\n[U5 — several fields in one request; omitted fields unchanged]');
    const snap = await itemRow(id);
    const multi = await upd({ condition: 'Very Good', purpose: 'Hybrid', estimated_sold_value: 1395, type: 'Electric Guitar', category: 'Guitars' });
    const after = await itemRow(id);
    check('condition + purpose + estimated value applied together (type unchanged → not listed)', multi.result === 'APPLIED' && after.condition === 'Very Good' && Number(after.estimated_sold_value) === 1395 && JSON.stringify(multi.changes.map((c: Any) => c.field).sort()) === JSON.stringify(['condition', 'estimated_sold_value', 'purpose']), multi._text);
    check('omitted fields unchanged (model, year, color, serial, weight, description, notes, brand)', ['model', 'year', 'color', 'serial_number', 'weight_kg', 'description', 'notes', 'brand_id', 'item_subtype_id', 'status'].every((k) => JSON.stringify(after[k]) === JSON.stringify(snap[k])));
    check('updated_at moved', after.updated_at !== snap.updated_at);

    console.log('\n[U6 — explicit clearing of optional fields]');
    const clr = await upd({ year: null, color: null, weight: null, confirm_overwrite: ['year', 'color', 'weight'] });
    const cleared = await itemRow(id);
    check('null clears year, color, weight (confirmed)', clr.result === 'APPLIED' && cleared.year === null && cleared.color === null && cleared.weight_kg === null, clr._text);
    const clrNo = await upd({ serial_number: null });
    check('clearing a stored serial without confirmation → REVIEW_REQUIRED', clrNo.result === 'REVIEW_REQUIRED' && (await itemRow(id)).serial_number === 'MX19001199');
    const clrReq = await upd({ estimated_sold_value: null });
    check('required field (estimated_sold_value) cannot be cleared', clrReq._isError || clrReq.result === 'REJECTED');

    console.log('\n[U7 — protected fields + database guard]');
    const pr = await upd({ status: 'sold', sold_date: '2026-12-01' });
    check('status / sold_date → REJECTED PROTECTED_FIELD, nothing changed', pr.result === 'REJECTED' && pr.reason === 'PROTECTED_FIELD' && (await itemRow(id)).status === 'new', pr._text);
    const pr2 = await upd({ asking_price: 1200 });
    check('asking_price → REJECTED, points to manage_listing', pr2.reason === 'PROTECTED_FIELD' && /manage_listing/.test(pr2.message));
    const { error: guardErr } = await cA.rpc('update_inventory_item_v1', { p_request: { mutation_id: uuid(), request_hash: 'x', item_id: id, set: { status: 'sold' } } });
    check('RPC itself refuses non-editable columns (PROTECTED_FIELD)', /PROTECTED_FIELD/.test(guardErr?.message ?? ''), guardErr);
    const { error: ledgerErr } = await cA.from('inventory_item_mutations').insert({ mutation_id: uuid(), kind: 'CREATE', request_hash: 'x', source: 'MCP', result: {} });
    check('ledger cannot be written directly (RPC-only guard)', !!ledgerErr, ledgerErr);
    const { error: ccErr } = await cA.rpc('update_inventory_item_v1', { p_request: { mutation_id: uuid(), request_hash: 'x', item_id: id, set: { color: 'Red' }, expected: { color: 'Blue' } } });
    check('stale expected value → CONCURRENT_UPDATE (compare-and-set), nothing written', /CONCURRENT_UPDATE/.test(ccErr?.message ?? '') && (await itemRow(id)).color === null, ccErr);
    const noop = await upd({});
    check('empty update → NO_CHANGE', noop.result === 'NO_CHANGE');

    // ── X: cross-user ─────────────────────────────────────────────────────
    console.log('\n[X — cross-user access rejection]');
    const xb = await call(tB, 'update_inventory_item', { mutation_id: uuid(), item_id: id, color: 'Stolen' });
    check('user B cannot update A\'s item (ITEM_NOT_FOUND, same as a missing item)', xb.result === 'REJECTED' && xb.reason === 'ITEM_NOT_FOUND' && (await itemRow(id)).color === null, xb._text);
    const xr = await call(tB, 'get_item_context', { item_id: id });
    check('user B cannot read A\'s item card', xr._isError && /not found/i.test(xr._text));
    const xRpc = await (await signIn(B_EMAIL)).client.rpc('update_inventory_item_v1', { p_request: { mutation_id: uuid(), request_hash: 'x', item_id: id, set: { color: 'Stolen' } } });
    check('direct RPC by B on A\'s item → ITEM_NOT_FOUND', /ITEM_NOT_FOUND/.test(xRpc.error?.message ?? ''));
    const xc = await call(tB, 'create_inventory_item', normalArgs);
    check('B reusing A\'s mutation_id creates B\'s OWN item (ledger is per user), never returns A\'s', xc.result === 'CREATED' && xc.replayed === false && xc.item_id !== c1.item_id && (await itemRow(xc.item_id)).user_id === B, xc._text);

    // ── R: read-after-write ───────────────────────────────────────────────
    console.log('\n[R — read-after-write through get_item_context]');
    await upd({ weight: { value: 8.5, unit: 'lb' } });
    const ctx = await call(tA, 'get_item_context', { item_id: id });
    check('item card returns serial, weight kg+lb, description, notes, tags, category, type, condition, purpose, ESV', ctx.item?.serial_number === 'MX19001199' && ctx.item?.weight?.kg === 3.856 && ctx.item?.weight?.lb === 8.5 && ctx.item?.description === 'Replaced description.' && /Seymour Duncan/.test(ctx.item?.notes) && ctx.item?.tags.includes('COA') && ctx.item?.category === 'Guitars' && ctx.item?.type === 'Electric Guitar' && ctx.item?.condition === 'Very Good' && ctx.item?.purpose === 'Hybrid' && ctx.item?.estimated_sold_value === 1395, ctx.item);
    check('Copy Item Context text (shared assembly) shows Weight and DESCRIPTION', /Weight: 3\.856 kg \(8\.5 lb\)/.test(ctx.item_context) && /DESCRIPTION\nReplaced description\./.test(ctx.item_context) && /Serial Number: MX19001199/.test(ctx.item_context), ctx.item_context?.slice(0, 600));
    const pureText = buildItemContext({ ...(await itemRow(id)) }, { brandName: 'Fender', categoryName: 'Guitars', typeName: 'Electric Guitar', purposeName: 'Hybrid', tagNames: [], valueIn: null, valueOut: null, totalExpenses: 0, potentialReward: null, potentialRoi: null, realizedGain: null, realizedRoi: null, acquiredDate: null });
    check('the UI Copy Item Context builder prints the same Weight line', /Weight: 3\.856 kg \(8\.5 lb\)/.test(pureText));

    // ── O: drafts ─────────────────────────────────────────────────────────
    console.log('\n[O1 — draft incoming items: weight + description via the shared rules; no completed effect]');
    const dIn = await call(tA, 'create_operation_draft', {
      mutation_id: uuid(), operation_type: 'BUY', occurred_on: '2026-12-20', channel: 'Kijiji', cash_paid: 900,
      incoming_items: [{ brand: 'Fender', model: `${TAG} Jazzmaster`, type: 'Electric Guitar', category: 'Guitars', weight: { value: 9.1, unit: 'lb' }, serial_number: 'JM-1', description: 'Offset, tremolo arm included.', notes: 'Seller asks C$900.' }],
    });
    const inRow = await itemRow(dIn.incoming_item_ids?.[0]);
    check('draft CREATED; incoming item status new with weight (9.1 lb → 4.128 kg), description, serial, notes', dIn.result === 'CREATED' && inRow.status === 'new' && Number(inRow.weight_kg) === 4.128 && inRow.description === 'Offset, tremolo arm included.' && inRow.serial_number === 'JM-1' && inRow.notes === 'Seller asks C$900.', { d: dIn._text, inRow });
    check('no deal, no cash, nothing finalized', (await dealsOf(inRow.id)).length === 0 && (await cashCount(A)) === cashBefore && ((await admin.from('operation_drafts').select('status, deal_id').eq('id', dIn.draft_id).single()).data as Any).deal_id === null);

    console.log('\n[O2 — Historical Insert × drafts]');
    const dHist = await call(tA, 'create_operation_draft', {
      mutation_id: uuid(), operation_type: 'BUY', incoming_items: [{ brand: 'Fender', model: `${TAG} Should Not Exist`, historical_insert: { acquisition_date: '2020-01-01', value_in: 500 } }],
    });
    check('historical_insert on an INCOMING item → REJECTED with the explanation; nothing written', dHist.result === 'REJECTED' && dHist.reason === 'HISTORICAL_NOT_ALLOWED_ON_INCOMING' && /acquisition/.test(dHist.message) && !(await admin.from('inventory_items').select('id').eq('model', `${TAG} Should Not Exist`)).data?.length, dHist._text);
    const ownedOut = (await admin.from('inventory_items').insert({ user_id: A, brand_id: brandG!.id, model: `${TAG} Owned Out`, status: 'owned', item_subtype_id: sub!.id, condition: 'Good', purpose_id: pur!.id, estimated_sold_value: 300 }).select('id').single()).data!.id as number;
    const onKey = uuid();
    const onArgs = {
      mutation_id: onKey, operation_type: 'TRADE', occurred_on: '2026-12-21', channel: 'Marketplace', contact_name: 'Synthetic Trader',
      outgoing_item_ids: [ownedOut],
      outgoing_new_items: [{ brand: 'Boss', model: `${TAG} DD-3 Delay`, category: 'Pedals', type: 'Pedal', condition: 'Good', purpose: 'Business', estimated_sold_value: 120, serial_number: 'DD3-778', historical_insert: { acquisition_date: '2016-09-10', value_in: 80, acquisition_method: 'purchase' } }],
      incoming_items: [{ brand: 'Gibson', model: `${TAG} Melody Maker` }],
    };
    const dOut = await call(tA, 'create_operation_draft', onArgs);
    const newOutId = dOut.historical_inserts?.[0]?.item_id;
    const newOutRow = newOutId ? await itemRow(newOutId) : null;
    check('outgoing_new_items → draft CREATED; the item is owned existing inventory with ONE historical acquisition (Historical Purchase, 2016-09-10, 80)', dOut.result === 'CREATED' && newOutRow?.status === 'owned' && (await dealsOf(newOutId)).length === 1 && (await dealsOf(newOutId))[0].deals.deal_type === 'Historical Purchase' && (await dealsOf(newOutId))[0].deals.deal_date === '2016-09-10', dOut._text);
    check('it is an OUTGOING item of the draft (with the existing owned item), not created_by_draft', JSON.stringify(dOut.outgoing_item_ids) === JSON.stringify([ownedOut, newOutId]) && ((await admin.from('operation_draft_items').select('direction, created_by_draft').eq('draft_id', dOut.draft_id).eq('item_id', newOutId).single()).data as Any)?.created_by_draft === false);
    check('draft guarantees: no completed operation, no cash, outgoing items keep status, draft OPEN', ((await admin.from('operation_drafts').select('status, deal_id').eq('id', dOut.draft_id).single()).data as Any).status === 'OPEN' && (await itemRow(ownedOut)).status === 'owned' && (await cashCount(A)) === cashBefore && (await dealsOf(ownedOut)).length === 0);
    const dOutRetry = await call(tA, 'create_operation_draft', onArgs);
    check('retry → replay: no second historical item / deal', dOutRetry.replayed === true && dOutRetry.draft_id === dOut.draft_id && ((await admin.from('inventory_items').select('id').eq('model', `${TAG} DD-3 Delay`)).data ?? []).length === 1);
    const dOutDup = await call(tA, 'create_operation_draft', { ...onArgs, mutation_id: uuid(), outgoing_item_ids: [] });
    check('the same outgoing new item again (same serial now in GT) → REVIEW_REQUIRED POSSIBLE_DUPLICATE, nothing written', dOutDup.result === 'REVIEW_REQUIRED' && dOutDup.reason === 'POSSIBLE_DUPLICATE' && dOutDup.possible_duplicates?.[0]?.item_id === newOutId, dOutDup._text);
    const dOutMiss = await call(tA, 'create_operation_draft', { mutation_id: uuid(), operation_type: 'SELL', outgoing_new_items: [{ brand: 'Boss', model: `${TAG} BD-2`, type: 'Pedal', category: 'Pedals', condition: 'Good', purpose: 'Business', estimated_sold_value: 90, historical_insert: { acquisition_method: 'unknown' } }] });
    check('outgoing new item without value_in → REVIEW_REQUIRED MISSING_REQUIRED_FIELDS (value never defaulted); nothing written', dOutMiss.result === 'REVIEW_REQUIRED' && dOutMiss.reason === 'MISSING_REQUIRED_FIELDS' && JSON.stringify(dOutMiss.missing) === JSON.stringify(['outgoing_new_items[0].historical_insert.value_in']) && !(await admin.from('inventory_items').select('id').eq('model', `${TAG} BD-2`)).data?.length, dOutMiss._text);
    const dOutDef = await call(tA, 'create_operation_draft', { mutation_id: uuid(), operation_type: 'SELL', occurred_on: '2026-12-22', outgoing_new_items: [{ brand: 'Boss', model: `${TAG} CE-2`, type: 'Pedal', category: 'Pedals', condition: 'Good', purpose: 'Business', estimated_sold_value: 150, historical_insert: { value_in: 60 } }] });
    const defOutId = dOutDef.historical_inserts?.[0]?.item_id;
    check('draft outgoing_new_items without acquisition_date → default 2024-01-01, acquisition_date_defaulted: true, Historical Import', dOutDef.result === 'CREATED' && dOutDef.historical_inserts?.[0]?.acquisition_date === '2024-01-01' && dOutDef.historical_inserts?.[0]?.acquisition_date_defaulted === true && (await dealsOf(defOutId))[0]?.deals.deal_date === '2024-01-01' && (await dealsOf(defOutId))[0]?.deals.deal_type === 'Historical Import' && dOutDef.lines.some((l: string) => /default — real date unknown/.test(l)), dOutDef._text);
    check('draft explicit outgoing date → acquisition_date_defaulted: false', dOut.historical_inserts?.[0]?.acquisition_date_defaulted === false);
    check('incoming draft items never get a historical date (no deal for the incoming item)', (await dealsOf(inRow.id)).length === 0 && dIn.historical_inserts.length === 0);
    const { data: disc, error: discErr } = await cA.rpc('discard_operation_draft', { p_draft_id: dOut.draft_id, p_remove_new_items: true });
    check('discarding the draft removes its incoming item but KEEPS the historical outgoing item (real inventory)', !discErr && (await itemRow(newOutId)) !== null && (await itemRow(newOutId)).status === 'owned' && (disc as Any).removed_item_ids.length === 1, { disc, discErr });
  } finally {
    await cleanup(admin, A); await cleanup(admin, B);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
