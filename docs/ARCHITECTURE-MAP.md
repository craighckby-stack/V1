# ARCHITECTURE MAP — the one-page tour

> Read `README.md` for the story. Read this for the **shape**. Every diagram below
> reflects live code, not aspiration. If a diagram lies, the code comment near it
> is wrong too — fix both.

---

## 0. The system in one breath

Four processes, one SQLite file, one git remote. The browser talks only to :3000.
The loop mutates the repo. Everything it produces must survive the gauntlet or it
becomes a postmortem instead of a commit.

```
                            ┌──────────────────────────┐
                            │      OPERATOR (you)      │
                            └────────────┬─────────────┘
                                         │ browser
                            ┌────────────▼─────────────┐
                            │   CADDY GATEWAY          │
                            │   ?XTransformPort=NNNN   │
                            └──┬───────────┬───────────┘
              relative URLs    │           │  io("/?XTransformPort=3003")
              only             │           │
   ┌───────────────────────────▼───┐   ┌───▼──────────────────────────┐
   │  NEXT.JS  :3000               │   │  loop-ws  :3003              │
   │  BIOS terminal UI + REST API  │◄──┤  polls /api/autonomous/status│
   │  (read-only proxy over DB)    │ws │  1/s, emits state changes    │
   └───────┬───────────────┬───────┘   └──────────────────────────────┘
           │               │
           │ probes/respawns (in-app SUPERVISOR, 30s interval)
           │               │ reads/writes
   ┌───────▼────────┐  ┌───▼────────────────────────────┐
   │ loop-worker    │  │  SQLite  db/custom.db          │
   │ :3004          │  │  Prisma. Shared by EVERYTHING: │
   │ THE LOOP.      ├──┤  tasks, postmortems, lessons,  │
   │ Mutates source │  │  prophecies, usage metering,   │
   │ via gates.     │  │  provenance ledger.            │
   └───────┬────────┘  └───▲────────────────────────────┘
           │ proposes      │
   ┌───────▼────────┐  ┌───┴────────────────────────────┐
   │  GIT REMOTE    │  │  fleet-harvester :3010         │
   │  loop-NN frags │  │  corpus harvester (sources →   │
   │  merge-back =  │  │  mutation corpus), /api/health │
   │  operator-only │  └────────────────────────────────┘
   └────────────────┘
```

**Who spawns whom**

| Process | Spawned by | Watched by | Restart policy |
|---|---|---|---|
| Next.js :3000 | `start-dev.sh` (`env-heal.ts` first) | outer cron backstop | `.zscripts/dev-self-restart.sh` |
| loop-worker :3004 | supervisor `instrumentation.ts` | in-app supervisor, 30s probes | 2-strike respawn, 90s grace, 16/h cap |
| loop-ws :3003 | supervisor | in-app supervisor | same |
| fleet-harvester :3010 | supervisor | in-app supervisor | same |

---

## 1. The gauntlet — one mutation, end to end

The loop lives in **mini-services/loop-worker** (deliberately NOT inside Next.js —
a mid-cycle hot restart would abort an in-flight gate chain). The chain is owned
by **core/gate-runner.ts**. Cheap gates first; nothing expensive ever runs on an
obviously-evil proposal.

```
        ┌──────────────────────────────────────────────────────┐
        │  CYCLE N                                             │
        │  pick target file → LLM proposes ONE small diff      │
        │  (lessons + ancestral postmortems injected into the  │
        │   prompt by prompt-context.ts — see §2)              │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 1. PATH GUARD       mutation-guard.ts (~0ms)         │
        │    protected paths, gates, schema, THE OFF SWITCH.   │
        │    Fail-closed: unsure == reject.                    │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 2. CONTENT GUARD    secret-scan + prompt-scrub +     │
        │    sanitizer (emg/). Prompt-injection scrub,         │
        │    forbidden tokens, empty diffs die here.           │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 3. STRUCTURAL       regex gate (~0ms)                │
        │    truncation, import stripping, export drops,       │
        │    test deletion, license stripping.                 │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 4. AST DIFF GATE    ast-diff-gate.ts                 │
        │    semantic diff. SELF path = STRICT: zero symbol    │
        │    drops allowed. Remote path = score tolerance.     │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 5. SYNTAX + TYPECHECK  in-memory tsc (~10s), last    │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 6. GAUNTLET          full tests + eslint + tsc       │
        │    inside a TREE-LOCKED SANDBOX COPY of the repo     │
        │    (tree-lock.ts, sandbox-test.ts)                   │
        └──────────────────────────┬───────────────────────────┘
                                   ▼
        ┌──────────────────────────────────────────────────────┐
        │ 7. DEBATE TRIBUNAL   emg/debate.ts via debate-llm.ts │
        │    prosecutor / defender / neutral LLM judges.       │
        │    No consensus → no landing.                        │
        └──────────────────────────┬───────────────────────────┘
                          PASS     │
              ┌────────────────────┴─────────────┐
              ▼                                  ▼
   ┌─────────────────────┐            ┌──────────────────────┐
   │ 8. COMMIT + PUSH    │            │  ANY FAIL ABOVE      │
   │  one loop-NN branch │            │  → postmortem JSON   │
   │  per winner         │            │  → becomes a LESSON  │
   │  merge-back to main │            │  → injected next run │
   │  = reviewed, gated  │            │  (§2 below)          │
   │  OPERATOR action    │            └──────────────────────┘
   └─────────────────────┘
```

Two paths, one gate primitive set:

| Path | Orchestrator | Policy | Tolerance |
|---|---|---|---|
| Self-mutation (this repo) | `autonomous/verify-refactor.ts` (child proc) | `SELF_PATH_POLICY` | STRICT |
| Remote target repo | `core/unified-pipeline.ts` stages 0–5 | `REMOTE_PATH_POLICY` | scored, tribunal reviews |

---

## 2. The learning loop — failures compound

Nothing is wasted. Every rejection is data; every lesson fights for prompt space
and must justify itself with measured pass-rate deltas or it gets demoted.

```
            ┌─────────────────────────────────────────────┐
            │                                             │
            ▼                                             │
     ┌─────────────┐   inject top-K    ┌──────────────┐   │
     │  PROMPT     │◄──────────────────┤  LESSON      │   │
     │  CONTEXT    │   MAX_INJECTED    │  STORE       │   │
     │ prompt-     │                   │ lesson-      │   │
     │ context.ts  │                   │ store.ts     │   │
     └──────┬──────┘                   └──────▲───────┘   │
            │                                 │ distill   │
            │ LLM proposes diff               │ every     │
            ▼                                 │ DISTILL_  │
     ┌─────────────┐                          │ INTERVAL  │
     │  GAUNTLET   │   REJECTED / CRASHED     │ cycles    │
     │  (§1)       ├─────────────────────────►│           │
     └──────┬──────┘        │                  │           │
            │               ▼                  │           │
            │        ┌─────────────┐   ┌───────┴────────┐  │
            │        │ POSTMORTEM  │   │  AUDIT: each   │  │
            │        │ STORE +     │   │  lesson's pass │  │
            │        │ ancestral   │   │  DELTA vs      │  │
            │        │ RAG         │   │  baseline      │  │
            │        └─────────────┘   │  (min n=25)    │  │
            │                          │  harm ≤ -5pp → │  │
            │ LANDS                    │  deactivate /  │  │
            ▼                          │  demote        │  │
     ┌─────────────┐                   └────────────────┘  │
     │ loop-NN     │        ignored 6+ times → lapse       │
     │ branch      │        detector sharpens text, then   │
     └──────┬──────┘        promotes to OPERATING           │
            │               CONSTRAINTS (unbounded block)   │
            └── recordLessonOutcome ────────────────────────┘
```

---

## 3. Boot & recovery — three concentric safety nets

A process cannot resurrect itself. Each layer only owns the death of the layer
inside it.

```
   LAYER 3 (outer backstop, cron)
   ┌────────────────────────────────────────────────────────────┐
   │  curl /api/healthz → TOTAL dev-server death only           │
   │  (machine resume, OOM kill of the whole tree)              │
   │                                                            │
   │  LAYER 2 (MEMGUARD, inside the server process)             │
   │  ┌──────────────────────────────────────────────────────┐  │
   │  │  worker RSS > 1550MB → SIGTERM → clean respawn       │  │
   │  │  self anon  > 900MB  → spawn detached helper         │  │
   │  │                       .zscripts/dev-self-restart.sh  │  │
   │  │                       then exit()  (smallest thing   │  │
   │  │                       that survives our own death)   │  │
   │  │                                                      │  │
   │  │  LAYER 1 (in-app SUPERVISOR, continuous)             │  │
   │  │  ┌────────────────────────────────────────────────┐  │  │
   │  │  │  probe :3004 :3003 :3010 every 30s             │  │  │
   │  │  │  2-strike → respawn, 90s grace, 16/h cap       │  │  │
   │  │  │  DB-tier backup every 10min                    │  │  │
   │  │  │  dead-man feed every 6h                        │  │  │
   │  │  └────────────────────────────────────────────────┘  │  │
   │  └──────────────────────────────────────────────────────┘  │
   └────────────────────────────────────────────────────────────┘
```

Auto-halt triggers (the loop disarms ITSELF): repeated crashes (crash-budget),
24h without a supervision-layer heartbeat, provider rate-limit escalation.

---

## 4. Essential vs. graft — the file index

A newcomer's first question is always *"is this organ load-bearing?"* The answer:

### CORE — the loop cannot live without these

| File | Role |
|---|---|
| `mini-services/loop-worker/index.ts` | **where the loop actually runs** (Bun, no --hot, by design) |
| `src/lib/pipeline/core/gate-runner.ts` | single owner of the 5-gate chain + policies |
| `src/lib/pipeline/core/mutation-guard.ts` | fail-closed evil triage, protected paths |
| `src/lib/pipeline/core/ast-diff-gate.ts` | semantic diff verdicts |
| `src/lib/pipeline/core/sandbox-test.ts`, `tree-lock.ts` | gauntlet in an isolated copy |
| `src/lib/pipeline/autonomous/verify-refactor.ts` | self-mutation orchestration |
| `src/lib/pipeline/autonomous/self-enhance-loop.ts` | the cycle itself |
| `src/lib/pipeline/autonomous/armed-state.ts` | **the OFF switch** |
| `src/lib/pipeline/autonomous/protected-files.ts` | the untouchables list |
| `src/lib/pipeline/llm/agent-llm.ts` | provider cascade + token-rotation self-heal |
| `src/lib/pipeline/core/secret-scan.ts`, `prompt-scrub.ts` | content guards |
| `src/lib/pipeline/crypto/token-vault.ts` | AES-256-GCM sealed PAT |

### LEARNING — the compounding layer

`postmortem/postmortem-store.ts`, `postmortem/ancestral-rag.ts`,
`autonomous/lesson-store.ts`, `lessons-markdown.ts`, `prompt-context.ts`,
`lapse-detector.ts`, `auditLessonOutcomes` (in lesson-store).

### PERCEPTION — how you watch it

`src/app/page.tsx` (BIOS terminal), `src/lib/console-commands.ts`,
`src/hooks/use-loop-socket.ts`, `mini-services/loop-ws-service/` (state relay),
oracle-events dual-write (`LOOP_WORKER=1` → :3000 ingest).

### GRAFTS — experimental organs, removable, do not confuse with load-bearing

Oracle self-prediction (`oracle/*`), self-model, dreamer, curiosity-drive,
temperature/meta-tuner, saturation, benchmark, EMG halt/debate-infra/rag,
duress, red-team suite, autofork-ingester, dropbox-ingester,
external-siphon, githistory-corpus, `mini-services/fleet-harvester/`,
merge-back, hot-swap, main-sync, provenance-ledger, model-independence.

### PLUMBING — invisible until it isn't

`src/lib/supervise/supervisor.ts`, `src/instrumentation.ts`, `.zscripts/*`,
`Caddyfile`, `scripts/env-heal.ts`, `scripts/loop-db-tier.ts`.

---

## 5. Cheat sheet — where state lives

| Thing | Location |
|---|---|
| Shared DB (everything) | `db/custom.db` (Prisma/SQLite) |
| Armed/disarmed intent | `.git/info/loop-self-enhance-armed.json` (server-owned) |
| API-key gate | `LOOP_API_KEY`, header `x-loop-key`; fail-closed 503 |
| Sealed GitHub PAT | token-vault, AES-256-GCM at rest |
| Service logs | `dev.log`, `.zscripts/mini-service-*.log` |
| AST crash traces | `db/ast-crash-traces.jsonl` |
| Postmortems | `postmortems/` (+ archived ancestral corpora) |
| Lessons | `memory/lessons.md` + DB |
| Usage metering | `LlmUsage` rows — `GET /api/self-enhance/usage` |
| Provider config | `/etc/.z-ai-config` (platform-rotated; agent-llm re-reads on 401) |

*Map drawn 2026-12-14 from live code. Ports, policies and gate order verified
against supervisor.ts, gate-runner.ts, loop-worker/index.ts, loop-ws-service/index.ts.*
