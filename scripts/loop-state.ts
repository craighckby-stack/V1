/**
 * loop-state.ts — durable learning-state export/import for local and GitHub Actions runs.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "../src/lib/pipeline/core/atomic-file";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const LEARNING_TABLES = [
  "Prophecy",
  "SelfPrediction",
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
  MutationCorpus: "id",
  Lesson: "id",
  MemoryEntry: "id",
  SelfModelFile: "id",
  MetaParam: "key",
  LoopGoal: "id",
  ExternalGraft: "id",
};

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

async function cmdExport(destArg?: string): Promise<number> {
  const dest = stateDir(destArg);
  const dbDir = path.join(dest, "db");
  mkdirSync(dbDir, { recursive: true });

  const db = await getDb();
  const summary: Record<string, number> = {};

  for (const table of LEARNING_TABLES) {
    try {
      const model = (db as unknown as Record<string, { findMany: (args?: Record<string, unknown>) => Promise<unknown[]> }>)[
        table.charAt(0).toLowerCase() + table.slice(1)
      ];
      if (!model) {
        console.error(`[loop-state] no Prisma model for ${table} — skipping`);
        summary[table] = -1;
        continue;
      }

      const EXPORT_ROW_CAPS: Record<string, number> = {
        Prophecy: 1000,
        SelfPrediction: 1000,
        MutationCorpus: 1000,
        SelfModelFile: 500,
        ExternalGraft: 500,
      };
      const cap = EXPORT_ROW_CAPS[table];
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
      const jsonPath = path.join(dbDir, `${table}.json`);
      atomicWriteFileSync(jsonPath, JSON.stringify(rows, null, 2) + "\n");
      summary[table] = rows.length;
      console.log(`[loop-state] exported ${table}: ${rows.length} rows → ${path.relative(PROJECT_ROOT, jsonPath)}${cap ? ` (cap ${cap})` : ""}`);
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
  return 0;
}

async function cmdImport(srcArg?: string): Promise<number> {
  const src = stateDir(srcArg);
  const dbDir = path.join(src, "db");

  if (!existsSync(dbDir)) {
    console.log(`[loop-state] no state directory at ${src} — fresh start (all tables empty)`);
    return 0;
  }

  const db = await getDb();
  const failedTables: string[] = [];
  let malformedRows = 0;

  for (const table of LEARNING_TABLES) {
    const jsonPath = path.join(dbDir, `${table}.json`);
    if (!existsSync(jsonPath)) {
      console.log(`[loop-state] ${table}: no export file — skipping`);
      continue;
    }

    try {
      const raw = readFileSync(jsonPath, "utf8");
      const parsed = JSON.parse(raw, reviver);
      if (!Array.isArray(parsed)) {
        throw new Error(`${table}.json is not a JSON array`);
      }

      const pkField = PK_FIELD[table];
      const model = (db as unknown as Record<string, {
        upsert: (args: { where: Record<string, unknown>; create: Record<string, unknown>; update: Record<string, unknown> }) => Promise<unknown>;
      }>)[table.charAt(0).toLowerCase() + table.slice(1)];

      if (!model) throw new Error(`no Prisma model for ${table}`);

      let imported = 0;
      let skipped = 0;
      for (const row of parsed as unknown[]) {
        if (!row || typeof row !== "object") {
          skipped++;
          malformedRows++;
          continue;
        }
        const record = row as Record<string, unknown>;
        const pkValue = record[pkField];
        if (typeof pkValue !== "string" && typeof pkValue !== "number") {
          skipped++;
          malformedRows++;
          continue;
        }
        await model.upsert({
          where: { [pkField]: pkValue },
          create: record,
          update: record,
        });
        imported++;
      }

      console.log(`[loop-state] imported ${table} (pk=${pkField}): ${imported} upserted, ${skipped} skipped`);
    } catch (err) {
      failedTables.push(table);
      console.error(`[loop-state] import ${table} FAILED:`, err instanceof Error ? err.message : err);
    }
  }

  await db.$disconnect();

  if (failedTables.length > 0) {
    console.error(`[loop-state] import FAILED for: ${failedTables.join(", ")} — refusing success`);
    return 1;
  }
  if (malformedRows > 0) {
    console.error(`[loop-state] import rejected ${malformedRows} malformed row(s) — refusing success`);
    return 1;
  }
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

  const heartbeat = path.join(dir, "last-run.json");
  if (existsSync(heartbeat)) {
    console.log(`  last-run.json: ${readFileSync(heartbeat, "utf8").slice(0, 200)}...`);
  } else {
    console.log("  last-run.json: absent (no batch has run yet)");
  }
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
    const existing = await (db as unknown as {
      metaParam: { findUnique: (args: { where: { key: string } }) => Promise<{ value: string } | null> };
    }).metaParam.findUnique({ where: { key: "loop.runStreak" } });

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

    const value = JSON.stringify({
      consecutiveFailures,
      consecutiveSuccesses,
      lastOk: ok,
      lastRunAt: new Date().toISOString(),
      lastCyclesAttempted: attempted,
      lastCyclesCompleted: completed,
      lastError: error || null,
    });

    await (db as unknown as { metaParam: { upsert: (args: unknown) => Promise<unknown> } }).metaParam.upsert({
      where: { key: "loop.runStreak" },
      create: { key: "loop.runStreak", value, valueType: "string", provenance: "meta-tuned" },
      update: { value },
    });

    const clamps = { seed: 0.4, min: 0.2, max: 1.4, step: 0.15 };
    const curRow = await (db as unknown as {
      metaParam: { findUnique: (args: { where: { key: string } }) => Promise<{ value: string } | null> };
    }).metaParam.findUnique({ where: { key: "IDEA_TEMPERATURE" } });

    let current = clamps.seed;
    if (curRow) {
      const parsed = parseFloat(curRow.value);
      if (Number.isFinite(parsed)) current = parsed;
    }

    let next = current;
    if (consecutiveFailures >= 3) next = Math.min(clamps.max, current + clamps.step);
    else if (consecutiveSuccesses >= 1) next = Math.max(clamps.seed, current - clamps.step);

    if (Math.abs(next - current) >= 1e-9) {
      await (db as unknown as { metaParam: { upsert: (args: unknown) => Promise<unknown> } }).metaParam.upsert({
        where: { key: "IDEA_TEMPERATURE" },
        create: { key: "IDEA_TEMPERATURE", value: String(next), valueType: "float", provenance: "meta-tuned" },
        update: { value: String(next) },
      });
    }

    console.log(`[loop-state] record-run: ok=${ok} streak F=${consecutiveFailures}/S=${consecutiveSuccesses}, IDEA_TEMPERATURE=${next.toFixed(2)} `);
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
