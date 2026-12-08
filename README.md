# LOOP

> A Next.js app that **reads its own source code, asks an AI to improve one file at a time, runs every proposed change through a compiler + AST + debate gate chain, and pushes the survivors to GitHub** as one `loop-NN` branch per winning mutation. Failures become postmortems that constrain the next attempt. The loop can't rewrite its own OFF switch.

![Boot splash — BIOS POST with live vitals](./docs/screenshots/01-splash-post.png)

---

## What it is

LOOP is a program that edits **its own code** while it runs — and every edit has to pass a gauntlet of automated checks before it's allowed to land. Think of it as a careful mechanic working on a car while the engine is running: it proposes a tweak, a panel of inspectors checks the tweak doesn't break anything, and only then is it installed.

It is **not** a chatbot, and it is **not** an AGI. The AI only writes small, gated diffs to existing files. The cleverness is in the **gating** — the wall of automated checks that rejects anything broken, dangerous, or pointless — not in the generation.

**Is it safe?** It is forbidden from editing the files that control its own stopping logic, its judges, or its memory. It halts itself after 3 crashes of the same kind, after 24 hours without a human touch, or when the AI provider rate-limits it. You can always press `[STOP]`.

## Production checks

| Check | Status |
|---|---|
| `bun run typecheck` (root) | clean |
| `bun run typecheck:mini` (mini-services) | clean |
| `bun run lint` (eslint) | 0 problems |
| `bun test` | 866/866 pass (123 files) |
| Runtime | main `:3000`, loop-ws `:3003`, loop-worker `:3004`, fleet-harvester `:3010` — all healthy |

## Run it

```bash
bun install
bun run db:push
bun run dev

# In another terminal — the real-time stream mini-service
cd mini-services/loop-ws-service && bun run dev
```

Open the app in the **Preview Panel**. A 1980s-style CRT boot sequence fetches the system's own live vitals and stamps them in. Press **ENTER** to enter the terminal. Type `start`. Watch it work.

**The API-key gate.** Every mutating request (start, freeze, config, oracle, target, …) must carry the `LOOP_API_KEY` from the server's `.env` as an `x-loop-key` header. The first mutation from a fresh browser gets rejected with **401** and an amber **API LOCKED** panel appears bottom-right — paste the key there, click **UNLOCK**, and the browser stores it (localStorage) and attaches it to every later mutation automatically. The gate fails **closed**: with no key configured on the server, mutations are refused with 503 rather than allowed. This is API authentication, not a password — it exists so that only someone with the server's `.env` can drive the loop.

To make mutations land on GitHub, type `config` (or click `[CONFIG]`) and paste a classic GitHub PAT (repo scope) + `owner/repo`. The PAT is sealed at rest with AES-256-GCM the moment it lands; later boots auto-connect with zero operator input.

## Console commands

`start` · `stop` · `status` · `about` · `help` · `trigger` · `task` · `tasks` · `push` · `config` · `cfg` · `target` · `oracle` · `rea` · `answer` · `provenance` · `benchmark` · `policy` · `memory` · `skip` · `rescan` · `scan` · `files` · `list` · `logs` · `queue` · `run` · `veto` · `dropbox` · `autofork` · `clear` · `cls` · `exit` · `quit`

The header buttons open the feature panels: `[START]`, `[STOP]`, `[CLEAR]`, `[CONFIG]`, `[TARGET]`, `[NVIDIA]`, `[GEMINI]`, `[ORACLE]`, `[SELF-MODEL]`, `[DEFENSE]`, `[BRANCHES]`, `[MERGE-BACK]`, `[FREEZE]`/`[UNFREEZE]`, plus a `LOOP ●` heartbeat.

---

## How it works

### The gate chain (in order, every proposed change runs through all of these)

1. **Path guard** — protected-file + scaffolding rules; the loop can never touch its own judges, its OFF switch, or the schema.
2. **Content guard** — forbidden-token scan; empty/whitespace diffs rejected.
3. **Sanitizer** — prompt-injection scrub + marker normalization.
4. **In-memory typecheck** — TypeScript Compiler API parses the candidate before anything touches disk.
5. **AST diff gate** — a semantic diff (not text diff) classifies the change; a change that only edits comments or drops exports is scored down.
6. **Gauntlet** — full `bun test` + eslint + typecheck in a tree-lock sandbox copy.
7. **Debate tribunal** — independent LLM judges (prosecutor / defender / neutral) must reach consensus.
8. **Commit + push** — one `loop-NN` branch per winner, HEAD-based push, merge-back is a reviewed, typecheck-gated operator action.

### The TARGET pipeline

The 6-stage TARGET gauntlet points the machinery at an external repo: **fetch file → sanitize → reason (LLM rewrite) → AST gate → debate → push to `<branch>-evolution`**. Runs are recorded in the `PipelineRun` table with a terminal verdict per run (`COMPLETED` / `REJECTED` / `HALTED` / `SANITIZED_APPLIED`) — there is no ambiguous in-flight state left behind. `target dry [--main]` rehearses the full chain without landing anything; every proposal passes the same gates as self-mutations.

### Multi-provider LLM + token metering

The loop runs on a provider chain — **NVIDIA NIM first, then Gemini, then Z.AI** — with direct clients per provider (`src/lib/pipeline/llm/`). Keys are pasted in the `[NVIDIA]`/`[GEMINI]` panels and sealed at rest; the primary Z.AI key auto-injects at server boot. Every LLM call the system makes lands an `LlmUsage` row (provider, model, measured in/out/cached tokens, list-price cost estimate, correlation keys, outcome), queryable at `GET /api/self-enhance/usage` — cost accounting is measured at the source, not reconstructed after the fact.

### Architecture

```
┌───────────────────────────── Next.js app (:3000) ─────────────────────────────┐
│  src/app/page.tsx                full-screen BIOS terminal (single route)     │
│  src/app/api/                    30 route groups — status, gates, oracle, …   │
│  src/lib/pipeline/core/          gates, tree-lock, atomic file, secret-scan   │
│  src/lib/pipeline/autonomous/    the self-enhance loop, push-target, policy   │
│  src/lib/pipeline/oracle/        prophecy generation + evaluation             │
│  src/lib/pipeline/target/        the 6-stage TARGET gauntlet                  │
│  src/lib/pipeline/llm/           provider chain + token metering              │
│  src/lib/pipeline/crypto/        sealed token vault (AES-256-GCM)             │
│  src/lib/pipeline/postmortem/   failure records, ancestral RAG                │
│  src/middleware.ts               x-loop-key mutation gate + rate limiter      │
└───────────────────────────────────────────────────────────────────────────────┘
        │ instrumentation.ts runs an in-app supervisor
        ▼
 loop-ws :3003 (socket.io relay)   loop-worker :3004 (headless loop)
 fleet-harvester :3010 (corpus)
```

- **20 Prisma models** on SQLite — runs, cycles, postmortems, lessons, prophecies, corpus, LLM usage, config, flags.
- **20 pipeline panels** + **69 shadcn/ui primitives**.
- `src/instrumentation.ts` — in-app supervisor: probes + respawns the side services, enforces memguard ceilings, feeds the dead-man's switch. (The old standalone dev-watchdog mini-service is gone — one supervisor does that job inside the app.)

### Durability model

Durable state lives in wipe-proof tiers: `.git/info/` (survives DB wipes and rollbacks, never committed) holds the armed state, mutation freeze, crash budget, unrestricted-files toggle and the vault key; SQLite holds everything queryable; `memory/` holds the fleet-harvester corpus (live-read through an mtime-checked cache — a fresh harvest lands without a restart).

The eight learning tables (prophecies, lessons, corpus, predictions, self-model files, …) also export/import as JSON via `scripts/loop-state.ts` — restore is an identity-key **merge** (natural unique keys decide), so learning history survives a fresh deployment instead of exploding on id collisions.

### The episodic runner (GitHub Actions)

Beyond the always-on worker, the system runs episodic batches on a schedule:

- **`.github/workflows/loop.yml`** — every 4h: restore learning state from the `loop-state` branch, pre-flight (typecheck + lint — the extinction defense), run a bounded batch (`scripts/run-batch.ts`, re-checking the freeze before *every* cycle), export state, push the heartbeat to `loop-state`.
- **`.github/workflows/loop-heartbeat-check.yml`** — the extinction detector: if the heartbeat goes stale, it opens an issue tagged `loop-extinction` with diagnostics, and auto-closes when the heartbeat goes fresh. A dead scheduler should never look like a quiet one.
- **`gemini-prefetch.yml`**, **`provenance-check.yml`** — provider quota prefetch and provenance-ledger verification.

The batch runner's registry (`run-batch.ts`, `loop-state.ts`, the two loop workflows) is protected — the loop can never rewrite its own boot path.

## Safety mechanisms

| Mechanism | What it does |
|---|---|
| **API-key gate** | Every mutating request carries `x-loop-key` matching `LOOP_API_KEY` (fail-closed: unset = 503 locked, wrong = 401, rate-limited = 429). Browser flow: paste once into the API LOCKED panel, stored locally after that. |
| **Protected files** | The loop can never edit its gates, judges, schema, or its own OFF switch — enforced at path level in both server and worker. |
| **Mutation freeze** | Operator switch that suspends all self-mutation; content guards stay on even in unrestricted mode. Freeze/unfreeze and the unrestricted toggle are one-click confirms (PINless since 2026-12-08 — dangerous directions are guarded by deliberate confirm dialogs; the real protection is the gate chain, which no PIN ever bypassed). |
| **SAFE-MODE circuit breaker** | 5 consecutive real push failures (auth, divergence, corruption — network timeouts are exempt) halt the loop loudly until an operator clears it. |
| **Crash budget** | 3 crashes of the same kind in a window → armed-pause, not a crash loop. |
| **Duress PIN** | Under duress, the operator can wipe secrets + halt via the defense panel — the one remaining PIN in the system. |
| **Secret-scan** | Sealed-token vault + scans keep PATs and API keys out of source, prompts, and postmortems. |
| **Red-team gate-integrity probe** | 16 probes verify the protection lists are intact in every mode. |
| **Dead-man's switch** | 24h without a scheduled heartbeat → the loop ARMED-PAUSES (loud, never silent). |
| **Extinction detector** | GitHub Actions opens an issue when the episodic heartbeat goes stale; auto-closes on recovery. |

**Offline parity:** network outages degrade the loop (idle cycles, local commits, deferred HEAD-based pushes) instead of killing it — DNS/refused/timeout failures are classified as *deferred*, not *failed*, and 3 consecutive network failures switch to OFFLINE mode with automatic recovery probes.

## Retention

Branches are pruned to ~50 live `loop-NN` refs (newest kept, merge-back first); postmortems and the mutation corpus are kept forever as the learning substrate; corpus files are regenerated by harvest runs.

## Tech stack

- **Next.js 16** (App Router, Turbopack) + **React 19** + **TypeScript 5**
- **Tailwind CSS 4** + **shadcn/ui** (New York)
- **Prisma** + **SQLite**
- **z-ai-web-dev-sdk** — primary LLM (auto-injected at server boot via `src/instrumentation.ts`), with direct **NVIDIA NIM** and **Gemini** legs in the provider chain
- **Socket.io** — real-time state relay (mini-service on port 3003)
- **TypeScript Compiler API** — the AST diff gate + in-memory typecheck
- **Bun** — runtime + test runner
- **GitHub Actions** — the episodic 4h batch runner + extinction detector
- **Framer Motion**, **Zustand**, **TanStack Query/Table**, **recharts**, **next-themes**, **lucide-react**, **sonner**, **cmdk**, ~30 **@radix-ui** primitives
- **Web Audio API** — synthesized boot soundtrack (no audio assets)

## Honest limitations

- The loop is **not** autonomous AGI — it ships small, verified, mechanical improvements (refactors, bugfixes, tests), and its push throughput is bounded by the LLM quota and the gate chain's cost.
- Pushes require valid GitHub credentials; without them the system commits locally and keeps pushing deferred (SAFE-MODE trips only on real git failures, not network ones).
- The fleet-harvester corpus is external evidence about sibling deployments — it shapes prior-art hints, never verbatim code.
- The dashboard is a **single-operator surface**: the API-key gate authenticates mutations, but the terminal itself renders live system internals. Behind a trusted preview that's fine; if the dashboard is ever exposed publicly, the key gate alone is not a security boundary.
- The boot soundtrack, CRT effects and POST animation are cosmetic; none of the safety machinery depends on them.

## License

Apache-2.0. The system rewrites itself; you own what it produces.
