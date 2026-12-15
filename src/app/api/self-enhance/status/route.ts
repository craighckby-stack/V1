import { NextResponse } from "next/server";
import { workerFetch, healWorkerInBackground } from "@/lib/pipeline/autonomous/loop-worker-client";
import { llmGateInfo } from "@/lib/pipeline/llm/agent-llm";
import { getLessonOutcomes } from "@/lib/pipeline/autonomous/lesson-store";
import { getHealthTrend } from "@/lib/pipeline/autonomous/health-metrics";
import { readMutationFreezeState } from "@/lib/pipeline/autonomous/mutation-freeze";
import { readUnrestrictedFilesState } from "@/lib/pipeline/autonomous/unrestricted-files";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Zeroed stats — the exact shape of the loop's initialized stats object
 *  (self-enhance-loop.ts `private stats`), used when the worker is
 *  unreachable so the UI renders an honestly idle panel instead of NaNs. */
const IDLE_STATS = {
  totalScanned: 0,
  totalEnhanced: 0,
  totalReverted: 0,
  totalPushed: 0,
  testsWritten: 0,
  cyclesCompleted: 0,
  tasksGenerated: 0,
  lastEnhancementAt: null as string | null,
};

export async function GET() {
  // The loop runs in the worker process (port 3004). This route is a
  // read-only proxy — importing self-enhance-loop here would construct a
  // second singleton whose boot auto-start honors the armed tier.
  const r = await workerFetch("/status", { timeoutMs: 4000 });

  // Fetch independent metrics concurrently to reduce latency.
  const [
    _lessonOutcomes,
    _healthTrend,
    freezeState,
    unrestrictedState,
  ] = await Promise.all([
    getLessonOutcomes().catch(() => ({
      helped: 0,
      hindered: 0,
      activeLessons: 0,
      medianScore: 0,
    })),
    getHealthTrend().catch(() => null),
    readMutationFreezeState(),
    // Operator unrestricted-files mode — the toggle lives in the shared
    // file tier (.git/info/loop-unrestricted-files.json), readable from
    // THIS process exactly like the freeze tier. (BUGFIX 2026-12-15: both
    // response branches below used to hardcode filesUnrestricted:false /
    // unrestrictedState:null with a "cannot determine" confession while
    // the dedicated /api/self-enhance/unrestricted route reported the
    // truth — the operator panel showed "restricted" while the loop
    // actually ran unrestricted.)
    readUnrestrictedFilesState(),
  ]);

  const mutationFrozen = freezeState?.frozen === true;
  const filesUnrestricted = unrestrictedState?.enabled === true;

  if (r?.ok && r.data) {
    // Cripple-check F8: surface worker reachability explicitly. Without
    // this flag, "loop stopped" and "worker process dead/respawning"
    // were indistinguishable to the UI — both rendered the same idle
    // panel while the actual cause was invisible.
    return NextResponse.json({
      ...r.data,
      mutationFrozen,
      freezeState,
      workerReachable: true,
      lessonOutcomes: _lessonOutcomes,
      healthTrend: _healthTrend,
      filesUnrestricted,
      unrestrictedState,
    });
  }

  // Worker down — self-heal in the background (never block the poll; the
  // next 2s poll finds the respawned worker) and report an honestly idle
  // loop in the exact shape the UI expects, PLUS the honest cause: the
  // worker is unreachable. llmGate falls back to THIS process's gate —
  // still accurate for the autonomous loop's LLM calls.
  healWorkerInBackground();

  // Shape parity with the worker's /status payload when unreachable.
  return NextResponse.json({
    running: false,
    workerReachable: false,
    stats: IDLE_STATS,
    logs: [],
    currentFile: null,
    llmGate: llmGateInfo(),
    saturation: {},
    // Operator mutation freeze — honest even (especially) with the worker
    // down: the lock lives in the shared file tier, not the worker.
    mutationFrozen,
    freezeState: mutationFrozen ? freezeState : null,
    // Operator unrestricted-files mode — honest even (especially) with the
    // worker down: the mode lives in the shared file tier, not the worker.
    filesUnrestricted,
    unrestrictedState,
    // Shape parity with the worker's /status payload — null when the worker
    // (which owns the retention cache) is down, so the dashboard's branch
    // counter renders "unknown" rather than undefined.
    branchRetention: null,
    // Lesson outcomes are independent of the worker (queried above from
    // the DB), so they're honest even when the worker is down.
    lessonOutcomes: _lessonOutcomes,
    // Health trend is also independent of the worker.
    healthTrend: _healthTrend,
  });
}