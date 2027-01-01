[![loop-batch](https://github.com/craighckby-stack/V1/actions/workflows/loop.yml/badge.svg)](https://github.com/craighckby-stack/V1/actions/workflows/loop.yml)


# LOOP

update been booted from z.ai  , system still running.  

> **A program that improves itself while it runs — and has to prove every change before it lands.** LOOP reads its own source, asks an LLM for one small improvement at a time, runs each proposal through a compiler + AST + test + debate gate chain, and pushes the survivors to GitHub as `loop-NN` branches. Failures become postmortems; postmortems become lessons; lessons are injected into the next attempt. The loop cannot rewrite its own OFF switch.

![Boot splash — BIOS POST with live vitals](./docs/screenshots/01-splash-post.png)

---

## What it is

LOOP is a self-enhancing code pipeline with the emphasis on **gating**, not generation. The LLM only proposes small, gated diffs to existing files. A wall of automated checks — protected-path rules, secret scans, an in-memory TypeScript typecheck, a semantic AST diff, the full test suite, and an independent debate tribunal — decides what actually lands. The loop halts itself after repeated crashes, after 24 hours without a human heartbeat, or when the provider rate-limits it. You can always press `[STOP]`.

It is **not** a chatbot and **not** AGI. It is a careful mechanic working on a car while the engine runs: propose, inspect, install — or reject and learn from the rejection.

> New here? Start with **[docs/ARCHITECTURE-MAP.md](./docs/ARCHITECTURE-MAP.md)** — the one-page tour: service topology, the full gauntlet flow, the learning loop, the three-layer recovery net, and the essential-vs-graft file index.

## Current status

| Check | Status |
|---|---|
| `bun run lint` | 0 problems |
| `bunx tsc --noEmit` | clean |
| Runtime | console `:3000`, loop-ws `:3003`, loop-worker `:3004`, fleet-harvester `:3010` — all healthy, supervised |
| Lesson injection | **enabled by default** (`lessonsEnabled()` seeds to ON; suspend via the `LESSONS_ENABLED` meta-param) |
| AST crash (Dec 2026) | root-caused from captured stacks and fixed; any future crash logs its full trace to `db/ast-crash-traces.jsonl` |

Live POST during the endurance observation window — cycle counter, ledger + lineage checks, GitHub uplink, autonomy disarmed pending `[START]`:

![Live POST during the endurance observation window](./docs/screenshots/endurance-test-live.png)

## Run it

```bash
bun install
bun run db:push
bun run dev
```

The in-app supervisor (inside the Next.js server process) probes and respawns the side services automatically — loop-worker `:3004` (the headless loop), loop-ws `:3003` (real-time relay), fleet-harvester `:3010` (corpus). An outer backstop covers total dev-server death only.

Open the app in the **Preview Panel** (or "Open in New Tab"). A CRT boot sequence fetches the system's own live vitals; press **ENTER** to enter the terminal and type `start`.

**The API-key gate.** Every mutating request must carry the server's `LOOP_API_KEY` as an `x-loop-key` header. The terminal **auto-provisions** the key: on boot (and again on any 401) it fetches it from the same-origin endpoint `GET /api/self-enhance/session-key` and stores it locally, so mutations work with zero operator input. If the server has no key configured, an amber **API LOCKED** panel appears as a manual fallback. The gate fails **closed**: no key on the server means mutations are refused (503), never allowed.

To land mutations on GitHub, type `config` and paste a classic GitHub PAT (repo scope) + `owner/repo`. The PAT is sealed at rest with AES-256-GCM; later boots auto-connect.

## Console

Type `help` in the terminal. Highlights:

- `start` / `stop` — arm or disarm the loop (armed state survives restarts).
- `status` — live loop state, cycle counts, provider, budget.
- `trigger` — run one cycle now.
- `answer` — **auto-yes**: answers ALL of the loop's pending yes/no questions with yes. (`answer list` to inspect, `answer <id> yes|no` for a single verdict.)
- `config` — provider keys and GitHub target.
- `oracle`, `benchmark`, `provenance`, `memory`, `policy`, `branches`, `merge-back` — the deeper panels.

Header buttons: `[START]` `[STOP]` `[CLEAR]` `[CONFIG]` `[TARGET]` `[NVIDIA]` `[GEMINI]` `[ORACLE]` `[SELF-MODEL]` `[DEFENSE]` `[BRANCHES]` `[MERGE-BACK]` `[FREEZE]`/`[UNFREEZE]`, plus a `LOOP ●` heartbeat.

The terminal is a single full-screen BIOS surface at `/` — black background, amber phosphor text.

![Terminal](./docs/screenshots/05-terminal.png)

| | |
|---|---|
| **POST** — the boot splash fetches its own live vitals and stamps 17 honest lines (incl. the DB mutation corpus) | ![POST](./docs/screenshots/01-splash-post.png) |
| **Invite** — the machine asks you to enter | ![Invite](./docs/screenshots/02-splash-invite.png) |
| **Blue screen** — 404 NOT EVER (10s, floppy drive seeking) | ![BSOD](./docs/screenshots/03-bsod.png) |
| **Star Wars crawl** — explains what the system is (24s, Imperial March) | ![Crawl](./docs/screenshots/04-crawl.png) |
| **Branches** — every `loop-NN` is one successful mutation | ![Branches](./docs/screenshots/06-branches.png) |
| **Oracle** — predicts + grades its own operational future | ![Oracle](./docs/screenshots/07-oracle.png) |
| **Config** — sealed-PAT push target | ![Config](./docs/screenshots/08-config.png) |
| **Defense** — duress / red-team / secret-scan grafts | ![Defense](./docs/screenshots/09-defense.png) |

---

## How a mutation lands

Every proposed change runs this gauntlet, in order:

1. **Path guard** — protected-file rules; the loop can never touch its gates, judges, schema, or OFF switch.
2. **Content guard** — forbidden-token scan; empty diffs rejected.
3. **Sanitizer** — prompt-injection scrub + section-marker normalization.
4. **In-memory typecheck** — the TypeScript Compiler API parses the candidate before anything touches disk.
5. **AST diff gate** — a *semantic* diff classifies the change; comment-only or export-dropping edits are scored down.
6. **Gauntlet** — full test suite + eslint + typecheck in a tree-locked sandbox copy.
7. **Debate tribunal** — independent LLM judges (prosecutor / defender / neutral) must reach consensus.
8. **Commit + push** — one `loop-NN` branch per winner; merge-back to `main` is a reviewed, typecheck-gated operator action.

### The TARGET pipeline

The same machinery pointed at an external repo: **fetch file → sanitize → reason (LLM rewrite) → AST gate → debate → push to `<branch>-evolution`**. Every run records a terminal verdict (`COMPLETED` / `REJECTED` / `HALTED` / `SANITIZED_APPLIED`). `target dry` rehearses the full chain without landing anything.

## The learning system (on by default)

LOOP compounds three ways, and all three are live:

1. **Postmortems** — every rejected or crashed mutation becomes a structured failure record; ancestral postmortems for the same file are injected into the next attempt for that file.
2. **Lessons** — every `DISTILL_INTERVAL` cycles the loop distills general lessons from aggregate failure history (`distillLessons`), caps them at `MAX_INJECTED` per prompt, and injects the top active lessons into every enhance prompt (`prompt-context.ts`). Outcomes are recorded back per mutation (`recordLessonOutcome`); repeatedly ignored procedures earn lapse counts, sharpen their phrasing, and at 6+ lapses promote into the unbounded Operating Constraints block.
3. **Meta-params** — gate thresholds (distill interval, injection cap, prune floor, …) live in the `MetaParam` table and are tuned by measured trials, not hardcoded.

The master switch is `lessonsEnabled()` in `src/lib/pipeline/autonomous/lesson-store.ts`, **seeding to ON**. Set the `LESSONS_ENABLED` meta-param to `0` to suspend injection and distillation (rows and counters are preserved). Known caveat, documented in the code: outcome attribution is currently all-or-nothing per mutation, so per-lesson helped/hindered scores track the loop's baseline pass rate — treat them as investigation prompts, not proof, until attribution is per-lesson.

## Architecture

```
┌───────────────────────────── Next.js app (:3000) ─────────────────────────────┐
│  src/app/page.tsx                full-screen BIOS terminal (single route)     │
│  src/app/api/                    status, gates, oracle, usage, …              │
│  src/lib/pipeline/core/          gates, tree-lock, atomic file, secret-scan   │
│  src/lib/pipeline/autonomous/    the self-enhance loop, lessons, policy       │
│  src/lib/pipeline/oracle/        prophecy generation + evaluation             │
│  src/lib/pipeline/target/        the 6-stage TARGET gauntlet                  │
│  src/lib/pipeline/llm/           provider chain + token metering              │
│  src/lib/pipeline/crypto/        sealed token vault (AES-256-GCM)             │
│  src/lib/pipeline/postmortem/    failure records, ancestral RAG               │
│  src/middleware.ts               x-loop-key mutation gate + rate limiter      │
└───────────────────────────────────────────────────────────────────────────────┘
        │ instrumentation.ts — in-app supervisor (probes, respawn, memguard)
        ▼
 loop-worker :3004 (headless loop)   loop-ws :3003 (socket.io relay)
 fleet-harvester :3010 (corpus)
```

- **Prisma + SQLite** (`db/custom.db`) — runs, cycles, postmortems, lessons, prophecies, corpus, LLM usage, config, flags.
- **Multi-provider LLM** — NVIDIA NIM → Gemini → Z.AI, with per-call token metering (`LlmUsage`, queryable at `GET /api/self-enhance/usage`).
- **In-app supervisor** — probes the side services every 30s, respawns them (budgeted), enforces memory ceilings, and feeds the dead-man's switch.

### Durability

Durable state lives in wipe-proof tiers: `.git/info/` (survives DB wipes and rollbacks, never committed) holds armed state, freeze, crash budget, and the vault key; SQLite holds everything queryable; `memory/` holds the harvested corpus. The eight learning tables export/import as JSON via `scripts/loop-state.ts` — restore is an identity-key **merge**, so learning history survives a fresh deployment.

### The episodic runner (GitHub Actions)

- **`.github/workflows/loop.yml`** — every 4h: restore learning state, pre-flight (typecheck + lint), run a bounded batch, export state, push the heartbeat.
- **`.github/workflows/loop-heartbeat-check.yml`** — the extinction detector: a stale heartbeat opens a `loop-extinction` issue with diagnostics and auto-closes on recovery.

## Safety mechanisms

| Mechanism | What it does |
|---|---|
| **API-key gate** | Mutations require `x-loop-key`; auto-provisioned to the terminal, fail-closed when unconfigured. |
| **Protected files** | The loop can never edit its gates, judges, schema, or OFF switch — enforced in both server and worker. |
| **Mutation freeze** | One-click switch suspending all self-mutation; content guards stay on even in unrestricted mode. |
| **SAFE-MODE circuit breaker** | 5 consecutive real push failures halt the loop loudly until cleared (network timeouts exempt). |
| **Crash budget** | Repeated crashes of the same kind → armed-pause, plus a full stack trace captured to `db/ast-crash-traces.jsonl`. |
| **Dead-man's switch** | 24h without a heartbeat → armed-pause (loud, never silent). |
| **Duress wipe** | Operator can wipe secrets + halt from the defense panel. |
| **Secret-scan + vault** | PATs and API keys stay out of source, prompts, and postmortems. |
| **Red-team probes** | 16 probes verify the protection lists stay intact in every mode. |

**Offline parity:** network outages degrade the loop (idle cycles, local commits, deferred pushes) instead of killing it; recovery is automatic.

## Tech stack

- **Next.js 16** (App Router, Turbopack) + **React 19** + **TypeScript 5**
- **Tailwind CSS 4** + **shadcn/ui** (New York) + **Radix primitives**
- **Prisma** + **SQLite** · **Zustand** · **TanStack Query/Table**
- **z-ai-web-dev-sdk** (primary LLM) with **NVIDIA NIM** and **Gemini** legs
- **Socket.io** real-time relay · **TypeScript Compiler API** for the AST gates
- **Bun** runtime + test runner · **GitHub Actions** episodic batches

## Honest limitations

- The loop ships small, verified, mechanical improvements; throughput is bounded by LLM quota and gate cost.
- Lesson outcome scores are confounded by all-or-nothing attribution (see the learning system above) — the switch stays ON by directive, the scores stay advisory.
- The terminal is a **single-operator surface**: the key gate authenticates mutations, but the page renders live system internals. Behind a trusted preview that is fine; exposed publicly, the key gate alone is not a security boundary.
- Cosmetic layers (boot soundtrack, CRT effects) are independent of all safety machinery.

## License

Apache-2.0. The system rewrites itself; you own what it produces.
