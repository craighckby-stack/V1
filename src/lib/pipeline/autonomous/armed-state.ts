import { readFileSync, mkdirSync } from "fs";
import { atomicWriteFileSync } from "../core/atomic-file";
import { join } from "path";
import { PROJECT_ROOT } from "../core/paths";

const ARMED_STATE_FILE = join(PROJECT_ROOT, ".git/info/loop-armed-state.json");
const ARMED_STATE_DIR = join(PROJECT_ROOT, ".git/info");
const VALID_BY_VALUES = ["operator-start", "operator-stop", "config-patch"];
const ISO8601_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export interface ArmedState {
  /** The operator's intent. true = armed (auto-run when quota allows). */
  armed: boolean;
  /** ISO timestamp of the last change — for the boot log line. */
  at: string;
  /** What made the change ("operator-start" | "operator-stop" | "config-patch"). */
  by: string;
}

/** True when running under any test runner. Env signals cover vitest
 *  and `bun test <file>` (NODE_ENV=test); the argv shape covers Bun
 *  1.3.14's no-args `bun test` mode, which sets NODE_ENV=development
 *  (same as the dev server) and rewrites process.argv[1] to the
 *  *.test.* entry file — the only reliable marker for that mode. */
function isTestOrigin(): boolean {
  if (process.env.NODE_ENV === "test") {
    return true;
  }
  const entry = process.argv[1] ?? "";
  return /\.test\.[cm]?[jt]sx?$/.test(entry);
}

/** Persist the armed intent. Never throws — a persistence failure must
 *  never fail a start/stop that already succeeded in memory (the in-memory
 *  flag remains the live source; the disk file is the restart tier). */
export function markArmed(armed: boolean, by: string): void {
  // TEST-ORIGIN GUARD (operator, 2026-11-24 — re-armed after live
  // corruption): the original guard checked only BUN_TEST/VITEST, but
  // this Bun version (1.3.14) sets NEITHER — and critically, `bun test`
  // with NO file arguments (exactly how the health monitor invokes it)
  // sets NODE_ENV=development, same as the dev server, so env alone
  // cannot detect it (verified empirically — this hole re-corrupted
  // the production tier every 15 minutes). The reliable structural
  // signal: `bun test` in BOTH arg modes rewrites process.argv[1] to
  // the *.test.* file being executed; plain scripts and the Next.js
  // server never have a .test.* entry file.
  if (isTestOrigin()) {
    console.error(
      `markArmed: refused test-origin write (armed=${armed}, by=${by}) — tests must never write the production armed tier.`
    );
    return;
  }
  // Validate the 'by' parameter to ensure only valid values are persisted
  if (!VALID_BY_VALUES.includes(by)) {
    console.error(`markArmed: Invalid 'by' value "${by}". Must be one of: ${VALID_BY_VALUES.join(", ")}`);
    return;
  }

  try {
    const entry: ArmedState = { armed, at: new Date().toISOString(), by };
    // Ensure directory exists before attempting to write. recursive: true handles existence check internally.
    mkdirSync(ARMED_STATE_DIR, { recursive: true });
    atomicWriteFileSync(ARMED_STATE_FILE, JSON.stringify(entry, null, 2));
  } catch (error) {
    // Log the error for debugging but don't throw to maintain the contract
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`markArmed: Failed to persist armed state to ${ARMED_STATE_FILE} (by: ${by}, armed: ${armed}). Check file system permissions or directory creation failure. Error: ${errorMessage}`);
  }
}

/**
 * Validates if the parsed object conforms to the ArmedState structure and constraints.
 * @param state The partially parsed state object.
 * @returns True if valid, false otherwise.
 */
function isStateValid(state: Partial<ArmedState>): boolean {
  return (
    typeof state.armed === "boolean" &&
    typeof state.at === "string" &&
    typeof state.by === "string" &&
    VALID_BY_VALUES.includes(state.by) && // Enforce documented valid sources for 'by'
    ISO8601_REGEX.test(state.at)
  );
}

/** Read the persisted intent. null when absent, unreadable, or torn —
 *  the caller treats null as "not armed" (fail-closed: a missing file
 *  must never fabricate an armed state). A MALFORMED file (bad JSON,
 *  missing `armed` boolean) is ALSO null — never fabricate armed from
 *  a bad read. This is the dual-layer fail-closed contract: the boot
 *  auto-arm only proceeds when the disk EXPLICITLY says armed:true. */
export function readArmedState(): ArmedState | null {
  try {
    const raw = readFileSync(ARMED_STATE_FILE, "utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (jsonError) {
      console.error(`readArmedState: Failed to parse armed state JSON from ${ARMED_STATE_FILE}. File content is invalid JSON. Error: ${jsonError instanceof Error ? jsonError.message : String(jsonError)}`);
      return null;
    }

    if (typeof parsed !== "object" || parsed === null) {
      console.error(`readArmedState: Armed state file ${ARMED_STATE_FILE} is malformed - root element is not an object.`);
      return null;
    }

    const state = parsed as Partial<ArmedState>;

    // Validate that parsed matches ArmedState structure and data integrity
    if (!isStateValid(state)) {
      console.error(`readArmedState: Armed state file ${ARMED_STATE_FILE} is malformed - missing required fields, invalid structure, or invalid 'by' value (${state.by}).`);
      return null;
    }

    return state as ArmedState;
  } catch (error) {
    // Catch I/O errors (including ENOENT if file doesn't exist)
    const errorMessage = error instanceof Error ? error.message : String(error);
    // If the error is 'file not found', we treat it as absent (null), which is the fail-closed contract.
    if (errorMessage.includes("ENOENT")) {
        return null; // File absent, fail-closed contract met.
    }
    // For all other I/O errors (permissions, disk failure), log with context but maintain fail-closed contract.
    console.error(`readArmedState: Failed to read armed state from ${ARMED_STATE_FILE} due to I/O error (not 'file not found'). Check file permissions or disk integrity. Error: ${errorMessage}`);
    return null;
  }
}

/** Checks the current armed state directly, returning false if the state is absent or malformed (fail-closed). */
export function isArmed(): boolean {
  const state = readArmedState();
  return state?.armed ?? false;
}

/**
 * Retrieves the current armed state along with metadata for diagnostics.
 * Returns null if the state is absent or malformed (fail-closed).
 * @returns An object containing the state and diagnostic info, or null.
 */
export function getArmedStateInfo(): { state: ArmedState | null; armed: boolean; lastChangeAt: string | null; changedBy: string | null } {
    const state = readArmedState();
    const armed = state?.armed ?? false;
    const lastChangeAt = state?.at ?? null;
    const changedBy = state?.by ?? null;

    return { state, armed, lastChangeAt, changedBy };
}