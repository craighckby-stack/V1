import { NextResponse } from "next/server";
import { pushCurrentState, getPushTargetPublic } from "@/lib/pipeline/autonomous/push-target";
import { withTreeLock } from "@/lib/pipeline/core/tree-lock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/self-enhance/push
 *
 * Commits (if dirty) and pushes the current live state to the configured
 * GitHub target. Returns needsConfig when no target is set.
 *
 * TREE LOCK (2026-11-17): the manual push runs `git add -A` — it stages
 * EVERYTHING dirty. Without the tree lock, a worker enhancement landing
 * mid-`git add` would be partially staged and swept into the "Manual push"
 * commit (misattributed, possibly half-written). pushCurrentState itself
 * must NOT acquire the lock (chat-task and the worker call it from inside
 * their own held locks — nesting self-deadlocks), so the lock lives at
 * this top-level entry point, the only unlocked pushCurrentState caller.
 */
export async function POST() {
  try {
    const target = await getPushTargetPublic();
    if (!target || !target.configured) {
      return createErrorResponse({
        pushed: false,
        needsConfig: true,
        error: "No push target configured. Run: push <github_token> <owner/repo>",
      });
    }

    const outcome = await withTreeLock(() =>
      pushCurrentState({
        message: "Manual push: current live state",
      })
    );

    return NextResponse.json({
      pushed: outcome.pushed,
      commitSha: outcome.commitSha,
      repo: outcome.repo,
      error: outcome.error,
    });
  } catch (err) {
    return handlePushError(err);
  }
}

function createErrorResponse(response: { pushed: boolean; needsConfig?: boolean; error: string }) {
  return NextResponse.json(response);
}

function handlePushError(err: unknown) {
  let errorMessage: string;
  let errorDetails: unknown;

  if (err instanceof Error) {
    errorMessage = err.message;
    errorDetails = err;
  } else {
    errorMessage = String(err);
    errorDetails = { message: errorMessage };
  }
  
  console.error("[api/self-enhance/push] Failed to push state:", errorMessage, errorDetails);
  
  // Provide context if it's a known error type, otherwise default to generic internal error
  const clientError = err instanceof Error && errorMessage.includes("Authentication failed") 
    ? `Authentication failed. Check your GitHub token configuration.`
    : `Internal pipeline error during push. Please check server logs for full context.`;
  
  return NextResponse.json(
    { pushed: false, error: clientError }, 
    { status: 500 }
  );
}