/**
 * run-batch.ts — the episodic batch runner (operator, 2026-11-23).
 *
 * WHY THIS FILE EXISTS
 * ─────────────────────
 * The 10-week observation window needs the system to run on a scheduler,
 * not on a live device. GitHub Actions provides the scheduler; this
 * script is what the scheduler calls. It:
 *
 *   1. RESTORE — imports the learning state from loop-state/db/*.json
 *      (the durable export from the previous run). On a fresh runner
 *      the DB is empty; the JSON is the only thing that traveled.
 *   2. PRE-FLIGHT — typecheck + lint + freeze check. If any gate fails,
 *      the batch ABORTS and writes a heartbeat with the failure reason.
 *      This is the extinction defense: a mutation that broke the boot
 *      path or the type system cannot silently corrupt a 10-week run.
 *   3. RUN — calls the loop's runCycle() N times (or until a time budget
 *      expires). Each cycle is a full mutation attempt (scan → LLM →
 *      gate chain → push). The freeze is checked before EVERY cycle —
 *      if the operator freezes mid-run (remotely, via the panic
 *      workflow), this script stops on the next cycle.
 *   4. EXPORT — writes the updated learning state to loop-state/db/*.json
 *      so the next run inherits the compounding layer.
 *   5. HEARTBEAT — writes loop-state/last-run.json with the run's stats.
 *      The heartbeat-check workflow reads this file daily and alerts if
 *      it's stale — the extinction-detection primitive.
 *
 * WHY DIRECT IMPORT, NOT HTTP
 * ────────────────────────────
 * The worker (mini-services/loop-worker/index.ts) serves the loop over
 * HTTP on :3004 for the dashboard scenario. In a headless batch, HTTP
 * adds port races, respawn complexity, and a second process to manage
 * — all problems we've already observed. Direct import is simpler: one
 * process, no ports, no respawn, the same loop engine. The freeze
 * check that the worker's /trigger does is replicated here (the freeze
 * is a file read, not an HTTP call — it's the same code either way).
 *
 * ENVIRONMENT
 * ───────────
 * In GitHub Actions, secrets arrive as environment variables (LLM keys,
 * LOOP_API_KEY, the PAT). Locally, this script loads .env the same way
 * the worker does. The script is therefore runnable both ways — the
 * workflow just adds the secrets layer.
 *
 * PROTECTION
 * ──────────
 * This file is on the protected list — the loop can never rewrite its
 * own boot path. Same rule as dev.sh, the watchdog, and the DB tier.
 *
 * Usage:
 *   bun scripts/run-batch.ts                    ← defaults (15 cycles or 20 min)
 *   bun scripts/run-batch.ts --cycles=30         ← 30 cycles
 *   bun scripts/run-batch.ts --minutes=30        ← 30-minute budget
 *   bun scripts/run-batch.ts --state=loop-state  ← override state dir
 *   bun scripts/run-batch.ts --dry-run           ← pre-flight only, no cycles
 */

import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
// Atomic write (tmp + rename) — pure fs leaf, safe to import before the
// .env loader runs. The heartbeat is read by the heartbeat-check workflow
// and the dashboard; a torn last-run.json (process dies mid-write on a
// runner) would read as corrupt and mask a healthy batch as an extinction
// signal. rename(2) is atomic on POSIX — readers see old or new, never
// partial. (2026-11-25 audit A: the four bare writeFileSync call sites
// that matter most now route through atomicWriteFileSync.)
import { atomicWriteFileSync } from "../src/lib/pipeline/core/atomic-file";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ── ENV: load .env if present (local runs; Actions uses secrets → env) ─
try {
  const envPath = join(PROJECT_ROOT, ".env");
  const envSrc = readFileSync(envPath, "utf-8");
  for (const line of envSrc.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
    console.warn(`No .env file found at ${join(PROJECT_ROOT, ".env")} — relying on inherited environment`);
  } else {
    console.error(`Failed to read .env file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The oracle scheduler is timer+DB work that belongs to a long-lived
// process; in a short batch we don't want it firing mid-cycle.
process.env.ORACLE_SCHEDULER_DISABLED = "1";
// The dual-write bridge (oracle-events → server ingest) is for the
// dashboard; headless batches don't need it.
process.env.LOOP_WORKER = "1";

// ── ARG PARSING ───────────────────────────────────────────────────────
const args = process.argv.slice(2);
let maxCycles = 15;
let maxMinutes = 20;
let stateDir = "loop-state";
let dryRun = false;

for (const a of args) {
  if (a.startsWith("--cycles=")) maxCycles = parseInt(a.slice(9), 10) || maxCycles;
  else if (a.startsWith("--minutes=")) maxMinutes = parseInt(a.slice(10), 10) || maxMinutes;
  else if (a.startsWith("--state=")) stateDir = a.slice(8);
  else if (a === "--dry-run") dryRun = true;
}

const STATE_ABS = path.resolve(PROJECT_ROOT, stateDir);
const HEARTBEAT_PATH = join(STATE_ABS, "last-run.json");
const DEADLINE_MS = Date.now() + maxMinutes * 60 * 1000;

// ── CRASH BACKOFF / CIRCUIT BREAKER (2026-11-25 audit A) ─────────────
// The old loop treated a crashed cycle as free: log it, move on to the
// next cycle immediately. On a systemic break (a broken import graph, a
// dead LLM credential, an API outage) that burned all 15 cycles on the
// SAME failure in minutes, produced 15 identical postmortems, and — worst
// — the fast retry loop hid the outage's duration. Now: exponential
// backoff between a crash and the next attempt, and a circuit breaker
// that aborts the batch after 4 CONSECUTIVE crashes (a transient LLM hiccup
// recovers; a systemic break shouldn't consume the whole time budget).
const CRASH_BACKOFF_MS = [5_000, 15_000, 45_000];
const MAX_CONSECUTIVE_CRASHES = 4;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Heartbeat {
  at: string;
  ok: boolean;
  cyclesAttempted: number;
  cyclesCompleted: number;
  // AUDIT FIX: optional — when the branch-count API fails, the honest
  // value is "unknown" (key omitted), not a fabricated 0.
  branchesBefore?: number;
  branchesAfter?: number;
  frozen: boolean;
  preflight: { typecheck: boolean; lint: boolean; reason?: string };
  error?: string;
  durationMs: number;
}

function writeHeartbeat(
  partial: Partial<Heartbeat>,
  // AUDIT FIX (regression guard): when THIS run's restore failed, the DB
  // is fresh-empty or partially imported. The re-export below would then
  // overwrite the GOOD restored loop-state/db/*.json with empty/partial
  // arrays, and (since the workflow save step is now if:always()) the
  // save step would force-push that emptied state over the branch — the
  // exact "failure poisons state" genre this file's fixes exist to
  // close, one layer up. Skip the re-export on the restore-failure path:
  // the branch keeps its last-good db/*.json plus an honest ok:false
  // last-run.json the heartbeat-check can finally see.
  // skipRecordRun: audit 2026-12-09 — non-runs (frozen/dry) must not feed
  // the adaptation loop a synthetic success. The heartbeat write itself
  // still lands (the heartbeat-check probe needs the liveness signal), but
  // the record-run wire is skipped so ok:true can't increment
  // consecutiveSuccesses and relax IDEA_TEMPERATURE on a run that never
  // attempted a cycle.
  opts?: { skipReexport?: boolean; skipRecordRun?: boolean },
): void {
  mkdirSync(STATE_ABS, { recursive: true });
  const beat: Heartbeat = {
    at: new Date().toISOString(),
    ok: false,
    cyclesAttempted: 0,
    cyclesCompleted: 0,
    branchesBefore: 0,
    branchesAfter: 0,
    frozen: false,
    preflight: { typecheck: false, lint: false },
    durationMs: 0,
    ...partial,
  };
  // Atomic write — see the import comment. rename(2) guarantees the
  // heartbeat-check workflow never reads a torn JSON.
  atomicWriteFileSync(HEARTBEAT_PATH, JSON.stringify(beat, null, 2) + "\n");

  // HARDENING WIRE (operator, 2026-11-30): every heartbeat also lands in
  // MetaParam as `loop.runStreak` — the Lesson→MetaParam link. The loop now
  // has a loop-readable parameter that changes with every run outcome
  // (consecutive failure/success streaks). Best-effort: this must never
  // break the heartbeat itself, so failures here are logged and swallowed.
  // AFTER recording, re-export the DB → loop-state/db/: the working DB is
  // ephemeral (fresh db:push each run), so the ONLY way the streak survives
  // to the next run is via the loop-state flush. Run #18 proved the ordering
  // bug: record-run fired after the export step, so MetaParam.json shipped
  // empty and the streak died with the container.
  try {
    const errText = (beat.error ?? "").replace(/\s+/g, " ").slice(0, 300);
    if (!opts?.skipRecordRun) {
      const wire = spawnSync(
        "bun",
        ["scripts/loop-state.ts", "record-run", "--ok", String(beat.ok), "--cycles", `${beat.cyclesAttempted}/${beat.cyclesCompleted}`, "--error", errText],
        { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 30_000 }
      );
      if (wire.status !== 0) {
        console.error(`[batch] meta-param wire non-zero exit ${wire.status} (non-fatal): ${wire.stdout}${wire.stderr}`);
      }
    }
    if (opts?.skipReexport) {
      console.error(
        "[batch] post-heartbeat re-export SKIPPED — this run's restore failed; exporting the fresh/partial DB would overwrite the restored loop-state JSON with empty tables",
      );
    } else {
      const reExport = spawnSync(
        "bun",
        ["scripts/loop-state.ts", "export", stateDir],
        { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 120_000 }
      );
      if (reExport.status !== 0) {
        console.error(`[batch] post-heartbeat re-export failed (non-fatal): ${reExport.stdout}${reExport.stderr}`);
      }
    }
  } catch (err) {
    console.error(`[batch] meta-param wire failed (non-fatal):`, err instanceof Error ? err.message : err);
  }
}

// ── PRE-FLIGHT: typecheck + lint (the extinction defense) ─────────────
// A mutation that breaks the type system or the lint rules could still
// pass the loop's own gates (the in-memory typecheck is per-file, not
// whole-project). This is the whole-project gate the loop doesn't run
// on itself. If it fails, the batch aborts — the 10-week run stops
// rather than propagating a broken state.
function preflight(): { typecheck: boolean; lint: boolean; reason?: string } {
  // TIMEOUT 240s (2026-11-25 audit A): the old 120s occasionally misfired
  // on a COLD GitHub Actions runner — bunx resolving the toolchain from an
  // empty npm cache on the first preflight looked exactly like a hung
  // compiler, spawnSync returned SIGTERM, and the batch aborted with
  // "tsc exited null" — the extinction defense firing on infrastructure,
  // not on a real mutation. 240s covers a cold bunx resolve (~60-90s) with
  // headroom for the actual typecheck (~40s warm). The loop's own gates
  // are unaffected; this is the whole-project gate only.
  console.log("[batch] pre-flight: typecheck");
  const tsc = spawnSync("bunx", ["tsc", "--noEmit"], { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 240_000 });
  if (tsc.status !== 0) {
    const reason = `tsc exited ${tsc.status}: ${(tsc.stderr || tsc.stdout).slice(0, 500)}`;
    console.error(`[batch] pre-flight FAILED (typecheck): ${reason}`);
    return { typecheck: false, lint: false, reason };
  }
  console.log("[batch] pre-flight: typecheck OK");

  console.log("[batch] pre-flight: lint");
  const eslint = spawnSync("bunx", ["eslint", "."], { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 240_000 });
  if (eslint.status !== 0) {
    const reason = `eslint exited ${eslint.status}: ${(eslint.stderr || eslint.stdout).slice(0, 500)}`;
    console.error(`[batch] pre-flight FAILED (lint): ${reason}`);
    return { typecheck: true, lint: false, reason };
  }
  console.log("[batch] pre-flight: lint OK");
  return { typecheck: true, lint: true };
}

// ── BRANCH COUNT (for the heartbeat — the observable growth signal) ──
// AUDIT FIX: returns null on failure (no target, API error, exception).
// The old "return 0" fabricated counts: a failed "before" read plus a
// successful "after" read turned a fetch outage into phantom "new
// branches" growth in the learning ledger.
async function countLoopBranches(): Promise<number | null> {
  try {
    const { getStoredTarget } = await import("../src/lib/pipeline/autonomous/push-target");
    const target = await getStoredTarget();
    if (!target?.token) return null;
    const res = await fetch(
      `https://api.github.com/repos/${target.repo}/branches?per_page=100`,
      { headers: { Authorization: `Bearer ${target.token}`, Accept: "application/vnd.github.v3+json" } }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { name: string }[];
    return data.filter((b) => /^loop-\d+$/.test(b.name)).length;
  } catch {
    return null;
  }
}

// ── MAIN ──────────────────────────────────────────────────────────────
async function main(): Promise<number> {
  const t0 = Date.now();
  console.log(`[batch] start — ${maxCycles} cycles or ${maxMinutes}min budget, state=${stateDir}${dryRun ? " (DRY RUN)" : ""}`);

  // 1. RESTORE
  console.log("[batch] step 1/5: restore learning state from JSON");
  const restore = spawnSync("bun", ["scripts/loop-state.ts", "import", stateDir], {
    cwd: PROJECT_ROOT, encoding: "utf8",
    // HARDENING (operator, 2026-11-30): import is a row-by-row upsert with no
    // batching, and the 2026-11-29 loop-state flush carried ~45k rows (131k
    // JSON lines). Observed 60s timeout made step 1 the new extinction risk
    // ("restore failed" heartbeat). 5 min covers the observed size with
    // headroom; the export-side row caps added the same day shrink future
    // flushes back to ≤3.5k rows.
    timeout: 300_000,
  });
  if (restore.status !== 0) {
    // audit: a spawn timeout/ENOENT surfaces from spawnSync as status=null
    // with the cause on .error — the old code logged "restore failed: null"
    // and never inspected the error object. Distinguish a spawn-level
    // failure from a real non-zero exit so the heartbeat names the reason.
    const spawnErr = restore.error instanceof Error
      ? restore.error.message
      : restore.error
        ? String(restore.error)
        : "";
    console.error(
      `[batch] RESTORE FAILED (exit ${restore.status}${spawnErr ? `, spawn: ${spawnErr}` : ""}): ${restore.stdout}${restore.stderr}`,
    );
    // skipReexport: the DB here is fresh-empty — exporting it would
    // wipe the restored JSON the save step is about to push (R1 guard).
    writeHeartbeat(
      {
        ok: false,
        error: restore.status === null
          ? `restore failed: spawn (${spawnErr || "no error object"})`
          : `restore failed: ${restore.status}`,
        durationMs: Date.now() - t0,
        preflight: { typecheck: false, lint: false },
      },
      { skipReexport: true },
    );
    return 1;
  }
  console.log(restore.stdout);

  // 2. PRE-FLIGHT
  console.log("[batch] step 2/5: pre-flight (typecheck + lint)");
  const pf = preflight();
  if (!pf.typecheck || !pf.lint) {
    writeHeartbeat({ ok: false, error: `pre-flight failed: ${pf.reason}`, durationMs: Date.now() - t0, preflight: pf });
    return 1;
  }

  // Freeze check — the system must be explicitly unfrozen to start.
  const { isMutationFrozen, readMutationFreezeState } = await import(
    "../src/lib/pipeline/autonomous/mutation-freeze"
  );
  const frozen = isMutationFrozen();
  if (frozen) {
    const state = readMutationFreezeState();
    console.log(`[batch] FROZEN — refusing to run cycles. Freeze state: ${JSON.stringify(state)}`);
    writeHeartbeat({ ok: true, frozen: true, preflight: pf, durationMs: Date.now() - t0, error: "frozen — operator must unfreeze before the batch can run cycles" }, { skipRecordRun: true });
    console.log("[batch] heartbeat written. To start the 10-week run: unfreeze the system ([UNFREEZE] → confirm), then re-trigger the workflow.");
    return 0;
  }

  if (dryRun) {
    console.log("[batch] dry-run complete — pre-flight passed, no cycles run");
    writeHeartbeat({ ok: true, frozen: false, preflight: pf, durationMs: Date.now() - t0, error: "dry-run" }, { skipRecordRun: true });
    return 0;
  }

  // SEED META-PARAMS (operator, 2026-11-30): the batch path calls
  // loop.runCycle() directly, NOT runContinuous(), so the seedMetaParams()
  // that lives in runContinuous never fires here. Without this, the
  // IDEA_TEMPERATURE row (and all 5 existing tunables) never get created in
  // the working DB — getIdeaTemperature() silently falls back to seed on
  // every read (functionally OK, but no audit row ships in the loop-state
  // flush), and the stagnation thermostat has no row to update on the
  // hold/win path. Seeding here is idempotent (skips rows that exist,
  // reverts orphaned "trial" rows) and makes the whole MetaParam surface
  // durable across the batch's fresh DB. Fire-and-forget — a seeding
  // failure must never block a batch (the seed-fallback keeps the loop
  // running exactly as before this line existed).
  try {
    const { seedMetaParams } = await import("../src/lib/pipeline/autonomous/meta-params");
    await seedMetaParams();
    console.log("[batch] meta-params seeded (idempotent) — IDEA_TEMPERATURE + 5 A/B tunables now durable in the working DB");
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[batch] CRITICAL: Failed to seed meta-params. This step is non-fatal but prevents configuration durability. Error: ${errorMessage}`);
  }

  // SEED LLM CONFIG (operator, 2026-12-01): the NVIDIA leg reads its key
  // from the LlmConfig DB row (nvidia-direct.ts getNvidiaConfig), but a
  // CI runner starts from a FRESH DB (db:push) and the loop-state import
  // deliberately excludes LlmConfig — it is a credential row, not
  // learning state. Without this seed the whole provider chain falls
  // through to the Z.AI leg, which has no config file on Actions
  // runners: EVERY LLM call in the batch failed with ".z-ai-config not
  // found" (observed in every run since 2026-11-30 — 564 LLM-unavailable
  // errors per run, every cycle enhanced=0, the siphon included). The
  // NVIDIA_API_KEY secret feeds the free-catalog NIM tier-1 leg here so
  // the batch, the gauntlet, and the siphon all have a live provider.
  // Env wins when present (fresh operator intent); absent env leaves
  // any existing row untouched (the local dashboard remains the source
  // of truth on the sandbox machine). The key itself is NEVER logged.
  try {
    const nvKey = (process.env.NVIDIA_API_KEY || "").trim();
    if (nvKey) {
      const { db } = await import("../src/lib/db");
      await db.llmConfig.upsert({
        where: { id: "singleton" },
        create: { id: "singleton", nvidiaApiKey: nvKey },
        update: { nvidiaApiKey: nvKey },
      });
      console.log("[batch] llm-config seeded from NVIDIA_API_KEY env — NVIDIA NIM tier-1 leg live (default model: nvidia/nemotron-3.5-bolt-e4b)");
    }
  } catch (err) {
    console.error(`[batch] llm-config seed failed (non-fatal):`, err instanceof Error ? err.message : err);
  }

  // SEED GEMINI LEG (operator, 2026-12-30): the same fresh-runner problem
  // as the NVIDIA seed above — the Gemini leg reads its key from the
  // LlmConfig row (gemini-direct.ts getGeminiConfig), and the CI DB never
  // has one, so the chain had exactly ONE live leg. With a single leg,
  // every LLM call serializes through one provider and a slow or failed
  // call costs the whole cycle (observed 2026-12-29: cyclesAttempted 1,
  // cyclesCompleted 0 in a 22-minute run). The GEMINI_API_KEY secret —
  // already present for gemini-prefetch.yml — feeds the tier-0 leg here.
  // GitHub runners egress from US IPs, which Google serves directly, so
  // no geo-bypass proxy is involved (GEMINI_PROXY_BASE_URL stays unset →
  // DIRECT_BASE). The key is sealed via sealToken when a vault key exists
  // on the host; otherwise openToken passes legacy plaintext through and
  // the ephemeral runner DB dies with the job. Env wins when present;
  // absent env leaves any existing row untouched. The key is NEVER logged.
  try {
    const gemKey = (process.env.GEMINI_API_KEY || "").trim();
    if (gemKey) {
      const { db } = await import("../src/lib/db");
      const { sealToken } = await import("../src/lib/pipeline/crypto/token-vault");
      // sealToken is fail-open: no vault key on this host → plaintext
      // (the ephemeral runner DB dies with the job).
      const stored = sealToken(gemKey);
      await db.llmConfig.upsert({
        where: { id: "singleton" },
        create: { id: "singleton", geminiApiKey: stored },
        update: { geminiApiKey: stored },
      });
      console.log("[batch] llm-config seeded from GEMINI_API_KEY env — Gemini tier-0 leg live (default model: gemini-2.5-flash, direct endpoint)");
    }
  } catch (err) {
    console.error(`[batch] gemini llm-config seed failed (non-fatal):`, err instanceof Error ? err.message : err);
  }

  // SEED PUSH TARGET (operator, 2026-12-01): with a live LLM the loop now
  // produces REAL gauntlet-passing mutations — which then died on the
  // runner at "No push target configured" (the vault is DB/file tiers;
  // a fresh CI DB has none). LOOP_PUSH_TOKEN (an operator secret) seals
  // the push target here via the standard setPushTarget path (token
  // verified against GitHub /user, then AES-sealed into the vault) so
  // gauntlet-passing mutations land as loop-NN branches — the proof the
  // whole design exists to produce. Env wins when present; absent env
  // (local sandbox) leaves the dashboard-configured target untouched.
  // The token itself is NEVER logged (setPushTarget prints only the
  // public outcome).
  try {
    const pushToken = (process.env.LOOP_PUSH_TOKEN || "").trim();
    if (pushToken) {
      const { setPushTarget } = await import("../src/lib/pipeline/autonomous/push-target");
      const repo = (process.env.LOOP_PUSH_REPO || "craighckby-stack/V1").trim();
      const sealed = await setPushTarget({ repo, token: pushToken });
      console.log(`[batch] push target sealed from LOOP_PUSH_TOKEN env — repo ${sealed.repo} (login ${sealed.login}) — loop-NN branch pushes live`);
    }
  } catch (err) {
    console.error(`[batch] push-target seed failed (non-fatal — mutations will be gauntlet-verified but not pushed):`, err instanceof Error ? err.message : err);
  }

  // SIPHON STUDY (operator, 2026-12-01 — the autonomous External
  // Architecture Learning layer): ONE read-only study per batch, BEFORE
  // the cycles, so lessons recorded this run can ride THIS run's
  // proposal prompts. The siphon picks the least-recently-studied
  // system from the protected external menu, reads its local mirror
  // (shallow-clone on first encounter), extracts architectural lessons
  // (concepts, never code) into the ExternalGraft ledger — which both
  // feeds the proposal context block and widens the framing menu with
  // the "graft" framing while material exists. Everything in the siphon
  // is fail-soft (skip reasons, never throws) and read-only until the
  // loop's own gauntlet turns a lesson into a landed mutation.
  // Kill-switch: LOOP_SIPHON=0. A siphon failure degrades the batch to
  // exactly its pre-siphon behavior.
  try {
    if (process.env.LOOP_SIPHON === "0") {
      console.log("[batch] siphon: disabled (LOOP_SIPHON=0)");
    } else {
      const { runSiphonStudy } = await import("../src/lib/pipeline/autonomous/external-siphon");
      const study = await runSiphonStudy();
      if (study === null) {
        console.log("[batch] siphon: study failed internally (logged, non-fatal)");
      } else if (study.skipped) {
        console.log(`[batch] siphon: no study this run — ${study.reason}`);
      } else {
        console.log(`[batch] siphon: studied ${study.label} (${study.systemId}) — ${study.lessonCount} lesson(s) from ${study.filesRead} files [${study.studyId}]`);
      }
    }
  } catch (err) {
    console.error(`[batch] siphon step failed (non-fatal):`, err instanceof Error ? err.message : err);
  }

  // 3. RUN
  console.log(`[batch] step 3/5: run ${maxCycles} cycles (or ${maxMinutes}min)`);
  const branchesBefore = await countLoopBranches();
  const { liveSelfEnhanceLoop } = await import(
    "../src/lib/pipeline/autonomous/self-enhance-loop"
  );
  const agentLlm = await import("../src/lib/pipeline/llm/agent-llm");
  agentLlm.warmZaiCortex();
  const loop = liveSelfEnhanceLoop();

  // DEADLINE ENFORCEMENT (operator, 2026-12-29, issue #5): the budget used
  // to be checked only BETWEEN cycles, but one runCycle() runs an unbounded
  // chain of mutation attempts, each costing minutes of LLM latency on the
  // Actions runner (run 52444465252: cycle 1 was still mid-attempt 54 min
  // in). The job's timeout-minutes: 55 then killed the process before
  // export/heartbeat, loop-state/last-run.json froze at a stale ok:false,
  // and the extinction detector re-reported a two-week-old eslint reason.
  // stop() is the loop's cooperative cancel: it bumps the run token and the
  // in-flight cycle bails at its next checkpoint (before the live write,
  // between files), leaving the tree clean. Arm it for the remaining budget;
  // the loop below then breaks on its own deadline check and export +
  // heartbeat run with room to spare. unref: a pending timer must not hold
  // the process open after an early return (circuit breaker / fatal).
  let stopRequested = false;
  const deadlineTimer = setTimeout(() => {
    stopRequested = true;
    console.log(`[batch] time budget (${maxMinutes}min) reached mid-cycle — requesting cooperative stop`);
    loop.stop();
  }, Math.max(0, DEADLINE_MS - Date.now()));
  deadlineTimer.unref?.();

  let cyclesCompleted = 0;
  let cyclesAttempted = 0;
  let consecutiveCrashes = 0;
  for (let i = 0; i < maxCycles; i++) {
    if (stopRequested || Date.now() > DEADLINE_MS) {
      console.log(`[batch] time budget (${maxMinutes}min) reached after ${i} cycles`);
      break;
    }
    // Re-check freeze before every cycle — if the operator panics-freezes
    // mid-run, we stop cleanly on the next iteration.
    if (isMutationFrozen()) {
      console.log(`[batch] freeze detected mid-run at cycle ${i} — stopping`);
      break;
    }
    cyclesAttempted++;
    console.log(`[batch] cycle ${i + 1}/${maxCycles} (deadline in ${Math.round((DEADLINE_MS - Date.now()) / 1000)}s)`);
    try {
      const result = await loop.runCycle();
      const enhanced = result.filesEnhanced ?? 0;
      const scanned = result.filesScanned ?? 0;
      if (stopRequested) {
        // Mirror the loop's own honest counting: a stop-aborted cycle is not
        // a completed cycle (self-enhance-loop.ts skips cyclesCompleted++
        // on the same run-token check).
        console.log(`[batch] cycle ${i + 1} stopped at the time budget — scanned=${scanned} enhanced=${enhanced}`);
      } else {
        console.log(`[batch] cycle ${i + 1} done — scanned=${scanned} enhanced=${enhanced}`);
        cyclesCompleted++;
      }
      consecutiveCrashes = 0;
    } catch (err) {
      consecutiveCrashes++;
      console.error(`[batch] cycle ${i + 1} CRASHED (${consecutiveCrashes} consecutive):`, err instanceof Error ? err.message : err);
      // Continue — one bad cycle shouldn't kill the whole batch.
      // CIRCUIT BREAKER: 4 consecutive crashes means something systemic
      // broke (import graph, credential, API). Burn no more cycles/time —
      // abort and let the heartbeat carry the failure honestly.
      if (consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
        const reason = `circuit breaker: ${consecutiveCrashes} consecutive crashed cycles — aborting batch (last error: ${err instanceof Error ? err.message : String(err)})`;
        console.error(`[batch] ${reason}`);
        writeHeartbeat({
          ok: false,
          cyclesAttempted,
          cyclesCompleted,
          preflight: pf,
          error: reason,
          durationMs: Date.now() - t0,
        });
        return 1;
      }
      // BACKOFF before the next attempt — exponential (5s/15s/45s, then
      // hold). Gives a rate-limited LLM or a flapping API room to recover
      // instead of hammering it, and spreads identical failures out in the
      // timeline instead of stacking them back-to-back.
      const backoff = CRASH_BACKOFF_MS[Math.min(consecutiveCrashes - 1, CRASH_BACKOFF_MS.length - 1)];
      console.log(`[batch] backing off ${backoff / 1000}s before next attempt`);
      await sleep(backoff);
    }
  }

  clearTimeout(deadlineTimer);

  // 4. EXPORT
  console.log("[batch] step 4/5: export learning state to JSON");
  const branchesAfter = await countLoopBranches();
  let exportOk = true;
  let exportError: string | undefined;
  const exportRun = spawnSync("bun", ["scripts/loop-state.ts", "export", stateDir], {
    cwd: PROJECT_ROOT, encoding: "utf8",
    // Export now caps the big telemetry tables (see loop-state.ts) — 2 min
    // is generous headroom for a ≤3.5k-row working set.
    timeout: 120_000,
  });
  if (exportRun.status !== 0) {
    exportOk = false;
    exportError = `export failed (exit ${exportRun.status})`;
    console.error(`[batch] EXPORT FAILED (exit ${exportRun.status}): ${exportRun.stdout}${exportRun.stderr}`);
    // Still write the heartbeat below — the cycles ran, but now the
    // heartbeat HONESTLY carries the failed save instead of a green check.
  } else {
    console.log(exportRun.stdout);
  }

  // 5. HEARTBEAT
  console.log("[batch] step 5/5: write heartbeat");
  writeHeartbeat({
    // AUDIT FIX: this used to be a hardcoded ok:true even when the export
    // above failed — "the cycles ran, the state just didn't save" — which
    // told the extinction detector everything was fine AND fed the
    // adaptation loop (consecutiveSuccesses, temperature relaxation) a
    // false win while the run's learning was silently dropped. Report
    // the run as what it was: failed when its learning didn't persist.
    ok: exportOk,
    frozen: false,
    cyclesAttempted,
    cyclesCompleted,
    branchesBefore: branchesBefore ?? undefined,
    branchesAfter: branchesAfter ?? undefined,
    preflight: pf,
    error: exportError,
    durationMs: Date.now() - t0,
  });

  const branchDelta =
    branchesBefore !== null && branchesAfter !== null
      ? branchesAfter - branchesBefore
      : null;
  console.log(
    `[batch] done — ${cyclesCompleted}/${cyclesAttempted} cycles, ${branchDelta === null ? "unknown" : branchDelta} new branches, ${Date.now() - t0}ms${exportOk ? "" : " (EXPORT FAILED — heartbeat ok:false)"}`,
  );
  return exportOk ? 0 : 1;
}

// EXIT-CODE PROPAGATION FIX (2026-12-08): main() returns the batch's
// exit status, but nothing used to consume it — the process exited 0 on
// the restore-failure path, so GitHub marked the "Run batch" step green
// while the heartbeat honestly said ok:false. Three runs (47631832758 →
// 47996695808) show the result: step success + "restore failed: 1" +
// cyclesAttempted 0, the failure visible ONLY if you read the JSON.
// process.exitCode makes the step red (and the run a failure) without
// killing the graceful-shutdown paths that rely on normal return.
main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    console.error("[batch] FATAL:", err instanceof Error ? err.stack : err);
    writeHeartbeat({ ok: false, error: `fatal: ${err instanceof Error ? err.message : String(err)}`, durationMs: 0, preflight: { typecheck: false, lint: false } });
    process.exit(1);
  });
