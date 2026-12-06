# Browser-Based Multi-LLM Intelligence Network — Stage 1 Discovery Report

**Project:** craighckby-stack/V1 (LOOP)
**Scope:** discovery only — no source changes were made.
**Method:** three parallel repository sweeps (browser/credentials, LLM provider layer,
ingestion/memory/scheduling/prior-art), every claim below cites live code inspected
2026-12-06, cross-checked against `upload/LOOP_independent_evaluation_2026-12-06.md`.

---

## 1. Existing capability inventory (the ten investigation areas)

### 1.1 Browser automation — in-repo runtime capability: ZERO

- No browser-automation dependency exists in any `package.json` (no playwright,
  puppeteer, selenium, chromium, chrome-remote-interface). `bun.lock` matches are
  transitive shadows only (`baseline-browser-mapping`, `browserslist`, an optional
  Next.js peer).
- **`skills/` IS git-tracked (167 files)** and contains `skills/agent-browser/SKILL.md`
  — documentation for the `agent-browser` CLI (vercel-labs, Rust/Node headless browser
  CLI: open/click/fill/snapshot/eval/cookies/network/storageState). This documents an
  **environment capability, not repo code**: the CLI is installed in the dev sandbox
  only, is referenced in `worklog.md` dozens of times as a *development-time UI
  verification tool*, and is imported or invoked by **zero** pipeline modules.
  GitHub Actions runners have no browser and no such CLI.
- `postmortems/` contains no browser incident; "headless" hits in
  `mini-services/fleet-harvester` and `scripts/run-batch.ts` mean "no dashboard",
  not headless browsers.

### 1.2 LLM provider adapters and selection — chain is real, but there is no registry

`src/lib/pipeline/llm/`:

| File | Role |
|---|---|
| `agent-llm.ts` (769L) | chain orchestrator + Z.AI SDK leg + shared 429 gate + serialized call queue + provenance recording + code-block extraction |
| `nvidia-direct.ts` (614L) | NVIDIA NIM REST leg (OpenAI-compatible), per-model circuit breakers, dead-model cooldowns |
| `gemini-direct.ts` (995L) | Gemini REST leg, geo-block proxy, per-model breakers, **prefetch queue/cache seam** |
| `debate-llm.ts` (340L) | 3-reviewer tribunal (Security/Architecture/Lead) on `llmComplete`, parallel `Promise.all`, `guidedJson` |

- Chain **NVIDIA → Gemini → Z.AI** confirmed in `performLlmComplete`
  (agent-llm.ts:424); unconfigured legs short-circuit `not-configured` at zero cost;
  leg failures are isolated.
- Entry contract: `llmComplete(opts): Promise<LlmCallResult>` (:367) —
  `{ok, content, rateLimited, modelUsed, providerUsed, fallbackFrom, attempts, latencyMs}`;
  ~10 call sites consume only this shape (task-executor, chat-task, dreamer,
  goal-engine, lesson-store, reflection, external-siphon, dropbox-ingester, debate-llm).
- **No provider interface, no registry**: the cascade is fixed control flow. Adding a
  leg today = editing `performLlmComplete`, a Prisma `LlmConfig` migration, and
  widening the `"gemini"|"nvidia"` union in the llm-config route. This is the one
  structural gap the proposed architecture must fill.

### 1.3 Quota / 429 / cooldown — layered and battle-tested

- Global gate: `COOLDOWNS_MS = [2, 5, 15, 30] min` escalating with strikes
  (agent-llm.ts:133, :716); Z.AI in-call retries (max 2, Retry-After honored ≤10s);
  `llmCooldownMs()` / `llmIsCoolingDown()` / `llmGateInfo()` (levels 1–4) expose it;
  gate state on `globalThis.__llmGateState` (Turbopack-safe).
- Per-leg: NVIDIA 15s per-model breakers + dead-model 10min cooldown + 60s recovery
  probes; Gemini 15s breakers, Retry-After parsed (capped 10min), geo-block 10min.
- `net-status.ts`: process-global OFFLINE tracker (3 consecutive network failures →
  offline; probe backoff 15s→5min; gates pushes). Not persisted, by design.
- All-unavailable → `{status:"deferred"}` (task-executor.ts:260-268) — a NEUTRAL
  outcome, never counted as failure: the corpus's 1,499 `llm-unavailable` rows
  prove the path is real and honest.
- Quota doctrine: DIRECTIONS.md:180-192 (backoff 10s→80s; "the API provider enforces
  the ceiling").

### 1.4 Request orchestration — and the repo's proven "external intelligence" queue

- Dispatch chain: loop cycle → `buildEnhanceContext` → prompt → `llmComplete`
  (temperature from `getIdeaTemperature()`); self-tasks via
  `generateTasks/claimNextTask → executeTask → executeViaLlm`; chat via
  `proposeTaskPlan/applyTaskPlan`.
- **`gemini-queue.jsonl` is not a runtime queue — it is the template we need.**
  When a Gemini call is geo-block-doomed, `enqueuePrefetch` (gemini-direct.ts:441)
  appends `{id:"auto-<sha256-16>", prompt}` (deduped, ≤50 pending); the
  `gemini-prefetch.yml` GitHub Action (cron 6×/day) answers them from an unblocked
  egress point and commits `cache/gemini/auto-<id>.json`; `geminiComplete` reads the
  cache FIRST (`readPrefetchCache` :420). Decoupled queue → batch consumer →
  content-addressed cache. This is exactly the shape an unattended browser-provider
  tier should copy.

### 1.5 Memory / provenance / lessons / postmortems — complete, do not duplicate

- `Lesson` (bandit-scored, kind: procedure|judgment|advisory, lapse-promotion to
  Operating Constraints; `getLessonsForPrompt`, `recordLessonOutcome`) + mirror to
  `memory/lessons.md`.
- `MemoryEntry` (trust-tagged knowledge: clean|failure|synthesis|contradicted; read
  by emg-rag and retention; `/api/memory/query`).
- `SelfModelFile`/`SelfPrediction` (UCB1 target bandit, Brier calibration).
- `Postmortem` (tamper-evident parentHash chain; constraints injected pre-mutation).
- `ProvenanceEvent` (append-only actor/artifact/verification; explicitly NEVER
  records prompts, cookies, session state, credentials — provenance-ledger.ts:4-7,
  :192).
- `ExternalGraft` + `graft-ledger.ts`: the existing external-knowledge workflow —
  candidate grafts (`status:"candidate"`, ≤1200 chars, evidence-cited) ride proposal
  prompts oldest-first, get marked injected, widen the proposal menu. Contracts:
  **concepts-never-code, data-not-instructions, read-only-until-gated**.
- `MutationCorpus`: attempt audit trail + digest/pass-rate-trend/failure-
  generalization views (Section-14 metric landed 2026-12-06, commit e97b211f).

### 1.6 Task scheduling and unattended execution

- `loop-worker` (mini-services/loop-worker, Bun :3004): pid-lockfile single-instance,
  `x-loop-key` gate, mirrors `/api/self-enhance/*` JSON exactly, runs the loop
  singleton directly. Server never imports the loop post-split — all access via
  `loop-worker-client.ts` (`workerFetch` + `ensureWorkerRunning` respawn).
- CI: `loop.yml` (cron 4-hourly, `run-batch.ts --cycles --minutes`, loop-state branch
  save/restore), `gemini-prefetch.yml` (6×/day), `loop-heartbeat-check.yml` (daily
  extinction detector), `provenance-check.yml` (PR/push test gate).
- Crash survival: `crash-budget.ts` → `.git/info/loop-crash-budget.json` →
  `ARMED-PAUSED` at boot; 60s recovery probe auto-resumes; oracle scheduler
  (5-min tick, `globalThis.__oracleScheduler`) evaluates due prophecies and skips
  ticks while the LLM gate is cooling.

### 1.7 Worker architecture and process boundaries — the isolation pattern is proven

The worker split (postmortem `system:operator-edit-module-reload.json`) established
the repo's rule: **long-lived, fragile subsystems live out-of-process with an HTTP
mirror, a pid-lockfile identity check, and a health-probe respawn — never on the
server's critical path.** A browser subsystem must follow this same pattern.

### 1.8 Authentication / credential / secret management — the template for session state

- `token-vault.ts`: AES-256-GCM sealed envelopes (`enc:v1:<iv>.<tag>.<ciphertext>`;
  `sealToken`/`openToken`/`vaultStatus`/`isSealedEnvelope`); 32-byte hex key at
  `.git/info/loop-vault-key` (0600, atomic write, wipe-proof, never committed);
  fail-open if `.git/info` unwritable.
- Key flow: operator pastes key in UI → `POST /api/self-enhance/llm-config` live-
  verifies (NVIDIA probe; Gemini `generateContent`, geo-block/forceSave handling) →
  `db.llmConfig.upsert` stores the SEALED key; GET lazily migrates legacy plaintext.
  Z.AI needs no key (platform SDK handshake).
- `secret-scan.ts`: pre-push gate — GitHub PAT/fine-grained/OAuth, OpenAI,
  Anthropic, Gemini, AWS, Azure, GitLab, Slack, Stripe, private-key patterns +
  Shannon-entropy fallback (≥4.0 bits/char on `token|secret|api_key|password =`);
  `duress.ts` auto-purges PAT tiers after 5 consecutive 401/403s and halts if a
  post-purge scan still finds secrets.
- `.git/info/` wipe-proof-never-committed convention: 10+ state files
  (vault key, push-state, armed-state ×2, crash-budget, operator-touch,
  mutation-freeze, hot-swap journal, tree lock, test-gate journal, dropbox manifest).
- **No cookie/storageState persistence exists anywhere yet** — but the vault +
  `.git/info` pattern is exactly what a Playwright `storageState` blob needs.

### 1.9 Prior browser-LLM designs, TODOs, postmortems — none exist

- Exhaustive repo-wide grep: no browser-LLM, ChatGPT/Claude/Grok/DeepSeek-as-backend,
  screen-scrape, or multi-LLM orchestration code, TODO, or design. DeepSeek appears
  only as fleet-harvester catalogue metadata; Claude only in ANALYSIS_PROMPT.md.
- Independently confirmed by the evaluation (§10, lines 592-606): "the browser-LLM
  orchestration idea appears **not implemented**"; the agent-browser skill "is
  browser automation capability, not proof of browser-based model orchestration."
  Its recommendation (§D): implement "as a provider adapter with strict session,
  quota, reliability and terms-of-service boundaries, **not as fragile screen
  scraping mixed into the core loop**."
- Closest integration postmortems: `system:push-divergence.json` ("never
  auto-discard remote content — reconcile deliberately") and
  `system:operator-edit-module-reload.json` (the worker-split lesson). No
  provider-incident postmortem exists yet — provider incidents live in code comments.

### 1.10 Multi-perspective machinery — partial

`debate-llm.ts` already provides three parallel independent reviewers with
schema-guided verdicts. What does NOT exist: cross-model comparison (agreement /
disagreement / unsupported-claim detection across DIFFERENT providers), role
allocation (researcher vs challenger vs alternative-investigator), or any notion of
per-provider quality history. The spec's Section 9 is a genuine gap, partially
covered by the tribunal.

---

## 2. Reusable components map (reuse, do not rebuild)

| Spec need | Existing asset | Reuse mode |
|---|---|---|
| Provider interface + result contract | `LlmCallOptions`/`LlmCallResult`, `llmComplete` queue + provenance | as-is for API legs; browser legs need an `errorKind` shim |
| Provider registry | **none** — fixed cascade in `performLlmComplete` | NEW seam, kept separate from the mutation gauntlet's chain |
| 429/quota/cooldown | agent-llm gate + per-leg breakers + net-status + route-cooldown | as-is; browser legs map their outcomes onto the same `errorKind` enum |
| Unattended request queue | `gemini-queue.jsonl` enqueue → workflow drain → `cache/gemini/` content-addressed cache | TEMPLATE (copy the pattern, not the file) |
| User-assisted provider setup | `/api/self-enhance/llm-config` route + [NVIDIA]/[GEMINI] UI panels + live key verification | TEMPLATE for a [BROWSER] panel + login-assist flow |
| Credential storage | `token-vault` sealed envelopes + `.git/info/` durable-never-committed tier | as-is: seal each provider's `storageState` blob |
| Secret hygiene | `secret-scan.ts` patterns + duress purge; provenance-ledger exclusion of session/credential keys | extend patterns to browser-session blobs; keep ledger exclusion |
| Untrusted-content hygiene | `prompt-scrub.ts` (`scrubSectionMarkers`), ingester framing contracts ("data, not instructions"), fence-scrub | mandatory pass on every captured response |
| Knowledge acquisition | `graft-ledger.ts` candidate lifecycle + `MemoryEntry` trust tags + lesson bandit + dreamer named-patterns | as-is: browser research becomes a siphon-grade graft source |
| Independent perspectives | `debate-llm.ts` tribunal | extend with cross-provider comparison stage |
| Knowledge-need detection | `curiosity-drive.ts` (operator-gated OFF), `dreamer.ts` idle tasks, `external-siphon.ts` study cycle | the "identifies an unknown capability" driver already exists |
| Unattended operation | loop-worker isolation + crash-budget + recovery probe + oracle scheduler + `.github/workflows` | as-is patterns; browser service joins as a sibling mini-service |
| Metrics/vitals | `boot/scan` vitals + `llm-config` lastUsed/lastError + provenance counters + `getPassRateTrend`/`getFailureGeneralization` | extend with Section-15 browser metrics |

## 3. Missing components (the honest build list)

1. **Browser driver runtime** — none in-repo. Options: (a) shell out to the
   `agent-browser` CLI (documented in `skills/agent-browser/SKILL.md`, available in
   the sandbox today; installable in CI via npm but headless-CI login is impossible
   anyway); (b) add playwright as a dependency of a NEW mini-service (not the main
   app). Either way it lives in an isolated process, never in Next.js.
2. **Provider registry / interface** — the structural seam `agent-llm.ts` lacks.
   Must be added WITHOUT entangling the mutation gauntlet's provider chain
   (protected, load-bearing).
3. **Browser session manager** — per-provider storageState capture/verify/refresh,
   expiry detection, challenge detection (CAPTCHA/login wall → operator request),
   auth-failure vs provider-unavailable distinction.
4. **User-assisted login flow** — an operator-attended step. HARD CONSTRAINT: this
   can only happen where the operator can interact (sandbox/local). CI runners can
   never authenticate interactively, and exporting session cookies to CI is
   forbidden by our own secret rules. The browser tier is therefore
   **operator-attended-environment-only**, at least initially.
5. **Per-provider DOM adapters** — selectors/flows per provider, treated as DATA
   (config), so DOM drift is repaired without code surgery; each adapter behind a
   kill switch.
6. **Response normalizer** — browser DOM → `LlmCallResult`-compatible record with
   provider/model/timestamp/completion/truncation/errorKind mapping + provenance
   fields (no credentials in any captured field).
7. **Synthesis/evaluation stage** — cross-source agreement/disagreement/
   unsupported-claim analysis feeding the existing tribunal; NOT majority vote.
8. **Session health monitor + provider quality history** — per-provider
   availability/latency/acceptance-rate counters (Section 15) persisted like
   `llm-config` lastUsed/lastError.
9. **Metrics wiring** — tokens-saved accounting (honest: estimated API-equivalent
   tokens per browser request), availability, auth-failure rate, retained-knowledge
   count, claims-verified count.

## 4. Proposed file structure (follows repo conventions; exact names at implementation)

```
src/lib/pipeline/intelligence/          # NEW seam — sibling of llm/, not inside it
  provider-registry.ts                  # IntelligenceProvider interface + registry + kill switches
  request-dispatcher.ts                 # task-category → provider allocation (Section 6)
  response-normalizer.ts                # browser/API responses → common record (Section 8)
  intelligence-evaluator.ts             # cross-source synthesis feeding debate-llm (Section 9)
  knowledge-extractor.ts                # claims/evidence/suggestions split → graft candidates (Section 10)

src/lib/pipeline/llm/browser-shim.ts    # maps browser outcomes onto errorKind/llm semantics (optional, Stage 5+)

mini-services/browser-agent/            # isolated browser process (loop-worker pattern)
  index.ts                              # Bun service, own port, pid-lockfile, health probe
  session-store.ts                      # vault-sealed storageState per provider (.git/info tier)
  providers/<provider>.adapter.json     # DOM adapters as DATA + minimal TS runner

prisma/schema.prisma                    # BrowserProvider config singleton (mirrors LlmConfig) + counters
src/app/api/intelligence/...            # operator routes: providers, login-assist, status
src/components/pipeline/browser-panel   # [BROWSER] panel mirroring [NVIDIA]/[GEMINI]
.github/workflows/browser-prefetch.yml  # OPTIONAL Stage 7: only if a workflow ever becomes useful
```

## 5. Dependency map (data flow)

```
Operator UI [BROWSER panel] ─login-assist→ browser-agent service ─storageState→ token-vault seal
                                                      │
LOOP research need (curiosity/dreamer/siphon/goal) ───┴→ request-dispatcher
        → provider-registry ┬→ API legs (existing llmComplete chain, unchanged)
                            └→ browser legs → mini-services/browser-agent → DOM capture
        → response-normalizer (prompt-scrub + data-not-instructions)
        → intelligence-evaluator (agreement/disagreement/unsupported; feeds debate-llm)
        → knowledge-extractor → graft-ledger candidates → MemoryEntry (trust-tagged)
        → existing gauntlet decides adoption (mutation gates, provenance, lessons)
Scheduling: batch script / oracle-scheduler tick; queue persistence: gemini-prefetch pattern
Metrics: provenance events + boot/scan vitals + llm-config-style lastUsed/lastError per provider
```

Authority boundaries stay exactly as they are: protected files, mutation gates,
operator PIN/freeze, duress, secret-scan. Browser output is candidate material
(siphon-grade) until the existing verification mechanisms say otherwise.

## 6. Risk assessment

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | **ToS / anti-bot**: ChatGPT, Claude, Gemini, Grok, DeepSeek consumer web UIs generally prohibit automated access; Cloudflare/CAPTCHA walls exist. The spec itself forbids bypassing them. | **Dominant** | Browser tier is OPTIONAL and best-effort; API chain remains primary; per-provider viability is MEASURED before any reliance (availability metric, Section 15); prefer documented integrations and providers with legitimate free APIs; a provider that repeatedly fails health/challenge checks is auto-disabled, not fought. |
| R2 | DOM drift silently corrupts responses | high | adapters as data + response-shape validation + per-provider postmortems after repeated structural failures |
| R3 | Session cookies are account credentials | high | vault-sealed storageState only; never committed, never logged, never in prompts/ledger; secret-scan patterns extended; duress purge covers session blobs |
| R4 | Prompt injection via captured web content (highest-injection channel we've ever had) | high | prompt-scrub mandatory; data-not-instructions framing; responses never auto-execute; claims separated from evidence (Section 8/9) |
| R5 | Browser process crash takes LOOP down | medium | mini-service isolation (loop-worker pattern); LOOP functions never depend on browser availability; deferred-not-failed accounting |
| R6 | Environment asymmetry: interactive login impossible in CI; exporting sessions to CI violates our own rules | structural (accepted) | browser tier runs ONLY in operator-attended environments initially; CI keeps API legs; design the registry so environment capability is a first-class provider attribute |
| R7 | "Browser = free/unlimited" fallacy | medium | usage caps per provider; tokens-saved estimated and REPORTED, not assumed (Section 15); honest counters or the feature doesn't ship |
| R8 | Duplication: rebuilding memory/synthesis/provider logic | medium | the map in §2 is binding: registry + adapters + normalizer are new; everything else plugs in |

## 7. Implementation plan (mapped to the spec's stages, adjusted to repo reality)

- **Stage 2 — Provider foundation**: add `src/lib/pipeline/intelligence/` (registry,
  dispatcher, normalizer interfaces) and `mini-services/browser-agent/` with the
  session manager + vault-sealed storageState + health checks. One provider max.
  The existing `llmComplete` chain is NOT touched.
- **Stage 3 — First integration**: choose the first provider EMPIRICALLY (smoke-test
  sandbox reachability + challenge behavior; candidates evaluated by measured
  availability, not brand). Operator-assisted login, full request→capture→normalize
  lifecycle demonstrated end-to-end in the attended environment.
- **Stage 4 — Multi-provider**: add adapters one at a time, each isolated and
  kill-switchable; one provider's failure must not affect another (the
  `performLlmComplete` leg-isolation pattern).
- **Stage 5 — Orchestration**: dispatcher role allocation (research / challenge /
  alternative / verify) + `intelligence-evaluator` cross-source synthesis feeding
  `debate-llm`. Only now consider a browser leg as an `llmComplete` fallback — and
  only behind the existing gate, measured for reliability.
- **Stage 6 — Learning**: browser research becomes a graft/siphon-grade source:
  candidates through graft-ledger → MemoryEntry trust tags → lesson bandit. Never
  auto-trusted; knowledge acquisition ≠ capability acquisition (the existing
  distinction).
- **Stage 7 — Unattended**: queue persistence + background scheduling +
  session monitoring, in the operator-attended environment, only after Stages 2-6
  pass verification.

### Stage-1 verdict

The spec's instinct is correct: ~90% of the surrounding machinery already exists and
is unusually good — the honest gap list is short (registry seam, browser runtime,
session manager, DOM adapters, normalizer, synthesis stage, metrics). The dominant
risk is not engineering but **provider terms and anti-bot reality**, which the spec
already acknowledges; the architecture answer is to make the browser tier an
optional, measured, kill-switchable supplement whose failures defer work rather
than degrade LOOP — reusing the deferred/llm-unavailable honesty the loop already
practices at scale (1,499 neutral rows). Start with ONE provider in the attended
environment; let the Section-15 metrics decide whether the tier earns expansion.
