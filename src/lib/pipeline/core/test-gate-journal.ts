import { readFileSync, existsSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { PROJECT_ROOT } from "./paths";
import { atomicWriteFileSync } from "./atomic-file";

const JOURNAL_DIR = join(PROJECT_ROOT, ".git", "info");
const JOURNAL_PATH = join(JOURNAL_DIR, "test-gate-journal.json");
// Audit 3 (F13): a journal older than this is stale archaeology, not
// crash insurance — recovery clears it WITHOUT restoring (a stale
// "original" could silently revert committed work).
const JOURNAL_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

interface TestGateJournal {
  /** Absolute path of the file whose candidate was about to go live. */
  filePath: string;
  /** The ORIGINAL content, restored on crash recovery. */
  originalCode: string;
  /** The CANDIDATE content that was about to be written. Crash recovery
   *  restores the original ONLY when the disk holds exactly this — if the
   *  disk holds anything else, a later VERIFIED write landed and reverting
   *  would clobber it (adversarial-review fix, 2026-11-17). Optional for
   *  backward compatibility with pre-fix journals; a journal without it is
   *  cleared WITHOUT restoring (fail-safe: never revert what we can't
   *  verify). */
  candidateCode?: string;
  /** ISO timestamp of when the journal was armed. */
  armedAt: string;
}

/** Arm the journal: record the original content BEFORE writing a
 *  candidate to a live file. NOT called by the current test gate — the
 *  sandbox (core/sandbox-test.ts) made live writes unnecessary — but kept
 *  exported for any future verified code path that must write live, and
 *  for tooling/tests of this module. Overwrites any stale journal (a
 *  stale journal means the previous recovery never ran — but recovery is
 *  also invoked at test-gate entry, so this is defense-in-depth).
 *
 *  `candidateCode` is REQUIRED for recovery to ever restore: see the
 *  TestGateJournal interface — recovery only reverts a disk state it can
 *  positively identify as the crashed candidate. */
export function writeTestGateJournal(filePath: string, originalCode: string, candidateCode?: string): void {
  try {
    mkdirSync(JOURNAL_DIR, { recursive: true });
    const entry: TestGateJournal = {
      filePath,
      originalCode,
      candidateCode,
      armedAt: new Date().toISOString(),
    };
    // Atomic write (tmp + rename, 2026-11-25 audit A): the journal IS the
    // crash-recovery contract — a torn journal (process dies mid-write,
    // exactly the crash this file exists to survive) could read as corrupt
    // or truncated. A truncated entry with candidateCode sliced mid-JSON
    // would fail JSON.parse in recoverCrashedTestGate and the recovery
    // would silently do nothing. rename(2) makes the visible file always
    // complete: pre-crash original or fully-armed journal.
    atomicWriteFileSync(JOURNAL_PATH, JSON.stringify(entry));
  } catch {
    // Journaling is best-effort crash insurance. If .git/info is somehow
    // unwritable, the caller's own restore path still functions — failing
    // the whole enhancement here would be worse.
  }
}

/** Clear the journal. Called on every test-gate completion path. */
export function clearTestGateJournal(): void {
  try {
    rmSync(JOURNAL_PATH, { force: true });
  } catch {
    /* nothing to clear / already gone */
  }
}

export interface CrashRecovery {
  recovered: boolean;
  /** True when a journal existed but the disk already matched the
   *  original (crash between journal-arm and candidate-write, or a
   *  restore that won the race with the journal delete). */
  alreadyIntact: boolean;
  filePath?: string;
  armedAt?: string;
  error?: string;
}

/** If a previous test gate crashed mid-run, restore the original content
 *  and clear the journal. Safe to call at any time — a missing journal is
 *  the common case and returns immediately. Synchronous by design: it runs
 *  on the commit path where a half-restored file must never be committed. */
export function recoverCrashedTestGate(): CrashRecovery {
  if (!existsSync(JOURNAL_PATH)) {
    return { recovered: false, alreadyIntact: false };
  }
  try {
    const raw = readFileSync(JOURNAL_PATH, "utf-8");
    const entry = JSON.parse(raw) as TestGateJournal;
    if (!entry.filePath || typeof entry.originalCode !== "string") {
      // Corrupt journal — nothing restorable. Clear it so it can't wedge
      // every future push behind a permanent "recovery failed" state.
      clearTestGateJournal();
      return { recovered: false, alreadyIntact: false, error: "corrupt journal entry — cleared" };
    }
    // ── JOURNAL AGE EXPIRY (audit 3, F13) ───────────────────────────
    // A stale journal whose "original" predates a subsequently COMMITTED
    // file state used to overwrite the live file with the old original on
    // the next push — silently reverting verified, committed work. The
    // journal exists to cover a crash WINDOW (seconds); an entry older
    // than JOURNAL_MAX_AGE_MS is archaeology, not crash insurance — clear
    // it without touching the file.
    const armedAtMs = Date.parse(entry.armedAt);
    if (Number.isFinite(armedAtMs) && Date.now() - armedAtMs > JOURNAL_MAX_AGE_MS) {
      clearTestGateJournal();
      return {
        recovered: false,
        alreadyIntact: false,
        filePath: entry.filePath,
        armedAt: entry.armedAt,
        error: `journal expired (armed ${entry.armedAt} > ${JOURNAL_MAX_AGE_MS / 60000}min ago) — cleared WITHOUT restore; disk state may be legitimately newer`,
      };
    }
    let onDisk = "";
    try {
      onDisk = readFileSync(entry.filePath, "utf-8");
    } catch {
      // The file itself is gone (deleted by some other path). Nothing to
      // restore — clear and report.
      clearTestGateJournal();
      return { recovered: false, alreadyIntact: false, filePath: entry.filePath, error: "target file unreadable" };
    }
    if (onDisk === entry.originalCode) {
      // Disk already holds the original — the candidate never landed (or a
      // restore already ran). Just clear the stale journal.
      clearTestGateJournal();
      return { recovered: false, alreadyIntact: true, filePath: entry.filePath, armedAt: entry.armedAt };
    }
    // ── VERIFIED-RESTORE (adversarial review, 2026-11-17) ─────────────
    // The old behavior restored the original whenever disk != original —
    // treating ANY disk change as a crashed candidate. That was a silent
    // clobber window: a VERIFIED later write (a gated, committed mutation,
    // an operator edit, a chat-task apply) landing inside the 1-hour
    // journal window would be REVERTED to the stale original on the next
    // push, silently destroying verified work. Now the restore fires only
    // when the disk can be POSITIVELY identified as the crashed
    // candidate (disk === candidateCode):
    //   disk === candidateCode → crash stranded the unverified candidate
    //     mid-write → restore the original (the journal's whole purpose).
    //   disk === anything else (or the journal predates candidate
    //     tracking) → we cannot verify what happened → DO NOT TOUCH the
    //     file; clear the journal and report. Fail-safe direction: never
    //     revert content we can't vouch for. In the v2 sandbox world
    //     (no live candidate writes at all), disk != original is always a
    //     legitimate later write, so declining is strictly correct.
    if (
      typeof entry.candidateCode === "string" &&
      entry.candidateCode.length > 0 &&
      onDisk === entry.candidateCode
    ) {
      // Atomic restore (2026-11-25 audit A): a torn bare write here was
      // UNRECOVERABLE — the next recovery pass would see disk matching
      // neither original nor candidate, fall into the "unknown disk state"
      // branch below, clear the journal, and strand a broken source file
      // forever. rename(2) makes the restore all-or-nothing: a crash
      // mid-restore leaves the candidate on disk, the journal armed, and
      // the next pass simply retries.
      atomicWriteFileSync(entry.filePath, entry.originalCode);
      clearTestGateJournal();
      return { recovered: true, alreadyIntact: false, filePath: entry.filePath, armedAt: entry.armedAt };
    }
    // Unknown disk state — a verified write (most likely) or a legacy
    // journal without candidateCode. Clear WITHOUT restoring.
    clearTestGateJournal();
    return {
      recovered: false,
      alreadyIntact: false,
      filePath: entry.filePath,
      armedAt: entry.armedAt,
      error:
        "journal did not match disk state (disk holds a later verified write, or the journal predates candidate tracking) — cleared WITHOUT restore; disk state left untouched",
    };
  } catch {
    // Corrupt/unreadable journal (smoke-test case 4: a torn write). Nothing
    // is restorable from it — but it MUST be cleared, or every future
    // recovery (test-gate entry, runCycle start, every pushCurrentState
    // commit) hits this same dead end forever and the crash window it was
    // guarding reopens for lack of a usable journal. Clear + report.
    clearTestGateJournal();
    return { recovered: false, alreadyIntact: false, error: "journal unreadable/corrupt — cleared" };
  }
}