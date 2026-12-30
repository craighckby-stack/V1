// loop-state-sync.ts — share this sandbox's learning with the runner (and
// vice versa) via the loop-state branch.
//
// WHY THIS EXISTS (2026-12-30)
// ──────────────────────────
// Two LOOP instances learn in isolation:
//   - the GitHub Actions batch runner restores loop-state each run, learns,
//     and exports the result back to the branch;
//   - this sandbox's live loop (dashboard + worker :3004) accumulates
//     learning in its local SQLite DB and never publishes it.
// The runner therefore always starts from its own previous state, and the
// sandbox's cycles never reach it. This script is the missing bridge:
//
//   1. fetch origin/loop-state
//   2. IMPORT the branch snapshot into the local DB — a gap-fill merge by
//      design (scripts/loop-state.ts cmdImport skips rows already present
//      under any identity key and inserts the rest), so live local rows are
//      never clobbered by older snapshot data;
//   3. EXPORT the local DB (now a superset) to loop-state/db/*.json;
//   4. push ONLY db/*.json + manifest.json to loop-state — never
//      last-run.json. The heartbeat belongs to the runner's batch runs; a
//      locally written "fresh" heartbeat would mask a dead runner from the
//      daily extinction detector.
//
// The push is built with git plumbing (read-tree/update-index/write-tree/
// commit-tree) so the dirty working tree (loop-owned mirrors, uncommitted
// enhancements) is never checked out or touched.
//
// SAFETY GATES
//   - import failure (corrupt snapshot, checksum mismatch) → abort WITHOUT
//     pushing: our export would lack the runner's rows and clobber them.
//   - export failure (missing .git/info/loop-export-ok.json marker) →
//     abort WITHOUT pushing: a partial snapshot must never be published
//     (same gate as the CI save step).
//   - any git failure → abort, previous branch state untouched.
//
// RUN: bun scripts/loop-state-sync.ts [--dry-run]
// Scheduled by the operator cron (every 6h).

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRANCH = "loop-state";
const dryRun = process.argv.includes("--dry-run");

function run(cmd: string, opts: { env?: Record<string, string> } = {}): string {
  try {
    return execSync(cmd, {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...(opts.env ?? {}) },
    }).trim();
  } catch (err) {
    // execSync buries the child's real diagnostic in .stderr/.stdout —
    // surface the tail so a failed import/push says WHY, not just
    // "Command failed".
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    const detail = [e.stdout?.toString(), e.stderr?.toString()]
      .filter(Boolean)
      .join("\n")
      .trim()
      .split("\n")
      .slice(-4)
      .join(" | ");
    throw new Error(detail || e.message || String(err));
  }
}

function log(msg: string): void {
  console.log(`[loop-state-sync] ${msg}`);
}

async function main(): Promise<number> {
  const token = await resolveTargetToken();
  if (!token) {
    log("NO TOKEN — cannot fetch/push. Aborting (local learning untouched).");
    return 1;
  }
  const authEnv = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };

  // 1. fetch the branch
  try {
    run(`git fetch origin ${BRANCH}`, { env: authEnv });
  } catch (err) {
    log(`fetch failed: ${err instanceof Error ? err.message.split("\n")[0] : err} — aborting.`);
    return 1;
  }
  let branchExists = true;
  try {
    run("git rev-parse --verify origin/loop-state");
  } catch {
    branchExists = false;
  }

  // 2. import the remote snapshot into the local DB (gap-fill merge)
  let importedFiles = 0;
  if (branchExists) {
    const tmpDir = `/tmp/loop-state-remote-${Date.now()}`;
    mkdirSync(tmpDir, { recursive: true });
    try {
      // git archive materializes the snapshot without any checkout.
      run(`git archive origin/${BRANCH} loop-state | tar -x -C ${tmpDir}`);
      const dbDir = path.join(tmpDir, "loop-state", "db");
      if (existsSync(dbDir)) {
        importedFiles = readdirSync(dbDir).filter((f) => f.endsWith(".json")).length;
        log(`remote snapshot: ${importedFiles} table file(s) — importing (gap-fill merge)`);
        const importOut = run(`bun scripts/loop-state.ts import ${path.join(tmpDir, "loop-state")}`);
        for (const line of importOut.split("\n").slice(-1)) log(line);
      } else {
        log("remote snapshot has no db/ dir — nothing to import (first sync)");
      }
    } catch (err) {
      log(`IMPORT FAILED: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
      log("aborting WITHOUT push — our export would lack the runner's rows.");
      return 1;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    log(`no origin/${BRANCH} yet — first sync, nothing to import`);
  }

  // 3. export the local DB (superset after the merge)
  try {
    run("bun scripts/loop-state.ts export");
  } catch (err) {
    log(`EXPORT FAILED: ${err instanceof Error ? err.message.split("\n")[0] : err} — aborting.`);
    return 1;
  }
  const marker = path.join(PROJECT_ROOT, ".git", "info", "loop-export-ok.json");
  if (!existsSync(marker)) {
    log("export marker missing after export — refusing to publish a partial snapshot. Aborting.");
    return 1;
  }

  // 4. build the commit: branch tree + our db/*.json + manifest.json only.
  const exportDir = path.join(PROJECT_ROOT, "loop-state");
  const files = [
    ...readdirSync(path.join(exportDir, "db"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => `loop-state/db/${f}`),
    "loop-state/manifest.json",
  ].filter((f) => existsSync(path.join(PROJECT_ROOT, f)));

  const tmpIdx = `/tmp/loop-state-sync-index-${Date.now()}`;
  const idxEnv = { GIT_INDEX_FILE: tmpIdx };
  try {
    if (branchExists) run("git read-tree origin/loop-state", { env: idxEnv });
    run(`git update-index --add ${files.map((f) => `'${f}'`).join(" ")}`, { env: idxEnv });
    const tree = run("git write-tree", { env: idxEnv });
    const msg = `loop-state: sandbox sync ${new Date().toISOString()} — merged runner learning, published local learning (${files.length} files)`;
    const commit = branchExists
      ? run(`git commit-tree ${tree} -p origin/${BRANCH} -m '${msg}'`)
      : run(`git commit-tree ${tree} -m '${msg}'`);

    if (dryRun) {
      log(`[dry-run] would push commit ${commit.slice(0, 9)} (${files.length} files) to origin/${BRANCH}`);
      return 0;
    }
    run(`git push origin ${commit}:refs/heads/${BRANCH}`, { env: authEnv });
    log(`pushed ${commit.slice(0, 9)} to origin/${BRANCH} (${files.length} files; heartbeat untouched)`);
    return 0;
  } catch (err) {
    log(`git tree/push FAILED: ${err instanceof Error ? err.message.split("\n")[0] : err} — branch untouched.`);
    return 1;
  } finally {
    rmSync(tmpIdx, { force: true });
  }
}

void main().then((code) => process.exit(code));
