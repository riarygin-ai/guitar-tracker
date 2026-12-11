// get_performance_patterns — the MCP read path for REALIZED (completed
// sale/trade) performance evidence. Historical only: never open inventory,
// never a recommendation.
//
// Reuse, never re-implementation:
//   - Pattern Discovery: evidence from _build_pattern_discovery_evidence_v2_13
//     (via the self-scoped pattern_discovery_evidence_v2_13_for_current_user,
//     20261210000000) run through the UNCHANGED engine runPatternDiscovery
//     (src/lib/analytics/patternDiscovery). Leave-one-out peer baselines,
//     sample-size / effect thresholds, confirmed-vs-hypothesis tiers, family
//     dedupe and global caps all stay inside the engine.
//   - Realized-performance Insights: the four target-user sections from
//     _build_performance_findings_evidence_v2_13 (byte-identical to
//     build_analytics_snapshot_v2_13's) run through the UNCHANGED
//     selectFindings. Only the seven realized-performance rules are kept; the
//     two open-inventory priority rules never run (no open-inventory evidence
//     is passed) — their action policy (recommended_action_code) stays
//     Coach-internal.
//
// On-demand, always: both SQL builders are chain-free (~20 ms + ~130 ms on a
// 150-item local fixture), so the tool reflects a sale/trade recorded a
// minute ago instead of the last weekly Coach run.
//
// Duplication guard (one vocabulary, no double reporting):
//   - patterns / hypotheses come ONLY from Pattern Discovery's novel families
//     (CATEGORY, TYPE_WITHIN_CATEGORY, BRAND_WITHIN_CATEGORY,
//     TYPE_ACQUISITION_VALUE_BAND, EXIT_METHOD) — the engine itself suppresses
//     its fixed families as EXISTING_FIXED_INSIGHT_FAMILY;
//   - performance_findings come ONLY from those fixed families (the Insights
//     rules own them), each labelled with the SAME Pattern Discovery family
//     code, so `family` filters both consistently;
//   - segments (opt-in) are raw per-segment medians for all 13 families —
//     the underlying evidence, not findings.
//
// Public contract hygiene: no Coach source ids (insight:*, pattern:*,
// hypothesis:*), no evidence_refs JSON paths, no headline/summary prose, no
// action codes.

import type { SupabaseClient } from '@supabase/supabase-js';
import { runPatternDiscovery } from './patternDiscovery';
import { FIXED_FAMILY_OWNERSHIP, NOVEL_FAMILIES } from './patternDiscovery/thresholds';
import type { EmergingHypothesis, MetricEffect, SelectedPattern } from './patternDiscovery/types';
import {
  selectFindings,
  INSIGHTS_ENGINE_VERSION,
  FINDINGS_SELECTOR_VERSION,
  SOURCE_ANALYTICS_VERSION as INSIGHTS_SOURCE_ANALYTICS_VERSION,
} from './insights/selectFindings';

export class PerformancePatternsServiceError extends Error {}

export const PERFORMANCE_PATTERNS_CONTRACT_VERSION = '1.0';
/** The analytics definition the evidence builders implement (both are v2.13-era builders). */
export const PERFORMANCE_EVIDENCE_ANALYTICS_VERSION = '2.13';

/** Canonical Pattern Discovery family codes (thresholds.ts) — the public `family` vocabulary. */
export const PERFORMANCE_PATTERN_FAMILIES: readonly string[] = [
  ...Array.from(FIXED_FAMILY_OWNERSHIP),
  ...Array.from(NOVEL_FAMILIES),
].sort();

/** The seven realized-performance Insights rules -> the Pattern Discovery family they cover. */
export const PERFORMANCE_FINDING_FAMILY: Record<string, string> = {
  STRONG_BALANCED_ACQUISITION_BAND: 'ACQUISITION_VALUE_BAND',
  STRONG_CATEGORY_ACQUISITION_BAND: 'CATEGORY_ACQUISITION_VALUE_BAND',
  ACQUISITION_METHOD_PERFORMANCE_PROFILE: 'ACQUISITION_METHOD',
  STRONG_DEAL_IN_TO_DEAL_OUT_JOURNEY: 'DEAL_IN_TO_DEAL_OUT_JOURNEY',
  STRONG_DEAL_OUT_CHANNEL: 'DEAL_OUT_CHANNEL',
  STRONG_DEAL_IN_CHANNEL: 'DEAL_IN_CHANNEL',
  STRONG_LISTING_PLATFORM: 'LISTING_PLATFORM',
};

export interface PerformancePatternsArgs {
  family?: string[];
  include_hypotheses?: boolean;
  include_segments?: boolean;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null);

const SEGMENT_LABEL_FIELDS: [string, string][] = [
  ['category_name', 'Category'],
  ['type_name', 'Type'],
  ['brand_name', 'Brand'],
  ['acquisition_value_band_label', 'Acquisition value band'],
  ['acquisition_method', 'Acquisition method'],
  ['exit_method', 'Exit method'],
  ['deal_in_channel_name', 'Deal-in channel'],
  ['deal_out_channel_name', 'Deal-out channel'],
  ['listing_channel_name', 'Listing platform'],
];

/** "Category: Guitars · Type: Electric" — built only from the segment's own names. */
export function segmentLabel(segment: unknown): string {
  const s = rec(segment);
  if (!s) return '';
  return SEGMENT_LABEL_FIELDS
    .filter(([k]) => s[k] !== undefined)
    .map(([k, label]) => `${label}: ${s[k] === null ? 'none' : String(s[k])}`)
    .join(' · ');
}

function projectMetricEffect(e: MetricEffect) {
  return {
    metric: e.metric_code,
    available: e.available,
    value: e.candidate_value,
    sample_size: e.candidate_sample_size,
    peer_baseline_median: e.peer_baseline_median,
    peer_segment_count: e.peer_eligible_segment_count,
    peer_minimum_sample_size: e.peer_minimum_sample_size,
    advantage: e.advantage_value,
    relative_advantage_percent: e.relative_advantage_percent,
    material: e.materiality,
    direction: e.direction,
    thresholds: e.thresholds_applied,
  };
}

function projectPattern(p: SelectedPattern | EmergingHypothesis, tier: 'confirmed' | 'hypothesis') {
  const out: Rec = {
    evidence_tier: tier,
    pattern_code: p.pattern_code,
    pattern_key: p.pattern_key,
    family: p.family_code,
    peer_group_key: p.peer_group_key,
    segment: p.segment,
    segment_label: segmentLabel(p.segment),
    pattern_type: p.pattern_type,
    direction: p.direction,
    confidence: p.evidence_confidence,
    realized_item_count: p.realized_item_count,
    distinct_exit_deal_count: p.distinct_exit_deal_count,
    metric_effects: p.metric_effects.map(projectMetricEffect),
    triggered_signals: p.triggered_signals,
    limitations: p.limitations,
  };
  if (tier === 'hypothesis') {
    const h = p as EmergingHypothesis;
    out.confirmation_needed = h.confirmation_needed;
    out.ineligibility_reasons = h.ineligibility_reasons;
  }
  return out;
}

/** One realized-performance Insights finding, minus Coach prose / source plumbing. */
export function projectFinding(f: Rec) {
  const code = String(f.finding_code);
  const out: Rec = {
    finding_code: code,
    family: PERFORMANCE_FINDING_FAMILY[code] ?? null,
    direction: f.direction ?? null,
    confidence: f.confidence ?? null,
    limitations: Array.isArray(f.limitations) ? f.limitations : [],
  };
  if (code === 'ACQUISITION_METHOD_PERFORMANCE_PROFILE') {
    out.profile_code = f.profile_code ?? null;
    out.eligible_exit_method_comparison_count = f.eligible_exit_method_comparison_count ?? null;
    out.comparisons = f.comparisons ?? [];
    return out;
  }
  out.segment = f.segment ?? null;
  out.segment_label = segmentLabel(f.segment);
  out.metrics = f.metrics ?? null;
  const baseline = rec(f.baseline);
  if (baseline) {
    const { type, ...values } = baseline;
    out.peer_baseline = { baseline_type: type ?? null, ...values };
  }
  out.triggered_rules = f.triggered_rules ?? [];
  const ru = rec(f.runner_up);
  if (ru) {
    out.runner_up = {
      segment: ru.segment ?? null,
      segment_label: segmentLabel(ru.segment),
      metrics: ru.metrics ?? null,
      triggered_rules: ru.triggered_rules ?? [],
      reason_not_selected: ru.reason_not_selected ?? null,
    };
  }
  const rel = rec(f.relationship);
  if (rel) out.relationship = { relationship: rel.relationship, related_finding_code: rel.related_finding_code };
  return out;
}

export async function getPerformancePatternsForUser(client: SupabaseClient, args: PerformancePatternsArgs = {}) {
  const includeHypotheses = args.include_hypotheses !== false;
  const includeSegments = args.include_segments === true;
  const families = args.family && args.family.length > 0 ? Array.from(new Set(args.family.map((f) => f.trim().toUpperCase()))) : null;
  if (families) {
    const unknown = families.filter((f) => !PERFORMANCE_PATTERN_FAMILIES.includes(f));
    if (unknown.length > 0) {
      throw new PerformancePatternsServiceError(`Unknown family: ${unknown.join(', ')}. Valid families: ${PERFORMANCE_PATTERN_FAMILIES.join(', ')}.`);
    }
  }
  const inFamily = (f: unknown) => families === null || families.includes(String(f));

  const [pdRes, pfRes] = await Promise.all([
    client.rpc('pattern_discovery_evidence_v2_13_for_current_user'),
    client.rpc('performance_findings_evidence_v2_13_for_current_user'),
  ]);
  if (pdRes.error) throw new PerformancePatternsServiceError(`pattern discovery evidence: ${pdRes.error.message}`);
  if (pfRes.error) throw new PerformancePatternsServiceError(`performance evidence: ${pfRes.error.message}`);
  const pf = rec(pfRes.data);
  if (!pf) throw new PerformancePatternsServiceError('performance evidence: unexpected shape');

  // Unchanged deterministic engines. Selection always runs on the FULL
  // population; `family` only filters what is returned (filtering first would
  // change leave-one-out baselines, dedupe and caps).
  const pd = runPatternDiscovery(pdRes.data);
  const insights = selectFindings({
    targetUserAcquisitionEvidence: pf.target_user_acquisition_evidence,
    targetUserInventorySegmentationEvidence: pf.target_user_inventory_segmentation_evidence,
    targetUserDealChannelEvidence: pf.target_user_deal_channel_evidence,
    targetUserListingChannelEvidence: pf.target_user_listing_channel_evidence,
    targetUserOpenInventoryEvidence: null,
  });

  const performanceFindings = (insights.selected_findings as unknown as Rec[])
    .filter((f) => String(f.finding_code) in PERFORMANCE_FINDING_FAMILY)
    .map(projectFinding)
    .filter((f) => inFamily(f.family));
  const foundCodes = new Set(performanceFindings.map((f) => f.finding_code));
  const findingCoverage = Object.entries(PERFORMANCE_FINDING_FAMILY)
    .filter(([, fam]) => inFamily(fam))
    .map(([code, fam]) => ({ finding_code: code, family: fam, status: foundCodes.has(code) ? 'finding' : 'no_qualifying_segment' }));

  const evidence = rec(pdRes.data);
  const result: Rec = {
    contract_version: PERFORMANCE_PATTERNS_CONTRACT_VERSION,
    generated_at: new Date().toISOString(),
    as_of: pd.generated_at,
    computation: 'on_demand',
    versions: {
      evidence_analytics_definition_version: PERFORMANCE_EVIDENCE_ANALYTICS_VERSION,
      pattern_discovery: { schema_version: pd.schema_version, engine_version: pd.engine_version, source_analytics_version: pd.source_analytics_version },
      insights: {
        insights_engine_version: INSIGHTS_ENGINE_VERSION,
        findings_selector_version: FINDINGS_SELECTOR_VERSION,
        // By the Insights convention this is the last Analytics version that
        // changed evidence the engine reads (2.12) — not the snapshot version.
        source_analytics_version: INSIGHTS_SOURCE_ANALYTICS_VERSION,
      },
    },
    scope: {
      population: 'REALIZED_ITEMS_ONLY — your completed sale/trade exits; open inventory is never analyzed here',
      purposes: 'All Purposes included (current Purpose, not Purpose at time of sale)',
      user_scope: 'Your own items only',
      family_filter: families,
    },
    status: pd.status,
    population_summary: evidence?.population_summary ?? null,
    patterns: pd.selected_patterns.filter((p) => inFamily(p.family_code)).map((p) => projectPattern(p, 'confirmed')),
    hypotheses: includeHypotheses
      ? pd.emerging_hypotheses.filter((p) => inFamily(p.family_code)).map((p) => projectPattern(p, 'hypothesis'))
      : null,
    selection_summary: pd.selection_summary,
    performance_findings: performanceFindings,
    performance_finding_coverage: findingCoverage,
    semantics: {
      patterns: 'Confirmed patterns from Pattern Discovery (novel families only). Leave-one-out peer baseline = median of the other eligible segments in the same peer group. Confirmed: >= 6 per metric and >= 2 peer segments (binary families: 1 peer if both n >= 10 and stronger). Material: profit >= CAD 250 and >= 20%/25% relative (1/2 dimensions); ROI +/- 10 pp; days on market 7-8 days and 20-30%.',
      hypotheses: 'PRELIMINARY: met only exploratory thresholds (>= 3 per metric, >= 1 peer). Not confirmed — needs confirmation_needed before treating as a pattern.',
      performance_findings: 'Deterministic Insights findings for the fixed families (acquisition band, category x band, acquisition method, deal-in, deal-out, deal-in->deal-out journey, listing platform). Each rule reports at most its top qualifying segment (+ runner-up). The six STRONG_* rules qualify a segment (after per-rule minimum sample sizes) with >= 2 material improvements over the leave-one-out peer median among profit (>= CAD 150 or >= 15% above the peer median), ROI (>= +5 pp), days on market (>= 7 days or >= 20% faster) and realization rate (>= +10 pp); ACQUISITION_METHOD_PERFORMANCE_PROFILE instead compares purchase vs trade acquisitions within each exit method. no_qualifying_segment = nothing met the rule, not "everything is weak".',
      segments: 'Opt-in raw per-segment realized medians for all families (the evidence under both).',
      confidence: 'insufficient <= 2, low 3-5, moderate 6-9, stronger >= 10 realized items.',
      not_a_recommendation: 'Historical association only. Never a statement about what to sell now or a prediction.',
      selection_note: 'Selection always runs over all families; the family filter only narrows the returned rows, so selection_summary describes the whole run.',
    },
    limitations: pd.limitations,
  };

  if (includeSegments) {
    const evalByKey = new Map(pd.candidate_evaluations.map((c) => [c.pattern_key, c]));
    const segs = Array.isArray(evidence?.candidate_segments) ? (evidence!.candidate_segments as Rec[]) : [];
    result.segments = segs
      .filter((s) => inFamily(s.family_code))
      .map((s) => {
        const ev = evalByKey.get(String(s.pattern_key));
        return {
          family: s.family_code,
          pattern_key: s.pattern_key,
          peer_group_key: s.peer_group_key,
          segment: s.segment,
          segment_label: segmentLabel(s.segment),
          realized_item_count: s.realized_item_count,
          distinct_exit_deal_count: s.distinct_exit_deal_count,
          profit_sample_size: s.profit_sample_size,
          roi_sample_size: s.roi_sample_size,
          dom_sample_size: s.dom_sample_size,
          median_net_profit: s.median_net_profit,
          median_roi: s.median_roi,
          median_days_on_market: s.median_days_on_market,
          invalid_dom_count: s.invalid_dom_count,
          missing_dom_count: s.missing_dom_count,
          historical_import_percent: s.historical_import_percent,
          confidence: s.confidence,
          evaluation_status: ev?.status ?? null,
          eligibility_failure_reasons: ev?.eligibility_failure_reasons ?? [],
          suppression_reasons: ev?.suppression_reasons ?? [],
          limitations: s.limitations,
        };
      });
  }
  return result;
}
