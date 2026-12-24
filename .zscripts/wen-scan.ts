/**
 * wen-scan.ts — READ-ONLY enhancement analysis of craighckby-stack/wEn.
 *
 * Reuses the TARGET pipeline's own primitives:
 *   - target-github.ts  → tree listing + file fetch (sealed PAT, never printed)
 *   - target-scan.ts    → the exact detectors the 6-stage gauntlet uses
 *                         (todo-comment, empty-catch, any-usage,
 *                          missing-return-type, unused-import,
 *                          magic-number, non-null-assertion)
 *
 * Scope: EVERY branch of the repo (the gauntlet itself only ever runs
 * against the default branch, one file per run — this script is the
 * broad analysis sweep the operator asked for). No LLM spend, no push,
 * no config mutation — purely read-only GitHub API + static analysis.
 *
 * Files that fail isMutableTargetPath (the loop's own protected-path
 * guard, applied even to foreign repos) are still SCANNED but flagged
 * "guard-excluded" — the operator sees the findings; the gauntlet just
 * would never propose them.
 *
 * Output: human-readable report on stdout + full JSON at
 * .zscripts/wen-scan-report.json
 */

import { writeFileSync } from "fs";
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { listTargetTree, fetchTargetFile } from "../src/lib/pipeline/target/target-github";
import {
  scanTargetContent,
  isMutableTargetPath,
  TARGET_KIND_PRIORITY,
  MAX_TARGET_FILE_BYTES,
  type TargetFinding,
  type TargetTaskKind,
} from "../src/lib/pipeline/target/target-scan";

const REPO = "craighckby-stack/wEn";
const GH_API = "https://api.github.com";
const MAX_BRANCHES = 20;
const MAX_MUTABLE_PROBES_PER_BRANCH = 50;
const MAX_GUARD_EXCLUDED_PROBES_PER_BRANCH = 10;
const MAX_TOTAL_FETCHES = 950;
const CODE_EXT_REGEX = /\.(ts|tsx|js|jsx)$/i;

interface BranchInfo {
  name: string;
  lastCommitAt: string | null;
}

interface FileScanResult {
  path: string;
  size: number;
  mutable: boolean;
  findings: TargetFinding[];
  error?: string;
}

interface BranchReport {
  branch: string;
  lastCommitAt: string | null;
  treeFiles: number;
  treeTruncated: boolean;
  codeFiles: number;
  mutableFiles: number;
  guardExcludedFiles: number;
  probed: number;
  filesWithFindings: number;
  byKind: Record<string, number>;
  topFiles: Array<{ path: string; findings: number; mutable: boolean }>;
  scanned: FileScanResult[];
  /** Structural delta vs the default branch (free once trees are fetched). */
  addedVsDefault: string[];
  removedVsDefault: string[];
  error?: string;
}

let fetchBudget = MAX_TOTAL_FETCHES;

function ghHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github.v3+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "LOOP-target-analysis",
  };
}

async function ghJson<T>(url: string, token: string): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(url, { headers: ghHeaders(token) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: `GitHub ${res.status}: ${body.slice(0, 140)}` };
    }
    const data = (await res.json().catch(() => null)) as T | null;
    if (!data) return { ok: false, status: res.status, error: "non-JSON GitHub response" };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, status: 0, error: `network: ${(e as Error).message}` };
  }
}

class BranchReport {
  branch: string;
  lastCommitAt: string | null;
  treeFiles: number;
  treeTruncated: boolean;
  codeFiles: number;
  mutableFiles: number;
  guardExcludedFiles: number;
  probed: number;
  filesWithFindings: number;
  byKind: Record<string, number>;
  topFiles: Array<{ path: string; findings: number; mutable: boolean }>;
  scanned: FileScanResult[];
  addedVsDefault: string[];
  removedVsDefault: string[];
  error?: string;

  constructor(branch: string, lastCommitAt: string | null) {
    this.branch = branch;
    this.lastCommitAt = lastCommitAt;
    this.treeFiles = 0;
    this.treeTruncated = false;
    this.codeFiles = 0;
    this.mutableFiles = 0;
    this.guardExcludedFiles = 0;
    this.probed = 0;
    this.filesWithFindings = 0;
    this.byKind = {};
    this.topFiles = [];
    this.scanned = [];
    this.addedVsDefault = [];
    this.removedVsDefault = [];
  }
}

class FileScanner {
  private report: BranchReport;
  private token: string;
  private repo: string;
  private defaultBranch: string;
  private defaultPaths: Set<string>;

  constructor(report: BranchReport, token: string, repo: string, defaultBranch: string, defaultPaths: Set<string>) {
    this.report = report;
    this.token = token;
    this.repo = repo;
    this.defaultBranch = defaultBranch;
    this.defaultPaths = defaultPaths;
  }

  async scanBranch() {
    const treeRes = await listTargetTree(this.repo, this.report.branch, this.token);
    if (!treeRes.ok) {
      this.report.error = treeRes.error;
      return;
    }
    
    this.report.treeFiles = treeRes.tree.files.length;
    this.report.treeTruncated = treeRes.tree.truncated;
    const branchPaths = new Set(treeRes.tree.files.map((f) => f.path));
    this.report.addedVsDefault = treeRes.tree.files.map((f) => f.path).filter((p) => !this.defaultPaths.has(p)).sort();
    this.report.removedVsDefault = [...this.defaultPaths].filter((p) => !branchPaths.has(p)).sort();

    const codeFiles = treeRes.tree.files.filter((f) => CODE_EXT_REGEX.test(f.path) && f.size <= MAX_TARGET_FILE_BYTES);
    this.report.codeFiles = codeFiles.length;
    const mutable = codeFiles.filter((f) => isMutableTargetPath(f.path));
    const guardExcluded = codeFiles.filter((f) => !isMutableTargetPath(f.path));
    this.report.mutableFiles = mutable.length;
    this.report.guardExcludedFiles = guardExcluded.length;

    const probeList: Array<{ path: string; size: number; mutable: boolean }> = [
      ...mutable.map((f) => ({ path: f.path, size: f.size, mutable: true })),
      ...guardExcluded.map((f) => ({ path: f.path, size: f.size, mutable: false })),
    ];
    const cap = MAX_MUTABLE_PROBES_PER_BRANCH + MAX_GUARD_EXCLUDED_PROBES_PER_BRANCH;
    const toProbe = probeList.slice(0, cap);

    for (const cand of toProbe) {
      if (fetchBudget <= 0) {
        this.report.error = "global fetch budget exhausted — report covers a partial sweep";
        break;
      }
      fetchBudget -= 1;
      this.report.probed += 1;
      const res = await fetchTargetFile(this.repo, cand.path, this.report.branch, this.token);
      if (!res.ok) {
        this.report.scanned.push({ path: cand.path, size: cand.size, mutable: cand.mutable, findings: [], error: res.error });
        continue;
      }
      const findings = scanTargetContent(cand.path, res.file.content);
      this.report.scanned.push({ path: cand.path, size: cand.size, mutable: cand.mutable, findings });
      for (const f of findings) {
        this.report.byKind[f.kind] = (this.report.byKind[f.kind] ?? 0) + 1;
      }
      if (findings.length > 0) this.report.filesWithFindings += 1;
    }
  }
}

class ReportGenerator {
  private reports: BranchReport[];
  private repoInfo: any;
  private repo: string;
  private defaultBranch: string;

  constructor(reports: BranchReport[], repoInfo: any, repo: string, defaultBranch: string) {
    this.reports = reports;
    this.repoInfo = repoInfo;
    this.repo = repo;
    this.defaultBranch = defaultBranch;
  }

  generateConsoleReport() {
    for (const r of this.reports) {
      console.log(`\n--- branch: ${r.branch} (last commit ${r.lastCommitAt ?? "?"}) ---`);
      if (r.error) console.log(`  NOTE: ${r.error}`);
      console.log(`  tree: ${r.treeFiles} files${r.treeTruncated ? " (TRUNCATED)" : ""} · code files ≤100KB: ${r.codeFiles}`);
      console.log(`  mutable candidates: ${r.mutableFiles} · guard-excluded (still scanned): ${r.guardExcludedFiles}`);
      console.log(`  probed this sweep: ${r.probed}/${r.codeFiles} · files with findings: ${r.filesWithFindings}`);
      if (r.addedVsDefault.length > 0 || r.removedVsDefault.length > 0) {
        console.log(`  structural delta vs ${this.defaultBranch}: +${r.addedVsDefault.length} / -${r.removedVsDefault.length} files`);
        for (const p of r.addedVsDefault.slice(0, 6)) console.log(`    + ${p}`);
        if (r.addedVsDefault.length > 6) console.log(`    + … ${r.addedVsDefault.length - 6} more`);
        for (const p of r.removedVsDefault.slice(0, 4)) console.log(`    − ${p}`);
        if (r.removedVsDefault.length > 4) console.log(`    − … ${r.removedVsDefault.length - 4} more`);
      } else {
        console.log(`  structural delta vs ${this.defaultBranch}: none (tree identical)`);
      }
      const kinds = Object.entries(r.byKind).sort((a, b) => (TARGET_KIND_PRIORITY[a[0] as TargetTaskKind] ?? 99) - (TARGET_KIND_PRIORITY[b[0] as TargetTaskKind] ?? 99));
      if (kinds.length === 0) {
        console.log(`  findings: NONE (clean sweep${r.probed < r.codeFiles ? ` — partial, ${r.probed}/${r.codeFiles} probed` : ""})`);
      } else {
        console.log(`  findings by kind: ${kinds.map(([k, n]) => `${k}=${n}`).join(" · ")}`);
        const topFiles = [...r.scanned]
          .filter((s) => s.findings.length > 0)
          .sort((a, b) => b.findings.length - a.findings.length)
          .slice(0, 8);
        for (const f of topFiles) {
          console.log(`    ${f.path} — ${f.findings.length} finding(s)${f.mutable ? "" : " [guard-excluded]"}`);
          for (const fd of f.findings.slice(0, 3)) {
            console.log(`      L${fd.line} (${fd.kind}) ${fd.evidence}`);
          }
        }
      }
    }

    // Repo-wide summary
    const totals: Record<string, number> = {};
    let totalFindings = 0;
    let totalProbed = 0;
    for (const r of this.reports) {
      totalProbed += r.probed;
      for (const [k, n] of Object.entries(r.byKind)) {
        totals[k] = (totals[k] ?? 0) + n;
        totalFindings += n;
      }
    }
    console.log(`\n=== REPO-WIDE SUMMARY ===`);
    console.log(`branches analysed: ${this.reports.length} · files probed: ${totalProbed} (budget ${MAX_TOTAL_FETCHES})`);
    if (totalFindings === 0) {
      console.log(`TOTAL findings: 0 — every probed file is clean under the gauntlet's detectors.`);
    } else {
      console.log(`TOTAL findings: ${totalFindings}`);
      for (const [k, n] of Object.entries(totals).sort((a, b) => (TARGET_KIND_PRIORITY[a[0] as TargetTaskKind] ?? 99) - (TARGET_KIND_PRIORITY[b[0] as TargetTaskKind] ?? 99))) {
        console.log(`  ${k}: ${n}`);
      }
    }
  }

  generateJsonReport() {
    const branches = this.reports.map(r => r.branch);
    const totals: Record<string, number> = {};
    let totalFindings = 0;
    let totalProbed = 0;
    for (const r of this.reports) {
      totalProbed += r.probed;
      for (const [k, n] of Object.entries(r.byKind)) {
        totals[k] = (totals[k] ?? 0) + n;
        totalFindings += n;
      }
    }
    
    writeFileSync(new URL("./wen-scan-report.json", import.meta.url), JSON.stringify({ 
      repo: this.repo, 
      repoInfo: this.repoInfo, 
      branches, 
      reports: this.reports, 
      totals, 
      totalFindings, 
      probed: totalProbed 
    }, null, 2));
    console.log(`\nfull JSON: .zscripts/wen-scan-report.json`);
  }
}

async function main(): Promise<void> {
  console.log(`=== TARGET ANALYSIS (read-only): ${REPO} ===\n`);

  // 1. Credential (sealed PAT — used in headers only, never printed)
  const token = await resolveTargetToken();
  if (!token) {
    console.log("FATAL: no stored PAT — the repo returned 404 anonymously, so a token is required.");
    process.exit(1);
  }

  // 2. Repo info (private flag, default branch, language, staleness)
  const repoRes = await ghJson<{
    private: boolean;
    default_branch: string;
    language: string | null;
    description: string | null;
    pushed_at: string;
    size: number;
  }>(`${GH_API}/repos/${REPO}`, token);
  if (!repoRes.ok) {
    console.log(`FATAL: cannot read ${REPO} — ${repoRes.error}`);
    console.log("(404 with a token usually means the PAT lacks access to this repo, or the name is wrong)");
    process.exit(1);
  }
  const repo = repoRes.data;
  console.log(`repo: ${REPO}`);
  console.log(`  private: ${repo.private} · language: ${repo.language ?? "?"} · default branch: ${repo.default_branch}`);
  console.log(`  size: ${repo.size} KB · last push: ${repo.pushed_at}`);
  console.log(`  description: ${repo.description ?? "(none)"}\n`);

  // 3. Branch list (with last-commit dates — 1 call, up to 100 branches)
  const branchesRes = await ghJson<Array<{ name: string; commit: { committer?: { date?: string }; author?: { date?: string } } }>>(
    `${GH_API}/repos/${REPO}/branches?per_page=100`,
    token,
  );
  if (!branchesRes.ok) {
    console.log(`FATAL: cannot list branches — ${branchesRes.error}`);
    process.exit(1);
  }
  const branches: BranchInfo[] = branchesRes.data.slice(0, MAX_BRANCHES).map((b) => ({
    name: b.name,
    lastCommitAt: b.commit?.committer?.date ?? b.commit?.author?.date ?? null,
  }));
  console.log(`branches (${branchesRes.data.length} total, analysing first ${branches.length}):`);
  for (const b of branches) console.log(`  ${b.name} — last commit ${b.lastCommitAt ?? "?"}`);
  console.log("");

  // 4. Per-branch scan. Trees are kept so each branch gets a structural
  //    delta vs the default branch (what this branch ADDS/REMOVES) — the
  //    concrete "what does this branch enhance" answer.
  const defaultTree = await listTargetTree(REPO, repo.default_branch, token);
  const defaultPaths = new Set<string>(defaultTree.ok ? defaultTree.tree.files.map((f) => f.path) : []);
  const reports: BranchReport[] = [];
  for (const branch of branches) {
    const report = new BranchReport(branch.name, branch.lastCommitAt);
    const scanner = new FileScanner(report, token, REPO, repo.default_branch, defaultPaths);
    await scanner.scanBranch();
    reports.push(report);
    console.log(`--- ${branch.name}: ${report.error ? "tree failed" : "scan complete"}${report.error ? ` — ${report.error}` : ""}`);
  }

  // 5. Report
  const reportGenerator = new ReportGenerator(reports, repo, REPO, repo.default_branch);
  reportGenerator.generateConsoleReport();
  reportGenerator.generateJsonReport();
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});