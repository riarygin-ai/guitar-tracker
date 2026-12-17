/**
 * test-mcp-analytics-phase1.ts
 *
 * MCP analytics phase 1 (migration 20261210000000):
 *   - get_inventory_analysis + include_decision_evidence (OIDS)
 *   - get_performance_patterns (Pattern Discovery + realized-performance Insights)
 *   - get_listing_demand (Listing Demand Evidence)
 *
 * Every tool assertion goes through the REAL MCP route
 * (src/app/api/mcp/[[...path]]/route.ts POST: withOAuthProtectedResource ->
 * withSupabase({auth:'user'}) -> McpServer tools/list + tools/call) with a real
 * local-Supabase user access token — not just the service layer.
 *
 * Also:
 *   - SQL parity: each new chain-free builder is byte-identical to the
 *     section build_analytics_snapshot_v2_13 itself produces (OIDS with
 *     v2.2/v2.12 corrections, the four Insights performance sections), and
 *     Listing Evidence v1.1 (default) == v1.0.
 *   - security: wrappers are caller-scoped, inner builders are not
 *     executable by `authenticated`, no wrapper takes an identity
 *     parameter, no other user's item ever appears.
 *   - timings for every tool path.
 *
 * Data: the shared analytics fixture (users A/B, idempotent) for Business /
 * Hybrid / Personal / historical OIDS cases and the "insufficient data"
 * Pattern Discovery case, plus one dedicated, self-cleaning user C built
 * here (designed CATEGORY pattern + exact Listing Demand exposure /
 * attribution scenario).
 *
 * Usage:  npx tsx scripts/test-mcp-analytics-phase1.ts
 * Local Supabase only (safety-gated).
 */

import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
  TEST_USER_A_EMAIL, TEST_USER_B_EMAIL, TEST_USER_PASSWORD,
  assertLocalSupabaseUrl, assertLocalSupabaseIsRunning, setupAnalyticsTestFixtures,
} from './setup-analytics-test-fixtures';
import { torontoLocalDate } from '../src/lib/analytics/automation/torontoSchedule';
import { runPatternDiscovery } from '../src/lib/analytics/patternDiscovery';
import { selectFindings } from '../src/lib/analytics/insights/selectFindings';
import { projectFinding, PERFORMANCE_FINDING_FAMILY, PERFORMANCE_PATTERN_FAMILIES, segmentLabel } from '../src/lib/analytics/performancePatternsService';
import { projectItemDecisionEvidence, projectOpenInventoryDecisionEvidence } from '../src/lib/analytics/openInventoryDecisionEvidence';

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) { passed++; console.log(`  PASS: ${label}`); }
  else { failed++; console.log(`  FAIL: ${label}`, detail !== undefined ? JSON.stringify(detail).slice(0, 600) : ''); }
}
const near = (a: unknown, b: number, eps = 0.011) => typeof a === 'number' && Math.abs(a - b) < eps;
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const C_EMAIL = 'mcp-analytics-phase1-c@example.test';
const C_PASSWORD = 'Mcp-Analytics-Phase1-Local-Only-1!';
const TAG = 'MCPP1';
const SECRET_NOTE = 'SECRET-NOTE-MCPP1-do-not-leak';
const SECRET_NAME = 'Secret Buyer Mcpp1';

function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

// ── MCP over the real route ─────────────────────────────────────────────────
let routePost: (req: Request) => Promise<Response>;
async function mcp(token: string, method: string, params: Record<string, unknown>): Promise<Any> {
  const res = await routePost(new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  }));
  const text = await res.text();
  if (res.status !== 200) throw new Error(`MCP ${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  const msg = JSON.parse(line ? line.slice(6) : text);
  if (msg.error) return { rpcError: msg.error };
  return msg.result;
}
async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ json: Any; text: string; isError: boolean; ms: number; bytes: number }> {
  const t0 = performance.now();
  const result = await mcp(token, 'tools/call', { name, arguments: args });
  const ms = Math.round(performance.now() - t0);
  if (result?.rpcError) return { json: null, text: JSON.stringify(result.rpcError), isError: true, ms, bytes: 0 };
  const text = result.content?.[0]?.text ?? '';
  let json: Any = null;
  try { json = JSON.parse(text); } catch { /* error text */ }
  return { json, text, isError: result.isError === true, ms, bytes: text.length };
}

// ── fixture helpers ────────────────────────────────────────────────────────
async function ensureAuthUser(admin: SupabaseClient, email: string, password: string): Promise<string> {
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (!error && created.user) return created.user.id;
  const { data: listed } = await admin.auth.admin.listUsers({ perPage: 500 });
  const match = listed?.users.find((u) => u.email === email);
  if (match) return match.id;
  throw new Error(`auth user ${email}: ${error?.message}`);
}
async function appUserId(admin: SupabaseClient, authId: string): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const { data } = await admin.from('app_users').select('id').eq('auth_user_id', authId).maybeSingle();
    if (data) return data.id as number;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('app_users row never appeared');
}
async function token(email: string, password: string): Promise<string> {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error || !data.session) throw new Error(`sign-in ${email}: ${error?.message}`);
  return data.session.access_token;
}
async function userClient(email: string, password: string): Promise<SupabaseClient> {
  const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`sign-in ${email}: ${error.message}`);
  return c;
}
async function idOf(admin: SupabaseClient, table: string, col: string, val: string): Promise<number> {
  const { data, error } = await admin.from(table).select('id').ilike(col, val).limit(1).maybeSingle();
  if (error || !data) throw new Error(`${table}.${col}=${val} not found`);
  return data.id as number;
}
async function subtype(admin: SupabaseClient, cat: string, sub: string): Promise<number> {
  const catId = await idOf(admin, 'item_categories', 'name', cat);
  const { data } = await admin.from('item_subtypes').select('id').eq('category_id', catId).eq('name', sub).single();
  return data!.id as number;
}

interface Created { items: number[]; deals: number[]; listings: number[]; leads: number[] }

async function cleanupUserC(admin: SupabaseClient, userId: number) {
  await admin.from('item_leads').delete().eq('user_id', userId);
  const { data: items } = await admin.from('inventory_items').select('id').eq('user_id', userId);
  const ids = (items ?? []).map((r) => r.id as number);
  if (ids.length) {
    await admin.from('item_listings').delete().in('inventory_item_id', ids);
    await admin.from('deal_items').delete().in('item_id', ids);
  }
  await admin.from('deals').delete().eq('user_id', userId);
  if (ids.length) await admin.from('inventory_items').delete().in('id', ids);
}

async function buildUserC(admin: SupabaseClient, userId: number, E: string) {
  const created: Created = { items: [], deals: [], listings: [], leads: [] };
  const d = (n: number) => addDays(E, -n);
  const brand = await (async () => {
    const { data } = await admin.from('brands').select('id').eq('name', `${TAG} Brand`).maybeSingle();
    if (data) return data.id as number;
    const { data: c } = await admin.from('brands').insert({ name: `${TAG} Brand` }).select('id').single();
    return c!.id as number;
  })();
  const st = {
    guitar: await subtype(admin, 'Guitars', 'Electric Guitar'),
    amp: await subtype(admin, 'Amps', 'Amp'),
    pedal: await subtype(admin, 'Pedals', 'Pedal'),
    parts: await subtype(admin, 'Parts', 'Parts'),
  };
  const purpose = {
    business: await idOf(admin, 'item_purposes', 'name', 'Business'),
    hybrid: await idOf(admin, 'item_purposes', 'name', 'Hybrid'),
    personal: await idOf(admin, 'item_purposes', 'name', 'Personal'),
  };
  const ch = {
    marketplace: await idOf(admin, 'deal_channels', 'name', 'Marketplace'),
    kijiji: await idOf(admin, 'deal_channels', 'name', 'Kijiji'),
    reverb: await idOf(admin, 'deal_channels', 'name', 'Reverb'),
  };

  async function item(key: string, subtypeId: number, purposeId: number, opts: { estimated?: number; status?: string } = {}) {
    const { data, error } = await admin.from('inventory_items').insert({
      user_id: userId, brand_id: brand, item_subtype_id: subtypeId, purpose_id: purposeId, model: `${TAG} ${key}`,
      status: opts.status ?? 'owned', serial_number: `${TAG}:${key}`, estimated_sold_value: opts.estimated ?? null,
    }).select('id').single();
    if (error) throw new Error(`item ${key}: ${error.message}`);
    created.items.push(data.id as number);
    return data.id as number;
  }
  async function deal(type: string, date: string, itemId: number, direction: 'in' | 'out', value: number, channelId: number | null = null) {
    const { data, error } = await admin.from('deals').insert({
      user_id: userId, deal_type: type, deal_date: date, deal_channel_id: channelId,
      cash_paid: direction === 'in' ? value : 0, cash_received: direction === 'out' ? value : 0,
    }).select('id').single();
    if (error) throw new Error(`deal: ${error.message}`);
    created.deals.push(data.id as number);
    const { error: e2 } = await admin.from('deal_items').insert({ user_id: userId, deal_id: data.id, item_id: itemId, direction, total_value: value });
    if (e2) throw new Error(`deal_item: ${e2.message}`);
  }
  async function listing(itemId: number, channelId: number, status: 'active' | 'ended', listedAt: string, endedAt: string | null = null) {
    const { data, error } = await admin.from('item_listings').insert({
      user_id: userId, inventory_item_id: itemId, deal_channel_id: channelId, status, listed_at: listedAt, ended_at: endedAt,
      is_ai_generated: false, asking_price: 1000,
    }).select('id').single();
    if (error) throw new Error(`listing: ${error.message}`);
    created.listings.push(data.id as number);
  }
  const { data: src } = await admin.from('lead_import_sources').upsert(
    { user_id: userId, source_code: 'GT_LEAD_LOG', provider: 'GOOGLE_SHEETS', source_name: `${TAG} Fixture`, spreadsheet_id: `${TAG}-${userId}`, sheet_name: 'Leads', is_enabled: true },
    { onConflict: 'user_id,source_code' },
  ).select('id').single();
  async function lead(itemId: number, firstContact: string, channelId: number | null, stage: 'INQUIRY' | 'ENGAGED' | 'NEGOTIATING' | 'HIGH_INTENT', offer: 'NONE' | 'CASH' | 'TRADE' = 'NONE', bestCash: number | null = null) {
    const quality = stage === 'HIGH_INTENT' ? 'HIGH_INTENT' : stage === 'NEGOTIATING' ? 'SERIOUS' : stage === 'ENGAGED' ? 'ENGAGED' : 'LOW';
    const { data, error } = await admin.from('item_leads').insert({
      user_id: userId, source_id: src!.id, inventory_item_id: itemId, lead_id: crypto.randomUUID(),
      first_contact_at: firstContact, deal_channel_id: channelId, source_channel: null,
      lead_quality: quality, peak_stage: stage, peak_stage_source: 'DERIVED',
      offer_type: offer, cash_component: offer === 'TRADE' ? 0 : null, best_cash_offer: bestCash,
      status: 'OPEN', buyer_message_count: 3, our_message_count: 2,
      notes: SECRET_NOTE, contact_name: SECRET_NAME, contact_name_source: 'LEAD_LOG',
      source_updated_at: new Date().toISOString(),
    }).select('id').single();
    if (error) throw new Error(`lead: ${error.message}`);
    created.leads.push(data.id as number);
  }

  // Realized history for Pattern Discovery: 3 categories x 6 realized items.
  // Guitars: 1000 -> 1600 (profit 600, ROI 60%); Amps/Pedals: 1000 -> 1100.
  const realizedIds: number[] = [];
  const groups: [string, number, number][] = [['G', st.guitar, 1600], ['A', st.amp, 1100], ['P', st.pedal, 1100]];
  const purposesCycle = [purpose.business, purpose.personal, purpose.hybrid];
  for (const [prefix, subtypeId, exitValue] of groups) {
    for (let i = 0; i < 6; i++) {
      const id = await item(`realized-${prefix}${i}`, subtypeId, purposesCycle[i % 3], { status: 'sold' });
      await deal('purchase', d(200), id, 'in', 1000);
      // 30 days on market for every realized item: gives comparable-DOM cohorts
      // (exercises v2.12 Hybrid DOM codes) while keeping DOM neutral between
      // categories for Pattern Discovery. Ended long before any demand window.
      await listing(id, ch.marketplace, 'ended', d(130), d(100));
      await deal('sale', d(100), id, 'out', exitValue);
      realizedIds.push(id);
    }
  }
  // S: realized at d(4) on Marketplace with a stale 'active' listing (exposure clipped at exit).
  const S = await item('S-stale', st.parts, purpose.business, { status: 'sold' });
  await deal('purchase', d(60), S, 'in', 500);
  await listing(S, ch.marketplace, 'active', d(30));
  await deal('sale', d(4), S, 'out', 600, ch.marketplace);
  realizedIds.push(S);

  // Open inventory.
  const M = await item('M-business', st.guitar, purpose.business, { estimated: 1500 });
  await deal('purchase', d(40), M, 'in', 1200);
  await listing(M, ch.marketplace, 'active', d(20));
  await listing(M, ch.marketplace, 'ended', d(10), d(3)); // overlapping duplicate cycle -> deduped
  const X = await item('X-hybrid', st.guitar, purpose.hybrid, { estimated: 1700 });
  await deal('purchase', d(300), X, 'in', 1500);
  await listing(X, ch.marketplace, 'active', d(200));
  await listing(X, ch.kijiji, 'active', d(30));
  const Z = await item('Z-personal', st.amp, purpose.personal, { estimated: 9500 });
  await deal('purchase', d(90), Z, 'in', 9000);
  await listing(Z, ch.reverb, 'active', d(40));
  const Q = await item('Q-business', st.pedal, purpose.business, { estimated: 350 });
  await deal('purchase', d(10), Q, 'in', 300);
  await listing(Q, ch.marketplace, 'active', d(2));
  const U = await item('U-business-unlisted', st.pedal, purpose.business, { estimated: 250 });
  await deal('purchase', d(150), U, 'in', 200);
  const P2 = await item('P2-personal-unlisted', st.pedal, purpose.personal);
  await deal('purchase', d(20), P2, 'in', 150);

  // Leads.
  await lead(M, d(2), ch.marketplace, 'NEGOTIATING', 'CASH', 900); // item + channel attributed
  await lead(M, d(1), ch.kijiji, 'ENGAGED');                       // item-attributed only (M not on Kijiji)
  await lead(M, d(3), null, 'HIGH_INTENT');                        // no normalized channel -> item-attributed only
  await lead(X, d(1), ch.kijiji, 'ENGAGED', 'TRADE');              // item + channel attributed (multi-channel item)
  await lead(Q, d(5), ch.marketplace, 'INQUIRY');                  // before Q's exposure -> not attributed
  await lead(M, d(12), ch.marketplace, 'INQUIRY');                 // comparison period
  return { created, realizedIds, ids: { S, M, X, Z, Q, U, P2 }, ch };
}

// ── pure checks ─────────────────────────────────────────────────────────────
function pureChecks() {
  console.log('\n[P1 — OIDS projection (pure)]');
  const row = {
    item_id: 1, item_display_name: 'x', brand_name: 'Fender', type_name: 'Telecaster', category_name: 'Guitars',
    current_purpose_name: 'Hybrid', purpose_policy_status: 'mapped', disposition_mode: 'selective_realization',
    acquisition_value_band_label: '$1,000-1,999', open_capital_share_percent: 12.5, purpose_open_capital_share_percent: 50,
    listed_flag: true, current_dom_days: 45, listing_channel_names: ['Marketplace'], is_historical_import: false,
    economic_cohort: { cohort_scope: 'brand_type_band', cohort_key: 'brand_id=8,type_id=1,band=$1,000-1,999', realized_item_count: 5, median_net_profit: 300, confidence: 'low' },
    liquidity_cohort: { cohort_scope: 'brand_band_purpose', cohort_key: 'brand_id=8,band=x,purpose_id=2', median_days_on_market: 20, p75_days_on_market: 30 },
    liquidity_cohort_match: 'purpose_matched', comparable_evidence_available: true,
    reason_codes: ['HYBRID_REVIEW_REQUIRED', 'HYBRID_DOM_ABOVE_COMPARABLE_MEDIAN'], estimated_sold_value: 1500,
  };
  const de = projectItemDecisionEvidence(row, { hybridSignals: ['LONG_HOLD_SIGNAL'] });
  const s = JSON.stringify(de);
  check('raw cohort keys never appear (brand_id=..., cohort_key)', !/cohort_key|brand_id=|type_id=|purpose_id=/.test(s), s);
  check('economic cohort scope in business terms (brand/type/band names)', de.economic_cohort?.match.level === 'brand_type_band' && de.economic_cohort.match.brand === 'Fender' && de.economic_cohort.match.type === 'Telecaster' && de.economic_cohort.match.acquisition_value_band === '$1,000-1,999');
  check('liquidity cohort: purpose-matched scope names the Purpose; purpose_match preserved', de.liquidity_cohort?.match.purpose === 'Hybrid' && de.liquidity_cohort?.purpose_match === 'purpose_matched' && de.liquidity_cohort.match.type === undefined);
  check('hybrid item carries hybrid_review_signals, no personal_control_codes', Array.isArray(de.hybrid_review_signals) && de.personal_control_codes === undefined);
  check('reason codes passed through unchanged', JSON.stringify(de.reason_codes) === JSON.stringify(row.reason_codes));
  check('item limitations are item-specific only (estimate), in OIDS vocabulary; no per-item repetition of portfolio caveats', JSON.stringify(de.limitations) === JSON.stringify(['ESTIMATED_VALUE_IS_USER_ESTIMATE']), de.limitations);
  check('cohort match carries only level + names (descriptions live once in capital_position.cohort_levels)', !('description' in (de.economic_cohort?.match ?? {})) && !('level_order' in (de.economic_cohort?.match ?? {})));
  const cross = projectItemDecisionEvidence({ ...row, liquidity_cohort: { cohort_scope: 'category_band_all_purposes' }, liquidity_cohort_match: 'cross_purpose_fallback' });
  check('cross-Purpose liquidity scope never names a Purpose', cross.liquidity_cohort?.match.purpose === undefined && cross.liquidity_cohort?.match.category === 'Guitars');
  check('projectOpenInventoryDecisionEvidence rejects malformed input', projectOpenInventoryDecisionEvidence(null) === null && projectOpenInventoryDecisionEvidence({}) === null);

  console.log('\n[P2 — performance finding projection (pure)]');
  const f = {
    finding_code: 'STRONG_LISTING_PLATFORM', family: 'listing_platform_performance', direction: 'strength', status: 'selected',
    headline: 'H', summary: 'S', segment: { listing_channel_id: 1, listing_channel_name: 'Marketplace' }, metrics: { m: 1 },
    baseline: { type: 'peer_listing_platform_median_baseline', median_net_profit: 5 }, triggered_rules: ['X'], confidence: 'stronger',
    limitations: ['L'], evidence_refs: ['target_user_listing_channel_evidence.performance_by_listing_channel'],
    runner_up: { segment: { listing_channel_name: 'Kijiji' }, metrics: {}, triggered_rules: [], reason_not_selected: 'R' },
  };
  const pf = projectFinding(f) as Any;
  const ps = JSON.stringify(pf);
  check('finding mapped to the Pattern Discovery family code', pf.family === 'LISTING_PLATFORM');
  check('no headline/summary/evidence_refs/status in a public finding', !('headline' in pf) && !('summary' in pf) && !/evidence_refs|target_user_/.test(ps) && !('status' in pf));
  check('peer baseline + runner-up kept', pf.peer_baseline?.baseline_type === 'peer_listing_platform_median_baseline' && pf.peer_baseline.median_net_profit === 5 && pf.runner_up?.segment_label === 'Listing platform: Kijiji');
  check('every performance finding family is a canonical Pattern Discovery family', Object.values(PERFORMANCE_FINDING_FAMILY).every((fam) => PERFORMANCE_PATTERN_FAMILIES.includes(fam)));
  check('13 canonical families exposed', PERFORMANCE_PATTERN_FAMILIES.length === 13, PERFORMANCE_PATTERN_FAMILIES);
  check('segmentLabel uses names only', segmentLabel({ category_id: 1, category_name: 'Guitars', type_name: 'Electric' }) === 'Category: Guitars · Type: Electric');
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  assertLocalSupabaseUrl(SUPABASE_URL);
  await assertLocalSupabaseIsRunning(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = SUPABASE_ANON_KEY;
  routePost = (await import('../src/app/api/mcp/[[...path]]/route')).POST;

  pureChecks();

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const fixture = await setupAnalyticsTestFixtures(admin);
  const userA = fixture.userAId;
  const userB = fixture.userBId;
  const cAuth = await ensureAuthUser(admin, C_EMAIL, C_PASSWORD);
  const userC = await appUserId(admin, cAuth);
  const E = torontoLocalDate();
  await cleanupUserC(admin, userC);
  let built: Awaited<ReturnType<typeof buildUserC>> | null = null;
  try {
    built = await buildUserC(admin, userC, E);
    const tokA = await token(TEST_USER_A_EMAIL, TEST_USER_PASSWORD);
    const tokB = await token(TEST_USER_B_EMAIL, TEST_USER_PASSWORD);
    const tokC = await token(C_EMAIL, C_PASSWORD);
    const ids = built.ids;
    const timings: Record<string, string> = {};

    // ── SQL parity ──────────────────────────────────────────────────────
    console.log('\n[S1 — SQL parity: chain-free builders == build_analytics_snapshot_v2_13 sections; v1.1 default == v1.0]');
    for (const [label, uid] of [['A', userA], ['B', userB], ['C', userC]] as const) {
      const [snap, oids, perf, le0, le1, le1t, v21] = await Promise.all([
        admin.rpc('build_analytics_snapshot_v2_13', { p_target_user_id: uid }),
        admin.rpc('_build_open_inventory_decision_evidence_v2_12', { p_target_user_id: uid }),
        admin.rpc('_build_performance_findings_evidence_v2_13', { p_target_user_id: uid }),
        admin.rpc('build_listing_evidence_v1_0', { p_target_user_id: uid }),
        admin.rpc('build_listing_evidence_v1_1', { p_target_user_id: uid, p_include_decision_evidence: false }),
        admin.rpc('build_listing_evidence_v1_1', { p_target_user_id: uid, p_include_decision_evidence: true }),
        admin.rpc('build_analytics_snapshot_v2_1', { p_target_user_id: uid }),
      ]);
      const s = snap.data as Any;
      const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      check(`${label}: OIDS (v2.1 + v2.2 + v2.12) == v2_13 target_user_open_inventory_evidence`, eq(oids.data, s.target_user_open_inventory_evidence));
      for (const k of ['target_user_acquisition_evidence', 'target_user_inventory_segmentation_evidence', 'target_user_deal_channel_evidence', 'target_user_listing_channel_evidence']) {
        check(`${label}: performance evidence ${k} == v2_13`, eq((perf.data as Any)[k], s[k]));
      }
      const strip = (j: Any) => { const { generated_at, schema_version, open_inventory_decision_evidence, ...rest } = j; void generated_at; void schema_version; void open_inventory_decision_evidence; return rest; };
      check(`${label}: Listing Evidence v1.1 (default) == v1.0 except schema_version/generated_at`, eq(strip(le1.data), strip(le0.data)) && (le1.data as Any).schema_version === '1.1');
      check(`${label}: v1.1 default carries no decision evidence; v1.1 true carries exactly the corrected OIDS`, !('open_inventory_decision_evidence' in (le1.data as Any)) && eq((le1t.data as Any).open_inventory_decision_evidence, oids.data));
      const rawCodes = JSON.stringify((v21.data as Any).target_user_open_inventory_evidence.item_decision_evidence);
      const corrected = JSON.stringify((oids.data as Any).item_decision_evidence);
      check(`${label}: uncorrected v2.1 code HYBRID_RECENT_INSUFFICIENT_HISTORY never survives`, !corrected.includes('HYBRID_RECENT_INSUFFICIENT_HISTORY'));
      if (label === 'A') check('A: the v2.1 raw evidence really had the uncorrected code (correction is exercised)', rawCodes.includes('HYBRID_RECENT_INSUFFICIENT_HISTORY'));
    }

    // ── security ───────────────────────────────────────────────────────
    console.log('\n[S2 — security / isolation]');
    {
      const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } });
      const cA = await userClient(TEST_USER_A_EMAIL, TEST_USER_PASSWORD);
      for (const fn of ['build_listing_evidence_v1_1_for_current_user', 'pattern_discovery_evidence_v2_13_for_current_user', 'performance_findings_evidence_v2_13_for_current_user']) {
        const { error } = await anon.rpc(fn);
        check(`anon cannot execute ${fn}`, !!error, error?.message);
      }
      const { error: anonDemand } = await anon.rpc('build_listing_demand_evidence_v1_1_for_current_user', { p_start_date: addDays(E, -6), p_end_date: E, p_trend_weeks: 4 });
      check('anon cannot execute build_listing_demand_evidence_v1_1_for_current_user', !!anonDemand);
      for (const [fn, args] of [
        ['build_listing_evidence_v1_1', { p_target_user_id: userB, p_include_decision_evidence: true }],
        ['_build_open_inventory_decision_evidence_v2_12', { p_target_user_id: userB }],
        ['_build_performance_findings_evidence_v2_13', { p_target_user_id: userB }],
        ['_build_pattern_discovery_evidence_v2_13', { p_target_user_id: userB }],
        ['build_listing_demand_evidence_v1_1', { p_target_user_id: userB, p_start_date: addDays(E, -6), p_end_date: E, p_trend_weeks: 4 }],
        ['_correct_hybrid_recent_reason_codes_v2_2', { p_item_decision_evidence: [] }],
      ] as const) {
        const { error } = await cA.rpc(fn, args as Any);
        check(`authenticated user A cannot call trusted-parameter ${fn} for user B`, !!error, error?.message);
      }
      const { error: svcErr } = await admin.rpc('pattern_discovery_evidence_v2_13_for_current_user');
      check('a caller with no app user (service_role, no auth.uid) gets an error, not a NULL-user computation', !!svcErr && /No Guitar Tracker user/.test(svcErr.message), svcErr?.message);
      const fs = await import('fs');
      const mig = fs.readFileSync('supabase/migrations/20261210000000_mcp_analytics_phase1.sql', 'utf8');
      const wrappers = Array.from(mig.matchAll(/CREATE OR REPLACE FUNCTION public\.([a-z0-9_]+_for_current_user)\(([^)]*)\)/g));
      check('migration defines exactly 4 _for_current_user wrappers', wrappers.length === 4, wrappers.map((w) => w[1]));
      check('no wrapper accepts an identity parameter', wrappers.every((w) => !/user|owner|account/i.test(w[2])), wrappers.map((w) => w[2]));
      check('every wrapper resolves identity only via get_app_user_id() and is SECURITY DEFINER with pinned search_path', (mig.match(/v_user int := public\.get_app_user_id\(\);/g) ?? []).length === 4 && (mig.match(/SECURITY DEFINER\nSET search_path = public/g) ?? []).length === 4);
      check('wrappers are not executable by anon/PUBLIC (REVOKE ... FROM PUBLIC, anon)', (mig.match(/_for_current_user\([^)]*\) FROM PUBLIC, anon;/g) ?? []).length === 4);
    }

    // ── tools/list ─────────────────────────────────────────────────────
    console.log('\n[M1 — tools/list through the real MCP route]');
    const list = await mcp(tokC, 'tools/list', {});
    const tools: Any[] = list.tools ?? [];
    const names = tools.map((t) => t.name).sort();
    check('tools/list has 18 tools (phase 2 added get_negotiation_analytics; 2026-12-16 create/update_inventory_item)', names.length === 18, names);
    for (const n of ['search_inventory', 'get_item_context', 'get_inventory_analysis', 'get_lead_activity', 'find_contact_history', 'get_leads', 'get_operations_analysis', 'get_operation_context', 'get_deal_chain', 'record_lead_interaction', 'void_lead_event', 'manage_listing', 'create_operation_draft', 'get_performance_patterns', 'get_listing_demand', 'get_negotiation_analytics']) {
      check(`tools/list contains ${n}`, names.includes(n));
    }
    const inv = tools.find((t) => t.name === 'get_inventory_analysis');
    check('get_inventory_analysis advertises include_decision_evidence (boolean)', inv?.inputSchema?.properties?.include_decision_evidence?.type === 'boolean', inv?.inputSchema?.properties?.include_decision_evidence);
    const pp = tools.find((t) => t.name === 'get_performance_patterns');
    check('get_performance_patterns advertises family (13-code enum) / include_hypotheses / include_segments', (pp?.inputSchema?.properties?.family?.items?.enum ?? []).length === 13 && pp?.inputSchema?.properties?.include_hypotheses?.type === 'boolean' && pp?.inputSchema?.properties?.include_segments?.type === 'boolean', pp?.inputSchema);
    check('get_performance_patterns + get_listing_demand annotated read-only', pp?.annotations?.readOnlyHint === true && tools.find((t) => t.name === 'get_listing_demand')?.annotations?.readOnlyHint === true);
    const ld = tools.find((t) => t.name === 'get_listing_demand');
    check('get_listing_demand advertises end_date / trend_weeks / include_items', !!ld?.inputSchema?.properties?.end_date && !!ld?.inputSchema?.properties?.trend_weeks && ld?.inputSchema?.properties?.include_items?.type === 'boolean', ld?.inputSchema);
    check('no tool input schema has a user identifier', !/"(user_id|target_user_id|p_target_user_id|owner_id|account_id)"/.test(JSON.stringify(tools.map((t) => t.inputSchema))));

    // ── get_inventory_analysis + OIDS ─────────────────────────────────
    console.log('\n[M2 — get_inventory_analysis: default vs include_decision_evidence]');
    {
      const def = await callTool(tokA, 'get_inventory_analysis', {});
      const withDe = await callTool(tokA, 'get_inventory_analysis', { include_decision_evidence: true });
      timings['get_inventory_analysis default (A)'] = `${def.ms} ms, ${(def.bytes / 1024).toFixed(1)} KB`;
      timings['get_inventory_analysis decision evidence (A)'] = `${withDe.ms} ms, ${(withDe.bytes / 1024).toFixed(1)} KB`;
      check('default call succeeds', !def.isError && !!def.json?.data, def.text.slice(0, 200));
      check('default: no decision_evidence on any item, no capital_position', !def.text.includes('"decision_evidence"') && !('capital_position' in def.json.data));
      check('with flag: call succeeds with capital_position', !withDe.isError && !!withDe.json?.data?.capital_position);
      const d = withDe.json.data;
      const allItems: Any[] = [...d.listed_items, ...d.unlisted_business_items, ...d.unlisted_hybrid_items, ...d.unlisted_unclassified_items];
      check('with flag: every itemized item carries a non-null decision_evidence', allItems.length > 0 && allItems.every((i) => i.decision_evidence && typeof i.decision_evidence === 'object'));
      const stripDe = (data: Any) => JSON.parse(JSON.stringify({ ...data, capital_position: undefined, generated_at: undefined }, (k, v) => (k === 'decision_evidence' ? undefined : v)));
      check('default dataset == flagged dataset minus decision fields (default path unchanged)', JSON.stringify(stripDe(d)) === JSON.stringify(stripDe(def.json.data)));
      const s = withDe.text;
      check('no Coach action policy / raw cohort keys / Coach source ids in the response', !/recommended_action_code|priority_profile|"cohort_key"|brand_id=|"insight:|"pattern:|"hypothesis:|"demand:|evidence_refs|allowed_source_ids/.test(s));

      const { data: snap } = await admin.rpc('build_analytics_snapshot_v2_13', { p_target_user_id: userA });
      const raw: Any[] = (snap as Any).target_user_open_inventory_evidence.item_decision_evidence;
      const rawById = new Map(raw.map((r) => [r.item_id, r]));
      const personalItems: Any[] = d.capital_position.personal_inventory_control.items;
      const reachable = new Map<number, Any>();
      for (const i of allItems) reachable.set(i.item_id, i.decision_evidence);
      for (const p of personalItems) if (!reachable.has(p.item_id)) reachable.set(p.item_id, p.decision_evidence);
      check('all open Purposes eligible: every OIDS item (Business/Hybrid/Personal/unclassified) is reachable with decision evidence', raw.every((r) => reachable.has(r.item_id) && reachable.get(r.item_id)), raw.filter((r) => !reachable.has(r.item_id)).map((r) => [r.item_id, r.current_purpose_name]));
      let codesEqual = true; let cohortsEqual = true; let liqEqual = true;
      for (const [id, de] of Array.from(reachable.entries())) {
        const r = rawById.get(id);
        if (!r || !de) continue;
        if (JSON.stringify(de.reason_codes) !== JSON.stringify(r.reason_codes)) codesEqual = false;
        const ec = r.economic_cohort;
        if ((ec === null) !== (de.economic_cohort === null)) cohortsEqual = false;
        else if (ec && (de.economic_cohort.match.level !== ec.cohort_scope || de.economic_cohort.realized_item_count !== ec.realized_item_count || de.economic_cohort.median_net_profit !== ec.median_net_profit || de.economic_cohort.median_roi !== ec.median_roi || de.economic_cohort.realization_rate_percent !== ec.realization_rate_percent || de.economic_cohort.confidence !== ec.confidence)) cohortsEqual = false;
        const lc = r.liquidity_cohort;
        if ((lc === null) !== (de.liquidity_cohort === null)) liqEqual = false;
        else if (lc && (de.liquidity_cohort.match.level !== lc.cohort_scope || de.liquidity_cohort.purpose_match !== r.liquidity_cohort_match || de.liquidity_cohort.median_days_on_market !== lc.median_days_on_market || de.liquidity_cohort.p75_days_on_market !== lc.p75_days_on_market || de.liquidity_cohort.median_holding_days !== lc.median_holding_days)) liqEqual = false;
      }
      check('reason_codes identical to the v2_13 snapshot for every item (corrected semantics)', codesEqual);
      check('economic cohort (fallback level + values) identical to OIDS for every item', cohortsEqual);
      check('liquidity cohort (level, purpose-match, DOM/holding) identical to OIDS for every item', liqEqual);
      const purposeMatchedOk = Array.from(reachable.values()).every((de: Any) => !de?.liquidity_cohort || ((de.liquidity_cohort.purpose_match === 'purpose_matched') === (de.liquidity_cohort.match.purpose !== undefined)));
      check('purpose-matched liquidity cohorts (and only those) name the Purpose', purposeMatchedOk);

      const it = fixture.items;
      const deOf = (id: number) => reachable.get(id);
      const biz = deOf(it.businessLongDomOpen);
      check('Business item: Business policy + Business-only evidence codes', biz?.purpose_bucket === 'business' && biz.disposition_mode === 'active_realization' && biz.reason_codes.some((c: string) => c.startsWith('BUSINESS_')), biz?.reason_codes);
      const hyb = deOf(it.hybridRecentOpen);
      check('Hybrid item: neutral review signals, Hybrid codes only, no BUSINESS_ codes', hyb?.purpose_bucket === 'hybrid' && Array.isArray(hyb.hybrid_review_signals) && hyb.reason_codes.includes('HYBRID_REVIEW_REQUIRED') && !hyb.reason_codes.some((c: string) => c.startsWith('BUSINESS_')), hyb?.reason_codes);
      const { data: v21A } = await admin.rpc('build_analytics_snapshot_v2_1', { p_target_user_id: userA });
      const uncorrected: Any[] = (v21A as Any).target_user_open_inventory_evidence.item_decision_evidence.filter((r: Any) => r.reason_codes.includes('HYBRID_RECENT_INSUFFICIENT_HISTORY'));
      check('v2.2 correction: every item with the v2.1 HYBRID_RECENT_INSUFFICIENT_HISTORY code now carries exactly HYBRID_RECENT_ITEM (age < 30) or HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY (no reliable age)',
        uncorrected.length > 0 && uncorrected.every((r) => {
          const de = deOf(r.item_id);
          const expectedCode = r.ownership_age_days === null ? 'HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY' : 'HYBRID_RECENT_ITEM';
          return de && de.reason_codes.includes(expectedCode) && !de.reason_codes.includes('HYBRID_RECENT_INSUFFICIENT_HISTORY');
        }), uncorrected.map((r) => r.item_id));
      const hist = deOf(it.hybridHistoricalOpen);
      check('historical-import Hybrid item: HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY, no ownership age, historical limitation', hist?.reason_codes.includes('HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY') && hist.lifecycle.is_historical_import === true && hist.limitations.includes('HISTORICAL_ACQUISITION_DATE_UNRELIABLE'), hist);
      const pers = deOf(it.personalOpenItem);
      const sellPressure = /^(BUSINESS_|HYBRID_)|^HIGH_CAPITAL_EXPOSURE$|^LOW_ESTIMATED_UPSIDE_RELATIVE_TO_CAPITAL$|^NEGATIVE_ESTIMATED_UPSIDE$|^HISTORICAL_AGE_UNRELIABLE$/;
      check('Personal item: personal bucket, control codes only, no Business-style sell-pressure codes', pers?.purpose_bucket === 'personal' && Array.isArray(pers.personal_control_codes) && !pers.reason_codes.some((c: string) => sellPressure.test(c)), pers?.reason_codes);
      check('no Personal item anywhere carries a sell-pressure code', Array.from(reachable.values()).filter((x: Any) => x?.purpose_bucket === 'personal').every((x: Any) => !x.reason_codes.some((c: string) => sellPressure.test(c))));
      check('listing-state caveat represented (LISTING_ACTIVE_STATE_INFERRED on every item + portfolio limitation)', Array.from(reachable.values()).every((x: Any) => x.reason_codes.includes('LISTING_ACTIVE_STATE_INFERRED')) && d.capital_position.limitations.includes('HAS_LISTING_HISTORY_IS_NOT_CURRENT_LISTING_STATE'));
      check('shared-cohort caveat + evidence-only stated once at portfolio level', d.capital_position.limitations.includes('COMPARABLE_COHORTS_ARE_AGGREGATES_OF_ALL_APP_USERS_REALIZED_ITEMS') && d.capital_position.limitations.includes('EVIDENCE_ONLY_NO_RECOMMENDATIONS') && !!d.capital_position.cohort_levels?.liquidity?.purpose);
      check('Personal items already itemized are not repeated in capital_position (decision_evidence_location=listed_items)', personalItems.every((p: Any) => (p.decision_evidence_location === 'listed_items') === allItems.some((i) => i.item_id === p.item_id) && (p.decision_evidence_location === 'here') === (p.decision_evidence !== null)));
      const shares = Array.from(reachable.values()).map((x: Any) => x.capital.open_capital_share_percent).filter((v: Any) => typeof v === 'number');
      const sum = shares.reduce((a: number, b: number) => a + b, 0);
      check('capital shares: per-item open_capital_share_percent sums to ~100 over positive-value items', Math.abs(sum - 100) < 0.5, sum);
      const byPurposeSum = d.capital_position.by_purpose.reduce((a: number, b: Any) => a + (b.open_capital_percent ?? 0), 0);
      check('capital_position.by_purpose open_capital_percent sums to ~100', Math.abs(byPurposeSum - 100) < 0.5, byPurposeSum);
      check('capital_position.population matches OIDS open_item_count', d.capital_position.population.open_item_count === raw.length, [d.capital_position.population.open_item_count, raw.length]);
      check('capital_position keeps listing history wording (no listed/unlisted ambiguity)', 'listing_history_open_item_count' in d.capital_position.population && !('listed_open_item_count' in d.capital_position.population));

      // Deploy-order safety: simulate a server where migration 20261210000000 is not applied yet.
      const realA = await userClient(TEST_USER_A_EMAIL, TEST_USER_PASSWORD);
      const noV11 = new Proxy(realA, {
        get(target, prop, receiver) {
          if (prop === 'rpc') {
            return (fn: string, args?: Any) => (fn === 'build_listing_evidence_v1_1_for_current_user'
              ? Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
              : target.rpc(fn, args));
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as SupabaseClient;
      const { getInventoryAnalysisForUser } = await import('../src/lib/analytics/inventoryAnalysisService');
      const fallback = await getInventoryAnalysisForUser(noV11, {});
      check('pre-migration server: default get_inventory_analysis falls back to v1.0 and returns the identical dataset', JSON.stringify(stripDe(fallback.data)) === JSON.stringify(stripDe(def.json.data)));
      let flagErr = '';
      try { await getInventoryAnalysisForUser(noV11, { include_decision_evidence: true }); } catch (e) { flagErr = (e as Error).message; }
      check('pre-migration server: include_decision_evidence gives a clear "migration pending" error', /migration 20261210000000 pending/.test(flagErr), flagErr);

      const filtered = await callTool(tokA, 'get_inventory_analysis', { include_decision_evidence: true, purpose: ['Business'] });
      check('filters still apply to items; capital_position stays whole-portfolio', filtered.json.data.unlisted_hybrid_items.length === 0 && filtered.json.data.capital_position.population.open_item_count === raw.length);

      // user C: designed Business/Hybrid/Personal open items
      const cRes = await callTool(tokC, 'get_inventory_analysis', { include_decision_evidence: true });
      const cItems: Any[] = [...cRes.json.data.listed_items, ...cRes.json.data.unlisted_business_items];
      const cDe = (id: number) => cItems.find((i) => i.item_id === id)?.decision_evidence ?? cRes.json.data.capital_position.personal_inventory_control.items.find((p: Any) => p.item_id === id)?.decision_evidence;
      check('C Business unlisted (U): BUSINESS_UNLISTED_OPEN_ITEM + BUSINESS_OWNERSHIP_AGE_120_PLUS', cDe(ids.U)?.reason_codes.includes('BUSINESS_UNLISTED_OPEN_ITEM') && cDe(ids.U)?.reason_codes.includes('BUSINESS_OWNERSHIP_AGE_120_PLUS'), cDe(ids.U)?.reason_codes);
      check('C Hybrid listed 200 days (X): v2.12 HYBRID_DOM_ABOVE_COMPARABLE_* signal present', cDe(ids.X)?.reason_codes.some((c: string) => c.startsWith('HYBRID_DOM_ABOVE_COMPARABLE_')), cDe(ids.X)?.reason_codes);
      check('C Personal high-capital listed (Z): PERSONAL_HIGH_CAPITAL_EXPOSURE, never HIGH_CAPITAL_EXPOSURE', cDe(ids.Z)?.reason_codes.includes('PERSONAL_HIGH_CAPITAL_EXPOSURE') && !cDe(ids.Z)?.reason_codes.includes('HIGH_CAPITAL_EXPOSURE'), cDe(ids.Z)?.reason_codes);
      check('C Personal unlisted (P2) is visible via capital_position.personal_inventory_control', !!cRes.json.data.capital_position.personal_inventory_control.items.find((p: Any) => p.item_id === ids.P2)?.decision_evidence);
      const cText = cRes.text;
      check('no user-A/B item id appears in user C inventory analysis', ![it.businessLongDomOpen, it.hybridRecentOpen, it.personalOpenItem, it.userBOpenFender, it.userBPersonalOpen].some((id) => new RegExp(`"item_id":${id}[,}]`).test(cText)));
    }

    // ── get_performance_patterns ───────────────────────────────────────
    console.log('\n[M3 — get_performance_patterns]');
    {
      const def = await callTool(tokC, 'get_performance_patterns', {});
      timings['get_performance_patterns default (C)'] = `${def.ms} ms, ${(def.bytes / 1024).toFixed(1)} KB`;
      check('default call succeeds', !def.isError && !!def.json, def.text.slice(0, 300));
      const r = def.json;
      check('versions: PD schema/engine 1.0, PD source analytics 2.13, evidence analytics 2.13, Insights 1.8 (source 2.12 by convention)', r.versions.pattern_discovery.schema_version === '1.0' && r.versions.pattern_discovery.engine_version === '1.0' && r.versions.pattern_discovery.source_analytics_version === '2.13' && r.versions.evidence_analytics_definition_version === '2.13' && r.versions.insights.insights_engine_version === '1.8' && r.versions.insights.source_analytics_version === '2.12', r.versions);
      check('computed on demand with as_of / generated_at', r.computation === 'on_demand' && typeof r.as_of === 'string' && typeof r.generated_at === 'string');
      check('realized-only population: 19 realized items (open inventory excluded)', r.population_summary?.total_realized_item_count === 19, r.population_summary);
      const cat = r.patterns.find((p: Any) => p.family === 'CATEGORY');
      check('designed CATEGORY pattern is CONFIRMED (Guitars economic advantage)', cat?.evidence_tier === 'confirmed' && cat.segment?.category_name === 'Guitars' && ['ECONOMIC_ADVANTAGE', 'BALANCED_STRENGTH'].includes(cat.pattern_type), r.patterns);
      check('pattern sample size = 6 realized items', cat?.realized_item_count === 6);
      const profit = cat?.metric_effects.find((m: Any) => m.metric === 'median_net_profit');
      const roi = cat?.metric_effects.find((m: Any) => m.metric === 'median_roi');
      check('leave-one-out peer baseline + effect preserved: profit 600 vs peer median 100 (+500)', near(profit?.value, 600) && near(profit?.peer_baseline_median, 100) && near(profit?.advantage, 500) && profit?.material === true, profit);
      check('ROI effect preserved: 60 vs 10 (+50 pp)', near(roi?.value, 60) && near(roi?.peer_baseline_median, 10) && near(roi?.advantage, 50), roi);
      // engine parity (same evidence, same engine, run directly)
      const { data: ev } = await admin.rpc('_build_pattern_discovery_evidence_v2_13', { p_target_user_id: userC });
      const direct = runPatternDiscovery(ev);
      check('patterns/hypotheses identical to running the engine directly (codes, effects)', JSON.stringify(direct.selected_patterns.map((p) => [p.pattern_code, p.metric_effects.map((m) => m.advantage_value)])) === JSON.stringify(r.patterns.map((p: Any) => [p.pattern_code, p.metric_effects.map((m: Any) => m.advantage)])) && direct.emerging_hypotheses.length === (r.hypotheses ?? []).length);
      check('selection_summary is the engine\'s own', JSON.stringify(direct.selection_summary) === JSON.stringify(r.selection_summary));
      check('limitations preserved (REALIZED_ITEMS_ONLY, OPEN_INVENTORY_NOT_ANALYZED, NO_AUTOMATED_BUSINESS_ACTION)', ['REALIZED_ITEMS_ONLY', 'OPEN_INVENTORY_NOT_ANALYZED', 'NO_AUTOMATED_BUSINESS_ACTION'].every((l) => r.limitations.includes(l)));
      check('no action field / Coach source ids / prose / evidence_refs', !/recommended_action|"action_code"|"insight:|"pattern:|"hypothesis:|allowed_source_ids|evidence_refs|"headline"|"summary":"/.test(def.text));
      check('performance_finding_coverage lists all 7 Insights performance rules', r.performance_finding_coverage.length === 7);
      // Insights parity: on-demand sections vs the persisted-snapshot path
      const { data: snap } = await admin.rpc('build_analytics_snapshot_v2_13', { p_target_user_id: userC });
      const fromSnap = selectFindings({
        targetUserAcquisitionEvidence: (snap as Any).target_user_acquisition_evidence,
        targetUserInventorySegmentationEvidence: (snap as Any).target_user_inventory_segmentation_evidence,
        targetUserDealChannelEvidence: (snap as Any).target_user_deal_channel_evidence,
        targetUserListingChannelEvidence: (snap as Any).target_user_listing_channel_evidence,
        targetUserOpenInventoryEvidence: null,
      });
      const expected = (fromSnap.selected_findings as Any[]).filter((f) => f.finding_code in PERFORMANCE_FINDING_FAMILY).map(projectFinding);
      check('performance_findings identical to the Insights engine over the v2_13 snapshot sections', JSON.stringify(expected) === JSON.stringify(r.performance_findings));
      check('patterns only from novel families; performance findings only from fixed families (no double reporting)', r.patterns.every((p: Any) => ['CATEGORY', 'TYPE_WITHIN_CATEGORY', 'BRAND_WITHIN_CATEGORY', 'TYPE_ACQUISITION_VALUE_BAND', 'EXIT_METHOD'].includes(p.family)) && r.performance_findings.every((f: Any) => !['CATEGORY', 'TYPE_WITHIN_CATEGORY', 'BRAND_WITHIN_CATEGORY', 'TYPE_ACQUISITION_VALUE_BAND', 'EXIT_METHOD'].includes(f.family)));

      const noHyp = await callTool(tokC, 'get_performance_patterns', { include_hypotheses: false });
      check('include_hypotheses:false -> hypotheses null, patterns unchanged', noHyp.json.hypotheses === null && JSON.stringify(noHyp.json.patterns) === JSON.stringify(r.patterns));
      const fam = await callTool(tokC, 'get_performance_patterns', { family: ['EXIT_METHOD'] });
      check('family filter: only EXIT_METHOD rows; selection_summary still whole-run', fam.json.patterns.every((p: Any) => p.family === 'EXIT_METHOD') && !fam.json.patterns.some((p: Any) => p.family === 'CATEGORY') && JSON.stringify(fam.json.selection_summary) === JSON.stringify(r.selection_summary) && fam.json.performance_finding_coverage.length === 0);
      const bad = await callTool(tokC, 'get_performance_patterns', { family: ['NOT_A_FAMILY'] });
      check('unknown family rejected by the advertised enum', bad.isError === true);
      const seg = await callTool(tokC, 'get_performance_patterns', { include_segments: true, family: ['CATEGORY'] });
      timings['get_performance_patterns segments (C, CATEGORY)'] = `${seg.ms} ms, ${(seg.bytes / 1024).toFixed(1)} KB`;
      const segs: Any[] = seg.json.segments ?? [];
      check('segments: CATEGORY segments with medians + evaluation status', segs.length >= 3 && segs.every((s) => s.family === 'CATEGORY' && 'median_net_profit' in s && 'evaluation_status' in s));
      check('segments: realized counts only (Guitars 6 / Amps 6 / Pedals 6 / Parts 1)', JSON.stringify(segs.map((s) => [s.segment?.category_name, s.realized_item_count]).sort()) === JSON.stringify([['Amps', 6], ['Guitars', 6], ['Parts', 1], ['Pedals', 6]]), segs.map((s) => [s.segment?.category_name, s.realized_item_count]));
      check('all Purposes included in realized evidence (Business, Personal and Hybrid realized items pooled)', segs.find((s) => s.segment?.category_name === 'Guitars')?.realized_item_count === 6);
      const insuff = await callTool(tokA, 'get_performance_patterns', {});
      check('insufficient-data user: status no_eligible_patterns, empty patterns, reasons given', insuff.json.status === 'no_eligible_patterns' && insuff.json.patterns.length === 0 && insuff.json.selection_summary.no_pattern_reasons.length > 0, insuff.json.selection_summary);
      const otherA = JSON.stringify(insuff.json);
      check('user A result never contains user C\'s designed segment data (no cross-user leakage)', !otherA.includes(`${TAG}`) && insuff.json.population_summary.total_realized_item_count !== 19);
    }

    // ── get_listing_demand ─────────────────────────────────────────────
    console.log('\n[M4 — get_listing_demand]');
    {
      const r4 = await callTool(tokC, 'get_listing_demand', {});
      timings['get_listing_demand 4W (C)'] = `${r4.ms} ms, ${(r4.bytes / 1024).toFixed(1)} KB`;
      check('default 4W call succeeds', !r4.isError && !!r4.json, r4.text.slice(0, 300));
      const g = r4.json;
      check('metadata: as_of today, 7-day period, comparison = previous 7 days, 4 trend weeks, schema 1.0, builder v1_1', g.metadata.as_of === E && g.metadata.period.start_date === addDays(E, -6) && g.metadata.period.end_date === E && g.metadata.comparison_period.end_date === addDays(E, -7) && g.metadata.trend_weeks === 4 && g.metadata.evidence_schema_version === '1.0' && g.metadata.builder === 'build_listing_demand_evidence_v1_1', g.metadata);
      const cur = g.market.current;
      check('item_listing_days: M7 + X7 + Z7 + Q3 + S3 (stale active clipped at exit) = 27', cur.item_listing_days === 27, cur.item_listing_days);
      check('channel_listing_days: M7 (overlap deduped) + X14 (2 channels) + Z7 + Q3 + S3 = 34', cur.channel_listing_days === 34, cur.channel_listing_days);
      check('leads_started = 5 (first_contact_at cohort)', cur.leads_started === 5, cur.leads_started);
      check('item_attributed_leads = 4 (lead before Q\'s exposure not attributed)', cur.item_attributed_leads === 4, cur.item_attributed_leads);
      check('channel_attributed_leads = 2 (off-channel + no-channel leads excluded)', cur.channel_attributed_leads === 2, cur.channel_attributed_leads);
      check('leads_without_normalized_channel = 1', cur.leads_without_normalized_channel === 1);
      check('Negotiating+ = 2 (NEGOTIATING + HIGH_INTENT), High Intent+ = 1', cur.negotiating_plus_leads_from_cohort === 2 && cur.high_intent_plus_leads_from_cohort === 1, [cur.negotiating_plus_leads_from_cohort, cur.high_intent_plus_leads_from_cohort]);
      check('offers: 1 cash, 1 trade; messages from cohort 15/10', cur.offers_from_cohort.cash === 1 && cur.offers_from_cohort.trade === 1 && cur.messages_from_cohort.buyer === 15 && cur.messages_from_cohort.ours === 10, [cur.offers_from_cohort, cur.messages_from_cohort]);
      check('realized deals are side evidence only (1 in period), no conversion field anywhere', cur.realized_side_evidence.realized_deal_count === 1 && !/conversion_rate|"conversion"|deals_per_lead|close_rate/.test(r4.text));
      check('previous period: 1 lead, item- and channel-attributed', g.market.previous.leads_started === 1 && g.market.previous.channel_attributed_leads === 1);
      check('change block present with Negotiating+ naming', 'negotiating_plus_leads_from_cohort' in g.market.change && g.market.change.leads_started.current === 5 && g.market.change.leads_started.previous === 1);
      const mk = g.channels.find((c: Any) => c.channel_name === 'Marketplace');
      const kj = g.channels.find((c: Any) => c.channel_name === 'Kijiji');
      const rv = g.channels.find((c: Any) => c.channel_name === 'Reverb');
      check('Marketplace: 20 channel-days, 1 attributed lead, 1 realized deal by recorded channel (side evidence)', mk?.current.channel_listing_days === 20 && mk.current.channel_attributed_leads === 1 && mk.current.realized_side_evidence.realized_deal_count_by_recorded_channel === 1, mk?.current);
      check('Kijiji: 7 channel-days, 1 attributed; Reverb: 7, 0', kj?.current.channel_listing_days === 7 && kj.current.channel_attributed_leads === 1 && rv?.current.channel_listing_days === 7 && rv.current.channel_attributed_leads === 0);
      check('data_quality: item attribution 80%, channel 40%, undated leads 0', near(g.data_quality.current_period.item_attribution_pct, 80) && near(g.data_quality.current_period.channel_attribution_pct, 40) && g.data_quality.undated_lead_count === 0, g.data_quality);
      const item = (id: number) => g.items.find((i: Any) => i.item_id === id);
      const M = item(ids.M), X = item(ids.X), Z = item(ids.Z), Q = item(ids.Q);
      check('items = currently listed items only (M, X, Z, Q; realized S excluded; unlisted U excluded)', g.items.length === 4 && !!M && !!X && !!Z && !!Q && !item(ids.S) && !item(ids.U));
      check('M: 7/7 listing days, 3 leads, 3 item-attributed, 1 channel-attributed, Neg+ 2, HI+ 1, best cash 900, cycle leads 4, last lead d-1', M.item_listing_days_in_period === 7 && M.channel_listing_days_in_period === 7 && M.leads_started_in_period === 3 && M.item_attributed_leads_in_period === 3 && M.channel_attributed_leads_in_period === 1 && M.negotiating_plus_leads_from_cohort === 2 && M.high_intent_plus_leads_from_cohort === 1 && Number(M.best_cash_offer_in_cohort) === 900 && M.current_listing_cycle_leads === 4 && M.last_lead_date === addDays(E, -1), M);
      check('multi-channel X: 7 item-days, 14 channel-days, 2 active channels, trade offer', X.item_listing_days_in_period === 7 && X.channel_listing_days_in_period === 14 && X.current_active_channels.length === 2 && X.offers_from_cohort.trade === 1, X);
      check('zero-lead Z: 7 days exposure, no leads, no last lead date', Z.channel_listing_days_in_period === 7 && Z.leads_started_in_period === 0 && Z.last_lead_date === null, Z);
      check('Purpose-agnostic: Business, Hybrid and Personal listed items all present', [M.purpose_name, X.purpose_name, Z.purpose_name].sort().join(',') === 'Business,Hybrid,Personal');
      check('items_summary counts', g.items_summary.currently_listed_item_count === 4 && g.items_summary.exposed_without_attributed_leads_in_period === 2, g.items_summary);
      check('no buyer notes / contact names / target_user_id / legacy serious_plus keys', !r4.text.includes(SECRET_NOTE) && !r4.text.includes(SECRET_NAME) && !/target_user_id|serious_plus|"lead_quality_semantics"/.test(r4.text));
      check('limitations state realized deals are not conversion', g.limitations.some((l: string) => l.startsWith('REALIZED_DEALS_ARE_NOT_LEAD_CONVERSION')));
      check('trend: 4 rolling weekly buckets, last ends today, each with channels', g.trend.length === 4 && g.trend[3].end_date === E && g.trend.every((w: Any) => Array.isArray(w.channels)));
      check('trend last week equals the current period (same 7 days)', g.trend[3].leads_started === 5 && g.trend[3].channel_listing_days === 34);
      // Parity with the builder itself
      const { data: rawEv } = await admin.rpc('build_listing_demand_evidence_v1_1', { p_target_user_id: userC, p_start_date: addDays(E, -6), p_end_date: E, p_trend_weeks: 4 });
      check('every market number equals the builder (renamed only)', (rawEv as Any).summary.current.serious_plus_leads_from_cohort === cur.negotiating_plus_leads_from_cohort && (rawEv as Any).summary.current.leads_per_100_channel_listing_days === cur.leads_per_100_channel_listing_days);

      for (const w of [8, 12] as const) {
        const rw = await callTool(tokC, 'get_listing_demand', { trend_weeks: w });
        timings[`get_listing_demand ${w}W (C)`] = `${rw.ms} ms, ${(rw.bytes / 1024).toFixed(1)} KB`;
        check(`${w}W: ${w} trend buckets, same current period numbers`, rw.json.trend.length === w && rw.json.metadata.trend_weeks === w && rw.json.market.current.leads_started === 5);
      }
      const noItems = await callTool(tokC, 'get_listing_demand', { include_items: false });
      check('include_items:false -> items null, items_summary kept, smaller payload', noItems.json.items === null && noItems.json.items_summary.currently_listed_item_count === 4 && noItems.bytes < r4.bytes);
      const past = await callTool(tokC, 'get_listing_demand', { end_date: addDays(E, -7) });
      check('end_date moves the window (previous week)', past.json.metadata.period.end_date === addDays(E, -7) && past.json.market.current.leads_started === 1);
      const future = await callTool(tokC, 'get_listing_demand', { end_date: addDays(E, 3) });
      check('future end_date rejected', future.isError === true && /future/.test(future.text));
      const badW = await callTool(tokC, 'get_listing_demand', { trend_weeks: 5 });
      check('trend_weeks outside 4/8/12 rejected by schema', badW.isError === true);
      const aDemand = await callTool(tokA, 'get_listing_demand', {});
      check('user A demand never contains user C items or notes', !aDemand.text.includes(TAG) && !aDemand.text.includes(SECRET_NOTE) && ![ids.M, ids.X, ids.Z, ids.Q].some((id) => new RegExp(`"item_id":${id}[,}]`).test(aDemand.text)));
    }

    // ── get_lead_activity unchanged + timings ─────────────────────────
    console.log('\n[M5 — get_lead_activity still works and keeps its own (non-exposure) semantics]');
    {
      const la = await callTool(tokC, 'get_lead_activity', {});
      check('get_lead_activity succeeds', !la.isError && !!la.json);
      const lifetimeM = la.json?.items?.find((i: Any) => i.item_id === ids.M)?.lifetime;
      check('get_lead_activity counts every lead on M (4, incl. non-attributed) — different rule from get_listing_demand', lifetimeM?.total_leads === 4 || lifetimeM?.lead_count === 4, lifetimeM);
    }

    console.log('\n[T — timings through the real MCP route (local)]');
    for (const [k, v] of Object.entries(timings)) console.log(`  ${k}: ${v}`);
  } finally {
    if (process.env.KEEP_FIXTURE) console.log('\n[cleanup] KEEP_FIXTURE set — user C data left in place');
    else { await cleanupUserC(admin, userC); console.log('\n[cleanup] user C fixture data removed'); }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
