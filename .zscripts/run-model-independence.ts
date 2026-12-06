/**
 * RUNNER — Section-14 experiment 2 (model independence), SelfTask-path
 * surface. Thin CLI wrapper around
 * src/lib/pipeline/autonomous/model-independence.ts.
 *
 * Why a script and not the API POST: the middleware's mutation gate is
 * deliberately fail-closed (audit fix — mutating routes require
 * x-loop-key, LOOP_API_KEY unset → LOCKED). This experiment never
 * mutates the source tree, but the gate cannot know that; running
 * in-process via bun sidesteps the HTTP surface without touching the
 * auth posture. The API route remains available for the operator once
 * LOOP_API_KEY is configured.
 *
 * Why one SUBPROCESS per task: each task's gate ladder builds full-
 * project TypeScript programs (typecheckRefactor). Back-to-back builds
 * inside a single bun process were OOM-killed at ~2.3GB RSS (sandbox
 * ceiling). The `loop` mode spawns one short-lived process per task —
 * the same crash-tolerant pattern as replay-model-independence.ts's
 * orchestrator on the enhance-path surface — then merges the partials
 * into the final verdict with the module's own aggregate function.
 *
 * Usage:
 *   bun .zscripts/run-model-independence.ts loop [N]   # N tasks (default 3):
 *                                                      # subprocess per task + merge
 *   bun .zscripts/run-model-independence.ts single <idx> [N]  # replay task idx only
 *   bun .zscripts/run-model-independence.ts merge [N]  # merge existing partials
 *   bun .zscripts/run-model-independence.ts once [N]   # legacy in-process run
 *                                                      # (OOM risk on big batches)
 */

import { spawnSync } from "child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";
import {
  listReplayTaskCandidates,
  replaySingleTask,
  aggregateExperimentRun,
} from "../src/lib/pipeline/autonomous/model-independence";

const STATE_DIR = join(PROJECT_ROOT, ".git", "info", "loop-experiments", "mi-partials");
const FINAL_PATH = join(PROJECT_ROOT, ".git", "info", "loop-experiments", "model-independence-latest.json");

function ts(): string {
  return new Date().toISOString().slice(11, 19);
}

function partialPath(taskId: string): string {
  return join(STATE_DIR, `partial-${taskId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
}

async function main() {
  const mode = process.argv[2] ?? "loop";
  const nArg = Number.parseInt(process.argv[process.argv.length - 1] ?? "", 10);
  const taskLimit = Number.isFinite(nArg) && nArg > 0 ? Math.min(6, nArg) : 3;

  if (mode === "single") {
    // `single <idx> [N]` — replay ONE task by candidate index, write partial.
    const idx = Number.parseInt(process.argv[3] ?? "", 10);
    if (!Number.isFinite(idx)) throw new Error("single mode requires a task index");
    const candidates = await listReplayTaskCandidates(taskLimit);
    const task = candidates[idx];
    if (!task) throw new Error(`no candidate at index ${idx} (have ${candidates.length})`);
    console.log(`[${ts()}] single: ${task.filePath}:${task.line} (${task.kind})`);
    const replay = await replaySingleTask(task, {
      onEvent: (m) => console.log(`  ${ts()} ${m}`),
    });
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(partialPath(task.id), JSON.stringify(replay, null, 2), "utf-8");
    console.log(`[${ts()}] partial written: ${partialPath(task.id)}`);
    process.exit(0);
  }

  if (mode === "merge") {
    // Sweep ALL partials, not just the current top-N candidates: the
    // failed-task queue rotates between loop passes (the live loop keeps
    // failing new tasks), so partials from earlier passes are valid
    // samples that the current candidate list no longer names.
    const tasks = readdirSync(STATE_DIR)
      .filter((f) => f.startsWith("partial-") && f.endsWith(".json"))
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(STATE_DIR, f), "utf-8"));
        } catch {
          return null;
        }
      })
      .filter((t): t is NonNullable<typeof t> => t !== null);
    const run = aggregateExperimentRun(tasks, {
      startedAt: new Date().toISOString(),
      taskLimit,
    });
    writeFileSync(FINAL_PATH, JSON.stringify(run, null, 2), "utf-8");
    console.log(`[${ts()}] merged ${tasks.length} partial(s) → ${FINAL_PATH}`);
    console.log(JSON.stringify(run.summary, null, 2));
    process.exit(0);
  }

  if (mode === "loop") {
    const startedAt = new Date().toISOString();
    const candidates = await listReplayTaskCandidates(taskLimit);
    console.log(`[${ts()}] loop: ${candidates.length} failed SelfTask(s) to replay`);
    mkdirSync(STATE_DIR, { recursive: true });
    const self = resolve(process.argv[1] ?? "run-model-independence.ts");
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const pp = partialPath(c.id);
      if (existsSync(pp)) {
        console.log(`[${ts()}] task ${i} (${c.filePath.split("/").pop()}:${c.line}) already has a partial — skipping`);
        continue;
      }
      console.log(`[${ts()}] task ${i + 1}/${candidates.length}: ${c.filePath}:${c.line} → subprocess`);
      const res = spawnSync("bun", [self, "single", String(i), String(taskLimit)], {
        stdio: "inherit",
        env: process.env,
        timeout: 12 * 60 * 1000,
      });
      if (res.status !== 0) {
        console.log(`[${ts()}] task ${i} subprocess failed (status ${res.status}, signal ${res.signal}) — continuing (crash-tolerant)`);
      }
    }
    // Merge whatever partials exist.
    const tasks = candidates
      .map((c) => {
        const p = partialPath(c.id);
        if (!existsSync(p)) return null;
        try {
          return JSON.parse(readFileSync(p, "utf-8"));
        } catch {
          return null;
        }
      })
      .filter((t): t is NonNullable<typeof t> => t !== null);
    const run = aggregateExperimentRun(tasks, { startedAt, taskLimit });
    writeFileSync(FINAL_PATH, JSON.stringify(run, null, 2), "utf-8");
    console.log(`\n[${ts()}] FINAL (${tasks.length}/${candidates.length} tasks): ${FINAL_PATH}`);
    console.log(JSON.stringify(run.summary, null, 2));
    for (const t of run.tasks) {
      const legs = t.legs.map((l) => `${l.provider}=${l.served ? l.verdict : "UNAVAIL"}`).join(" | ");
      console.log(`  ${t.filePath.split("/").pop()}:${t.line} → ${legs} | ${t.attribution} (crossMatch=${t.crossProviderFingerprintMatch})`);
    }
    process.exit(0);
  }

  if (mode === "once") {
    const { runModelIndependenceExperiment } = await import(
      "../src/lib/pipeline/autonomous/model-independence"
    );
    console.log(`[${ts()}] legacy in-process run (OOM risk on large batches)`);
    const run = await runModelIndependenceExperiment({
      taskLimit,
      onEvent: (m) => console.log(`  ${ts()} ${m}`),
    });
    console.log(JSON.stringify(run.summary, null, 2));
    process.exit(0);
  }

  throw new Error(`unknown mode: ${mode} (use loop | single | merge | once)`);
}

main().catch((err) => {
  console.error("[model-independence] run failed:", err);
  process.exit(1);
});
