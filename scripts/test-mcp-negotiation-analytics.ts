/**
 * test-mcp-negotiation-analytics.ts
 *
 * get_negotiation_analytics through the REAL MCP route
 * (src/app/api/mcp/[[...path]]/route.ts: OAuth resource -> withSupabase
 * auth:'user' -> McpServer tools/list + tools/call) with real local-Supabase
 * user tokens, plus pure/semantic checks and engine parity.
 *
 * Fixture: one dedicated, self-cleaning user N with hand-computed
 * expectations (legacy Sheet leads + direct event-history leads, cash /
 * trade / mixed offers, counters, rounds, verified and unverifiable deal
 * links, multiple channels), and user O (own deals, no leads) for the
 * no-data and isolation cases — including a lead of N that points at O's
 * deal, which must never count as a verified link or leak O's deal.
 *
 * Usage:  npx tsx scripts/test-mcp-negotiation-analytics.ts
 * Local Supabase only (safety-gated).
 */

import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
  assertLocalSupabaseUrl, assertLocalSupabaseIsRunning,
} from './setup-analytics-test-fixtures';
import { torontoLocalDate } from '../src/lib/analytics/automation/torontoSchedule';
import {
  buildNegotiationAnalytics, loadNegotiationAnalyticsInputs, loadNegotiationAnalyticsInputsForCurrentUser,
  evidenceStrength, STRENGTH_MIN_SAMPLE, COUNTER_SIZE_BUCKETS,
} from '../src/lib/analytics/negotiationAnalytics';
import { computeLinkedDealMetrics } from '../src/lib/analytics/advice/linkedDealAnalytics';
import { LEAD_STAGES, STAGE_RANK, NEGOTIATING_PLUS_STAGES, HIGH_INTENT_PLUS_STAGES } from '../src/lib/leads/semantics';

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) { passed++; console.log(`  PASS: ${label}`); }
  else { failed++; console.log(`  FAIL: ${label}`, detail !== undefined ? JSON.stringify(detail).slice(0, 700) : ''); }
}
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const N_EMAIL = 'mcp-negotiation-n@example.test';
const O_EMAIL = 'mcp-negotiation-o@example.test';
const PASSWORD = 'Mcp-Negotiation-Local-Only-1!';
const TAG = 'MCPNEG';
const SECRET_NAME = 'Secret Negotiator Mcpneg';
const SECRET_NOTE = 'SECRET-NOTE-MCPNEG';

const addDays = (date: string, delta: number) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
};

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
async function callTool(token: string, args: Record<string, unknown> = {}) {
  const t0 = performance.now();
  const result = await mcp(token, 'tools/call', { name: 'get_negotiation_analytics', arguments: args });
  const ms = Math.round(performance.now() - t0);
  const text: string = result?.content?.[0]?.text ?? JSON.stringify(result);
  let json: Any = null;
  try { json = JSON.parse(text); } catch { /* error text */ }
  return { json, text, isError: result?.isError === true || !!result?.rpcError, ms, bytes: text.length };
}

async function ensureUser(admin: SupabaseClient, email: string): Promise<number> {
  const { data: created } = await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  let authId = created?.user?.id;
  if (!authId) {
    const { data } = await admin.auth.admin.listUsers({ perPage: 500 });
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
async function tokenFor(email: string): Promise<string> {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await c.auth.signInWithPassword({ email, password: PASSWORD });
  if (error || !data.session) throw new Error(`sign-in ${email}: ${error?.message}`);
  return data.session.access_token;
}
async function userClient(email: string): Promise<SupabaseClient> {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await c.auth.signInWithPassword({ email, password: PASSWORD });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return c;
}

async function cleanup(admin: SupabaseClient, userId: number) {
  await admin.from('item_leads').delete().eq('user_id', userId); // lead_events cascade (service role)
  const { data: items } = await admin.from('inventory_items').select('id').eq('user_id', userId);
  const ids = (items ?? []).map((r) => r.id as number);
  if (ids.length) await admin.from('deal_items').delete().in('item_id', ids);
  await admin.from('deals').delete().eq('user_id', userId);
  if (ids.length) await admin.from('inventory_items').delete().in('id', ids);
}

async function build(admin: SupabaseClient, N: number, O: number, E: string) {
  const d = (n: number) => addDays(E, -n);
  const idOf = async (table: string, col: string, val: string) => {
    const { data } = await admin.from(table).select('id').eq(col, val).limit(1).single();
    return data!.id as number;
  };
  const ch = { marketplace: await idOf('deal_channels', 'name', 'Marketplace'), kijiji: await idOf('deal_channels', 'name', 'Kijiji'), reverb: await idOf('deal_channels', 'name', 'Reverb'), regular: await idOf('deal_channels', 'name', 'Regular Buyer / Seller') };
  const { data: brandRow } = await admin.from('brands').select('id').limit(1).single();
  const item = async (user: number, key: string) => {
    const { data, error } = await admin.from('inventory_items').insert({ user_id: user, brand_id: brandRow!.id, model: `${TAG} ${key}`, status: 'owned', serial_number: `${TAG}:${key}` }).select('id').single();
    if (error) throw new Error(`item ${key}: ${error.message}`);
    return data.id as number;
  };
  const deal = async (user: number, itemId: number, date: string) => {
    const { data, error } = await admin.from('deals').insert({ user_id: user, deal_type: 'sale', deal_date: date, deal_channel_id: ch.marketplace, cash_received: 1000 }).select('id').single();
    if (error) throw new Error(`deal: ${error.message}`);
    await admin.from('deal_items').insert({ user_id: user, deal_id: data.id, item_id: itemId, direction: 'out', total_value: 1000 });
    return data.id as number;
  };
  const { data: src } = await admin.from('lead_import_sources').upsert(
    { user_id: N, source_code: 'GT_LEAD_LOG', provider: 'GOOGLE_SHEETS', source_name: `${TAG} Fixture`, spreadsheet_id: `${TAG}-${N}`, sheet_name: 'Leads', is_enabled: true },
    { onConflict: 'user_id,source_code' },
  ).select('id').single();

  interface LeadSpec {
    itemId: number; origin: 'SHEET' | 'DIRECT'; channel: number | null; offer: 'NONE' | 'CASH' | 'TRADE' | 'MIXED';
    peak: string; source: 'DERIVED' | 'LEGACY_AUDIT' | 'LEGACY_STRUCTURED'; status: string; outcome?: string | null;
    first: string | null; dealId?: number | null; buyerMsgs?: number;
  }
  const lead = async (s: LeadSpec) => {
    const { data, error } = await admin.from('item_leads').insert({
      user_id: N, inventory_item_id: s.itemId, lead_id: crypto.randomUUID(), origin: s.origin,
      source_id: s.origin === 'SHEET' ? src!.id : null, lead_quality: s.origin === 'SHEET' ? 'SERIOUS' : null,
      deal_channel_id: s.channel, first_contact_at: s.first, offer_type: s.offer,
      cash_component: s.offer === 'TRADE' ? 0 : s.offer === 'MIXED' ? 200 : null,
      peak_stage: s.peak, peak_stage_source: s.source, status: s.status, outcome_reason: s.outcome ?? null,
      deal_id: s.dealId ?? null, buyer_message_count: s.buyerMsgs ?? 2, our_message_count: 1,
      contact_name: SECRET_NAME, contact_name_source: 'LEAD_LOG', notes: SECRET_NOTE,
      source_updated_at: new Date().toISOString(),
    }).select('id').single();
    if (error) throw new Error(`lead: ${error.message}`);
    return data.id as number;
  };
  const event = async (leadId: number, type: string, direction: 'INBOUND' | 'OUTBOUND' | 'INTERNAL', at: string, payload: Record<string, unknown>) => {
    const { error } = await admin.from('lead_events').insert({
      user_id: N, item_lead_id: leadId, event_type: type, direction, occurred_at: `${at}T15:00:00Z`, summary: `${TAG} ${type}`,
      message_count: direction === 'INTERNAL' ? 0 : 1, expects_reply: false, payload, provenance: 'OBSERVED', actor: 'USER', source: 'MCP',
      content_hash: crypto.randomUUID(),
    });
    if (error) throw new Error(`event: ${error.message}`);
  };
  const cash = (amount: number) => ({ offer: { cash_terms: 'AMOUNT', cash_amount: amount, items: [] } });

  const I = [] as number[];
  for (let i = 1; i <= 9; i++) I.push(await item(N, `I${i}`));
  const oItem = await item(O, 'O1');
  const D1 = await deal(N, I[0], d(5));
  const D2 = await deal(N, I[5], d(40));
  const OD = await deal(O, oItem, d(7)); // another user's deal

  const L1 = await lead({ itemId: I[0], origin: 'DIRECT', channel: ch.marketplace, offer: 'CASH', peak: 'CONVERTED', source: 'DERIVED', status: 'COMPLETED', first: d(15), dealId: D1 });
  await event(L1, 'OFFER', 'INBOUND', d(15), cash(800));
  await event(L1, 'OFFER', 'OUTBOUND', d(14), cash(1000)); // counter +25% -> '>20-30'
  await event(L1, 'OFFER', 'INBOUND', d(13), cash(900));   // buyer improved
  const L2 = await lead({ itemId: I[1], origin: 'DIRECT', channel: ch.kijiji, offer: 'CASH', peak: 'NEGOTIATING', source: 'DERIVED', status: 'GHOSTED', first: d(12) });
  await event(L2, 'OFFER', 'INBOUND', d(12), cash(500));
  await event(L2, 'OFFER', 'OUTBOUND', d(11), cash(520));  // counter +4% -> '0-5', no reply
  await lead({ itemId: I[2], origin: 'SHEET', channel: ch.marketplace, offer: 'TRADE', peak: 'HIGH_INTENT', source: 'LEGACY_AUDIT', status: 'COMPLETED', first: d(50) }); // L3 completed, NO deal_id
  await lead({ itemId: I[3], origin: 'SHEET', channel: ch.reverb, offer: 'MIXED', peak: 'NEGOTIATING', source: 'LEGACY_STRUCTURED', status: 'DECLINED_BY_ME', outcome: 'TRADE_NOT_INTERESTING', first: d(45) }); // L4
  await lead({ itemId: I[4], origin: 'SHEET', channel: ch.kijiji, offer: 'NONE', peak: 'INQUIRY', source: 'LEGACY_AUDIT', status: 'OPEN', first: d(3), buyerMsgs: 50 }); // L5: 50 messages, still INQUIRY
  const L6 = await lead({ itemId: I[5], origin: 'DIRECT', channel: ch.marketplace, offer: 'MIXED', peak: 'CONVERTED', source: 'DERIVED', status: 'COMPLETED', first: d(60), dealId: D2 });
  await event(L6, 'OFFER', 'INBOUND', d(60), { offer: { cash_terms: 'AMOUNT', cash_amount: 200, items: [{ description: 'Pedal X' }] } });
  await lead({ itemId: I[6], origin: 'SHEET', channel: ch.marketplace, offer: 'CASH', peak: 'CONVERTED', source: 'LEGACY_AUDIT', status: 'COMPLETED', first: d(20), dealId: OD }); // L7: link to O's deal -> unverifiable
  await lead({ itemId: I[7], origin: 'SHEET', channel: ch.regular, offer: 'CASH', peak: 'ENGAGED', source: 'LEGACY_AUDIT', status: 'OPEN', first: d(2) }); // L8
  await lead({ itemId: I[8], origin: 'SHEET', channel: ch.marketplace, offer: 'NONE', peak: 'NEGOTIATING', source: 'LEGACY_AUDIT', status: 'GHOSTED', first: null }); // L9 undated
  return { D1, D2, OD, d };
}

function pureChecks() {
  console.log('\n[P — semantics that must stay fixed]');
  check('stage order INQUIRY < ENGAGED < NEGOTIATING < HIGH_INTENT < CONVERTED', JSON.stringify(LEAD_STAGES) === JSON.stringify(['INQUIRY', 'ENGAGED', 'NEGOTIATING', 'HIGH_INTENT', 'CONVERTED']) && LEAD_STAGES.every((s, i) => STAGE_RANK[s] === i + 1));
  check('Negotiating+ = NEGOTIATING, HIGH_INTENT, CONVERTED', JSON.stringify([...NEGOTIATING_PLUS_STAGES]) === JSON.stringify(['NEGOTIATING', 'HIGH_INTENT', 'CONVERTED']));
  check('High Intent+ = HIGH_INTENT, CONVERTED', JSON.stringify([...HIGH_INTENT_PLUS_STAGES]) === JSON.stringify(['HIGH_INTENT', 'CONVERTED']));
  check('evidence strength thresholds unchanged (10 / 30 / 100)', STRENGTH_MIN_SAMPLE.low === 10 && STRENGTH_MIN_SAMPLE.moderate === 30 && STRENGTH_MIN_SAMPLE.stronger === 100 && evidenceStrength(9) === 'insufficient' && evidenceStrength(10) === 'low' && evidenceStrength(29) === 'low' && evidenceStrength(30) === 'moderate' && evidenceStrength(100) === 'stronger');
  check('counter-size buckets unchanged', JSON.stringify(COUNTER_SIZE_BUCKETS.map((b) => b.bucket)) === JSON.stringify(['0-5', '>5-10', '>10-15', '>15-20', '>20-30', '>30']));
  const leads = [
    { status: 'COMPLETED', lead_quality: '', offer_type: 'CASH', deal_id: 1, deal_channel_id: null, first_contact_at: '2026-01-01', peak_stage: 'CONVERTED' },
    { status: 'OPEN', lead_quality: 'SERIOUS', offer_type: 'NONE', deal_id: null, deal_channel_id: null, first_contact_at: null, peak_stage: 'INQUIRY' },
  ];
  const coach = computeLinkedDealMetrics(leads, new Map([[1, '2026-01-11']]));
  const mcpView = computeLinkedDealMetrics(leads, new Map([[1, '2026-01-11']]), { isNegotiatingPlus: (l) => ['NEGOTIATING', 'HIGH_INTENT', 'CONVERTED'].includes(l.peak_stage) });
  check('linked-deal default (Coach) still uses legacy lead_quality Serious+', coach.serious_plus_lead_count === 1 && coach.serious_plus_leads_with_deal_id === 0);
  check('linked-deal MCP predicate uses peak_stage Negotiating+', mcpView.serious_plus_lead_count === 1 && mcpView.serious_plus_leads_with_deal_id === 1);
  check('every other linked metric identical between the two (only the Negotiating+ population differs)', JSON.stringify({ ...coach, serious_plus_lead_count: 0, serious_plus_leads_with_deal_id: 0, serious_plus_linked_deal_rate_to_date_pct: 0 }) === JSON.stringify({ ...mcpView, serious_plus_lead_count: 0, serious_plus_leads_with_deal_id: 0, serious_plus_linked_deal_rate_to_date_pct: 0 }) && coach.median_days_first_contact_to_deal_date === 10);
}

async function main() {
  assertLocalSupabaseUrl(SUPABASE_URL);
  await assertLocalSupabaseIsRunning(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = SUPABASE_ANON_KEY;
  routePost = (await import('../src/app/api/mcp/[[...path]]/route')).POST;
  pureChecks();

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const N = await ensureUser(admin, N_EMAIL);
  const O = await ensureUser(admin, O_EMAIL);
  const E = torontoLocalDate();
  await cleanup(admin, N); await cleanup(admin, O);
  try {
    const fx = await build(admin, N, O, E);
    const tokN = await tokenFor(N_EMAIL);
    const tokO = await tokenFor(O_EMAIL);

    console.log('\n[M1 — discovery through the real route]');
    const list = await mcp(tokN, 'tools/list', {});
    const tools: Any[] = list.tools ?? [];
    const tool = tools.find((t) => t.name === 'get_negotiation_analytics');
    check('tools/list has 16 tools including get_negotiation_analytics', tools.length === 16 && !!tool, tools.map((t) => t.name));
    check('phase-1 analytics tools still listed', ['get_inventory_analysis', 'get_performance_patterns', 'get_listing_demand'].every((n) => tools.some((t) => t.name === n)));
    const props = tool?.inputSchema?.properties ?? {};
    check('schema: from_date, to_date, channel, offer_type (CASH/TRADE/MIXED) — nothing else', JSON.stringify(Object.keys(props).sort()) === JSON.stringify(['channel', 'from_date', 'offer_type', 'to_date']) && JSON.stringify(props.offer_type?.items?.enum) === JSON.stringify(['CASH', 'TRADE', 'MIXED']), props);
    check('annotated read-only', tool?.annotations?.readOnlyHint === true && tool?.annotations?.destructiveHint === false);
    const anon = await mcp('', 'tools/call', { name: 'get_negotiation_analytics', arguments: {} });
    check('anonymous request rejected (401 before any tool runs)', anon.httpStatus === 401, anon);

    console.log('\n[M2 — default call: lifetime + month comparison]');
    const def = await callTool(tokN, {});
    check('default call succeeds', !def.isError && !!def.json, def.text.slice(0, 300));
    const r = def.json;
    check('metadata: versions, lifetime effective period, as_of today', r.metadata.negotiation_analytics_version === '1.0' && r.metadata.linked_deal_analytics_version === '1.0' && r.metadata.effective_period.mode === 'lifetime' && r.metadata.as_of === E);
    check('pipeline entry by peak stage (9 leads: 1 INQUIRY, 1 ENGAGED, 3 NEGOTIATING, 1 HIGH_INTENT, 3 CONVERTED)', r.pipeline_entry.total_leads === 9 && JSON.stringify(r.pipeline_entry.by_peak_stage) === JSON.stringify({ INQUIRY: 1, ENGAGED: 1, NEGOTIATING: 3, HIGH_INTENT: 1, CONVERTED: 3, UNKNOWN: 0 }), r.pipeline_entry.by_peak_stage);
    check('reached Negotiating+ 7/9, High Intent+ 4/9 (with sample size + strength)', r.pipeline_entry.reached_negotiating_plus.count === 7 && r.pipeline_entry.reached_negotiating_plus.sample_size === 9 && r.pipeline_entry.reached_high_intent_plus.count === 4 && r.pipeline_entry.reached_negotiating_plus.evidence_strength === 'insufficient');
    check('message count alone does not define stage (50-message lead stays INQUIRY)', r.pipeline_entry.by_peak_stage.INQUIRY === 1);
    check('current status does not erase peak stage (GHOSTED leads that negotiated stay Negotiating+)', r.funnel.negotiating_count === 7 && r.outcomes.by_status.GHOSTED.count === 2);
    check('funnel: 7 Negotiating+, 4 High Intent+, 3 converted, 0 still open', r.funnel.negotiating_count === 7 && r.funnel.high_intent_count === 4 && r.funnel.converted_count === 3 && r.funnel.still_open_count === 0, r.funnel);
    check('outcomes use canonical statuses: COMPLETED 4, GHOSTED 2, DECLINED_BY_ME 1 (reason TRADE_NOT_INTERESTING)', r.outcomes.by_status.COMPLETED.count === 4 && r.outcomes.by_status.DECLINED_BY_ME.count === 1 && r.outcomes.declined_by_me_reasons.TRADE_NOT_INTERESTING === 1 && Object.keys(r.outcomes.by_status).join() === 'OPEN,AGREED,COMPLETED,FAILED_AFTER_AGREEMENT,DECLINED_BY_ME,DECLINED_BY_THEM,GHOSTED,CLOSED');
    const ot = (t: string) => r.by_offer_type.find((s: Any) => s.offer_type === t);
    check('by_offer_type: CASH 3, TRADE 1, MIXED 2, UNKNOWN 1', ot('CASH').lead_count === 3 && ot('TRADE').lead_count === 1 && ot('MIXED').lead_count === 2 && ot('UNKNOWN').lead_count === 1);
    const chn = (c: string) => r.by_channel.find((s: Any) => s.channel === c);
    check('by_channel (canonical): Marketplace 5, Kijiji 1, Reverb 1, Regular Buyer/Seller 0, Other 0', chn('Marketplace').lead_count === 5 && chn('Kijiji').lead_count === 1 && chn('Reverb').lead_count === 1 && chn('Regular Buyer/Seller').lead_count === 0 && chn('Other').lead_count === 0);
    check('legacy vs event coverage: 3 Negotiating+ leads with complete events, 4 legacy snapshot-only; origin + stage-source tallies', r.data_coverage.negotiating_plus_with_complete_event_history === 3 && r.data_coverage.negotiating_plus_legacy_snapshot_only === 4 && r.data_coverage.by_origin.DIRECT === 3 && r.data_coverage.by_origin.SHEET === 6 && r.data_coverage.by_peak_stage_source.LEGACY_STRUCTURED === 1 && r.data_coverage.leads_without_first_contact_date === 1, r.data_coverage);
    check('rounds use the engine definition: known 3, unknown 4, median 2, distribution 1:1 / 2-3:2', r.rounds.rounds_known_count === 3 && r.rounds.rounds_unknown_count === 4 && r.rounds.median_rounds === 2 && r.rounds.distribution.find((b: Any) => b.bucket === '1').lead_count === 1 && r.rounds.distribution.find((b: Any) => b.bucket === '2-3').lead_count === 2, r.rounds);
    check('counters from real offer events: 2 counters on 2 leads; 1 buyer reply, 1 improved, 1 ghosted, 1 agreed/completed', r.counter_behavior.our_counter_count === 2 && r.counter_behavior.leads_with_our_counter === 2 && r.counter_behavior.buyer_replied.count === 1 && r.counter_behavior.buyer_improved.count === 1 && r.counter_behavior.resolution.BUYER_GHOSTED === 1 && r.counter_behavior.resolution.AGREED_OR_COMPLETED === 1, r.counter_behavior);
    const bucket = (b: string) => r.counter_size.buckets.find((x: Any) => x.bucket === b);
    check('counter size uses the engine buckets: +4% -> 0-5 (ghosted), +25% -> >20-30 (converted)', bucket('0-5').sample_size === 1 && bucket('0-5').ghosted.count === 1 && bucket('>20-30').sample_size === 1 && bucket('>20-30').conversion.count === 1 && r.counter_size.numeric_counter_analysis_eligible === 2);
    check('thresholds + definitions exposed', r.metadata.thresholds.material_difference_pp === 10 && r.metadata.thresholds.counter_size_buckets.length === 6 && /concrete OFFER/.test(r.semantics.rounds));
    check('month comparison present, basis stated, partial flag correct', !!r.period_comparison && /month to date/.test(r.period_comparison.basis) && r.period_comparison.current_period_is_partial === (E < new Date(Date.UTC(+E.slice(0, 4), +E.slice(5, 7), 0)).toISOString().slice(0, 10)) && Array.isArray(r.period_comparison.metrics));

    console.log('\n[M3 — linked-deal evidence]');
    const ld = r.linked_deal_evidence;
    check('coverage: 4 completed, 2 with VERIFIED deal_id, 2 without -> 50% coverage', ld.coverage.completed_leads === 4 && ld.coverage.completed_leads_with_deal_id === 2 && ld.coverage.completed_leads_without_deal_id === 2 && ld.coverage.deal_linkage_coverage_pct === 50, ld.coverage);
    check('cross-user deal link is NOT counted (deal_links_not_verified = 1)', ld.coverage.deal_links_not_verified === 1 && ld.coverage.linked_leads === 2);
    check('linked_deal_rate denominator = all cohort leads (2/9)', ld.linked_deal_rate.count === 2 && ld.linked_deal_rate.sample_size === 9);
    check('negotiating_plus_linked_deal_rate denominator = peak-stage Negotiating+ leads (2/7)', ld.negotiating_plus_linked_deal_rate.count === 2 && ld.negotiating_plus_linked_deal_rate.sample_size === 7);
    check('offer_lead_linked_deal_rate denominator = leads with a structured offer (2/7)', ld.offer_lead_linked_deal_rate.count === 2 && ld.offer_lead_linked_deal_rate.sample_size === 7);
    check('first contact -> linked deal: median 15 days (10 and 20), sample 2', ld.first_contact_to_linked_deal.median_days === 15 && ld.first_contact_to_linked_deal.sample_size === 2);
    const mk = ld.by_channel.find((c: Any) => c.channel === 'Marketplace');
    check('by channel keeps coverage: Marketplace 5 leads, 4 completed, 2 linked, 50%', mk.coverage.total_leads === 5 && mk.coverage.completed_leads === 4 && mk.coverage.completed_leads_with_deal_id === 2 && mk.coverage.deal_linkage_coverage_pct === 50);
    check('by offer type: MIXED offer lead linked 1/2', ld.by_offer_type.find((c: Any) => c.offer_type === 'MIXED').linked_deal_rate.count === 1);
    check('no conversion_rate field; no unlinked deal count anywhere', !/conversion_rate|realized_deal_count/.test(def.text));
    check('the other user\'s deal id / date never appear', !def.text.includes(`"${fx.OD}"`) && !new RegExp(`[^0-9]${fx.OD}[^0-9]`).test(JSON.stringify(ld)));
    check('aggregates only: no buyer names, notes, events, lead or counter rows', !def.text.includes(SECRET_NAME) && !def.text.includes(SECRET_NOTE) && !/"drilldown"|"counters":\[|"lead_id"|"counter_event_id"/.test(def.text));
    check('no Coach source ids / recommendation fields', !/"(negotiation|linked_deal):|"(recommended|suggested)[a-z_]*":|"action[a-z_]*":/.test(def.text));
    check('limitations include engine + linkage + filter notes', r.limitations.length >= 10 && r.limitations.some((l: string) => /deal_id backfilled/.test(l)));

    console.log('\n[M4 — engine parity: RLS-scoped loader == Coach loader; MCP == engine]');
    const nClient = await userClient(N_EMAIL);
    const rlsInputs = await loadNegotiationAnalyticsInputsForCurrentUser(nClient);
    const svcInputs = await loadNegotiationAnalyticsInputs({ client: admin, appUserId: N });
    const strip = (i: Any) => JSON.stringify({ ...i, channelNameById: Array.from(i.channelNameById.entries()) });
    check('RLS-scoped inputs identical to the Coach (service, appUserId) inputs', strip(rlsInputs) === strip(svcInputs));
    const direct = buildNegotiationAnalytics(svcInputs, {});
    check('funnel/outcomes/rounds/counters/buckets equal the engine run directly', JSON.stringify([direct.funnel, direct.outcomes, direct.rounds, direct.counter_behavior, direct.counter_size_buckets, direct.by_channel, direct.by_offer_type]) === JSON.stringify([r.funnel, r.outcomes, r.rounds, r.counter_behavior, r.counter_size, r.by_channel, r.by_offer_type]));

    console.log('\n[M5 — explicit window, filters, no-data, isolation]');
    const win = await callTool(tokN, { from_date: fx.d(20) });
    check('window [today-20, today]: 5 leads, 3 Negotiating+, partial, preceding equal window compared', win.json.pipeline_entry.total_leads === 5 && win.json.funnel.negotiating_count === 3 && win.json.metadata.effective_period.is_partial === true && win.json.period_comparison.comparison_period.end_date === fx.d(21) && win.json.period_comparison.current_period_is_partial === true, [win.json.pipeline_entry.total_leads, win.json.funnel.negotiating_count, win.json.period_comparison?.comparison_period]);
    check('undated lead excluded from a dated window', win.json.data_coverage.leads_without_first_contact_date === 0);
    const past = await callTool(tokN, { from_date: fx.d(70), to_date: fx.d(40) });
    check('closed past window: 3 leads (L3, L4, L6), not partial', past.json.pipeline_entry.total_leads === 3 && past.json.metadata.effective_period.is_partial === false);
    const kij = await callTool(tokN, { channel: ['Kijiji'] });
    check('channel filter Kijiji: 2 leads, 1 Negotiating+, only Kijiji segment populated', kij.json.pipeline_entry.total_leads === 2 && kij.json.funnel.negotiating_count === 1 && kij.json.by_channel.filter((c: Any) => c.lead_count > 0).map((c: Any) => c.channel).join() === 'Kijiji');
    const regular = await callTool(tokN, { channel: ['regular buyer / seller'] });
    check('channel filter accepts the DB spelling of Regular Buyer/Seller', !regular.isError && regular.json.pipeline_entry.total_leads === 1);
    const mixed = await callTool(tokN, { offer_type: ['MIXED'] });
    check('offer_type MIXED: 2 Negotiating+ leads, 1 linked', mixed.json.funnel.negotiating_count === 2 && mixed.json.linked_deal_evidence.linked_deal_rate.count === 1);
    const badCh = await callTool(tokN, { channel: ['Craigslist'] });
    check('unknown channel rejected', badCh.isError && /Unknown channel/.test(badCh.text));
    const toOnly = await callTool(tokN, { to_date: E });
    check('to_date without from_date rejected', toOnly.isError);
    const future = await callTool(tokN, { from_date: addDays(E, 2) });
    check('future from_date rejected', future.isError);
    const o = await callTool(tokO, {});
    check('no-data user: zero leads, null rates with insufficient strength, no error', !o.isError && o.json.pipeline_entry.total_leads === 0 && o.json.funnel.negotiating_count === 0 && o.json.linked_deal_evidence.linked_deal_rate.rate_pct === null && o.json.linked_deal_evidence.linked_deal_rate.evidence_strength === 'insufficient');
    check('user O never sees user N\'s leads or the link to O\'s own deal', o.json.linked_deal_evidence.coverage.linked_leads === 0 && !o.text.includes(SECRET_NAME));

    console.log('\n[T — timing (local)]');
    console.log(`  default: ${def.ms} ms, ${(def.bytes / 1024).toFixed(1)} KB; window: ${win.ms} ms, ${(win.bytes / 1024).toFixed(1)} KB; past window: ${past.ms} ms`);
  } finally {
    await cleanup(admin, N); await cleanup(admin, O);
    console.log('\n[cleanup] users N/O fixture data removed');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
