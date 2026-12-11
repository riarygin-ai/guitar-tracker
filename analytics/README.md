# analytics/

This folder holds **experimental analytical queries**, not production dashboard
metrics or proven business rules.

## What this is

Read-only SQL exploring questions against the `analytics_item_lifecycle` view
(see `supabase/migrations/20260723000000_analytics_item_lifecycle.sql`). Files
here are analysis notebooks in SQL form — a way to ask a business question,
look at the numbers, and record the caveats, before anything gets built on top
of them.

## What this is not

- Not a source of truth. Nothing here has been reviewed enough to drive
  pricing, buying, or listing decisions on its own.
- Not wired into the app. No UI, API route, RPC, or AI integration reads from
  these files. They are run manually (SQL Editor / `psql`) against the
  database.
- Not a migration. Files here create no database objects — they only `SELECT`
  from existing views.

## Files

Reusable numbered analysis sequence, under `analytics/sql/`:

- `sql/01_acquisition_value_band_performance.sql` — profit/ROI/DOM/holding
  performance grouped by Acquisition Value Band, plus category, user, and
  acquisition-method robustness checks.
- `sql/02_acquisition_to_exit_analysis.sql` — value movement from
  acquisition_value to exit_value: Acquisition Value Band performance,
  the Acquisition Value Band → Exit Value Band transition matrix, and
  acquisition-method × exit-method breakdowns, including Purchase Price
  Band and Sale Price Band sections. Does not compute holding time — see
  its own header and `analytics/SEMANTIC_CONTRACT.md`.
- `sql/03_brand_performance.sql` — the same profit/ROI/DOM/holding
  methodology as file 01, grouped by brand instead of acquisition value.
- `sql/04_deal_in_channel_performance.sql` — Channel Analytics module 1:
  which contact-source channel (Marketplace/Kijiji/Reverb/Regular Buyer /
  Seller) a Business item entered inventory through, and how items sourced
  through each channel perform. See `analytics/SEMANTIC_CONTRACT.md`
  section 15 for the full Deal In Channel definition. Category/Type
  Performance, Open Inventory Decision Support, and every Channel
  Analytics module besides Deal Out Channel, Channel Journey, and Listing
  Channel Exposure (below) are explicitly out of scope for this file.
- `sql/05_deal_out_channel_performance.sql` — Channel Analytics module 2:
  which contact-source channel a Business item LEFT inventory through
  (cash sale or trade), and how cash-sale and trade exits perform per
  channel. See `analytics/SEMANTIC_CONTRACT.md` section 16 for the full
  Deal Out Channel definition. Every Channel Analytics module besides
  Channel Journey and Listing Channel Exposure (below) is explicitly out of
  scope for this file.
- `sql/06_channel_journey.sql` — Channel Analytics module 3A: how Business
  items move from their Deal In contact-source channel to their Deal Out
  contact-source channel — the deal-in → deal-out matrix, same-channel vs.
  different-channel path evidence, and paths by acquisition/exit method.
  See `analytics/SEMANTIC_CONTRACT.md` section 17 for the full Channel
  Journey definition, including why same-channel-exit percentages are
  descriptive path evidence, never a conversion rate. Listing Channel
  Exposure (below) is the only other Channel Analytics module in scope
  alongside this file; every other module is explicitly out of scope.
- `sql/07_listing_channel_exposure.sql` — Channel Analytics module 3B:
  where Business items were ADVERTISED (read directly from
  `item_listings`, never inferred from Deal In/Deal Out Channel), how
  often items were cross-listed, which listing platforms were associated
  with realized exits, and which open inventory remains listed,
  cross-listed, or not listed. See `analytics/SEMANTIC_CONTRACT.md`
  section 18 for the full Listing Channel Exposure definition, including
  the `item_listings` active-state schema findings and the canonical
  item/channel exposure dedup logic. Category/Type Performance (below) is
  the only other module in scope alongside this file; every other module —
  Open Inventory Decision Support, listing conversion, current listing
  recommendations, AI interpretation, recommendations/rankings — is
  explicitly out of scope.
- `sql/08_category_type_performance.sql` — which item Categories and Types
  (within their Category) perform best, how results vary by Acquisition
  Value Band, and where open inventory capital is concentrated by
  Category/Type. NOT a Channel Analytics module — groups by
  `category_id`/`type_id` instead of any Deal In/Deal Out/Listing channel.
  See `analytics/SEMANTIC_CONTRACT.md` section 19 for the full definition,
  including why `confidence` here is tiered from the REALIZED sample
  (unlike the Channel Analytics modules, which tier from the whole group).
  Capital & Liquidity (below) is the only other module in scope alongside
  this file; Open Inventory Decision Support, AI interpretation,
  recommendations/rankings, and Business Coach are explicitly out of scope
  for this file.
- `sql/09_capital_liquidity.sql` — how much acquisition capital is tied up
  in open Business inventory, how much is listed vs. unlisted, how old the
  open capital is, which Acquisition Value Bands/acquisition methods hold
  the most open capital, and how efficiently realized inventory has turned
  acquisition capital into profit. Reports CAPITAL (`acquisition_value`
  assigned to inventory), never a user's `cash_flow` ledger/cash-balance.
  See `analytics/SEMANTIC_CONTRACT.md` section 20 for the full definition,
  including the mutually-exclusive open-capital age buckets and why
  `profit_to_acquisition_capital_percent` is never interchangeable with
  `median_roi`. Open Inventory Decision Support (below) is the only other
  module in scope alongside this file; item-level recommendations, recent
  trends, AI recommendations, Business Coach, and cash-balance analysis are
  explicitly out of scope for this file.
- `sql/10_open_inventory_decision_support.sql` — transparent, item-level
  evidence for the CURRENT user's own open Business inventory (capital
  exposure, comparable-cohort DOM/profit/ROI, ownership age, estimated
  upside, within-brand comparison) meant to help a later Business Coach,
  never a final answer itself. Produces NO score, priority_score,
  recommended_action, or AI-generated prose — only a deterministic
  `reason_codes` evidence-flag array. The first module to expose item-level
  identity, via a NEW top-level snapshot section
  (`target_user_evidence.open_inventory_decision_support`), always
  restricted to the calling user's own items. See
  `analytics/SEMANTIC_CONTRACT.md` section 21 for the full definition,
  including the comparable-cohort specificity hierarchy and the model-field
  reliability decision. AI-generated recommendations, Business Coach,
  recent trends, cash-balance logic, automatic repricing, notifications,
  and UI redesign are explicitly out of scope for this file.

One-off scripts (not part of the reusable numbered sequence), under
`analytics/audits/`:

- `audits/historical_import_audit.sql` — one-off, read-only audit of
  Historical Import deal/item edge cases, predates the numbered Phase 1
  analysis sequence above. Moved out of `sql/` because it previously
  shared the `02_` prefix with `02_acquisition_to_exit_analysis.sql`; that
  collision is now resolved by directory, not by number.

## Persistence: analytics_runs (Phase 2 Step 1)

`public.analytics_runs` (`supabase/migrations/20260727000000_analytics_runs.sql`)
records one execution of the analytics autorunner and holds its versioned
JSON snapshot once complete. **No autorunner, orchestrator, API route,
frontend UI, or scheduled job exists yet** — this migration is persistence
and a status contract only. Nothing currently writes to this table; a
future controlled server-side runner will.

Status lifecycle (`status` column, enforced by a table CHECK constraint,
not a trigger):

```
pending → running → completed
                  ↘ failed
```

- `pending` — row created, nothing has run yet (`started_at`/`completed_at`/
  `duration_ms`/`snapshot`/`error_message` all NULL).
- `running` — execution started (`started_at` set; everything that only
  makes sense once finished stays NULL).
- `completed` — finished successfully (`started_at`/`completed_at`/
  `snapshot` all set; `error_message` NULL).
- `failed` — finished unsuccessfully (`started_at`/`completed_at`/
  `error_message` all set).

`snapshot` is versioned by `analytics_version` (the analytical definition
version, e.g. `'1.0'` — not this app's release version), so a future reader
can tell which snapshot shape it's looking at. `snapshot`'s JSON structure
is not enforced by the database yet — that's a later phase.

Every run has both a `requested_by_user_id` (audit/history metadata only —
who triggered the run) and a `recommendation_target_user_id` (whose open
Business items may appear as recommendation candidates in the snapshot,
and the ONLY column that controls read access — see RLS below) — usually
the same person today, but the schema doesn't force that. Item-level
recommendation data in a future snapshot is always scoped to
`recommendation_target_user_id` only; evidence aggregates may be computed
over the full shared Business population but must never expose another
user's item-level details. See `analytics/SEMANTIC_CONTRACT.md` sections
9-12 for the full evidence/recommendation/developer-verification boundary
this table is built to respect.

Access is enforced by two independent layers, both least-privilege:

- **Table grants**: `authenticated` holds `SELECT` privilege only on
  `public.analytics_runs` — no `INSERT`/`UPDATE`/`DELETE` table privilege
  exists for `authenticated` or `anon` (see
  `20260729000000_analytics_runs_grant_hardening.sql`, which revokes this
  project's ambient default table/sequence privileges down to that
  baseline; the identity sequence likewise grants nothing to `anon`/
  `authenticated`). `anon` has no privileges on this table at all.
- **RLS**: an authenticated user may `SELECT` a run only where
  `recommendation_target_user_id` equals their own `app_users.id` —
  `requested_by_user_id` does NOT independently grant access, since a
  requester running analytics on someone else's behalf must not be able to
  read that other user's item-level data back out of the snapshot. No
  `INSERT`/`UPDATE`/`DELETE` policy exists for `authenticated` either.

For this initial autorunner implementation, normal user-created runs
always set `requested_by_user_id = recommendation_target_user_id`;
cross-user admin-initiated runs are not implemented or made visible in
this step. Every write — insert pending, transition to running, persist
completed/failed — is performed exclusively by the service-role runner
(`src/lib/analytics/runAnalytics.ts`); direct client writes are denied by
both the table grant and RLS layers independently, not by RLS alone.

## Snapshot builder: build_analytics_snapshot_v1 (Phase 2 Step 2)

`public.build_analytics_snapshot_v1(p_recommendation_target_user_id int)`
(`supabase/migrations/20260728000000_build_analytics_snapshot_v1.sql`)
computes the three reusable analytics modules above, in one database call,
and returns a single stable JSONB snapshot. **This function persists
nothing** — it does not create or update an `analytics_runs` row; Phase 2
Step 3 will call it and store the result. There is still no orchestrator,
API route, frontend UI, scheduled job, or AI interpretation.

Execution: **service_role only.** `EXECUTE` is explicitly revoked from
`PUBLIC`, `anon`, and `authenticated` on this function and its four private
helpers (`_build_acquisition_value_band_snapshot_v1`,
`_build_acquisition_to_exit_snapshot_v1`, `_build_brand_snapshot_v1`,
`_build_recommendation_candidates_snapshot_v1`) — none of these are meant to
be called by an ordinary app session, only by the future controlled
server-side runner. Every function is `SECURITY INVOKER` and never calls
`auth.uid()`/`get_app_user_id()`; the recommendation target is always an
explicit `int` argument, validated against `app_users` (NULL or unknown IDs
raise an exception).

Current version: `snapshot_schema_version` / `analytics_definition_version`
both `"1.0"`. Top-level shape:

```
{
  "snapshot_schema_version": "1.0",
  "analytics_definition_version": "1.0",
  "generated_at": "...",                 -- one value, shared by the whole snapshot
  "evidence_scope": "shared_business_population",
  "recommendation_target_user_id": <int>,
  "evidence_aggregates": {
    "acquisition_value_band": { 14 keys — see the function's own header },
    "acquisition_to_exit":    { 9 keys  — see the function's own header },
    "brand":                  { 14 keys — see the function's own header }
  },
  "recommendation_candidates": {
    "open_business_items": [ ... ]
  }
}
```

`evidence_aggregates` is computed over the full shared Business population
visible to the executing role — never filtered to the recommendation
target — and contains no `item_id`, `user_id`, or item display name
anywhere. `recommendation_candidates.open_business_items` contains only the
target user's own open (not realized) Business items. Every developer-only
drilldown (01's Query G5, 02's Query H, 03's Query H) and every per-user
comparative diagnostic (01's Query G2, 03's Query G — both reclassified
developer-only in this same change) is excluded from the snapshot; see each
manual file's own Query Classification Index. `requested_by_user_id`, run
status, and `error_message` are NOT part of this contract — those belong to
`analytics_runs` (above), not the analytical snapshot itself.

`analytics/SEMANTIC_CONTRACT.md` section 13 now defines the required
conceptual principles for future Business Coach insights (fact vs.
interpretation vs. recommendation vs. confidence vs. scope vs. evidence vs.
limitations) — documentation only. The actual prompt text and
structured-output response schema are not implemented yet.

## Server-side runner: POST /api/analytics/runs (Phase 2 Step 3)

`src/lib/analytics/runAnalytics.ts` and `src/app/api/analytics/runs/route.ts`
are the first code that actually executes an analytics run and persists it
into `analytics_runs`. **There was still no frontend trigger as of this
step** (added in Phase 2 Step 4, below) **and there is still no scheduled/
cron execution or AI/Business Coach analysis** — this step is server-side
execution and persistence only.

Request/response contract:

- `POST /api/analytics/runs`, authenticated (bearer token, same convention
  as the other `/api/ai/*` routes). **No request body is required or read.**
  There is no field anywhere in this flow — body, query string, header — that
  lets a caller choose whose analytics get run or whose data becomes the
  recommendation target. The runner always uses the caller's own resolved
  `app_users.id` for both `requested_by_user_id` and
  `recommendation_target_user_id`.
- Responses: `401` if unauthenticated, `403` if no `app_users` row exists for
  the caller, `500` for a server misconfiguration or an execution/persistence
  failure. On success, `200` with `{ run: { id, status, created_at,
  started_at, completed_at, duration_ms, analytics_version, evidence_scope,
  snapshot } }`. Error responses never include a service-role detail, a raw
  Postgres/Supabase error object, a stack trace, or another user's data.

Execution flow (`runAnalyticsForCurrentUser`, in `runAnalytics.ts`):

1. The route authenticates the caller with the normal anon-key client (same
   `createClient` + bearer-token pattern used elsewhere) and resolves
   `app_users.id` under that user's own RLS — exactly like the existing
   `/api/ai/debug-prompt` admin-check pattern, just without the admin
   requirement.
2. Only after that identity is established does the route construct a
   **service-role** Supabase client (`SUPABASE_SERVICE_ROLE_KEY`, never a
   `NEXT_PUBLIC_` variable) and hand it to the runner. The service-role
   client is used for exactly three things: inserting/updating the
   `analytics_runs` row, calling `build_analytics_snapshot_v1`, and reading
   back the completed row — nothing else. `analytics_runs`' RLS and
   `build_analytics_snapshot_v1`'s `service_role`-only grants are unchanged.
3. The runner inserts a `pending` row, then updates it to `running` with
   `started_at` set, then calls `build_analytics_snapshot_v1` for the same
   app user, timing the call with `performance.now()`.
4. The returned snapshot's top-level metadata is checked with a type guard
   (`isValidAnalyticsSnapshot`) before anything is persisted:
   `snapshot_schema_version`/`analytics_definition_version` must equal the
   current `'1.0'`/`'1.0'`, `evidence_scope` must equal
   `'shared_business_population'`, `recommendation_target_user_id` must
   equal the caller's own `app_users.id`, and `evidence_aggregates`/
   `recommendation_candidates` must both be present. A mismatch is treated
   as a failure, not persisted as a completed snapshot.
5. On success the row is updated to `completed` with `duration_ms`,
   `snapshot`, and `error_message = NULL`. On any failure (builder error or
   failed metadata validation) the row is updated to `failed` with
   `duration_ms` (when available) and a sanitized `error_message` — stripped
   to its first line, with anything JWT- or connection-string-shaped
   redacted, capped at ~500 characters. The runner never leaves a row stuck
   in `running` because of an ordinary handled exception; if persisting the
   `failed` status itself fails, both failures are logged server-side
   separately and a generic error is returned to the caller.

Current limitations (deliberate, for this step):

- **No concurrency control.** Multiple manually triggered runs for the same
  user may run and complete independently — there is no lock, uniqueness
  constraint, queue, or cancellation, and an existing in-flight run is never
  silently reused. This is acceptable for now because nothing triggers runs
  automatically yet; revisit once a frontend trigger or scheduler exists.
- **No frontend trigger as of Phase 2 Step 3.** The route had to be called
  directly (e.g. via `curl`/Postman with a real user's access token). Phase
  2 Step 4, below, adds the first UI trigger.

**Duplicated-logic maintenance rule.** Until analytics logic is
consolidated into a single implementation, the same analytical definitions
exist in two places that must be kept in sync by hand: the developer-readable
manual SQL files (`analytics/sql/01_...`, `02_...`, `03_...`, `04_...`,
`05_...`, `06_...`, `07_...`, `08_...`, `09_...`, `10_...` — these reflect
the CURRENT semantics, edited in place) and the versioned snapshot builder
functions, one migration per version
(`supabase/migrations/20260728000000_build_analytics_snapshot_v1.sql`
for v1.0, `supabase/migrations/20260730000000_build_analytics_snapshot_v1_1.sql`
for v1.1, `supabase/migrations/20260801000000_build_analytics_snapshot_v1_2.sql`
for v1.2, `supabase/migrations/20260803000000_build_analytics_snapshot_v1_3.sql`
for v1.3, `supabase/migrations/20260804000000_build_analytics_snapshot_v1_4.sql`
for v1.4, `supabase/migrations/20260805000000_build_analytics_snapshot_v1_5.sql`
for v1.5, `supabase/migrations/20260806000000_build_analytics_snapshot_v1_6.sql`
for v1.6, `supabase/migrations/20260807000000_build_analytics_snapshot_v1_7.sql`
for v1.7, `supabase/migrations/20260808000000_build_analytics_snapshot_v1_8.sql`
for v1.8). A change to an analytical definition (a band boundary, an
eligibility rule, a new metric) must be applied to both the manual files
and the CURRENT builder version, or they will silently disagree. Already-
shipped versioned builder migrations (like v1.0's) are never edited after
the fact — a semantic change always ships as a new version. This
duplication is not redesigned in this step.

## Frontend: /analytics page (Phase 2 Step 4)

`/analytics` (`src/app/analytics/page.tsx`) is the **first frontend trigger**
for the analytics autorunner. An authenticated user can now:

- click **Run Analytics** to call `POST /api/analytics/runs` (bearer token
  from the current Supabase session, no request body — the button cannot
  supply any target other than the caller's own account);
- see whether the run completed or failed, with a disabled/"Running
  analytics…" button state while the request is in flight;
- browse their own recent runs (latest 10, `created_at DESC`), loaded with
  the normal authenticated browser client under the existing RLS policy —
  a user only ever sees rows where `recommendation_target_user_id` is their
  own `app_users.id`;
- select any run and load its stored snapshot separately, by run id, again
  under RLS.

Results are shown as **structured/raw snapshot sections** — collapsible,
formatted-JSON blocks for Acquisition Value Band, Acquisition to Exit,
Brand, My Open Business Items, and the complete raw snapshot — not a
polished dashboard. This is a development-stage results viewer. **No
Business Coach or AI interpretation exists yet, and no scheduled execution
exists yet**; every run is still manually triggered from this page (or
directly against the API), one request at a time.

The page issues no lifecycle-table queries of its own — it only ever reads
`analytics_runs` metadata and the persisted `snapshot` JSONB column, so it
cannot show more than what `build_analytics_snapshot_v1` already decided to
put in the snapshot (no other user's items, no developer-only drilldowns).

## Analytics Snapshot v1.1 (semantic cleanup)

`public.build_analytics_snapshot_v1_1(p_recommendation_target_user_id int)`
(`supabase/migrations/20260730000000_build_analytics_snapshot_v1_1.sql`) is
a **new, additive version** that corrects ambiguous field names and
semantics identified in Snapshot v1.0. **`build_analytics_snapshot_v1`
(v1.0) is unchanged and remains callable; no previously stored v1.0
`analytics_runs.snapshot` row is altered.** `src/lib/analytics/
runAnalytics.ts` now calls v1.1 for new runs (`ANALYTICS_VERSION = '1.1'`),
but the Analytics page continues to display both `analytics_version` values
in run history and renders whichever JSON a selected run actually has
stored — it makes no assumption about which version's field names appear
inside `evidence_aggregates`/`recommendation_candidates` (those are typed
as `Record<string, unknown>` in `src/types/index.d.ts`, already
version-agnostic).

**Changelog (see `analytics/SEMANTIC_CONTRACT.md` section 7.1 for full
rationale and reconciliation formulas):**

- **`acquisition_value_status`** (`positive` / `zero_assigned` / `unknown` /
  `negative_invalid`) — one consistent derived field, added wherever
  item-level or cohort logic needs it, including recommendation candidates.
- **Band labels split**: v1.0's combined `"Zero / unknown"` label is now
  `"Zero assigned value"` and `"Unknown acquisition value"` (plus a
  defensive `"Negative (invalid)"` catch-all). The six positive bands
  (`$1-999` … `$5,000+`) are unchanged.
- **New special-value summaries**: `evidence_aggregates.acquisition_value_
  band.zero_assigned_value_summary` and `.unknown_acquisition_value_
  summary` — zero-assigned and unknown items are reported explicitly
  instead of being excluded with no trace. `positive_value_performance`
  replaces v1.0's `performance` key (same query, same numbers).
- **Exit-count naming**: `total_realized_sale_exit_count` /
  `total_realized_trade_exit_count` (every realized exit) vs. `eligible_
  transition_sale_exit_count` / `eligible_transition_trade_exit_count`
  (positive-value-transition-eligible only), with explicit `excluded_
  transition_*_zero_acquisition_value` / `_unknown_acquisition_value`
  reconciliation counts.
- **Holding-day naming**: `raw_realized_holding_days_present_count`
  (merely non-null) vs. `eligible_realized_holding_days_count` (realized,
  non-historical, non-null, no lifecycle date issue) are now distinct, and
  every `holding_sample_size` in every module uses this same eligibility
  rule (v1.0 was inconsistent across a few queries — now fixed uniformly).
- **Brand-count naming**: `all_business_distinct_brand_count` vs.
  `positive_acquisition_distinct_brand_count` vs. `decision_ready_distinct_
  brand_count` — three explicitly distinct populations that used to share
  ambiguous names.
- **Estimated-upside fix**: a known zero acquisition value now correctly
  contributes `$0` to a capital `SUM` in the open-inventory sections
  (`open_listed_inventory`/`open_unlisted_inventory` in both the
  Acquisition Value Band and Brand modules) instead of silently producing
  `NULL` for an all-zero band/brand. Ambiguous `estimated_upside_missing_
  count` fields are replaced with explicit `estimated_value_missing_count`
  / `estimated_upside_available_count` / `estimated_upside_indeterminate_
  count`, plus `acquisition_value_known_count` / `_zero_assigned_count` /
  `_unknown_count` coverage.
- **Recommendation candidates** gain `acquisition_value_status`,
  `acquisition_value_band_label`, and `estimated_upside_status`
  (`available` / `missing_estimated_value` / `unknown_acquisition_value` /
  `other_indeterminate`) alongside the existing `estimated_net_upside`.

No existing calculation for POSITIVE acquisition values changed — this is a
naming/consistency/coverage correction, not a business-logic change.
Channel Analytics, Open Inventory Decision Support, and Business Coach are
explicitly out of scope for this cleanup.

## Analytics Snapshot v1.2 (Channel Analytics module 1: Deal In Channel)

`public.build_analytics_snapshot_v1_2(p_recommendation_target_user_id int)`
(`supabase/migrations/20260801000000_build_analytics_snapshot_v1_2.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0)
and `build_analytics_snapshot_v1_1` (v1.1) are unchanged and remain
callable; no previously stored v1.0/v1.1 `analytics_runs.snapshot` row is
altered. `src/lib/analytics/runAnalytics.ts` now calls v1.2 for new runs
(`ANALYTICS_VERSION = '1.2'`); the Analytics page's new "Deal In Channel"
collapsible section shows a plain "not available in this run" message when
selecting an older v1.0/v1.1 run instead of assuming the field exists.

**What's new:**

- `analytics_item_lifecycle` gains three columns
  (`20260731000000_analytics_item_lifecycle_deal_in_channel.sql`):
  `deal_in_channel_id`, `deal_in_channel_name`,
  `deal_in_channel_requires_listing` — the explicit Channel-Analytics
  names for the same acquisition-deal-channel join already exposed (under
  older, more ambiguous names) as `acquisition_channel_id`/
  `acquisition_channel_name`. Every existing column and calculation on the
  view is unchanged.
- **`evidence_aggregates.deal_in_channel`** (new): `population_summary`,
  `overall_performance`, `by_acquisition_method`,
  `by_acquisition_value_band`, `open_inventory_exposure` — see
  `analytics/sql/04_deal_in_channel_performance.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 15 for the full field-by-field
  contract. Missing-channel items (Historical Import, or any acquisition
  with no recorded channel) are reported explicitly, never hidden.
- **Truncated-key fix**: v1.1's `acquisition_value_band.population_summary`
  key `excluded_unreliable_acquisition_date_realized_holding_days_count`
  (64 bytes) was silently truncated by PostgreSQL's 63-byte identifier
  limit to `..._holding_days_coun` in every stored v1.1 snapshot. v1.2
  renames it to the shorter `excluded_unreliable_acquisition_date_holding_
  count` via a narrow JSONB patch around v1.1's own helper output — the
  helper itself was not rewritten, and existing v1.1 snapshots are
  untouched (they still have the truncated v1.0/v1.1-era key).
- `acquisition_to_exit`, `brand`, and `recommendation_candidates` are
  v1.1's own helper functions, called directly and unmodified — v1.2 does
  not re-implement or duplicate them.

Deal Out Channel, Listing Channel, the Deal In → Deal Out journey matrix,
listing-conversion/same-channel-exit-rate, channel × brand, channel ×
category/type, monthly channel trends, AI interpretation, and
recommendations/rankings are all explicitly out of scope for this step.

## Analytics Snapshot v1.3 (Channel Analytics module 2: Deal Out Channel)

`public.build_analytics_snapshot_v1_3(p_recommendation_target_user_id int)`
(`supabase/migrations/20260803000000_build_analytics_snapshot_v1_3.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0),
`build_analytics_snapshot_v1_1` (v1.1), and `build_analytics_snapshot_v1_2`
(v1.2) are unchanged and remain callable; no previously stored v1.0/v1.1/
v1.2 `analytics_runs.snapshot` row is altered. `src/lib/analytics/
runAnalytics.ts` now calls v1.3 for new runs (`ANALYTICS_VERSION = '1.3'`);
the Analytics page's new "Deal Out Channel" collapsible section shows a
plain "not available in this run" message when selecting an older run
instead of assuming the field exists.

**What's new:**

- `analytics_item_lifecycle` gains three columns
  (`20260802000000_analytics_item_lifecycle_deal_out_channel.sql`):
  `deal_out_channel_id`, `deal_out_channel_name`,
  `deal_out_channel_requires_listing` — the explicit Channel-Analytics
  names for the same exit-deal-channel join already exposed (under older,
  more ambiguous names) as `exit_channel_id`/`exit_channel_name`. Open
  items always have `deal_out_channel_id = NULL`. Every existing column and
  calculation on the view is unchanged.
- **`evidence_aggregates.deal_out_channel`** (new): `population_summary`,
  `overall_performance`, `cash_sales_by_channel`, `trade_exits_by_channel`,
  `by_exit_value_band`, `by_acquisition_value_band` — see
  `analytics/sql/05_deal_out_channel_performance.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 16 for the full field-by-field
  contract. Missing-channel exits (a realized trade with no channel
  recorded) are reported explicitly, never hidden. Cash sales and trade
  exits are kept in explicitly separate sections — `exit_value` is only
  ever called a "sale price" in `cash_sales_by_channel` and an "assigned
  trade exit value" in `trade_exits_by_channel`.
- **Lightweight wrapper, one level up**: unlike v1.2 (which had to call
  four separate v1.1 helpers directly, because v1.1 was not itself a single
  callable entry point for everything), v1.3's top-level function calls
  `build_analytics_snapshot_v1_2(int)` WHOLESALE and merges in one extra
  `evidence_aggregates.deal_out_channel` key — v1.2's own
  acquisition_value_band/acquisition_to_exit/brand/deal_in_channel/
  recommendation_candidates assembly is reused as-is, not duplicated.

Listing Channel Exposure, listing conversion, current listing
recommendations, channel × brand, channel × category/type, monthly channel
trends, AI interpretation, and recommendations/rankings are all explicitly
out of scope for this step.

## Analytics Snapshot v1.4 (Channel Analytics module 3A: Channel Journey)

`public.build_analytics_snapshot_v1_4(p_recommendation_target_user_id int)`
(`supabase/migrations/20260804000000_build_analytics_snapshot_v1_4.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0),
`build_analytics_snapshot_v1_1` (v1.1), `build_analytics_snapshot_v1_2`
(v1.2), and `build_analytics_snapshot_v1_3` (v1.3) are unchanged and remain
callable; no previously stored v1.0/v1.1/v1.2/v1.3 `analytics_runs.snapshot`
row is altered. `src/lib/analytics/runAnalytics.ts` now calls v1.4 for new
runs (`ANALYTICS_VERSION = '1.4'`); the Analytics page's new "Channel
Journey" collapsible section shows a plain "not available in this run"
message when selecting an older run instead of assuming the field exists.

**What's new:**

- **No lifecycle view changes.** Channel Journey uses ONLY the
  `deal_in_channel_*`/`deal_out_channel_*` fields already added by modules 1
  and 2 (`20260731000000`/`20260802000000`) — no new migration to
  `analytics_item_lifecycle` was needed for this module.
- **`evidence_aggregates.channel_journey`** (new): `population_summary`,
  `deal_in_to_deal_out_matrix`, `same_channel_summary`,
  `same_channel_by_deal_in_channel`, `paths_by_method` — see
  `analytics/sql/06_channel_journey.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 17 for the full field-by-field
  contract. Items with a missing Deal In and/or Deal Out Channel are
  reported explicitly in `population_summary`'s coverage fields, never
  hidden, but excluded from the matrix and every downstream section (a
  missing channel is never invented or backfilled).
- **Same-channel path evidence, explicitly not a conversion rate**:
  `same_channel_exit_percent` describes how often an item's Deal In and
  Deal Out channel were the same channel — it is never labeled a
  "conversion rate," never implies causation, and is never compared against
  Deal In Channel's (module 1) or Deal Out Channel's (module 2) own item
  counts, which use different, wider populations.
- **Lightweight wrapper, one level up**: v1.4's top-level function calls
  `build_analytics_snapshot_v1_3(int)` WHOLESALE and merges in one extra
  `evidence_aggregates.channel_journey` key — v1.3's own
  acquisition_value_band/acquisition_to_exit/brand/deal_in_channel/
  deal_out_channel/recommendation_candidates assembly is reused as-is, not
  duplicated.

Listing Channel Exposure, listing conversion, current listing
recommendations, AI interpretation, and recommendations/rankings are all
explicitly out of scope for this step.

## Analytics Snapshot v1.5 (Channel Analytics module 3B: Listing Channel Exposure)

`public.build_analytics_snapshot_v1_5(p_recommendation_target_user_id int)`
(`supabase/migrations/20260805000000_build_analytics_snapshot_v1_5.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0)
through `build_analytics_snapshot_v1_4` (v1.4) are unchanged and remain
callable; no previously stored v1.0-v1.4 `analytics_runs.snapshot` row is
altered. `src/lib/analytics/runAnalytics.ts` now calls v1.5 for new runs
(`ANALYTICS_VERSION = '1.5'`); the Analytics page's new "Listing Channel
Exposure" collapsible section shows a plain "not available in this run"
message when selecting an older run instead of assuming the field exists.

**What's new:**

- **No lifecycle view changes.** Listing Channel Exposure joins
  `item_listings`/`deal_channels` directly to `analytics_item_lifecycle`
  at query time — no new migration to `analytics_item_lifecycle` was
  needed.
- **`item_listings` active-state finding**: no active/current-state column
  exists (`status` was dropped in
  `20260721000000_migrate_date_listed_to_item_listings.sql`; publication is
  determined solely by `listed_at IS NOT NULL`). CURRENT exposure is
  therefore defined as an OPEN Business item with an eligible listing
  record — a documented limitation, not an invented state.
- **Canonical item/channel exposure**: multiple `item_listings` rows for
  the same (item, channel) pair are collapsed into one exposure, preserving
  `listing_record_count` (physical records) alongside `MIN`/`MAX(listed_at)`
  — an item is never double-counted on the same channel.
- **`evidence_aggregates.listing_channel_exposure`** (new):
  `population_summary`, `listing_channel_performance`,
  `cross_listing_summary` (an object: `buckets[]` plus
  `single_listed_item_count`/`cross_listed_item_count`/
  `cross_listed_item_percent`), `listing_to_deal_out_matrix`,
  `open_inventory_by_listing_channel`, `open_unlisted_summary` — see
  `analytics/sql/07_listing_channel_exposure.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 18 for the full field-by-field
  contract.
- **Non-mutually-exclusive exposure counts**: `listing_channel_performance`,
  `listing_to_deal_out_matrix`, and `open_inventory_by_listing_channel` are
  exposure-level — a cross-listed item appears in multiple rows. Only
  `population_summary` and `cross_listing_summary` report unique item
  counts.
- **Lightweight wrapper, one level up**: v1.5's top-level function calls
  `build_analytics_snapshot_v1_4(int)` WHOLESALE and merges in one extra
  `evidence_aggregates.listing_channel_exposure` key.

Category/Type Performance, Open Inventory Decision Support, listing
conversion, current listing recommendations, AI interpretation, and
recommendations/rankings are all explicitly out of scope for this step.

## Analytics Snapshot v1.6 (Category & Type Performance)

`public.build_analytics_snapshot_v1_6(p_recommendation_target_user_id int)`
(`supabase/migrations/20260806000000_build_analytics_snapshot_v1_6.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0)
through `build_analytics_snapshot_v1_5` (v1.5) are unchanged and remain
callable; no previously stored v1.0-v1.5 `analytics_runs.snapshot` row is
altered. `src/lib/analytics/runAnalytics.ts` now calls v1.6 for new runs
(`ANALYTICS_VERSION = '1.6'`); the Analytics page's new "Category & Type
Performance" collapsible section shows a plain "not available in this run"
message when selecting an older run instead of assuming the field exists.

**What's new:**

- **No lifecycle view changes.** `category_id`/`category_name`/`type_id`/
  `type_name` already existed on `analytics_item_lifecycle` — no new
  migration was needed.
- **`evidence_aggregates.category_type_performance`** (new):
  `population_summary`, `category_performance`, `type_performance`,
  `category_by_acquisition_value_band`, `type_by_acquisition_value_band`,
  `open_inventory_by_category_type` — see
  `analytics/sql/08_category_type_performance.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 19 for the full field-by-field
  contract. Missing Category/Type is reported explicitly (never dropped);
  Types sharing a name across different Categories are always kept
  separate (grouped by `(category_id, type_id)`, never `type_id` alone).
- **Confidence tiered from the realized sample**: unlike the Channel
  Analytics modules (v1.2-v1.5), which tier `confidence` from a row's total
  item count, every grouped section here tiers `confidence` from that
  row's own REALIZED item count — see section 19's rationale.
- **Lightweight wrapper, one level up**: v1.6's top-level function calls
  `build_analytics_snapshot_v1_5(int)` WHOLESALE and merges in one extra
  `evidence_aggregates.category_type_performance` key.

Capital & Liquidity, Open Inventory Decision Support, AI interpretation,
recommendations/rankings, and Business Coach are all explicitly out of
scope for this step.

## Analytics Snapshot v1.7 (Capital & Liquidity)

`public.build_analytics_snapshot_v1_7(p_recommendation_target_user_id int)`
(`supabase/migrations/20260807000000_build_analytics_snapshot_v1_7.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0)
through `build_analytics_snapshot_v1_6` (v1.6) are unchanged and remain
callable; no previously stored v1.0-v1.6 `analytics_runs.snapshot` row is
altered. `src/lib/analytics/runAnalytics.ts` now calls v1.7 for new runs
(`ANALYTICS_VERSION = '1.7'`); the Analytics page's new "Capital &
Liquidity" collapsible section shows a plain "not available in this run"
message when selecting an older run instead of assuming the field exists.

**What's new:**

- **No lifecycle view changes.** Every field used (`acquisition_value`,
  `current_status`, `holding_days`, `estimated_sold_value`,
  `is_historical_import`, `has_lifecycle_date_issue`) already existed on
  `analytics_item_lifecycle` — no new migration was needed.
- **`evidence_aggregates.capital_liquidity`** (new):
  `capital_position_summary`, `open_capital_age_buckets`,
  `open_capital_by_acquisition_value_band`,
  `open_capital_by_acquisition_method`,
  `realized_capital_efficiency_by_acquisition_value_band`,
  `realized_capital_efficiency_by_acquisition_method` — see
  `analytics/sql/09_capital_liquidity.sql` and
  `analytics/SEMANTIC_CONTRACT.md` section 20 for the full field-by-field
  contract. Reports acquisition CAPITAL, never a user's `cash_flow`
  ledger/cash-balance.
  Every open Business item lands in exactly one mutually-exclusive age
  bucket (`0-29 days`/`30-59 days`/`60-119 days`/`120+ days`/
  `unreliable/unknown age`) — historical imports always land in the
  unreliable/unknown bucket, never a calendar one.
- **Item-level-first time efficiency**: `median_net_profit_per_30_holding_
  days` is computed per item (`net_profit / holding_days * 30`, never
  dividing by zero, excluding historical imports) and THEN medianed —
  never a group-level ratio of medians.
- **Lightweight wrapper, one level up**: v1.7's top-level function calls
  `build_analytics_snapshot_v1_6(int)` WHOLESALE and merges in one extra
  `evidence_aggregates.capital_liquidity` key.

Open Inventory Decision Support, item-level recommendations, recent
trends, AI recommendations, Business Coach, and cash-balance analysis are
all explicitly out of scope for this step.

## Analytics Snapshot v1.8 (Open Inventory Decision Support v1)

`public.build_analytics_snapshot_v1_8(p_recommendation_target_user_id int)`
(`supabase/migrations/20260808000000_build_analytics_snapshot_v1_8.sql`) is
a **lightweight, additive** version. `build_analytics_snapshot_v1` (v1.0)
through `build_analytics_snapshot_v1_7` (v1.7) are unchanged and remain
callable; no previously stored v1.0-v1.7 `analytics_runs.snapshot` row is
altered. `src/lib/analytics/runAnalytics.ts` now calls v1.8 for new runs
(`ANALYTICS_VERSION = '1.8'`); the Analytics page's new "Open Inventory
Decision Support" collapsible section reads from the NEW
`target_user_evidence.open_inventory_decision_support` key (not
`evidence_aggregates`) and shows a plain "not available in this run"
message when selecting an older run.

**What's new:**

- **A new top-level snapshot section**, not `evidence_aggregates`:
  `target_user_evidence.open_inventory_decision_support` — the first
  section in this analytics layer to expose item-level identity (item_id,
  brand, category, type, model), always restricted to the calling user's
  own open Business items. `evidence_aggregates` and
  `recommendation_candidates` are passed through from v1.7 UNCHANGED.
- **`population_summary`, `item_decision_evidence`, `within_brand_
  comparison`** — see `analytics/sql/10_open_inventory_decision_support.sql`
  and `analytics/SEMANTIC_CONTRACT.md` section 21 for the full contract.
- **Comparable-cohort specificity hierarchy**: for each open item, up to 7
  candidate cohorts (brand+type+band down to all-Business) are searched,
  preferring the most specific one with at least 5 realized items, falling
  back to 3, then 1, then no cohort. The exact-model cohort level is
  deliberately skipped (`model` is free text with no normalization table).
- **Deterministic `reason_codes`** — an array of evidence flags (e.g.
  `HIGH_CAPITAL_EXPOSURE`, `OWNERSHIP_AGE_120_PLUS`,
  `DOM_ABOVE_COMPARABLE_MEDIAN`), never counted, weighted, or turned into a
  score. No `score`, `priority_score`, `recommended_action`, or
  sell/keep/reprice decision exists anywhere in this module.

Open Inventory Decision Support beyond v1 (AI-generated recommendations,
Business Coach, recent trends, cash-balance logic, automatic repricing,
notifications, and UI redesign) is explicitly out of scope for this step.

## Purpose-Aware Analytics Foundation (schema-only — no snapshot builder change)

Two new, additive database objects lay the ground for Purpose-aware
analytics (`v2.0+`) without wiring anything into it yet:

- **`public.analytics_purpose_policy`**
  (`supabase/migrations/20260809000000_analytics_purpose_policy.sql`) — one
  row per `item_purposes` row (seeded by case-insensitive name lookup, not
  assumed IDs), holding `disposition_mode`, `realization_priority_order`
  (Business `1` < Hybrid `2` < Personal `3`), `active_realization_flag`,
  and a descriptive `expected_holding_policy` label (no numeric day
  thresholds yet). `authenticated` may only `SELECT` it; only
  `service_role` may write to it.
- **`public.analytics_item_lifecycle_v2`**
  (`supabase/migrations/20260810000000_analytics_item_lifecycle_v2.sql`) —
  a thin `security_invoker` view that left-joins
  `analytics_purpose_policy` onto every `analytics_item_lifecycle` row.
  Exposes every existing column unchanged, plus `current_purpose_id`/
  `current_purpose_name` (documented aliases of `purpose_id`/`purpose_name`
  — see the migration header), the four policy columns above, and
  `purpose_policy_status` (`mapped` / `missing_purpose` / `missing_policy`)
  — a row is never dropped for lacking a Purpose or policy row.

**Six points to keep in mind when building on this:**

1. Purpose controls disposition and urgency — it does not gate economic
   eligibility. `item_purposes` already decides which items are Business-
   eligible (section 4/9 of `SEMANTIC_CONTRACT.md`); this policy only says
   how urgently an already-eligible item should be realized.
2. Profit, ROI, and acquisition/exit values are computed identically for
   every Purpose — nothing here reweights or filters those formulas.
3. Purpose is currently mutable and has no historical record; `current_
   purpose_id`/`current_purpose_name` name that limitation explicitly.
4. `v1.0`-`v1.8` remain Business-only and are entirely unaffected — they
   still read `analytics_item_lifecycle` (v1), not v2.
5. Purpose-aware analytics (reading Hybrid/Personal items, or varying
   behavior by `disposition_mode`) begins at a future `v2.0` snapshot
   version, not this step. `EVIDENCE_SCOPE` (SEMANTIC_CONTRACT.md section
   9) is deliberately NOT redefined here.
6. `analytics_item_lifecycle_v2` is the intended read surface for that
   future `v2` builder — it is not a snapshot builder itself and is not
   consumed by anything yet.

See `analytics/SEMANTIC_CONTRACT.md` section 22 for the full contract.

## Analytics Snapshot v2.0 (Snapshot Foundation and Purpose Overview)

`public.build_analytics_snapshot_v2_0(p_target_user_id int)`
(`supabase/migrations/20260811000000_build_analytics_snapshot_v2_0.sql`) is
the **first Purpose-aware snapshot contract** — a clean, independent
builder that does NOT call or wrap `build_analytics_snapshot_v1_8` (or any
v1.x builder) and does NOT include `evidence_aggregates`,
`recommendation_candidates`, or Open Inventory Decision Support. `v1.0`-
`v1.8` are completely unaffected and remain independently callable.

**Production runs stayed on v1.8 at this step.** `runAnalytics.ts` was not
updated here — `build_analytics_snapshot_v2_0` was reachable only
directly (service_role), not through the autorunner or any UI. As of
v2.2 (below), the production runner has been promoted off v1.8.

**What's new:**

- **A clean top-level shape**: `snapshot_schema_version`/
  `analytics_definition_version` = `"2.0"`, `evidence_scope =
  "shared_inventory_population"`, `purpose_semantics =
  "current_item_purpose"`, `shared_purpose_evidence`,
  `target_user_purpose_evidence`, and `module_limitations` — no
  `evidence_aggregates`, `recommendation_candidates`, item identity, AI
  prose, scores, or recommended actions anywhere.
- **Reads every Purpose, not Business-only**: `analytics_item_lifecycle_v2`
  is the population — Business, Hybrid, Personal, plus explicit
  `missing_purpose`/`missing_policy` coverage rows. Purpose in v2 means the
  item's CURRENT disposition; economic eligibility (whether profit/ROI/
  capital/DOM are computed at all) includes every Purpose equally.
- **`shared_purpose_evidence`**: pooled `population_summary` (one row) and
  `purpose_breakdown` (one row per mapped Purpose plus one
  `missing_purpose` and one `missing_policy` coverage row) — aggregate
  only, no item identity, no per-user grouping.
- **`target_user_purpose_evidence`**: the same shape restricted to
  `p_target_user_id` — `position_summary` and
  `purpose_position_breakdown`. Aggregate only; no individual item row is
  ever produced (contrast with Open Inventory Decision Support's
  `item_decision_evidence`).
- **Purpose is mutable, not historically tracked** — see
  `module_limitations`: `CURRENT_PURPOSE_IS_NOT_HISTORICAL_PURPOSE`,
  `PURPOSE_CHANGES_ARE_NOT_HISTORICALLY_TRACKED`,
  `LISTING_ACTIVE_STATE_INFERRED_NO_IS_ACTIVE_FIELD`.

See `analytics/sql/11_purpose_overview.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 23 for the full contract.

Calendar & Seasonality, the Findings Selector, Business Coach,
recommendations, scores, and any UI redesign are explicitly out of scope
for this step.

## Analytics Snapshot v2.1 (Open Inventory Decision Support v2.1)

`public.build_analytics_snapshot_v2_1(p_target_user_id int)`
(`supabase/migrations/20260812000000_build_analytics_snapshot_v2_1.sql`)
calls `build_analytics_snapshot_v2_0` wholesale (unchanged) and adds
`target_user_open_inventory_evidence` — item-level, Purpose-aware evidence
for every open item of one target user (Business/Hybrid/Personal/missing-
purpose/missing-policy). Does not call, embed, or replace any v1.x
builder. At this step `runAnalytics.ts` still called `v1.8` for
production runs; as of v2.2 (below) it calls v2.2, which wraps this
version unchanged plus one reason-code correction.

**What's new:**

- **`population_summary` / `purpose_position_summary`** — open-item
  counts and capital reconciled per Purpose/status, mirroring v2.0's
  pattern but scoped to one user's open items only.
- **`item_decision_evidence`** — one row per open item with TWO separate
  cohort objects: `economic_cohort` (profit/ROI/realization rate, pools
  all Purposes) and `liquidity_cohort` (DOM/holding time, prefers the
  item's own current Purpose, falls back to cross-purpose evidence when
  necessary — `liquidity_cohort_match` marks which).
- **Purpose-aware reason codes**: Business gets DOM/ownership-age urgency
  (`BUSINESS_*`); Hybrid gets neutral review signals only (`HYBRID_*`,
  never urgency, never a reclassify decision); Personal gets no DOM/age
  urgency at all (`PERSONAL_*` covers capital concentration and data
  completeness only).
- **`hybrid_purpose_review`** — one row per open Hybrid item with
  descriptive `behavioral_signals`, supporting the user's own goal of
  periodically resolving Hybrid ambiguity — never an automatic
  reclassify/keep decision.
- **`personal_inventory_control`** — capital concentration, missing
  estimates, and listing activity for open Personal items; long ownership
  and slow DOM are never treated as negative.
- **Manual preview only, at this step**: a temporary `POST /api/analytics/
  v2-preview` route called `build_analytics_snapshot_v2_1` directly for
  manual/testing inspection, since the production runner still called
  v1.8. That route and its "Manual Preview" UI card have since been
  REMOVED (see v2.2 below) — the production runner itself now serves this
  evidence.

See `analytics/sql/12_open_inventory_decision_support_v2.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 24 for the full contract.

Calendar & Seasonality, the Findings Selector, Business Coach, AI prose,
automatic Purpose changes, opaque scores, notifications, and any UI
redesign are explicitly out of scope.

## Analytics Snapshot v2.2 (Hybrid reason-code correction)

`public.build_analytics_snapshot_v2_2(p_target_user_id int)`
(`supabase/migrations/20260813000000_build_analytics_snapshot_v2_2.sql`)
calls `build_analytics_snapshot_v2_1` wholesale and applies exactly ONE
correction: every `HYBRID_RECENT_INSUFFICIENT_HISTORY` in
`target_user_open_inventory_evidence.item_decision_evidence[*].reason_
codes` is replaced with `HYBRID_RECENT_ITEM` (reliable `ownership_age_
days < 30`) or `HYBRID_INSUFFICIENT_OWNERSHIP_HISTORY` (`ownership_age_
days IS NULL`) — the same distinction `hybrid_purpose_review.behavioral_
signals` already made correctly. Nothing else changes; `v2.1` itself is
untouched and remains historically interpretable.

**`v2.2` was the production analytics version at this step** — the
temporary `POST /api/analytics/v2-preview` route and the Analytics
page's "Manual Preview" card (introduced alongside v2.1) were REMOVED
here, since the production runner itself began serving the same
evidence. As of v2.3 (below), the production runner has been promoted
again; `v2.2` itself remains unaffected and independently callable.

See `analytics/sql/13_hybrid_reason_code_correction_v2_2.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 25 for the full contract.

## Analytics Snapshot v2.3 (Acquisition Economics)

`public.build_analytics_snapshot_v2_3(p_target_user_id int)`
(`supabase/migrations/20260814000000_build_analytics_snapshot_v2_3.sql`)
calls `build_analytics_snapshot_v2_2` wholesale (unchanged) and adds two
new top-level sections, `shared_acquisition_evidence` and `target_user_
acquisition_evidence`, each containing `acquisition_value_band_
performance` and `acquisition_to_exit_analysis` — Purpose-aware v2 ports
of `analytics/sql/01_acquisition_value_band_performance.sql` and
`analytics/sql/02_acquisition_to_exit_analysis.sql` (v1.1 helpers),
reading every Purpose instead of Business only.

**What's new:**

- **Every Purpose, produced twice**: each section is computed once
  pooled across all Purposes, and once broken down by `(current_purpose_
  id, current_purpose_name, purpose_policy_status)`, using the same
  missing-purpose/missing-policy collapsing rule as every prior v2
  module.
- **Value Band Performance**: `population_summary` / `purpose_
  population_summary`, `band_performance` (positive acquisition value
  only) / `band_performance_by_purpose`, `zero_assigned_summary` /
  `*_by_purpose`, `unknown_acquisition_summary` / `*_by_purpose`.
- **Acquisition-to-Exit Analysis**: `population_summary` / `purpose_
  population_summary`, `performance_by_band` / `*_by_purpose`,
  `transition_matrix` / `transition_matrix_by_purpose` (acquisition-band
  -> exit-band movement), `method_paths` / `method_paths_by_purpose`
  (acquisition-method -> exit-method).
- **A deliberate subset of each v1.1 module** — the primary,
  load-bearing sections only (equal-size quartiles, capital-efficiency
  sensitivity, open-inventory-by-band, category cross-cuts, and
  cohort/outlier/integrity diagnostics are not ported — see the
  migration file's own header for the full rationale).
- Historical Imports participate fully in acquisition value, exit
  value, profit, ROI, transition counts, and DOM; excluded only from
  `holding_days`-based duration metrics, unchanged from every prior
  module.

**`v2.3` was the production analytics version at this step.** As of v2.4
(below), the production runner has been promoted again; `v2.3` itself
remains unaffected and independently callable.

See `analytics/sql/14_acquisition_value_band_performance_v2.sql`,
`analytics/sql/15_acquisition_to_exit_analysis_v2.sql`, and
`analytics/SEMANTIC_CONTRACT.md` section 26 for the full contract.

## Analytics Snapshot v2.4 (Inventory Segmentation)

`public.build_analytics_snapshot_v2_4(p_target_user_id int)`
(`supabase/migrations/20260815000000_build_analytics_snapshot_v2_4.sql`)
calls `build_analytics_snapshot_v2_3` wholesale (unchanged) and adds two
new top-level sections, `shared_inventory_segmentation_evidence` and
`target_user_inventory_segmentation_evidence`, each containing
`brand_performance` and `category_type_performance` — Purpose-aware v2
ports of `analytics/sql/03_brand_performance.sql` and
`analytics/sql/08_category_type_performance.sql`, reading every Purpose
instead of Business only.

**What's new:**

- **Every Purpose, produced twice**: each section is computed once
  pooled across all Purposes, and once broken down by `(current_purpose_
  id, current_purpose_name, purpose_policy_status)`, using the same
  missing-purpose/missing-policy collapsing rule as every prior v2
  module.
- **Brand Performance**: `population_summary` / `purpose_population_
  summary`, `performance_by_brand` / `*_by_purpose` (with a
  `decision_ready` flag replacing the source file's separate
  "decision-ready" duplicate query), `performance_by_brand_and_
  acquisition_band` / `*_by_purpose`, `open_inventory_by_brand` /
  `*_by_purpose` (listed and unlisted inventory merged via a
  `listing_status` field), `capital_concentration_by_brand` /
  `*_by_purpose`.
- **Category & Type Performance**: `population_summary` / `purpose_
  population_summary`, `performance_by_category` / `*_by_purpose`,
  `performance_by_category_type` / `*_by_purpose`, `performance_by_
  category_and_acquisition_band` / `*_by_purpose`, `performance_by_
  category_type_and_acquisition_band` / `*_by_purpose`,
  `open_inventory_by_category_type` / `*_by_purpose` — all six of
  `08_category_type_performance.sql`'s queries are self-classified
  production evidence, so all six are ported.
- **A deliberate subset of Brand Performance** — the brand coverage
  histogram, the brands lookup-table data-quality audit, brand x
  acquisition method, the historical-vs-app-tracked cohort comparison,
  and the per-user/item-level drilldowns are not ported (production
  evidence redundant with what's already exposed, or developer-only
  diagnostics — see the migration file's own header for the full
  rationale).
- Historical Imports participate fully in acquisition value, exit
  value, profit, ROI, brand, category, and type evidence; excluded only
  from `holding_days`-based duration metrics, unchanged from every prior
  module.

**`v2.4` was the production analytics version at this step.** As of v2.5
(below), the production runner has been promoted again; `v2.4` itself
remains unaffected and independently callable.

See `analytics/sql/16_brand_performance_v2.sql`,
`analytics/sql/17_category_type_performance_v2.sql`, and
`analytics/SEMANTIC_CONTRACT.md` section 27 for the full contract.

## Analytics Snapshot v2.5 (Deal Channel Performance)

`public.build_analytics_snapshot_v2_5(p_target_user_id int)`
(`supabase/migrations/20260816000000_build_analytics_snapshot_v2_5.sql`)
calls `build_analytics_snapshot_v2_4` wholesale (unchanged) and adds two
new top-level sections, `shared_deal_channel_evidence` and `target_user_
deal_channel_evidence`, each containing `deal_in_channel_performance`,
`deal_out_channel_performance`, and `channel_journey` — Purpose-aware v2
ports of `analytics/sql/04_deal_in_channel_performance.sql`,
`analytics/sql/05_deal_out_channel_performance.sql`, and
`analytics/sql/06_channel_journey.sql`, reading every Purpose instead of
Business only.

**What's new:**

- **Every Purpose, produced twice**: each section is computed once
  pooled across all Purposes, and once broken down by `(current_purpose_
  id, current_purpose_name, purpose_policy_status)`, using the same
  missing-purpose/missing-policy collapsing rule as every prior v2
  module. Current Purpose is never presented as Purpose at acquisition
  or Purpose at exit.
- **Deal In Channel Performance**: `population_summary` / `purpose_
  population_summary`, `performance_by_deal_in_channel` / `*_by_purpose`,
  `performance_by_deal_in_channel_and_method` / `*_by_purpose`,
  `performance_by_deal_in_channel_and_acquisition_band` / `*_by_purpose`,
  `open_inventory_by_deal_in_channel` / `*_by_purpose`.
- **Deal Out Channel Performance**: `population_summary` / `purpose_
  population_summary`, `performance_by_deal_out_channel` / `*_by_purpose`,
  `cash_sales_by_deal_out_channel` / `*_by_purpose`, `trade_exits_by_
  deal_out_channel` / `*_by_purpose`, `performance_by_deal_out_channel_
  and_exit_band` / `*_by_purpose`, `performance_by_deal_out_channel_and_
  acquisition_band` / `*_by_purpose`.
- **Channel Journey**: `population_summary` / `purpose_population_
  summary`, `deal_in_to_deal_out_matrix` / `*_by_purpose`, `same_channel_
  summary` / `*_by_purpose`, `same_channel_summary_by_deal_in_channel` /
  `*_by_purpose`, `paths_by_acquisition_and_exit_method` / `*_by_purpose`.
- **All three v1 files ported in full** — `04`, `05`, and `06` each
  self-classify every one of their queries as shared aggregate evidence
  (none are developer-only diagnostics), so all 16 queries across the
  three files are ported. Listing-Channel data is explicitly not read
  anywhere in this module.
- Historical Imports participate fully wherever a Deal In or Deal Out
  channel is available; excluded only from `holding_days`-based duration
  metrics, unchanged from every prior module.

**`v2.5` was the production analytics version at this step.** As of v2.6
(below), the production runner has been promoted again; `v2.5` itself
remains unaffected and independently callable.

See `analytics/sql/18_deal_in_channel_performance_v2.sql`,
`analytics/sql/19_deal_out_channel_performance_v2.sql`,
`analytics/sql/20_channel_journey_v2.sql`, and
`analytics/SEMANTIC_CONTRACT.md` section 28 for the full contract.

## Analytics Snapshot v2.6 (Listing Channel Exposure)

`public.build_analytics_snapshot_v2_6(p_target_user_id int)`
(`supabase/migrations/20260817000000_build_analytics_snapshot_v2_6.sql`)
calls `build_analytics_snapshot_v2_5` wholesale (unchanged) and adds two
new top-level sections, `shared_listing_channel_evidence` and `target_
user_listing_channel_evidence`, a Purpose-aware v2 port of
`analytics/sql/07_listing_channel_exposure.sql`, reading every Purpose
instead of Business only. Deal In Channel, Deal Out Channel, Channel
Journey, Capital & Liquidity, and Open Inventory Decision Support are
not touched by this promotion.

**What's new:**

- **Every Purpose, produced twice**: each section is computed once
  pooled across all Purposes, and once broken down by `(current_purpose_
  id, current_purpose_name, purpose_policy_status)`, using the same
  missing-purpose/missing-policy collapsing rule as every prior v2
  module. Current Purpose is never presented as Purpose at listing or
  exit time.
- **Listing Channel Exposure**: `population_summary` / `purpose_
  population_summary` (unique item counts), `performance_by_listing_
  channel` / `*_by_purpose` (exposure-level), `cross_listing_summary` /
  `*_by_purpose` (unique item counts, a special shape — scalar fields
  alongside a nested `buckets` array), `listing_to_deal_out` /
  `*_by_purpose` (exposure associations, not a mutually-exclusive
  matrix), `open_inventory_by_listing_channel` / `*_by_purpose`
  (exposure-level), `open_unlisted_summary` / `*_by_purpose`.
- **All six v1 queries ported in full** — `07_listing_channel_exposure.
  sql` self-classifies every query as production evidence, so nothing
  was omitted.
- **Listing-platform eligibility rule reused verbatim**: an
  `item_listings` row is eligible only if its `deal_channels.is_
  listing_platform = true` (the existing, already-normalized flag) and
  `listed_at IS NOT NULL` — no new flag or hardcoded platform list was
  introduced.
- **Cross-listing is non-mutually-exclusive**: exposure-level sections
  let a cross-listed item appear in multiple channel rows; only
  `population_summary` and `cross_listing_summary` report unique item
  counts. A sale or profit is never attributed exclusively to one
  listing platform when multiple platforms exposed the same item.
- Historical Imports remain eligible for listing/DOM evidence wherever a
  listing date is known; excluded only from holding/ownership-age
  metrics, unchanged from every prior module.

**`v2.6` was the production analytics version at this step.** As of v2.7
(below), the production runner has been promoted again; `v2.6` itself
remains unaffected and independently callable.

See `analytics/sql/21_listing_channel_exposure_v2.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 29 for the full contract.

## Analytics Snapshot v2.7 (Capital & Liquidity)

`public.build_analytics_snapshot_v2_7(p_target_user_id int)`
(`supabase/migrations/20260818000000_build_analytics_snapshot_v2_7.sql`)
calls `build_analytics_snapshot_v2_6` wholesale (unchanged) and adds two
new top-level sections, `shared_capital_liquidity_evidence` and
`target_user_capital_liquidity_evidence`, a Purpose-aware v2 port of
`analytics/sql/09_capital_liquidity.sql`, reading every Purpose instead
of Business only. OIDS, Listing Channel Exposure, and the Deal Channel
modules are not touched by this promotion.

**What's new:**

- **Every Purpose, produced twice**: each section is computed once
  pooled across all Purposes, and once broken down by `(current_purpose_
  id, current_purpose_name, purpose_policy_status)`. Purpose is a
  current disposition policy, not an eligibility filter and not proven
  historical intent.
- **Capital & Liquidity**: `population_summary` / `purpose_population_
  summary` (the purpose rows also carry `public.analytics_purpose_
  policy` fields — `disposition_mode`, `realization_priority_order`,
  `active_realization_flag`, `expected_holding_policy`, `description`),
  `open_capital_by_age_bucket` / `*_by_purpose` (mutually exclusive
  buckets), `open_capital_by_acquisition_band` / `*_by_purpose`,
  `open_capital_by_acquisition_method` / `*_by_purpose`, `realized_
  capital_efficiency_by_acquisition_band` / `*_by_purpose`, `realized_
  capital_efficiency_by_acquisition_method` / `*_by_purpose`.
- **All six v1 queries ported in full, none superseded by OIDS**: `09_
  capital_liquidity.sql` self-classifies every query as production
  evidence; OIDS reports item-level decision evidence for one user,
  while this module reports only aggregate capital/liquidity totals —
  different scope, so nothing here duplicates OIDS.
- **Neutral buckets, no universal urgency**: the same age/holding/DOM
  buckets are reported for every Purpose (no "stale"/"trapped" label
  invented); Purpose-level interpretation comes only from the
  pre-existing `analytics_purpose_policy` fields, never a new rule this
  module invents.
- Historical Imports remain included in acquisition capital, realized
  profit, ROI, values, and estimated upside; excluded only from
  acquisition-date-dependent duration metrics (DOM is not excluded).

**`v2.7` was the production analytics version at this step.** As of v2.8
(below), the production runner has been promoted again; `v2.7` itself
remains independently callable and every stored `v2.7` run remains
readable unchanged.

See `analytics/sql/22_capital_liquidity_v2.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 30 for the full contract.

## Analytics Snapshot v2.8 (Calendar & Seasonality)

`public.build_analytics_snapshot_v2_8(p_target_user_id int)`
(`supabase/migrations/20260819000000_build_analytics_snapshot_v2_8.sql`)
calls `build_analytics_snapshot_v2_7` wholesale (unchanged) and adds two
new top-level sections, `shared_calendar_seasonality_evidence` and
`target_user_calendar_seasonality_evidence` — a brand-NEW module, not a
port of any v1 file. Reads exclusively from `public.analytics_item_
lifecycle_v2` and `public.analytics_purpose_policy`; no parallel date/
deal/profit definition is created.

**Scope**: calendar activity, calendar trends, descriptive seasonality
only. Explicitly excluded: Findings Selector, Pattern Discovery, Business
Coach, forecasting, recommendations, external market data.

**What's new:**

- **`population_and_date_coverage`**: `population_summary` / `purpose_
  population_summary` — total items, reliable/excluded acquisition,
  first-listing, and realized-exit date counts, reliable holding/DOM
  sample counts, Historical Import counts, earliest/latest eligible
  event dates. Missing dates stay visible, never silently excluded.
- **`monthly_timeline` / `monthly_timeline_by_purpose`**: chronological,
  gap-filled from the earliest reliable event date through the current
  `America/Toronto` month — a zero-activity month still appears as a row
  with 0 counts. Item counts and distinct deal counts (`COUNT(DISTINCT
  acquisition_deal_id)`/`exit_deal_id`) are kept separate, never
  conflated; a multi-item deal's cash is never summed once per item.
- **`month_of_year_seasonality` / `*_by_purpose`**: 12 rows (Jan-Dec),
  all years pooled, each carrying its own distinct-contributing-year
  count per event type and a `*_confidence` field that is
  `'insufficient_years'` whenever fewer than 2 distinct years
  contributed an observation — regardless of item count.
- **`day_of_week_acquisition_activity` / `_first_listing_activity` /
  `_realized_exit_activity`** (+ `_by_purpose`): three INDEPENDENT
  Monday-Sunday (ISO weekday) arrays, never combined into one ambiguous
  weekday metric.
- **`current_month_to_date_pace`** (pooled only — a deliberate scope
  decision, see `analytics/SEMANTIC_CONTRACT.md` section 31): compares
  the current `America/Toronto` MTD window against the SAME calendar-day
  cutoff in every prior year with reliable data (e.g. an August 12
  snapshot compares August 1-12 of prior years, never a full prior
  August), safely handling February/short months. Zero comparable prior
  years yields `status: 'insufficient_history'`, never a fabricated
  median/average/difference. Never presented as a forecast.
- **Purpose is current disposition, not proven historical intent**: a
  historical event grouped under Business/Hybrid/Personal reflects the
  item's CURRENT purpose only, using the same missing-purpose/missing-
  policy collapsing rule as every prior v2 module.
- **Evidence only**: no "best month" recommendation, no buying/selling
  advice, no urgency, no seasonality score without transparent sample-
  size/contributing-year support, no forecast, no causal claim, no
  item-level row, no AI-generated prose anywhere in this module.

**`v2.8` was the production analytics version at this step.** As of v2.9
(below), the production runner has been promoted again; `v2.8` itself
remains independently callable and every stored `v2.8` run remains
readable unchanged.

See `analytics/sql/23_calendar_seasonality_v2.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 31 for the full contract.

## Analytics Snapshot v2.9 (Calendar Observation Coverage & Confidence Correction)

`public.build_analytics_snapshot_v2_9(p_target_user_id int)`
(`supabase/migrations/20260820000000_build_analytics_snapshot_v2_9.sql`)
calls `build_analytics_snapshot_v2_8` wholesale (unchanged) and MERGES a
coverage-aware correction onto v2.8's own `shared_calendar_seasonality_
evidence` / `target_user_calendar_seasonality_evidence` objects — same
key names, not new sections. A focused correction, not a new module: v2.8
treated a calendar year's mere existence as proof the whole year had been
observed, so an isolated old event followed by a long tracking gap made
pre-tracking zero months look like genuine observed zeros, and
seasonality confidence could read "stronger" even when most observations
came from a single year.

**What's new:**

- **`public.analytics_observation_coverage`** (new table): one optional
  row per `app_users.id` recording the date from which a user's inventory
  tracking is known COMPLETE (`complete_history_start_date`,
  `coverage_status` `confirmed`/`estimated`/`unknown`). No existing field
  in this schema recorded this — confirmed by a repository-wide search.
  Never populated automatically from event dates; starts empty; `service_
  role`-managed only (no settings UI, no authenticated grant at all —
  stricter than `analytics_purpose_policy`'s reference-data model).
- **Fully observed month definition**: `complete_history_start_date <=`
  the first day of that month, EXCLUDING the current in-progress month
  and any future month in the current year (always capped at `partial`
  regardless of how early coverage began).
- **`observation_coverage_summary`** (new field, both shared and
  target-user evidence): fully-observed / partial / pre-coverage /
  unknown-coverage user counts, as of the current month.
- **`monthly_timeline` / `_by_purpose`**: unchanged event totals and
  Historical Import behavior, plus a new per-row `coverage_status`
  (`fully_observed`/`partial`/`pre_coverage`/`unknown_coverage`) so a
  genuine zero is never confused with an untracked gap.
- **`month_of_year_seasonality`**: confidence now gated by `fully_
  observed_year_count` (from a coverage-year grid independent of events,
  so a genuine zero-activity fully-observed year still counts) and by
  `largest_year_event_share` — one dominating year caps confidence even
  with a large total (`no_data`/`coverage_unknown`/`insufficient_years`/
  `low`/`moderate`/`stronger`, `stronger` requiring `confirmed`-only
  coverage). `month_of_year_seasonality_by_purpose` is explicitly out of
  scope for this correction (emptied with a `_note`, rather than left
  silently stale).
- **`current_month_to_date_pace`**: prior years are comparable only when
  `confirmed` coverage vouches for the same day-cutoff window; shared
  evidence uses a per-year comparable-user cohort (never simple pooling
  across users with different coverage dates) with a documented current-
  population/prior-years-cohort asymmetry.
- Historical Import semantics are completely unchanged — reliable
  listing/exit/DOM stay eligible; unreliable acquisition stays excluded.

**`v2.9` was the production analytics version at this step.** As of
v2.10 (below), the production runner has been promoted again; `v2.9`
itself remains independently callable and every stored `v2.9` run
remains readable unchanged. If production observation-coverage dates
remain unconfigured, v2.9 (and v2.10) are still safe to run: they
honestly report `coverage_unknown`/`insufficient_history` rather than
overstating confidence.

See `analytics/sql/24_calendar_coverage_confidence_v2_9.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 32 for the full contract, and
the operator configuration SQL template at the end of the v2.9 migration
file for how to configure a user's coverage date after confirming it
out-of-band.

## Analytics Snapshot v2.10 (Shared Calendar Cohort Correction) — PRODUCTION

`public.build_analytics_snapshot_v2_10(p_target_user_id int)`
(`supabase/migrations/20260821000000_build_analytics_snapshot_v2_10.sql`)
calls `build_analytics_snapshot_v2_9` wholesale (unchanged) and MERGES a
shared-scope cohort correction onto v2.9's own `shared_calendar_
seasonality_evidence` object — same key names, not a new section. A
narrow follow-up to v2.9, not a new module: v2.9 correctly fixed
TARGET-USER calendar coverage, but left two SHARED-scope cohort problems
in place, both explicitly documented in v2.9's own header as deliberate
scope decisions.

**The two problems this corrects:**

1. **One covered user vouched for the whole shared population.** v2.9's
   shared `monthly_timeline` / `month_of_year_seasonality` called a
   period "fully observed" whenever ANY in-scope user's coverage
   observed it. If User 1 has confirmed coverage and User 2 is
   pre-coverage or unknown, User 2's absent events were effectively read
   as a confirmed zero.
2. **Shared MTD compared different populations.** v2.9's shared
   `current_month_to_date_pace` computed the CURRENT side over the full
   population while restricting each PRIOR year to that year's confirmed
   cohort — an apples-to-full-basket comparison, not a like-for-like one.

**What's new:**

- **`monthly_timeline` / `_by_purpose`**: unchanged recorded event totals
  (every user, regardless of coverage — never hidden), plus new
  explicitly-named `coverage_qualified_*` totals computed ONLY from users
  with CONFIRMED full coverage for that month (`NULL`, never `0`, when
  no user qualifies — an absent witness is never a confirmed zero). Each
  row now also exposes `total_shared_user_count`, `fully_observed_
  confirmed_user_count`, `partial_coverage_user_count`, `pre_coverage_
  user_count`, `unknown_coverage_user_count`, `coverage_qualified_user_
  count`, and a `shared_coverage_status` using the transparent vocabulary
  `fully_observed` / `partially_observed` / `pre_coverage` / `unknown_
  coverage` / `mixed_coverage` — `fully_observed` requires EVERY user in
  scope to be confirmed-fully-observed, never just one.
- **`month_of_year_seasonality`**: restructured onto independent
  `(user, year, month_number)` observation units — a user-year-month
  contributes to the denominator only when that SPECIFIC user has
  confirmed coverage for that specific period; one user's confirmed
  coverage never qualifies another user's cell. Each of the 12 rows now
  exposes, per event family (acquisition/first-listing/realized-exit):
  `*_recorded_event_count`, `*_coverage_qualified_event_count`, `*_fully_
  observed_user_year_count`, `*_active_fully_observed_user_year_count`,
  `*_zero_activity_fully_observed_user_year_count`, `*_confirmed_covered_
  user_count`, `*_largest_user_year_event_share`, `*_confidence`
  (`no_data`/`coverage_unknown`/`insufficient_years`/`low`/`moderate`/
  `stronger`, `stronger` still requiring confirmed-only coverage and
  balanced evidence — same conservative ladder as v2.9, generalized from
  fully-observed YEARS to fully-observed USER-YEARS), and `*_limitations`
  (a deterministic flag array, e.g. `SINGLE_USER_YEAR_DOMINATES`).
- **`current_month_to_date_pace`**: `pairwise_comparisons` — one entry
  per comparable prior year, each with its own `cohort_user_count`,
  `excluded_pre_coverage_user_count`, `excluded_unknown_or_estimated_
  user_count`, `current_cohort_metrics`, `prior_cohort_metrics`, and
  `pairwise_difference` — current and prior are ALWAYS computed over the
  exact same per-year confirmed cohort. A separately labeled
  `full_population_current_month_to_date` is retained for descriptive
  context only, never as a comparison side. `common_cohort_summary`
  computes one honest median/average across every comparable year using
  the cohort common to ALL of them (documented in `summary_rule`: by
  monotonicity of `complete_history_start_date`, this common cohort
  always equals the earliest comparable year's own cohort) — a pooled
  summary is never presented across cohorts that actually differ.
- Historical Import semantics are completely unchanged — reliable
  listing/exit/DOM stay eligible; unreliable acquisition stays excluded;
  a reliable historical event before complete coverage remains visible in
  recorded totals but never proves the surrounding period was observed.
- **`target_user_calendar_seasonality_evidence` is NOT recomputed** —
  v2.9's target-user logic already evaluates one user's own coverage in
  isolation, so the "one user vouches for another" and "different
  populations" problems cannot occur in a single-user scope; it passes
  through from v2.9 unchanged (no regression).

**Production observation-coverage configuration.** The generic schema
migration above contains no user-specific dates (kept safe to apply to
any environment, including a disposable local stack). Production values
are applied by a separate, explicit, idempotent data-fix script —
`supabase/data-fixes/20260821_analytics_observation_coverage_v2_10.sql`
(`INSERT ... ON CONFLICT (user_id) DO UPDATE`, run manually against the
target database, `service_role`/`postgres` only — the table denies
`anon`/`authenticated` all privileges, unchanged from v2.9):
`app_users.id = 1` confirmed from `2025-11-01`; `app_users.id = 2`
confirmed from `2026-03-01`.

**`v2.10` is now the production analytics version.** `src/lib/analytics/
runAnalytics.ts` calls `build_analytics_snapshot_v2_10` for every new run
(`ANALYTICS_VERSION = '2.10'`). `POST /api/analytics/runs` is unchanged
in every other respect. The Analytics page's existing "Shared Calendar &
Seasonality Evidence" and "Target User Calendar & Seasonality Evidence"
collapsible sections automatically render the corrected content — no new
section, no redesign, no charts. Previously stored v1.8/v2.0-v2.9 runs
remain readable in run history unchanged; `v1.0`-`v1.8` and `v2.0`-`v2.9`
all remain independently callable.

See `analytics/sql/25_shared_calendar_cohort_correction_v2_10.sql` and
`analytics/SEMANTIC_CONTRACT.md` section 33 for the full contract.

> Documentation gap (known): this README and `SEMANTIC_CONTRACT.md` stop at
> v2.10. v2.11 (per-platform listing-to-exit timing), v2.12 (Hybrid
> comparable-DOM codes), v2.13 (Pattern Discovery evidence), the Insights
> Engine (v1.8) and Pattern Discovery (engine 1.0) are documented in their
> own migration headers and source modules only.

## MCP analytics phase 1 (2026-12-10, migration 20261210000000)

The deterministic layers above are now readable by ChatGPT through MCP —
evidence only, no Coach prompt/advice logic, no new analytics semantics.
Business Coach is unchanged.

| MCP surface | Reuses | Freshness |
|---|---|---|
| `get_inventory_analysis` + `include_decision_evidence` (default false) | Listing Evidence **v1.1** (`build_listing_evidence_v1_1`) = v1.0 verbatim, with OIDS read once from `_build_open_inventory_decision_evidence_v2_12` (v2.1 builder + v2.2 correction + v2.12 enrichment, byte-identical to v2_13's section). Projection: `src/lib/analytics/openInventoryDecisionEvidence.ts` | on demand |
| `get_performance_patterns` | `_build_pattern_discovery_evidence_v2_13` + `runPatternDiscovery`; the 7 realized-performance Insights rules via `_build_performance_findings_evidence_v2_13` (target-user sections, byte-identical to v2_13) + `selectFindings` | on demand |
| `get_listing_demand` | `build_listing_demand_evidence_v1_1` (renamed to Negotiating+/High Intent+; realized deals as side evidence) | on demand |

Self-scoped SECURITY DEFINER wrappers (identity only from
`get_app_user_id()`): `build_listing_evidence_v1_1_for_current_user`,
`pattern_discovery_evidence_v2_13_for_current_user`,
`performance_findings_evidence_v2_13_for_current_user`,
`build_listing_demand_evidence_v1_1_for_current_user`.

Not exposed (Coach-internal): `recommended_action_code` / `priority_profile`
(Business/Hybrid priority rules), Coach `source_id`s, prompt text,
headline/summary prose, `evidence_refs`.

Version convention reminder: Insights `SOURCE_ANALYTICS_VERSION` stays
`2.12` on purpose — it tracks the last Analytics version that changed
evidence the Insights Engine reads (asserted by
`scripts/test-analytics-runner.ts`); v2.13 only added Pattern Discovery
evidence.

Tests: `scripts/test-mcp-analytics-phase1.ts` (real MCP route end-to-end,
SQL parity, isolation) and `scripts/test-mcp-route-structure.ts`.

### Phase 2 — `get_negotiation_analytics` (no migration)

`src/lib/analytics/negotiationMcp.ts`: `buildNegotiationAnalytics`
(unchanged engine; inputs via `loadNegotiationAnalyticsInputsForCurrentUser`,
the Coach loader's five bulk reads through the caller's RLS-scoped client)
+ `computeLinkedDealMetrics` (unchanged; called with a `peak_stage`
Negotiating+ predicate — the Coach default still uses legacy `lead_quality`
Serious+, byte-identical). Deal links count only when `deal_id` resolves to
one of the caller's own deals. Default: lifetime + current month to date vs
previous month; `from_date`/`to_date` = first-contact cohort vs the
preceding equal window. Tests: `scripts/test-mcp-negotiation-analytics.ts`.

## Conventions

- One file per analysis, numbered (`01_`, `02_`, ...) in the order they were
  written, under `analytics/sql/`. One-off, non-reusable scripts (audits,
  one-time investigations) live under `analytics/audits/` instead, unnumbered,
  so they never compete for a prefix with the reusable sequence.
- Every query in a file is independently runnable — copy-paste any single
  query out and it should execute on its own, with no dependency on another
  query having run first.
- Every query is read-only (`SELECT` only) and reads from `analytics_item_lifecycle`.
- Medians (`PERCENTILE_CONT(0.5)`) are treated as the primary summary
  statistic; averages are included alongside them but are more easily skewed
  by a handful of unusually cheap/expensive/profitable items.
- Sample sizes are always shown next to any aggregate. A median computed over
  3 items is not a conclusion — it's a data point that needs more items before
  it means anything.
- Findings from these files are associations, not causation, until stated
  otherwise (and probably not even then).
- Terminology: use "Acquisition Value Band" / "Exit Value Band" for
  groupings that include both cash and trade items; reserve "Purchase Price
  Band" / "Sale Price Band" for populations explicitly filtered to cash-only
  purchases/sales. Never write "price band" as a generic term — see
  `analytics/SEMANTIC_CONTRACT.md` for the full definitions and
  `analytics/sql/01_acquisition_value_band_performance.sql` for the
  reference implementation.

## Before treating anything here as a real finding

Check the file's own header comment for its specific limitations, then ask:
does the pattern survive the file's own robustness/sensitivity checks (outlier
exclusion, imported-historical-vs-app-tracked cohort comparison, per-user
breakdown), or does it disappear the moment you slice the data a different
way? Note that "imported historical vs. app-tracked" is a COHORT comparison,
not a data-reliability test — see analytics/SEMANTIC_CONTRACT.md. Historical
imports remain included in profit/ROI/DOM/realization metrics throughout;
only acquisition-date-derived metrics (holding time, ownership age,
acquisition-to-listing delay) exclude them.
