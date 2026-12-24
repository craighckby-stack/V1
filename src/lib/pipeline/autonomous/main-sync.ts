/**
 * Auto Main Sync — keep origin/main continuously caught up with the live
 * local main, without operator hand-holding.
 *
 * WHY THIS EXISTS (operator directive 2026-12-12 — the merge-back gap):
 * the controlled reconciliation merged local main into origin/main by hand
 * (commit 09c2c4a60: merge origin/main + ledger snapshot + the diverged
 * amend-twin pair 89addf386/3f582a174 folded back together). Before that,
 * origin/main had drifted from the live system for the same reason audit 4
 * documented: nothing AUTOMATIC ever pushed the seed branch. The loop's
 * per-cycle pushes all target loop-NN branches (branchOverride), so
 * origin/main only moved when an operator pressed [PUSH] — and the
 * gemini-prefetch bot kept committing cache updates straight to origin/main
 * every 2h, guaranteeing periodic divergence (the 2026-12-10 seed-branch
 * rebase-retry in push-target.ts exists for exactly that interleaving).
 *
 * DESIGN — thin scheduler over the existing, battle-tested push machinery:
 * every tick calls pushCurrentState({ stagePaths: [] }) which inherits ALL
 * of the safety architecture for free:
 *   - safe-mode gate (duress circuit breaker) → refuses when raised
 *   - operator mutation freeze → refuses while frozen
 *   - OFFLINE gate (net-status.ts) → commits held locally, push deferred
 *   - pre-push secret-scan gate → scans anything that would commit
 *   - divergence handling (audit 3 redesigned): on non-fast-forward the
 *     seed path rebases --autostash onto origin/main and retries ONCE —
 *     remote commits preserved, local commits replayed, nothing discarded;
 *     a genuine conflict aborts the rebase and records a loud postmortem
 *   - push-failure circuit breaker → persistent divergence escalates to
 *     safe-mode for operator attention (fail-loud, not fail-silent)
 *
 * stagePaths: [] is the key trick (STAGING BOUNDARY, operator directive
 * 2026-12-10): an EMPTY array stages nothing → the commit is skipped → the
 * push rides HEAD. This makes the tick a PURE push — it never sweeps the
 * loop's in-flight dirty bookkeeping (postmortem ledger writes) into an
 * unrelated commit, unlike the legacy `git add -A` path.
 *
 * GUARDS AROUND THE CALL:
 *   - withTreeLock: cross-process mutual exclusion with the loop's
 *     write→commit span and chat-task's applyTaskPlan. The rebase inside
 *     the divergence retry must never race a loop commit mid-flight.
 *   - HEAD-on-main guard: pushes go HEAD:refs/heads/<branch>; if the live
 *     checkout is not on the configured seed branch, the tick refuses —
 *     pushing whatever HEAD happens to be onto main would be a footgun.
 *   - no-op fast path: fetch, then compare rev-list counts both ways; when
 *     already in sync NOTHING is pushed — steady state costs zero
 *     circuit-breaker exposure.
 *   - inFlight + started flags: ticks never overlap; boot is idempotent.
 *   - every tick is fail-closed: any error is logged and swallowed so the
 *     interval can never take the worker down.
 *
 * RUNS IN the loop worker (mini-services/loop-worker, :3004) only — single
 * runner, started at worker boot next to the loop singleton. If the worker
 * is down, the loop is down too (nothing moves local main); the worker's
 * supervisor respawn restores both.
 */

import { execSync } from "child_process";
import { PROJECT_ROOT } from "../core/paths";
import { withTreeLock } from "../core/tree-lock";
import { isSafeMode } from "../core/duress";
import { isMutationFrozen } from "./mutation-freeze";
import { getStoredTargetSync, pushCurrentState } from "./push-target";

/** Steady cadence. Remote-only writers (gemini-prefetch bot) commit every
 * 2h; 15 min bounds worst-case origin/main staleness far below that. */
const SYNC_INTERVAL_MS = 15 * 60_000;
/** Boot delay: let the worker finish hydration (loop singleton, DB, env)
 * before the first tick; also avoids racing the boot-time amend recovery
 * (amendUuidHeadCommit fetches on its own). */
const FIRST_TICK_DELAY_MS = 120_000;
/** Bounded fetch — a hung network must never wedge a tick past ~1 min. */
const FETCH_TIMEOUT_MS = 45_000;
/** Bounded rev-list count — a hung git command must never wedge a tick. */
const REV_COUNT_TIMEOUT_MS = 10_000;

let started = false;
let inFlight = false;

export function startAutoMainSync(): void {
  if (started) return;
  started = true;
  const first = setTimeout(() => { void tick(); }, FIRST_TICK_DELAY_MS);
  first.unref?.();
  const timer = setInterval(() => { void tick(); }, SYNC_INTERVAL_MS);
  timer.unref?.();
  console.log(
    `[MAIN-SYNC] armed — first tick in ${FIRST_TICK_DELAY_MS / 1000}s, then every ${SYNC_INTERVAL_MS / 60000}min ` +
    "(push live HEAD to origin/<seed> via pushCurrentState stagePaths:[] — no-op when already in sync)"
  );
}

function revCount(spec: string): number | null {
  try {
    return parseInt(
      execSync(`git rev-list --count ${spec}`, {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: REV_COUNT_TIMEOUT_MS,
        stdio: "pipe",
      }).trim(),
      10,
    );
  } catch (err) {
    console.warn(`[MAIN-SYNC] rev-list failed for '${spec}': ${err instanceof Error ? err.message : String(err)}`);
    return null; // ref missing (fresh remote) or git wedged — treat as unknown
  }
}

function getHeadBranchSync(): string | null {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: PROJECT_ROOT, encoding: "utf-8", timeout: 5000, stdio: "pipe",
    }).trim();
  } catch (err) {
    console.warn(`[MAIN-SYNC] HEAD branch check failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function isHeadOnTargetBranch(targetBranch: string): boolean {
  const headBranch = getHeadBranchSync();
  if (!headBranch || headBranch !== targetBranch) {
    if (headBranch) {
      console.warn(
        `[MAIN-SYNC] skipped — HEAD is on '${headBranch}', seed branch is '${targetBranch}' ` +
        "(refusing to push a non-seed HEAD onto the seed)"
      );
    }
    return false;
  }
  return true;
}

export function getAutoSyncStatus(): {
  started: boolean;
  inFlight: boolean;
  targetBranch: string | null;
  headBranch: string | null;
} {
  return {
    started,
    inFlight,
    targetBranch: getStoredTargetSync()?.branch ?? null,
    headBranch: getHeadBranchSync(),
  };
}

async function tick(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    // Cheap pre-gates (leaf modules / sync reads) before taking the lock.
    const target = getStoredTargetSync();
    if (!target) return; // no push target configured — nothing to sync toward
    if (isSafeMode()) return; // duress circuit breaker raised — operator must clear
    if (isMutationFrozen()) return; // operator froze the tree — state is part of the freeze

    await withTreeLock(async () => {
      // HEAD-on-main guard: the seed push is HEAD:refs/heads/<branch>. If
      // the live checkout is on some other branch, refusing is the only
      // safe move — an operator mid-inspection must not get their detached
      // HEAD pushed onto main.
      if (!isHeadOnTargetBranch(target.branch)) {
        return;
      }

      // Bounded fetch to refresh remote-tracking refs.
      try {
        execSync("git fetch origin", { cwd: PROJECT_ROOT, timeout: FETCH_TIMEOUT_MS, stdio: "pipe" });
      } catch (err) {
        console.warn(`[MAIN-SYNC] fetch failed: ${err instanceof Error ? err.message : String(err)} — tick skipped, commits ride the next tick`);
        return;
      }

      // No-op fast path: both counters zero means origin and live agree —
      // zero push attempts, zero circuit-breaker exposure in steady state.
      const ahead = revCount(`origin/${target.branch}..HEAD`);
      const behind = revCount(`HEAD..origin/${target.branch}`);
      if (ahead === null || behind === null) return; // can't verify — skip, never guess
      if (ahead === 0 && behind === 0) return;

      // The real work — full gate stack inside push-target.ts. behind>0
      // with ahead==0 ends in a rebase fast-forward (remote changes pulled
      // into local); ahead>0 fast-forwards the remote; both>0 replays
      // local onto remote. A genuine conflict aborts loudly (postmortem +
      // breaker strike) exactly like the manual seed push path.
      const outcome = await pushCurrentState({
        message: `Auto main sync: live HEAD is ${ahead} ahead / ${behind} behind origin/${target.branch}`,
        stagePaths: [],
      });
      if (outcome.pushed) {
        console.log(
          `[MAIN-SYNC] pushed HEAD → origin/${target.branch} (${outcome.commitSha ?? "no-op"}) ` +
          `[${ahead} ahead / ${behind} behind at tick start]`
        );
      } else if (outcome.error) {
        // Includes the OFFLINE-deferred and divergence-refusal shapes —
        // both are designed outcomes with their own loud side channels
        // (net tracker / postmortem + breaker); log one line here.
        console.warn(`[MAIN-SYNC] push did not land: ${outcome.error.slice(0, 300)}`);
      }
    });
  } catch (err) {
    // Lock timeout (loop mid-mutation for >10min is the realistic case) or
    // anything unexpected — swallow: the next tick retries in 15 min.
    console.warn(
      "[MAIN-SYNC] tick failed (suppressed — retries next interval):",
      err instanceof Error ? err.message.slice(0, 300) : String(err)
    );
  } finally {
    inFlight = false;
  }
}