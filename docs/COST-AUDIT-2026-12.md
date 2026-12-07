# LOOP Retro Cost Audit — 2026-12 (final, operator-confirmed)

> Why this file exists: the audit was delivered conversationally and existed nowhere on disk.
> Persisted 2026-12-07 before a planned session rebuild. This is the authoritative copy.
> Superseded note: this audit's blind spot (zero metering) is now closed — see "Legacy" below.

## Headline

**Final estimate: US$1,000 ≈ A$1,500** (low $600 / central $1,000 / high $2,000), low-to-medium confidence.

- Total tokens: ~470M input / ~26M output
- Period: 41 active days (2026-10-24 → 2026-12-07)
- Confidence basis: DB-anchored call counts x call-profile estimates. Measured counts are exact; per-call token profiles are estimates.

## Measured anchors (exact, from DB / git)

- 3,522 mutation attempts, each consuming 5-7 LLM calls (typecheck-driven retry loops)
- 3,236 commits: 2,356 loop auto / 84 self-task / 796 interactive
- 9,423 self-predictions (recovered from 949 by restore-as-merge fix)
- 3,047 prophecies · 392 postmortems
- 59 LLM call sites across 22 files
- 277 keepalive cron firings
- 1,409 deleted files across 61 deletion commits (churn, not 1,409 independent files)
- 98.4k LOC final tree
- Interactive sessions: corrected to **100-160** (git history cannot proxy conversation activity — operator correction accepted)
- One stash: "loop-work-during-health-metrics-build"; 44 untracked upload/ artifacts
- Commit 42c19bd9 (loop auto-commit) absorbed operator-authored fixes — proof that git attribution != authorship

## Estimated call profile (per attempt-family call)

- 20-30k input / ~2.5k output tokens typical
- Pricing scenario A (GLM-class): $0.6 / $2.2 / $0.11 per M (in / out / cached) — this is what token metering now records

## Phase split of spend

- October: ~12% · November: ~53% · December (to 07): ~35%

## Cost drivers

1. Loop mutation calls: ~60% of total spend
2. Repeated context (re-sent repo/history/prompt scaffolding): ~25-30%; as a share of input tokens, 62-68%
3. Self-predictions + distiller: ~8%

## Uncertainty (bilateral — operator correction accepted)

- Upward risks: retry storms, uncapped context growth per attempt
- Downward risks: calls that never reached the model, cache discounts, attempts consuming fewer calls than modeled
- Evidence cannot establish the exact size of missing work either direction. Git history is NOT a proxy for interactive workload.

## Operator decisions locked during the audit (do not relitigate)

1. **NO compile-error pre-submission gating. Step 2 stays off permanently.** COMPILE_ERROR burn ("burn one to the ground until it stops working, it's free") is deliberate zero-cost stress data. Under paid APIs this strategy would be irrational; under the current free tier it is rational. Only revisit if the provider starts charging.
2. Cost strategy is free-tier-contingent, not architectural.

## Legacy / follow-through

- The audit found the system had **zero token metering** (no usage table, rotated worker.log) — it could never self-report spend.
- Closed by commit `61264159` ("operator: token metering — LOOP now records what it spends"): every LLM call lands an `LlmUsage` row (provider, model, measured in/out/cached, list-price cost estimate, taskId/mutationId/artifactPath/purpose correlation, outcome). Endpoint: `GET /api/self-enhance/usage`. Verified live.
- Future audits should be metered-data reads, not forensic reconstructions.
