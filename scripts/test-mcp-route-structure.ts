/**
 * test-mcp-route-structure.ts
 *
 * Structural/source-level regression coverage for src/app/api/mcp/route.ts.
 *
 * Deliberately does NOT import the route module: it depends on
 * @modelcontextprotocol/server / @supabase/middleware / @supabase/server,
 * which this sandboxed session could not install (see the final report —
 * `npm install` was blocked by the host's own "Untrusted Code Integration"
 * policy). Importing it here would fail with a module-resolution error
 * unrelated to correctness. Once those packages are actually installed
 * (locally, in CI, or by Vercel at deploy time), `npx tsc --noEmit` and
 * `npm run build` are the real compile-correctness check for this file —
 * this script instead locks down the SECURITY-CRITICAL invariants that
 * are visible from the source text alone and must never regress:
 *   - exactly thirteen tools: the nine read-only names + the two lead write tools
 *     + create_operation_draft
 *     + the one listing write tool (manage_listing)
 *   - no tool input schema ever mentions a user/account/owner identifier
 *   - auth is 'user' (RLS-scoped), never service_role / admin
 *   - no mutation call (insert/update/delete/upsert/rpc) anywhere in the
 *     route or the two services it calls
 *   - both tools are annotated read-only / non-destructive
 *
 * Usage:  npx tsx scripts/test-mcp-route-structure.ts
 */

import * as fs from 'fs';
import * as path from 'path';

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) { passed++; console.log(`  PASS: ${label}`); }
  else { failed++; console.log(`  FAIL: ${label}`, detail !== undefined ? detail : ''); }
}

const root = process.cwd();
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const strip = (s: string) => s.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

function main() {
  const route = strip(read('src', 'app', 'api', 'mcp', '[[...path]]', 'route.ts'));
  const itemContextService = strip(read('src', 'lib', 'analytics', 'itemContextService.ts'));
  const searchService = strip(read('src', 'lib', 'inventorySearchService.ts'));
  const inventoryAnalysisService = strip(read('src', 'lib', 'analytics', 'inventoryAnalysisService.ts'));
  const leadActivityService = strip(read('src', 'lib', 'analytics', 'leadActivityService.ts'));
  // 2026-10-19: the four business tools' services and the shared modules they call.
  const businessServices: Record<string, string> = {
    contactHistoryService: strip(read('src', 'lib', 'analytics', 'contactHistoryService.ts')),
    operationsService: strip(read('src', 'lib', 'analytics', 'operationsService.ts')),
    dealChainService: strip(read('src', 'lib', 'analytics', 'dealChainService.ts')),
    itemLineageData: strip(read('src', 'lib', 'itemLineageData.ts')),
    tradeChain: strip(read('src', 'lib', 'tradeChain.ts')),
    operationFinancials: strip(read('src', 'lib', 'operations', 'operationFinancials.ts')),
    contactName: strip(read('src', 'lib', 'leads', 'contactName.ts')),
  };

  console.log('\n[A — exactly the eighteen intended tools: twelve read-only + two lead write tools + manage_listing + create_operation_draft + create/update_inventory_item]');
  {
    const toolNames = Array.from(route.matchAll(/registerTool\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]);
    check('exactly eighteen tools registered (2026-12-16: + create_inventory_item, update_inventory_item)', toolNames.length === 18, toolNames);
    check(
      'the eighteen tools are the twelve read-only tools plus record_lead_interaction, void_lead_event, manage_listing, create_operation_draft, create_inventory_item and update_inventory_item (no extra, no renamed)',
      JSON.stringify([...toolNames].sort()) === JSON.stringify([
        'create_inventory_item', 'create_operation_draft', 'find_contact_history', 'get_deal_chain', 'get_inventory_analysis', 'get_item_context',
        'get_lead_activity', 'get_leads', 'get_listing_demand', 'get_negotiation_analytics', 'get_operation_context', 'get_operations_analysis', 'get_performance_patterns',
        'manage_listing', 'record_lead_interaction', 'search_inventory', 'update_inventory_item', 'void_lead_event',
      ]),
      toolNames,
    );
    const block = (name: string) => { const i = route.indexOf(`registerTool(\n    '${name}'`); const j = route.indexOf('registerTool(', i + 10); return route.slice(i, j < 0 ? undefined : j); };
    const readOnly = toolNames.filter((n) => !['record_lead_interaction', 'void_lead_event', 'manage_listing', 'create_operation_draft', 'create_inventory_item', 'update_inventory_item'].includes(n));
    check('the twelve read tools are annotated readOnlyHint: true + destructiveHint: false', readOnly.every((n) => /readOnlyHint:\s*true/.test(block(n)) && /destructiveHint:\s*false/.test(block(n))), readOnly.filter((n) => !/readOnlyHint:\s*true/.test(block(n))));
    check('record_lead_interaction: readOnlyHint false, destructiveHint false (append-only), idempotentHint true', /readOnlyHint:\s*false,\s*destructiveHint:\s*false,\s*idempotentHint:\s*true/.test(block('record_lead_interaction')));
    check('void_lead_event: readOnlyHint false, destructiveHint true, idempotentHint true', /readOnlyHint:\s*false,\s*destructiveHint:\s*true,\s*idempotentHint:\s*true/.test(block('void_lead_event')));
    check('exactly six tools are not read-only', (route.match(/readOnlyHint:\s*false/g) ?? []).length === 6);
    for (const w of ['create_inventory_item', 'update_inventory_item']) {
      const b = block(w);
      check(`${w}: readOnlyHint false, destructiveHint false, idempotentHint true`, /readOnlyHint:\s*false,\s*destructiveHint:\s*false,\s*idempotentHint:\s*true/.test(b));
      check(`${w}: requires mutation_id (uuid); no user/owner identifier in its schema`, /mutation_id:\s*z\.string\(\)\.uuid\(\)/.test(b) && !/user_id|owner_id|account_id/.test(b.slice(b.indexOf('inputSchema'))));
      check(`${w}: schema exposes no protected lifecycle/financial field (status, sold_date, value_in at top level, cost, listing)`, !/\n\s{8}(status|sold_date|value_in|cost_basis|asking_price|listing_status|realized_profit):\s*z\./.test(b));
      check(`${w}: weight and serial_number are inputs; description says never invent`, /weight:\s*weightSchema/.test(b) && /serial_number:\s*z\./.test(b) && /ITEM_SOURCES_GUIDANCE/.test(b));
    }
    check('update_inventory_item: tags_add / tags_remove, append|replace text, confirm_overwrite', /tags_add:\s*z\.array/.test(block('update_inventory_item')) && /tags_remove:\s*z\.array/.test(block('update_inventory_item')) && /mode:\s*z\.enum\(TEXT_MODES\)/.test(block('update_inventory_item')) && /confirm_overwrite:\s*z\.array\(z\.enum\(CONFLICT_CHECKED_FIELDS\)\)/.test(block('update_inventory_item')));
    check('create_inventory_item: optional historical_insert with acquisition_date + value_in', /historical_insert:\s*historicalInsertSchema\.optional\(\)/.test(block('create_inventory_item')) && /acquisition_date:\s*z\.string\(\)\.regex/.test(route) && /value_in:\s*z\.number\(\)\.positive\(\)/.test(route));
    check('handlers use the shared inventory write service with the request-scoped client', /createInventoryItem\(supabase, input/.test(route) && /updateInventoryItem\(supabase, input/.test(route));
    const invSvc = strip(read('src', 'lib', 'inventory', 'inventoryItemWriteService.ts'));
    const fieldsSvc = strip(read('src', 'lib', 'inventory', 'itemFields.ts'));
    const cardSvc = strip(read('src', 'lib', 'inventory', 'inventoryCard.ts'));
    check('inventory write service: the ONLY RPCs are create_inventory_item_v1 / update_inventory_item_v1', JSON.stringify(Array.from(new Set(Array.from(invSvc.matchAll(/\.rpc\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]))).sort()) === JSON.stringify(['create_inventory_item_v1', 'update_inventory_item_v1']));
    check('inventory services: no direct table insert/update/upsert/delete, no service_role/createClient/env, no user-id filter',
      [invSvc, fieldsSvc, cardSvc].every((x) => !/\.(insert|upsert|delete)\s*\(/.test(x) && !/\.from\([^)]*\)[\s\S]{0,60}?\.update\s*\(/.test(x) && !/service_role|SERVICE_ROLE|createClient|process\.env/.test(x) && !/\.eq\(\s*'user_id'/.test(x)));
    const mig = read('supabase', 'migrations', '20261216000000_inventory_item_writes.sql');
    check('migration: item RPCs are SECURITY INVOKER (no SECURITY DEFINER) and take no user id', !/SECURITY DEFINER/.test(mig.replace(/--.*$/gm, '')) && !/\bp_user_id\b|\bp_target_user_id\b|\bp_uid\b/.test(mig));
    check('migration: EXECUTE revoked from PUBLIC/anon and granted to authenticated', /REVOKE ALL ON FUNCTION public\.create_inventory_item_v1\(jsonb\) FROM PUBLIC, anon;/.test(mig) && /GRANT EXECUTE ON FUNCTION public\.update_inventory_item_v1\(jsonb\) TO authenticated/.test(mig));
    check('migration: purely additive — no applied function redefined (create_operation_draft v1, create_item_with_historical_import)', !/FUNCTION public\.create_operation_draft\(/.test(mig) && !/CREATE OR REPLACE FUNCTION public\.create_item_with_historical_import/.test(mig) && /public\.create_item_with_historical_import\(/.test(mig));
    check('create_operation_draft: readOnlyHint false, destructiveHint false, idempotentHint true', /readOnlyHint:\s*false,\s*destructiveHint:\s*false,\s*idempotentHint:\s*true/.test(block('create_operation_draft')));
    const ml = block('manage_listing');
    check('manage_listing: readOnlyHint false, destructiveHint false, idempotentHint true', /readOnlyHint:\s*false,\s*destructiveHint:\s*false,\s*idempotentHint:\s*true/.test(ml));
    check('manage_listing: actions are LIST/UPDATE/UNLIST only — no manual END action', /action:\s*z\.enum\(LISTING_ACTIONS\)/.test(ml) && !/'END'/.test(ml) && /There is no ' \+\s*'END/.test(ml));
    check('manage_listing: requires mutation_id (uuid) + item_id; no user/owner identifier in its schema', /mutation_id:\s*z\.string\(\)\.uuid\(\)/.test(ml) && /item_id:\s*z\.number\(\)/.test(ml) && !/user_id|owner_id|account/.test(ml.slice(ml.indexOf('inputSchema'))));
    check('manage_listing handler goes through the shared listing service with the request-scoped client', /manageListing\(supabase, input as ManageListingInput\)/.test(ml));
    check('void_lead_event is described as a correction/repair, not normal logging', /CORRECTION \/ REPAIR/.test(block('void_lead_event')) && /not normal lead logging/.test(block('void_lead_event')));
    check('record_lead_interaction never accepts LEGACY_SNAPSHOT (agent event enum)', /type:\s*z\.enum\(AGENT_EVENT_TYPES\)/.test(block('record_lead_interaction')));
    check('record_lead_interaction has no notes-replacement input', !/notes:\s*z\./.test(block('record_lead_interaction')));
  }

  console.log('\n[B — no tool schema ever accepts a user/account/owner identifier]');
  {
    const forbidden = /user_id|userId|account_id|accountId|auth_user_id|authUserId|owner_id|ownerId/;
    check('route.ts never mentions a user/account/owner identifier as an input field', !forbidden.test(route), route.match(forbidden));
    check('inputSchema blocks contain no such field', !forbidden.test(route.slice(route.indexOf('inputSchema'), route.lastIndexOf('annotations'))));
  }

  console.log('\n[C — auth is user-scoped RLS, never service_role/admin]');
  {
    check("uses withSupabase({ auth: 'user', ... }) — never 'service_role' or 'admin'", /withSupabase\(\s*\{\s*auth:\s*'user'/.test(route));
    check('route.ts never references a service_role / admin client', !/service_role|SERVICE_ROLE|createAdminClient|admin:\s*true/.test(route));
    check(
      'none of the four shared service files ever references service_role',
      !/service_role|SERVICE_ROLE/.test(itemContextService) && !/service_role|SERVICE_ROLE/.test(searchService) &&
      !/service_role|SERVICE_ROLE/.test(inventoryAnalysisService) && !/service_role|SERVICE_ROLE/.test(leadActivityService),
    );
    check(
      'every tool handler is called with the request-scoped `supabase` from the pipeline context, not a module-level client',
      /searchInventoryForUser\(supabase,/.test(route) && /buildItemContextToolResult\(supabase,/.test(route) &&
      /recordLeadInteraction\(supabase,/.test(route) && /voidLeadEvent\(supabase,/.test(route) &&
      /getInventoryAnalysisForUser\(supabase,/.test(route) && /getLeadActivityForUser\(supabase,/.test(route),
    );
  }

  console.log('\n[C3 — the two new analytics tools use ONLY the self-scoped RPC wrappers (migration 20261013000000), never the original trusted-parameter functions]');
  {
    const rpcCalls = Array.from((inventoryAnalysisService + leadActivityService).matchAll(/\.rpc\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]);
    check('at least one RPC call found in the two new services', rpcCalls.length >= 2, rpcCalls);
    check(
      'every RPC call is one of the two self-scoped "_for_current_user" wrappers — never the original service_role-only functions with a parameter',
      rpcCalls.every((name) => name === 'build_listing_evidence_v1_0_for_current_user' || name === 'build_listing_evidence_v1_1_for_current_user' || name === 'listing_demand_item_activity_v1_0_for_current_user'),
      rpcCalls,
    );
    check('neither new service ever calls the original trusted-parameter RPC directly (build_listing_evidence_v1_0 / listing_demand_item_activity_v1_0 without the _for_current_user suffix)',
      !/\.rpc\(\s*'build_listing_evidence_v1_0'/.test(inventoryAnalysisService) && !/\.rpc\(\s*'listing_demand_item_activity_v1_0'/.test(leadActivityService));
    check('no user id is ever passed as an RPC parameter from either new service (p_target_user_id never appears)', !/p_target_user_id/.test(inventoryAnalysisService) && !/p_target_user_id/.test(leadActivityService));
  }

  console.log('\n[C4 — 2026-10-14 get_lead_activity redesign: self-scoped data path + three-layer schema]');
  {
    const leadRpcs = Array.from(leadActivityService.matchAll(/\.rpc\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]);
    check('leadActivityService calls exactly one RPC: the self-scoped open-inventory wrapper (same item set as get_inventory_analysis)', JSON.stringify(leadRpcs) === JSON.stringify(['build_listing_evidence_v1_0_for_current_user']), leadRpcs);
    const tables = Array.from(leadActivityService.matchAll(/\.from\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]).sort();
    check('leadActivityService reads only item_leads and deal_channels tables (both RLS/grant-protected), through the caller\'s client', JSON.stringify(tables) === JSON.stringify(['deal_channels', 'item_leads']), tables);
    check('leadActivityService never filters by an application-supplied user id (RLS is the boundary)', !/\.eq\(\s*'user_id'/.test(leadActivityService) && !/appUserId|app_user_id/.test(leadActivityService));
    check('leadActivityService creates no client of its own (no createClient / env keys)', !/createClient|process\.env/.test(leadActivityService));
    const schemaStart = route.indexOf("'get_lead_activity'");
    const schema = route.slice(schemaStart, route.indexOf('annotations', schemaStart));
    for (const field of ['bucket', 'periods', 'from_date', 'to_date', 'item_ids', 'channel']) {
      check(`get_lead_activity schema exposes ${field}`, new RegExp(`\\b${field}:\\s*z\\.`).test(schema));
    }
    check('get_lead_activity schema exposes no lead-level status/quality/offer_type filter', !/\b(status|quality|lead_quality|offer_type):\s*z\./.test(schema));
    check('get_lead_activity description states the three layers and that recent activity is not complete demand', /current_period/.test(schema) && /lifetime/.test(schema) && /bucket="month"/.test(schema) && /supplementary/.test(schema));
    check('get_inventory_analysis description points to get_lead_activity for demand conclusions', /NOT lead-demand history[\s\S]*get_lead_activity/.test(route));
  }

  console.log('\n[C2 — 2026-10-14 regression: explicit env (not ambient SUPABASE_URL) + catch-all routing]');
  {
    check('withSupabase is given an explicit env.url/publishableKeys (never relies on the bare SUPABASE_URL this project does not set)', /env:\s*\{\s*url:\s*SUPABASE_URL/.test(route) && /publishableKeys:\s*\{\s*default:\s*SUPABASE_ANON_KEY\s*\}/.test(route));
    check('SUPABASE_ANON_KEY is sourced from this project\'s own NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY convention', /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/.test(route));
    check('route file lives under the optional catch-all segment (api/mcp/[[...path]]), so /api/mcp/oauth-protected-resource reaches this pipeline too', fs.existsSync(path.join(root, 'src', 'app', 'api', 'mcp', '[[...path]]', 'route.ts')));
    check('the old non-catch-all src/app/api/mcp/route.ts no longer exists (superseded, not duplicated)', !fs.existsSync(path.join(root, 'src', 'app', 'api', 'mcp', 'route.ts')));
    check('GET, POST, DELETE and OPTIONS are all exported (OPTIONS needed for the metadata route\'s own CORS preflight)', /export async function GET\(/.test(route) && /export async function POST\(/.test(route) && /export async function DELETE\(/.test(route) && /export async function OPTIONS\(/.test(route));
  }

  console.log('\n[C5 — 2026-10-19 business tools: same security model]');
  {
    for (const [name, src] of Object.entries(businessServices)) {
      check(`${name}: no service_role / admin client / env keys`, !/service_role|SERVICE_ROLE|createClient|process\.env/.test(src));
      if (name === 'tradeChain' || name === 'operationFinancials' || name === 'contactName') {
        check(`${name}: pure module — never touches a database client`, !/SupabaseClient|\.from\(\s*'/.test(src));
      } else {
        check(`${name}: no mutation call`, !/\.(insert|update|upsert|delete)\s*\(/.test(src));
      }
      check(`${name}: no RPC call (plain RLS-scoped table reads only)`, !/\.rpc\(/.test(src));
      check(`${name}: never filters by an application-supplied user id`, !/\.eq\(\s*'user_id'/.test(src) && !/appUserId|p_target_user_id/.test(src));
    }
    check(
      'each new tool handler receives the request-scoped `supabase` client',
      /findContactHistoryForUser\(supabase,/.test(route) && /getOperationsAnalysisForUser\(supabase,/.test(route) &&
      /getOperationContextForUser\(supabase,/.test(route) && /getDealChainForUser\(supabase,/.test(route),
    );
    const schemaOf = (tool: string) => {
      const start = route.indexOf(`'${tool}'`);
      return route.slice(start, route.indexOf('annotations', start));
    };
    check('find_contact_history schema: contact_name required; channel/item_id/include_possible_matches optional; no time filter',
      /contact_name:\s*z\.string\(\)\.trim\(\)\.min\(1\)/.test(schemaOf('find_contact_history')) && !/from_date|to_date/.test(schemaOf('find_contact_history')));
    check('get_operation_context takes exactly deal_id (no operation_id alias)', /deal_id:\s*z\./.test(schemaOf('get_operation_context')) && !/operation_id/.test(route));
    check('get_deal_chain takes exactly item_id, no time filter', /item_id:\s*z\./.test(schemaOf('get_deal_chain')) && !/from_date|to_date/.test(schemaOf('get_deal_chain')));
    check('get_operations_analysis description states the default period and the turnover limitation', /last 6 months/.test(schemaOf('get_operations_analysis')) && /no separate "revenue"\/"turnover"/.test(schemaOf('get_operations_analysis')));
  }

  console.log('\n[D — no mutation path reachable from any of the eight tools]');
  {
    const mutationPattern = /\.(insert|update|upsert|delete)\s*\(/;
    check('route.ts contains no mutation call', !mutationPattern.test(route));
    check('itemContextService.ts contains no mutation call (read-only assembly)', !mutationPattern.test(itemContextService));
    check('inventorySearchService.ts contains no mutation call (read-only search)', !mutationPattern.test(searchService));
    check('inventoryAnalysisService.ts contains no mutation call (read-only assembly)', !mutationPattern.test(inventoryAnalysisService));
    check('leadActivityService.ts contains no mutation call (read-only assembly)', !mutationPattern.test(leadActivityService));
    check(
      'route.ts and the two simpler services (search/item-context) call no raw RPC at all — only the two new analytics services do, and only the two named self-scoped wrappers (checked in C3)',
      !/\.rpc\(/.test(route) && !/\.rpc\(/.test(itemContextService) && !/\.rpc\(/.test(searchService),
    );
  }

  console.log('\n[C6 — MCP analytics phase 1 (20261210000000): new analytics services use ONLY self-scoped wrappers]');
  {
    const phase1: Record<string, { src: string; rpcs: string[] }> = {
      // v1.0 wrapper = deploy-order fallback only (pre-migration server, default path).
      inventoryAnalysisService: { src: inventoryAnalysisService, rpcs: ['build_listing_evidence_v1_0_for_current_user', 'build_listing_evidence_v1_1_for_current_user'] },
      performancePatternsService: {
        src: strip(read('src', 'lib', 'analytics', 'performancePatternsService.ts')),
        rpcs: ['pattern_discovery_evidence_v2_13_for_current_user', 'performance_findings_evidence_v2_13_for_current_user'],
      },
      listingDemandMcp: { src: strip(read('src', 'lib', 'analytics', 'listingDemandMcp.ts')), rpcs: ['build_listing_demand_evidence_v1_1_for_current_user'] },
    };
    for (const [name, { src, rpcs }] of Object.entries(phase1)) {
      const called = Array.from(src.matchAll(/\.rpc\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1]).sort();
      check(`${name}: calls exactly its self-scoped wrapper RPC(s)`, JSON.stringify(called) === JSON.stringify([...rpcs].sort()), called);
      check(`${name}: every RPC is a _for_current_user wrapper`, called.every((n) => n.endsWith('_for_current_user')), called);
      check(`${name}: no service_role / createClient / env / user id`, !/service_role|SERVICE_ROLE|createClient|process\.env|p_target_user_id|appUserId/.test(src));
      check(`${name}: no mutation call`, !/\.(insert|update|upsert|delete)\s*\(/.test(src));
    }
    const projection = strip(read('src', 'lib', 'analytics', 'openInventoryDecisionEvidence.ts'));
    check('openInventoryDecisionEvidence.ts is a pure projection (no database client, no RPC)', !/SupabaseClient|\.rpc\(|\.from\(\s*'/.test(projection));
    check('handlers receive the request-scoped supabase client', /getPerformancePatternsForUser\(supabase,/.test(route) && /getListingDemandForUser\(supabase,/.test(route));
    const schemaOf = (tool: string) => { const start = route.indexOf(`'${tool}'`); return route.slice(start, route.indexOf('annotations', start)); };
    check('get_inventory_analysis advertises include_decision_evidence (default false)', /include_decision_evidence:\s*z\.boolean\(\)\.optional\(\)\.describe\('Default false/.test(schemaOf('get_inventory_analysis')));
    const pp = schemaOf('get_performance_patterns');
    check('get_performance_patterns schema: family / include_hypotheses / include_segments', /family:\s*z\.array/.test(pp) && /include_hypotheses:\s*z\.boolean/.test(pp) && /include_segments:\s*z\.boolean/.test(pp));
    const ld = schemaOf('get_listing_demand');
    check('get_listing_demand schema: end_date / trend_weeks (4|8|12) / include_items', /end_date:\s*z\.string/.test(ld) && /z\.literal\(4\), z\.literal\(8\), z\.literal\(12\)/.test(ld) && /include_items:\s*z\.boolean/.test(ld));
    check('get_listing_demand description forbids treating realized deals as conversion', /NOT lead-to-deal conversion/.test(ld));
    check('get_lead_activity and get_listing_demand descriptions point at each other (not merged)', /use get_listing_demand instead/.test(schemaOf('get_lead_activity')) && /Different from get_lead_activity/.test(ld));
    check('get_performance_patterns description: realized-only, not a recommendation', /REALIZED/.test(pp) && /never ' \+\s*'a recommendation|never a recommendation/.test(pp));
  }

  console.log('\n[C7 — get_negotiation_analytics (2026-12-10): RLS-scoped reads through the shared engines, evidence only]');
  {
    const svc = strip(read('src', 'lib', 'analytics', 'negotiationMcp.ts'));
    const engine = strip(read('src', 'lib', 'analytics', 'negotiationAnalytics.ts'));
    check('negotiationMcp: no RPC, no service_role/createClient/env, no app user id', !/\.rpc\(/.test(svc) && !/service_role|SERVICE_ROLE|createClient|process\.env|appUserId|p_target_user_id/.test(svc));
    check('negotiationMcp: no mutation call', !/\.(insert|update|upsert|delete)\s*\(/.test(svc));
    check('negotiationMcp: never filters by user_id (RLS is the boundary)', !/\.eq\(\s*'user_id'/.test(svc));
    check('negotiationMcp reuses buildNegotiationAnalytics + computeLinkedDealMetrics + the RLS-scoped loader (no second engine)',
      /buildNegotiationAnalytics\(/.test(svc) && /computeLinkedDealMetrics\(/.test(svc) && /loadNegotiationAnalyticsInputsForCurrentUser\(client\)/.test(svc));
    check('negotiationMcp exposes no Coach source ids / packet helpers', !/['`](negotiation|linked_deal):|buildNegotiationSources|buildNegotiationCoachContext|buildLinkedDealAnalyticsContext/.test(svc));
    check('Coach loader still filters by the resolved appUserId (service-client path unchanged)', /loadNegotiationAnalyticsInputs\(params: \{ client: SupabaseClient; appUserId: number \}\)/.test(engine) && /return loadInputs\(params\.client, params\.appUserId\)/.test(engine));
    check('handler receives the request-scoped supabase client', /getNegotiationAnalyticsForUser\(supabase,/.test(route));
    const start = route.indexOf("'get_negotiation_analytics'");
    const block = route.slice(start, route.indexOf('annotations', start));
    check('schema: from_date / to_date / channel / offer_type (CASH|TRADE|MIXED) only', /from_date:\s*z\.string/.test(block) && /to_date:\s*z\.string/.test(block) && /channel:\s*z\.array/.test(block) && /offer_type:\s*z\.array\(z\.enum\(NEGOTIATION_MCP_OFFER_TYPES\)\)/.test(block) && !/user|item_ids|lead_id/.test(block.slice(block.indexOf('inputSchema'))));
    check('description: linkage coverage first, no conversion from other tools, no recommendations', /deal_linkage_coverage_pct/.test(block) && /never compute deals\/leads/.test(block) && /never a recommended counter/.test(block));
  }

  console.log('\n[E — no generic SQL/table/RPC-name tool surface]');
  {
    check('no tool parameter resembles a raw table name, filter object, SQL string, or RPC name chosen by the caller', !/table_name|sql|raw_query|rpc_name/.test(route));
  }

  console.log('\n[F — no secrets ever surface in a tool response]');
  {
    const responseBuilders = route.match(/return \{ content: \[[\s\S]*?\] *(, isError: true)? *\};/g) ?? [];
    check('found at least four tool return statements to inspect (one per tool, some tools have more than one)', responseBuilders.length >= 4, responseBuilders.length);
    check('no tool response embeds an env var / key / secret reference', !/process\.env|SERVICE_ROLE_KEY|service_role|secret/i.test(responseBuilders.join('\n')));
  }

  console.log('\n[G — this is the official Supabase OAuth MCP pattern, not a custom auth implementation]');
  {
    check('imports withOAuthProtectedResource and withSupabase from @supabase/server (never hand-rolled)', /from '@supabase\/server'/.test(route) && /withOAuthProtectedResource/.test(route) && /withSupabase/.test(route));
    check('no custom /authorize, /token, or JWT-signing code anywhere in this file', !/jsonwebtoken|jwt\.sign|'\/authorize'|'\/token'/.test(route));
  }

  console.log('\n[H — 2026-10-21 lead write tools: narrow, user-scoped write path]');
  {
    const writeService = strip(read('src', 'lib', 'leads', 'leadWriteService.ts'));
    const classification = strip(read('src', 'lib', 'leads', 'classification.ts'));
    const semantics = strip(read('src', 'lib', 'leads', 'semantics.ts'));
    check('write service: no service_role / admin client / env keys', !/service_role|SERVICE_ROLE|createClient|process\.env/.test(writeService));
    check('write service: the ONLY RPC is apply_lead_interaction', JSON.stringify(Array.from(new Set(Array.from(writeService.matchAll(/\.rpc\(\s*'([a-zA-Z0-9_]+)'/g)).map((m) => m[1])))) === JSON.stringify(['apply_lead_interaction']));
    check('write service: no direct table insert/update/upsert/delete', !/\.from\([^)]*\)[\s\S]{0,80}?\.(insert|update|upsert|delete)\s*\(/.test(writeService));
    check('write service: never filters or writes by an application-supplied user id', !/\.eq\(\s*'user_id'/.test(writeService) && !/user_id:\s*(?!number\b)[a-zA-Z]/.test(writeService));
    check('classification + semantics are pure (no database client)', !/SupabaseClient|\.from\(\s*'/.test(classification) && !/SupabaseClient|\.from\(\s*'/.test(semantics));
    const migration = read('supabase', 'migrations', '20261021000000_lead_events_direct_writes.sql');
    check('apply_lead_interaction is SECURITY DEFINER with an explicit search_path and resolves identity via get_app_user_id()', /FUNCTION public\.apply_lead_interaction\(p_request jsonb\)[\s\S]*?SECURITY DEFINER\s+SET search_path = public, pg_temp[\s\S]*?get_app_user_id\(\)/.test(migration));
    check('apply_lead_interaction: EXECUTE revoked from PUBLIC/anon, granted to authenticated only', /REVOKE ALL ON FUNCTION public\.apply_lead_interaction\(jsonb\) FROM PUBLIC, anon;/.test(migration) && /GRANT EXECUTE ON FUNCTION public\.apply_lead_interaction\(jsonb\) TO authenticated;/.test(migration));
    check('lead_events: authenticated gets SELECT only', /GRANT SELECT ON public\.lead_events TO authenticated;/.test(migration) && !/GRANT[^;]*(INSERT|UPDATE|DELETE)[^;]*lead_events TO authenticated/.test(migration));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
