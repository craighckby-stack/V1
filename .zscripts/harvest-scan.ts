// Harvest scan pass: read-only plans for every pending loop-NN branch.
// GET /api/self-enhance/merge-back              -> candidates
// GET /api/self-enhance/merge-back?branch=loop-X -> plan (includes divergence filtering)
const BASE = "http://localhost:3000";
const KEY = (await fetch(`${BASE}/api/self-enhance/session-key`).then(r => r.json())).key;

async function get(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { "x-loop-key": KEY } });
  return res.json();
}

const { candidates } = await get("/api/self-enhance/merge-back");
const pending = candidates
  .filter((c: any) => c.commitsAhead > 0)
  .sort((a: any, b: any) => b.number - a.number); // NEWEST FIRST: per-file newest-wins

console.log(`pending branches: ${pending.length}\n`);

const actionable: any[] = [];
const empty: any[] = [];

for (const c of pending) {
  const p = await get(`/api/self-enhance/merge-back?branch=${c.name}`);
  if (!p.ok) { empty.push({ name: c.name, reason: `plan error: ${p.error}` }); continue; }
  const plan = p.plan;
  if (!plan.sourceFilesToChange || plan.sourceFilesToChange.length === 0) {
    empty.push({
      name: c.name,
      reason: plan.alreadyMerged ? "already merged (ancestor)" : `nothing to bring (diverged:${plan.divergedFiles?.length ?? 0}, mainNewer:${plan.mainNewerFiles?.length ?? 0})`,
    });
  } else {
    actionable.push({
      name: c.name,
      ahead: plan.commitsAhead,
      files: plan.sourceFilesToChange.map((f: any) => `${f.status[0]}:${f.path}`),
      diverged: plan.divergedFiles,
      protected: plan.mainOnlyFiles?.length ?? 0,
    });
    console.log(`${c.name} (+${plan.commitsAhead}) -> ${plan.sourceFilesToChange.length} file(s):`);
    for (const f of plan.sourceFilesToChange) console.log(`   ${f.status.padEnd(8)} ${f.path}`);
    if (plan.divergedFiles?.length) console.log(`   [diverged-skipped] ${plan.divergedFiles.join(", ")}`);
    console.log("");
  }
}

console.log("=== SCAN SUMMARY ===");
console.log(`actionable: ${actionable.length}  |  empty: ${empty.length}`);
for (const e of empty) console.log(`  skip ${e.name}: ${e.reason}`);
await Bun.write("/home/z/my-project/.zscripts/harvest-plan.json", JSON.stringify({ actionable, empty }, null, 2));
console.log("\nplan saved to .zscripts/harvest-plan.json");
