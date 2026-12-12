/**
 * Read-only state probe (operator evidence instrument): DB health, backup
 * tier parity, Prophecy status breakdown. No writes to production state.
 * Usage: bun scripts/state-probe.ts
 */
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// audit 2026-12-09: derive the root from this script's location (same
// pattern as loop-state.ts) — the hardcoded /home/z/my-project paths broke
// on any checkout that lives somewhere else.
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CURRENT = path.join(PROJECT_ROOT, "db", "custom.db");
const TIER_A = path.join(PROJECT_ROOT, ".git", "info", "loop-db-backup", "custom.db");
const TIER_B = path.join(PROJECT_ROOT, ".git", "info", "loop-db-backup", "custom.prev.db");

function probe(dbPath: string, label: string) {
  try {
    const db = new Database(dbPath, { readonly: true });
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    console.log(`\n=== ${label} (${dbPath}) ===`);
    for (const t of tables) {
      try {
        const n = (db.query(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n;
        const newest = (() => {
          try {
            const cols = db
              .query(`PRAGMA table_info("${t}")`)
              .all() as { name: string }[];
            const timeCol = cols.find(
              (c) => ["createdAt", "created_at", "at", "timestamp", "ts"].includes(c.name)
            )?.name;
            if (!timeCol) return "";
            const row = db
              .query(`SELECT "${timeCol}" AS v FROM "${t}" ORDER BY "${timeCol}" DESC LIMIT 1`)
              .get() as { v: unknown } | null;
            
            if (!row) return ""; // Handle case where table is empty
            
            return ` | newest ${timeCol}=${String(row.v).slice(0, 30)}`;
          } catch (e) {
            if (e instanceof Error) {
                // Log specific error context if possible, otherwise suppress as per original logic
            }
            return "";
          }
        })();
        console.log(`  ${t}: ${n} rows${newest}`);
      } catch (e) {
        if (e instanceof Error) {
            console.log(`  ${t}: ERR during count/timestamp retrieval: ${e.message}`);
        } else {
            console.log(`  ${t}: ERR during count/timestamp retrieval: ${String(e)}`);
        }
      }
    }
    // audit 2026-12-09: bun:sqlite shapes the row as { integrity_check: "ok" };
    // the old `integrity?.ok` read a field that never exists, so a corrupt DB
    // printed "n/a" and looked healthy.
    const integrity = db.query("PRAGMA integrity_check").get() as { integrity_check?: string } | null;
    console.log(`  integrity: ${integrity?.integrity_check ?? "n/a"}`);
    db.close();
  } catch (e) {
    if (e instanceof Error) {
        console.log(`\n=== ${label} === FAILED: ${e.message}`);
    } else {
        console.log(`\n=== ${label} === FAILED: ${String(e)}`);
    }
  }
}

probe(CURRENT, "LIVE db/custom.db");
probe(TIER_A, "TIER custom.db (newest)");
probe(TIER_B, "TIER custom.prev.db (previous)");

try {
  const db = new Database(CURRENT, { readonly: true });
  const rows = db.query("SELECT status, COUNT(*) AS n FROM Prophecy GROUP BY status").all() as {
    status: string;
    n: number;
  }[];
  console.log("\n=== Prophecy status (live) ===");
  for (const r of rows) console.log(`  ${r.status}: ${r.n}`);
  const newest = db
    .query("SELECT createdAt FROM Prophecy ORDER BY createdAt DESC LIMIT 1")
    .get() as { createdAt: string } | null;
  console.log(`  newest prophecy createdAt: ${newest?.createdAt ?? "none"}`);
  db.close();
} catch (e) {
  if (e instanceof Error) {
    console.log(`Prophecy breakdown failed: ${e.message}`);
  } else {
    console.log(`Prophecy breakdown failed: ${String(e)}`);
  }
}