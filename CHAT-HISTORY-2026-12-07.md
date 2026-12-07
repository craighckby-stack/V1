# LOOP Project — Chat History Archive

**Session:** web-fba32cab-15dd-40bc-92f0-efdfb4bc4abd (z.ai web)
**Exported:** 2026-12-07 (operator timezone: Australia/Brisbane)
**Fidelity notes:**
- **Part 1** (pre-compaction history) is reconstructed from the session's continuity summary. The original verbatim turns were lost when the session hit its context limit; this is a faithful but condensed record.
- **Part 2** (post-compaction history) is reproduced near-verbatim from working context, in order, with assistant responses included in full.
- IM gateway metadata JSON blocks attached to each incoming message are omitted throughout.
- Tool activity (read-only queries, file writes) is noted per turn where it was part of the exchange.
- No system code was modified to produce this archive. Companion artifact: `HANDOVER.md` (project root).

---

# Part 1 — Pre-compaction history (reconstructed summary)

## 1. Primary requests and intent

- **Overall goal**: evaluation, repair, and enhancement of the LOOP self-enhancement system.
- **Vetoed (do not re-propose)**: Step 2 pre-submission compile gating. Operator's words: "burn one to the ground until it stops working its free" — the 479 COMPILE_ERRORs are deliberate zero-cost stress-test data (cost audit confirmed this strategy would be irrational under paid APIs: $25 GLM / $130 Sonnet / $3,000+ Opus).
- **Approved and later executed**: Step 3 model independence experiment ("I think we should do that now").
- **Completed**: restore-failure diagnosis and fix; full-project cost audit (two revision rounds; operator confirmed final work estimate).
- **Operator suggestion (later implemented)**: add token metering so LOOP can self-report cost — "ensure LOOP never has this blind spot again."

## 2. Key technical concepts

- **restore-as-merge (hole-filling merge)**: snapshot import changed from id-upsert to identity-key merge (findFirst by cuid PK + natural unique key; skip on hit, create otherwise). Original id-upsert treated natural-key-overlapping, cuid-different rows as INSERTs → unique-constraint explosions.
- **Shared SQLite assumption broken**: worker (port 3004) and batch runner share `db/custom.db` → the live DB is never empty → "pristine empty DB" premise invalid. Only two learning tables carry natural unique keys beyond cuid: `SelfModelFile.filePath` and `LoopGoal.text` — the complete failure surface.
- **Mutation gate fail-closed**: worker control endpoints depend on `LOOP_API_KEY`; the batch runner's in-process loop path bypasses the gate by design.
- **Cost audit methodology**: DB-anchored call counts (3,522 attempts × 5-7 calls) × call profile (20-30k in / 2.5k out). Measured counts strictly separated from estimates. System had **zero token metering** (no usage table; worker.log rotated).
- **Measured anchors**: 3,236 commits (2,356 loop auto / 84 self-task / 796 interactive), 41 active days (10-24 → 12-07), 98.4k LOC, 3,522 mutation attempts, 9,423 self-predictions, 3,047 prophecies, 392 postmortems, 59 LLM call sites (22 files), 277 keepalive cron firings, 1,409 deleted files / 61 deletion commits, 1 stash ("loop-work-during-health-metrics-build"), 44 untracked upload/ artifacts.
- **git ≠ total workload** (operator-established): conversations contain uncommitted work; 1,409 deleted files are churn, not 1,409 independently developed files; uncertainty is **bilateral** (operator corrected: the model may overestimate — calls may not have reached the model, cache discounts, attempts may consume fewer calls).
- **Keepalive cron protocol**: healthz check → 200 replies 'healthy'; failure retries after 5s → 'healthy (recovered)'; process alive but failing → 'degraded but process alive'; no process → restart with specified command (never `bun run build`, never modify source, reply under 30 words).

## 3. Files and code

- **`scripts/loop-state.ts` (core fix)**: import changed from id-upsert to identity-key merge. Key code:
  ```ts
  const ALT_UNIQUE: Partial<Record<TableName, string>> = {
    SelfModelFile: "filePath",
    LoopGoal: "text",
  };
  // per row: identityKeys = [pk, alt?]; findFirst per key;
  // exists → skipped++ / continue; else model.create({ data: row })
  ```
  Verified: 2,003 rows committed, 111 skipped (learning history recovered: prophecy corpus, self-predictions 949 → 9,423, calibration data).
- **`scripts/loop-touch.test.ts`**: removed 3 unused variables (loop-produced dead code; ESLint hard errors).
- **`.zscripts/replay-model-independence.ts`**: eslint --fix stripped 6 stale eslint-disable comments; Step 3 script left lint-clean and runnable.
- **`.env`**: rewritten 12-06 20:15, now contains only `DATABASE_URL`; **LOOP_API_KEY and LOOP_UNLOCK_PIN lost** (root cause of gate lockout confirmed). `.env.example` confirms the loss surface is exactly these two gate secrets. LLM provider key lives in the LlmConfig DB row and was not lost.
- **`scripts/run-batch.ts`**: verified restore → preflight → heartbeat flow; dry-run all green.
- **Commit `42c19bd9`**: loop auto-commit (20:23:09) absorbed the operator-authored fix files (itself proof that "git history ≠ workload" — repair work misattributed as Self-enhancement).

## 4. Errors and fixes

- **restore failed: 1 (0 cycles)**: unique constraint `(filePath)` explosion → root cause shared DB + id-upsert → fixed as hole-filling merge; dry-run verified green.
- **preflight lint failure**: 3 hard errors (unused variables) + 6 stale disables → fixed to 0 errors.
- **LOOP_API_KEY / LOOP_UNLOCK_PIN lost**: `.env` rewrite confirmed as cause; **not re-set by assistant (operator secrets)**; required action reported.
- **Assistant's git commit pre-empted by loop auto-commit**: verified all fix files already landed in `42c19bd9`; no redo needed.
- **Operator corrections to audit (accepted)**: (a) git history cannot proxy interactive activity → session estimate corrected 80-120 → 100-160; (b) "uncertainty is one-sided" rejected → acknowledged models may deviate in both directions; evidence cannot establish the scale of missing work.

## 5. Problem solving

- Solved: restore mechanism under shared-DB architecture (empty-DB path unchanged); lint gate zeroed; learning history (2,003 rows) recovered; cost audit converged over two iterations to operator-confirmed estimate.
- In progress at compaction: mutation gate lockout awaiting operator restoring secrets.
- Delivered conclusion: **final cost estimate US$1,000 ≈ A$1,500** (low $600 / central $1,000 / high $2,000), low-medium confidence; total tokens ~470M in / ~26M out; phase split Oct ~12% / Nov ~53% / Dec ~35%; cost drivers: loop mutation calls ~60%, repeated context ~25-30%, self-prediction/distiller ~8%; repeated context = 62-68% of input tokens.

## 6. Operator messages (pre-compaction, listed)

1. (Continuation instruction) "Please continue the conversation from where we left off without asking the user any further questions. Continue with the last task that you were asked to work on."
2. Three keepalive cron firings (00:02 / 00:12 / 00:22, Job ID 563350; protocol per §2).
3. Pasted loop batch JSON: `"ok": false, "cyclesAttempted": 0, "preflight": {"typecheck": false, ...}` (preflight failure report that triggered the lint-gate repair).
4. (Further pre-compaction exchanges summarized in §1-§5 above.)

---

# Part 2 — Post-compaction history (near-verbatim)

## Turn 1 — OPERATOR

> Do you think due to chat length I should re build again on z.ai ?  And how ?   No need to code

**Tool activity:** checked what survives a rebuild on disk (docs/, git log, worklog tail, .env key names, tool-results/). Found: Step 3 experiment already run and documented (`docs/SECTION14-MODEL-INDEPENDENCE-RESULT.md`, raw `tool-results/replay-run.jsonl` referenced but missing); token metering already committed at HEAD (`61264159`, live-verified); `.env` still missing gate secrets. Wrote `docs/COST-AUDIT-2026-12.md` (the audit existed only in chat) and `HANDOVER.md` (boot-from-disk pack).

## Turn 1 — ASSISTANT

Good question — and my answer is **yes, rebuild now**, but do it safely. I just checked what survives a rebuild and what doesn't.

**What I found on disk just now (good news):**
- Step 3 model-independence experiment is already DONE — `docs/SECTION14-MODEL-INDEPENDENCE-RESULT.md` exists (though its raw data file `tool-results/replay-run.jsonl` is missing)
- Token metering is already DONE — commit `61264159` at HEAD, live-verified, with `/api/self-enhance/usage`
- Restore fix, lint fixes, learning history: all committed to git (3,236 commits)
- `.env` still has only `DATABASE_URL` — `LOOP_API_KEY` / `LOOP_UNLOCK_PIN` still missing (that one's yours to restore)

**The one gap: the cost audit exists ONLY in this chat.** Nothing else of importance is chat-only. So before anything else, I'm persisting it plus a handover document.

Both files were written:
- **`docs/COST-AUDIT-2026-12.md`** — the full audit: US$1,000 ≈ A$1,500 central (low $600 / high $2,000), ~470M in / ~26M out, phase split, cost drivers, the locked decision on compile gating.
- **`HANDOVER.md`** (project root) — system snapshot, what was recently done, standing decisions marked "do not relitigate," the pending list, and a ready-to-paste boot prompt.

**Yes — rebuild now, and you're doing it at the right moment.** Three reasons:

1. **You already burned the context buffer once.** This session is running on a lossy summary, not the full history. Every continuation degrades detail further.
2. **You're at a natural phase boundary.** Audit closed, restore fix committed, Step 3 experiment done, token metering live. Nothing is mid-flight.
3. **Rebuild is nearly free** — because almost everything lives on disk already: 3,236 commits, the DB, the loop's own `worklog.md`, result docs, scripts. "Rebuilding" is not rebuilding the system. The loop keeps running on its own processes regardless.

**What survives vs. what dies:**

| Survives automatically | Dies with the chat |
|---|---|
| All code + git history | Conversational decisions and rationale |
| Database, learning history | The cost audit (was chat-only) |
| Docs, worklog, scripts | Session-scoped cron jobs (keepalive) |
| The running loop itself | Fine memory of your corrections |

**How to rebuild — four steps:**

1. **Now**: restore `LOOP_API_KEY` and `LOOP_UNLOCK_PIN` into `.env` at some point (your secrets, still missing). No rush; the gate just stays locked until then.
2. **Open a new chat** in this same workspace.
3. **First message**: paste the boot prompt at the bottom of `HANDOVER.md` — it tells the fresh session to read from disk and continue from the Pending list instead of re-deriving history.
4. **In the new chat**, ask it to recreate the keepalive cron (session-scoped; the protocol is written into HANDOVER.md).

**Going forward — three habits so you don't end up here again:**

- **Keep artifacts in files, not chat.** Big conclusions get written to `docs/`, the chat stays lean.
- **Rebuild at phase boundaries, not mid-task.**
- **Treat the context-summary notice as the trigger** for a planned rebuild soon after — not a reason to keep grinding this session indefinitely.

The disk is ready. The preview of the app stays untouched throughout.

## Turn 2 — OPERATOR

> No need for code or edit.
>
> The question isn't simply how much intelligence LOOP consumed. It's how much capability it acquired learnt

**Tool activity (read-only):** read the full Step 3 result doc; listed DB tables; read MutationCorpus gate-outcome distribution, Lesson stock with helped/hindered/score/active stats, MetaParam rows, SelfPrediction calibration curves and month-over-month calibration.

Key query results:
- **Gate outcomes (3,522 attempts):** llm-unavailable 1,499 (42.6%), typecheck-fail 560, error 504, **enhanced 368 (10.4%)**, no-change 186, test-fail 112, deferred 87, other 69, truncation 61, skipped-too-large 52, debate-fail 23, stopped 1.
- **Lesson stock (16 total):** observations 6,404 — helped 1,864 (29%), hindered 4,540; 14/16 deactivated, 2 active (both net-hindered, score 0.29 < PRUNE_SCORE 0.35).
- **MetaParam:** 5 seed params + 1 runtime state + IDEA_TEMPERATURE seed; A/B fields (trialPassRate/baselinePassRate) present; **zero accepted parameter changes** in the system's life; tuner fired once (tuner-cycle-1450).
- **SelfPrediction calibration (7,406 scored pairs):** 0.1→6.0%, 0.2→16.8%, 0.3→24.0%, 0.4→41.2%, 0.6→51.2%, 0.8→75.0% — monotone, stable Nov→Dec.
- Corpus limitation: 1,522 of 3,522 rows have NULL createdAt (restore-era artifact) — full-corpus weekly trends unrecoverable.

## Turn 2 — ASSISTANT

Now I have the full evidence. Here is the other side of the ledger — the capability audit.

**The yield line first — the uncomfortable baseline:** 3,522 attempts produced **368 accepted enhancements — 10.4% overall**. And 1,499 of those attempts (42.6%, `llm-unavailable`) never reached a model at all. Of *reachable* attempts, 18.2% passed. This baseline is corroborated three ways: the corpus, the self-prediction outcomes (16%), and the tuner's own recorded baseline (15.4%). It also vindicates the bilateral-correction from the audit: a huge fraction of spend-question marks resolved to *no model call at all* — the true central estimate is more likely below $1,000 than above.

**What it demonstrably acquired:**

1. **A calibrated self-model — the strongest, proven asset.** Monotone confidence→pass-rate: 0.1→6.0% (4,099 predictions), 0.3→24.0%, 0.4→41.2%, 0.6→51.2%, 0.8→75.0%. 12x discrimination, stable across months. Honest caveat: whether learned or designed matters less than that it is real, stable — and **unused**.
2. **A rejection gauntlet.** The mechanical gates grew into a multi-layer chain (structural validator, dangerous-gate, ratchet, AST diff, security probes). Owned, permanent, compounding.
3. **Truth-maintenance over its own knowledge.** The Lesson scorer measured its own injected "wisdom" across 6,404 observations: **helped 29%, hindered 71%** — and pruned 14 of 16 lessons. The two survivors are still net-harmful by its own score. Knowing what *not* to believe is capability.
4. **Forensic method.** The Step 3 replay cost approximately zero and produced the single highest-value knowledge: the failure fingerprint is **process-owned** — ~10% deterministic fence-escape bug, a smaller provider-variance class (~11pp delta), and the tribunal as a major surviving rejection source.

**What its own instruments say it did NOT acquire:** skill (pass rate flat; hot files burned 19x each on a deterministic defect); transfer (fence defect fixed in `debate-llm.ts`, never routed to the enhance extractor); self-tuning (A/B machinery, zero accepted changes).

**The synthesis:** **LOOP did not learn to code better. It learnt to know itself, to reject itself, and to investigate itself.** The skill layer is rented and flat; the control layer is owned and real. Per dollar, the cheapest activities (postmortems, the zero-cost Step 3 replay) produced the most durable capability, while ~60% of spend went into the attempt layer whose yield didn't move.

And the sharpest single finding: **its best acquired asset is decorative.** The 0.1-confidence bucket is 55% of all predictions at a 6% pass rate — skipping it would have avoided roughly half of all attempt-side spend while losing only ~21% of passes. The oracle exists, is calibrated, and the selection policy doesn't act on it.

## Turn 3 — OPERATOR

> Nonneed to code.
>
> can loop improve its accepted-enhancement rate without increasing external intelligence consumption ?
>
> That suggests LOOP has knowledge storage and knowledge evaluation, but insufficient knowledge distribution

## Turn 3 — ASSISTANT

Yes — and the evidence on disk lets us put a number on it, not just a vibe. The accepted-enhancement rate is not model-limited. It is distribution-limited. Same rented intelligence, routed better, plausibly 2-3x the yield, with external consumption flat or lower.

**Your diagnosis is right, with one sharpening:** Storage: yes. Evaluation: yes. Distribution — here's the sharpening — **the loop does have one distribution channel, and it's the worst one available: prompt injection.** It "distributes" knowledge by mailing it to the model as text, every cycle, and hoping the model reads and obeys. Its own evaluator scores that channel at 29% helped, and pruned 14 of 16 lessons.

What's missing is **machine-side distribution** — knowledge that changes the loop's own behavior deterministically, without passing through the model at all. Five dead channels:

1. **Selection — the calibration oracle is unused.** 55% of predictions sit at 0.1 confidence with a 6% pass rate. Gating selection on stored confidence takes the scored-stream pass rate from 16.1% to **28.6%** by arithmetic alone. The plumbing half-exists (87 deferred attempts, `skipProbe` field); the oracle was never wired into it.
2. **Preparation — per-target history is stored but not read back.** `reflection.ts` and `dreamer.ts` burned 19 attempts *each* on a defect the corpus already knew about. Precondition reads before each attempt kill the repeat-burn class with no model involvement. Mechanical waste classes (no-change 186, truncation 61) are ~7% of attempts that consumed full model calls to produce nothing.
3. **Transfer — fixes don't route between call sites.** The fence-escape fix exists in `debate-llm.ts`; the identical defect class kept burning the enhance extraction path for weeks. Knowledge of a defect *class* should carry a routing table.
4. **Feedback — tribunal verdicts don't reach generation.** The biggest headroom signal: identical prompts through mechanical gates alone pass at **57-73%** in the replay; the live pipeline passes at 16-18%. The 40+ point gap is tribunal + test gates — process, not IQ.
5. **Action — evaluation never reaches parameters.** MetaParam A/B machinery ran once and accepted zero changes in 3,522 attempts.

**The honest ceiling:** stack the levers and the rate plausibly lands in the 30-45% range on reachable attempts — without one additional model call. The floor distribution cannot touch: the provider-variance class (~11pp delta) and genuinely hard type errors.

**Why it never built this itself:** the loop's reward signal counts *accepted enhancements* — so it optimizes attempts, not attempt-selection. Nothing rewards a skipped attempt. The cheapest lever in the whole system is invisible to its own scoreboard. That's an incentive blind spot — the machine-side distribution channel would have to be operator-installed, like the metering was.

One sentence version: **it built a library and a critic, but its only librarian is the model itself — and every read the librarian makes is billed.** The knowledge it needs to double its yield is already in the building.

## Turn 4 — OPERATOR

> That last sentence is probably the strongest description of LOOP's current architectural limitation:
>
> > It built a library and a critic, but its only librarian is the model itself — and every read the librarian makes is billed.
>
> I think this analysis goes one step further than my previous assessment. It identifies why LOOP can accumulate knowledge without becoming proportionally better at using it.
>
> **The distinction is between intelligence used to make a decision and stored knowledge used to constrain a decision.**
>
> The latter doesn't need another LLM call.
>
> ### The five channels, ranked by significance
>
> | Channel | What it changes | My assessment |
> | --- | --- | --- |
> | Selection | Which attempts are worth making | Highest immediate return |
> | Preparation | Prevents repeating known failures | Very high |
> | Transfer | Applies fixes across equivalent call sites | High |
> | Feedback | Uses rejection evidence to shape generation | Potentially highest long-term return |
> | Action | Converts evaluation into parameter changes | Essential for adaptation |
>
> I would actually separate feedback from the others. Selection, preparation and transfer can largely be deterministic database operations. Feedback is more complicated because tribunal verdicts must be classified correctly before they influence future generation.
>
> ### One thing I would challenge
>
> The projected 2–3x yield is plausible, but the 28.6% figure is a retrospective calculation, not a demonstrated result of deploying the selection policy.
>
> There are three things to establish:
>
> - Whether the confidence scores are available before the relevant selection decision.
> - Whether the 945 accepted outcomes remain representative after filtering.
> - Whether redirected attempts produce comparable results rather than simply moving the failure elsewhere.
>
> Likewise, the 30–45% ceiling is a hypothesis, not yet an observed capability.
>
> That distinction matters because LOOP should not learn to manufacture impressive metrics.
>
> ### What I find most important
>
> Your explanation of the reward signal.
>
> LOOP rewards accepted enhancements. It doesn't adequately reward avoiding an unnecessary attempt.
>
> That's a fundamental difference between:
>
> - A system that learns to produce more successful changes.
> - A system that learns when not to attempt a change in the first place.
>
> The second is much closer to resource-efficient autonomy.
>
> ### What I would do next
>
> I would install one operator-level capability first: **a deterministic decision layer between target selection and LLM invocation.**
>
> It would consult:
>
> 1. Confidence history.
> 2. Previous failure fingerprints.
> 3. Target-specific failure counts.
> 4. Known defect registries.
> 5. Available provider capacity.
>
> It would then decide whether to attempt, defer, reroute or refuse.
>
> Crucially, it should record the decisions and their counterfactual outcomes so we can measure whether the new layer actually improves yield.
>
> No replacement of the existing mutation engine. No new model. No unnecessary architectural expansion.
>
> **And there's an interesting consequence:** if this works, LOOP's first meaningful reduction in dependence on external intelligence won't come from building its own LLM. It'll come from needing to ask external LLMs fewer stupid questions.
>
> That's a very measurable step towards your larger objective.

**Tool activity (read-only):** ran the temporal-causality test — joined each corpus attempt to the latest prediction created strictly BEFORE the attempt decision.

Results:
- **Coverage:** 2,000/2,000 dated attempts (100%) had a strictly-earlier prediction with non-null confidence. Condition 1 established: the signal exists at decision time.
- **Prospective calibration (decision-time confidence → actual pass):** 0.1→16.4% (n=456), 0.2→20.9% (n=220), 0.3→27.4% (n=62), 0.4→35.0% (n=123). Monotone ordering survives; magnitude compresses (~2.1x spread vs ~12x retrospective). Zero attempts carry decision-time confidence ≥ 0.5.

## Turn 4 — ASSISTANT

Your challenge was correct, and the data just settled it — not in my favor.

**Condition 1: established, and it changes the math.**

**Availability — confirmed.** All 2,000 dated corpus attempts have a strictly-earlier prediction for the same file (100% coverage). The confidence signal exists in the decision stream.

**But the prospective curve is not the retrospective curve:**

| Confidence at decision time | Attempts | Actual pass rate | (Retrospective said) |
|---|---|---|---|
| 0.1 | 456 | 16.4% | 6.0% |
| 0.2 | 220 | 20.9% | 16.8% |
| 0.3 | 62 | 27.4% | 24.0% |
| 0.4 | 123 | 35.0% | 41.2% |

1. **The ordering survives** — monotone at decision time. The signal is real and available where it matters.
2. **The magnitude compresses hard.** The retrospective 28.6% was an artifact of joining the wrong population (prediction *pairs*, not attempts). Corrected trade for a naive skip-all-0.1 policy: **-53% of attempts, but -41% of passes, rate 21.0% → 26.2%**. Positive, but nowhere near "nearly double."
3. **Zero attempts carry decision-time confidence ≥ 0.5.** The loop never enters a mutation while believing in it — your reward-blind-spot diagnosis, visible in the confidence distribution itself.

So the honest position is yours: the deployed gain is an open empirical number. The 30-45% ceiling stays a hypothesis.

**Which is exactly why the decision layer needs one property you didn't name:** counterfactual recording has a paradox — to know what a refusal cost you, you must sometimes execute what you refused, but executing every refusal burns the savings. Resolution: a **fixed measurement tax** — a small randomized sample of refuse/defer decisions (say 10%, capped) executes anyway as control probes, outcomes in the same ledger. Costs ~5% of total spend against ~50% savings, and makes the policy self-validating by construction. It answers all three conditions: availability (proven above), representativeness (probes measure what filtering costs), redirect quality (reroute outcomes recorded, all four verbs in one ledger). It also finally gives the MetaParam A/B machinery its first customer — the layer's own thresholds become the first things it legitimately tunes.

**Three installation notes:**

- **Trust level matters.** Install at operator tier, same wipe-proof pattern as the mutation gate / unrestricted-files toggle. The loop won't build what doesn't score, and it won't *preserve* what doesn't score either. A layer that converts commits into refusals is exactly what a future self-modification would be incentivized to weaken.
- **The provider-capacity input is double-valued.** The 1,499 llm-unavailable rows entered the corpus as *failures* and fed the lesson evaluator, polluting helped/hindered statistics with failures unrelated to injected lessons. Refusing when capacity is absent protects spend *and* the integrity of the evaluation channel.
- **Feedback stages deterministically first.** Step 3 already produced a mechanical taxonomy: fence-escape is regex-detectable (triple-backtick runs), truncation has a signature, TS2339/TS2345 form a class. Those classify with zero intelligence and can become registry entries and preconditions now. Semantic tribunal-verdict classification is the residual, taken later.

**The number that makes this real:** the metric of record is **calls (and tokens) per accepted enhancement** — directly queryable via the LlmUsage meter already at HEAD. Baseline it today, deploy the layer, and the delta is the answer, with the probe tax keeping the denominator honest. The system's first measurable step away from external dependence won't be a model it owns — it will be a question it no longer asks.

## Turn 5 — OPERATOR (this request)

> Can you create a text that's downloadable of our entire chat history please in this chat no need to edit system.

**Assistant response:** this archive. Created as a standalone document at `CHAT-HISTORY-2026-12-07.md` (project root); no system code touched.

---

## End of archive — cross-references

- `HANDOVER.md` (project root) — boot-from-disk pack for a fresh chat; contains the pending list and standing operator decisions.
- `docs/COST-AUDIT-2026-12.md` — the full retro cost audit (previously chat-only, now persisted).
- `docs/SECTION14-MODEL-INDEPENDENCE-RESULT.md` — Step 3 experiment result (raw data file missing from disk; doc authoritative).
- Open operator decisions at export time: (1) restore `LOOP_API_KEY` / `LOOP_UNLOCK_PIN` to `.env`; (2) the Step 3 "Option A" extractor hardening (recorded open in the result doc); (3) design/instalment of the deterministic decision layer with measurement tax as discussed in Turn 4.
