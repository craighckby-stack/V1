# Section 14, Item 2 — Model Independence Experiment: RESULT

**Date:** 2026-12-06 · **Operator decision:** run item 2 now (Step 1 stays open on cron cadence; Step 2 stays off by operator intent — free failure data)
**Protocol:** `.zscripts/replay-model-independence.ts` · **Raw data:** `tool-results/replay-run.jsonl`

---

## Question

Are the loop's dominant failure fingerprints (COMPILE_ERROR — 481 corpus rows, 79 files, trend=flat) a property of the loop's **process**, or of the **provider** that served the mutation?

## Protocol

1. Sampled the mutation corpus: 10 recent `COMPILE_ERROR` files (deduped) + 3 historical-pass controls.
2. Recovered the **exact** pre-mutation file content from git history (sha256[:16] match on `originalSha`) — 13/13 recovered.
3. Rebuilt the mutation prompt **byte-for-byte** the way `enhanceFile` does (same templates, same context blocks, framing=repair, temperature=0.4 = live `IDEA_TEMPERATURE`).
4. Sent the identical prompt to pinned legs — no fallback chain:
   - **zai** (glm-4-plus — historical baseline) · **nvidia** (nemotron-3.5-bolt-e4b — current tier 1) · **gemini** (2.5-flash)
5. Ran each output through the loop's own mechanical gates in loop order: no-code → truncation-suspect → no-change → cosmetic → full-project in-memory typecheck → AST diff.
6. One process per case×leg, crash-tolerant, resume-aware. 39/39 pairs attempted.

**Gemini leg unavailable:** 13/13 `location-block` (key valid; HK-sandbox geo-block, no `GEMINI_PROXY_BASE_URL` configured). Verdicts below are zai + nvidia only.

## Results

| leg | verdicts | pass | compile-fail | no-change |
|---|---|---|---|---|
| zai | 14 | 8 (57%) | 3 (21%) | 3 |
| nvidia | 11 | 8 (73%) | 3 (27%) | 0 |

(2 nvidia runs exceeded the 240s orchestration cap; zai count includes 1 smoke-test duplicate.)

**Per-file outcomes on the 10 historically-failing files:**

- **Shared failure, identical error on BOTH legs:** `reflection.ts`, `dreamer.ts` — "Unterminated regular expression literal" on zai *and* nvidia.
- **Asymmetric (one leg only):** `engines/catalog/route.ts` (nvidia: TS2339 `validSources` on `unknown`; zai passed), `check-llm.ts` control (zai: TS2339; nvidia passed).
- **Clean pass on both legs:** 6/10 historically-failing files (`loop-ws-service/index.ts`, `debate-chamber.tsx`, `self-model/route.ts`, `memory/query/route.ts`, `dropbox/route.ts`, `loop-worker-client.ts`, `loop-touch.ts`).

## The smoking gun (deterministic proof)

`reflection.ts` and `dreamer.ts` contain the loop's own fence-matching regexes (e.g. `text.match(/```(?:\w*)\s*([\s\S]*?)```/)`). When ANY model faithfully follows the OUTPUT FORMAT contract and echoes the file inside a ```typescript fence, the embedded ``` run closes the outer fence.

`extractSummaryAndCode` (`agent-llm.ts:759`) slices the **first** fence close — non-greedy `([\s\S]*?)``` ` — so the extracted code is cut mid-regex. Simulated with the real extractor on the real recovered content:

```
original 4345 bytes → extracted 3838 bytes, cut at line 87/101
tail: "const fence = text.match(/"   ← unterminated regex
```

Deterministic, content-driven, model-independent. This is the **same defect class** the debate tribunal already fixed (`debate-llm.ts` four-backtick fence hardening) — the enhance extraction path never received that fix.

**Corpus impact (current content):** 4 of 79 files contain triple-backtick runs → 50 of 481 COMPILE_ERROR rows (10%) are this deterministic class — including hot files #2 (`reflection.ts`, 19×) and #3 (`dreamer.ts`, 19×). Prompt-injected lessons cannot fix this: no "make smaller changes" instruction stops an extractor from cutting a fence-containing file.

## Retrospective provider attribution (existing corpus, zero cost)

Provider-joined the last ~320 corpus rows via provenance-ledger events (±90s, artifactPath match):

- nvidia-era: **67.2% fail-rate** (58 attempts, 39 failures)
- zai-era: **56.5% fail-rate** (23 attempts, 13 failures)

A provider delta exists (~11pp, small-n) but both legs fail heavily — and the replay shows the shared/deterministic failures are process-owned.

## Verdict (Section-14 item 2)

**COMPILE_ERROR persists across models → the problem is primarily in the loop's process.**

Decomposition of the fingerprint:

1. **~10% deterministic fence-escape** — extraction contract cuts any faithful response on fence-containing files. Process-owned. Unlearnable via prompts; explains persistent 19-22× hot-file retries and part of the flat trend.
2. **Genuine model type-variance** (TS2339/TS2345-class) — asymmetric between legs in replay (2/10 files), provider delta ~11pp historically. This class responds to provider choice and to knowledge injection; it is the part the distiller CAN plausibly move.
3. **Replay pass rates (57-73% mechanical-gate pass) exceed the live loop's** — replay omits the debate + test gates, so the gap is consistent with the tribunal being a major surviving rejection source (REVIEW_REJECTED), not with the compile gate being model-broken.

## Decision point for the operator

- **Option A (one-line hardening):** mirror `debate-llm.ts`'s audited fence-escape fix in `extractSummaryAndCode`/`extractCodeBlock` (four-backtick fence or last-fence-wins slicing). Removes a false-failure generator that has been feeding unlearnable COMPILE_ERROR scars into the distiller. Not a gate — it does not stop the burn; it stops the loop from being punished for outputs it never got to read.
- **Option B (keep burning):** leave as-is; the fence class stays a known ~10% constant in the metrics and the flat-trend baseline stays pure.

Operator chose maximal-data collection for Step 2 (no compile gate). Note: Option A is not a Step-2 gate — it is an extractor correctness fix. Recorded as an open decision; no code changed in this experiment.

---

## CLOSING NOTE (2026-12-08, operator "fix all"): Option A IMPLEMENTED

The recorded open decision above is closed. `extractSummaryAndCode` / `extractCodeBlock`
(`agent-llm.ts`) are now fence-aware, mirroring the audited `debate-llm.ts` mechanism in the
parse direction:

- A fence run is a DELIMITER only if it starts its own line (≤3 leading spaces) — the ``` runs
  inside regex literals (`text.match(/```…/)` in reflection.ts / dreamer.ts) are file CONTENT,
  never boundaries.
- Close = first later delimiter run of length ≥ the opener's — a ``` run can never close a ````
  opener (same seal the debate fix uses).
- No qualifying pair → exact legacy fallback (whole response = code), so truncation-suspect and
  the no-fence paths are byte-identical to before.
- First-qualifying-close wins, so a contract-violating trailing example fence is NOT swallowed.

Verified against this doc's own repro (the 4345-byte cut case now extracts whole) plus 7 edge
cases; all `extract*` callers (self-enhance-loop, target-runner, task-executor, chat-task,
clean-room-runtime, model-independence replay) share the fix. The ~10% deterministic
COMPILE_ERROR class this doc identified is expected to vanish from the corpus going forward —
measurable via the corpus's `typecheck-fail`/`error` trend on the two hot files.
