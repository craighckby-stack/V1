/**
 * In-app LOOP supervisor — the dev-watchdog retired into the server
 * process (consolidation, 2026-12-04).
 *
 * WHY THIS EXISTS
 * ───────────────
 * The old architecture ran supervision as a constellation of agents: a
 * resident watchdog process on :3005, a cron heartbeat feeding the
 * dead-man's switch, a shell loop backing up the DB, and three
 * overlapping respawn paths (instrumentation, loop-worker-client,
 * watchdog) racing each other. Today's 15-hour outage was pure
 * agent-architecture tax: the loop was healthy, but a recycled PID
 * fooled the watchdog layer's lock probe and nothing could restart it.
 *
 * The consolidation: ONE supervisor, ONE process, ONE place for state.
 * The Next.js server already owned a boot-time spawn path
 * (instrumentation.ts) and an on-demand self-heal
 * (loop-worker-client.ensureWorkerRunning) — this module makes that
 * ownership CONTINUOUS instead of opportunistic:
 *
 *   - PROBES (30s): loop-worker :3004/health, loop-ws :3003/health,
 *     fleet-harvester :3010/api/health. 2-strike respawn, 90s grace,
 *     16/hour budget per target — watchdog semantics, ported verbatim.
 *   - MEMGUARD: the kernel OOM-killer shoots bun processes at ~1.3GB
 *     (observed 2026-11-22/24); ceilings convert that into CONTROLLED
 *     recycles at known moments. Worker: RSS > 1550MB → SIGTERM (its
 *     SIGTERM handler releases the lock cleanly) → 2-strike respawn.
 *     SELF: anon > 900MB post-warmup → spawn the one-shot detached
 *     helper (.zscripts/dev-self-restart.sh) and process.exit() — the
 *     helper relaunches the server, whose instrumentation reboots this
 *     supervisor. A process cannot resurrect itself; the helper is the
 *     smallest possible thing that survives our own death.
 *   - DEAD-MAN FEED: markOperatorTouch("in-app-supervisor") at boot and
 *     every 6h. SEMANTIC SHIFT (operator-approved consolidation): the
 *     switch now means "the supervision layer is alive", not "a human
 *     or cron delegate checked in" — the loop keeps running while this
 *     server lives, and auto-pauses 24h after the supervision layer
 *     dies. The quota-burn safety net survives; the flaky cron hop
 *     (which failed every run during machine pauses) is gone.
 *   - DB-TIER BACKUP: every 10min, `bun scripts/loop-db-tier.ts backup`
 *     (the resident db-tier-loop.sh shell process is retired; same
 *     cadence, same log, one less pidfile-guarded resident).
 *   - GA WATCHDOG: every 6h, probe the loop's PAT + the latest
 *     concluded runs of the scheduled GitHub workflows and record a
 *     postmortem scar when the GitHub side is dead (see
 *     pipeline/autonomous/ga-watchdog.ts — operator-approved
 *     2026-12-28 after the silent 2026-12-14→28 PAT outage). Hosted
 *     here, OUTSIDE loop-runtime, so an outage is still detected while
 *     the loop itself is walled, paused, or stopped.
 *
 * WHAT THIS MODULE DELIBERATELY DOES NOT DO
 *   - No port, no lock, no HTTP surface of its own: the status route
 *     (src/app/api/supervise/status) reads the shared state snapshot.
 *   - No self-kill without a relauncher: the helper is spawned FIRST;
 *     only a confirmed helper spawn arms the exit.
 *   - Lives OUTSIDE the loop's scan scopes (src/lib/pipeline,
 *     src/app, src/components): the loop can never mutate its own
 *     supervisor. The status route under src/app IS scannable — it is
 *     read-only, so a mutation there is gated and low-stakes.
 *
 * All heavy imports are dynamic or leaf-only: instrumentation boots
 * this module before the first request, and a supervisor failure must
 * never take the server down with it.
 */

import { openSync, closeSync, readFileSync } from "fs";
import { join } from "path";
import { spawn } from "child_process";
import { markOperatorTouch } from "../pipeline/autonomous/operator-touch";
import { ensureWorkerRunning } from "../pipeline/autonomous/loop-worker-client";

// ── Tunables (ported from the watchdog's live-tuned values) ────────────
const PROBE_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
const STRIKES_TO_RESPAWN = 2;
const GRACE_MS_AFTER_SPAWN = 90_000;
// 16/hour: memory-guard recycles are legitimate restarts (~10/hour at
// full mutation load) and must not be starved by a crash-storm budget.
const MAX_SPAWNS_PER_HOUR = 16;

// Memory ceilings — see the watchdog RETUNE 1-4 history (2026-11-24):
// anon is the currency the OOM killer spends; RSS ≥ anon is the safe
// (conservative) direction for the worker, whose working set is
// compiler/prisma anon.
// RETUNE 5 (2026-12-05): the 900MB ceiling recycled servers at the
// FIRST sweep past it the moment warmup grace expired (06:52:22 and
// 07:00:36 recycles — both at ~5min age, anon 1112MB), but that
// reading is active-use inflation, not a leak: Turbopack route
// compiles pushed anon to 900-1100MB, and a fresh boot settles at
// ~770MB. First-sweep firing = a recycle every ~5min while the
// dashboard is in use — exactly the supervision churn this module
// exists to kill. Two changes:
//   1. Ceiling 900 → 1050 (settled ~770-900 active; still ~250MB
//      under the kernel's observed ~1.3GB OOM line for bun).
//   2. Sustained-exceedance hysteresis: only recycle after
//      MEMGUARD_SUSTAINED_STRIKES consecutive sweeps over the
//      ceiling (~90s at the 30s cadence) — a real leak keeps
//      climbing and still recycles minutes before the OOM killer;
//      a compile spike rides through and decays.
const MEMGUARD_SELF_ANON_MB = 1050; // settled ~770-900 active-use observed
const MEMGUARD_WARMUP_GRACE_MS = 300_000; // compile spikes are warmup, not leaks
const MEMGUARD_SUSTAINED_STRIKES = 3; // consecutive sweeps over ceiling before recycle
const MEMGUARD_WORKER_MB = 1550; // working set ~1.35GB + leak margin

const DEAD_MAN_FEED_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h — 4x margin under the 24h threshold
const DB_TIER_BACKUP_INTERVAL_MS = 10 * 60 * 1000;
const GA_WATCHDOG_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h — 3 API calls per sweep, far under rate limits
const GA_WATCHDOG_BOOT_DELAY_MS = 60_000; // let DB + target config settle before the first probe
const EVENT_RING_CAP = 120;

const PROJECT_ROOT = process.cwd();
const WS_LOG = join(PROJECT_ROOT, ".zscripts", "mini-service-loop-ws-service.log");
const HARVESTER_LOG = join(PROJECT_ROOT, ".zscripts", "mini-service-fleet-harvester.log");
const DB_TIER_LOG = join(PROJECT_ROOT, ".zscripts", "db-tier-backup.log");
const SELF_RESTART_HELPER = join(PROJECT_ROOT, ".zscripts", "dev-self-restart.sh");

// ── Shared state (globalThis — one object per PROCESS across Turbopack
//    module re-evaluations; same pattern as loop-worker-client's guard) ──
interface TargetState {
  probeUrl: string;
  consecutiveFailures: number;
  lastProbeOk: boolean | null;
  lastProbeAt: number | null;
  spawnHistory: number[];
  lastSpawnAt: number | null;
  lastAction: string;
}

interface SupervisorState {
  bootedAt: number;
  timerStarted: boolean;
  targets: Record<string, TargetState>;
  events: Array<{ at: string; msg: string }>;
  memguard: {
    sigtermed: Map<number, number>;
    warmupNoted: boolean;
    sweepCount: number;
    lastSelfAnonMb: number | null;
    lastSelfRssMb: number | null;
    lastWorkerRssMb: number | null;
    selfOverCeilingStrikes: number;
    selfRestartPending: boolean;
    lastSelfRestartAt: number | null;
  };
  deadMan: { lastFeedAt: number | null; feedCount: number; lastError: string | null };
  dbTier: { lastRunAt: number | null; lastOk: boolean | null; lastDetail: string | null; running: boolean };
  gaWatchdog: { lastRunAt: number | null; running: boolean; lastOk: boolean | null; lastDetail: string | null };
  lastWorkerPid: number | null;
}

const g = globalThis as unknown as { __loopSupervisor?: SupervisorState };

function state(): SupervisorState {
  if (!g.__loopSupervisor) {
    g.__loopSupervisor = {
      bootedAt: Date.now(),
      timerStarted: false,
      targets: {
        "loop-worker": {
          probeUrl: "http://127.0.0.1:3004/health",
          consecutiveFailures: 0,
          lastProbeOk: null,
          lastProbeAt: null,
          spawnHistory: [],
          lastSpawnAt: null,
          lastAction: "boot",
        },
        "loop-ws": {
          probeUrl: "http://127.0.0.1:3003/health",
          consecutiveFailures: 0,
          lastProbeOk: null,
          lastProbeAt: null,
          spawnHistory: [],
          lastSpawnAt: null,
          lastAction: "boot",
        },
        "fleet-harvester": {
          probeUrl: "http://127.0.0.1:3010/api/health",
          consecutiveFailures: 0,
          lastProbeOk: null,
          lastProbeAt: null,
          spawnHistory: [],
          lastSpawnAt: null,
          lastAction: "boot",
        },
      },
      events: [],
      memguard: {
        sigtermed: new Map(),
        warmupNoted: false,
        sweepCount: 0,
        lastSelfAnonMb: null,
        lastSelfRssMb: null,
        lastWorkerRssMb: null,
        selfOverCeilingStrikes: 0,
        selfRestartPending: false,
        lastSelfRestartAt: null,
      },
      deadMan: { lastFeedAt: null, feedCount: 0, lastError: null },
      dbTier: { lastRunAt: null, lastOk: null, lastDetail: null, running: false },
      gaWatchdog: { lastRunAt: null, running: false, lastOk: null, lastDetail: null },
      lastWorkerPid: null,
    };
  }
  return g.__loopSupervisor;
}

function log(msg: string): void {
  const line = `[SUPERVISE] ${new Date().toISOString()} ${msg}`;
  console.log(line);
  const s = state();
  s.events.push({ at: new Date().toISOString(), msg });
  if (s.events.length > EVENT_RING_CAP) s.events.splice(0, s.events.length - EVENT_RING_CAP);
}

// ── /proc readers (ported verbatim from the watchdog) ──────────────────

/** Anonymous memory of a pid in MB, or null when unreadable/vanished.
 *  smaps_rollup is one cheap read and the number the OOM killer spends. */
function anonMb(pid: number): number | null {
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const m = /Anonymous:\s+(\d+)\s+kB/.exec(rollup);
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  } catch {
    return null;
  }
}

/** RSS of a pid in MB, or null when it vanished. Never throws. */
function rssMb(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  } catch {
    return null;
  }
}

/** Age of a pid in ms, or null when unreadable. /proc/<pid>/stat field
 *  22 (starttime, clock ticks since boot) vs /proc/uptime; parse after
 *  the LAST ')' because comm may contain spaces and parens. */
function ageMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    const fields = stat.slice(close + 2).split(" ");
    const starttimeTicks = parseInt(fields[19], 10);
    if (!Number.isFinite(starttimeTicks)) return null;
    const uptime = parseFloat(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
    if (!Number.isFinite(uptime)) return null;
    const CLK_TCK = 100; // _SC_CLK_TCK — 100 on every Linux we run on
    return Math.max(0, (uptime - starttimeTicks / CLK_TCK) * 1000);
  } catch {
    return null;
  }
}

// ── Probe + spawn machinery ────────────────────────────────────────────

function spawnsInLastHour(t: TargetState): number {
  const cutoff = Date.now() - 3_600_000;
  t.spawnHistory = t.spawnHistory.filter((ms) => ms >= cutoff);
  return t.spawnHistory.length;
}

/** Budget gate + bookkeeping. Returns true when a spawn was issued. */
function issueSpawn(name: string, spawnFn: () => boolean): boolean {
  const t = state().targets[name];
  if (spawnsInLastHour(t) >= MAX_SPAWNS_PER_HOUR) {
    t.lastAction = "spawn-refused-budget-exhausted";
    log(`${name}: spawn REFUSED — ${MAX_SPAWNS_PER_HOUR}/hour budget exhausted. Manual intervention needed.`);
    return false;
  }
  try {
    const issued = spawnFn();
    if (!issued) return false; // spawnFn logged its own error
    const now = Date.now();
    t.spawnHistory.push(now);
    t.lastSpawnAt = now;
    t.consecutiveFailures = 0;
    t.lastAction = "spawned";
    log(`${name}: respawned (${spawnsInLastHour(t)}/${MAX_SPAWNS_PER_HOUR} budget used)`);
    return true;
  } catch (err) {
    t.lastAction = "spawn-failed";
    log(`${name}: spawn FAILED (supervisor continues): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Worker respawn routes through the audited on-demand primitive —
 *  ensureWorkerRunning probes, spawns detached (appending to
 *  worker.log), and waits for boot; its 10s globalThis guard makes it
 *  impossible to double-spawn from route callers racing this cycle. */
function respawnWorker(): boolean {
  return issueSpawn("loop-worker", () => {
    void ensureWorkerRunning()
      .then((up) => {
        if (!up) log("loop-worker: ensureWorkerRunning finished but health never came up");
      })
      .catch(() => {
        /* the next cycle re-probes; never throw from a spawn path */
      });
    return true; // spawn issued (health wait is async, next cycle re-probes)
  });
}

function respawnSidecar(name: string, logPath: string): boolean {
  return issueSpawn(name, () => {
    const out = openSync(logPath, "a");
    try {
      const child = spawn("bun", ["index.ts"], {
        cwd: join(PROJECT_ROOT, "mini-services", name === "loop-ws" ? "loop-ws-service" : "fleet-harvester"),
        detached: true,
        stdio: ["ignore", out, out],
      });
      // audit 2026-12-09: same defect as loop-worker-client — a detached
      // child can emit an async "error" event (ENOENT/EMFILE) after spawn()
      // returns; without a listener that's an uncaught exception that kills
      // the Next server process. Log it; the next probe cycle re-spawns.
      child.on("error", (err) => {
        log(`sidecar ${name}: async spawn error: ${err.message}`);
      });
      child.unref();
      return true;
    } finally {
      // The child dups the fd; close the parent's copy (no fd leak per
      // spawn — the budget allows up to 16/hour per target).
      closeSync(out);
    }
  });
}

async function probeCycleFor(name: string): Promise<void> {
  const s = state();
  const t = s.targets[name];
  const now = Date.now();

  // Per-target grace after a spawn: the service needs time to bind its
  // port plus first-compile time. Probing now would see a dead port and
  // double-spawn.
  if (t.lastSpawnAt !== null && now - t.lastSpawnAt < GRACE_MS_AFTER_SPAWN) {
    t.lastAction = "grace-period";
    return;
  }

  t.lastProbeAt = now;
  const res = await fetch(t.probeUrl, {
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    cache: "no-store",
  }).catch(() => null);
  const ok = res?.ok ?? false;
  t.lastProbeOk = ok;

  // The worker's /health carries its pid — capture it so the memguard
  // reads the LIVE worker's memory instead of guessing by cmdline
  // (the boot-spawned worker's cmdline is just "bun index.ts", which
  // defeated the old watchdog's cmdline match).
  if (name === "loop-worker" && res?.ok) {
    try {
      const body = (await res.json()) as { pid?: unknown };
      if (typeof body.pid === "number" && body.pid > 0) s.lastWorkerPid = body.pid;
    } catch {
      /* health body unreadable — keep the last known pid */
    }
  }

  if (ok) {
    if (t.consecutiveFailures > 0) {
      log(`${name}: recovered — probe OK after ${t.consecutiveFailures} failure(s)`);
    }
    t.consecutiveFailures = 0;
    t.lastAction = "probe-ok";
    return;
  }

  t.consecutiveFailures += 1;
  t.lastAction = `probe-failed-x${t.consecutiveFailures}`;
  log(`${name}: probe FAILED (${t.consecutiveFailures}/${STRIKES_TO_RESPAWN}) — not answering ${t.probeUrl}`);

  if (t.consecutiveFailures >= STRIKES_TO_RESPAWN) {
    if (name === "loop-worker") respawnWorker();
    else if (name === "loop-ws") respawnSidecar("loop-ws", WS_LOG);
    else if (name === "fleet-harvester") respawnSidecar("fleet-harvester", HARVESTER_LOG);
  }
}

// ── Memory guard ───────────────────────────────────────────────────────

function runMemoryGuard(): void {
  const s = state();
  const mg = s.memguard;
  const now = Date.now();
  mg.sweepCount += 1;

  // Escalation pass: a SIGTERMed worker still alive >25s later is
  // stuck-terminating — SIGKILL so the respawn can bind (ported: the
  // watchdog watched next-server ignore two SIGTERMs on 2026-11-24).
  for (const [pid, termAt] of mg.sigtermed) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) {
      mg.sigtermed.delete(pid);
      continue;
    }
    if (now - termAt > 25_000) {
      log(`memguard: pid ${pid} survived SIGTERM >25s (stuck terminating) — escalating to SIGKILL`);
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        log(
          `memguard: SIGKILL failed for pid ${pid} (guard continues): ${err instanceof Error ? err.message : String(err)}`
        );
      }
      mg.sigtermed.delete(pid);
    }
  }

  // Worker guard: judged on the pid captured from /health (see
  // probeCycleFor). RSS ceiling, no warmup grace — its 1.35GB working
  // set is front-loaded inside 90s of boot and the ceiling already is
  // working-set + margin.
  if (s.lastWorkerPid !== null) {
    const rss = rssMb(s.lastWorkerPid);
    mg.lastWorkerRssMb = rss;
    if (rss !== null && rss > MEMGUARD_WORKER_MB) {
      log(
        `memguard: recycling loop-worker (pid ${s.lastWorkerPid}, RSS ${rss}MB > ${MEMGUARD_WORKER_MB}MB ceiling) — controlled recycle, 2-strike respawn follows`
      );
      try {
        process.kill(s.lastWorkerPid, "SIGTERM");
        mg.sigtermed.set(s.lastWorkerPid, now);
      } catch (err) {
        log(
          `memguard: SIGTERM failed for pid ${s.lastWorkerPid} (guard continues): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  // SELF guard: this process IS the dev server. Judged on anon (RETUNE
  // 4 — file-backed pages evict under pressure; anon is what the killer
  // spends), with the 5-minute warmup exemption (compile spikes are
  // normal warmup — killing mid-warmup burned 5 spawns in 11 minutes).
  const selfRss = rssMb(process.pid);
  const selfAnon = anonMb(process.pid);
  mg.lastSelfRssMb = selfRss;
  mg.lastSelfAnonMb = selfAnon;
  if (selfAnon === null) return;

  const age = ageMs(process.pid);
  if (age !== null && age < MEMGUARD_WARMUP_GRACE_MS) {
    if (!mg.warmupNoted) {
      mg.warmupNoted = true;
      log(
        `memguard: self (pid ${process.pid}) in warmup grace (age ${Math.round(age / 1000)}s) — anon ceiling exempt until settled`
      );
    }
    return;
  }

  // Steady-state observability: one compact line every ~5min.
  if (mg.sweepCount % 10 === 0) {
    log(
      `memguard: self RSS ${selfRss}MB anon ${selfAnon}MB (anon ceiling ${MEMGUARD_SELF_ANON_MB}MB), worker RSS ${mg.lastWorkerRssMb}MB`
    );
  }

  // Hysteresis: one sweep over the ceiling is a spike (big compile,
  // large response buffer); only SUSTAINED exceedance is a leak. The
  // counter decays the moment a sweep comes back under — the recycle
  // then needs MEMGUARD_SUSTAINED_STRIKES consecutive over-ceiling
  // sweeps (~90s at the 30s cadence).
  if (selfAnon > MEMGUARD_SELF_ANON_MB) {
    mg.selfOverCeilingStrikes += 1;
    if (mg.selfOverCeilingStrikes < MEMGUARD_SUSTAINED_STRIKES && !mg.selfRestartPending) {
      log(
        `memguard: self anon ${selfAnon}MB > ${MEMGUARD_SELF_ANON_MB}MB ceiling (strike ${mg.selfOverCeilingStrikes}/${MEMGUARD_SUSTAINED_STRIKES} — watching for sustained exceedance)`
      );
    }
  } else {
    if (mg.selfOverCeilingStrikes > 0) {
      log(
        `memguard: self anon back under ceiling (${selfAnon}MB) after ${mg.selfOverCeilingStrikes} strike(s) — spike rode through, no recycle`
      );
    }
    mg.selfOverCeilingStrikes = 0;
  }

  if (
    mg.selfOverCeilingStrikes >= MEMGUARD_SUSTAINED_STRIKES &&
    !mg.selfRestartPending
  ) {
    // Spawn the surviving helper FIRST; only a confirmed spawn arms the
    // exit. If the helper cannot be spawned, keep running and retry on
    // the next sweep — a fat server beats a dark one.
    try {
      const child = spawn("bash", [SELF_RESTART_HELPER, String(process.pid)], {
        cwd: PROJECT_ROOT,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      mg.selfRestartPending = true;
      mg.lastSelfRestartAt = now;
      log(
        `memguard: self anon ${selfAnon}MB > ${MEMGUARD_SELF_ANON_MB}MB sustained ${MEMGUARD_SUSTAINED_STRIKES} sweeps — controlled self-recycle armed (helper pid ${child.pid ?? "?"}); exiting in 1.5s, the helper relaunches + instrumentation reboots this supervisor`
      );
      setTimeout(() => process.exit(0), 1_500);
    } catch (err) {
      log(
        `memguard: self-restart helper spawn FAILED (staying up, retry next sweep): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

// ── GA watchdog + Dead-man feed + DB tier ─────────────────────────────

/** One ga-watchdog sweep, fire-and-forget. Dynamic import keeps the
 *  supervisor boot light (the watchdog pulls target-store → prisma);
 *  a watchdog failure must never take the supervisor down. */
function runGaWatchdogProbe(): void {
  const s = state();
  if (s.gaWatchdog.running) return; // never overlap — 6h cadence, 15s timeouts
  s.gaWatchdog.running = true;
  void import("../pipeline/autonomous/ga-watchdog")
    .then(({ runGaWatchdog }) => runGaWatchdog())
    .then(() => {
      const st = state().gaWatchdog;
      st.running = false;
      st.lastRunAt = Date.now();
      st.lastOk = true;
      st.lastDetail = "ok";
    })
    .catch((err: unknown) => {
      const st = state().gaWatchdog;
      st.running = false;
      st.lastRunAt = Date.now();
      st.lastOk = false;
      st.lastDetail = err instanceof Error ? err.message : String(err);
      log(`ga-watchdog sweep FAILED (best-effort, retried next interval): ${st.lastDetail}`);
    });
}

function feedDeadMan(): void {
  const s = state();
  try {
    markOperatorTouch("in-app-supervisor");
    s.deadMan.lastFeedAt = Date.now();
    s.deadMan.feedCount += 1;
    s.deadMan.lastError = null;
    log(`dead-man switch fed (by=in-app-supervisor, feed #${s.deadMan.feedCount}) — 24h window reset`);
  } catch (err) {
    s.deadMan.lastError = err instanceof Error ? err.message : String(err);
    log(`dead-man feed FAILED (switch will trip on schedule if this persists): ${s.deadMan.lastError}`);
  }
}

function runDbTierBackup(): void {
  const s = state();
  if (s.dbTier.running) return; // never overlap — the backup is fast but not instant
  s.dbTier.running = true;
  const out = openSync(DB_TIER_LOG, "a");
  const child = spawn("bun", [join(PROJECT_ROOT, "scripts", "loop-db-tier.ts"), "backup"], {
    cwd: PROJECT_ROOT,
    stdio: ["ignore", out, out],
  });
  closeSync(out); // the child dups the fd
  child.on("exit", (code) => {
    const st = state().dbTier;
    st.running = false;
    st.lastRunAt = Date.now();
    st.lastOk = code === 0;
    st.lastDetail = `exit ${code}`;
    if (code !== 0) log(`db-tier backup FAILED (exit ${code}) — best-effort, retried next interval`);
  });
  child.on("error", (err) => {
    const st = state().dbTier;
    st.running = false;
    st.lastRunAt = Date.now();
    st.lastOk = false;
    st.lastDetail = err.message;
    log(`db-tier backup spawn error (retried next interval): ${err.message}`);
  });
}

// ── Boot + tick ────────────────────────────────────────────────────────

function tick(): void {
  const s = state();
  const now = Date.now();

  // Memory guard first: a controlled recycle deliberately makes the
  // affected target's next probe fail — ordering keeps strike counting
  // coherent within one cycle.
  try {
    runMemoryGuard();
  } catch (err) {
    log(`memguard error (supervisor continues): ${err instanceof Error ? err.message : String(err)}`);
  }

  // Dead-man feed: at boot and every 6h thereafter (checked per tick —
  // an interval of its own would double-fire across hot reloads).
  if (s.deadMan.lastFeedAt === null || now - s.deadMan.lastFeedAt >= DEAD_MAN_FEED_INTERVAL_MS) {
    feedDeadMan();
  }

  // DB tier backup: first run ~15s after boot, then every 10min.
  if (s.dbTier.lastRunAt === null) {
    if (now - s.bootedAt >= 15_000) runDbTierBackup();
  } else if (now - s.dbTier.lastRunAt >= DB_TIER_BACKUP_INTERVAL_MS) {
    runDbTierBackup();
  }

  // GA watchdog: first run ~60s after boot, then every 6h. Deliberately
  // slow — 3 API calls per sweep; and hosted here rather than in
  // loop-runtime so a walled/paused/stopped loop cannot blind it (the
  // 2026-12-14→28 PAT outage was invisible to every layer for 2 weeks).
  if (s.gaWatchdog.lastRunAt === null) {
    if (now - s.bootedAt >= GA_WATCHDOG_BOOT_DELAY_MS) runGaWatchdogProbe();
  } else if (now - s.gaWatchdog.lastRunAt >= GA_WATCHDOG_INTERVAL_MS) {
    runGaWatchdogProbe();
  }

  for (const name of Object.keys(s.targets)) {
    probeCycleFor(name).catch((err) => {
      // A supervisor that dies with its watchee is worthless — swallow.
      log(`${name}: probe cycle error (supervisor continues): ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}

/** Idempotent boot: safe to call from instrumentation across hot
 *  reloads — the globalThis flag guarantees exactly one interval per
 *  process, ever (same pattern as oracle-scheduler.ts). */
export function startSupervisor(): void {
  const s = state();
  if (s.timerStarted) return;
  s.timerStarted = true;
  s.bootedAt = Date.now();
  log(
    `supervisor armed (pid ${process.pid}) — probing loop-worker :3004, loop-ws :3003, fleet-harvester :3010 every ${PROBE_INTERVAL_MS / 1000}s ` +
      `(2-strike respawn, ${GRACE_MS_AFTER_SPAWN / 1000}s grace, ${MAX_SPAWNS_PER_HOUR}/hour budget); memguard self anon>${MEMGUARD_SELF_ANON_MB}MB / worker rss>${MEMGUARD_WORKER_MB}MB; dead-man feed every ${DEAD_MAN_FEED_INTERVAL_MS / 3_600_000}h; db-tier backup every ${DB_TIER_BACKUP_INTERVAL_MS / 60_000}min; ga-watchdog every ${GA_WATCHDOG_INTERVAL_MS / 3_600_000}h`
  );
  const timer = setInterval(tick, PROBE_INTERVAL_MS);
  timer.unref?.(); // the server owns process lifetime, not this timer
  // First cycle after a short settle — the boot-time probe/launch that
  // instrumentation's inline blocks used to do (supersedes them).
  const settle = setTimeout(() => tick(), 2_000);
  settle.unref?.();
}

/** Serializable snapshot for /api/supervise/status. */
export function getSupervisorStatus(): Record<string, unknown> {
  const s = state();
  return {
    ok: true,
    pid: process.pid,
    bootedAt: new Date(s.bootedAt).toISOString(),
    uptimeSeconds: Math.round((Date.now() - s.bootedAt) / 1000),
    targets: Object.fromEntries(
      Object.entries(s.targets).map(([name, t]) => [
        name,
        {
          probeUrl: t.probeUrl,
          lastProbeOk: t.lastProbeOk,
          lastProbeAt: t.lastProbeAt ? new Date(t.lastProbeAt).toISOString() : null,
          consecutiveFailures: t.consecutiveFailures,
          spawnsLastHour: spawnsInLastHour(t),
          spawnBudget: MAX_SPAWNS_PER_HOUR,
          lastSpawnAt: t.lastSpawnAt ? new Date(t.lastSpawnAt).toISOString() : null,
          lastAction: t.lastAction,
        },
      ])
    ),
    memguard: {
      selfPid: process.pid,
      lastSelfRssMb: s.memguard.lastSelfRssMb,
      lastSelfAnonMb: s.memguard.lastSelfAnonMb,
      selfAnonCeilingMb: MEMGUARD_SELF_ANON_MB,
      selfOverCeilingStrikes: s.memguard.selfOverCeilingStrikes,
      sustainedStrikesToRecycle: MEMGUARD_SUSTAINED_STRIKES,
      lastWorkerRssMb: s.memguard.lastWorkerRssMb,
      workerRssCeilingMb: MEMGUARD_WORKER_MB,
      lastKnownWorkerPid: s.lastWorkerPid,
      selfRestartPending: s.memguard.selfRestartPending,
      lastSelfRestartAt: s.memguard.lastSelfRestartAt ? new Date(s.memguard.lastSelfRestartAt).toISOString() : null,
      sigtermEscalationsActive: s.memguard.sigtermed.size,
    },
    deadMan: {
      lastFeedAt: s.deadMan.lastFeedAt ? new Date(s.deadMan.lastFeedAt).toISOString() : null,
      feedCount: s.deadMan.feedCount,
      feedIntervalHours: DEAD_MAN_FEED_INTERVAL_MS / 3_600_000,
      lastError: s.deadMan.lastError,
    },
    dbTier: {
      lastRunAt: s.dbTier.lastRunAt ? new Date(s.dbTier.lastRunAt).toISOString() : null,
      lastOk: s.dbTier.lastOk,
      lastDetail: s.dbTier.lastDetail,
      intervalMinutes: DB_TIER_BACKUP_INTERVAL_MS / 60_000,
    },
    gaWatchdog: {
      lastRunAt: s.gaWatchdog.lastRunAt ? new Date(s.gaWatchdog.lastRunAt).toISOString() : null,
      lastOk: s.gaWatchdog.lastOk,
      lastDetail: s.gaWatchdog.lastDetail,
      intervalHours: GA_WATCHDOG_INTERVAL_MS / 3_600_000,
    },
    events: s.events.slice(-40),
  };
}
