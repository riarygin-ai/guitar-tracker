// Server-only module. Never import this in client components. Constructs no
// Supabase client of its own — the caller (the API route) supplies an
// already-authenticated caller's resolved app_users.id and a service-role
// client, exactly like src/lib/analytics/listingEvidence.ts does.
//
// Listing Demand Evidence v1.0 is a pure, on-demand STABLE SQL function
// (no writes, nothing persisted, no scheduled jobs, no materialized
// aggregates) — this wrapper is a thin RPC call. The SQL migrations
// (20260914000000_build_listing_demand_evidence_v1_0.sql,
// 20260915000000_fix_listing_demand_channel_last_lead_date.sql,
// 20260916000000_listing_demand_weekly_trend.sql,
// 20260917000000_listing_demand_configurable_trend_weeks.sql) carry the
// actual evidence logic; this file is the single TypeScript source of
// truth for its JSON contract.
//
// build_listing_demand_evidence_v1_0 (the original 3-argument RPC name) is
// kept in the database as a fixed-4-week compatibility wrapper so it never
// breaks, but this app now always calls build_listing_demand_evidence_v1_1
// directly with an explicit p_trend_weeks — never relying on the SQL
// function's own default.

import type { SupabaseClient } from '@supabase/supabase-js';
import { logListingFailure, logListingSuccess } from './listingDiagnostics';

export const LISTING_DEMAND_EVIDENCE_SCHEMA_VERSION = '1.0';
const BUILDER_RPC = 'build_listing_demand_evidence_v1_1';

// Allowed weekly_trend window lengths (section: configurable trend_weeks).
// Kept as a readonly tuple so TREND_WEEKS_OPTIONS[number] is the exact
// TrendWeeks union below — one definition, no drift.
export const TREND_WEEKS_OPTIONS = [4, 8, 12] as const;
export type TrendWeeks = (typeof TREND_WEEKS_OPTIONS)[number];
export const DEFAULT_TREND_WEEKS: TrendWeeks = 4;

export function isValidTrendWeeks(value: unknown): value is TrendWeeks {
  return typeof value === 'number' && (TREND_WEEKS_OPTIONS as readonly number[]).includes(value);
}

export class ListingDemandEvidenceError extends Error {
  readonly status: number;
  readonly publicMessage: string;

  constructor(publicMessage: string, status: number) {
    super(publicMessage);
    this.name = 'ListingDemandEvidenceError';
    this.publicMessage = publicMessage;
    this.status = status;
  }
}

// ── Shapes — reproduced verbatim from build_listing_demand_evidence_v1_0's
// own jsonb_build_object calls (20260914000000). ───────────────────────────

export interface DemandPeriod {
  start_date: string;
  end_date: string;
  days: number;
}

export interface DemandAnalysisContext {
  /** SQL text still describes legacy lead_quality; the Negotiating+ / High Intent+ counts are peak_stage-based since 20261021000002. */
  lead_quality_semantics: string;
  deal_linkage_semantics: string;
}

// Every field here is completely Purpose-agnostic: it covers ALL of the
// target user's inventory (Business, Hybrid, Personal, and unmapped
// Purpose alike) — see the module's own limitations array.
export interface DemandPeriodMetrics {
  item_listing_days: number;
  channel_listing_days: number;
  distinct_listed_item_count: number;
  avg_listed_items: number | null;
  avg_channel_exposure: number | null;
  exposure_multiplier: number | null;
  leads_started: number;
  item_attributed_leads: number;
  channel_attributed_leads: number;
  leads_with_normalized_channel: number;
  leads_without_normalized_channel: number;
  // "_from_cohort" — leads whose first_contact_at fell in this period;
  // quality/status/message fields describe the CURRENT/lifetime state of
  // that cohort, never a historical snapshot at first_contact_at.
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_leads_from_cohort: number;
  /** Since 20261021000002: High Intent+ (peak_stage HIGH_INTENT/CONVERTED; legacy lead_quality fallback). */
  high_intent_leads_from_cohort: number;
  completed_leads_from_cohort: number;
  cash_offer_leads_from_cohort: number;
  trade_offer_leads_from_cohort: number;
  mixed_offer_leads_from_cohort: number;
  buyer_messages_from_cohort: number;
  our_messages_from_cohort: number;
  leads_per_100_item_listing_days: number | null;
  leads_per_100_channel_listing_days: number | null;
  realized_deal_count: number;
  realized_item_count: number;
}

export interface DemandMetricChange {
  current: number | null;
  previous: number | null;
  absolute_change: number | null;
  percent_change: number | null;
}

export interface DemandSummaryChange {
  item_listing_days: DemandMetricChange;
  channel_listing_days: DemandMetricChange;
  avg_listed_items: DemandMetricChange;
  avg_channel_exposure: DemandMetricChange;
  leads_started: DemandMetricChange;
  item_attributed_leads: DemandMetricChange;
  channel_attributed_leads: DemandMetricChange;
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_leads_from_cohort: DemandMetricChange;
  realized_deal_count: DemandMetricChange;
  realized_item_count: DemandMetricChange;
  leads_per_100_item_listing_days: DemandMetricChange;
  leads_per_100_channel_listing_days: DemandMetricChange;
}

export interface DemandSummary {
  current: DemandPeriodMetrics;
  previous: DemandPeriodMetrics;
  change: DemandSummaryChange;
}

export interface DemandChannelPeriodSlice {
  channel_listing_days: number;
  distinct_listed_items: number;
  channel_attributed_leads: number;
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_attributed_leads_from_cohort: number;
  /** Since 20261021000002: High Intent+ (peak_stage HIGH_INTENT/CONVERTED; legacy lead_quality fallback). */
  high_intent_attributed_leads_from_cohort: number;
  completed_leads_from_cohort: number;
  buyer_messages_from_attributed_lead_cohort: number;
  our_messages_from_attributed_lead_cohort: number;
  leads_per_100_channel_listing_days: number | null;
  // Latest first_contact_at among THIS channel's channel-attributed leads
  // in THIS period slice only (never a lifetime value, never a date
  // outside [period start, period end] this slice belongs to — fixed
  // 20260915000000). NULL when no lead was attributed to this channel in
  // this period.
  last_lead_date: string | null;
  // Grouped by deals.deal_channel_id (a factual recorded field) —
  // deliberately NOT lead-attributed; see limitations.
  realized_deal_count_by_recorded_channel: number;
}

export interface DemandChannelEntry {
  deal_channel_id: number;
  channel_name: string;
  current: DemandChannelPeriodSlice;
  previous: DemandChannelPeriodSlice;
}

export interface DemandActiveChannelEntry {
  channel_id: number;
  channel_name: string;
  listed_at: string;
}

export interface DemandItemEntry {
  item_id: number;
  item_display_name: string;
  brand_id: number | null;
  brand_name: string | null;
  category_id: number | null;
  category_name: string | null;
  type_id: number | null;
  type_name: string | null;
  // Informational metadata only — never affects inclusion in items[] or
  // any computed number here (Listing Demand Evidence is completely
  // Purpose-agnostic).
  purpose_id: number | null;
  purpose_name: string | null;
  // Live/current fact — not period-scoped.
  current_active_channels: DemandActiveChannelEntry[];
  item_listing_days_in_period: number;
  channel_listing_days_in_period: number;
  leads_started_in_period: number;
  item_attributed_leads_in_period: number;
  channel_attributed_leads_in_period: number;
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_leads_from_cohort: number;
  /** Since 20261021000002: High Intent+ (peak_stage HIGH_INTENT/CONVERTED; legacy lead_quality fallback). */
  high_intent_leads_from_cohort: number;
  completed_leads_from_cohort: number;
  buyer_messages_from_cohort: number;
  our_messages_from_cohort: number;
  cash_offer_lead_count: number;
  trade_offer_lead_count: number;
  mixed_offer_lead_count: number;
  best_cash_offer_in_cohort: number | null;
  // Lifetime fact — not period-scoped.
  last_lead_date: string | null;
  // Leads attributable to the item's CURRENT active cycle(s) specifically
  // (from listed_at through today) — independent of the requested period.
  current_listing_cycle_leads: number;
}

// ── weekly_trend (20260916000000, window length made configurable in
// 20260917000000) — exactly trend_window_weeks consecutive, non-overlapping
// 7-day periods ending on the requested end_date, independent of the
// requested start_date/period length. Deliberately compact: every field
// here comes straight from an ordinary _listing_demand_period_metrics_v1_0
// / _listing_demand_channel_metrics_v1_0 call for that one week — no
// reimplemented formulas, no item-level evidence, no message-count
// totals. ───────────────────────────────────────────────────────────────

export interface DemandWeeklyChannelEntry {
  deal_channel_id: number;
  channel_name: string;
  channel_listing_days: number;
  distinct_listed_items: number;
  channel_attributed_leads: number;
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_attributed_leads_from_cohort: number;
  /** Since 20261021000002: High Intent+ (peak_stage HIGH_INTENT/CONVERTED; legacy lead_quality fallback). */
  high_intent_attributed_leads_from_cohort: number;
  realized_deal_count_by_recorded_channel: number;
  leads_per_100_channel_listing_days: number | null;
  // Scoped to THIS week only — never a date outside [start_date, end_date]
  // of the week this entry belongs to. NULL when no lead was attributed
  // to this channel in this week.
  last_lead_date: string | null;
}

export interface DemandWeeklyTrendEntry {
  start_date: string;
  end_date: string;
  days: number;
  item_listing_days: number;
  channel_listing_days: number;
  avg_listed_items: number | null;
  avg_channel_exposure: number | null;
  exposure_multiplier: number | null;
  leads_started: number;
  item_attributed_leads: number;
  channel_attributed_leads: number;
  /** Compatibility key name: since 20261021000002 this carries Negotiating+ (peak_stage NEGOTIATING/HIGH_INTENT/CONVERTED; legacy lead_quality fallback), not legacy Serious+. */
  serious_plus_leads_from_cohort: number;
  /** Since 20261021000002: High Intent+ (peak_stage HIGH_INTENT/CONVERTED; legacy lead_quality fallback). */
  high_intent_leads_from_cohort: number;
  realized_deal_count: number;
  realized_item_count: number;
  leads_per_100_item_listing_days: number | null;
  leads_per_100_channel_listing_days: number | null;
  channels: DemandWeeklyChannelEntry[];
}

export interface DemandDataQualityCurrentPeriod {
  leads_started: number;
  item_attributed_leads: number;
  channel_attributed_leads: number;
  item_attribution_pct: number | null;
  channel_attribution_pct: number | null;
  leads_with_normalized_channel: number;
  leads_without_normalized_channel: number;
}

export interface DemandDataQuality {
  current_period: DemandDataQualityCurrentPeriod;
  // Global/informational — not period-scoped.
  undated_lead_count: number;
  earliest_dated_lead: string | null;
  earliest_listing_exposure_date: string | null;
}

// Top-level contract — the single TypeScript source of truth for the
// Listing Demand Evidence v1.0 shape (mirrors isValidListingDemandEvidence's
// own runtime checks below).
export interface ListingDemandEvidence {
  schema_version: string;
  generated_at: string;
  target_user_id: number;
  // Resolved weekly_trend window length (4, 8, or 12) — controls ONLY
  // weekly_trend below; period/comparison_period/summary/channels/items
  // are governed solely by the requested start_date/end_date and are
  // completely independent of this value (20260917000000).
  trend_window_weeks: number;
  period: DemandPeriod;
  comparison_period: DemandPeriod;
  analysis_context: DemandAnalysisContext;
  summary: DemandSummary;
  channels: DemandChannelEntry[];
  items: DemandItemEntry[];
  // Exactly trend_window_weeks consecutive weeks ending on period.end_date,
  // ordered oldest -> newest, independent of period.start_date/days.
  weekly_trend: DemandWeeklyTrendEntry[];
  data_quality: DemandDataQuality;
  limitations: string[];
}

export function isValidListingDemandEvidence(value: unknown): value is ListingDemandEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.schema_version === LISTING_DEMAND_EVIDENCE_SCHEMA_VERSION &&
    typeof v.generated_at === 'string' &&
    typeof v.target_user_id === 'number' &&
    typeof v.trend_window_weeks === 'number' &&
    typeof v.period === 'object' && v.period !== null &&
    typeof v.comparison_period === 'object' && v.comparison_period !== null &&
    typeof v.analysis_context === 'object' && v.analysis_context !== null &&
    typeof v.summary === 'object' && v.summary !== null &&
    Array.isArray(v.channels) &&
    Array.isArray(v.items) &&
    Array.isArray(v.weekly_trend) &&
    typeof v.data_quality === 'object' && v.data_quality !== null &&
    Array.isArray(v.limitations)
  );
}

export interface GetListingDemandEvidenceParams {
  appUserId: number;
  serviceClient: SupabaseClient;
  startDate: string; // YYYY-MM-DD, inclusive
  endDate: string;   // YYYY-MM-DD, inclusive
  // weekly_trend window length. Independent of startDate/endDate — see
  // above. Defaults to DEFAULT_TREND_WEEKS (4) when omitted.
  trendWeeks?: TrendWeeks;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Computes Listing Demand Evidence v1.0 for exactly one target user —
 * always the caller's own resolved app_users.id, never a client-suppliable
 * value. No persistence: this is a pure on-demand read, same convention as
 * getListingEvidenceForCurrentUser.
 */
export async function getListingDemandEvidence(params: GetListingDemandEvidenceParams): Promise<ListingDemandEvidence> {
  const { appUserId, serviceClient, startDate, endDate, trendWeeks = DEFAULT_TREND_WEEKS } = params;

  if (!DATE_ONLY_RE.test(startDate) || !DATE_ONLY_RE.test(endDate)) {
    throw new ListingDemandEvidenceError('start_date and end_date must be YYYY-MM-DD', 400);
  }
  if (startDate > endDate) {
    throw new ListingDemandEvidenceError('start_date must be on or before end_date', 400);
  }
  if (!isValidTrendWeeks(trendWeeks)) {
    throw new ListingDemandEvidenceError('trend_weeks must be one of 4, 8, 12', 400);
  }

  const diag = { endpoint: `listing-demand-evidence:${BUILDER_RPC}`, appUserId, params: { startDate, endDate, trendWeeks } };
  const startedAt = Date.now();

  let data: unknown, error: unknown;
  try {
    ({ data, error } = await serviceClient.rpc(BUILDER_RPC, {
      p_target_user_id: appUserId,
      p_start_date: startDate,
      p_end_date: endDate,
      p_trend_weeks: trendWeeks,
    }));
  } catch (thrown) {
    logListingFailure(diag, Date.now() - startedAt, thrown);
    throw new ListingDemandEvidenceError('Failed to compute listing demand evidence', 500);
  }

  if (error) {
    // Structured diagnostics only — the browser only ever sees the fixed
    // publicMessage below. See src/lib/analytics/listingDiagnostics.ts.
    logListingFailure(diag, Date.now() - startedAt, error);
    throw new ListingDemandEvidenceError('Failed to compute listing demand evidence', 500);
  }
  logListingSuccess(diag, Date.now() - startedAt);

  if (!isValidListingDemandEvidence(data)) {
    console.error('[listingDemandEvidence] build_listing_demand_evidence_v1_1 returned an unexpected shape');
    throw new ListingDemandEvidenceError('Listing demand evidence computation returned an unexpected shape', 500);
  }

  return data;
}
