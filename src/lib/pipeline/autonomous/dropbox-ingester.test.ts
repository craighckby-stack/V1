import { describe, test, expect, afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ingestDropbox } from "./dropbox-ingester";

// Hermetic tests (2026-12-30). ingestDropbox takes { dropboxDir, manifestPath }
// so each case controls its own host state in a temp dir. The previous version
// called the real paths and asserted "dropbox/ does not exist" — it only
// passed on machines where the operator's dropbox/ happened to be absent (a
// fresh CI checkout), and failed on any machine with real drops present.

// The project root, derived from this test file's location
// (src/lib/pipeline/autonomous/ → four levels up), NOT process.cwd() —
// manifest keys are PROJECT_ROOT-relative and the test must compute them
// the same way the implementation does regardless of where bun test runs.
const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dropbox-ingest-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("ingestDropbox", () => {
  test("returns zeroed result when Dropbox directory does not exist", async () => {
    const base = tempDir();
    const result = await ingestDropbox({
      dropboxDir: join(base, "missing-dropbox"),
      manifestPath: join(base, "manifest.json"),
    });
    expect(result).toEqual({
      scanned: 0,
      newFiles: 0,
      ingested: 0,
      lessonsDistilled: 0,
      skipped: [],
      errors: [],
    });
  });

  test("returns scanned count when directory exists but contains no files", async () => {
    const base = tempDir();
    const dropboxDir = join(base, "dropbox");
    mkdirSync(dropboxDir);
    const result = await ingestDropbox({
      dropboxDir,
      manifestPath: join(base, "manifest.json"),
    });
    expect(result.scanned).toBe(0);
    expect(result.newFiles).toBe(0);
    expect(result.ingested).toBe(0);
  });

  test("returns zeroed result when all files are unchanged according to manifest", async () => {
    const base = tempDir();
    const systemDir = join(base, "dropbox", "somesystem");
    mkdirSync(systemDir, { recursive: true });
    const file = join(systemDir, "notes.ts");
    const content = "// a dropbox file with enough text to be a lesson candidate\n".repeat(3);
    writeFileSync(file, content);

    // Seed the manifest exactly as a previous ingest would have: the
    // PROJECT_ROOT-relative path as key, the file's sha256 and mtime.
    const rel = relative(PROJECT_ROOT, file);
    const manifestPath = join(base, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        [rel]: {
          hash: createHash("sha256").update(content).digest("hex"),
          mtime: statSync(file).mtimeMs,
          ingestedAt: new Date().toISOString(),
          lessonsDistilled: 1,
        },
      }),
    );

    const result = await ingestDropbox({ dropboxDir: join(base, "dropbox"), manifestPath });
    // The file is seen but the dedupe fast path skips it — nothing ingested,
    // no LLM call, and it is not reported as skipped (it is simply unchanged).
    expect(result.scanned).toBe(1);
    expect(result.newFiles).toBe(0);
    expect(result.ingested).toBe(0);
    expect(result.lessonsDistilled).toBe(0);
    expect(result.skipped).toEqual([]);
  });
});
