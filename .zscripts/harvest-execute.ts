// Harvest executor: merges pending loop-NN branches back into main,
// newest-first (per-file newest-wins via the engine's divergence guard).
// Each execute is typecheck-gated inside the API; failures abort cleanly.
// Results appended to .zscripts/harvest-results.jsonl for polling.
import { appendFile } from "node:fs/promises";

interface MergeCandidate {
  name: string;
  number: number;
  commitsAhead: number;
}

interface MergeResponse {
  ok: boolean;
  committed: boolean;
  filesChanged?: number;
  typecheckPassed?: boolean;
  skippedProtected?: boolean;
  skippedDiverged?: boolean;
  error?: string;
}

interface HarvestRecord {
  t: string;
  branch: string;
  ok: boolean;
  committed: boolean;
  filesChanged?: number;
  typecheckPassed?: boolean;
  skippedProtected?: boolean;
  skippedDiverged?: boolean;
  error?: string;
}

interface HarvestEvent {
  t: string;
  event: string;
  total?: number;
  merged?: number;
  empty?: number;
  failed?: number;
  head?: string;
}

const RESULTS_FILE = "/home/z/my-project/.zscripts/harvest-results.jsonl";

function now(): string {
  return new Date().toISOString();
}

async function fetchWithKey(path: string, options?: RequestInit): Promise<Response> {
  const KEY = (await fetch(`${BASE}/api/self-enhance/session-key`).then(r => r.json())).key;
  const headers = {
    "x-loop-key": KEY,
    ...options?.headers,
  };
  return fetch(`${BASE}${path}`, { ...options, headers });
}

async function get(path: string) {
  const res = await fetchWithKey(path);
  return res.json();
}

async function post(path: string, body: any) {
  const res = await fetchWithKey(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function logResult(record: HarvestRecord | HarvestEvent) {
  await appendFile(RESULTS_FILE, JSON.stringify({ ...record, t: now() }) + "\n");
}

function preparePending(candidates: MergeCandidate[]) {
  return candidates
    .filter((c: MergeCandidate) => c.commitsAhead > 0)
    .sort((a: MergeCandidate, b: MergeCandidate) => b.number - a.number); // NEWEST FIRST
}

const BASE = "http://localhost:3000";

const { candidates } = await get("/api/self-enhance/merge-back");
const pending = preparePending(candidates);

console.log(`harvest started: ${pending.length} pending branches (newest-first)`);
await logResult({ event: "start", total: pending.length });

let merged = 0, empty = 0, failed = 0;

for (const c of pending) {
  const branch = c.name;
  try {
    const r = await post("/api/self-enhance/merge-back", {
      branch,
      strategy: "theirs-for-source",
      push: false,
    }) as MergeResponse;
    
    const rec: HarvestRecord = {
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
    await logResult(rec);
  } catch (e: any) {
    failed++;
    console.log(`[${branch}] EXCEPTION ${e.message}`);
    await logResult({ branch, ok: false, committed: false, error: e.message });
  }
}

const head = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: "/home/z/my-project" }).stdout.toString().trim();
console.log(`\n=== HARVEST DONE === merged:${merged} empty:${empty} failed:${failed} HEAD:${head}`);
await logResult({ event: "done", merged, empty, failed, head });