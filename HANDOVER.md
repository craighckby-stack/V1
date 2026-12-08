# HANDOVER — boot-from-disk pack for a fresh chat

> Purpose: this file lets a brand-new chat take over the operator/assistant role
> without re-deriving history. Read this FIRST, then work from "Pending".
> Written 2026-12-07 before a planned session rebuild. No code changes are part of this file.

## What this system is (60 seconds)

LOOP: a self-enhancement system running on this Next.js 16 project. Loop worker on port 3004
(batch runner executes cycles in-process), loop-ws on 3003, shared SQLite at `db/custom.db`.
All mutations pass a fail-closed mutation gate keyed on `LOOP_API_KEY` (external endpoints);
the in-process batch runner path bypasses it by design. Own worklog: `worklog.md`.
Audit trail: git (3,236+ commits) + postmortems/ + DB (predictions, prophecies, postmortems).

## Recently completed (2026-12-05 → 12-08)

0b. **"Fix all" session (2026-12-08, operator directive)** — the three standing gaps, closed:
   (a) **Episodic runner unblocked** — it had NEVER completed a cycle (every heartbeat since 12-06:
   `restore failed: 1`). Root cause from real Actions logs: the schema's only cross-table FK
   (`MutationCorpus.postmortemId → Postmortem`) dangled in the fresh CI DB because postmortems
   never traveled. Now: Postmortem exports (uncapped, before MutationCorpus), import-side FK
   fallback (NULL dangling refs, = onDelete:SetNull), absent-table tolerance for snapshots that
   predate a table, and run-batch's swallowed exit code fixed (`process.exitCode` — Actions steps
   were green while heartbeats said ok:false). Stale loop-state/ untracked from main; retired PIN
   dropped from loop.yml. Verified in two fresh clones (old snapshot: 2,198 rows restored; new
   format: 1,807 committed/1,416 skipped/0 nulled). (b) **Step-3 Option A implemented** —
   fence-aware extraction in agent-llm.ts (CommonMark rule: fence delimiters start their own line;
   mid-line ``` runs are content; close ≥ opener length). Kills the deterministic
   fence-escape COMPILE_ERROR class (50/481 rows, reflection.ts/dreamer.ts 19-22× retries).
   8/8 repro cases; trailing fences not swallowed. (c) **Lesson verdict rule** —
   `auditLessonOutcomes()` measures each lesson's pass rate DELTA vs the corpus baseline
   (min sample 25, harm ≤ -5pp → judgment deactivate / procedure demote to advisory, measurement
   recorded in revocationReason); runs at every distillation. IMPORTANT: the 12-07 "2 net-harmful
   survivors" claim was REFUTED — both procedures are +8.8pp over 897 attempts (21.6% vs 12.8%
   baseline); the old verdict used absolute score with no counterfactual. Today's audit: 0 actions.

## Recently completed (2026-12-05 → 12-08, earlier)

0. **UI hardening + full button E2E + keys installed + pushed (2026-12-08)** — operator-directed
   session. Fixed 4 broken controls: (a) manual-runner `finishManual` now sends repo+branch
   (every call used to 500 — no manual feedback ever landed; verified 200 live);
   (b) gemini-panel cfg-init dead guard removed (STATUS/REBOOT/CLEAR buttons were permanently
   hidden); (c) nvidia-panel polls no longer run while closed; (d) `verifyNvidiaKey` probe was
   missing its `messages` array — every key failed verification with NVIDIA 422 content-screen.
   Also: llm-config 404 treated as valid empty state (no console spam); new `ast-diff-modal.tsx`
   restores the two dead [View AST Diff] buttons; `ws live/idle` header chip finally delivers the
   socket-indicator promise; stale duplicate `executeCommand` dispatcher (~780 lines) deleted from
   console-commands.ts; mobile fixes (banner stats wrap, cfg input shrink, self-model table
   overflow-x, TARGET modal gutter). Keys: operator-rotated NVIDIA nvapi key installed + NVIDIA-verified
   (sealed); gate secrets restored by operator in .env (item below DONE); GitHub push used operator
   token (one-off URL, not persisted). main↔origin/main divergence RESOLVED (merge commit `7df9eabf`,
   absorbed 6 remote gemini-prefetch runs) and PUSHED (`bb3ef030..fe1cb74a`). E2E browser-verified:
   freeze/unfreeze(PIN), unrestricted/restrict(PIN), start/stop, purge-PAT full real cycle + recovery
   via CONFIG CONNECT & PUSH, oracle generate/evaluate, red-team dry-run, secret-scan BLOCK, reboot,
   manual 6-stage gauntlet COMPLETED/APPROVED, task propose→deny, answer validation, 375px mobile fit.

1. **restore-as-merge fix** — `scripts/loop-state.ts`: snapshot import was id-upsert; under the
   shared-DB architecture (live DB never empty) natural-key rows with different cuids exploded on
   unique constraints (`SelfModelFile.filePath`, `LoopGoal.text` were the whole failure surface).
   Now identity-key merge: findFirst on cuid PK or natural unique key → skip if exists, else create.
   Verified: 2,003 rows committed, 111 skipped; learning history recovered (self-predictions 949 → 9,423,
   prophecy corpus, calibration data). Empty-DB behavior unchanged.
2. **Lint gate zeroed** — `scripts/loop-touch.test.ts` dead variables removed; 6 stale
   eslint-disable stripped from `.zscripts/replay-model-independence.ts`.
3. **Model independence experiment (Step 3) — RUN, done.** Result doc:
   `docs/SECTION14-MODEL-INDEPENDENCE-RESULT.md` (39/39 pairs, exact-prompt replay across
   zai/nvidia/gemini legs through the loop's own gates). NOTE: raw data `tool-results/replay-run.jsonl`
   referenced by the doc is missing from disk — only the result doc survives; regenerate if raw needed.
4. **Token metering — DONE** (commit `61264159`): every LLM call lands an `LlmUsage` row
   (provider, model, measured in/out/cached tokens, list-price cost estimate, correlation keys,
   outcome). Endpoint: `GET /api/self-enhance/usage`. Verified live.
5. **Retro cost audit — delivered and now persisted**: `docs/COST-AUDIT-2026-12.md`.

## Standing operator decisions (locked — do not relitigate in a new chat)

1. **No compile-error pre-submission gating.** The 479 COMPILE_ERRORs are intentional free
   failure data ("burn one to the ground until it stops working, it's free").
2. Git history is NOT a proxy for workload (uncommitted work exists; deletion commits are churn;
   auto-commits can absorb operator-authored work, e.g. `42c19bd9`).
3. Uncertainty in estimates is bilateral — models may over- or under-count; say so explicitly.
4. Operator secrets (`LOOP_API_KEY`) are the operator's — never invent/set them.
   (`LOOP_UNLOCK_PIN` was RETIRED 2026-12-08: unfreeze + unrestricted are PINless
   now, dangerous directions guarded by UI confirm dialogs; see README table.)

## Pending (work from here)

1. ~~**Operator action — restore gate secrets**~~ DONE 2026-12-08, then MOOT the same day:
   `LOOP_API_KEY` restored+rotated by the operator (still active); `LOOP_UNLOCK_PIN` was
   restored but then RETIRED (unfreeze/unrestricted are PINless — see rule 4).
2. ~~**Review Step 3 result**~~ DONE 2026-12-08 ("fix all"): Option A implemented
   (fence-aware extraction in agent-llm.ts — see item 0b). The provider-delta
   question stays open only as observation; the measured lever was process.
3. **Watch the new usage meter** (`GET /api/self-enhance/usage`) for the first weeks — it
   replaces forensic cost audits forever.
4. **Recreate the keepalive cron in the new chat** (cron jobs are session-scoped). Protocol:
   check healthz → 200 'healthy'; fail → retry 5s → 'healthy (recovered)'; process alive but
   failing → 'degraded but process alive'; no process → restart with the specified command.
   Never `bun run build`, never modify source in a keepalive, reply under 30 words.
5. Optional: regenerate `tool-results/replay-run.jsonl` if raw Step 3 data is ever needed.
6. Two pre-existing test failures (not from 12-08 session): fleet-harvester `core.test.ts`
   deriveLogPaths; `api/target/config/route.test.ts` "422 when no token" — now that a push-target
   PAT is stored again, that test's precondition (token absent) no longer holds. Fix = make the
   test stub its own token-less state, or accept as environment-dependent.

## Dev conventions that were active

- `bun run dev` on port 3000 (background), read `/home/z/my-project/dev.log` for server state.
- `bun run lint` for code quality (ESLint hard errors block the loop's preflight too).
- Prisma: edit `prisma/schema.prisma` then `bun run db:push`; DB file in `db/`.
- Never expose absolute localhost URLs in frontend fetches; gateway uses relative paths +
  `XTransformPort` for cross-port services; websocket via `io('/?XTransformPort=<port>')`.
- Preview for the user = Preview Panel (never localhost URLs in chat).

## Boot prompt for the fresh chat (paste as first message)

```
Read HANDOVER.md and docs/COST-AUDIT-2026-12.md in the project root, then
docs/SECTION14-MODEL-INDEPENDENCE-RESULT.md. Do not re-derive history — it is
all on disk. Continue from the "Pending" list in HANDOVER.md, starting with
whatever does not require my secrets. Ask nothing about past decisions; they
are locked in the handover.
```
