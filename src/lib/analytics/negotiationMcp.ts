// get_negotiation_analytics — MCP read path for what happens AFTER a lead
// enters the negotiation pipeline, plus genuine lead -> deal linkage.
//
// Reuse, never a second engine:
//   - buildNegotiationAnalytics (negotiationAnalytics.ts) computes coverage,
//     funnel, outcomes, offer-type / channel segments, rounds, counters,
//     counter-size buckets, ask context and period comparison — unchanged.
//     Inputs come from loadNegotiationAnalyticsInputsForCurrentUser (the
//     same five bulk reads the Coach uses, through the caller's RLS-scoped
//     client — no user id anywhere).
//   - computeLinkedDealMetrics (advice/linkedDealAnalytics.ts) computes
//     linkage coverage / linked deal rates / first-contact -> deal days —
//     unchanged, called with a peak_stage Negotiating+ predicate (the Coach
//     default reads legacy lead_quality; the Coach call is untouched).
// This module only: selects the cohort (dates / channel / offer type — input
// filters, the engine runs as-is on the result), verifies each deal_id
// against the caller's OWN deals, counts pipeline entry by peak_stage, and
// packages the public contract. Coach strings, source ids, prompt text and
// the per-counter drill-down rows (lead/item ids) are not exposed.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildNegotiationAnalytics,
  loadNegotiationAnalyticsInputsForCurrentUser,
  leadChannel,
  negotiationOfferType,
  rate,
  NEGOTIATION_ANALYTICS_VERSION,
  STRENGTH_MIN_SAMPLE,
  MATERIAL_DIFFERENCE_PP,
  COUNTER_SIZE_BUCKETS,
  type NegotiationAnalyticsInputs,
  type NegotiationAnalyticsResult,
  type NegotiationPeriod,
} from './negotiationAnalytics';
import {
  computeLinkedDealMetrics,
  LINKED_DEAL_ANALYTICS_VERSION,
  LINKED_DEAL_ANALYTICS_LIMITATIONS,
  type LinkedDealLeadInput,
  type LinkedDealMetrics,
} from './advice/linkedDealAnalytics';
import { monthPeriods } from './advice/negotiationContext';
import { torontoLocalDate } from './automation/torontoSchedule';
import { LEAD_CHANNELS, LEAD_STAGES, NEGOTIATING_PLUS_STAGES, HIGH_INTENT_PLUS_STAGES, type LeadChannel } from '@/lib/leads/semantics';

export class NegotiationMcpError extends Error {}

export const NEGOTIATION_MCP_CONTRACT_VERSION = '1.0';
export const NEGOTIATION_MCP_OFFER_TYPES = ['CASH', 'TRADE', 'MIXED'] as const;
export type NegotiationMcpOfferType = (typeof NEGOTIATION_MCP_OFFER_TYPES)[number];

export interface NegotiationAnalyticsArgs {
  from_date?: string;
  to_date?: string;
  channel?: string[];
  offer_type?: NegotiationMcpOfferType[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NEG_PLUS = new Set<string>(NEGOTIATING_PLUS_STAGES);
const HI_PLUS = new Set<string>(HIGH_INTENT_PLUS_STAGES);

function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}
function isRealDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
}
function lastDayOfMonth(date: string): string {
  const [y, m] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

const PAGE = 1000;
async function selectAll(query: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>, label: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1);
    if (error) throw new NegotiationMcpError(`${label}: ${error.message}`);
    out.push(...((data ?? []) as Record<string, unknown>[]));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

/** The public shape of one negotiation analysis (engine result minus Coach-irrelevant drill-down rows). */
function publicAnalysis(r: NegotiationAnalyticsResult) {
  return {
    period: r.period,
    coverage: r.coverage,
    funnel: r.funnel,
    outcomes: r.outcomes,
    by_offer_type: r.by_offer_type,
    by_channel: r.by_channel,
    rounds: r.rounds,
    counter_behavior: r.counter_behavior,
    counter_size: r.counter_size_buckets,
    ask_context: r.ask_context,
  };
}

interface LinkedLead extends LinkedDealLeadInput { peak_stage: string | null; channel: LeadChannel; verified: boolean; raw_deal_id: number | null }

function linkedBlock(leads: LinkedLead[], dealDateById: Map<number, string>) {
  const m: LinkedDealMetrics = computeLinkedDealMetrics(leads, dealDateById, { isNegotiatingPlus: (l) => NEG_PLUS.has(l.peak_stage ?? '') });
  const timingSample = leads.filter((l) => l.deal_id !== null && l.first_contact_at && dealDateById.has(l.deal_id)).length;
  return {
    coverage: {
      total_leads: m.total_leads,
      completed_leads: m.completed_leads,
      completed_leads_with_deal_id: m.completed_leads_with_deal_id,
      completed_leads_without_deal_id: m.completed_leads - m.completed_leads_with_deal_id,
      deal_linkage_coverage_pct: m.completed_link_coverage_pct,
      linked_leads: m.linked_leads,
      distinct_linked_deals: m.distinct_linked_deals,
      deal_links_not_verified: leads.filter((l) => l.raw_deal_id !== null && !l.verified).length,
    },
    linked_deal_rate: rate(m.linked_leads, m.total_leads),
    negotiating_plus_linked_deal_rate: rate(m.serious_plus_leads_with_deal_id, m.serious_plus_lead_count),
    offer_lead_linked_deal_rate: rate(m.offer_leads_with_deal_id, m.offer_lead_count),
    first_contact_to_linked_deal: { median_days: m.median_days_first_contact_to_deal_date, sample_size: timingSample },
  };
}

export async function getNegotiationAnalyticsForUser(client: SupabaseClient, args: NegotiationAnalyticsArgs = {}, now: Date = new Date()) {
  const today = torontoLocalDate(now);

  // ── Window ────────────────────────────────────────────────────────────
  if (args.to_date && !args.from_date) throw new NegotiationMcpError('to_date requires from_date.');
  let period: NegotiationPeriod | null = null;
  let comparisonPeriod: NegotiationPeriod | null = null;
  let periodPartial = false;
  if (args.from_date) {
    const from = args.from_date;
    let to = args.to_date ?? today;
    if (!isRealDate(from) || !isRealDate(to)) throw new NegotiationMcpError('from_date / to_date must be real dates in YYYY-MM-DD format.');
    if (from > today) throw new NegotiationMcpError(`from_date cannot be in the future (today in America/Toronto is ${today}).`);
    if (to > today) to = today;
    if (from > to) throw new NegotiationMcpError('from_date must be on or before to_date.');
    const days = daysInclusive(from, to);
    period = { start_date: from, end_date: to, label: `${from}..${to}` };
    const prevEnd = addDays(from, -1);
    comparisonPeriod = { start_date: addDays(prevEnd, -(days - 1)), end_date: prevEnd, label: `${addDays(prevEnd, -(days - 1))}..${prevEnd}` };
    periodPartial = to === today;
  }

  // ── Filters (validated, applied to the LEAD cohort; the engine runs unchanged) ──
  const channelFilter = args.channel && args.channel.length > 0 ? args.channel.map((c) => c.trim().toLowerCase()) : null;
  if (channelFilter) {
    const known = new Map(LEAD_CHANNELS.map((c) => [c.toLowerCase(), c]));
    known.set('regular buyer / seller', 'Regular Buyer/Seller');
    const unknown = channelFilter.filter((c) => !known.has(c));
    if (unknown.length) throw new NegotiationMcpError(`Unknown channel: ${unknown.join(', ')}. Valid: ${LEAD_CHANNELS.join(', ')}.`);
  }
  const channelSet = channelFilter
    ? new Set(channelFilter.map((c) => (c === 'regular buyer / seller' ? 'regular buyer/seller' : c)))
    : null;
  const offerSet = args.offer_type && args.offer_type.length > 0 ? new Set<string>(args.offer_type) : null;

  // ── Load (RLS-scoped, five bulk reads + lead linkage + own deals) ─────
  const [inputs, linkRows, dealRows] = await Promise.all([
    loadNegotiationAnalyticsInputsForCurrentUser(client),
    selectAll((f, t) => client.from('item_leads').select('id, deal_id, lead_quality').order('id').range(f, t), 'item_leads'),
    selectAll((f, t) => client.from('deals').select('id, deal_date').order('id').range(f, t), 'deals'),
  ]);
  const channelOf = (dealChannelId: number | null) => leadChannel(dealChannelId, inputs.channelNameById);
  const leads = inputs.leads.filter((l) =>
    (!channelSet || channelSet.has(channelOf(l.deal_channel_id).toLowerCase()))
    && (!offerSet || offerSet.has(l.offer_type)));
  const filtered: NegotiationAnalyticsInputs = { ...inputs, leads };

  // ── Negotiation engine ────────────────────────────────────────────────
  let main: NegotiationAnalyticsResult;
  let comparison: NegotiationAnalyticsResult['comparison'];
  let comparisonBasis: string;
  let comparisonPartial: boolean;
  if (period) {
    main = buildNegotiationAnalytics(filtered, { period, comparisonPeriod });
    comparison = main.comparison;
    comparisonBasis = 'The requested window vs the immediately preceding window of equal length (first_contact_at cohorts).';
    comparisonPartial = periodPartial;
  } else {
    main = buildNegotiationAnalytics(filtered, {});
    const { current, previous } = monthPeriods(today);
    comparison = buildNegotiationAnalytics(filtered, { period: current, comparisonPeriod: previous }).comparison;
    comparisonBasis = 'Current calendar month to date vs the previous full month (first_contact_at cohorts) — the same month comparison the Business Coach uses.';
    comparisonPartial = current.end_date < lastDayOfMonth(today);
  }

  // ── Cohort (same cohort rule as the engine) ───────────────────────────
  const inCohort = (d: string | null) => !period || (d != null && d >= period.start_date && d <= period.end_date);
  const cohort = leads.filter((l) => inCohort(l.first_contact_at));

  const stageCounts: Record<string, number> = Object.fromEntries([...LEAD_STAGES, 'UNKNOWN'].map((s) => [s, 0]));
  for (const l of cohort) stageCounts[l.peak_stage && (LEAD_STAGES as readonly string[]).includes(l.peak_stage) ? l.peak_stage : 'UNKNOWN']++;
  const tally = (vals: (string | null)[]) => vals.reduce<Record<string, number>>((acc, v) => { const k = v ?? 'NONE'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});

  // ── Linked deals (verified against the caller's own deals) ────────────
  const dealDateById = new Map(dealRows.map((d) => [Number(d.id), String(d.deal_date)]));
  const linkById = new Map(linkRows.map((r) => [Number(r.id), r]));
  const linkedLeads: LinkedLead[] = cohort.map((l) => {
    const row = linkById.get(l.id);
    const rawDealId = row?.deal_id == null ? null : Number(row.deal_id);
    const verified = rawDealId !== null && dealDateById.has(rawDealId);
    return {
      status: l.status,
      lead_quality: String(row?.lead_quality ?? ''),
      offer_type: l.offer_type,
      deal_id: verified ? rawDealId : null,
      deal_channel_id: l.deal_channel_id,
      first_contact_at: l.first_contact_at,
      peak_stage: l.peak_stage,
      channel: channelOf(l.deal_channel_id),
      verified,
      raw_deal_id: rawDealId,
    };
  });

  const result = {
    metadata: {
      contract_version: NEGOTIATION_MCP_CONTRACT_VERSION,
      generated_at: new Date().toISOString(),
      as_of: today,
      negotiation_analytics_version: NEGOTIATION_ANALYTICS_VERSION,
      linked_deal_analytics_version: LINKED_DEAL_ANALYTICS_VERSION,
      effective_period: period
        ? { mode: 'window', start_date: period.start_date, end_date: period.end_date, is_partial: periodPartial, cohort_rule: main.period.cohort_rule }
        : { mode: 'lifetime', start_date: null, end_date: null, is_partial: false, cohort_rule: main.period.cohort_rule },
      filters_applied: { channel: args.channel ?? null, offer_type: args.offer_type ?? null },
      thresholds: {
        evidence_strength: { insufficient: `< ${STRENGTH_MIN_SAMPLE.low}`, low: `${STRENGTH_MIN_SAMPLE.low}-${STRENGTH_MIN_SAMPLE.moderate - 1}`, moderate: `${STRENGTH_MIN_SAMPLE.moderate}-${STRENGTH_MIN_SAMPLE.stronger - 1}`, stronger: `>= ${STRENGTH_MIN_SAMPLE.stronger}` },
        material_difference_pp: MATERIAL_DIFFERENCE_PP,
        counter_size_buckets: COUNTER_SIZE_BUCKETS,
      },
    },
    semantics: {
      stages: 'peak_stage = highest stage EVER reached: INQUIRY < ENGAGED < NEGOTIATING < HIGH_INTENT < CONVERTED. It is never lowered by a later status (a GHOSTED lead that once negotiated is still Negotiating+), and it is never inferred from message counts or offer attractiveness.',
      negotiating_plus: 'NEGOTIATING + HIGH_INTENT + CONVERTED (a concrete economic proposal existed). This is the negotiation population for funnel/outcomes/segments/rounds/counters.',
      high_intent_plus: 'HIGH_INTENT + CONVERTED.',
      status_vs_stage: 'outcomes use the lead\'s CURRENT lifecycle status (OPEN, AGREED, COMPLETED, FAILED_AFTER_AGREEMENT, DECLINED_BY_ME, DECLINED_BY_THEM, GHOSTED, CLOSED); the funnel uses peak_stage. They are different questions.',
      offer_type: 'by_offer_type uses the lead\'s normalized structured offer shape (item_leads.offer_type): CASH / TRADE / MIXED; UNKNOWN = negotiating lead with no structured offer recorded.',
      channel: 'Canonical lead channel (Marketplace, Kijiji, Reverb, Regular Buyer/Seller, Other — no channel counts as Other). This is what happened after leads entered the pipeline; it is NOT exposure-normalized demand (use get_listing_demand for that).',
      rounds: main.rounds.definition,
      counters: main.counter_behavior.definition,
      counter_size: main.counter_size_buckets.definition,
      ask_context: main.ask_context.definition,
      linked_deals: 'Linkage = item_leads.deal_id pointing to one of YOUR deals (verified). linked_deal_rate = linked leads / all leads in the cohort; negotiating_plus_linked_deal_rate and offer_lead_linked_deal_rate use those sub-populations as denominators. Always read deal_linkage_coverage_pct (completed leads that carry a deal_id) first: a low coverage means incomplete linkage, not failed deals. No rate here is computed from unlinked aggregate deal counts.',
      association_only: 'Descriptive history: associations between offer type, channel, counters or value gaps and outcomes are not causes, and no rate is a probability for a future negotiation.',
      not_recommendations: 'Evidence only — no recommended counter, response, price or item.',
    },
    pipeline_entry: {
      description: 'Every lead in the cohort by highest stage reached (peak_stage). UNKNOWN = no normalized stage (not yet backfilled).',
      total_leads: cohort.length,
      by_peak_stage: stageCounts,
      reached_negotiating_plus: rate(cohort.filter((l) => NEG_PLUS.has(l.peak_stage ?? '')).length, cohort.length),
      reached_high_intent_plus: rate(cohort.filter((l) => HI_PLUS.has(l.peak_stage ?? '')).length, cohort.length),
      by_current_status: tally(cohort.map((l) => l.status)),
    },
    data_coverage: {
      total_leads: cohort.length,
      by_origin: tally(cohort.map((l) => l.origin)),
      by_peak_stage_source: tally(cohort.map((l) => l.peak_stage_source)),
      leads_with_structured_offer: cohort.filter((l) => l.offer_type !== 'NONE').length,
      negotiating_plus_leads: main.coverage.negotiating_plus_leads,
      negotiating_plus_with_complete_event_history: main.coverage.event_sequence_eligible_leads,
      negotiating_plus_legacy_snapshot_only: main.coverage.event_sequence_ineligible_leads,
      leads_without_first_contact_date: main.coverage.leads_without_first_contact_date,
      note: 'Legacy (Sheet-imported) leads count in pipeline entry, funnel, outcomes, offer-type and channel metrics; only leads with complete event history contribute rounds and counters. Nothing is manufactured for legacy leads.',
    },
    ...publicAnalysis(main),
    period_comparison: comparison
      ? { basis: comparisonBasis, current_period_is_partial: comparisonPartial, ...comparison }
      : null,
    linked_deal_evidence: {
      ...linkedBlock(linkedLeads, dealDateById),
      by_channel: LEAD_CHANNELS.map((c) => ({ channel: c, ...linkedBlock(linkedLeads.filter((l) => l.channel === c), dealDateById) }))
        .filter((c) => c.coverage.total_leads > 0),
      by_offer_type: (['CASH', 'TRADE', 'MIXED', 'NONE'] as const).map((t) => ({ offer_type: t, ...linkedBlock(linkedLeads.filter((l) => (t === 'NONE' ? negotiationOfferType(l.offer_type) === 'UNKNOWN' : l.offer_type === t)), dealDateById) }))
        .filter((c) => c.coverage.total_leads > 0),
    },
    limitations: [
      ...main.limitations,
      ...LINKED_DEAL_ANALYTICS_LIMITATIONS,
      'Filters (channel, offer_type) select the lead cohort before the unchanged engine runs; counts outside the filter are excluded from every block.',
      ...(comparisonPartial ? ['The current comparison period is partial (to date): recent leads may still progress, so compare resolved-only rates and mind still_open_count.'] : []),
    ],
  };
  return result;
}
