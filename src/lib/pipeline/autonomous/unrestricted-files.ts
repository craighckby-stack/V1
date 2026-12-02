import { readFileSync } from "fs";
import { atomicWriteFileSync } from "../core/atomic-file";
import { join } from "path";
import { PROJECT_ROOT } from "../core/paths";

const UNRESTRICTED_FILE = PROJECT_ROOT
  ? join(PROJECT_ROOT, ".git/info/loop-unrestricted-files.json")
  : undefined;

export interface UnrestrictedFilesState {
  /** The operator's toggle. true = every path restriction is lifted. */
  enabled: boolean;
  /** ISO timestamp of the last change. */
  at: string;
  /** What made the change (e.g. "operator-enable"). */
  by: string;
  /** Optional operator note — why the restrictions were lifted. */
  reason?: string;
}

/** True when running under a test runner (bun:test / vitest / NODE_ENV).
 * Test runs must NEVER write production intent tiers — same pollution
 * class the freeze tier and the armed tier both refuse. */
function isTestOrigin(): boolean {
  if (
    process.env.BUN_TEST === "1" ||
    process.env.VITEST === "1" ||
    process.env.NODE_ENV === "test"
  ) {
    return true;
  }
  const entry = process.argv[1] ?? "";
  return /\.test\.[cm]?[jt]sx?$/.test(entry);
}

/** Persist the toggle. Never throws — a persistence failure must never
 *  fail the control route that already decided (the file is the restart
 *  tier; the guards re-read it live). Refuses test-origin writes so no
 *  test can flip the production restriction tier. */
export function markUnrestrictedFiles(
  enabled: boolean,
  by: string,
  reason?: string
): void {
  if (!PROJECT_ROOT || !UNRESTRICTED_FILE) {
    console.error(
      "markUnrestrictedFiles: Cannot write unrestricted state because PROJECT_ROOT is undefined. Persistence skipped."
    );
    return;
  }
  if (isTestOrigin()) {
    // Refuse outright — a test writing the production restriction tier
    // is the same pollution class the freeze refuses.
    console.error(
      `markUnrestrictedFiles: refused test-origin write (enabled=${enabled}, by=${by}) — tests must never touch the production restriction tier.`
    );
    return;
  }
  if (typeof enabled !== "boolean") {
    console.error("markUnrestrictedFiles: 'enabled' must be a boolean.");
    return;
  }
  if (typeof by !== "string" || by.trim().length === 0) {
    console.error("markUnrestrictedFiles: 'by' must be a non-empty string.");
    return;
  }

  try {
    const entry: UnrestrictedFilesState = {
      enabled,
      at: new Date().toISOString(),
      by,
      ...(typeof reason === "string" ? { reason: reason.slice(0, 500) } : {}),
    };
    atomicWriteFileSync(UNRESTRICTED_FILE, JSON.stringify(entry, null, 2));
  } catch (error) {
    console.error(
      `markUnrestrictedFiles: Failed to persist unrestricted state (enabled=${enabled}) to ${UNRESTRICTED_FILE}. Context: Persistence failed. Error:`,
      error instanceof Error ? error.message : String(error)
    );
  }
}

/** Read the persisted toggle. null when absent, unreadable, or malformed —
 *  the caller treats null as RESTRICTED (fail-restricted: a bad file must
 *  never silently lift the protection set; the operator re-enables and the
 *  UNRESTRICTED chip's absence on the dashboard makes the loss visible). */
export function readUnrestrictedFilesState(): UnrestrictedFilesState | null {
  if (!PROJECT_ROOT || !UNRESTRICTED_FILE) {
    return null;
  }
  try {
    const raw = readFileSync(UNRESTRICTED_FILE, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "enabled" in parsed &&
      typeof (parsed as { enabled: unknown }).enabled === "boolean" &&
      "at" in parsed &&
      typeof (parsed as { at: unknown }).at === "string" &&
      "by" in parsed &&
      typeof (parsed as { by: unknown }).by === "string"
    ) {
      const p = parsed as { enabled: boolean; at: string; by: string; reason?: unknown };
      return {
        enabled: p.enabled,
        at: p.at,
        by: p.by,
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      };
    }
    console.error(
      "readUnrestrictedFilesState: Invalid unrestricted state format in",
      UNRESTRICTED_FILE,
      "Expected: { enabled: boolean, at: string, by: string }"
    );
    return null;
  } catch {
    // Missing file is the normal "never unrestricted" case — not an error.
    // Parse/IO errors on an EXISTING file also read as restricted
    // (fail-restricted, see docblock); nothing to log loudly about.
    return null;
  }
}

/** Convenience: are ALL path restrictions lifted right now? Live read —
 *  a toggle written by the control route is visible to the next check in
 *  ANY process, mid-cycle included. */
export function isUnrestrictedFilesEnabled(): boolean {
  return readUnrestrictedFilesState()?.enabled === true;
}

/** The one-line notice every surface shows while unrestricted — kept
 *  uniform so the operator always sees the same explanation wherever the
 *  mode is surfaced (loop log, status panel, probe reports). Null when
 *  restricted (callers skip the message entirely). */
export function unrestrictedFilesNotice(): string | null {
  const state = readUnrestrictedFilesState();
  if (!state?.enabled) return null;
  const when = state.at.slice(0, 19).replace("T", " ");
  const why = state.reason ? ` — "${state.reason}"` : "";
  return `UNRESTRICTED FILES active (set ${when} UTC by ${state.by})${why} — every path restriction is lifted: the protected-files set, prefixes, and scaffolding are all in scope. Content gates (evil tokens, secret scan, AST, tests, typecheck, debate) still enforce. Toggle via the [UNRESTRICTED] header button; restore restrictions any time (no PIN — restoring is the safe direction).`;
}