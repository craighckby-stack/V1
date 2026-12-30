// loop-state.ts — durable learning-state export/import

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "../src/lib/pipeline/core/atomic-file";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const LEARNING_TABLES = [
  "Prophecy",
  "SelfPrediction",
  // Postmortem MUST precede MutationCorpus: corpus rows carry a
  // postmortemId FK, and the CI restore path is a FRESH-EMPTY DB where
  // nothing else satisfies that reference (the live shared DB always
  // had the postmortem rows, which is why local imports never saw this).
  // Three consecutive Actions runs (47631832758 → 47996695808, all
  // "restore failed: 1", cyclesAttempted=0) died on exactly this:
  // `Foreign key constraint violated` at the first corpus create.
  // Exporting postmortems does not weaken the markdown tier — the
  // tracked postmortems/ files remain the human-durable copy; the JSON
  // here is the FK-consistent machine tier. Same repo, same scans.
  "Postmortem",
  "MutationCorpus",
  "Lesson",
  "MemoryEntry",
  "SelfModelFile",
  "MetaParam",
  "LoopGoal",
  "ExternalGraft",
] as const;

type TableName = (typeof LEARNING_TABLES)[number];

const PK_FIELD: Record<TableName, string> = {
  Prophecy: "id",
  SelfPrediction: "id",
  Postmortem: "id",
  MutationCorpus: "id",
  Lesson: "id",
  MemoryEntry: "id",
  SelfModelFile: "id",
  MetaParam: "key",
  LoopGoal: "id",
  ExternalGraft: "id",
};

/** FK fields carried by learning-table rows. Each entry names the
 *  table the value references. The import uses this to (a) rely on
 *  LEARNING_TABLES ordering putting referenced tables first, and
 *  (b) NULL the field when the target row genuinely doesn't exist in
 *  the target DB — matching the schema's onDelete: SetNull semantics
 *  instead of failing the whole restore on one dangling reference.
 *  Today the schema's ONLY cross-table FK is MutationCorpus.postmortemId
 *  → Postmortem.id; this map exists so the next FK added to the schema
 *  gets an explicit decision here rather than a silent CI outage. */
const FK_REFERENCES: Partial<Record<TableName, Record<string, { table: TableName }>>> = {
  MutationCorpus: { postmortemId: { table: "Postmortem" } },
};

interface StateManifest {
  version: 1;
  createdAt: string;
  tables: Record<string, { file: string; count: number; sha256: string }>;
}

function reviver(_key: string, value: unknown): unknown {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return new Date(value);
  }
  return value;
}

async function getDb() {
  const { db } = await import("../src/lib/db");
  return db;
}

function stateDir(arg?: string): string {
  return path.resolve(PROJECT_ROOT, arg ?? "loop-state");
}

// audit 2026-12-09: export marker gates the Actions save step — a partial
// export (new db/*.json + old manifest) must never be published to the
// state branch (checksum-mismatch extinction loop). The marker lives next
// to the DB tier in .git/info/ and is only present while the state dir
// holds a fully consistent export set: cmdExport clears it on entry and
// rewrites it only after the manifest lands, so ANY failure (the
// failed-tables early return, a throw, a crash) leaves it deleted.
const EXPORT_MARKER_PATH = path.join(PROJECT_ROOT, ".git", "info", "loop-export-ok.json");

function writeExportMarker(): void {
  atomicWriteFileSync(EXPORT_MARKER_PATH, `${JSON.stringify({ ok: true, at: Date.now() })}\n`);
}

function clearExportMarker(): void {
  try {
    rmSync(EXPORT_MARKER_PATH, { force: true });
  } catch {
    /* best effort — a missing marker is already the safe state */
  }
}

async function cmdExport(destArg?: string): Promise<number> {
  // Marker down first (see the comment at EXPORT_MARKER_PATH): any failure
  // from here on must leave the save-step gate closed.
  clearExportMarker();
  const dest = stateDir(destArg);
  const dbDir = path.join(dest, "db");
  mkdirSync(dbDir, { recursive: true });

  const db = await getDb();
  const summary: Record<string, number> = {};
  const manifestTables: StateManifest["tables"] = {};

  for (const table of LEARNING_TABLES) {
    try {
      const model = (db as unknown as Record<string, { findMany: (args?: Record<string, unknown>) => Promise<unknown[]> }>)[
        table.charAt(0).toLowerCase() + table.slice(1)
      ];
      if (!model) throw new Error(`no Prisma model for ${table}`);

      const caps: Record<string, number> = {
        Prophecy: 1000,
        SelfPrediction: 1000,
        MutationCorpus: 1000,
        SelfModelFile: 500,
        ExternalGraft: 500,
        // Postmortem deliberately UNCAPPED: every exported MutationCorpus
        // row's postmortemId must resolve on the CI fresh DB, so the
        // referenced table can never travel smaller than the corpus that
        // points into it. Observed size 394 rows / ~340KB JSON — no cap
        // pressure for years at the current postmortem rate.
      };
      const cap = caps[table];
      let rows: unknown[];

      if (cap) {
        try {
          rows = await model.findMany({ orderBy: { createdAt: "desc" }, take: cap });
        } catch {
          try {
            rows = await model.findMany({ orderBy: { id: "desc" }, take: cap });
          } catch {
            rows = await model.findMany();
          }
        }
      } else {
        rows = await model.findMany();
      }

      if (!Array.isArray(rows)) throw new Error("findMany did not return an array");

      const file = `${table}.json`;
      const jsonPath = path.join(dbDir, file);
      const content = JSON.stringify(rows, null, 2) + "\n";
      atomicWriteFileSync(jsonPath, content);

      manifestTables[table] = {
        file,
        count: rows.length,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
      summary[table] = rows.length;
      console.log(`[loop-state] exported ${table}: ${rows.length} rows${cap ? ` (cap ${cap})` : ""}`);
    } catch (err) {
      console.error(`[loop-state] export ${table} FAILED:`, err instanceof Error ? err.message : err);
      summary[table] = -1;
    }
  }

  await db.$disconnect();
  const failedTables = Object.entries(summary).filter(([, count]) => count === -1);
  if (failedTables.length > 0) {
    console.error(`[loop-state] export FAILED for: ${failedTables.map(([table]) => table).join(", ")} — refusing success`);
    return 1;
  }

  const manifest: StateManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    tables: manifestTables,
  };
  atomicWriteFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  // Fully successful export (manifest written; each table file's sha256 in
  // the manifest is computed from the exact bytes just written) — reopen
  // the save-step gate.
  writeExportMarker();
  return 0;
}

async function cmdImport(srcArg?: string): Promise<number> {
  const src = stateDir(srcArg);
  const dbDir = path.join(src, "db");

  if (!existsSync(dbDir)) {
    console.log(`[loop-state] no state directory at ${src} — fresh start (all tables empty)`);
    return 0;
  }

  const prepared: Array<{ table: TableName; pkField: string; rows: Record<string, unknown>[] }> = [];
  const manifestPath = path.join(src, "manifest.json");
  let manifest: StateManifest | null = null;

  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as StateManifest;
      if (parsed.version !== 1 || !parsed.tables || typeof parsed.tables !== "object") {
        throw new Error("unsupported or malformed manifest");
      }
      manifest = parsed;
    } catch (err) {
      console.error(`[loop-state] import manifest FAILED:`, err instanceof Error ? err.message : err);
      return 1;
    }
  }

  // Validate all snapshot files before opening the write transaction.
  for (const table of LEARNING_TABLES) {
    const entry = manifest?.tables[table];
    const file = manifest ? entry?.file : `${table}.json`;

    // ABSENT-TABLE tolerance (2026-12-08): a snapshot written before a
    // table joined the export set (Postmortem is the first case — the
    // branch's manifest predates it) carries no entry for it. Absence is
    // legitimate versioning, not corruption: import 0 rows and move on.
    // Everything that IS present still gets the full strict validation
    // below (checksum, row count, PK) — and a manifest entry whose FILE
    // is missing still hard-fails, so deletion-corruption stays loud.
    if (manifest && !entry) {
      console.log(`[loop-state] import: ${table} absent from snapshot manifest — 0 rows`);
      continue;
    }
    if (!file || file !== `${table}.json`) {
      console.error(`[loop-state] import missing or invalid manifest entry: ${table}`);
      return 1;
    }
    if (manifest && (!Number.isSafeInteger(entry?.count) || entry!.count < 0 || !/^[a-f0-9]{64}$/.test(entry!.sha256))) {
      console.error(`[loop-state] import invalid manifest metadata for ${table}`);
      return 1;
    }

    const jsonPath = path.join(dbDir, file);
    if (!existsSync(jsonPath)) {
      if (manifest) {
        console.error(`[loop-state] import missing table file: ${file} (manifest lists it — possible snapshot corruption)`);
        return 1;
      }
      console.log(`[loop-state] import: ${file} absent from legacy snapshot — 0 rows`);
      continue;
    }

    try {
      const content = readFileSync(jsonPath, "utf8");
      if (manifest) {
        const actual = createHash("sha256").update(content).digest("hex");
        if (entry!.sha256 !== actual) throw new Error(`checksum mismatch for ${file}`);
      }

      const parsed: unknown = JSON.parse(content, reviver);
      if (!Array.isArray(parsed)) throw new Error(`${file} is not a JSON array`);
      if (manifest && entry!.count !== parsed.length) {
        throw new Error(`row-count mismatch for ${file}: expected ${entry!.count}, got ${parsed.length}`);
      }

      const rows: Record<string, unknown>[] = [];
      for (const row of parsed as unknown[]) {
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`${file} contains a malformed row`);
        const record = row as Record<string, unknown>;
        const pkValue = record[PK_FIELD[table]];
        if (typeof pkValue !== "string" && typeof pkValue !== "number") {
          throw new Error(`${file} contains a row without primary key ${PK_FIELD[table]}`);
        }
        rows.push(record);
      }
      prepared.push({ table, pkField: PK_FIELD[table], rows });
    } catch (err) {
      console.error(`[loop-state] import preflight FAILED for ${table}:`, err instanceof Error ? err.message : err);
      return 1;
    }
  }

  const db = await getDb();
  // IDENTITY (operator, 2026-12-06): tables carrying a natural unique key
  // BESIDES the cuid id. The worker mini-service and the batch runner now
  // share one SQLite file, so the live DB is never fresh-empty: after a
  // worker respawn it re-creates rows (new cuids) for the same natural keys.
  // The old id-keyed upsert turned every overlapping row into an INSERT and
  // died on the unique constraint — the observed "restore failed: 1" with
  // cyclesAttempted=0. The restore is therefore a GAP-FILL MERGE: skip any
  // row already present under ANY identity key, insert the rest. On a
  // genuinely fresh-empty DB (the CI path this script was built for) nothing
  // exists yet, so the behavior is identical to the old full upsert — and
  // live rows written after the export are never clobbered by older
  // snapshot data.
  // Natural unique keys BESIDES the cuid id — single fields and compound
  // keys alike. Postmortem's @@unique([targetRepo, branch, filePath]) is
  // the compound case: the runner and the sandbox both record a scar for
  // the same repo/branch/file with different cuids, so an id-only identity
  // check inserts a duplicate and dies on the constraint. First observed
  // when scripts/loop-state-sync.ts imported the runner snapshot into the
  // populated sandbox DB — the CI fresh-empty path never overlaps rows.
  const ALT_UNIQUE: Partial<Record<TableName, readonly string[] | string>> = {
    SelfModelFile: "filePath",
    LoopGoal: "text",
    Postmortem: ["targetRepo", "branch", "filePath"],
  };
  let skipped = 0;
  let fkNulled = 0;
  try {
    await db.$transaction(async (tx: unknown) => {
      const models = tx as unknown as Record<string, {
        findFirst: (args: { where: Record<string, unknown> }) => Promise<unknown>;
        create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
      }>;
      for (const snapshot of prepared) {
        const model = models[snapshot.table.charAt(0).toLowerCase() + snapshot.table.slice(1)];
        if (!model) throw new Error(`no Prisma model for ${snapshot.table}`);
        for (const row of snapshot.rows) {
          // FK fallback (see FK_REFERENCES): LEARNING_TABLES ordering puts
          // referenced tables first, so an in-snapshot reference resolves
          // by the time its dependent row is reached. This fallback only
          // fires when the target genuinely doesn't exist in the target DB
          // (pruned postmortem in the source, a table capped below its
          // dependents, or a legacy snapshot) — NULL it, matching the
          // schema's onDelete: SetNull, instead of failing the whole
          // restore on one dangling reference.
          const fks = FK_REFERENCES[snapshot.table];
          if (fks) {
            for (const [field, ref] of Object.entries(fks)) {
              const fkVal = row[field];
              if (fkVal === undefined || fkVal === null) continue;
              const targetModel = models[ref.table.charAt(0).toLowerCase() + ref.table.slice(1)];
              if (!targetModel) continue;
              const targetExists = await targetModel.findFirst({ where: { id: fkVal } });
              if (!targetExists) {
                row[field] = null;
                fkNulled++;
              }
            }
          }
          const pkValue = row[snapshot.pkField];
          const identityKeys: Record<string, unknown>[] = [{ [snapshot.pkField]: pkValue }];
          const alt = ALT_UNIQUE[snapshot.table];
          if (alt) {
            const fields = typeof alt === "string" ? [alt] : alt;
            const compound: Record<string, unknown> = {};
            let complete = true;
            for (const field of fields) {
              if (row[field] === undefined || row[field] === null) {
                complete = false;
                break;
              }
              compound[field] = row[field];
            }
            if (complete) identityKeys.push(compound);
          }
          let exists = false;
          for (const where of identityKeys) {
            if (await model.findFirst({ where })) { exists = true; break; }
          }
          if (exists) { skipped++; continue; }
          await model.create({ data: row });
        }
      }
    }, { maxWait: 10_000, timeout: 300_000 });
  } catch (err) {
    console.error(`[loop-state] transaction import FAILED:`, err instanceof Error ? err.message : err);
    return 1;
  } finally {
    await db.$disconnect();
  }

  const total = prepared.reduce((n, item) => n + item.rows.length, 0);
  console.log(`[loop-state] import complete: ${total - skipped} rows committed, ${skipped} skipped (already present), ${fkNulled} dangling FK(s) nulled — atomically`);
  return 0;
}

async function cmdStatus(dirArg?: string): Promise<number> {
  const dir = stateDir(dirArg);
  const dbDir = path.join(dir, "db");
  console.log(`state dir: ${dir}`);
  console.log(`  db/ exists: ${existsSync(dbDir)}`);

  if (existsSync(dbDir)) {
    for (const file of readdirSync(dbDir).sort()) {
      const filePath = path.join(dbDir, file);
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        console.log(`    ${file}: ${Array.isArray(parsed) ? parsed.length : "(not an array)"} rows`);
      } catch {
        console.log(`    ${file}: (parse error)`);
      }
    }
  }

  const manifest = path.join(dir, "manifest.json");
  console.log(`  manifest.json: ${existsSync(manifest) ? "present" : "absent (legacy snapshot)"}`);

  const heartbeat = path.join(dir, "last-run.json");
  console.log(`  last-run.json: ${existsSync(heartbeat) ? "present" : "absent (no batch has run yet)"}`);
  return 0;
}

async function cmdRecordRun(): Promise<number> {
  const flags: Record<string, string> = {};
  const argvRest = process.argv.slice(3);
  for (let i = 0; i < argvRest.length; i++) {
    const arg = argvRest[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argvRest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[arg.slice(2)] = next;
        i++;
      } else {
        flags[arg.slice(2)] = "";
      }
    }
  }

  const ok = flags.ok === "true";
  const attempted = parseInt(flags.cycles?.split("/")[0] ?? "0", 10) || 0;
  const completed = parseInt(flags.cycles?.split("/")[1] ?? "0", 10) || 0;
  const error = (flags.error ?? "").slice(0, 300);
  const db = await getDb();

  try {
    const metaParam = (db as unknown as {
      metaParam: {
        findUnique: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
        upsert: (args: unknown) => Promise<unknown>;
      };
    }).metaParam;

    const existing = await metaParam.findUnique({ where: { key: "loop.runStreak" } });
    let consecutiveFailures = 0;
    let consecutiveSuccesses = 0;
    if (existing) {
      try {
        const parsed = JSON.parse(existing.value) as { consecutiveFailures?: number; consecutiveSuccesses?: number };
        consecutiveFailures = Number.isFinite(parsed.consecutiveFailures) ? parsed.consecutiveFailures ?? 0 : 0;
        consecutiveSuccesses = Number.isFinite(parsed.consecutiveSuccesses) ? parsed.consecutiveSuccesses ?? 0 : 0;
      } catch {
        consecutiveFailures = 0;
        consecutiveSuccesses = 0;
      }
    }

    if (ok) {
      consecutiveSuccesses++;
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
      consecutiveSuccesses = 0;
    }

    const streakValue = JSON.stringify({
      consecutiveFailures,
      consecutiveSuccesses,
      lastOk: ok,
      lastRunAt: new Date().toISOString(),
      lastCyclesAttempted: attempted,
      lastCyclesCompleted: completed,
      lastError: error || null,
    });

    await metaParam.upsert({
      where: { key: "loop.runStreak" },
      create: { key: "loop.runStreak", value: streakValue, valueType: "string", provenance: "meta-tuned" },
      update: { value: streakValue },
    });

    const clamps = { seed: 0.4, min: 0.2, max: 1.4, step: 0.15 };
    const currentRow = await metaParam.findUnique({ where: { key: "IDEA_TEMPERATURE" } });
    let current = clamps.seed;
    if (currentRow) {
      const parsed = parseFloat(currentRow.value);
      if (Number.isFinite(parsed)) current = parsed;
    }

    let next = current;
    if (consecutiveFailures >= 3) next = Math.min(clamps.max, current + clamps.step);
    // audit 2026-12-09: floor at clamps.min, not clamps.seed — `min` was
    // defined but never used, and with seed as the floor a temperature
    // already at seed could never cool at all. Evident intent is an
    // adaptation range [min, max] with seed only as the starting value:
    // failures heat toward max, successes cool toward min.
    else if (consecutiveSuccesses >= 1) next = Math.max(clamps.min, current - clamps.step);

    if (Math.abs(next - current) >= 1e-9) {
      await metaParam.upsert({
        where: { key: "IDEA_TEMPERATURE" },
        create: { key: "IDEA_TEMPERATURE", value: String(next), valueType: "float", provenance: "meta-tuned" },
        update: { value: String(next) },
      });
    }

    console.log(`[loop-state] record-run: ok=${ok} streak F=${consecutiveFailures}/S=${consecutiveSuccesses}, IDEA_TEMPERATURE=${next.toFixed(2)}`);
    return 0;
  } catch (err) {
    console.error(`[loop-state] record-run FAILED (non-fatal):`, err instanceof Error ? err.message : err);
    return 0;
  } finally {
    await db.$disconnect();
  }
}

const command = process.argv[2];
const arg = process.argv[3];
const exit = await (async () => {
  switch (command) {
    case "export": return cmdExport(arg);
    case "import": return cmdImport(arg);
    case "status": return cmdStatus(arg);
    case "record-run": return cmdRecordRun();
    default:
      console.error("usage: bun scripts/loop-state.ts <export|import|status|record-run> [state-dir]");
      return 64;
  }
})();
process.exit(exit);
