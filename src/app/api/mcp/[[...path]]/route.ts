// Remote MCP server for Guitar Tracker — exactly eighteen tools: twelve read-only
// (search_inventory, get_item_context, get_inventory_analysis,
// get_lead_activity, find_contact_history, get_leads, get_operations_analysis,
// get_operation_context, get_deal_chain, and — MCP analytics phase 1,
// 20261210000000 — get_performance_patterns (realized Pattern Discovery +
// realized-performance Insights) and get_listing_demand (Listing Demand
// Evidence); get_inventory_analysis also gained include_decision_evidence
// (OIDS); and get_negotiation_analytics (negotiation engine + verified
// lead->deal linkage, RLS-scoped table reads)), two lead WRITE tools
// (record_lead_interaction, void_lead_event — src/lib/leads/leadWriteService.ts,
// writing only through the SECURITY DEFINER apply_lead_interaction RPC with the
// caller's own identity) and one listing WRITE tool (manage_listing —
// src/lib/listings/listingWriteService.ts, writing only through the SECURITY
// INVOKER apply_listing_changes RPC, the same path the item page's listing
// card uses) and one operation-draft WRITE tool (create_operation_draft —
// src/lib/operations/operationDraftService.ts, writing only through the
// SECURITY INVOKER create_operation_draft RPC: a planned Buy / Sell / Trade
// with no completed-operation effect, finalized later in the GT UI) and two
// inventory item WRITE tools (create_inventory_item, update_inventory_item —
// src/lib/inventory/inventoryItemWriteService.ts, writing only through the
// SECURITY INVOKER create_inventory_item_v1 / update_inventory_item_v1 RPCs,
// 20261216000000; field rules shared with create_operation_draft in
// src/lib/inventory/itemFields.ts); no service_role anywhere in this route. Built on Supabase's official
// OAuth 2.1 / MCP authentication middleware (NOT a custom /authorize,
// /token, client registry, or JWT implementation — Supabase Auth's own
// OAuth 2.1 server issues and verifies every token; see
// supabase.com/docs/guides/auth/oauth-server/mcp-authentication and
// supabase.com/docs/guides/ai-tools/byo-mcp for the "outside Supabase Edge
// Functions" deployment shape this file follows).
//
// Optional catch-all ([[...path]]), not a plain `route.ts` under
// src/app/api/mcp/ — withOAuthProtectedResource() serves OAuth Protected
// Resource Metadata at `GET {resource}/oauth-protected-resource`, i.e.
// /api/mcp/oauth-protected-resource here. A non-catch-all route only ever
// matches the exact /api/mcp path, so that nested metadata request 404'd
// at the Next.js router before our code ever ran — ChatGPT's "Couldn't
// discover OAuth settings" error (2026-10-14 investigation). This file
// matches /api/mcp AND any nested path under it, so both the base MCP
// endpoint and the metadata document reach the same pipeline below.
//
// Pipeline (outside-in): withOAuthProtectedResource() publishes the OAuth
// Protected Resource Metadata document + WWW-Authenticate challenge so MCP
// clients can discover Supabase as this server's authorization server,
// WITHOUT requiring auth itself. withSupabase({ auth: 'user' }) runs next —
// it rejects any request without a valid Supabase user access token and
// hands the handler a Supabase client already scoped to that user's
// session. EVERY query below goes through that client, so RLS (the SAME
// policies the rest of the app already relies on) is the actual isolation
// boundary — never an application-level user_id filter, and never
// service_role. No tool here accepts a user/account/owner identifier of
// any kind; identity comes only from the verified access token.
//
// Requires the Supabase project to sign JWTs with an asymmetric key
// (ES256/RS256) and the OAuth 2.1 Server to be enabled in the Supabase
// Dashboard — both are Dashboard-side prerequisites, not something this
// file can turn on. See the session's final report for exact steps.
//
// env is passed explicitly to withSupabase (2026-10-14 investigation):
// @supabase/server auto-detects its OWN env var names (bare SUPABASE_URL /
// SUPABASE_PUBLISHABLE_KEY), which this project does not set — it uses
// NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
// everywhere else (see every other API route under src/app/api). Without
// this, every request — authenticated or not — 500'd with
// MISSING_SUPABASE_URL before the OAuth challenge was ever produced. JWKS
// is left unset deliberately: @supabase/server derives it from `url`
// itself (`{url}/auth/v1/.well-known/jwks.json`), which is exactly this
// project's already-live ES256 JWKS endpoint.

import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { pipeline } from '@supabase/middleware';
import { fromSupabaseUrl, withOAuthProtectedResource, withSupabase } from '@supabase/server';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildItemContextToolResult } from '@/lib/analytics/itemContextToolResult';
import { searchInventoryForUser, INVENTORY_SEARCH_MAX_RESULTS } from '@/lib/inventorySearchService';
import { getInventoryAnalysisForUser } from '@/lib/analytics/inventoryAnalysisService';
import { getPerformancePatternsForUser, PerformancePatternsServiceError, PERFORMANCE_PATTERN_FAMILIES } from '@/lib/analytics/performancePatternsService';
import { getListingDemandForUser, ListingDemandMcpError } from '@/lib/analytics/listingDemandMcp';
import { getNegotiationAnalyticsForUser, NegotiationMcpError, NEGOTIATION_MCP_OFFER_TYPES } from '@/lib/analytics/negotiationMcp';
import { getLeadActivityForUser, LeadActivityServiceError } from '@/lib/analytics/leadActivityService';
import { findContactHistoryForUser, ContactHistoryServiceError } from '@/lib/analytics/contactHistoryService';
import { getOperationsAnalysisForUser, getOperationContextForUser, OperationsServiceError, OPERATION_TYPES } from '@/lib/analytics/operationsService';
import { getDealChainForUser } from '@/lib/analytics/dealChainService';
import { recordLeadInteraction, voidLeadEvent, CONTACT_RESOLUTIONS, RESOLUTION_ACTIONS, type RecordLeadInteractionInput, type VoidLeadEventInput } from '@/lib/leads/leadWriteService';
import { CONTACT_CITY_SOURCES } from '@/lib/leads/contactDetails';
import { AGENT_EVENT_TYPES, LEAD_CHANNELS, LEAD_STAGES, LEAD_STATUSES, renderLeadSemanticsForPrompt } from '@/lib/leads/semantics';
import { manageListing, LISTING_ACTIONS, type ManageListingInput } from '@/lib/listings/listingWriteService';
import { getLeadsForUser, GetLeadsError, GET_LEADS_DEFAULT_LIMIT, GET_LEADS_MAX_ITEM_IDS, GET_LEADS_MAX_LIMIT } from '@/lib/analytics/leadsMcp';
import { createOperationDraft, DRAFT_MAX_ITEMS, DRAFT_OPERATION_TYPES, type CreateOperationDraftInput } from '@/lib/operations/operationDraftService';
import { createInventoryItem, updateInventoryItem, CONFLICT_CHECKED_FIELDS, TEXT_MODES, type CreateInventoryItemInput, type UpdateInventoryItemInput } from '@/lib/inventory/inventoryItemWriteService';
import { HISTORICAL_DEFAULT_ACQUISITION_DATE, HISTORICAL_METHODS, ITEM_CONDITIONS, WEIGHT_UNITS } from '@/lib/inventory/itemFields';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;

// ── Shared inventory item field schemas (create_inventory_item, update_inventory_item, create_operation_draft) ──
const weightSchema = z.object({
  value: z.number().positive().max(1200).describe('The number as read, e.g. 8.2.'),
  unit: z.enum(WEIGHT_UNITS).describe('"lb" or "kg" — the unit actually shown/stated. Stored as kg (gram precision); returned in both.'),
}).describe('Item weight — only from a scale reading (photo), the seller/user, or a confirmed spec. Never estimated.');
const historicalInsertSchema = z.object({
  // value_in is required by the service but optional in the schema ON PURPOSE: a missing value comes back as
  // REVIEW_REQUIRED (ask the user) instead of tempting the client to fill a required slot with a guess.
  acquisition_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(`YYYY-MM-DD the user acquired the item, when they state it. Only the year known → YYYY-01-01 (GT convention). Date unknown → OMIT it: GT uses the historical default ${HISTORICAL_DEFAULT_ACQUISITION_DATE} and reports acquisition_date_defaulted: true. Becomes the item's acquired date (the date of its historical acquisition operation, as the inventory form's Historical import).`),
  value_in: z.number().positive().max(10_000_000).optional().describe('Required: Value In (CAD): what the item cost / was valued at when acquired. Asked from the user, never guessed.'),
  acquisition_method: z.enum(HISTORICAL_METHODS).optional().describe('purchase → Historical Purchase, trade → Historical Trade, unknown (default) → Historical Import.'),
});
const ITEM_SOURCES_GUIDANCE =
  'Facts may come from: user-provided photos (a serial number visible on the headstock/neck plate/label, a scale reading showing the ' +
  'weight, the finish, visible condition), seller messages, the user\'s own statements, and manufacturer specifications confirmed by ' +
  'reliable evidence. NEVER invent or estimate a serial number, weight, year, spec, condition detail or accessory — omit what is not ' +
  'known (unknown optional facts stay empty and can be added later).';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

function buildMcpServer(supabase: SupabaseClient, appOrigin: string): McpServer {
  const server = new McpServer({ name: 'guitar-tracker', version: '1.0.0' });

  server.registerTool(
    'search_inventory',
    {
      description:
        'Find inventory items belonging to the signed-in Guitar Tracker user. Returns a small ' +
        'identity/disambiguation shape for each match (id, brand, model, year, color, category, ' +
        'type, purpose, status, serial number) — never notes, financials, leads, or listing ' +
        'history. Use get_item_context with the chosen item_id for full detail.',
      inputSchema: z.object({
        query: z.string().trim().max(200).optional()
          .describe('Free-text search, e.g. "Daphne Blue Telecaster". Matches brand, model, color, year, serial number.'),
        status: z.array(z.enum(['new', 'owned', 'listed', 'sold', 'traded'])).optional()
          .describe('Restrict to these statuses. Defaults to excluding sold/traded (currently owned/listed/new only).'),
        brand: z.string().trim().max(100).optional().describe('Filter by brand name (substring, case-insensitive).'),
        purpose: z.string().trim().max(100).optional().describe('Filter by purpose name (substring, case-insensitive).'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, status, brand, purpose }) => {
      const results = await searchInventoryForUser(supabase, { query, status, brand, purpose });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ count: results.length, max_results: INVENTORY_SEARCH_MAX_RESULTS, items: results }),
        }],
      };
    },
  );

  server.registerTool(
    'get_item_context',
    {
      description:
        'Returns the authoritative Guitar Tracker context for one inventory item as JSON: `item` (the structured inventory card — ' +
        'brand, model, year, color, serial_number, category/type, condition, purpose, estimated_sold_value, weight {kg, lb}, ' +
        'description, notes, tags, status, acquired_date, historical_acquisition, url — exactly the fields create_inventory_item / ' +
        'update_inventory_item write; read it before updating), item_context ' +
        '(brand/model/condition, financials, acquired/sold dates, complete listing history with price and Trade changes — the same ' +
        'assembly as the app\'s "Copy Item Context") plus every lead on the item with its COMPLETE legacy notes ' +
        '(never truncated), current snapshot (peak_stage, status/outcome, negotiation_rounds, responsiveness incl. ' +
        'waiting_on, latest buyer offer, offer_assessment, message totals, deal_id, needs_resolution, version) and its ' +
        'lead_events history. Default event policy returns the most recent events per lead and states events_omitted; ' +
        'pass lead_id + full_history: true for every event. When the item has a stored photo it follows the JSON as one ' +
        'image content block (JPEG/PNG/WebP). Use the lead_id/version from here for record_lead_interaction ' +
        "and void_lead_event. Only works for an item belonging to the signed-in user — any other item_id behaves exactly " +
        'like an unavailable item.',
      inputSchema: z.object({
        item_id: z.number().int().positive().describe('The inventory item id, e.g. from search_inventory.'),
        lead_id: z.number().int().positive().optional().describe('Return only this lead (must be on the item).'),
        full_history: z.boolean().optional().describe('Return every event (voided included, flagged) with complete payloads.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ item_id, lead_id, full_history }) => buildItemContextToolResult(supabase, { item_id, lead_id, full_history }, undefined, { appOrigin }),
  );

  server.registerTool(
    'get_inventory_analysis',
    {
      description:
        'Returns the authenticated user\'s current inventory and listing-analysis dataset — the ' +
        'same data behind "Copy Analysis Data" / "Download Analysis Data": every currently-open ' +
        'item (listed AND unlisted), each with channel summary, category/purpose breakdowns, and ' +
        'full listing history (every listing cycle, including ended/cancelled ones, with its ' +
        'complete price_history: one row per change of the listing terms, each with old/new asking_price and ' +
        'old/new_trade_enabled; both trade fields null = Trade not tracked yet (before 2026-10-26), not "no trade"). ' +
        'Call with no filters for a complete weekly inventory ' +
        'review ("review my whole inventory"); use optional filters for narrower questions (e.g. ' +
        '"how are my Gibsons doing?" -> { brand: ["Gibson"] }). Calling with no filters never ' +
        'restricts to one brand, purpose, platform, or listed-only inventory — it is the full ' +
        'current picture. Includes complete listing history but NOT lead-demand history — for ' +
        'stale/weak-demand or rotation conclusions, combine it with get_lead_activity (join on item_id) or ' +
        'get_listing_demand (exposure-normalized response). ' +
        'Set include_decision_evidence: true for a business/capital review ("what should I focus on?", "where is capital ' +
        'tied up?", stale or realization review): every itemized item then carries decision_evidence (Open Inventory ' +
        'Decision Support: Purpose policy, acquisition value band, open-capital share, listing-history lifecycle, a ' +
        'realized ECONOMIC comparable cohort — realization rate, median net profit/ROI, confidence — and a LIQUIDITY ' +
        'cohort — median/p75 days on market, median holding days, purpose-matched or cross-Purpose — plus deterministic ' +
        'reason_codes), and data.capital_position summarizes the WHOLE open portfolio (capital by Purpose, ownership-age ' +
        'concentration, Hybrid review signals, Personal items incl. unlisted ones, which are otherwise only summarized). ' +
        'reason_codes are evidence flags, NEVER instructions: Business codes reflect its active-realization policy; Hybrid ' +
        'gets neutral review signals (not pressure to sell); Personal gets no sell-pressure codes at all. Comparable ' +
        'cohorts are aggregates over all app users\' realized items (no other user\'s item is ever returned). ' +
        'has_listing_history is "has an active or ended listing record", not "listed today" — use active_listings for that.',
      inputSchema: z.object({
        item_ids: z.array(z.number().int().positive()).optional().describe('Restrict to these inventory item ids.'),
        status: z.array(z.enum(['listed', 'unlisted'])).optional()
          .describe('Restrict to currently listed items, currently unlisted (but open) items, or both. Omit for both.'),
        purpose: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) match against the item\'s assigned Purpose name, e.g. "Business" or "Personal".'),
        brand: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) match against brand name, e.g. "Gibson".'),
        category: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) match against item category name.'),
        type: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) match against item type/subtype name.'),
        min_days_listed: z.number().int().min(0).optional().describe('Only items whose current (longest-running) listing age is at least this many days. Excludes unlisted items.'),
        max_days_listed: z.number().int().min(0).optional().describe('Only items whose current (longest-running) listing age is at most this many days. Excludes unlisted items.'),
        include_listing_history: z.boolean().optional().describe('Default true. Set false to omit per-listing price history and shrink the response for broad questions that only need summary numbers.'),
        include_decision_evidence: z.boolean().optional().describe('Default false. true adds per-item decision_evidence (comparable economic/liquidity cohorts, capital share, reason_codes) and a portfolio capital_position. Use for business inventory, capital, stale-inventory or realization reviews.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (filters) => {
      const result = await getInventoryAnalysisForUser(supabase, filters);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  );

  server.registerTool(
    'get_lead_activity',
    {
      description:
        'Returns lead/buyer demand by inventory item for the same open-inventory items ' +
        'get_inventory_analysis returns (listed AND unlisted; join on item_id), in three layers: ' +
        '(1) current_period — the individual leads of the newest calendar period (offers, trade ' +
        'items, peak stage, status, waiting_on, notes), plus ongoing leads first contacted earlier; (2) periods — ' +
        'calendar week (Mon-Sun) or month aggregates for trend comparison; (3) lifetime — the ' +
        "item's full lead history (totals, offers, stage_counts, negotiating_plus/high_intent_plus, channels, first/last lead " +
        'dates), independent of the window. Use empty arguments for a normal weekly review ' +
        '(current week + 4 complete prior weeks). Use bucket="month" for month-over-month ' +
        'analysis, or from_date/to_date for a specific range. Recent activity is supplementary ' +
        'evidence and must not be read as complete historical demand — always weigh lifetime. ' +
        'Buckets with is_partial=true are incomplete periods. Items with no leads ever are listed ' +
        'in items_without_leads. Stages: INQUIRY < ENGAGED < NEGOTIATING < HIGH_INTENT < CONVERTED; negotiating_plus ' +
        'replaces the legacy Serious+ (legacy quality fields are kept for one release). For one item\'s full lead notes and ' +
        'event history use get_item_context. This tool answers "what buyer activity exists for my items" (every lead on the ' +
        'item, by its own item link); for buyer response RELATIVE TO LISTING EXPOSURE (listing days, exposure-attributed ' +
        'leads, leads per 100 channel-listing-days, channel comparison) use get_listing_demand instead — the two use ' +
        'different counting rules and must not be added together.',
      inputSchema: z.object({
        bucket: z.enum(['week', 'month']).optional()
          .describe('Calendar grouping: "week" (Monday-Sunday, default) or "month" (1st-last day).'),
        periods: z.number().int().min(0).max(52).optional()
          .describe('Number of COMPLETE calendar periods before the current one (default 4). The current, possibly partial, period is always included in addition. Not allowed with from_date/to_date.'),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
          .describe('YYYY-MM-DD, inclusive. Switches to explicit-range mode: buckets are the calendar weeks/months intersecting [from_date, to_date], clipped to the range (clipped buckets are is_partial). The last bucket is current_period.'),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
          .describe('YYYY-MM-DD, inclusive. Requires from_date. Defaults to today; a later date is capped to today.'),
        item_ids: z.array(z.number().int().positive()).optional().describe('Restrict to these inventory item ids.'),
        channel: z.array(z.string().trim().max(100)).optional()
          .describe('Only count leads from these channels (case-insensitive, e.g. "Marketplace", "Kijiji", "Reverb") in all three layers. Omit to get every channel plus by_channel breakdowns.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (filters) => {
      try {
        const result = await getLeadActivityForUser(supabase, filters);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof LeadActivityServiceError) {
          return { content: [{ type: 'text', text: err.message }], isError: true };
        }
        throw err;
      }
    },
  );

  server.registerTool(
    'find_contact_history',
    {
      description:
        "Searches the authenticated user's full historical lead/contact history by contact name and/or phone. Use this " +
        'when a new buyer/trader contacts the user and you want to know whether they have interacted ' +
        'before, on the same item or another item, and what happened (offers, quality, status, notes, ' +
        'linked completed deal, peak stage, responsiveness). Includes leads on sold/traded/closed inventory. No time window is ' +
        'applied. Names keep parenthetical qualifiers ("Nick (collector)" ≠ "Nick (ES-325)"; a bare "Nick" lists them as ' +
        'qualifier_variant possible matches). Exact matches (same name key, and same channel/channel_detail when given), same-name ' +
        'matches on OTHER channels, and conservative possible matches (with match_reason/match_score) are ' +
        'kept separate; only exact matches count as confirmed history. coverage tells how many leads have ' +
        'no recorded contact name and therefore cannot be found. Follow linked_deal_id with get_operation_context. ' +
        'contact_phone is the STRONGEST lookup: phone_matches are every lead with the same normalized Canada/US phone, under any ' +
        'name, channel or item — "likely the same contact", never guaranteed and never one lead (each item stays its own lead). ' +
        'contact_city (with contact_name) is SUPPORTING location evidence: it matches each same-name lead\'s current city or any ' +
        'earlier observed city (location_history — e.g. a city seen on their Kijiji listing); each record gets city_evidence ' +
        'CURRENT / HISTORY / DIFFERENT / UNKNOWN and a city_note, city-supported matches come first, and city_summary explains ' +
        'the result. A different city is NOT evidence of a different person and never removes a lead. Same name + same city ' +
        'supports identity but never proves it ("likely related", never "same person"); city alone is weak and never searched.',
      inputSchema: z.object({
        contact_name: z.string().trim().min(1).max(200).optional().describe('The person\'s name as shown in the new message, e.g. "John Smith". Required unless contact_phone is given.'),
        contact_phone: z.string().trim().min(7).max(40).optional().describe('A phone number the person gave, any common format ("647-555-1234", "+1 647 555 1234").'),
        contact_city: z.string().trim().min(1).max(80).optional().describe('With contact_name: a city associated with the person (their own listing / profile, or stated in their message). Matches current or earlier observed cities; supports, never excludes.'),
        channel: z.string().trim().max(100).optional().describe('DealChannel the new contact came from, e.g. "Marketplace". Same-name leads on other channels are returned separately, not as exact matches.'),
        channel_detail: z.string().trim().max(80).optional().describe('With channel Other / Regular Buyer / Seller: the sub-channel, e.g. "Instagram". A different detail counts as another channel.'),
        item_id: z.number().int().positive().optional().describe('The item the new contact is asking about. Only MARKS same-item history (same_item: true); never limits the search.'),
        include_possible_matches: z.boolean().optional().describe('Default true. Set false to return only exact and other-channel matches.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (query) => {
      try {
        const result = await findContactHistoryForUser(supabase, query);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof ContactHistoryServiceError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  server.registerTool(
    'get_leads',
    {
      description:
        "Returns the authenticated user's RAW lead records across their complete historical inventory — owned, listed, " +
        'sold and traded items alike, no date window. Use for bulk lead audits (e.g. every lead with a missing contact ' +
        'name), reviewing all OPEN/AGREED leads, stage/status filtering (NEGOTIATING+ history), channel or origin slices, ' +
        'inconsistent data (needs_resolution), and any question needing individual lead rows rather than item-level ' +
        'aggregates. Each row has the same snapshot as get_item_context (peak_stage, status/outcome, negotiation_rounds, ' +
        'responsiveness incl. waiting_on, latest_buyer_offer, offer_assessment, message counts, deal_id, needs_resolution, ' +
        'version) plus item identity (brand/model/year/color/status/category/type/purpose), contact_name_source, ' +
        'contact_city (+ contact_city_source when known) / contact_phone (only when recorded) and last_activity_date. Filters combine with AND across fields and OR within a list. summary counts describe the whole ' +
        'filtered set, not just the page; page with offset/next_offset. Ordered by last_activity_date (latest real contact) ' +
        'then lead_id, newest first. legacy_notes only with include_notes: true (then complete, never truncated). No events: ' +
        "for one lead's full event history use get_item_context with lead_id + full_history. For demand trends / lifetime " +
        'demand per open item use get_lead_activity; to look up one known person use find_contact_history; for aggregate ' +
        'negotiation funnel / outcome / counter / linked-deal evidence use get_negotiation_analytics.',
      inputSchema: z.object({
        item_ids: z.array(z.number().int().positive()).max(GET_LEADS_MAX_ITEM_IDS).optional().describe('Only leads on these inventory items (any item status).'),
        status: z.array(z.enum(LEAD_STATUSES)).optional().describe('Lifecycle status, OR within the list, e.g. ["OPEN", "AGREED"].'),
        peak_stage: z.array(z.enum(LEAD_STAGES)).optional().describe('Highest stage reached, OR within the list. Negotiating+ = ["NEGOTIATING", "HIGH_INTENT", "CONVERTED"].'),
        channel: z.array(z.string().trim().min(1).max(100)).optional().describe('Channel names, case-insensitive, e.g. ["Marketplace", "Kijiji", "Reverb", "Other"].'),
        contact_name: z.enum(['all', 'present', 'missing']).optional().describe('"missing" = no stored contact name; "present" = named leads. Default "all".'),
        origin: z.array(z.enum(['SHEET', 'DIRECT'])).optional().describe('SHEET = from the Lead Log; DIRECT = logged in the app / via chat.'),
        include_notes: z.boolean().optional().describe('Return each lead\'s COMPLETE legacy notes as legacy_notes. Default false (notes omitted).'),
        limit: z.number().int().min(1).max(GET_LEADS_MAX_LIMIT).optional().describe(`Page size, default ${GET_LEADS_DEFAULT_LIMIT}, max ${GET_LEADS_MAX_LIMIT}.`),
        offset: z.number().int().min(0).optional().describe('Rows to skip (use summary.next_offset). Default 0.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await getLeadsForUser(supabase, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof GetLeadsError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  server.registerTool(
    'get_operations_analysis',
    {
      description:
        'Returns operations/deals and business-performance aggregates for a selected period, with optional ' +
        'DealChannel, operation type, item, brand, category, type and purpose filters. Use this for ' +
        'realized profit, cash-in/out, net cash impact, sales cash, turnover-style and channel-performance ' +
        'questions ("How did September perform?", "Compare Reverb and Kijiji"). Returns summary, ' +
        'by_channel, by_operation_type, every operation row (items in/out with realized gain per item, ' +
        'cash, expenses) and a definitions block. Read definitions before naming a metric: Guitar ' +
        'Tracker has no separate "revenue"/"turnover" metric; exit_value_total (assigned value out of ' +
        'Sell/Trade, includes non-cash trade value) and sales_cash_received are the closest. Default ' +
        'period when both dates are omitted: the last 6 months ending today (same as the Operations ' +
        'screen default); the effective period is always returned. Filters combine with AND across ' +
        'fields and OR within a field. Use get_operation_context(deal_id) for one operation in depth. Realized economics only — ' +
        'never combine its deal counts with lead counts as a conversion rate (linked lead->deal evidence: get_negotiation_analytics).',
      inputSchema: z.object({
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, inclusive. If only to_date is given, defaults to 6 months before it.'),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, inclusive. Defaults to today (America/Toronto).'),
        channel: z.array(z.string().trim().max(100)).optional().describe('DealChannel names, case-insensitive, e.g. ["Marketplace","Reverb"]. "No channel" matches operations with none. Omit for all channels.'),
        operation_type: z.array(z.enum(OPERATION_TYPES)).optional().describe('Stored operation types: purchase (Buy), sale (Sell), trade, expense, or the legacy Historical Import/Purchase/Trade. Omit for all.'),
        item_ids: z.array(z.number().int().positive()).optional().describe('Only operations involving at least one of these items.'),
        brand: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) brand names; an operation matches if any involved item matches.'),
        category: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) item category names.'),
        type: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) item type (subtype) names.'),
        purpose: z.array(z.string().trim().max(100)).optional().describe('Exact (case-insensitive) purpose names, e.g. "Business".'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (filters) => {
      try {
        const result = await getOperationsAnalysisForUser(supabase, filters);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof OperationsServiceError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  server.registerTool(
    'get_operation_context',
    {
      description:
        'Returns the full authoritative context for one Guitar Tracker deal/operation (the /operations/[id] ' +
        'page): date, type, DealChannel, notes, a plain-language Gave/Received summary, every item given ' +
        '(with value out, cost, expenses, realized gain/ROI and where it was acquired) and received (with ' +
        'assigned value, estimate, potential reward and any later disposal), cash paid/received, cash ' +
        'impact, linked expenses, cash-flow entries, realized profit and any leads linked to this deal. ' +
        'Only works for an operation belonging to the signed-in user; any other id behaves exactly like ' +
        'a nonexistent one.',
      inputSchema: z.object({
        deal_id: z.number().int().positive().describe('The operation deal id, e.g. from get_operations_analysis or a lead linked_deal_id.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ deal_id }) => {
      const result = await getOperationContextForUser(supabase, deal_id);
      if (result === null) return { content: [{ type: 'text', text: 'Operation not found.' }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  );

  server.registerTool(
    'get_deal_chain',
    {
      description:
        'Returns the complete trade/sale lineage for one inventory item using Guitar Tracker\'s Trade ' +
        'Chain logic (the /inventory/[id]/chain page): the item\'s chronological lineage steps (what was ' +
        'given and received in each deal, cash, step and running profit), the full capital tree from the ' +
        'original acquisition including multi-item trade siblings, and the Capital Summary (total ' +
        'invested, cash extracted, current assets, profit, ROI; real cash only). Use for "what did this ' +
        'guitar turn into?" or "how much cash did this chain generate?". No time filter. Only works for ' +
        'an item belonging to the signed-in user.',
      inputSchema: z.object({
        item_id: z.number().int().positive().describe('Any inventory item in the chain, e.g. from search_inventory.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ item_id }) => {
      const result = await getDealChainForUser(supabase, item_id);
      if (result === null) return { content: [{ type: 'text', text: 'Item not found.' }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  );

  // ── MCP analytics phase 1 (20261210000000): deterministic evidence only ──
  server.registerTool(
    'get_performance_patterns',
    {
      description:
        'Historical REALIZED performance evidence from your completed sale/trade exits only — never open inventory, never ' +
        'a recommendation of what to sell now, never a prediction. Use for "what kinds of deals have worked best for me?", ' +
        '"which brands/categories/types or acquisition bands produced stronger realized economics?", "do exit methods, ' +
        'deal channels or channel journeys differ?", "which listing platform realized faster?". Computed on demand from ' +
        'current data (all Purposes included, current Purpose). Returns: patterns — CONFIRMED Pattern Discovery patterns ' +
        '(novel families) with leave-one-out peer baselines, per-metric effects (median net profit, median ROI, median ' +
        'days on market; value, peer median, advantage, relative advantage, materiality), sample sizes and confidence; ' +
        'hypotheses — PRELIMINARY patterns that met only exploratory thresholds (say so; never present as confirmed); ' +
        'performance_findings — deterministic peer comparisons for the fixed families (acquisition band, category x band, ' +
        'acquisition method, deal-in/out channel, channel journey, listing platform): top qualifying segment + runner-up, ' +
        'metrics, peer baseline, triggered rules, confidence; selection_summary; optional segments (raw per-segment ' +
        'realized medians for every family). Associations only, not causation. Read semantics and limitations; weigh ' +
        'absolute profit and sample size, not ROI alone. Empty patterns with status no_eligible_patterns means too little ' +
        'realized history met the thresholds — not that nothing works.',
      inputSchema: z.object({
        family: z.array(z.enum(PERFORMANCE_PATTERN_FAMILIES as [string, ...string[]])).optional()
          .describe('Only return rows for these Pattern Discovery families (selection still runs over all families).'),
        include_hypotheses: z.boolean().optional().describe('Default true. false omits preliminary hypotheses.'),
        include_segments: z.boolean().optional().describe('Default false. true adds raw per-segment realized medians and evaluation status (larger payload).'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await getPerformancePatternsForUser(supabase, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof PerformancePatternsServiceError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  server.registerTool(
    'get_listing_demand',
    {
      description:
        'Buyer response RELATIVE TO LISTING EXPOSURE (Listing Demand Evidence). Use for "which channels generate buyer ' +
        'response for their exposure?", "is demand improving or weakening?", "which items get many listing days but little ' +
        'interest (or unusually strong interest)?", "how are Marketplace / Kijiji / Reverb behaving?". Returns: market ' +
        '(current 7 days ending end_date vs the 7 days before, plus changes), channels (same, per listing channel), items ' +
        '(every currently listed item: item/channel listing days, attributed leads, Negotiating+, High Intent+, offers, best ' +
        'cash offer, current listing-cycle leads, last lead date), trend (trend_weeks rolling 7-day buckets, market + per ' +
        'channel) and data_quality (attribution coverage, undated leads). Exposure: item_listing_days (item-days) and ' +
        'channel_listing_days (item-channel-days). A lead is item-attributed when first contact fell on a day the item had ' +
        'listing exposure; channel-attributed when also on that lead\'s channel. Prefer leads_per_100_channel_listing_days ' +
        'with exposure over raw lead counts. Purpose-agnostic. realized_side_evidence (realized deal counts, incl. by ' +
        'recorded channel) is factual activity reported SIDE BY SIDE — it is NOT lead-to-deal conversion; never divide ' +
        'deals by leads or call it a conversion rate. Different from get_lead_activity (every lead by item link, no exposure ' +
        'attribution) — do not add the two together. What happens AFTER leads arrive (negotiation funnel, outcomes, counters, ' +
        'linked deals) is get_negotiation_analytics. No buyer names or notes.',
      inputSchema: z.object({
        end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, inclusive end of the 7-day period and of the trend. Default today (America/Toronto); not in the future.'),
        trend_weeks: z.union([z.literal(4), z.literal(8), z.literal(12)]).optional().describe('Weekly trend length: 4 (default), 8 or 12.'),
        include_items: z.boolean().optional().describe('Default true. false omits the per-item list (items_summary counts stay).'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await getListingDemandForUser(supabase, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof ListingDemandMcpError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  server.registerTool(
    'get_negotiation_analytics',
    {
      description:
        'Aggregate, deterministic evidence about what happens AFTER leads enter the negotiation pipeline, plus genuine ' +
        'lead->deal linkage. Use for "where do my negotiations drop off?", "how many leads get past inquiry / reach High ' +
        'Intent?", "do CASH, TRADE and MIXED negotiations behave differently?", "which channels progress further?", "what ' +
        'happens after I counter?", "are large counter gaps associated with worse outcomes?", "how many rounds are typical?", ' +
        '"how long from first contact to a linked deal?", "is this month different from last month?". Returns: pipeline_entry ' +
        '(every lead by highest stage reached), data_coverage (legacy snapshot vs complete event history), funnel and outcomes ' +
        '(Negotiating+ = NEGOTIATING/HIGH_INTENT/CONVERTED; current status kept separate from highest stage), by_offer_type, ' +
        'by_channel, rounds, counter_behavior, counter_size (cash-only value-gap buckets), ask_context, period_comparison ' +
        '(default: lifetime analysis + current month to date vs previous month; with from_date/to_date: that first-contact ' +
        'window vs the preceding equal window; partial periods flagged) and linked_deal_evidence (deal_linkage_coverage_pct ' +
        'FIRST, then linked_deal_rate / negotiating_plus_linked_deal_rate / offer_lead_linked_deal_rate with denominators, ' +
        'first-contact->linked-deal days, by channel and offer type). Every rate carries count, sample_size and ' +
        'evidence_strength (insufficient <10, low 10-29, moderate 30-99, stronger 100+). Descriptive history and ' +
        'association only: never a probability, never a recommended counter, price, response or item. Linked rates come ' +
        'only from item_leads.deal_id -> your deals; never compute deals/leads from other tools as conversion. Related: ' +
        'get_listing_demand (response vs listing exposure), get_lead_activity (lead activity per open item), get_leads (raw ' +
        'lead rows / active negotiations), get_operations_analysis (realized economics) — complementary, never add their ' +
        'metrics together. Aggregates only: no buyer names, notes or individual events.',
      inputSchema: z.object({
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, inclusive: analyse leads whose FIRST CONTACT falls in the window. Omit for lifetime.'),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, inclusive. Requires from_date. Default/cap: today (America/Toronto).'),
        channel: z.array(z.string().trim().min(1).max(100)).optional().describe('Only leads on these canonical channels: Marketplace, Kijiji, Reverb, Regular Buyer/Seller, Other.'),
        offer_type: z.array(z.enum(NEGOTIATION_MCP_OFFER_TYPES)).optional().describe('Only leads whose structured offer type is one of these.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await getNegotiationAnalyticsForUser(supabase, args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        if (err instanceof NegotiationMcpError) return { content: [{ type: 'text', text: err.message }], isError: true };
        throw err;
      }
    },
  );

  // ── Direct lead writes (the only two write tools) ──────────────────────
  const clientLabel = () => {
    try { return server.server.getClientVersion()?.name ?? null; } catch { return null; }
  };

  server.registerTool(
    'record_lead_interaction',
    {
      description:
        'WRITE TOOL. Logs what happened in a buyer/trader conversation about one inventory item as append-only lead ' +
        'events, and updates the lead\'s current snapshot (peak stage, status, latest buyer offer, message totals, ' +
        'waiting_on). Use this instead of the Google Sheet Lead Log. Safe, unambiguous cases are applied immediately — ' +
        'no preview needed. Returns `result`: APPLIED_CREATE (new lead), APPLIED_UPDATE (existing lead), NO_CHANGE ' +
        '(every event already recorded), REVIEW_REQUIRED (ambiguity/risk — nothing written; ask the user, then re-send ' +
        'the SAME request with the SAME mutation_id plus `resolution`), REJECTED (invalid; `reason` explains). ' +
        'Matching: lead_id if given; otherwise item_id + channel (+ channel_detail) + contact_name exactly (case/space-' +
        'insensitive, qualifiers like "Nick (collector)" kept distinct). Similar names, other channels, a missing name, ' +
        'a final lead, ghosting without objective preconditions, destructive status changes or deal-link conflicts ' +
        'return REVIEW_REQUIRED. mutation_id: generate ONE new UUID per logical interaction and reuse it on retries ' +
        '(retries are effectively-once). Never send cumulative message totals: each event carries message_count = number ' +
        'of substantive messages it represents (drafts never count). Set expects_reply per event (buyer question → true, ' +
        'our counter → true, "thanks, sounds good" → false). Event types: MESSAGE (questions/info/photos/follow-ups; ' +
        'payload.substance BASIC|SUBSTANTIVE, follow_up, evidence, responds_to_offer), OFFER (INBOUND = buyer offer, ' +
        'OUTBOUND = our ask/counter; payload.offer {cash_terms AMOUNT|STRAIGHT|OPEN, cash_amount (trades: + to us, − from ' +
        'us), items [{description, est_value?}], summary}, ready_to_execute, assessment ACCEPTABLE|NEAR|FAR_BELOW|' +
        'NOT_RELEVANT, our_estimate = OUR resale estimate of the package), AGREEMENT (terms accepted: INBOUND buyer ' +
        'accepted ours, OUTBOUND we accepted theirs, INTERNAL both), LOGISTICS (kind MEETUP|HOLD|ADDRESS|SHIPPING|PAYMENT|' +
        'ORDER, state PROPOSED|CONFIRMED|DONE|MISSED|CANCELLED, scheduled_for, at_asking_price), STATUS_CHANGE (INTERNAL; ' +
        'to + outcome_reason), DEAL_LINKED (INTERNAL; deal_id of the completed Guitar Tracker operation — moves the lead to ' +
        'COMPLETED), NOTE (INTERNAL; our valuation/research). "PRS + how much cash?" is an OFFER with cash_terms OPEN ' +
        '(ENGAGED, not NEGOTIATING). Never invents or replaces the legacy lead notes. ' +
        'Contact details: record lead.contact_city when a city is CLEARLY ASSOCIATED WITH THE CONTACT — the location shown on ' +
        'their own Marketplace/Kijiji listing or profile (including screenshots the user shares of the contact\'s listings or ' +
        'profile), or stated in their message ("I\'m in Barrie", "based in Hamilton") — with lead.contact_city_source LISTING | ' +
        'PROFILE | MESSAGE | MANUAL (the user told you) and optionally contact_city_source_context (a short reference such as ' +
        '"Kijiji listing", never copied message text). A residence claim is NOT required. Never record the user\'s OWN listing ' +
        'location, a meeting / pickup / drop-off / shipping place ("can meet in Burlington"), a place they are travelling to ' +
        '("I\'m driving to Barrie tomorrow"), or any other city merely mentioned; a MESSAGE city that the interaction shows only ' +
        'as logistics/travel is rejected. Every city observation is kept in the lead\'s location history; the lead shows the ' +
        'newest one. A city different from the stored one is NOT a conflict and NOT evidence of a different person (another ' +
        'listing location, a move, a neighbouring market) — no review, both are preserved. Send lead.contact_phone when they ' +
        'give a number ("text me at 647-555-1234", "my number is …"). Both go in the SAME call as the events of that ' +
        'interaction (e.g. an INBOUND OFFER plus the city/phone from the same message). An empty phone is filled automatically; ' +
        'the same number in another format is no change; a DIFFERENT stored phone returns REVIEW_REQUIRED ' +
        '(CONTACT_PHONE_CONFLICT) — ask the user, then re-send with contact_resolution KEEP_EXISTING or REPLACE (or resolution ' +
        'CREATE_NEW for a different person). A same phone is strong evidence of the same contact; a same current or earlier ' +
        'city only supports a name match (candidates carry identity: same_phone / different_phone / same_city / ' +
        'same_city_history / different_city; ' +
        'related_contacts marks matched_on phone|name across other items, with city_support when the city matches), but each ' +
        'item remains its own lead and leads are never merged. A non-unique display name (KijijiUser) still needs ' +
        'USE_LEAD/CREATE_NEW unless the same phone is stored — a same city never attaches it.\n\n' + renderLeadSemanticsForPrompt(),
      inputSchema: z.object({
        mutation_id: z.string().uuid().describe('One new UUID per logical interaction; reuse it for retries and for the resolution follow-up.'),
        lead: z.object({
          lead_id: z.number().int().positive().optional().describe('Existing lead id (item_leads id as returned by get_item_context / get_lead_activity / find_contact_history).'),
          item_id: z.number().int().positive().optional().describe('Inventory item id (required unless lead_id is given).'),
          channel: z.enum(LEAD_CHANNELS).optional().describe('Required unless lead_id is given.'),
          channel_detail: z.string().trim().min(1).max(80).optional().describe('Only with Other or Regular Buyer/Seller, e.g. "Instagram", "SMS", "Facebook Group". Different details are different relationships.'),
          contact_name: z.string().trim().min(1).max(200).optional().describe('Display name exactly as shown, including disambiguating qualifiers. Required for a new lead; never a placeholder like "Unknown".'),
          contact_city: z.string().trim().min(1).max(80).optional().describe('A city clearly associated with the contact: on their own listing or profile, or stated in their message. Never the user\'s listing location, a meeting/pickup place or a travel destination.'),
          contact_city_source: z.enum(CONTACT_CITY_SOURCES).optional().describe('Required with contact_city: LISTING (their own listing shows it), PROFILE (their profile shows it), MESSAGE (they said it), MANUAL (the user told you).'),
          contact_city_source_context: z.string().trim().min(1).max(80).optional().describe('Optional short reference for where the city was seen, e.g. "Kijiji listing", "Marketplace profile". Never copied message text.'),
          contact_phone: z.string().trim().min(7).max(40).optional().describe('Phone number the contact gave, as written (e.g. "(647) 555-1234").'),
        }),
        events: z.array(z.object({
          type: z.enum(AGENT_EVENT_TYPES),
          direction: z.enum(['INBOUND', 'OUTBOUND', 'INTERNAL']).describe('INBOUND = from the buyer, OUTBOUND = from us, INTERNAL = no message (status/deal/note).'),
          occurred_at: z.string().min(10).max(40).describe('ISO date-time with offset, or a naive date-time (Toronto time), or YYYY-MM-DD when only the date is known.'),
          summary: z.string().trim().min(1).max(1000).describe('One-line factual summary of this event.'),
          message_count: z.number().int().min(0).max(50).optional().describe('Substantive messages this event represents (default 1 for INBOUND/OUTBOUND, 0 for INTERNAL). A media-only message counts as 1; drafts never.'),
          expects_reply: z.boolean().optional().describe('Does this leave the other side owing a reply? Default true for MESSAGE/OFFER, false otherwise.'),
          provenance: z.enum(['OBSERVED', 'STATED', 'INFERRED']).optional().describe('OBSERVED in the conversation (default), STATED by the user, INFERRED.'),
          payload: z.record(z.string(), z.unknown()).optional(),
        })).min(1).max(10),
        resolution: z.object({
          action: z.enum(RESOLUTION_ACTIONS).describe('USE_LEAD (append to candidate lead_id), CREATE_NEW (separate lead/episode), CREATE_UNNAMED (user chose to log without a name), CONFIRM (user explicitly confirmed a flagged transition).'),
          lead_id: z.number().int().positive().optional(),
        }).optional().describe('Only after REVIEW_REQUIRED, with the user\'s decision.'),
        contact_resolution: z.enum(CONTACT_RESOLUTIONS).optional().describe('Only after CONTACT_PHONE_CONFLICT, with the user\'s decision: KEEP_EXISTING (keep the stored phone) or REPLACE (store the new one).'),
        dry_run: z.boolean().optional().describe('Validate and show what would change without writing.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await recordLeadInteraction(supabase, input as RecordLeadInteractionInput, { clientLabel: clientLabel() });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );

  server.registerTool(
    'void_lead_event',
    {
      description:
        'CORRECTION / REPAIR WRITE TOOL — not normal lead logging; never call it as part of recording an interaction. ' +
        'Marks one incorrectly recorded lead event as voided (it is never deleted), voids the system status change it ' +
        'caused, and recomputes the lead snapshot from the remaining events. Requires expected_version (the lead\'s ' +
        'current version from get_item_context); a stale version returns REJECTED / CONCURRENT_UPDATE. Voiding an ' +
        'AGREEMENT, a DEAL_LINKED or a status change to AGREED/COMPLETED returns REVIEW_REQUIRED unless confirm: true ' +
        '(only when the user explicitly asked). The legacy baseline cannot be voided. Results: APPLIED_UPDATE, NO_CHANGE ' +
        '(already voided), REVIEW_REQUIRED, REJECTED.',
      inputSchema: z.object({
        mutation_id: z.string().uuid().describe('One new UUID per correction; reuse it on retries.'),
        event_id: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500).describe('Why the event is wrong, e.g. "logged on the wrong lead".'),
        expected_version: z.number().int().positive(),
        confirm: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await voidLeadEvent(supabase, input as VoidLeadEventInput, { clientLabel: clientLabel() });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );

  // ── Listing writes ─────────────────────────────────────────────────────
  server.registerTool(
    'manage_listing',
    {
      description:
        'WRITE TOOL. Creates, updates or unlists the signed-in user\'s platform listings for ONE inventory item ' +
        '(item_id from search_inventory/get_item_context — never guess an item). Batch several platforms in one call ' +
        '("Listed the Studio on Marketplace for 1800 and Kijiji for 1750, trade on both" = two LIST actions); the batch ' +
        'is all-or-nothing. Actions: LIST (new active listing on a platform; asking_price, trade_enabled, occurred_at = ' +
        'listed date, default today), UPDATE (the platform\'s ACTIVE listing: send only what changed — asking_price ' +
        'and/or trade_enabled; anything omitted stays as is), UNLIST (the user took the ad down but still owns the item; ' +
        'occurred_at = unlisted date, default today; the item stays listed while another platform is active). There is no ' +
        'END: listings end automatically when the item is sold/traded through a Sell/Trade operation. Terms: Marketplace ' +
        'and Reverb need an asking price; Kijiji needs a price OR trade_enabled (asking_price: null + trade_enabled: true ' +
        '= "trade only"); trade_enabled only exists on Marketplace and Kijiji — never set it for Reverb. Safe, ' +
        'unambiguous changes apply immediately. Returns `result`: APPLIED, NO_CHANGE (already that way), REVIEW_REQUIRED ' +
        '(nothing written — e.g. LIST when that platform already has an active listing, or UPDATE when it has none; ask ' +
        'the user, then send the corrected actions), REJECTED (invalid; nothing written). Show `headline` then `lines` ' +
        'to the user, e.g. "🟢 Listings: UPDATED / Marketplace: C$1,800 → C$1,700 · Trade". mutation_id: ONE new UUID ' +
        'per logical change; reuse it on retries (a retry never creates a second listing or price change).',
      inputSchema: z.object({
        mutation_id: z.string().uuid().describe('One new UUID per logical listing change; reuse it for retries.'),
        item_id: z.number().int().positive().describe('The inventory item id (from search_inventory / get_item_context).'),
        actions: z.array(z.object({
          action: z.enum(LISTING_ACTIONS),
          platform: z.string().trim().min(1).max(40).describe('Marketplace, Kijiji or Reverb (case-insensitive; "Facebook Marketplace" = Marketplace). Each platform at most once per call.'),
          asking_price: z.number().positive().max(10_000_000).nullable().optional()
            .describe('CAD asking price. null = no price (Kijiji trade only). Omit on UPDATE to keep the current price.'),
          trade_enabled: z.boolean().optional()
            .describe('The ad is explicitly offered for trade (Marketplace/Kijiji only). Omit on UPDATE to keep the current setting; LIST defaults to false.'),
          occurred_at: z.string().min(10).max(40).optional()
            .describe('LIST: date listed; UNLIST: date taken down. YYYY-MM-DD or ISO date-time (Toronto date is used). Default today. Not used by UPDATE.'),
        })).min(1).max(10),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await manageListing(supabase, input as ManageListingInput);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );

  // ── Operation drafts ───────────────────────────────────────────────────
  server.registerTool(
    'create_operation_draft',
    {
      description:
        'WRITE TOOL. Captures a PLANNED Buy / Sell / Trade as a DRAFT operation in Guitar Tracker so a deal discussed in chat ' +
        'is not lost. It never completes anything: no item status changes, listings stay active, no cash is posted, the lead ' +
        'is not completed, nothing counts in analytics. The user later opens the draft in GT, uploads photos, completes specs, ' +
        'allocates values and finalizes it there (finalization is a deliberate GT action; this tool cannot finalize). ' +
        'Create a draft ONLY for the proposal the user chose to capture — never one per open proposal/negotiation. ' +
        'Items: outgoing_item_ids = EXISTING items the user gives (ids from search_inventory / get_item_context — never a ' +
        'description; never create a duplicate of an owned item); incoming_items = items the user will receive, created as ' +
        'NEW inventory items (status new) with real ids right away. Incoming needs brand + model; send every other fact only ' +
        'when actually known — omit unknown year, condition, purpose, serial, value (never "Unknown", never guesses). ' +
        'category/type use GT names (e.g. Guitars / Electric Guitar, Pedals / Pedal, Amps / Head); finer detail ' +
        '("distortion", "HSH, locking tremolo", "gigbag") goes in description. estimated_sold_value only for a single explicit ' +
        'resale estimate; a range ("C$300–400") goes in notes as text. Cash: cash_received = cash the user receives, ' +
        'cash_paid = cash the user pays (planning terms only). Value In / Value Out are NOT set here — the user allocates them ' +
        'in GT. occurred_on = the planned date (may be in the future). Meeting place/time and "not confirmed yet" go in notes. ' +
        'weight / description per incoming item when known (same rules as create_inventory_item). HISTORICAL INSERT: incoming ' +
        'items never take one (the planned operation IS their acquisition when finalized — a historical acquisition would record ' +
        'it twice; sending historical_insert on an incoming item is REJECTED). An item the user ALREADY OWNS and GIVES in this deal ' +
        'but that is not in GT yet goes in outgoing_new_items with historical_insert {value_in, acquisition_method, acquisition_date (omit if unknown → ' + `${HISTORICAL_DEFAULT_ACQUISITION_DATE} default)} ` +
        'and the inventory form\'s required facts (type, condition, purpose, estimated_sold_value): it is recorded now as owned ' +
        'existing inventory (its own historical acquisition, no cash) and planned as outgoing; it stays in inventory if the draft is ' +
        'discarded. Missing facts, a possible duplicate of an item already in GT, or a near-duplicate brand return REVIEW_REQUIRED ' +
        '(nothing written; ask, then re-send with the same mutation_id). ' +
        'contact_name: the other party; the matching open lead on an outgoing item is attached automatically when exactly one ' +
        'matches (or pass lead_id) — it is only completed at finalization. Contact city/phone are NOT taken here: record them ' +
        'with record_lead_interaction. Returns result CREATED (draft_id, incoming_item_ids, outgoing_item_ids, historical_inserts, url), ' +
        'REVIEW_REQUIRED or REJECTED (reason + message; nothing written). Show `headline`, then `lines`, then any `warnings`. mutation_id: ONE ' +
        'new UUID per draft; reuse it on retries (a retry never creates a second draft or second set of items).',
      inputSchema: z.object({
        mutation_id: z.string().uuid().describe('One new UUID per draft; reuse it for retries.'),
        operation_type: z.enum(DRAFT_OPERATION_TYPES).describe('TRADE (give items and/or cash, receive items and/or cash), BUY (receive items for cash), SELL (give items for cash).'),
        occurred_on: z.string().min(10).max(40).optional().describe('Planned / proposed date, YYYY-MM-DD. May be in the future. Omit if unknown.'),
        channel: z.string().trim().min(1).max(40).optional().describe('Marketplace, Kijiji, Reverb or Regular Buyer / Seller.'),
        contact_name: z.string().trim().min(1).max(200).optional().describe('The other party\'s name exactly as shown, e.g. "A.P. Ordonez".'),
        lead_id: z.number().int().positive().optional().describe('The winning lead, if known (a lead on one of the outgoing items).'),
        outgoing_item_ids: z.array(z.number().int().positive()).max(DRAFT_MAX_ITEMS).optional().describe('Existing items the user gives (TRADE / SELL).'),
        incoming_items: z.array(z.looseObject({
          brand: z.string().trim().min(1).max(100),
          model: z.string().trim().min(1).max(200),
          year: z.number().int().min(1900).max(2100).optional(),
          color: z.string().trim().min(1).max(80).optional(),
          category: z.string().trim().min(1).max(80).optional().describe('GT category, e.g. Guitars, Pedals, Amps, Parts.'),
          type: z.string().trim().min(1).max(80).optional().describe('GT type, e.g. Electric Guitar, Bass, Acoustic Guitar, Pedal, Head, Combo, Cabinet.'),
          condition: z.enum(['Mint', 'Excellent', 'Very Good', 'Good', 'Fair']).optional(),
          purpose: z.string().trim().min(1).max(40).optional().describe('Business, Personal or Hybrid — only if the user said so.'),
          serial_number: z.string().trim().min(1).max(100).optional(),
          description: z.string().trim().min(1).max(4000).optional().describe('Factual specs / what is included, e.g. "HSH, locking tremolo. Gigbag." (saved as the item description).'),
          weight: weightSchema.optional(),
          confirm_new_brand: z.boolean().optional().describe('Only after REVIEW_REQUIRED BRAND_REVIEW, when the user confirmed it is a different, new brand.'),
          estimated_sold_value: z.number().positive().max(10_000_000).optional().describe('A single explicit resale estimate (CAD). Ranges go in notes.'),
          notes: z.string().trim().min(1).max(2000).optional().describe('Seller claims, working estimate ranges, anything else known.'),
          tags: z.array(z.string().trim().min(1).max(60)).max(10).optional().describe('Existing GT tag names only.'),
        })).max(DRAFT_MAX_ITEMS).optional().describe('Items the user receives (TRADE / BUY) — created as NEW inventory items. Never a Historical Insert.'),
        outgoing_new_items: z.array(z.object({
          brand: z.string().trim().min(1).max(100),
          model: z.string().trim().min(1).max(200),
          year: z.number().int().min(1900).max(2100).optional(),
          color: z.string().trim().min(1).max(80).optional(),
          category: z.string().trim().min(1).max(80).optional(),
          type: z.string().trim().min(1).max(80).optional().describe('Required: GT type, e.g. Electric Guitar, Pedal, Head.'),
          condition: z.enum(ITEM_CONDITIONS).optional().describe('Required (from the user).'),
          purpose: z.string().trim().min(1).max(40).optional().describe('Required: Business, Personal or Hybrid — from the user.'),
          serial_number: z.string().trim().min(1).max(100).optional(),
          weight: weightSchema.optional(),
          estimated_sold_value: z.number().positive().max(10_000_000).optional().describe('Required: one explicit resale estimate (CAD).'),
          description: z.string().trim().min(1).max(4000).optional(),
          notes: z.string().trim().min(1).max(4000).optional(),
          tags: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
          historical_insert: historicalInsertSchema,
          confirm_new_brand: z.boolean().optional(),
          confirm_not_duplicate: z.boolean().optional().describe('Only after REVIEW_REQUIRED POSSIBLE_DUPLICATE, when the user confirmed it is a different physical item.'),
        })).max(DRAFT_MAX_ITEMS).optional().describe('Items the user GIVES (TRADE / SELL) that are NOT in Guitar Tracker yet — existing inventory, recorded now as owned Historical Inserts and planned as outgoing. Search first: an item already in GT goes in outgoing_item_ids.'),
        cash_paid: z.number().min(0).max(10_000_000).optional().describe('Cash the user pays (CAD).'),
        cash_received: z.number().min(0).max(10_000_000).optional().describe('Cash the user receives (CAD).'),
        notes: z.string().trim().min(1).max(4000).optional().describe('Deal notes: meeting place/time, what is still unconfirmed, context.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await createOperationDraft(supabase, input as CreateOperationDraftInput, { source: 'MCP', clientLabel: clientLabel(), appOrigin });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );
  // ── Inventory item writes ──────────────────────────────────────────────
  server.registerTool(
    'create_inventory_item',
    {
      description:
        'WRITE TOOL. Creates ONE inventory item in Guitar Tracker WITHOUT any Buy / Sell / Trade draft — e.g. the user sends guitar ' +
        'photos and details and says "add this to my inventory". For an item they are about to receive in a deal use ' +
        'create_operation_draft instead; to change an existing item use update_inventory_item. Search first (search_inventory): never ' +
        'create a second record of an item already in GT. ' + ITEM_SOURCES_GUIDANCE + ' ' +
        'Required — the same fields the GT inventory form requires: brand, model, type (GT type, optionally with category: Guitars / ' +
        'Electric Guitar, Pedals / Pedal, Amps / Head …), condition, purpose, estimated_sold_value; missing ones return REVIEW_REQUIRED ' +
        'MISSING_REQUIRED_FIELDS with `missing` — ask the user (condition/purpose/estimate are the user\'s call), then re-send the same ' +
        'request with the SAME mutation_id plus the values. Optional: year, color (finish), serial_number, weight {value, unit lb|kg}, ' +
        'description (specs / what is included: "HSH, locking tremolo, OHSC"), notes (seller claims, history, estimate ranges), tags ' +
        '(existing GT tags only, e.g. "Original Case", "Gig Bag", "COA"). Brand, type, purpose, condition and tags must match GT ' +
        'reference data (an invalid one is REJECTED with the valid options); a brand close to an existing one returns BRAND_REVIEW. ' +
        'NORMAL item (default): status new, no acquisition operation, no cash — exactly like creating it in the inventory form. ' +
        'HISTORICAL INSERT (historical_insert): for an item the user ALREADY OWNS from before they tracked it in GT — the inventory ' +
        'form\'s "Historical import": status owned plus ONE historical acquisition operation dated acquisition_date with value_in ' +
        '(Historical Purchase / Trade / Import by acquisition_method); NO cash is posted and nothing else changes. value_in comes from the user — never guessed. acquisition_date: the date the user ' +
        `states (year only → YYYY-01-01); when unknown OMIT it and GT uses ${HISTORICAL_DEFAULT_ACQUISITION_DATE} (the result says ` +
        'acquisition_date_defaulted: true — tell the user). The default never applies to normal items, purchases or incoming trade items. A possible duplicate (same serial number, or same brand + ' +
        'model still in inventory) returns REVIEW_REQUIRED POSSIBLE_DUPLICATE — re-send with confirm_not_duplicate: true only if the ' +
        'user confirms it is a different item. Returns `result` CREATED (item_id, item = the saved card, historical_insert, ' +
        'acquisition_date, empty_optional_fields, url) / REVIEW_REQUIRED / REJECTED (nothing written). Show `headline`, then `lines`, then ' +
        '`warnings`. Photos are uploaded by the user in GT (url). mutation_id: ONE new UUID per item; reuse it on retries (a retry never ' +
        'creates a second item).',
      inputSchema: z.looseObject({
        mutation_id: z.string().uuid().describe('One new UUID per new item; reuse it for retries and for the follow-up after REVIEW_REQUIRED.'),
        brand: z.string().trim().min(1).max(100).describe('Brand as in GT, e.g. "Fender", "Gibson", "Boss".'),
        model: z.string().trim().min(1).max(200).describe('Model, e.g. "American Professional II Telecaster".'),
        category: z.string().trim().min(1).max(80).optional().describe('GT category, e.g. Guitars, Pedals, Amps, Parts.'),
        type: z.string().trim().min(1).max(80).optional().describe('GT type (required), e.g. Electric Guitar, Bass, Acoustic Guitar, Pedal, Head, Combo, Cabinet.'),
        year: z.number().int().min(1900).max(2100).optional().describe('Production year — only if known (serial decode confirmed, seller/user stated, label).'),
        color: z.string().trim().min(1).max(80).optional().describe('Color / finish, e.g. "Daphne Blue".'),
        condition: z.enum(ITEM_CONDITIONS).optional().describe('Required (ask the user if not given).'),
        purpose: z.string().trim().min(1).max(40).optional().describe('Required: Business, Personal or Hybrid — from the user.'),
        serial_number: z.string().trim().min(1).max(100).optional().describe('Exactly as shown (photo / seller / user). Never invented.'),
        weight: weightSchema.optional(),
        estimated_sold_value: z.number().positive().max(10_000_000).optional().describe('Required: one explicit resale estimate (CAD). A range goes in notes.'),
        description: z.string().trim().min(1).max(4000).optional().describe('Factual specs / what is included.'),
        notes: z.string().trim().min(1).max(4000).optional().describe('Seller claims, history, estimate ranges, anything else known.'),
        tags: z.array(z.string().trim().min(1).max(60)).max(10).optional().describe('Existing GT tag names only.'),
        historical_insert: historicalInsertSchema.optional().describe('Only for an item the user already owns from before GT tracking (see description). Omit for a normal new item.'),
        confirm_new_brand: z.boolean().optional().describe('Only after REVIEW_REQUIRED BRAND_REVIEW, when the user confirmed it is a different, new brand.'),
        confirm_not_duplicate: z.boolean().optional().describe('Only after REVIEW_REQUIRED POSSIBLE_DUPLICATE, when the user confirmed it is a different physical item.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await createInventoryItem(supabase, input as unknown as CreateInventoryItemInput, { source: 'MCP', clientLabel: clientLabel(), appOrigin });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );

  server.registerTool(
    'update_inventory_item',
    {
      description:
        'WRITE TOOL. Updates fields of ONE existing inventory item (item_id from search_inventory / get_item_context — read the item ' +
        'with get_item_context first). PARTIAL: only the fields you send change; omitted fields stay exactly as they are (never resend ' +
        'unchanged or unknown values). ' + ITEM_SOURCES_GUIDANCE + ' Editable: brand, model, year, color, type (+category), condition, ' +
        'purpose, serial_number, weight {value, unit lb|kg}, estimated_sold_value, description, notes, tags. Clearing: null clears ' +
        'year, color, serial_number, weight, description, notes; brand, model, type, condition, purpose and estimated_sold_value are ' +
        'required in GT and cannot be cleared. description / notes take {mode, text}: "append" adds a new paragraph and never destroys ' +
        'existing text (use it for newly learned facts); "replace" overwrites. Tags: tags_add / tags_remove by name (existing GT tags ' +
        'only) — other tags stay untouched. CONFLICTS: changing or clearing a STORED non-empty brand, model, year, color, serial_number ' +
        'or weight, or replacing/clearing existing description/notes, returns REVIEW_REQUIRED CONFLICTING_VALUE (nothing written) ' +
        'unless that field is listed in confirm_overwrite — include it only when the user explicitly asked to change/correct that ' +
        'value (then it applies in one call), otherwise ask first and re-send with the same mutation_id. Filling an EMPTY field, and ' +
        'changing condition / purpose / estimated_sold_value / type, apply directly. NOT editable here: status, sold date, cost / Value ' +
        'In / acquisition date, expenses, realized profit, cash, listings (manage_listing), leads (record_lead_interaction) — sending ' +
        'them is REJECTED PROTECTED_FIELD. Several fields can change in one call (all-or-nothing). Returns `result` APPLIED (changes: ' +
        'field before → after from the SAVED item, tags_added/removed, item = the saved card, url) / NO_CHANGE / REVIEW_REQUIRED / ' +
        'REJECTED. Show `headline`, then `lines`. mutation_id: ONE new UUID per logical update; reuse it on retries (an append is ' +
        'never applied twice).',
      inputSchema: z.looseObject({
        mutation_id: z.string().uuid().describe('One new UUID per logical update; reuse it for retries and for the follow-up after REVIEW_REQUIRED.'),
        item_id: z.number().int().positive().describe('The inventory item id (from search_inventory / get_item_context).'),
        brand: z.string().trim().min(1).max(100).optional(),
        model: z.string().trim().min(1).max(200).optional(),
        year: z.number().int().min(1900).max(2100).nullable().optional().describe('null clears.'),
        color: z.string().trim().min(1).max(80).nullable().optional().describe('Color / finish. null clears.'),
        category: z.string().trim().min(1).max(80).optional().describe('Only together with type.'),
        type: z.string().trim().min(1).max(80).optional().describe('GT type, e.g. Electric Guitar, Pedal, Head.'),
        condition: z.enum(ITEM_CONDITIONS).optional(),
        purpose: z.string().trim().min(1).max(40).optional().describe('Business, Personal or Hybrid.'),
        serial_number: z.string().trim().min(1).max(100).nullable().optional().describe('Exactly as shown. null clears.'),
        weight: weightSchema.nullable().optional().describe('null clears.'),
        estimated_sold_value: z.number().positive().max(10_000_000).optional().describe('One explicit resale estimate (CAD).'),
        description: z.object({ mode: z.enum(TEXT_MODES), text: z.string().trim().min(1).max(4000) }).nullable().optional()
          .describe('{mode: "append"|"replace", text}; null clears.'),
        notes: z.object({ mode: z.enum(TEXT_MODES), text: z.string().trim().min(1).max(10000) }).nullable().optional()
          .describe('{mode: "append"|"replace", text}; null clears.'),
        tags_add: z.array(z.string().trim().min(1).max(60)).max(10).optional().describe('Existing GT tag names to add.'),
        tags_remove: z.array(z.string().trim().min(1).max(60)).max(10).optional().describe('Tag names to remove.'),
        confirm_overwrite: z.array(z.enum(CONFLICT_CHECKED_FIELDS)).optional()
          .describe('Fields whose existing value the user explicitly asked to change / replace / clear.'),
        confirm_new_brand: z.boolean().optional().describe('Only after REVIEW_REQUIRED BRAND_REVIEW, when the user confirmed it is a different, new brand.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      const result = await updateInventoryItem(supabase, input as unknown as UpdateInventoryItemInput, { source: 'MCP', clientLabel: clientLabel(), appOrigin });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.result === 'REJECTED' ? { isError: true } : {}) };
    },
  );
  return server;
}

// No explicit type annotation on the handler's `ctx` parameter below —
// `pipeline`'s own generics infer it from the entries array (accumulating
// withOAuthProtectedResource's + withSupabase's contributions); annotating
// it explicitly defeats that contextual inference and widens `ctx` to a
// bare `object`.
const fetchHandler = pipeline(
  [
    withOAuthProtectedResource({
      resourceServer: (req) => new URL(req.url).origin + '/api/mcp',
      authorizationServer: fromSupabaseUrl(SUPABASE_URL),
    }),
    withSupabase({
      auth: 'user',
      env: { url: SUPABASE_URL, publishableKeys: { default: SUPABASE_ANON_KEY } },
    }),
  ],
  async (req, { supabase }) => {
    const handler = createMcpHandler(() => buildMcpServer(supabase, new URL(req.url).origin));
    return handler.fetch(req);
  },
);

// Exported as single-argument wrappers, not `fetchHandler` directly — Next
// 15's route-handler type-checker inspects the exported function's own
// parameter list and rejects a second parameter typed as a bare `object`
// (it expects `undefined`, or its own `{ params }` RouteContext shape for
// this route's own [[...path]] segment — neither of which this pipeline's
// type produces). Calling `fetchHandler(req)` with no second argument is
// exactly what the pipeline itself expects for a standalone deployment (it
// self-seeds a fresh context) — this changes nothing about runtime
// behavior, and the `path` segment itself is never read: the pipeline
// decides what to serve from the full request URL/method, not from Next's
// parsed route params.
export async function GET(req: Request) { return fetchHandler(req); }
export async function POST(req: Request) { return fetchHandler(req); }
export async function DELETE(req: Request) { return fetchHandler(req); }
export async function OPTIONS(req: Request) { return fetchHandler(req); }
