/**
 * dropbox-ingester.ts — the loop learns from external systems.
 *
 * WHAT THIS IS
 * ───────────
 * The #8 from the 10/10 list: the "learns from other systems" axis.
 * The operator drops files into `dropbox/<system>/` (e.g.
 * `dropbox/darlek-caan/voice.ts`, `dropbox/darlek-caan/spec.pdf`).
 * This module walks the folder, dedupes by content hash, classifies
 * each leaf (text/PDF/binary), extracts text, and distills CANDIDATE
 * lessons tagged `source: "dropbox"`, `system: "<top-level-folder>"`.
 *
 * THE TRUST MODEL (the candidate → verified → promoted lifecycle)
 * ──────────────────────────────────────────────────────────────
 * Dropbox lessons are NEVER injected as PROCEDURE (permanent
 * operating constraints). They seed as `kind: "judgment"` (scorable),
 * `source: "dropbox"`. The bandit scores them: if a dropbox lesson
 * helps a mutation, its score rises; if it hurts, it falls. The
 * existing `getLessonsForPrompt` injects by score — so a helpful
 * dropbox lesson naturally rises into the prompt, and a harmful one
 * sinks out. This is the same lifecycle as autonomous lessons,
 * except the SOURCE tag makes them auditable + excludable.
 *
 * The autonomous distiller's sourceCount (countPostmortems) already
 * filters to `source: "autonomous"` postmortems — so dropbox lessons
 * never inflate the aggregate distiller input. They ride the bandit,
 * not the distiller.
 *
 * DEDUP (the content-hash manifest)
 * ────────────────────────────────
 * A manifest at `.git/info/loop-dropbox-manifest.json` records every
 * ingested file's sha256 + mtime. On each scan, only files with a
 * NEW or CHANGED hash are ingested; unchanged files are skipped. So
 * the common case (reload, nothing new) is O(new files), not O(total).
 *
 * WHAT GETS EXTRACTED
 * ──────────────────
 * - `.ts`/`.tsx`/`.js`/`.jsx`/`.py`/`.go`/`.rs`/`.java`/`.md`/`.txt`/
 *   `.json`/`.yaml`/`.yml`/`.css`/`.html` — read as UTF-8 text.
 * - `.pdf` — text extraction via `pdftotext` shell-out (if available);
 *   falls back to skipping if pdftotext isn't installed.
 * - binaries (images, archives) — skipped (a future VLM pass could
 *   describe them; not now).
 *
 * THE DISTILL CALL (one LLM pass per new file)
 * ───────────────────────────────────────────
 * The extracted text (capped at 8000 chars) is sent to the LLM with
 * a "distill 1-3 candidate lessons from this" prompt. The LLM returns
 * JSON; each lesson is seeded as a candidate. The call is BUDGET-
 * CAPPED: at most MAX_INGEST_PER_SCAN files per scan (default 3) so a
 * 500-file dropbox doesn't burn the LLM quota in one cycle.
 *
 * PERFORMANCE
 * ───────────
 * Walking + hashing is cheap (fs + crypto). The LLM call is the cost
 * — capped at MAX_INGEST_PER_SCAN. Best-effort: any failure (LLM
 * unavailable, pdftotext missing, unreadable file) skips that file
 * and continues. Never throws into the caller.
 *
 * INTEGRITY: this module is in PROTECTED_FILES so the loop can't
 * rewrite its own ingestion rule or bypass the candidate gate.
 */

import { readFileSync, readdirSync, statSync, existsSync, mkdirSync } from "fs";
import { join, relative, extname, dirname } from "path";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { db } from "@/lib/db";
import { llmComplete } from "../llm/agent-llm";
import { PROJECT_ROOT } from "../core/paths";
import { atomicWriteFileSync } from "../core/atomic-file";

/** The dropbox folder root. The operator creates this and drops
 *  `dropbox/<system>/` subfolders into it. */
const DROPBOX_DIR = join(PROJECT_ROOT, "dropbox");

/** The dedup manifest. Lives in .git/info/ (wipe-proof, never tracked). */
const MANIFEST_PATH = join(PROJECT_ROOT, ".git/info/loop-dropbox-manifest.json");

/** Max files to ingest per scan (budget cap — the LLM call is the cost). */
const MAX_INGEST_PER_SCAN = 3;

/** Max chars of extracted text to send to the LLM per file. */
const MAX_TEXT_CHARS = 8000;

/** Max content length for a seeded lesson. */
const MAX_LESSON_CONTENT_LENGTH = 500;

/** Minimum text length required for a file to be considered for lesson distillation. */
const MIN_LESSON_TEXT_LENGTH = 50;

/** Text extensions we can read as UTF-8. */
const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".swift", ".rb", ".php",
  ".md", ".txt", ".rst",
  ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".css", ".scss", ".html", ".xml", ".svg",
  ".sh", ".bash", ".zsh",
  ".sql",
]);

interface ManifestEntry {
  /** sha256 of the file content — the dedupe key. */
  hash: string;
  /** mtime at last ingest (for the "skip unchanged" fast path). */
  mtime: number;
  /** When this file was last ingested (ISO). */
  ingestedAt: string;
  /** How many candidate lessons were distilled from it. */
  lessonsDistilled: number;
}

interface Manifest {
  [filePath: string]: ManifestEntry;
}

interface IngestResult {
  scanned: number;
  newFiles: number;
  ingested: number;
  lessonsDistilled: number;
  skipped: string[];
  errors: string[];
}

/** Read the dedup manifest. Returns {} if absent/unreadable. */
function readManifest(manifestPath: string = MANIFEST_PATH): Manifest {
  try {
    if (!existsSync(manifestPath)) return {};
    return JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  } catch {
    return {};
  }
}

/** Write the manifest atomically. Best-effort. */
function writeManifest(manifest: Manifest, manifestPath: string = MANIFEST_PATH): void {
  try {
    mkdirSync(dirname(manifestPath), { recursive: true });
    atomicWriteFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  } catch {
    /* best-effort */
  }
}

/** sha256 of a file's content. Returns null on read failure. */
function hashFile(absPath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

/** Walk a directory recursively, returning all file paths (leaves only). */
function walkDir(dir: string, acc: string[] = []): string[] {
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const full = join(dir, entry);
      const _st = statSync(full);
      if (_st.isDirectory()) {
        // Capture the result of the recursive call
        acc = walkDir(full, acc);
      } else if (_st.isFile()) {
        acc.push(full);
      }
    }
  } catch (error) {
    // Log specific error instead of silently swallowing it
    console.error(`Error reading directory ${dir}:`, error);
  }
  return acc;
}

/** Extract text from a file. Returns { text, kind } or null if
 *  unsupported. `.pdf` uses pdftotext; text extensions read UTF-8;
 *  binaries return null. */
function extractText(absPath: string): { text: string; kind: string } | null {
  const ext = extname(absPath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) {
    try {
      const raw = readFileSync(absPath, "utf8");
      return { text: raw.slice(0, MAX_TEXT_CHARS), kind: "text" };
    } catch {
      return null;
    }
  }
  if (ext === ".pdf") {
    // Use pdftotext (poppler-utils) if available. Synchronous shell-out
    // — pdftotext is fast for text extraction. Falls back to null if
    // the binary isn't installed (the file is skipped with a note).
    // audit 2026-12-09: execFileSync instead of a string-interpolated
    // execSync — absPath comes from walking the operator's Dropbox mirror
    // (external-origin filenames), and a filename containing quotes or
    // shell metacharacters used to break out of the quoting or corrupt
    // the command. Argument-array execution removes the shell entirely.
    try {
      const text = execFileSync("pdftotext", [absPath, "-"], {
        maxBuffer: 2 * 1024 * 1024,
        timeout: 10000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"], // was `2>/dev/null` in the shell form
      }).slice(0, MAX_TEXT_CHARS);
      return { text, kind: "pdf" };
    } catch {
      return null;
    }
  }
  return null; // binary or unsupported
}

/** The system tag = the top-level folder name under dropbox/.
 *  `dropbox/darlek-caan/voice.ts` → "darlek-caan". "untitled" if
 *  the file is directly in dropbox/ (no system subfolder). */
function systemTagFor(absPath: string, dropboxDir: string = DROPBOX_DIR): string {
  const rel = relative(dropboxDir, absPath);
  const top = rel.split("/")[0] ?? "";
  return top || "untitled";
}

/** Distill candidate lessons from extracted text via one LLM call.
 *  Returns an array of { content, kind } — the LLM's proposed rules.
 *  Best-effort: returns [] on any LLM failure or unparseable output.
 *
 *  Exported so auto-fork (the curated reference-repo ingester) can
 *  reuse the same distill path with a different source label. The
 *  `sourceLabel` appears in the prompt ("a file from the X system"
 *  vs "a file from the X reference repo") so the LLM knows the
 *  source context, but the distill logic is identical. */
export async function distillCandidateLessons(
  text: string,
  systemTag: string,
  filePath: string,
  sourceLabel = "an external system",
): Promise<Array<{ content: string; kind: string }>> {
  const systemPrompt = `You are distilling CANDIDATE lessons from ${sourceLabel}'s source file. Extract 1-3 general imperative rules that could transfer to OTHER codebases — patterns, conventions, or design principles visible in this code.

Rules for the lessons:
- Phrase each as a one-sentence imperative ("Never...", "Always...", "Prefer...").
- Make it GENERAL (applies across files, not specific to this one).
- Make it ACTIONABLE (a developer could follow it).
- Only extract lessons that are genuinely transferable — skip anything too specific to this file.
- Extract PATTERNS and PRINCIPLES, never code snippets — the goal is transferable rules, not copying.

Source file: ${filePath}
System tag: ${systemTag}

Return JSON: { "lessons": [{ "content": "...", "kind": "judgment" }] }
If the file has no transferable lessons, return { "lessons": [] }.`;

  try {
    const result = await llmComplete({
      systemPrompt,
      userPrompt: `Source text (first ${MAX_TEXT_CHARS} chars):\n\n${text}`,
      temperature: 0.3,
    });
    if (!result.ok) return [];
    // Parse the JSON — the LLM may wrap it in markdown fences.
    const match = result.content.match(/\{[\s\S]*\}/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]) as { lessons?: Array<{ content: string; kind: string }> };
    if (!Array.isArray(parsed.lessons)) return [];
    return parsed.lessons.filter((l) => typeof l.content === "string" && l.content.length > 10).slice(0, 3);
  } catch {
    return [];
  }
}

/** Seed a candidate lesson into the Lesson table. Tagged
 *  `source: <source>`, `system: <tag>`, `kind: "judgment"` (scorable,
 *  never PROCEDURE — the bandit scores it, the operator promotes).
 *  Best-effort: returns null on any DB failure.
 *
 *  Exported so auto-fork reuses the same seed path. The `source` is
 *  "dropbox" or "autofork" — the discriminator the bandit + the
 *  autonomous distiller use to keep external lessons out of the
 *  self-loop's aggregated sourceCount. */
export async function seedCandidateLesson(
  content: string,
  systemTag: string,
  source: "dropbox" | "autofork",
): Promise<string | null> {
  if (!content || content.trim().length === 0) {
    console.error(`Cannot seed candidate lesson: content is empty for source ${source} with system tag ${systemTag}.`);
    return null;
  }
  if (!systemTag || systemTag.trim().length === 0) {
    console.error(`Cannot seed candidate lesson: systemTag is empty for source ${source} with content length ${content.length}.`);
    return null;
  }

  const trimmedContent = content.slice(0, MAX_LESSON_CONTENT_LENGTH);
  if (trimmedContent.length < MIN_LESSON_TEXT_LENGTH) {
    console.error(`Cannot seed candidate lesson: content too short (${trimmedContent.length} chars) for source ${source} with system tag ${systemTag}.`);
    return null;
  }

  try {
    const row = await db.lesson.create({
      data: {
        content: trimmedContent,
        sourceType: source,
        system: systemTag,
        kind: "judgment",
        sourceCount: 1,
      },
    });
    return row.id;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(
      `Database error seeding candidate lesson from source ${source} (Tag: ${systemTag}, ContentLen: ${content.length}). Failed to insert lesson. Check DB connection/schema. Error: ${errorMessage}`,
    );
    return null;
  }
}

/** Scan the dropbox folder for new/changed files and ingest them.
 *  Returns the ingest result. Best-effort: never throws.
 *
 *  This is the main entry point. Called by:
 *    - the curiosity drive (one file per curious cycle, budget-capped)
 *    - the `dropbox` console command (operator-triggered full scan)
 *    - a future pre-flight step (the boot ceremony)
 */
export async function ingestDropbox(
  opts: { dropboxDir?: string; manifestPath?: string } = {},
): Promise<IngestResult> {
  // Dependency injection for the two host paths: production callers use
  // the defaults; tests pass temp paths so they never depend on (or touch)
  // the operator's real dropbox/ folder — the old tests only passed on
  // machines where dropbox/ happened to be absent.
  const dropboxDir = opts.dropboxDir ?? DROPBOX_DIR;
  const manifestPath = opts.manifestPath ?? MANIFEST_PATH;
  const result: IngestResult = {
    scanned: 0,
    newFiles: 0,
    ingested: 0,
    lessonsDistilled: 0,
    skipped: [],
    errors: [],
  };

  if (!existsSync(dropboxDir)) {
    // No dropbox folder — dormant. The operator hasn't dropped anything yet.
    return result;
  }

  const allFiles = walkDir(dropboxDir);
  result.scanned = allFiles.length;
  if (allFiles.length === 0) return result;

  const manifest = readManifest(manifestPath);

  // Find new/changed files (hash differs or mtime changed or not in manifest).
  const toIngest: string[] = [];
  for (const absPath of allFiles) {
    const rel = relative(PROJECT_ROOT, absPath);
    const hash = hashFile(absPath);
    if (!hash) {
      result.skipped.push(`${rel} (unreadable)`);
      continue;
    }
    const st = statSync(absPath);
    const existing = manifest[rel];
    if (existing && existing.hash === hash && existing.mtime === st.mtimeMs) {
      // Unchanged — skip (the dedupe fast path).
      continue;
    }
    toIngest.push(absPath);
    result.newFiles++;
  }

  if (toIngest.length === 0) return result;

  // Budget cap: ingest at most MAX_INGEST_PER_SCAN per scan.
  const ingestBatch = toIngest.slice(0, MAX_INGEST_PER_SCAN);
  if (toIngest.length > MAX_INGEST_PER_SCAN) {
    result.skipped.push(`${toIngest.length - MAX_INGEST_PER_SCAN} file(s) deferred (budget cap — next scan)`);
  }

  for (const absPath of ingestBatch) {
    const rel = relative(PROJECT_ROOT, absPath);
    const systemTag = systemTagFor(absPath, dropboxDir);
    const extracted = extractText(absPath);
    if (!extracted) {
      result.skipped.push(`${rel} (unsupported type or extraction failed)`);
      continue;
    }
    if (extracted.text.trim().length < MIN_LESSON_TEXT_LENGTH) {
      result.skipped.push(`${rel} (too little text)`);
      continue;
    }
    const lessons = await distillCandidateLessons(extracted.text, systemTag, rel);
    let seeded = 0;
    for (const lesson of lessons) {
      const id = await seedCandidateLesson(lesson.content, systemTag, "dropbox");
      if (id) seeded++;
    }
    result.lessonsDistilled += seeded;
    result.ingested++;

    // Update the manifest.
    const hash = hashFile(absPath);
    if (hash) {
      manifest[rel] = {
        hash,
        mtime: statSync(absPath).mtimeMs,
        ingestedAt: new Date().toISOString(),
        lessonsDistilled: seeded,
      };
    }
  }

  writeManifest(manifest, manifestPath);
  return result;
}

/** Get the dropbox status — what's been ingested, what's pending.
 *  For the `dropbox` console command + the /api/dropbox route. */
export async function getDropboxStatus(): Promise<{
  configured: boolean;
  totalFiles: number;
  ingestedFiles: number;
  pendingFiles: number;
  candidateLessons: number;
  bySystem: Array<{ system: string; lessons: number }>;
}> {
  const manifest = readManifest();
  const ingestedFiles = Object.keys(manifest).length;
  
  const fsCheck = existsSync(DROPBOX_DIR) ? Promise.resolve(walkDir(DROPBOX_DIR).length) : Promise.resolve(0);
  
  let candidateLessons = 0;
  const bySystemMap = new Map<string, number>();
  
  try {
    const lessons = await db.lesson.findMany({
      where: { source: "dropbox" },
      select: { system: true, active: true },
    });
    
    for (const l of lessons) {
      const sys = l.system ?? "untitled";
      const isActive = l.active ?? false;
      
      if (isActive) {
        candidateLessons++;
      }
      
      bySystemMap.set(sys, (bySystemMap.get(sys) ?? 0) + 1);
    }
  } catch (error) {
    console.error(`Failed to fetch Dropbox lessons from DB. Status report will be incomplete. Error: ${error instanceof Error ? error.message : String(error)}`);
  }

  const totalFiles = await fsCheck;
  const pendingFiles = Math.max(0, totalFiles - ingestedFiles);

  return {
    configured: existsSync(DROPBOX_DIR),
    totalFiles,
    ingestedFiles,
    pendingFiles,
    candidateLessons,
    bySystem: [...bySystemMap.entries()]
      .map(([system, lessons]) => ({ system, lessons }))
      .sort((a, b) => b.lessons - a.lessons),
  };
}