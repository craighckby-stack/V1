import { NextResponse } from "next/server";
import os from "os";
import {
  unifiedPipelineRunnerInstance,
  PipelineConfig,
  PipelineExecutionReport,
} from "@/lib/pipeline/core/unified-pipeline";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Memory floor for starting the gauntlet (operator, 2026-11-28).
 *
 * This box runs 3.9GB with no swap, and the autonomous loop's per-cycle
 * `bun test` children spike ~1.3GB. An auto run whose gauntlet overlapped
 * such a cycle OOM-killed the whole dev tier mid-request (dmesg
 * 05:20:52 + 05:23:22 2026-11-28): the run died, no PipelineRun row was
 * written, and the browser got an HTML error page it couldn't parse.
 *
 * Below this floor we refuse to START the multi-minute run and say why —
 * a clean 503 the client can render beats an OOM suicide that takes the
 * loop, the server, and the operator's session down with it. This is a
 * mitigation, not a guarantee: the loop can still spawn a child AFTER the
 * guard passes, but refusing when memory is already low stops the worst
 * case (starting directly into a spike).
 */
const MIN_GAUNTLET_FREE_BYTES = 750 * 1024 * 1024;

/**
 * POST /api/pipeline/run
 *
 * Manual single-file pipeline execution. Accepts a PipelineConfig JSON body
 * and runs the full 6-stage helper pipeline, persisting the result to the
 * PipelineRun table (a durable audit trail queryable directly in the DB and
 * via /api/pipeline/history). (audit 2026-12-09: the doc comment used to
 * claim /api/pipeline/history "was removed in the endpoint cleanup" — it
 * exists and works; trusting the comment invited a double-delete.)
 */
export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ error }) instead of a raw SyntaxError 500.
    const config = (await req.json().catch(() => null)) as PipelineConfig | null;

    if (!config || !config.targetRepo || !config.filePath || typeof config.code !== "string") {
      return NextResponse.json(
        { error: "targetRepo, filePath, and code are required" },
        { status: 400 }
      );
    }

    // Fail-fast memory guard — see the comment above the constant.
    const freeBytes = os.freemem();
    if (freeBytes < MIN_GAUNTLET_FREE_BYTES) {
      const freeMb = Math.round(freeBytes / 1048576);
      const totalMb = Math.round(os.totalmem() / 1048576);
      return NextResponse.json(
        {
          error:
            `insufficient free memory to start the gauntlet: ${freeMb}MB free of ${totalMb}MB ` +
            `(need ~750MB). The autonomous loop's test cycles spike ~1.3GB — ` +
            "retry when the loop is between cycles (watch the LOOP terminal, not the HUD).",
        },
        { status: 503 }
      );
    }

    // Apply sane defaults so callers can omit optional fields.
    const fullConfig: PipelineConfig = {
      ...config,
      targetBranch: config.targetBranch ?? "main",
      evolutionBranch: config.evolutionBranch ?? "helper-evolution",
      siphonSourceId: config.siphonSourceId ?? "pattern-optimizer-helper",
      userPrompt: config.userPrompt ?? "Apply 5-pillar modular refactoring.",
      triggeredBy: config.triggeredBy ?? "manual",
    };

    const report: PipelineExecutionReport =
      await unifiedPipelineRunnerInstance.runPipeline(fullConfig);

    // Best-effort persistence; do not fail the request on DB errors.
    // audit 2026-12-09: the outcome IS observable — persisted/pruned ride in
    // the response so the API boundary tells the truth about whether the
    // audit row landed (console.warn alone was invisible to clients — a
    // quiet fake-success residue).
    const { persisted, persistError } = await persistPipelineRun(report, fullConfig);

    // audit 3 — unbounded DB growth (the SQLite file was 178MB with no
    // pruning): keep only the newest 25 PipelineRun rows, delete the rest.
    // Best-effort by design — a prune failure must never fail the request.
    await pruneOldPipelineRuns();

    return NextResponse.json({ ...report, persisted, ...(persistError ? { persistError } : {}) });
  } catch (err) {
    // audit 2026-12-10: full detail server-side (pipeline internals, git
    // stderr), fixed message to the client.
    console.error("[api/pipeline/run]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}

async function persistPipelineRun(report: PipelineExecutionReport, config: PipelineConfig) {
  let persisted = true;
  let persistError: string | null = null;
  
  try {
    await db.pipelineRun.create({
      data: {
        pipelineId: report.id,
        targetRepo: config.targetRepo,
        targetBranch: config.targetBranch,
        evolutionBranch: config.evolutionBranch,
        filePath: config.filePath,
        userPrompt: config.userPrompt,
        siphonSourceId: config.siphonSourceId,
        status: report.status,
        astScore: report.astDiffResult.astScore,
        consensus: report.reviewVerdict.consensus,
        proofHash: report.proofCommitHash,
        // audit 3 — unbounded DB growth + 400KB/run: cap the stored code
        // blobs at 20KB each (the full code lives in git history anyway).
        originalCode: report.originalCode.slice(0, 20000),
        evolvedCode: report.evolvedCode.slice(0, 20000),
        sanitizerClean: report.sanitizerResult.clean,
        violations: JSON.stringify(report.sanitizerResult.violations),
        triggeredBy: config.triggeredBy ?? "manual",
      },
    });
  } catch (dbErr) {
    persisted = false;
    persistError = (dbErr as Error).message.slice(0, 200);
    console.warn("[/api/pipeline/run] DB persist failed:", persistError);
  }
  
  return { persisted, persistError };
}

async function pruneOldPipelineRuns() {
  try {
    const keep = await db.pipelineRun.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
      select: { id: true },
    });
    if (keep.length > 0) {
      await db.pipelineRun.deleteMany({
        where: { id: { notIn: keep.map((k) => k.id) } },
      });
    }
  } catch (pruneErr) {
    console.warn(
      "[/api/pipeline/run] prune failed (non-fatal):",
      (pruneErr as Error).message
    );
  }
}