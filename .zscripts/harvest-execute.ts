// Harvest executor: merges pending loop-NN branches back into main,
// newest-first (per-file newest-wins via the engine's divergence guard).
// Each execute is typecheck-gated inside the API; failures abort cleanly.
// Results appended to .zscripts/harvest-results.jsonl for polling.
import { appendFile } from "node:fs/promises";

const BASE = "http://localhost:3000";
const KEY = (await fetch(`${BASE}/api/self-enhance/session-key`).then(r => r.json())).key;

async function get(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { "x-loop-key": KEY } });
  return res.json();
}
async function post(path: string, body: any) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "x-loop-key": KEY, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

const { candidates } = await get("/api/self-enhance/merge-back");
const pending = candidates
  .filter((c: any) => c.commitsAhead > 0)
  .sort((a: any, b: any) => b.number - a.number); // NEWEST FIRST

console.log(`harvest started: ${pending.length} pending branches (newest-first)`);
await appendFile("/home/z/my-project/.zscripts/harvest-results.jsonl",
  JSON.stringify({ t: new Date().toISOString(), event: "start", total: pending.length }) + "\n");

let merged = 0, empty = 0, failed = 0;

for (const c of pending) {
  const branch = c.name;
  try {
    const r = await post("/api/self-enhance/merge-back", {
      branch,
      strategy: "theirs-for-source",
      push: false,
    });
    const rec = {
      t: new Date().toISOString(),
      branch,
      ok: r.ok === true && r.committed === true,
      committed: r.committed,
      filesChanged: r.filesChanged,
      typecheckPassed: r.typecheckPassed,
      skippedProtected: r.skippedProtected,
      skippedDiverged: r.skippedDiverged,
      error: r.error?.slice(0, 500),
    };
    if (rec.committed) merged++;
    else if (rec.ok) empty++;      // ok:true, committed:false => nothing to bring
    else failed++;
    console.log(`[${branch}] committed=${r.committed} files=${r.filesChanged ?? 0} tsc=${r.typecheckPassed ?? "-"} ${r.error ? "| " + r.error.slice(0, 160) : ""}`);
    await appendFile("/home/z/my-project/.zscripts/harvest-results.jsonl", JSON.stringify(rec) + "\n");
  } catch (e: any) {
    failed++;
    console.log(`[${branch}] EXCEPTION ${e.message}`);
    await appendFile("/home/z/my-project/.zscripts/harvest-results.jsonl",
      JSON.stringify({ t: new Date().toISOString(), branch, ok: false, committed: false, error: e.message }) + "\n");
  }
}

const head = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: "/home/z/my-project" }).stdout.toString().trim();
console.log(`\n=== HARVEST DONE === merged:${merged} empty:${empty} failed:${failed} HEAD:${head}`);
await appendFile("/home/z/my-project/.zscripts/harvest-results.jsonl",
  JSON.stringify({ t: new Date().toISOString(), event: "done", merged, empty, failed, head }) + "\n");
