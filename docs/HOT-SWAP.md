# Hot-Swap Architecture — how LOOP replaces its own running code

> *"A self-improving system that has to be manually restarted to benefit
> from its own improvements isn't autonomous. It's a demo."*

This document explains how LOOP swaps its own running pipeline code
into the live Next.js process without restarting the server, and how
the self-enhance loop — which no longer lives in that process —
manages its own lifecycle instead. This document was resynced against
`src/lib/pipeline/core/hot-swap.ts` after the worker split (it had
drifted: wrong pin list, wrong mechanism order, a pre-split
auto-trigger that no longer exists).

---

## The Turbopack reality

The first implementation tried `delete require.cache` + re-import. It
**failed** because Next.js dev mode uses Turbopack, which has its OWN
module registry separate from Node's `require.cache`. A
`createRequire().cache` enumeration returned zero pipeline modules —
they're not in Node's cache, they're in Turbopack's.

So this implementation takes a different approach that works WITH
Turbopack instead of against it.

## The mechanism

`hotSwapPipeline()` (in `src/lib/pipeline/core/hot-swap.ts`) does a
controlled swap of the SERVER process's pinned singletons:

```
   ┌──────────────────────────────────────────────────────────────┐
   │  1. SNAPSHOT — capture the old loop instance's config +       │
   │     stats + committed/failed-path sets via the globalThis     │
   │     pin (taken BEFORE pausing — the state is most accurate    │
   │     then).                                                    │
   │  2. PAUSE — stop the old instance's timer (no cycle starts   │
   │     mid-swap).                                               │
   │  3. CLEAR PINS — delete the globalThis singletons in          │
   │     GLOBAL_PINS: __autonomousLoopRuntime, __oracleScheduler,  │
   │     __unifiedPipelineRunner.                                  │
   │  4. STASH SNAPSHOT — write the snapshot to a well-known       │
   │     globalThis slot (__loopHotSwapSnapshot) so the new        │
   │     constructor can restore it.                               │
   │  5. PROD — touch src/lib/pipeline/autonomous/                 │
   │     loop-runtime.ts's mtime. Belt-and-suspenders: a           │
   │     post-enhancement write already recompiled, but a MANUAL   │
   │     trigger has no file change — without the prod the         │
   │     singleton line never re-runs and the swap stays pending   │
   │     forever. Only loop-runtime.ts is prodded: it is the only  │
   │     in-process singleton this swap governs since the worker   │
   │     split.                                                    │
   │  6. (async) The next API request re-evaluates the route       │
   │     handler, imports loop-runtime fresh (Turbopack serves    │
   │     the recompiled code), the constructor sees no pin,        │
   │     creates a fresh instance, consumes + restores the         │
   │     snapshot, and auto-arms.                                  │
   └──────────────────────────────────────────────────────────────┘
```

There's no synchronous "step 7" — the swap COMPLETES asynchronously on
the next API request. The swap result reports `pending: true`. The
UI shows the swap count tick up when the next cycle runs (within ~2s,
since the page polls every 2s).

### Which pins are cleared — and which deliberately are not

The pin list (`GLOBAL_PINS` in hot-swap.ts) has changed twice, and both
changes are load-bearing:

- `__autonomousLoopRuntime`, `__oracleScheduler`, `__unifiedPipelineRunner`
  — the server process's pinned singletons. These ARE cleared.
- `__selfEnhanceLoop` is NOT in the list since the **worker split**: the
  self-enhance loop lives in `mini-services/loop-worker` (port 3004), a
  dedicated Bun process. It never pins anything in the server's
  globalThis, and the worker manages its own lifecycle through
  `/api/self-enhance/reboot` (stop → re-arm), which the server proxies.
  A worker-side call into the swap would be self-suicide anyway:
  separate process, separate globalThis.
- `__oracleEvents` was REMOVED from the list: the event ring is DATA
  (the UI's event feed), not module code. Clearing that pin on every
  swap wiped the 200-entry history and the seq cursor. The
  re-evaluated module finds the pin and reuses the ring — which is the
  continuity the pin mechanism exists for.

### Why the global pins matter

The loop runtime uses a singleton pattern:

```ts
const globalForLoop = globalThis as unknown as {
  __autonomousLoopRuntime?: AutonomousLoopRuntime;
};
export const autonomousLoopRuntime =
  globalForLoop.__autonomousLoopRuntime ?? new AutonomousLoopRuntime();
if (!globalForLoop.__autonomousLoopRuntime) {
  globalForLoop.__autonomousLoopRuntime = autonomousLoopRuntime;
}
```

This pattern survives Turbopack's module reload — re-importing the
module returns the OLD instance because the global pin short-circuits
the constructor. So a swap that only relies on Turbopack's reload is a
no-op. The swap MUST also clear the global pins for the re-import to
actually create a fresh instance.

### The auto-arm guard — why it lives on globalThis

When the pin is cleared, Turbopack may create several fresh instances
before one re-pins itself (each API request that imports loop-runtime
creates a new instance until the pin is re-set). Without a guard, each
would schedule its own 2s `setTimeout` and they'd arm multiple timers
— multiple cycles running in parallel, which is chaos.

The naive fix — a `static autoArmFired` class flag — does NOT work
here, and the reason is worth writing down: static and module-local
variables are PER Turbopack module instance. Every re-import gets a
fresh `autoArmFired = false`, so a static guard doesn't guard across
module generations; each re-import that constructs an instance would
schedule its own auto-arm.

The real guard is a process-global flag on globalThis
(`__loopAutoArmFired`, see `AutonomousLoopRuntime.AUTO_ARM_FLAG` in
loop-runtime.ts). globalThis survives module re-imports, so only ONE
auto-arm fires per generation. A new generation is explicitly
re-enabled by the hot-swap snapshot restore — the one legitimate path
that wants a second arm.

## When it runs

- **Manually** — `POST /api/hot-swap/trigger` lets the operator force a
  swap (e.g. after editing a pinned pipeline module by hand). Supports
  `dryRun` to preview which pins would be cleared without executing.
- **Automatically: nothing, anymore.** Pre-split, the self-enhance loop
  called `hotSwapPipeline()` after every verified push of a pipeline
  file. The worker split made that call a self-suicide in the worker
  process and a no-op for the server's pins, so the call site is now an
  intentionally EMPTY block in `self-enhance-loop.ts` — kept as a
  marker so the postmortem `operator-edit-module-reload.json` and the
  audit trail stay legible.

  Server-side module changes take effect without a swap instead:
  Turbopack recompiles changed files automatically, and the next
  request re-evaluates them. A swap is only needed when a module with a
  PINNED singleton changed — and the worker can't mutate those files
  anyway (loop-runtime.ts and core/* are protected).

## What it doesn't swap

- The Next.js dev server itself.
- `@/lib/db` (Prisma client — re-instantiating mid-flight drops
  connection pools and breaks in-flight queries).
- The loop-worker process (`mini-services/loop-worker`, port 3004) —
  it is a separate OS process with its own globalThis; it reboots
  itself via `/api/self-enhance/reboot`.
- The `__oracleEvents` data ring (deliberately preserved, see above).
- Any module whose singleton is not pinned — those pick up new code
  through Turbopack's automatic recompile on the next request, no swap
  required.

## Protection

`src/lib/pipeline/core/hot-swap.ts` is on the `PROTECTED_FILES` list.
The loop can't easily rewrite its own swapper — a bad mutation that
broke the swap mechanism would leave the running process unable to
benefit from future fixes. (PKM principle: protect the executioner.)

## Observability

- `GET /api/hot-swap/status` — swap count since process start, the
  running pipeline's fingerprint (a hash of the loaded module set),
  and the ring buffer of recent swap results.
- A persistent lifetime counter (SystemFlag + a `.git/info/` disk
  journal) feeds the boot splash's "HOT-SWAP LOG · N LIFETIME" line —
  counted ONLY on the success path, so failed/pending swaps never
  inflate it.
- The UI polls the status endpoint and shows the swap count (boot
  splash "HOT-SWAP BAY" panel).
- The autonomous loop logs each swap.

## The full autonomous loop

With hot-swap + auto-arm + continuous mode + recovery probe, the
system is genuinely fully autonomous:

1. **Boot** — server starts, the loop's constructor arms the scheduler
   2s later (deferred so duress safe-mode rehydrate settles first).
   The self-enhance loop boots separately in its worker process.
2. **Cycle** — fetch tree → select files → for each: read, check
   postmortem + ancestral RAG, ask the LLM, verify in-memory, run the
   tribunal, commit + push.
3. **Adopt** — a verified push lands on disk + GitHub. The worker's
   own improvements take effect on the worker's next reboot; server
   modules recompile through Turbopack automatically; pinned server
   singletons need an operator-triggered swap (`/api/hot-swap/trigger`)
   in the rare case one of their files changed.
4. **Recover** — if a cycle crashes, the continuous loop survives
   (defensive try/catch). If safe-mode or governor halts the loop, a
   60s recovery probe re-checks and auto-resumes when conditions clear.
5. **Never stop** — the only ways to permanently stop the loop are:
   operator presses [STOP], safe-mode is raised and never cleared, or
   the process is killed.

No [START] button needed. No manual restart to benefit from
improvements. No human in the loop.
