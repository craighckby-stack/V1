/**
 * Loop Worker (port 3004) — the self-enhancement loop, extracted from the
 * Next.js server process.
 *
 * WHY THIS EXISTS (the "worker split" refactor):
 *   The loop used to run as a `globalThis.__selfEnhanceLoop` singleton
 *   INSIDE the Next.js dev server. That single decision caused an entire
 *   class of complexity:
 *     - hot-swap's globalThis pin-clearing machinery (Turbopack module
 *       graphs re-create singletons per compile; the reaper could restore
 *       STALE code — see postmortem operator-edit-module-reload.json)
 *     - the in-memory-typecheck dance (Turbopack must never see a broken
 *       file, because the loop shares the process with the compiler)
 *     - event-loop coupling: every spawnSync gate froze all /api/* polls
 *   A dedicated worker deletes the class: the loop is just a Bun process.
 *   Next.js becomes a pure UI + read-only proxy over the worker and DB.
 *
 * CONTRACT: every endpoint mirrors the JSON shape of the /api/self-enhance/*
 * route it replaced, so the dashboard needs zero changes. Armed-state
 * (.git/info/loop-self-enhance-armed.json) stays SERVER-owned: control
 * routes write the intent tier, the worker's constructor auto-start honors
 * it at boot — exactly the pre-split semantics.
 *
 * NO --hot, deliberately: this process runs the loop that MUTATES the very
 * source files --hot watches. A mid-cycle hot-restart would abort an
 * in-flight gate chain (the exact failure mode the in-memory typecheck was
 * built to avoid). Restarts are operator actions or instrumentation
 * respawns — never file-watch reactions.
 *
 * ORACLE EVENTS: this process sets LOOP_WORKER=1 so oracle-events.ts
 * dual-writes its ring-buffer events to the Next.js server's ingest
 * endpoint — the console stream keeps one ring, one sequence space, and
 * the UI never notices the loop changed processes.
 */

import { readFileSync, writeFileSync, unlinkSync, openSync, closeSync, readlinkSync } from "fs";
import { join } from "path";
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn as cpSpawn } from "node:child_process";

const PORT = 3004;
/** mini-services/loop-worker → project root (two levels up). */
const PROJECT_ROOT = join(import.meta.dir, "..", "..");

// ── ENV: load the project .env BEFORE any pipeline import ────────────────
// The pipeline needs DATABASE_URL (Prisma) and LLM keys at import time.
// Bun auto-loads .env from CWD, but the worker may be spawned from the
// project root OR its own dir — so load explicitly and never override
// variables the spawner already set.
try {
  const envSrc = readFileSync(join(PROJECT_ROOT, ".env"), "utf-8");
  for (const line of envSrc.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) {
      const key = m[1];
      const value = m[2].trim().replace(/^["']|["']$/g, "");
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  }
} catch (err) {
  if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
    console.warn("[LOOP-WORKER] .env file not found, relying on inherited environment.");
  } else {
    console.error("[LOOP-WORKER] Failed to load or parse .env file:", err instanceof Error ? err.stack : String(err));
  }
}
// Activates the oracle-events dual-write bridge (worker → server ingest).
process.env.LOOP_WORKER = "1";

// Never boot a second oracle scheduler here: the scheduler is timer+DB
// work that belongs to the server process (it boots on first oracle API
// route import there). oracle-auto does NOT import it, so no guard is
// strictly needed — this env flag is belt-and-suspenders for any future
// transitive import.
process.env.ORACLE_SCHEDULER_DISABLED = "1";

// Fail-closed warning fires at most once per worker process.
let warnedKeyMissing = false;

/** Constant-time key comparison (operator, 2026-11-23 round 3): mirrors
 * src/middleware.ts — the old direct string compare short-circuits on the
 * first differing byte, leaking key-prefix information through response
 * timing. Fixed-length sha256 digests make timingSafeEqual applicable
 * for any key length and leak nothing. */
function keyMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

async function main() {
  // ── SINGLE-INSTANCE GUARD (audit 2026-12-04) ───────────────────────
  // Three uncoordinated respawn paths (server instrumentation,
  // loop-worker-client, dev-watchdog) used to race each other: two
  // workers both boot, both auto-start the loop from the armed tier,
  // and the second Bun.serve throws EADDRINUSE → process.exit(1) →
  // crash-loop burning the spawners' budget (observed: loop-worker.log
  // "Failed to start server. Is port 3004 in use?"). Worse, the crash
  // happened AFTER the constructor auto-started the loop, so for a few
  // seconds TWO mutation loops ran concurrently. A pid lockfile makes
  // redundant spawns exit CLEANLY before any pipeline import starts a
  // loop; stale locks (dead holder) are reaped and retried once.
  //
  // IDENTITY, not liveness (fix 2026-12-04 post-reboot): kill(pid, 0)
  // only proves *something* answers for that number. After a machine
  // reboot the stale lock's PID gets recycled — observed live: the old
  // worker's PID 1220 landed on a V8Worker THREAD of the freshly
  // booted `next dev` (threads answer kill(0) too, and ps hides them),
  // so every respawn attempt saw "holder alive" and exited cleanly
  // forever. The holder now only counts when /proc shows a process
  // leader whose cmdline/cwd actually belongs to this worker.
  const LOCK_PATH = join(PROJECT_ROOT, ".git", "info", "loop-worker.lock");
  const holderIsLoopWorker = (pid: number): boolean => {
    try {
      const stat = readFileSync(`/proc/${pid}/status`, "utf-8");
      const tgid = Number(/Tgid:\s+(\d+)/.exec(stat)?.[1] ?? pid);
      if (tgid !== pid) return false; // non-leader thread → recycled TID
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf-8");
      if (!cmdline.replace(/\0/g, "").trim()) return false; // zombie/kernel
      if (cmdline.includes("loop-worker")) return true; // bun mini-services/loop-worker/index.ts
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`); // bun index.ts run from the worker dir
        return cwd === import.meta.dir || cwd.startsWith(import.meta.dir + "/");
      } catch {
        return false;
      }
    } catch {
      // /proc entry gone (holder dead) — or a non-Linux host without
      // /proc, where kill(0) is the best available probe.
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }
  };
  const acquireLock = (): boolean => {
    try {
      const fd = openSync(LOCK_PATH, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      try {
        const holderPid = parseInt(readFileSync(LOCK_PATH, "utf-8").trim(), 10);
        if (Number.isFinite(holderPid) && holderPid > 0 && holderIsLoopWorker(holderPid)) {
          return false; // a live loop-worker holds it — real second instance
        }
      } catch {
        /* unreadable lock — treat as stale */
      }
      try { unlinkSync(LOCK_PATH); } catch { /* raced with another reaper */ }
      try {
        const fd = openSync(LOCK_PATH, "wx");
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        return true;
      } catch {
        return false;
      }
    }
  };
  if (!acquireLock()) {
    console.log("[LOOP-WORKER] another instance is already running — exiting cleanly (single-instance guard)");
    process.exit(0);
  }
  const releaseLock = () => {
    try { unlinkSync(LOCK_PATH); } catch { /* already gone */ }
  };
  process.on("SIGTERM", () => { releaseLock(); process.exit(0); });
  process.on("SIGINT", () => { releaseLock(); process.exit(0); });
  // Dynamic imports: the entire pipeline graph (Prisma client, z-ai SDK,
  // TypeScript compiler) loads only after the env above is in place.
  const { liveSelfEnhanceLoop } = await import(
    "../../src/lib/pipeline/autonomous/self-enhance-loop"
  );
  const agentLlm = await import("../../src/lib/pipeline/llm/agent-llm");
  // Operator mutation freeze — pure leaf module (fs+path only), safe to
  // import statically, but kept here with the graph for symmetry. Read
  // LIVE on every check: the control route writes the shared file and
  // this process sees it on the next guard evaluation, no restart.
  const freeze = await import(
    "../../src/lib/pipeline/autonomous/mutation-freeze"
  );
  // Health metrics — powers the periodic baseline check below (keeps the
  // dashboard's health trend flowing even while the loop is stopped or
  // frozen: the system keeps watching its own codebase integrity).
  const healthMetrics = await import(
    "../../src/lib/pipeline/autonomous/health-metrics"
  );

  // Warm the Z.AI cortex in THIS process — the loop's LLM calls happen
  // here now; the server's warm-up no longer covers them.
  agentLlm.warmZaiCortex();

  const loop = liveSelfEnhanceLoop();
  // NOTE: no explicit start call — the constructor's boot auto-start
  // honors the armed tier (.git/info/loop-self-enhance-armed.json), the
  // same contract the in-server loop had. Control routes write that tier.

  // Auto main sync — keeps origin/main caught up with the live tree on a
  // 15-min cadence (operator directive 2026-12-12, post-reconciliation):
  // a thin scheduler over pushCurrentState({ stagePaths: [] }) — pure HEAD
  // push, no-op when in sync, inherits every gate (safe-mode, freeze,
  // offline, secret-scan, seed rebase-retry, circuit breaker). Runs HERE
  // only (single runner) and holds the tree lock, so its divergence rebase
  // can never race the loop's write→commit span. See main-sync.ts.
  const mainSync = await import("../../src/lib/pipeline/autonomous/main-sync");
  mainSync.startAutoMainSync();

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  try {
    Bun.serve({
    port: PORT,
    async fetch(req) {
      const url = new URL(req.url).pathname;
      try {
        // Liveness — used by the server's ensureWorkerRunning() respawn
        // logic and /api/health.
        if (url === "/health") {
          return json({
            ok: true,
            running: loop.isRunning(),
            continuous: loop.isContinuous(),
            pid: process.pid,
          });
        }

        // Mirror of GET /api/self-enhance/status — identical shape.
        if (url === "/status") {
          // Await the durable-stats hydration gate before snapshotting so
          // the first poll after a boot returns the real persisted
          // counters, not the pre-hydration zeros (which would show as
          // cycles:0 while the self-model panel already has historical
          // attempts bootstrapped from the corpus). The promise never
          // rejects and resolves in <1s on a warm boot (file read), so
          // the added latency is negligible after the first poll.
          await loop.whenStatsReady();
          const freezeState = freeze.readMutationFreezeState();
          return json({
            running: loop.isRunning(),
            stats: loop.getStats(),
            logs: loop.getLogs(),
            currentFile: loop.getCurrentFile(),
            // The AUTHORITATIVE LLM gate for loop work lives in this
            // process now — the UI's 429 countdown reads it from here.
            llmGate: agentLlm.llmGateInfo?.(),
            saturation: loop.getSaturation(),
            // Operator mutation-freeze state — read from the shared
            // wipe-proof file so the dashboard shows the lock even if
            // this worker was booted before the freeze landed. The
            // server-side status route re-reads the same file, so the
            // two sources can never disagree for more than a poll.
            mutationFrozen: freezeState?.frozen === true,
            freezeState: freezeState?.frozen ? freezeState : null,
            // Network/outage state (10-day endurance test — net-status.ts).
            // offline=true means the loop is in OFFLINE mode: cycles idle,
            // deterministic SelfTasks still apply locally, pushes defer
            // (commit-only) until the probe recovers. Distinguishes
            // "offline but alive" from a genuine stall for the dashboard
            // banner and the cron heartbeat's stall check.
            net: loop.getNetStatus(),
            // Honest live-branch accounting vs the monotonic loop-NN
            // counter (which is a lifetime mutation tally, not a live
            // count). Surfaces the retention drain's last result so the
            // dashboard can show "N live / max loop-M" instead of letting
            // "loop-1012" read as ~1000 branches. Null before the first
            // drain that ran; refreshes on the next push.
            branchRetention: loop.getBranchRetention(),
          });
        }

        if (req.method !== "POST") {
          return json({ error: "method not allowed" }, 405);
        }

        // ── API-KEY GATE, FAIL-CLOSED (operator, 2026-11-23) ────────────
        // This port is reachable through the gateway's XTransformPort
        // pattern — the /unlock PIN re-validation below exists for exactly
        // that reason, and the freeze checks on /start /reboot /trigger
        // have the same rationale. The same contract must hold for the
        // API key: src/middleware.ts gates the app's mutating routes,
        // but these POST mirrors are a SECOND mutating surface. Without
        // this gate, the app-side hardening is bypassable by talking to
        // :3004 directly (start/stop/reboot/trigger/skip/rescan with no
        // auth at all). Semantics mirror the middleware exactly:
        //   LOOP_API_KEY unset  → 503 fail-closed (the gate LOCKS, not opens)
        //   wrong/missing key  → 401
        // The worker loads the project .env at boot (see the ENV block
        // above), so the key configured for the app is available here.
        // GET /health and /status stay open — read-only, used by the
        // server's respawn probe and the status proxy.
        const expectedKey = process.env.LOOP_API_KEY;
        if (!expectedKey) {
          if (!warnedKeyMissing) {
            warnedKeyMissing = true;
            console.error(
              "[LOOP-WORKER] LOOP_API_KEY is not set — mutating worker endpoints are LOCKED (fail-closed). " +
                "Set LOOP_API_KEY in the project .env to enable them with the x-loop-key header."
            );
          }
          return json(
            {
              error:
                "mutation gate locked — LOOP_API_KEY is not configured on the worker (fail-closed). Set it in .env, then send it as the x-loop-key header.",
            },
            503
          );
        }
        if (!keyMatches(req.headers.get("x-loop-key"), expectedKey)) {
          return json(
            { error: "unauthorized — mutating worker endpoints require the x-loop-key header." },
            401
          );
        }

        // Mirror of POST /api/self-enhance/start (armed write stays on the
        // server; this only drives the runtime).
        if (url === "/start") {
          // Operator mutation freeze: refuse to launch the continuous
          // loop. The edge route already refused (and never wrote
          // armed:true), but this port is reachable via the gateway's
          // XTransformPort pattern — the freeze must hold here too.
          if (freeze.isMutationFrozen()) {
            return json(
              {
                started: false,
                frozen: true,
                error: freeze.mutationFreezeNotice(),
              },
              423
            );
          }
          if (loop.isContinuous()) {
            return json({
              started: true,
              alreadyRunning: true,
              message: "Continuous self-enhancement already running",
            });
          }
          loop.runContinuous().catch((err) => {
            console.error("[LOOP-WORKER] continuous loop crashed:", err instanceof Error ? err.stack : err);
          });
          return json({ started: true });
        }

        // Mirror of POST /api/self-enhance/stop (runtime only; the armed
        // tier was already cleared server-side).
        if (url === "/stop") {
          loop.stop();
          return json({ stopped: true });
        }

        // Mirror of POST /api/self-enhance/reboot: stop → (armed already
        // re-written server-side) → fresh runContinuous.
        if (url === "/reboot") {
          if (freeze.isMutationFrozen()) {
            return json(
              {
                rebooted: false,
                frozen: true,
                error: freeze.mutationFreezeNotice(),
              },
              423
            );
          }
          const wasRunning = loop.isContinuous();
          if (wasRunning) loop.stop();
          loop.runContinuous().catch((err) => {
            console.error("[LOOP-WORKER] reboot restart crashed:", err instanceof Error ? err.stack : err);
          });
          return json({
            rebooted: true,
            running: true,
            wasRunning,
            armed: true,
            message: wasRunning
              ? "Self-enhancement loop rebooted — in-flight cycle aborted, fresh loop started with the new provider chain. Armed state persisted — it auto-starts on the next system boot too."
              : "Self-enhancement loop started — running with the new provider chain. Armed state persisted — it auto-starts on the next system boot too.",
          });
        }

        // Mirror of POST /api/self-enhance/trigger (cooldown is enforced
        // at the server route — the edge is the right place for it).
        if (url === "/trigger") {
          if (freeze.isMutationFrozen()) {
            return json(
              {
                filesScanned: 0,
                filesEnhanced: 0,
                results: [],
                frozen: true,
                error: freeze.mutationFreezeNotice(),
              },
              423
            );
          }
          const result = await loop.runCycle();
          return json(result);
        }

        // Mirror of POST /api/self-enhance/rescan
        if (url === "/rescan") {
          const scan = await loop.rescan();
          return json({ ok: true, ...scan });
        }

        // Mirror of POST /api/self-enhance/unlock  body: { filePath }
        //
        // PINLESS BY DESIGN (operator, 2026-11-26): the retired two-tier
        // PIN scheme (a separate operator PIN + master PIN + persisted
        // master mode) was removed — it was self-documented as "a speed
        // bump, not a security boundary", and the real boundary (protected-files
        // + the gate chain, which no PIN ever bypassed) is unchanged.
        // Unlocking a saturated file is low-stakes: every subsequent
        // write still passes mutation-guard → structural → AST diff →
        // syntax → lint → typecheck, and the churn control is now the
        // escalating auto-relock backoff (lockCount doubling, 24h cap)
        // rather than PIN friction. A stale `pin` field in the body is
        // accepted and ignored (old UI payloads keep working).
        if (url === "/unlock") {
          let body;
          try {
            body = await req.json();
          } catch {
            return json({ ok: false, error: "Invalid JSON in request body" }, 400);
          }

          if (!body || typeof body !== "object" || !("filePath" in body)) {
            return json({ ok: false, error: "filePath is required in request body" }, 400);
          }

          const { filePath } = body as { filePath?: unknown };
          if (!filePath || typeof filePath !== "string") {
            return json({ ok: false, error: "filePath must be a non-empty string" }, 400);
          }

          const result = loop.unlockFile(filePath);
          console.log(`[LOOP-WORKER] unlock for ${filePath}: ${result.unlocked ? "ok" : result.reason}`);
          return json({ ok: result.unlocked, ...result });
        }

        // Mirror of POST /api/self-enhance/skip
        if (url === "/skip") {
          const result = await loop.skipNext();
          return json(result);
        }

        return json({ error: "not found" }, 404);
      } catch (err) {
        const error = err instanceof Error ? err.message : "Unknown error";
        console.error("[LOOP-WORKER] Request failed:", err instanceof Error ? err.stack : err);
        return json({ error }, 500);
      }
    },
    });
  } catch (err) {
    // Bind failure (EADDRINUSE etc.) — the single-instance lock above
    // makes this a pathological residual (lock won but port busy, e.g.
    // a non-worker process squatting the port). Exit CLEANLY (not
    // exit(1)) so spawners don't read it as a crash-loop signal, and
    // release the lock so the process squatting the port (if a real
    // worker restarted without the lock) can be tracked.
    releaseLock();
    console.error("[LOOP-WORKER] Bun.serve failed to bind port", PORT, "— exiting cleanly:", err instanceof Error ? err.message : err);
    process.exit(0);
  }

  console.log(`[LOOP-WORKER] listening on 0.0.0.0:${PORT} (pid ${process.pid})`);
  console.log("[LOOP-WORKER] self-enhance loop loaded; armed tier governs auto-start");

  // ── BASELINE HEALTH MONITOR (operator freeze companion) ──────────────
  // The loop's own cycle hook (captureAndPersistHealthSnapshot every N
  // cycles) stops firing when the loop is stopped or frozen — but the
  // dashboard's health trend is the operator's window into codebase
  // integrity (tests / tsc / lint), which matters MOST in a frozen
  // system: if anything ever breaks the locked state (a stray edit, a
  // disk fault, a bad actor), the trend must show it. This timer keeps
  // the snapshot stream alive regardless of loop state.
  //
  // ASYNC MODE (mandatory here): the checks run via the non-blocking
  // runner (mode:"async") — a ~20s snapshot window must never block
  // this process's HTTP loop. The first rollout used the sync capture:
  // /health went unresponsive for the snapshot's duration, the server's
  // respawn logic misread it as a dead worker, and respawn attempts
  // piled up on the port conflict (harmless but noisy, and a genuinely
  // dead worker would have been masked by the noise).
  //
  // Cost: ~3-20s of child processes every 15 minutes; first snapshot 90s
  // after boot so a fresh worker reports promptly without racing the
  // boot hydration.
  const HEALTH_MONITOR_INTERVAL_MS = 15 * 60 * 1000;
  const runHealthSnapshot = async (why: string) => {
    if (!loop || !healthMetrics) {
        console.error("[LOOP-WORKER] Cannot run health snapshot: 'loop' or 'healthMetrics' dependency is missing.");
        return;
    }
    try {
      const cycleNumber = loop.getStats().cyclesCompleted;
      const snapshot = await healthMetrics.captureAndPersistHealthSnapshot(
        cycleNumber,
        { mode: "async" }
      );
      if (!snapshot.ok) {
        console.warn(
          `[LOOP-WORKER] health snapshot (${why}) captured with errors:`,
          snapshot.error ?? "unknown"
        );
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      // Best-effort by contract — a failed snapshot never kills the worker.
      console.error(
        `[LOOP-WORKER] health snapshot failed for reason "${why}". Monitor continues. Error: ${errorMessage}`
      );
    }
  };
  setTimeout(() => {
    void runHealthSnapshot("boot");
  }, 90_000).unref?.();
  const healthTimer = setInterval(() => {
    void runHealthSnapshot("interval");
  }, HEALTH_MONITOR_INTERVAL_MS);
  healthTimer.unref?.();
  console.log(
    `[LOOP-WORKER] baseline health monitor armed — async snapshot every ${HEALTH_MONITOR_INTERVAL_MS / 60000}min (tests/tsc/lint), independent of loop state`
  );

  // ── DB TIER-BACKUP CADENCE (operator, 2026-11-23 round 3) ────────────
  // The wipe-proof tier (.git/info/loop-db-backup/) is the learning
  // history's only machine-restart survivor. dev.sh refreshes it at boot,
  // but between boots NOTHING did — the original "10-min backup loop"
  // lived outside the repo, died after one iteration, and nothing
  // respawned it (re-analysis finding, round 3). A shell loop spawned
  // from a tool shell does not survive that shell's process-group
  // cleanup in this sandbox; THIS process (long-lived, server-respawned)
  // is the reliable cadence owner — same pattern as the health monitor
  // above. scripts/loop-db-tier.ts is registry-protected AND this file
  // is too: the system being recovered can never rewrite its own
  // recovery cadence. (consolidation, 2026-12-04) The cadence is owned by
  // THIS worker plus the in-app supervisor's 10-min interval
  // (src/lib/supervise/supervisor.ts) — dev.sh no longer spawns
  // .zscripts/db-tier-loop.sh at boot (that file is orphaned, kept only
  // for manual tier maintenance); the tier script's VACUUM-INTO slot
  // handling makes overlap safe anyway.
  const TIER_BACKUP_INTERVAL_MS = 10 * 60 * 1000;
  const runTierBackup = (why: string) => {
    if (!why || typeof why !== 'string' || why.trim().length === 0) {
        console.error("[LOOP-WORKER] Cannot run db-tier backup: 'why' parameter is missing or empty.");
        return;
    }
    try {
      const child = cpSpawn("bun", ["scripts/loop-db-tier.ts", "backup"], {
        cwd: PROJECT_ROOT,
        stdio: ["ignore", "inherit", "inherit"], // outcome lines land in the worker log
      });
      
      // Set a timeout to prevent indefinite hanging
      const timeout = setTimeout(() => {
        if (child.pid) {
          console.warn(`[LOOP-WORKER] db-tier backup process (pid ${child.pid}) timed out after 5 minutes`);
          child.kill('SIGTERM');
        }
      }, 300000); // 5 minutes
      
      child.on('exit', (code) => {
        clearTimeout(timeout);
        if (code !== 0) {
          console.error(`[LOOP-WORKER] db-tier backup process (pid ${child.pid}) exited with code ${code}`);
        } else {
          console.log(`[LOOP-WORKER] db-tier backup completed successfully (${why}, pid ${child.pid})`);
        }
      });
      
      child.unref();
      console.log(`[LOOP-WORKER] db-tier backup spawned (${why}, pid ${child.pid})`);
    } catch (err) {
      // Best-effort by contract — a failed spawn never kills the worker;
      // the next interval retries.
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(
        "[LOOP-WORKER] db-tier backup spawn failed for reason:",
        why,
        `Error details: ${errorMessage}`
      );
    }
  };
  setTimeout(() => runTierBackup("boot"), 60_000).unref?.();
  const tierTimer = setInterval(() => runTierBackup("interval"), TIER_BACKUP_INTERVAL_MS);
  tierTimer.unref?.();
  console.log(
    `[LOOP-WORKER] db-tier backup cadence armed — wipe-proof tier refresh every ${TIER_BACKUP_INTERVAL_MS / 60000}min, independent of loop state`
  );
}

// A telemetry/worker process must stay alive: log and continue, never let
// one bad request or a stray rejection kill the loop mid-gate-chain.
process.on("uncaughtException", (err) => {
  console.error("[LOOP-WORKER] UNCAUGHT EXCEPTION (worker stays up):", err instanceof Error ? err.stack : err);
});
process.on("unhandledRejection", (err) => {
  console.error("[LOOP-WORKER] UNHANDLED REJECTION (worker stays up):", err instanceof Error ? err.stack : err);
});

main().catch((err) => {
  console.error("[LOOP-WORKER] fatal boot error:", err instanceof Error ? err.stack : err);
  process.exit(1);
});