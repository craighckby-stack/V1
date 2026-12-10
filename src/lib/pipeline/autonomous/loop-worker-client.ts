/**
 * Loop worker client — the server's ONLY access path to the
 * self-enhancement loop after the worker split.
 *
 * The loop runs in mini-services/loop-worker (port 3004). These routes
 * must NEVER import self-enhance-loop directly again: importing the
 * module constructs the singleton HERE, and its boot auto-start would
 * honor the armed tier — two loops mutating the repo concurrently. This
 * client is a pure HTTP consumer with no pipeline imports.
 *
 * ensureWorkerRunning() is the self-healing primitive: health-probe the
 * worker; if it's down, respawn it detached (same pattern as the WS
 * sidecar spawn in instrumentation.ts) and wait for health. A module-
 * level respawn guard (one attempt per 10s) makes it safe to call from
 * instrumentation boot AND from every control route without racing
 * doubles — all callers live in this same server process.
 */

const WORKER_URL = process.env.LOOP_WORKER_URL ?? "http://localhost:3004";

// ── Multi-instance spawn guard (audit 2026-12-04) ──────────────────────
// Module-level `let` state is PER-MODULE-INSTANCE under Turbopack dev
// (the same file loads once per route boundary; a hot-swap re-evaluates
// it fresh). The comment below used to claim "all callers live in this
// same server process" — false across module graphs, so two instances
// could both believe they were the only spawner and double-spawn the
// worker (two mutation loops). The guard state lives on globalThis —
// one object per PROCESS no matter how many module instances exist
// (same pattern as agent-llm.ts's gateState and hot-swap.ts's slot).
interface WorkerSpawnGuardState {
  lastSpawnAt: number;
  isSpawning: boolean;
  healthCheckSuccessful: boolean;
}
const spawnGuard: WorkerSpawnGuardState = (() => {
  const g = globalThis as unknown as { __loopWorkerSpawnGuard?: WorkerSpawnGuardState };
  if (!g.__loopWorkerSpawnGuard) {
    g.__loopWorkerSpawnGuard = { lastSpawnAt: 0, isSpawning: false, healthCheckSuccessful: false };
  }
  return g.__loopWorkerSpawnGuard;
})();

export interface WorkerResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
}

/**
 * Returns true if the worker URL is configured.
 */
export function isWorkerUnconfigured(): boolean {
    return !WORKER_URL || WORKER_URL.trim() === "";
}

/** Fetch a worker endpoint. Resolves null on ANY transport failure
 *  (unreachable, timeout, non-JSON) — callers decide the fallback. */
export async function workerFetch<T = unknown>(
  pathname: string,
  init?: RequestInit & { timeoutMs?: number }
): Promise<WorkerResult<T> | null> {
  if (typeof pathname !== "string" || pathname.trim() === "") {
    console.error("workerFetch called with invalid pathname: must be a non-empty string.");
    return null;
  }

  // Input validation: Ensure init is an object or undefined, not null
  if (init !== undefined && (typeof init !== 'object' || init === null)) {
    console.error("workerFetch called with invalid init object: must be an object or undefined.");
    return null;
  }
  
  // Merge defaults with provided init, ensuring provided values take precedence
  const effectiveInit: RequestInit & { timeoutMs?: number } = {
    method: "GET",
    timeoutMs: 5000,
    ...(init as RequestInit & { timeoutMs?: number }),
  };
  
  const defaultTimeoutMs = 5000;
  const timeoutMs = effectiveInit.timeoutMs ?? defaultTimeoutMs;

  // ── API-key propagation (operator, 2026-11-23) ────────────────────────
  // The worker gates its POST mirrors with the same x-loop-key contract
  // as src/middleware.ts (fail-closed). The app routes that proxy to the
  // worker are themselves middleware-gated, so by the time a request
  // reaches this client it is authenticated — but the worker cannot see
  // the caller's header, so we attach the SERVER's key here. Read from
  // the live env (Next loads .env) per-call, same as the middleware.
  const headers = new Headers(effectiveInit.headers);
  const apiKey = process.env.LOOP_API_KEY;
  if (apiKey && !headers.has("x-loop-key")) {
    headers.set("x-loop-key", apiKey);
  }

  const controller = new AbortController();
  const requestTimeoutMs = 500;
  const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);
  // audit 2026-12-09: the old Promise.race timeout promise never cleared its
  // setTimeout — every call held an event-loop timer for timeoutMs after
  // completion (churn on the hot status-poll path). Keep a handle and clear
  // it on every exit path.
  let raceTimerId: ReturnType<typeof setTimeout> | undefined;

  try {
    const fetchPromise = fetch(`${WORKER_URL}${pathname}`, {
      method: effectiveInit.method,
      headers,
      body: effectiveInit.body,
      signal: controller.signal,
    });

    // Use Promise.race correctly: race fetch against a timeout promise
    const timeoutPromise = new Promise<Response>((_, reject) => {
        raceTimerId = setTimeout(() => reject(new DOMException('Timeout', 'AbortError')), timeoutMs);
    });
    
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    
    clearTimeout(timeoutId);
    if (raceTimerId !== undefined) clearTimeout(raceTimerId);

    let data: T | null = null;

    // Parse whenever the body is JSON — INCLUDING non-2xx statuses. The
    // worker always answers JSON (its json() helper), and its error
    // bodies carry actionable payloads (e.g. the 423 MUTATION FREEZE
    // notice) that routes forward to the UI. The old `if (res.ok)` guard
    // silently dropped them, which turned a worker-side freeze refusal
    // into "Worker unreachable mid-cycle" (502) at the app edge — the
    // stop route's `(r.data as { error?: string })?.error` cast was
    // already written to consume bodies the guard never delivered.
    try {
      data = await res.json() as T;
    } catch (e) {
      // Non-JSON body on this status (shouldn't happen if worker is correct)
      if (e instanceof SyntaxError) {
        console.error(`Failed to parse JSON response from ${WORKER_URL}${pathname} (Status: ${res.status}): Body was not valid JSON.`);
      } else {
        console.error(`Failed to parse JSON response from ${WORKER_URL}${pathname} (Status: ${res.status}):`, e);
      }
    }
    // Callers use res.ok / res.status for decisions; data now carries the
    // worker's payload on BOTH success and refusal.

    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    clearTimeout(timeoutId);
    if (raceTimerId !== undefined) clearTimeout(raceTimerId);
    // Catch specific network/timeout errors, but still return null as per contract
    if (error instanceof DOMException && error.name === 'AbortError') {
        // Cripple-check F9: a chronically slow worker (always timing out)
        // used to produce ZERO log output anywhere — every route caller
        // silently mapped null to its fallback. Warn once per call site
        // pattern so the degradation is visible in the server log.
        console.warn(`workerFetch timeout/abort: ${WORKER_URL}${pathname} (${timeoutMs}ms)`);
    } else {
        console.error(`Error fetching ${WORKER_URL}${pathname}:`, error);
    }
    return null;
  }
}

/** Health-check the worker; respawn it if down. Returns whether the
 *  worker is reachable when this resolves. Never throws. */
export async function ensureWorkerRunning(): Promise<boolean> {
  // Check for empty or undefined URL configuration
  if (isWorkerUnconfigured()) {
    console.error("WORKER_URL is not configured or is empty. Cannot ensure worker is running.");
    spawnGuard.healthCheckSuccessful = false;
    return false;
  }

  // Fast path: check health first without triggering spawn logic
  try {
    const controller = new AbortController();
    const probeTimeoutId = setTimeout(() => controller.abort(), 500);
    const probe = await fetch(`${WORKER_URL}/health`, {
      signal: controller.signal,
    });
    clearTimeout(probeTimeoutId);
    if (probe.ok) {
      spawnGuard.healthCheckSuccessful = true;
      return true;
    }
  } catch {
    /* down — proceed to spawn logic */
  }

  // Respawn guard: at most one spawn attempt per 20s per process. 2026-12-09
  // audit: the window used to be 10s AND isSpawning was released before the
  // sequential boot-probe loop finished, so a caller arriving >10s into a
  // slow cold boot passed the guard and double-spawned the worker. The
  // window now covers spawn + the ~10s probe budget with margin, and
  // isSpawning stays held until the probe loop resolves.
  const SPAWN_COOLDOWN_MS = 20_000;
  if (Date.now() - spawnGuard.lastSpawnAt < SPAWN_COOLDOWN_MS || spawnGuard.isSpawning) return spawnGuard.healthCheckSuccessful;
  
  spawnGuard.lastSpawnAt = Date.now();
  spawnGuard.isSpawning = true;
  spawnGuard.healthCheckSuccessful = false; // Reset health status before attempting spawn

  let outFd: number | undefined;

  try {
    // Attempt to open log file first to isolate FS errors
    const fs = await import("fs");
    outFd = fs.openSync(
      "mini-services/loop-worker/worker.log",
      "a"
    );
  } catch (error) {
    console.error("Failed to open worker log file:", error);
    // If opening fails, we cannot proceed with logging, but we continue to spawn attempt.
  }

  // Use imported modules directly since we imported them at the top level
  const { spawn } = await import("child_process");
  
  const workerIndexPath = "mini-services/loop-worker/index.ts";

  try {
    const child = spawn(
      "bun",
      [workerIndexPath],
      {
        cwd: process.cwd(), // project root — worker resolves .env + tsconfig paths
        stdio: ["ignore", outFd ?? "ignore", outFd ?? "ignore"], // 2026-12-09 audit: the old fd-0 fallback bound worker output to the parent's stdin (silently lost); log-open failure now degrades to "ignore"
        detached: true,
      }
    );
    // audit 2026-12-09: a detached child can still emit an async "error"
    // event (ENOENT/EMFILE) AFTER spawn() returns — an 'error' event with
    // no listener is an uncaught exception, i.e. the self-heal path could
    // crash the whole Next server process on a rare spawn failure.
    child.on("error", (err) => {
      console.error("Loop worker spawn error (async, child not started):", err);
    });
    child.unref();
  } catch (error) {
    console.error("Failed to spawn loop worker:", error);
    spawnGuard.isSpawning = false;
    return false;
  } finally {
    // AUDIT FIX: close the parent's copy of the log fd. The child dups
    // its own copy inside spawn(), so the parent's is dead weight once
    // spawn returns (or throws). The old comment admitted the leak
    // ("file descriptor leak remains if spawn succeeded but health check
    // failed") — a flapping worker with a 1/10s respawn budget was
    // slowly exhausting the fd table.
    if (outFd !== undefined) {
      try {
        (await import("fs")).closeSync(outFd);
      } catch {
        /* already closed or invalid — nothing to do */
      }
    }
    // NOTE: isSpawning intentionally stays TRUE here — the guard must
    // cover the spawn AND the boot-probe loop below (double-spawn race,
    // 2026-12-09 audit). It is released right before returning.
  }

  // Wait up to ~5s for boot (pipeline import graph: Prisma + TS compiler
  // + SDK — a cold boot takes a moment; the constructor then honors the
  // armed tier on its own).
  // audit 2026-12-09: the old "wait" fired all 10 probes in parallel —
  // every probe started immediately with a 500ms timeout, so Promise.all
  // settled in ~500ms TOTAL, not 5s. A cold worker that binds :3004 after
  // 1-2s failed all 10 probes, ensureWorkerRunning() returned false, and
  // the start/trigger/reboot routes told the operator "worker unreachable"
  // for a worker that was actually coming up. Probe SEQUENTIALLY over the
  // deadline so the full ~5s budget is actually available.
  let workerUp = false;
  const MAX_BOOT_ATTEMPTS = 10;
  const PROBE_INTERVAL_MS = 500;
  for (let attempt = 0; attempt < MAX_BOOT_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const probeTimeoutId = setTimeout(() => controller.abort(), 500);
    try {
      const probe = await fetch(`${WORKER_URL}/health`, {
        signal: controller.signal,
      });
      clearTimeout(probeTimeoutId);
      if (probe.ok) {
        workerUp = true;
        break;
      }
    } catch {
      clearTimeout(probeTimeoutId);
    }
    // Inter-probe gap: a cold boot takes 1-5s — give it room before the
    // next attempt (total worst-case wait ≈ 10 × (500ms timeout + gap)).
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
  }

  spawnGuard.healthCheckSuccessful = workerUp;
  spawnGuard.isSpawning = false;
  return workerUp;
}

/** Fire-and-forget self-heal for read paths (status polls): never blocks
 *  the response on a respawn; the next poll finds the worker up. */
export function healWorkerInBackground(): void {
  void ensureWorkerRunning().catch(() => {});
}

// 2026-12-09 audit: isWorkerRunning / getWorkerStatus / isWorkerHealthy /
// getSpawnGuardState / WorkerStatus removed — zero importers anywhere in
// src/ (offline-status defines its own WorkerStatusShape). Dead exports.