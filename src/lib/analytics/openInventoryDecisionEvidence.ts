// Open Inventory Decision Support (OIDS) -> public MCP contract.
//
// A PURE PROJECTION of the deterministic OIDS evidence that
// build_listing_evidence_v1_1(..., p_include_decision_evidence => true)
// returns as open_inventory_decision_evidence — itself
// _build_open_inventory_decision_evidence_v2_12: the v2.1 builder with the
// v2.2 Hybrid reason-code correction and the v2.12 Hybrid comparable-DOM
// codes applied (byte-identical to build_analytics_snapshot_v2_13's own
// target_user_open_inventory_evidence; see 20261210000000 and
// scripts/test-mcp-analytics-phase1.ts).
//
// Nothing here computes a metric. Every number is copied from the SQL
// evidence; this module only:
//   - renames/regroups fields into business terms,
//   - replaces raw internal cohort keys ("brand_id=8,type_id=1,band=...")
//     with the cohort's match level and the item's own brand/type/category/
//     band/Purpose names (a cohort is always matched on the item's OWN
//     attributes, so those names are exactly the cohort's scope),
//   - drops fields already present on the get_inventory_analysis item
//     (acquisition_value, estimated_net_upside, estimated_upside_percent,
//     reliable_ownership_age_days, purpose, brand/category/type).
//
// Deliberately NOT exposed (Coach-internal policy, not evidence):
// priority_profile / recommended_action_code from the Insights rules
// businessOpenInventoryPriority.ts and hybridPurposeReviewPriority.ts. OIDS
// itself (SQL) never produces an action — reason_codes are evidence flags.

export const DECISION_EVIDENCE_CONTRACT_VERSION = '1.0';
/** The OIDS semantics these numbers come from (v2.1 builder + v2.2 + v2.12 corrections). */
export const DECISION_EVIDENCE_SOURCE_ANALYTICS_VERSION = '2.12';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null);
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec).filter((r): r is Rec => r !== null) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export type PurposeBucket = 'business' | 'hybrid' | 'personal' | 'unclassified';

/** Cohort match levels, most specific first — the SQL's own fallback ladders. */
export const ECONOMIC_COHORT_LEVELS: Record<string, { order: number; description: string }> = {
  brand_type_band: { order: 1, description: 'Same brand, type and acquisition value band' },
  brand_band: { order: 2, description: 'Same brand and acquisition value band' },
  brand: { order: 3, description: 'Same brand' },
  category_band: { order: 4, description: 'Same category and acquisition value band' },
  category: { order: 5, description: 'Same category' },
  acquisition_value_band: { order: 6, description: 'Same acquisition value band' },
  all_inventory: { order: 7, description: 'All inventory' },
};
export const LIQUIDITY_COHORT_LEVELS: Record<string, { order: number; description: string; purpose_matched: boolean }> = {
  brand_type_band_purpose: { order: 1, description: 'Same brand, type, acquisition value band and Purpose', purpose_matched: true },
  brand_band_purpose: { order: 2, description: 'Same brand, acquisition value band and Purpose', purpose_matched: true },
  category_band_purpose: { order: 3, description: 'Same category, acquisition value band and Purpose', purpose_matched: true },
  purpose: { order: 4, description: 'Same Purpose', purpose_matched: true },
  brand_type_band_all_purposes: { order: 5, description: 'Same brand, type and acquisition value band (any Purpose)', purpose_matched: false },
  brand_band_all_purposes: { order: 6, description: 'Same brand and acquisition value band (any Purpose)', purpose_matched: false },
  category_band_all_purposes: { order: 7, description: 'Same category and acquisition value band (any Purpose)', purpose_matched: false },
  all_inventory: { order: 8, description: 'All inventory (any Purpose)', purpose_matched: false },
};

/** Cohort match: the ladder level + the item's own names it was matched on (level descriptions: capital_position.cohort_levels). */
export interface CohortScope {
  level: string;
  brand?: string | null;
  type?: string | null;
  category?: string | null;
  acquisition_value_band?: string | null;
  purpose?: string | null;
}

export interface EconomicCohort {
  match: CohortScope;
  cohort_item_count: number | null;
  realized_item_count: number | null;
  open_item_count: number | null;
  realization_rate_percent: number | null;
  median_net_profit: number | null;
  median_roi: number | null;
  confidence: string | null;
}

export interface LiquidityCohort {
  match: CohortScope;
  purpose_match: 'purpose_matched' | 'cross_purpose_fallback' | 'unavailable' | string | null;
  cohort_item_count: number | null;
  realized_item_count: number | null;
  open_item_count: number | null;
  dom_sample_size: number | null;
  median_days_on_market: number | null;
  p75_days_on_market: number | null;
  holding_sample_size: number | null;
  median_holding_days: number | null;
  confidence: string | null;
}

export interface DecisionEvidence {
  purpose_bucket: PurposeBucket;
  /** analytics_purpose_policy disposition (full policy per Purpose: capital_position.by_purpose). */
  disposition_mode: string | null;
  capital: {
    acquisition_value_band: string | null;
    open_capital_share_percent: number | null;
    purpose_open_capital_share_percent: number | null;
  };
  lifecycle: {
    /** OIDS listed_flag: the item has an active or ended listing record (first_listed_at set). NOT "currently listed". */
    has_listing_history: boolean | null;
    first_listed_at: string | null;
    /** Days since first listing (global lifecycle DOM); null when never listed. */
    current_days_on_market: number | null;
    /** Channels with any active/ended listing record (lifecycle view: Marketplace/Kijiji/Reverb). */
    listing_channels_ever: string[];
    is_historical_import: boolean | null;
  };
  comparable_evidence_available: boolean;
  economic_cohort: EconomicCohort | null;
  liquidity_cohort: LiquidityCohort | null;
  /** Deterministic OIDS evidence flags (v2.2/v2.12-corrected). Evidence, never an instruction. */
  reason_codes: string[];
  /** Hybrid items only: OIDS hybrid_purpose_review behavioral signals (evidence). */
  hybrid_review_signals?: string[];
  /** Personal items only: OIDS personal_inventory_control control codes (no sell-pressure codes exist for Personal). */
  personal_control_codes?: string[];
  /** Item-specific limitations only (OIDS vocabulary); portfolio-wide ones are in capital_position.limitations. */
  limitations: string[];
}

export interface PersonalItemCapitalEntry {
  item_id: number;
  item_display_name: string | null;
  acquisition_value: number | null;
  estimated_sold_value: number | null;
  estimated_net_upside: number | null;
  reliable_ownership_age_days: number | null;
  has_listing_history: boolean | null;
  listing_channels_ever: string[];
  /** Null when the item is itemized in listed_items (its decision_evidence is there — not repeated here). */
  decision_evidence: DecisionEvidence | null;
  decision_evidence_location: 'here' | 'listed_items';
}

export interface CapitalPosition {
  contract_version: string;
  source_analytics_version: string;
  scope_note: string;
  cohort_levels: { economic: typeof ECONOMIC_COHORT_LEVELS; liquidity: typeof LIQUIDITY_COHORT_LEVELS };
  population: Rec | null;
  by_purpose: Rec[];
  hybrid_review: { item_count: number; signal_counts: Record<string, number> };
  personal_inventory_control: {
    summary: Rec | null;
    items: PersonalItemCapitalEntry[];
  };
  limitations: string[];
}

export interface DecisionEvidenceProjection {
  byItemId: Map<number, DecisionEvidence>;
  capitalPosition: CapitalPosition;
}

export function purposeBucketOf(row: Rec): PurposeBucket {
  if (row.purpose_policy_status !== 'mapped') return 'unclassified';
  switch (row.current_purpose_name) {
    case 'Business': return 'business';
    case 'Hybrid': return 'hybrid';
    case 'Personal': return 'personal';
    default: return 'unclassified';
  }
}

function scopeFor(level: string | null, row: Rec, ladder: 'economic' | 'liquidity'): CohortScope {
  const lv = level ?? 'unknown';
  const scope: CohortScope = { level: lv };
  // The SQL matches every cohort on the item's OWN attributes, so the item's
  // names are exactly the cohort's scope.
  if (lv.startsWith('brand')) scope.brand = str(row.brand_name);
  if (lv.includes('type')) scope.type = str(row.type_name);
  if (lv.startsWith('category')) scope.category = str(row.category_name);
  if (lv.includes('band')) scope.acquisition_value_band = str(row.acquisition_value_band_label);
  if (ladder === 'liquidity' && (lv === 'purpose' || lv.endsWith('_purpose'))) scope.purpose = str(row.current_purpose_name);
  return scope;
}

function projectEconomicCohort(row: Rec): EconomicCohort | null {
  const c = rec(row.economic_cohort);
  if (!c) return null;
  return {
    match: scopeFor(str(c.cohort_scope), row, 'economic'),
    cohort_item_count: num(c.cohort_item_count),
    realized_item_count: num(c.realized_item_count),
    open_item_count: num(c.open_item_count),
    realization_rate_percent: num(c.realization_rate_percent),
    median_net_profit: num(c.median_net_profit),
    median_roi: num(c.median_roi),
    confidence: str(c.confidence),
  };
}

function projectLiquidityCohort(row: Rec): LiquidityCohort | null {
  const c = rec(row.liquidity_cohort);
  if (!c) return null;
  return {
    match: scopeFor(str(c.cohort_scope), row, 'liquidity'),
    purpose_match: str(row.liquidity_cohort_match),
    cohort_item_count: num(c.cohort_item_count),
    realized_item_count: num(c.realized_item_count),
    open_item_count: num(c.open_item_count),
    dom_sample_size: num(c.dom_sample_size),
    median_days_on_market: num(c.median_days_on_market),
    p75_days_on_market: num(c.p75_days_on_market),
    holding_sample_size: num(c.holding_sample_size),
    median_holding_days: num(c.median_holding_days),
    confidence: str(c.confidence),
  };
}

// Item-specific limitation codes reuse OIDS' own vocabulary (hybrid_purpose_
// review / personal_inventory_control rows), so the Set below de-duplicates.
const ITEM_LIMITATIONS = {
  ESTIMATE: 'ESTIMATED_VALUE_IS_USER_ESTIMATE',
  HISTORICAL: 'HISTORICAL_ACQUISITION_DATE_UNRELIABLE',
} as const;
/** Portfolio-wide limitations (once, in capital_position — not repeated per item). */
export const PORTFOLIO_LIMITATIONS = [
  'HAS_LISTING_HISTORY_IS_NOT_CURRENT_LISTING_STATE',
  'COMPARABLE_COHORTS_ARE_AGGREGATES_OF_ALL_APP_USERS_REALIZED_ITEMS',
  'CURRENT_PURPOSE_IS_NOT_HISTORICAL_PURPOSE',
  'EVIDENCE_ONLY_NO_RECOMMENDATIONS',
] as const;

export function projectItemDecisionEvidence(
  row: Rec,
  extras: { hybridSignals?: string[]; personalControlCodes?: string[]; hybridLimitations?: string[]; personalLimitations?: string[] } = {},
): DecisionEvidence {
  const bucket = purposeBucketOf(row);
  const limitations = new Set<string>();
  if (row.estimated_sold_value != null) limitations.add(ITEM_LIMITATIONS.ESTIMATE);
  if (bool(row.is_historical_import)) limitations.add(ITEM_LIMITATIONS.HISTORICAL);
  for (const l of extras.hybridLimitations ?? []) limitations.add(l);
  for (const l of extras.personalLimitations ?? []) limitations.add(l);

  const out: DecisionEvidence = {
    purpose_bucket: bucket,
    disposition_mode: str(row.disposition_mode),
    capital: {
      acquisition_value_band: str(row.acquisition_value_band_label),
      open_capital_share_percent: num(row.open_capital_share_percent),
      purpose_open_capital_share_percent: num(row.purpose_open_capital_share_percent),
    },
    lifecycle: {
      has_listing_history: bool(row.listed_flag),
      first_listed_at: str(row.first_listed_at),
      current_days_on_market: num(row.current_dom_days),
      listing_channels_ever: strs(row.listing_channel_names),
      is_historical_import: bool(row.is_historical_import),
    },
    comparable_evidence_available: row.comparable_evidence_available === true,
    economic_cohort: projectEconomicCohort(row),
    liquidity_cohort: projectLiquidityCohort(row),
    reason_codes: strs(row.reason_codes),
    limitations: Array.from(limitations),
  };
  if (bucket === 'hybrid') out.hybrid_review_signals = extras.hybridSignals ?? [];
  if (bucket === 'personal') out.personal_control_codes = extras.personalControlCodes ?? [];
  return out;
}

/** OIDS population_summary with listed/unlisted renamed to their real meaning (listing history, not current state). */
function renamePopulation(p: Rec): Rec {
  const { listed_open_item_count, unlisted_open_item_count, ...rest } = p;
  return { ...rest, listing_history_open_item_count: num(listed_open_item_count), no_listing_history_open_item_count: num(unlisted_open_item_count) };
}

/**
 * Project the full OIDS object (open_inventory_decision_evidence) into
 * per-item decision_evidence + the portfolio-level capital_position.
 * Returns null when the input is not a recognisable OIDS object.
 */
export function projectOpenInventoryDecisionEvidence(
  oids: unknown,
  options: { itemizedItemIds?: Set<number> } = {},
): DecisionEvidenceProjection | null {
  const ev = rec(oids);
  if (!ev || !Array.isArray(ev.item_decision_evidence)) return null;

  const hybridById = new Map<number, Rec>();
  for (const h of arr(ev.hybrid_purpose_review)) { const id = num(h.item_id); if (id !== null) hybridById.set(id, h); }
  const personalCtl = rec(ev.personal_inventory_control);
  const personalById = new Map<number, Rec>();
  for (const p of arr(personalCtl?.personal_item_control)) { const id = num(p.item_id); if (id !== null) personalById.set(id, p); }

  const rows = arr(ev.item_decision_evidence);
  const byItemId = new Map<number, DecisionEvidence>();
  const rowById = new Map<number, Rec>();
  for (const row of rows) {
    const id = num(row.item_id);
    if (id === null) continue;
    rowById.set(id, row);
    const h = hybridById.get(id);
    const p = personalById.get(id);
    byItemId.set(id, projectItemDecisionEvidence(row, {
      hybridSignals: h ? strs(h.behavioral_signals) : undefined,
      hybridLimitations: h ? strs(h.limitations) : undefined,
      personalControlCodes: p ? strs(p.control_reason_codes) : undefined,
      personalLimitations: p ? strs(p.limitations) : undefined,
    }));
  }

  const signalCounts: Record<string, number> = {};
  for (const h of Array.from(hybridById.values())) for (const s of strs(h.behavioral_signals)) signalCounts[s] = (signalCounts[s] ?? 0) + 1;

  const personalItems: PersonalItemCapitalEntry[] = arr(personalCtl?.personal_item_control).map((p) => {
    const id = num(p.item_id) as number;
    const row = rowById.get(id);
    return {
      item_id: id,
      item_display_name: str(p.item_display_name),
      acquisition_value: num(p.acquisition_value),
      estimated_sold_value: num(p.estimated_sold_value),
      estimated_net_upside: num(p.estimated_net_upside),
      reliable_ownership_age_days: num(p.ownership_age_days),
      has_listing_history: bool(p.listed_flag),
      listing_channels_ever: strs(p.listing_channel_names),
      decision_evidence: options.itemizedItemIds?.has(id) ? null : (row ? byItemId.get(id) ?? null : null),
      decision_evidence_location: options.itemizedItemIds?.has(id) ? 'listed_items' : 'here',
    };
  });

  const population = arr(ev.population_summary)[0] ?? null;
  const byPurpose = arr(ev.purpose_position_summary).map((b) => ({
    purpose: str(b.current_purpose_name),
    purpose_policy_status: str(b.purpose_policy_status),
    disposition_mode: str(b.disposition_mode),
    active_realization_flag: bool(b.active_realization_flag),
    expected_holding_policy: str(b.expected_holding_policy),
    open_item_count: num(b.open_item_count),
    listing_history_item_count: num(b.listed_item_count),
    no_listing_history_item_count: num(b.unlisted_item_count),
    open_acquisition_capital: num(b.open_acquisition_capital),
    open_capital_percent: num(b.open_capital_percent),
    estimated_upside_available_count: num(b.estimated_upside_available_count),
    estimated_net_upside: num(b.estimated_net_upside),
    reliable_ownership_age_item_count: num(b.reliable_ownership_age_item_count),
    unreliable_ownership_age_item_count: num(b.unreliable_ownership_age_item_count),
    median_ownership_age_days: num(b.median_ownership_age_days),
    items_ownership_age_60_plus: num(b.items_ownership_age_60_plus),
    items_ownership_age_120_plus: num(b.items_ownership_age_120_plus),
  }));

  return {
    byItemId,
    capitalPosition: {
      contract_version: DECISION_EVIDENCE_CONTRACT_VERSION,
      source_analytics_version: DECISION_EVIDENCE_SOURCE_ANALYTICS_VERSION,
      scope_note:
        'Always the WHOLE open portfolio (every Purpose, listed or not), regardless of get_inventory_analysis filters. ' +
        '"listing history" counts mean an active or ended listing record exists, not that the item is listed today.',
      cohort_levels: { economic: ECONOMIC_COHORT_LEVELS, liquidity: LIQUIDITY_COHORT_LEVELS },
      population: population ? renamePopulation(population) : null,
      by_purpose: byPurpose,
      hybrid_review: { item_count: hybridById.size, signal_counts: signalCounts },
      personal_inventory_control: {
        summary: arr(personalCtl?.personal_position_summary)[0] ?? null,
        items: personalItems,
      },
      limitations: Array.from(new Set([...strs(ev.module_limitations), ...PORTFOLIO_LIMITATIONS])),
    },
  };
}
