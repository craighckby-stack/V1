// Configuration module
const BASE = "http://localhost:3000";
const KEY = (await fetch(`${BASE}/api/self-enhance/session-key`).then(r => r.json())).key;

// API request helper
async function get(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { "x-loop-key": KEY } });
  return res.json();
}

// Interfaces
interface Candidate {
  name: string;
  number: number;
  commitsAhead: number;
}

interface Plan {
  ok: boolean;
  error?: string;
  alreadyMerged?: boolean;
  commitsAhead: number;
  sourceFilesToChange?: any[];
  divergedFiles?: string[];
  mainNewerFiles?: string[];
  mainOnlyFiles?: string[];
}

interface ActionableItem {
  name: string;
  ahead: number;
  files: string[];
  diverged?: string[];
  protected: number;
}

interface EmptyItem {
  name: string;
  reason: string;
}

// Branch filtering logic
function filterPendingBranches(candidates: Candidate[]) {
  return candidates
    .filter((c: Candidate) => c.commitsAhead > 0)
    .sort((a: Candidate, b: Candidate) => b.number - a.number); // NEWEST FIRST: per-file newest-wins
}

// Plan processing logic
async function processBranchPlan(branchName: string) {
  const p = await get(`/api/self-enhance/merge-back?branch=${branchName}`);
  if (!p.ok) { 
    return { 
      empty: { name: branchName, reason: `plan error: ${p.error}` } as EmptyItem,
      actionable: null 
    };
  }
  
  const plan = p.plan;
  if (!plan.sourceFilesToChange || plan.sourceFilesToChange.length === 0) {
    return {
      empty: {
        name: branchName,
        reason: plan.alreadyMerged ? "already merged (ancestor)" : `nothing to bring (diverged:${plan.divergedFiles?.length ?? 0}, mainNewer:${plan.mainNewerFiles?.length ?? 0})`,
      } as EmptyItem,
      actionable: null
    };
  }
  
  const actionable: ActionableItem = {
    name: branchName,
    ahead: plan.commitsAhead,
    files: plan.sourceFilesToChange.map((f: any) => `${f.status[0]}:${f.path}`),
    diverged: plan.divergedFiles,
    protected: plan.mainOnlyFiles?.length ?? 0,
  };
  
  return { actionable, empty: null };
}

// Main processing function
async function main() {
  const { candidates } = await get("/api/self-enhance/merge-back");
  const pending = filterPendingBranches(candidates);

  console.log(`pending branches: ${pending.length}\n`);

  const actionable: ActionableItem[] = [];
  const empty: EmptyItem[] = [];

  for (const c of pending) {
    const result = await processBranchPlan(c.name);
    if (result.empty) {
      empty.push(result.empty);
    } else if (result.actionable) {
      actionable.push(result.actionable);
      console.log(`${c.name} (+${result.actionable.ahead}) -> ${result.actionable.files.length} file(s):`);
      for (const f of result.actionable.files) console.log(`   ${f.split(':')[0].padEnd(8)} ${f.split(':')[1]}`);
      if (result.actionable.diverged?.length) console.log(`   [diverged-skipped] ${result.actionable.diverged.join(", ")}`);
      console.log("");
    }
  }

  console.log("=== SCAN SUMMARY ===");
  console.log(`actionable: ${actionable.length}  |  empty: ${empty.length}`);
  for (const e of empty) console.log(`  skip ${e.name}: ${e.reason}`);
  await Bun.write("/home/z/my-project/.zscripts/harvest-plan.json", JSON.stringify({ actionable, empty }, null, 2));
  console.log("\nplan saved to .zscripts/harvest-plan.json");
}

// Execute main function
main();