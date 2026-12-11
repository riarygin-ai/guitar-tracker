// get_listing_demand — the MCP read path for Listing Demand Evidence:
// buyer response RELATIVE TO LISTING EXPOSURE, with exposure-based
// attribution. Deliberately NOT get_lead_activity (which reports an item's
// own lead history by inventory_item_id, without exposure attribution).
//
// Reuse, never re-implementation: every number comes from the unchanged
// build_listing_demand_evidence_v1_1 (via the self-scoped
// build_listing_demand_evidence_v1_1_for_current_user, 20261210000000):
// exposure days (listing_exposure_days_v1_0: active-listing overlap, stale-
// active clipping, item/channel/day dedupe), first_contact_at cohorts,
// item/channel attribution, Negotiating+/High Intent+ (peak_stage, with the
// legacy lead_quality fallback), offers, messages, normalized rates, period
// comparison, weekly trend and data quality. This module only renames and
// groups fields for the public contract:
//   - serious_plus_*  -> negotiating_plus_*   (the SQL keeps the old key
//     names as compatibility aliases; they carry Negotiating+ since
//     20261021000002)
//   - high_intent_*   -> high_intent_plus_*
//   - realized_* counts are grouped under realized_side_evidence — factual
//     Sell/Trade activity reported NEXT TO lead activity, never a conversion.
// target_user_id and the SQL's legacy free-text analysis_context /
// limitations (which still describe lead_quality and pre-deal_id linkage)
// are replaced by the accurate MCP semantics/limitations below. No rate is
// invented: nothing here divides deals by leads.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  isValidListingDemandEvidence,
  TREND_WEEKS_OPTIONS,
  DEFAULT_TREND_WEEKS,
  type DemandChannelPeriodSlice,
  type DemandItemEntry,
  type DemandMetricChange,
  type DemandPeriodMetrics,
  type DemandWeeklyChannelEntry,
  type DemandWeeklyTrendEntry,
  type TrendWeeks,
} from './listingDemandEvidence';
import { torontoLocalDate } from './automation/torontoSchedule';

export class ListingDemandMcpError extends Error {}

export const LISTING_DEMAND_MCP_CONTRACT_VERSION = '1.0';
export const LISTING_DEMAND_BUILDER = 'build_listing_demand_evidence_v1_1';
/** The current period is always the 7 days ending end_date (the Coach / /listings convention); comparison = the 7 days before. */
export const LISTING_DEMAND_PERIOD_DAYS = 7;

export interface ListingDemandArgs {
  end_date?: string;
  trend_weeks?: number;
  include_items?: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function isRealDate(date: string): boolean {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const LISTING_DEMAND_SEMANTICS = {
  item_listing_days: 'Item x calendar-day exposure: a day counts once per item when it had at least one valid listing on any channel that day (regardless of how many channels).',
  channel_listing_days: 'Item x channel x calendar-day exposure: an item listed on 2 channels for 1 day = 2. Overlapping/duplicate cycles on the same item, channel and day count once; cancelled/draft listings never count; a still-active listing on an item that has since been sold/traded stops counting at its exit date.',
  avg_listed_items: 'item_listing_days / days in the period.',
  avg_channel_exposure: 'channel_listing_days / days in the period.',
  leads_started: 'Leads whose first_contact_at falls in the period (the period\'s lead cohort).',
  item_attributed_leads: 'Cohort leads whose first contact happened on a day that item had valid listing exposure on ANY channel.',
  channel_attributed_leads: 'Cohort leads that additionally have a normalized channel AND that item was listed on THAT channel on the first-contact day. A lead without a normalized channel can be item-attributed but never channel-attributed.',
  leads_per_100_channel_listing_days: 'Preferred normalized response metric: attributed leads per 100 item-channel exposure days. Compare it together with exposure — raw lead counts rise when more is listed.',
  negotiating_plus: 'Negotiating+ = the lead\'s highest stage reached is NEGOTIATING, HIGH_INTENT or CONVERTED (legacy rows without a stage fall back to the old quality mapping). Counted for the period\'s cohort, i.e. leads that reached it by now — not their state on the first-contact day.',
  high_intent_plus: 'High Intent+ = highest stage HIGH_INTENT or CONVERTED (same cohort rule).',
  offers: 'Cohort leads with a recorded CASH / TRADE / MIXED offer (at most one per lead).',
  messages: 'Lifetime message totals of the period\'s cohort leads — not messages sent during the period.',
  realized_side_evidence: 'Factual Sell/Trade activity dated in the period (by the deal\'s own recorded channel in channels[]). Reported SIDE BY SIDE with lead activity. It is NOT lead->deal conversion: these deals are not linked to these leads here, a deal may come from an earlier lead or from no logged lead, and no deals/leads ratio is meaningful. Linked lead->deal analytics is not part of this tool.',
  purpose: 'Purpose-agnostic: Business, Hybrid, Personal and unmapped listings all count identically. item purpose_name is informational only.',
  period_vs_trend: 'period/comparison_period = the 7 days ending end_date vs the 7 days before. trend = trend_weeks consecutive 7-day buckets ending end_date (rolling, not calendar Mon-Sun weeks), independent of the period.',
} as const;

export const LISTING_DEMAND_LIMITATIONS: string[] = [
  'REALIZED_DEALS_ARE_NOT_LEAD_CONVERSION — realized deal counts (also by recorded channel) are side-by-side activity, never a conversion rate.',
  'LEAD_LOG_COMPLETENESS_VARIES — historical logging differs by source and period; a low lead count may mean incomplete logging, and small counts are weak evidence.',
  'COHORT_STAGES_ARE_HIGHEST_REACHED_TO_DATE — Negotiating+/High Intent+ describe how far each cohort lead has got by now; recent cohorts may still progress.',
  'OBSERVATIONAL_ONLY — exposure/response associations, never proof that a channel, price or action caused demand.',
  'EXPOSURE_IS_PERIOD_EXPOSURE — listing days measure the period, not current listing state (see get_inventory_analysis for that).',
  'ITEMS_ARE_CURRENTLY_LISTED_ITEMS — items[] covers items with an active listing today; their period metrics may include days before the current cycle.',
  'PURPOSE_AGNOSTIC — no Purpose filtering; purpose_name on items is informational.',
];

const mapPeriodMetrics = (m: DemandPeriodMetrics) => ({
  item_listing_days: m.item_listing_days,
  channel_listing_days: m.channel_listing_days,
  distinct_listed_item_count: m.distinct_listed_item_count,
  avg_listed_items: m.avg_listed_items,
  avg_channel_exposure: m.avg_channel_exposure,
  exposure_multiplier: m.exposure_multiplier,
  leads_started: m.leads_started,
  item_attributed_leads: m.item_attributed_leads,
  channel_attributed_leads: m.channel_attributed_leads,
  leads_with_normalized_channel: m.leads_with_normalized_channel,
  leads_without_normalized_channel: m.leads_without_normalized_channel,
  negotiating_plus_leads_from_cohort: m.serious_plus_leads_from_cohort,
  high_intent_plus_leads_from_cohort: m.high_intent_leads_from_cohort,
  completed_leads_from_cohort: m.completed_leads_from_cohort,
  offers_from_cohort: { cash: m.cash_offer_leads_from_cohort, trade: m.trade_offer_leads_from_cohort, mixed: m.mixed_offer_leads_from_cohort },
  messages_from_cohort: { buyer: m.buyer_messages_from_cohort, ours: m.our_messages_from_cohort },
  leads_per_100_item_listing_days: m.leads_per_100_item_listing_days,
  leads_per_100_channel_listing_days: m.leads_per_100_channel_listing_days,
  realized_side_evidence: { realized_deal_count: m.realized_deal_count, realized_item_count: m.realized_item_count },
});

const mapChange = (c: Record<string, DemandMetricChange>) => ({
  item_listing_days: c.item_listing_days,
  channel_listing_days: c.channel_listing_days,
  avg_listed_items: c.avg_listed_items,
  avg_channel_exposure: c.avg_channel_exposure,
  leads_started: c.leads_started,
  item_attributed_leads: c.item_attributed_leads,
  channel_attributed_leads: c.channel_attributed_leads,
  negotiating_plus_leads_from_cohort: c.serious_plus_leads_from_cohort,
  leads_per_100_item_listing_days: c.leads_per_100_item_listing_days,
  leads_per_100_channel_listing_days: c.leads_per_100_channel_listing_days,
  realized_side_evidence: { realized_deal_count: c.realized_deal_count, realized_item_count: c.realized_item_count },
});

const mapChannelSlice = (s: DemandChannelPeriodSlice) => ({
  channel_listing_days: s.channel_listing_days,
  distinct_listed_items: s.distinct_listed_items,
  channel_attributed_leads: s.channel_attributed_leads,
  negotiating_plus_attributed_leads_from_cohort: s.serious_plus_attributed_leads_from_cohort,
  high_intent_plus_attributed_leads_from_cohort: s.high_intent_attributed_leads_from_cohort,
  completed_leads_from_cohort: s.completed_leads_from_cohort,
  messages_from_attributed_cohort: { buyer: s.buyer_messages_from_attributed_lead_cohort, ours: s.our_messages_from_attributed_lead_cohort },
  leads_per_100_channel_listing_days: s.leads_per_100_channel_listing_days,
  last_lead_date: s.last_lead_date,
  realized_side_evidence: { realized_deal_count_by_recorded_channel: s.realized_deal_count_by_recorded_channel },
});

const mapWeeklyChannel = (c: DemandWeeklyChannelEntry) => ({
  channel_id: c.deal_channel_id,
  channel_name: c.channel_name,
  channel_listing_days: c.channel_listing_days,
  distinct_listed_items: c.distinct_listed_items,
  channel_attributed_leads: c.channel_attributed_leads,
  negotiating_plus_attributed_leads_from_cohort: c.serious_plus_attributed_leads_from_cohort,
  high_intent_plus_attributed_leads_from_cohort: c.high_intent_attributed_leads_from_cohort,
  leads_per_100_channel_listing_days: c.leads_per_100_channel_listing_days,
  last_lead_date: c.last_lead_date,
  realized_side_evidence: { realized_deal_count_by_recorded_channel: c.realized_deal_count_by_recorded_channel },
});

const mapWeek = (w: DemandWeeklyTrendEntry) => ({
  start_date: w.start_date,
  end_date: w.end_date,
  days: w.days,
  item_listing_days: w.item_listing_days,
  channel_listing_days: w.channel_listing_days,
  avg_listed_items: w.avg_listed_items,
  avg_channel_exposure: w.avg_channel_exposure,
  exposure_multiplier: w.exposure_multiplier,
  leads_started: w.leads_started,
  item_attributed_leads: w.item_attributed_leads,
  channel_attributed_leads: w.channel_attributed_leads,
  negotiating_plus_leads_from_cohort: w.serious_plus_leads_from_cohort,
  high_intent_plus_leads_from_cohort: w.high_intent_leads_from_cohort,
  leads_per_100_item_listing_days: w.leads_per_100_item_listing_days,
  leads_per_100_channel_listing_days: w.leads_per_100_channel_listing_days,
  realized_side_evidence: { realized_deal_count: w.realized_deal_count, realized_item_count: w.realized_item_count },
  channels: (w.channels ?? []).map(mapWeeklyChannel),
});

const mapItem = (i: DemandItemEntry) => ({
  item_id: i.item_id,
  item_display_name: i.item_display_name,
  brand_name: i.brand_name,
  category_name: i.category_name,
  type_name: i.type_name,
  purpose_name: i.purpose_name,
  current_active_channels: i.current_active_channels,
  item_listing_days_in_period: i.item_listing_days_in_period,
  channel_listing_days_in_period: i.channel_listing_days_in_period,
  leads_started_in_period: i.leads_started_in_period,
  item_attributed_leads_in_period: i.item_attributed_leads_in_period,
  channel_attributed_leads_in_period: i.channel_attributed_leads_in_period,
  negotiating_plus_leads_from_cohort: i.serious_plus_leads_from_cohort,
  high_intent_plus_leads_from_cohort: i.high_intent_leads_from_cohort,
  completed_leads_from_cohort: i.completed_leads_from_cohort,
  offers_from_cohort: { cash: i.cash_offer_lead_count, trade: i.trade_offer_lead_count, mixed: i.mixed_offer_lead_count },
  best_cash_offer_in_cohort: i.best_cash_offer_in_cohort,
  messages_from_cohort: { buyer: i.buyer_messages_from_cohort, ours: i.our_messages_from_cohort },
  last_lead_date: i.last_lead_date,
  current_listing_cycle_leads: i.current_listing_cycle_leads,
});

export async function getListingDemandForUser(client: SupabaseClient, args: ListingDemandArgs = {}, now: Date = new Date()) {
  const today = torontoLocalDate(now);
  const endDate = args.end_date ?? today;
  if (!DATE_RE.test(endDate) || !isRealDate(endDate)) throw new ListingDemandMcpError('end_date must be a real date in YYYY-MM-DD format.');
  if (endDate > today) throw new ListingDemandMcpError(`end_date cannot be in the future (today in America/Toronto is ${today}).`);
  const trendWeeks = (args.trend_weeks ?? DEFAULT_TREND_WEEKS) as TrendWeeks;
  if (!(TREND_WEEKS_OPTIONS as readonly number[]).includes(trendWeeks)) {
    throw new ListingDemandMcpError(`trend_weeks must be one of ${TREND_WEEKS_OPTIONS.join(', ')}.`);
  }
  const includeItems = args.include_items !== false;
  const startDate = addDays(endDate, -(LISTING_DEMAND_PERIOD_DAYS - 1));

  const { data, error } = await client.rpc('build_listing_demand_evidence_v1_1_for_current_user', {
    p_start_date: startDate,
    p_end_date: endDate,
    p_trend_weeks: trendWeeks,
  });
  if (error) throw new ListingDemandMcpError(`listing demand evidence: ${error.message}`);
  if (!isValidListingDemandEvidence(data)) throw new ListingDemandMcpError('listing demand evidence: unexpected shape');
  const ev = data;
  const items = ev.items.map(mapItem);

  return {
    metadata: {
      contract_version: LISTING_DEMAND_MCP_CONTRACT_VERSION,
      evidence_schema_version: ev.schema_version,
      builder: LISTING_DEMAND_BUILDER,
      generated_at: ev.generated_at,
      as_of: endDate,
      period: ev.period,
      comparison_period: ev.comparison_period,
      trend_weeks: ev.trend_window_weeks,
      timezone: 'America/Toronto (default end_date)',
    },
    semantics: LISTING_DEMAND_SEMANTICS,
    market: {
      current: mapPeriodMetrics(ev.summary.current),
      previous: mapPeriodMetrics(ev.summary.previous),
      change: mapChange(ev.summary.change as unknown as Record<string, DemandMetricChange>),
    },
    channels: ev.channels.map((c) => ({
      channel_id: c.deal_channel_id,
      channel_name: c.channel_name,
      current: mapChannelSlice(c.current),
      previous: mapChannelSlice(c.previous),
    })),
    items_summary: {
      currently_listed_item_count: items.length,
      with_item_attributed_leads_in_period: items.filter((i) => i.item_attributed_leads_in_period > 0).length,
      exposed_without_attributed_leads_in_period: items.filter((i) => i.item_attributed_leads_in_period === 0 && i.channel_listing_days_in_period > 0).length,
    },
    items: includeItems ? items : null,
    trend: ev.weekly_trend.map(mapWeek),
    data_quality: ev.data_quality,
    limitations: LISTING_DEMAND_LIMITATIONS,
  };
}
