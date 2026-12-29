/**
 * runtime-stats.ts — durable mirror of the autonomous runtime's LoopStats
 * (operator, 2026-12-29).
 *
 * Why: LoopStats (totalRuns / totalFilesScanned / totalFilesCommitted /
 * lastRunTime) lived only in process memory. Every server restart — deploy,
 * keepalive relaunch, dev-server flap — reset the Loop Control Panel to
 * "Total Cycles 1 · Files Committed 0 · Last Run —" while the durable
 * self-enhance ledger (.git/info/loop-stats.json) kept growing. The
 * operator read that reset surface as "the system is not improving
 * itself": the work was real, the display was amnesiac. A hot-swap
 * snapshot restores stats across an in-process module swap, but nothing
 * covered a plain process restart.
 *
 * Contract: same file tier as crash-budget / armed-state (.git/info),
 * same fail-soft rules — a missing or corrupt file hydrates nothing, and
 * a failed write is logged and never blocks a cycle.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../core/atomic-file";
import { PROJECT_ROOT } from "../core/paths";

const RUNTIME_STATS_FILE = join(PROJECT_ROOT, ".git/info/loop-runtime-stats.json");

export interface DurableLoopStats {
  totalRuns: number;
  totalFilesScanned: number;
  totalFilesCommitted: number;
  lastRunTime: string | null;
}

/** Read the persisted counters. Returns null when absent or unparseable;
 *  individual non-finite / negative fields are dropped so a corrupt file
 *  can never seed NaN into the counters the UI renders. */
export function readRuntimeStats(): Partial<DurableLoopStats> | null {
  try {
    const raw = readFileSync(RUNTIME_STATS_FILE, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const out: Partial<DurableLoopStats> = {};
    for (const key of ["totalRuns", "totalFilesScanned", "totalFilesCommitted"] as const) {
      const v = (parsed as Record<string, unknown>)[key];
      if (
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= 0 &&
        Number.isInteger(v)
      ) {
        out[key] = v;
      } else {
        console.warn(`Invalid value for ${key}: ${v}, expected non-negative integer`);
      }
    }
    const last = (parsed as Record<string, unknown>).lastRunTime;
    if (typeof last === "string" || last === null) out.lastRunTime = last;
    return out;
  } catch {
    return null;
  }
}

/** Persist the counters (atomic replace). Best-effort: a write failure is
 *  logged and swallowed — the loop must never stop over a stats mirror. */
export function writeRuntimeStats(s: DurableLoopStats): void {
  try {
    atomicWriteFileSync(
      RUNTIME_STATS_FILE,
      JSON.stringify(
        {
          totalRuns: s.totalRuns,
          totalFilesScanned: s.totalFilesScanned,
          totalFilesCommitted: s.totalFilesCommitted,
          lastRunTime: s.lastRunTime,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(`Failed to write runtime stats to ${RUNTIME_STATS_FILE}:`, error);
  }
}