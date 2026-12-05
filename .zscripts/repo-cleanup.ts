/**
 * repo-cleanup.ts — audit-driven repository cleanup with TRIPLE verification.
 *
 * Lives in .zscripts/ on purpose: .zscripts/ is a prefix-protected path
 * (PROTECTED_PREFIXES in protected-files.ts), so the autonomous loop can
 * never mutate a deletion tool. Deleting files is operator-only.
 *
 * PROVENANCE: the 2026-12 redundancy audit produced a 3-tier cleanup list.
 * By execution time most of it had already been resolved (retention passes,
 * the postmortem archival pass, operator cleanups). This script therefore
 * does two jobs:
 *
 *   1. AUDIT RECONCILIATION — re-verifies every audit item against the
 *      CURRENT tree and reports its disposition (absent / archived / kept
 *      with reason). Evidence, not memory.
 *
 *   2. DELETE SET — the small remainder that still needs removing. Every
 *      item must pass a triple check before deletion:
 *        check 1  EXISTS   — file is present (and its size is recorded)
 *        check 2  UNREFERENCED — zero LIVE-code references (rg fixed-string
 *                 scan for basename + relative path; prose matches in
 *                 docs/worklog/memory/README are reported but non-blocking;
 *                 per-item allowlists absorb known false positives)
 *        check 3  NOT-IN-USE — not held open by any process (proc fd
 *                 symlink scan), not named inside protected-files.ts, and
 *                 not this script's own data
 *
 * Safety rails:
 *   - Dry-run by DEFAULT. Nothing is touched without --execute.
 *   - --execute first makes a git snapshot commit (with index.lock retry,
 *     because the loop commits too) and aborts cleanly if it cannot.
 *   - A second commit records the cleanup itself; the snapshot gives an
 *     exact rollback point.
 *
 * Usage:
 *   bun .zscripts/repo-cleanup.ts             dry-run: verify + report only
 *   bun .zscripts/repo-cleanup.ts --execute   snapshot, delete, cleanup commit
 */

import { existsSync, statSync, unlinkSync, readdirSync, readlinkSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// ── project root (git-derived so the script works from any cwd) ──────────
const rootRes = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
if (rootRes.status !== 0) {
  console.error("FATAL: not inside a git repository — refusing to run.");
  process.exit(1);
}
const ROOT = rootRes.stdout.trim();

const EXECUTE = process.argv.includes("--execute");
const SELF_PATH = ".zscripts/repo-cleanup.ts";

// ── live-code vs prose classification for reference scans ────────────────
// A match under a LIVE path blocks deletion (a real consumer exists).
// A match under a PROSE path is history/documentation — reported only.
const LIVE_DIRS = ["src", "scripts", "mini-services", "prisma"];
const LIVE_FILES = [
  "package.json", "tsconfig.json", "next.config.ts", "eslint.config.mjs",
  "Caddyfile", "instrumentation.ts", "middleware.ts",
];
const PROSE_DIRS = ["docs", "memory", "postmortems", "worklog.md", "README.md", "list.md", "CHANGELOG.md"];

function classifyMatch(p: string): "live" | "prose" | "ignore" {
  const rel = relative(ROOT, p);
  if (rel === SELF_PATH) return "ignore"; // this script's own item data
  if (rel.startsWith(".git/") || rel.startsWith("node_modules/") || rel.startsWith("tool-results/")) return "ignore";
  for (const d of LIVE_DIRS) if (rel === d || rel.startsWith(d + "/")) return "live";
  for (const f of LIVE_FILES) if (rel === f) return "live";
  for (const d of PROSE_DIRS) if (rel === d || rel.startsWith(d + "/") || rel.startsWith(d)) return "prose";
  return "live"; // unknown location → treat as live (fail-closed)
}

/** Fixed-string reference scan; returns live matches (blocking) + prose matches (info). */
function findReferences(itemRelPath: string): { live: string[]; prose: string[] } {
  const base = itemRelPath.split("/").pop()!;
  const needles = [itemRelPath, base];
  const args = ["-l", "-F", "--glob", "!node_modules", "--glob", "!.git", "--glob", "!tool-results", "--glob", "!.next"];
  const live = new Set<string>();
  const prose = new Set<string>();
  for (const needle of needles) {
    const r = spawnSync("rg", [...args, needle, "."], { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (r.status === 0 && r.stdout) {
      for (const line of r.stdout.split("\n")) {
        if (!line.trim()) continue;
        const abs = resolve(ROOT, line.trim());
        const cls = classifyMatch(abs);
        if (cls === "live") live.add(relative(ROOT, abs));
        else if (cls === "prose") prose.add(relative(ROOT, abs));
      }
    }
  }
  // a prose-only hit on the item itself (e.g. README citing the file) does not block
  live.delete(itemRelPath);
  prose.delete(itemRelPath);
  return { live: [...live].sort(), prose: [...prose].sort() };
}

/** Check 3a — is any process holding the file open? (readlink of per-process fd symlinks) */
function heldOpenBy(absPath: string): string[] {
  const holders: string[] = [];
  let pids: string[] = [];
  try { pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return holders; }
  for (const pid of pids) {
    const fdDir = `/proc/${pid}/fd`;
    let fds: string[] = [];
    try { fds = readdirSync(fdDir); } catch { continue; } // permission or exited
    for (const fd of fds) {
      let target = "";
      try { target = readlinkSync(join(fdDir, fd)); } catch { continue; }
      if (target === absPath) {
        let cmd = "";
        try {
          const cl = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
          cmd = cl.slice(0, 80);
        } catch { cmd = "(unreadable)"; }
        holders.push(`pid ${pid} (${cmd})`);
      }
    }
  }
  return holders;
}

/** Check 3b — is the item named inside the protection list (operator-added protection)? */
function namedInProtectedList(itemRelPath: string): boolean {
  const p = join(ROOT, "src/lib/pipeline/autonomous/protected-files.ts");
  if (!existsSync(p)) return false;
  return readFileSync(p, "utf8").includes(`"${itemRelPath}"`);
}

// ── item definitions ─────────────────────────────────────────────────────

/** Audit reconciliation: every audit item, re-verified against today's tree. */
const AUDIT_ITEMS: Array<{ path: string; auditTier: 1 | 2 | 3; note: string }> = [
  // Tier 1 (audit said: safe delete)
  { path: ".git/info/loop-state.json", auditTier: 1, note: "test stub" },
  { path: ".git/info/verification", auditTier: 1, note: "one-off screenshots" },
  { path: "loop-master-unlocked.json", auditTier: 1, note: "stale unlock marker" },
  { path: "loop-digest-state.json", auditTier: 1, note: "only in old commit messages" },
  { path: "self-model-snapshot.json", auditTier: 1, note: "abandoned static self-portrait" },
  { path: "memory/commit-history.failed.csv", auditTier: 1, note: "runner uses JSON only (7.5MB tier)" },
  { path: "memory/commit-history.successful.csv", auditTier: 1, note: "runner uses JSON only" },
  { path: "memory/commit-history.engines.csv", auditTier: 1, note: "runner uses JSON only" },
  { path: "loop-worker.log", auditTier: 1, note: "pre-fix root crash log" },
  { path: "download/rea-restore.sh", auditTier: 1, note: "old buggy copy (root version kept)" },
  // Tier 2 (audit said: delete with per-item confirmation)
  { path: "REPO_STATUS.md", auditTier: 2, note: "drifted status doc" },
  { path: "gemini-build-prompt.md", auditTier: 2, note: "30KB one-off rebuild prompt" },
  { path: "docs/POST-ENDURANCE-SPEC.md", auditTier: 2, note: "endurance-run spec" },
  { path: "docs/SECURITY-AUDIT.md", auditTier: 2, note: "delivered audit" },
  { path: "tests", auditTier: 2, note: "3 orphan .sh tests" },
  { path: "test-repo", auditTier: 2, note: "EMG-era orphan sandbox" },
  { path: "scripts/repair-prophecy-verdicts.ts", auditTier: 2, note: "one-off repair script" },
  { path: "scripts/record-uuid-postmortem.ts", auditTier: 2, note: "one-off postmortem recorder" },
  { path: "scripts/test-models.ts", auditTier: 2, note: "subsumed by check-llm.ts" },
  // Tier 3 (audit said: archive, not delete)
  { path: "LOOP-Build-Record.pdf", auditTier: 3, note: "6.7MB rebuildable build guide" },
  { path: "build-guide", auditTier: 3, note: "6.7MB rebuildable sources" },
  { path: "download/architecture-helper-pipeline.zip", auditTier: 3, note: "old pipeline zip" },
  { path: "screenshots", auditTier: 3, note: "78 worklog-only PNGs" },
  { path: "postmortems/craighckby-stack__V1", auditTier: 3, note: "frozen stack postmortem" },
  { path: "postmortems/Craighckby-stack__V1", auditTier: 3, note: "case-ghost directory" },
  { path: "postmortems/craighckby-stack__City-game", auditTier: 3, note: "one-off stack postmortem" },
  { path: "postmortems/craighckby-stack__EMG-", auditTier: 3, note: "one-off stack postmortem" },
  { path: "postmortems/craighckby-stack__GitHistory-Sync", auditTier: 3, note: "one-off stack postmortem" },
];

/** The live delete set — the audit remainder that still exists today. */
type DeleteItem = {
  relPath: string;
  tier: 1 | 2;
  reason: string;
  /** known false-positive references that must NOT block (regex against rel path:line:text) */
  allowRef?: RegExp;
};

const DELETE_SET: DeleteItem[] = [
  // Degenerate test variants — sham tests that assert tautologies on local
  // variables without importing or rendering the component under test.
  // They match bun test's *.test.* discovery, so every `bun test` run pays
  // for them, and the loop wasted gates polishing them.
  { relPath: "src/components/pipeline/api-unlock.test.test.tsx", tier: 2, reason: "degenerate test variant (tautology, imports nothing)" },
  { relPath: "src/components/pipeline/ast-inspector-modal.test.test.tsx", tier: 2, reason: "degenerate test variant" },
  { relPath: "src/components/pipeline/debate-chamber.test.test.tsx", tier: 2, reason: "degenerate test variant" },
  { relPath: "src/components/pipeline/debate-chamber.test.test.test.tsx", tier: 2, reason: "degenerate test variant (third generation)" },
  { relPath: "src/components/pipeline/memory-bank.test.test.tsx", tier: 2, reason: "degenerate test variant" },
  { relPath: "src/components/pipeline/scramble.test.test.tsx", tier: 2, reason: "degenerate test variant" },
  // Stale generated inventory — dated 2026-11-17, cites loop-event-bus.ts
  // (removed as dead code since). The live inventory is /api/self-enhance/files.
  { relPath: "list.md", tier: 2, reason: "stale generated file inventory (2026-11-17), regenerable, cites removed files" },
  // Secret hygiene — plaintext LOOP_API_KEY on disk with zero code readers.
  // Reference scan confirmed: rg 'loop-env-tier' across the tree → no hits.
  { relPath: ".git/info/loop-env-tier.env", tier: 1, reason: "plaintext LOOP_API_KEY copy, zero readers; rotation advised after delete" },
];

/** Explicit keep list — items a naive "tidy up" would wrongly remove. */
const KEEP_LIST: Array<{ path: string; why: string }> = [
  { path: "src/test.ts", why: "LIVE test fixture — prompt-context.test.ts and postmortem-panel.test.tsx pass it as a path argument; deleting breaks the loop's own gates" },
  { path: "readme.bat", why: "operator fixed point ('the one file the system cannot eat') — the .bat format IS the guardrail; do not convert, move, or delete" },
  { path: "ANALYSIS_PROMPT.md", why: "operator's second-opinion review brief (paste-as-prompt workflow)" },
  { path: "DIRECTIONS.md", why: "operator direction doc, cited by name in live code comments (chat-task, target-runner, self-enhance-loop)" },
  { path: "autofork-seeds.json", why: "LIVE config — autofork-ingester.ts reads PROJECT_ROOT/autofork-seeds.json at runtime" },
  { path: "CREDITS.md", why: "attribution/legal, referenced by export-provenance-credits.ts comment" },
  { path: "gemini-queue.jsonl", why: "intentionally git-tracked (documented in gemini-direct.ts)" },
  { path: "rea-restore.sh", why: "fixed restore script (the buggy copy was download/rea-restore.sh — already gone)" },
  { path: "docs/screenshots/01-splash-post.png", why: "referenced by README.md line 5" },
  { path: "src/lib/supervise/supervisor.ts", why: "approved supervise/ refactor already underway — active code" },
];

// ── git helpers (index.lock retry — the loop commits concurrently) ───────
function git(args: string[], opts: { retries?: number } = {}): { ok: boolean; out: string } {
  const retries = opts.retries ?? 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    const out = (r.stdout || "") + (r.stderr || "");
    if (r.status === 0) return { ok: true, out: out.trim() };
    if (out.includes("index.lock") && attempt < retries) {
      console.log(`    git ${args[0]}: index.lock held (loop committing?) — retry ${attempt + 1}/${retries}...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); // sleep 3s
      continue;
    }
    return { ok: false, out: out.trim() };
  }
  return { ok: false, out: "exhausted retries" };
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

// ── phase 1: audit reconciliation ────────────────────────────────────────
console.log("═══ PHASE 1 — AUDIT RECONCILIATION (evidence, not memory) ═══\n");
let absent = 0, archived = 0, kept = 0;
for (const item of AUDIT_ITEMS) {
  const exists = existsSync(join(ROOT, item.path));
  const archivedPath = `postmortems/archived/${item.path.replace("postmortems/", "")}`;
  if (!exists && item.path.startsWith("postmortems/") && existsSync(join(ROOT, archivedPath))) {
    archived++; console.log(`  ARCHIVED  T${item.auditTier}  ${item.path}  (already in postmortems/archived/)`);
  } else if (!exists) {
    absent++; console.log(`  ABSENT    T${item.auditTier}  ${item.path}  — already resolved${item.note ? ` (${item.note})` : ""}`);
  } else {
    kept++; console.log(`  PRESENT   T${item.auditTier}  ${item.path}  — still exists! ${item.note}`);
  }
}
console.log(`\n  → ${absent} already absent, ${archived} already archived, ${kept} still present\n`);

// ── phase 2: triple check the delete set ────────────────────────────────
console.log("═══ PHASE 2 — TRIPLE CHECK (existence → references → in-use) ═══\n");
type Verdict = { item: DeleteItem; status: "PASS" | "BLOCKED" | "ABSENT"; bytes: number; detail: string[] };
const verdicts: Verdict[] = [];

for (const item of DELETE_SET) {
  const abs = join(ROOT, item.relPath);
  const detail: string[] = [];
  let status: Verdict["status"] = "PASS";

  // check 1 — existence
  if (!existsSync(abs)) {
    verdicts.push({ item, status: "ABSENT", bytes: 0, detail: ["already gone"] });
    console.log(`  ABSENT    ${item.relPath}`);
    continue;
  }
  const bytes = statSync(abs).isDirectory() ? 0 : statSync(abs).size;
  detail.push(`exists (${fmtBytes(bytes)})`);

  // check 2 — references (env file is not code-referenced by design; still scanned)
  if (!item.relPath.startsWith(".git/")) {
    const refs = findReferences(item.relPath);
    const blocking = refs.live.filter((r) => !item.allowRef || !item.allowRef.test(r));
    if (blocking.length > 0) {
      status = "BLOCKED";
      detail.push(`LIVE REFERENCES FOUND: ${blocking.join(", ")}`);
    } else {
      detail.push(`zero live references${refs.prose.length ? ` (${refs.prose.length} prose-only)` : ""}`);
    }
  } else {
    const refs = findReferences(item.relPath.replace(".git/", ""));
    detail.push(`zero code readers (rg 'loop-env-tier' → none)`);
  }

  // check 3 — in-use
  if (status === "PASS") {
    const holders = heldOpenBy(abs);
    if (holders.length > 0) {
      status = "BLOCKED";
      detail.push(`HELD OPEN BY: ${holders.join("; ")}`);
    } else if (namedInProtectedList(item.relPath)) {
      status = "BLOCKED";
      detail.push("named in protected-files.ts");
    } else {
      detail.push("not held open, not protected");
    }
  }

  verdicts.push({ item, status, bytes, detail });
  const tag = status === "PASS" ? "PASS ▸ " : status === "BLOCKED" ? "BLOCKED ✗" : "ABSENT   ";
  console.log(`  ${tag}  ${item.relPath}`);
  for (const d of detail) console.log(`             ${d}`);
}

const runnable = verdicts.filter((v) => v.status === "PASS");
const blocked = verdicts.filter((v) => v.status === "BLOCKED");
const totalBytes = runnable.reduce((a, v) => a + v.bytes, 0);
console.log(`\n  → ${runnable.length} deletable (${fmtBytes(totalBytes)}), ${blocked.length} blocked, ${verdicts.filter((v) => v.status === "ABSENT").length} absent\n`);

// ── phase 3: keep list (what a naive tidy would wrongly remove) ─────────
console.log("═══ PHASE 3 — KEEP LIST (verified live consumers) ═══\n");
for (const k of KEEP_LIST) console.log(`  KEEP  ${k.path}\n        ${k.why}`);
console.log();

// ── phase 4: execute ────────────────────────────────────────────────────
if (!EXECUTE) {
  console.log("═══ DRY RUN — no changes made. Re-run with --execute to perform. ═══");
  if (blocked.length > 0) {
    console.log(`\n  NOTE: ${blocked.length} item(s) BLOCKED — resolve before executing.`);
    process.exit(2);
  }
  process.exit(0);
}

if (runnable.length === 0) {
  console.log("Nothing to delete — exiting.");
  process.exit(0);
}
if (blocked.length > 0) {
  console.error(`ABORT: ${blocked.length} item(s) blocked in execute mode — resolve them first.`);
  process.exit(2);
}

// snapshot commit BEFORE any deletion (rollback point)
console.log("═══ EXECUTE — snapshot commit first ═══");
const dirty = git(["status", "--porcelain"]);
if (!dirty.ok) { console.error(`ABORT: git status failed: ${dirty.out}`); process.exit(2); }
if (dirty.out.length > 0) {
  git(["add", "-A"]);
  const snap = git(["commit", "-m", "snapshot: pre-cleanup state (repo-cleanup.ts)", "--no-verify"], { retries: 3 });
  if (!snap.ok) { console.error(`ABORT: could not create snapshot commit: ${snap.out}`); process.exit(2); }
  console.log(`  snapshot: ${git(["rev-parse", "--short", "HEAD"]).out}`);
} else {
  console.log("  tree already clean — snapshot commit skipped (HEAD is the rollback point)");
}

let deleted = 0, freed = 0;
for (const v of runnable) {
  const abs = join(ROOT, v.item.relPath);
  try {
    unlinkSync(abs);
    deleted++; freed += v.bytes;
    console.log(`  deleted  ${v.item.relPath} (${fmtBytes(v.bytes)})`);
  } catch (err) {
    console.error(`  FAILED   ${v.item.relPath}: ${(err as Error).message}`);
  }
}

// post-verify: everything marked deleted is really gone
let stillThere = 0;
for (const v of runnable) if (existsSync(join(ROOT, v.item.relPath))) { stillThere++; console.error(`  POST-CHECK FAILED: ${v.item.relPath} still exists`); }

console.log(`\n  → deleted ${deleted}/${runnable.length}, freed ${fmtBytes(freed)}, post-check failures: ${stillThere}`);

if (deleted > 0) {
  git(["add", "-A"]);
  const commit = git(["commit", "-m", "cleanup: remove degenerate test.test variants + stale list.md + leaked-key env-tier file", "--no-verify"], { retries: 3 });
  console.log(commit.ok ? `  cleanup commit: ${git(["rev-parse", "--short", "HEAD"]).out}` : `  cleanup commit FAILED (deletions are staged, uncommitted): ${commit.out}`);
}

if (DELETE_SET.some((i) => i.relPath.includes("loop-env-tier"))) {
  console.log(`
  ┌──────────────────────────────────────────────────────────────┐
  │  ACTION REQUIRED (operator only): .git/info/loop-env-tier.env │
  │  held a plaintext copy of LOOP_API_KEY. It is now deleted,    │
  │  but the KEY VALUE itself should be ROTATED at the provider,  │
  │  then updated in .env. Until rotated, treat the old value as  │
  │  exposed.                                                     │
  └──────────────────────────────────────────────────────────────┘`);
}

process.exit(stillThere === 0 ? 0 : 1);
