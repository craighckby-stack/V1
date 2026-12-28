import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { gitLogForFile, classifyCommitActor } from "@/lib/pipeline/core/git-log";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/provenance?file=<path>
 *
 * The per-file provenance timeline — the direct answer to "what part of
 * the system fixed this, and when?" The data already exists in five
 * places (git log, mutation corpus, postmortems, pipeline runs, lessons);
 * this route joins them into ONE chronological timeline per file so the
 * operator can read the file's whole story without reconstructing it.
 *
 * Sources joined (oldest → newest):
 *   git log       — every commit that touched the file, classified:
 *                    "loop"     = "Self-enhancement: <file>" (the autonomous loop)
 *                    "operator" = manual pushes, audits, the original authoring
 *   mutationCorpus— every autonomous-loop attempt (cycle, gate outcome,
 *                    transform summary, failure type, lessons injected).
 *   postmortem    — every scar for the file (failure type, symptom,
 *                    status, attempts, source label).
 *   pipelineRun   — every gauntlet run (manual/auto) on the file.
 *
 *   LESSONS ARE NOT TIMELINE ENTRIES (operator, 2026-11-27): lessons are
 *   distilled from ALL autonomous postmortems — they have no per-file
 *   relationship. An earlier revision pushed up to 20 active lessons into
 *   EVERY file's timeline, crowding the 200-entry cap with entries that
 *   are not this file's story and breaking the empty-case contract (a
 *   file with no history must return an empty timeline). Lessons now
 *   surface only as the summary's activeLessons count (context).
 *
 * Actor classification on the timeline:
 *   operator — git commits not from the loop; the human in the loop.
 *   loop     — the autonomous self-enhance loop's mutations + the
 *              "Self-enhancement:" commits it pushes.
 *   system   — red-team / duress / hot-swap records (postmortem.source
 *              === "system").
 *   manual   — the gauntlet's manual runner (postmortem.source ===
 *              "manual"; pipelineRun.triggeredBy === "manual").
 *   auto     — the gauntlet's one-click runner (postmortem.source ===
 *              "auto"; pipelineRun.triggeredBy === "auto").
 *
 * The timeline is capped at 200 entries (newest-first) so a heavily-
 * mutated file (the loop has touched some files 100+ times) doesn't
 * flood the terminal. `summary` gives the headline counts.
 */

interface TimelineEntry {
  at: string; // ISO timestamp (sortable)
  atMs: number; // epoch ms for sorting
  kind: "git-commit" | "mutation" | "postmortem" | "pipeline-run";
  actor: "operator" | "loop" | "system" | "manual" | "auto";
  /** A short human-readable headline. */
  title: string;
  /** Structured details for the terminal renderer. */
  details: Record<string, unknown>;
}

// T must be an array type for safe fallback to empty array
async function safeDbQuery<T extends { length: number }>(query: Promise<T>, errorMessage: string): Promise<T> {
  try {
    return await query;
  } catch (err) {
    console.error(`[Provenance] ${errorMessage}:`, err);
    // Return an empty array matching the expected structure if query fails
    return [] as unknown as T;
  }
}

function getActorFromSource(source: string): "operator" | "loop" | "system" | "manual" | "auto" {
  switch (source) {
    case "manual":
      return "manual";
    case "auto":
      return "auto";
    case "system":
      return "system";
    case "autonomous":
      return "loop";
    default:
      return "operator";
  }
}

function createGitTimelineEntry(commit: { at: string; sha: string; author: string; message: string }): TimelineEntry {
  const actor = classifyCommitActor(commit.message);
  const firstLine = commit.message?.split("\n")?.[0] ?? "";
  return {
    at: commit.at,
    atMs: Date.parse(commit.at) || 0,
    kind: "git-commit",
    actor,
    title:
      actor === "loop"
        ? `loop self-enhancement commit ${commit.sha}`
        : `${commit.author} · ${firstLine.slice(0, 80)}`,
    details: { sha: commit.sha, author: commit.author, message: commit.message },
  };
}

function createMutationTimelineEntry(mutation: {
  cycleNumber: number;
  branchNumber: number | null;
  gateOutcome: string;
  failureType: string | null;
  originalSha: string;
  mutatedSha: string | null;
  transformSummary: string | null;
  lessonIdsInjected: string | null;
  createdAt: Date;
}): TimelineEntry {
  // Validate cycleNumber
  if (typeof mutation.cycleNumber !== 'number' || !Number.isFinite(mutation.cycleNumber) || mutation.cycleNumber < 0) {
    throw new Error(`Invalid cycleNumber provided for mutation entry: ${mutation.cycleNumber}`);
  }

  // Validate branchNumber
  if (mutation.branchNumber !== null && (!Number.isInteger(mutation.branchNumber) || mutation.branchNumber < 0)) {
    throw new Error(`Invalid branchNumber provided for mutation entry: ${mutation.branchNumber}`);
  }

  // Validate gateOutcome
  if (typeof mutation.gateOutcome !== 'string' || mutation.gateOutcome.trim() === '') {
    throw new Error('Invalid gateOutcome provided: must be a non‑empty string');
  }

  // Validate failureType
  if (mutation.failureType !== null && (typeof mutation.failureType !== 'string' || mutation.failureType.trim() === '')) {
    throw new Error('Invalid failureType provided: must be a non‑empty string or null');
  }

  // Validate originalSha
  if (typeof mutation.originalSha !== 'string' || mutation.originalSha.trim() === '') {
    throw new Error('Invalid originalSha provided: must be a non‑empty string');
  }

  // Validate mutatedSha
  if (mutation.mutatedSha !== null && (typeof mutation.mutatedSha !== 'string' || mutation.mutatedSha.trim() === '')) {
    throw new Error('Invalid mutatedSha provided: must be a non‑empty string or null');
  }

  // Validate transformSummary
  if (mutation.transformSummary !== null && (typeof mutation.transformSummary !== 'string' || mutation.transformSummary.trim() === '')) {
    throw new Error('Invalid transformSummary provided: must be a non‑empty string or null');
  }

  // Validate lessonIdsInjected
  if (mutation.lessonIdsInjected !== null && typeof mutation.lessonIdsInjected !== 'string') {
    throw new Error('Invalid lessonIdsInjected provided: must be a string or null');
  }

  // Validate createdAt
  if (!(mutation.createdAt instanceof Date) || isNaN(mutation.createdAt.getTime())) {
    throw new Error('Invalid createdAt provided: must be a valid Date');
  }

  return {
    at: mutation.createdAt.toISOString(),
    atMs: mutation.createdAt.getTime(),
    kind: "mutation",
    actor: "loop",
    title: `cycle ${mutation.cycleNumber} · ${mutation.gateOutcome}${mutation.branchNumber ? ` · loop-${mutation.branchNumber}` : ""}`,
    details: {
      cycle: mutation.cycleNumber,
      branch: mutation.branchNumber,
      outcome: mutation.gateOutcome,
      failureType: mutation.failureType,
      transform: mutation.transformSummary?.slice(0, 120) ?? null,
      lessonsInjected: (() => {
        if (!mutation.lessonIdsInjected) {
          return [];
        }
        try {
          return JSON.parse(mutation.lessonIdsInjected) as string[];
        } catch (e) {
          console.error(`Failed to parse lessonIdsInjected for cycle ${mutation.cycleNumber}:`, e);
          return [];
        }
      })(),
    },
  };
}

function createPostmortemTimelineEntry(postmortem: {
  targetRepo: string;
  branch: string;
  status: string;
  verificationStatus: string;
  failureType: string;
  symptom: string;
  attempts: number;
  source: string;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
}): TimelineEntry {
  const actor = getActorFromSource(postmortem.source);
  return {
    at: postmortem.createdAt.toISOString(),
    atMs: postmortem.createdAt.getTime(),
    kind: "postmortem",
    actor,
    title:
      `${postmortem.failureType} · ${postmortem.status}${postmortem.attempts > 1 ? ` (attempt #${postmortem.attempts})` : ""} · ${postmortem.targetRepo}/${postmortem.branch}`,
    details: {
      repo: postmortem.targetRepo,
      branch: postmortem.branch,
      failureType: postmortem.failureType,
      symptom: postmortem.symptom.slice(0, 160),
      status: postmortem.status,
      verification: postmortem.verificationStatus,
      attempts: postmortem.attempts,
      source: postmortem.source,
      resolvedAt: postmortem.resolvedAt?.toISOString() ?? null,
    },
  };
}

function createPipelineRunTimelineEntry(run: {
  targetRepo: string;
  targetBranch: string;
  status: string;
  astScore: number;
  consensus: string;
  proofHash: string;
  triggeredBy: string;
  createdAt: Date;
}): TimelineEntry {
  const actor = getActorFromSource(run.triggeredBy);
  return {
    at: run.createdAt.toISOString(),
    atMs: run.createdAt.getTime(),
    kind: "pipeline-run",
    actor,
    title: `${run.triggeredBy} gauntlet · ${run.status} · AST ${run.astScore} · ${run.consensus}`,
    details: {
      repo: run.targetRepo,
      branch: run.targetBranch,
      status: run.status,
      astScore: run.astScore,
      consensus: run.consensus,
      proof: run.proofHash,
    },
  };
}

export async function GET(req: Request) {
  const HTTP_BAD_REQUEST_STATUS = 400;
  const POSTMORTEM_LIMIT = 50;
  const PIPELINE_RUN_LIMIT = 50;
  
  function normalizeFilePath(filePath: string): string {
    // Normalize: strip leading ./ and the project root, collapse // .
    let normalized = filePath.replace(/^\.?\//, "");
    const projectRoot = process.cwd().replace(/\/$/, "");
    if (normalized.startsWith(projectRoot + "/")) {
      normalized = normalized.slice(projectRoot.length + 1);
    }
    return normalized;
  }

  try {
    const url = new URL(req.url);
    const fileParam = url.searchParams.get("file");
    if (!fileParam || !fileParam.trim()) {
      return NextResponse.json(
        { error: "file query param is required (e.g. ?file=src/lib/retro-boot-audio.ts)" },
        { status: HTTP_BAD_REQUEST_STATUS }
      );
    }

    const filePath = normalizeFilePath(fileParam.trim());
    
    // Validate file path to prevent directory traversal
    if (filePath.includes("..") || filePath.includes("//")) {
      return NextResponse.json(
        { error: "invalid file path" },
        { status: HTTP_BAD_REQUEST_STATUS }
      );
    }

    // ── Gather all sources in parallel ────────────────────────────
    const [gitLog, mutationsResult, postmortemsResult, pipelineRunsResult, lessonsResult] = await Promise.all([
      gitLogForFile(process.cwd(), filePath, 200),
      // MutationCorpus is the SELF-loop only (no repo field) — these
      // are the autonomous loop's attempts on this file.
      safeDbQuery(
        db.mutationCorpus.findMany({
          where: { filePath },
          select: {
            cycleNumber: true,
            branchNumber: true,
            gateOutcome: true,
            failureType: true,
            originalSha: true,
            mutatedSha: true,
            transformSummary: true,
            lessonIdsInjected: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        `Failed to fetch mutations for ${filePath}`
      ),
      safeDbQuery(
        db.postmortem.findMany({
          where: { filePath },
          select: {
            targetRepo: true,
            branch: true,
            status: true,
            verificationStatus: true,
            failureType: true,
            symptom: true,
            attempts: true,
            source: true,
            createdAt: true,
            updatedAt: true,
            resolvedAt: true,
          },
          orderBy: { createdAt: "desc" },
          take: POSTMORTEM_LIMIT,
        }),
        `Failed to fetch postmortems for ${filePath}`
      ),
      safeDbQuery(
        db.pipelineRun.findMany({
          where: { filePath },
          select: {
            targetRepo: true,
            targetBranch: true,
            status: true,
            astScore: true,
            consensus: true,
            proofHash: true,
            triggeredBy: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
          take: PIPELINE_RUN_LIMIT,
        }),
        `Failed to fetch pipeline runs for ${filePath}`
      ),
      safeDbQuery(
        db.lesson.findMany({
          where: { active: true },
          select: {
            id: true,
            content: true,
            kind: true,
            sourceType: true,
            sourceCount: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
          take: 20,
        }),
        `Failed to fetch lessons for ${filePath}`
      ),
    ]);

    // ── Build the timeline ────────────────────────────────────────
    const entries: TimelineEntry[] = [];

    // Git commits (classify loop vs operator).
    for (const commit of gitLog) {
      entries.push(createGitTimelineEntry(commit));
    }

    // Mutation corpus (autonomous loop attempts).
    for (const mutation of mutationsResult) {
      entries.push(createMutationTimelineEntry(mutation));
    }

    // Postmortems (scars — actor from the source label).
    for (const postmortem of postmortemsResult) {
      entries.push(createPostmortemTimelineEntry(postmortem));
    }

    // Pipeline runs (gauntlet — actor from triggeredBy).
    for (const run of pipelineRunsResult) {
      entries.push(createPipelineRunTimelineEntry(run));
    }

    // Lessons are summary-only context (see the file header note): the
    // count surfaces in summary.activeLessons; they never become timeline
    // entries because they have no per-file relationship.

    // Sort newest-first; cap at 200.
    entries.sort((a, b) => b.atMs - a.atMs);
    const capped = entries.slice(0, 200);

    // ── Summary ──────────────────────────────────────────────────
    const byActor: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    for (const e of entries) {
      byActor[e.actor] = (byActor[e.actor] ?? 0) + 1;
      byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    }

    return NextResponse.json({
      file: filePath,
      summary: {
        total: entries.length,
        shown: capped.length,
        byActor,
        byKind,
        gitCommits: gitLog.length,
        loopMutations: mutationsResult.length,
        postmortems: postmortemsResult.length,
        pipelineRuns: pipelineRunsResult.length,
        activeLessons: lessonsResult.length,
      },
      timeline: capped,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/provenance]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}