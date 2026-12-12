/**
 * Security audit script — uses the sealed vault PAT (server-side, never
 * printed) to check the remote repo's visibility and scan the remote
 * tree for credential patterns. Prints ONLY findings/metadata, never
 * the token value.
 *
 * Usage: bun run scripts/audit-remote.ts
 */
import { getStoredTarget } from "@/lib/pipeline/autonomous/push-target";

/** Patterns that indicate a leaked credential (same families the
 *  system's own secret-scan uses). Matched against remote file CONTENT
 *  for small text files, and against file PATHS for everything. */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "GitHub PAT (classic)", re: /ghp_[A-Za-z0-9]{36}/ },
  { name: "GitHub PAT (fine-grained)", re: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "Google API key", re: /AIzaSy[A-Za-z0-9_-]{33}/ },
  { name: "OpenAI key", re: /sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}/ },
  { name: "OpenAI key (new)", re: /sk-proj-[A-Za-z0-9_-]{20,}/ },
  { name: "Anthropic key", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "AWS access key", re: /AKIA[0-9A-Z]{16}/ },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "enc:v1 vault envelope", re: /enc:v1:/ },
];

async function main() {
  const target = await getStoredTarget();
  if (!target?.token) {
    console.log("NO_TOKEN_ON_FILE");
    process.exit(2);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "Architecture-Helper-Pipeline",
  };
  const repo = target.repo || "craighckby-stack/V1";

  // Validate repo format to prevent malformed API requests
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repo)) {
    console.error("INVALID_REPO_FORMAT:", repo);
    process.exit(4);
  }

  // ── 1. Repo visibility ────────────────────────────────────────────
  const repoRes = await fetch(`https://api.github.com/repos/${repo}`, { headers });
  if (!repoRes.ok) {
    console.error("REPO_FETCH_FAILED:", repoRes.status, repoRes.statusText);
    process.exit(5);
  }
  const repoData = (await repoRes.json()) as Record<string, unknown>;
  console.log("REPO:", repo);
  console.log("VISIBILITY:", repoData.visibility, "| private:", repoData.private, "| default:", repoData.default_branch);

  // ── 2. All branches (the loop-NN ledger) ─────────────────────────
  const branchNames: string[] = [];
  let page = 1;
  let hasMore = true;
  while (hasMore) {
    const brRes = await fetch(`https://api.github.com/repos/${repo}/branches?per_page=100&page=${page}`, { headers });
    if (!brRes.ok) break;
    const brs = (await brRes.json()) as Array<{ name: string }>;
    if (brs.length === 0) {
      hasMore = false;
    } else {
      for (const b of brs) branchNames.push(b.name);
      if (brs.length < 100) {
        hasMore = false;
      }
      page++;
    }
  }
  console.log("BRANCH_COUNT:", branchNames.length);
  console.log("BRANCHES_SAMPLE:", JSON.stringify(branchNames.slice(0, 5)), "...", JSON.stringify(branchNames.slice(-3)));

  // ── 3. Scan the remote tree of MAIN for secret-looking paths ────
  const defaultBranch = repoData.default_branch || "main";
  const treeRes = await fetch(
    `https://api.github.com/repos/${repo}/git/trees/${defaultBranch}?recursive=1`,
    { headers }
  );
  if (!treeRes.ok) {
    console.error("TREE_FETCH_FAILED:", treeRes.status, treeRes.statusText);
    process.exit(6);
  }
  const treeData = (await treeRes.json()) as {
    tree?: Array<{ path: string; type: string; size?: number }>;
    truncated?: boolean;
  };
  const paths = (treeData.tree ?? []).map((t) => t.path);
  console.log("MAIN_TREE_ENTRIES:", paths.length, "| truncated:", !!treeData.truncated);

  const suspiciousPaths = paths.filter((p) =>
    /(^|\/)(\.env($|\.|_)|.*\.pem$|.*\.key$|id_rsa|credentials\.json|service[-_]?account.*\.json|loop-vault-key|.*\.db$|.*\.sqlite.*)$/i.test(p)
  );
  console.log("SUSPICIOUS_PATHS:", suspiciousPaths.length ? JSON.stringify(suspiciousPaths) : "NONE");

  // ── 4. Fetch + content-scan small text files on main ─────────────
  // Only files < 120KB and with text-ish extensions — the same budget
  // the pipeline itself uses for content fetches.
  const textFileRe = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|sh|py|yml|yaml|toml|env|example|prisma|css|html|bat|cfg|conf|ini|lock)$/i;
  const candidates = (treeData.tree ?? [])
    .filter((t) => t.type === "blob" && (t.size ?? 0) < 120_000 && textFileRe.test(t.path))
    .slice(0, 4000);
  let contentHits = 0;
  const hitPaths: string[] = [];
  let tokenLeak = false;
  const tokenLeakPaths: string[] = [];
  
  // audit 2026-12-09: the old "semaphore" was fiction — Promise.all
  // scheduled every candidate at once and the sleep-then-increment path
  // never re-checked the count, so ~4000 concurrent requests hit
  // raw.githubusercontent.com. Real bounded pool: N workers pull the next
  // index from a shared counter (single-threaded JS keeps this race-free).
  const WORKER_COUNT = 8;
  let nextIndex = 0;
  let fetchedCount = 0;
  let failedCount = 0;

  const scanFile = async (f: { path: string; size?: number }) => {
    try {
      const cRes = await fetch(
        `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${f.path}`,
        { headers: { Authorization: `Bearer ${target.token}`, "User-Agent": "audit" } }
      );
      // audit 2026-12-09: failures are counted, not silently swallowed — a
      // 403/429 storm previously made the summary claim full coverage.
      if (!cRes.ok) {
        failedCount++;
        return;
      }
      const body = await cRes.text();
      fetchedCount++;

      // Check for secret patterns
      for (const { name, re } of SECRET_PATTERNS) {
        if (re.test(body)) {
          contentHits++;
          hitPaths.push(`${f.path} (${name})`);
        }
      }

      // Check for token leak (only if not already found)
      if (!tokenLeak && target.token.length > 8 && body.includes(target.token)) {
        tokenLeak = true;
        tokenLeakPaths.push(f.path);
      }
    } catch {
      failedCount++;
    }
  };

  const worker = async () => {
    while (nextIndex < candidates.length) {
      const f = candidates[nextIndex++];
      await scanFile(f);
    }
  };
  
  // Run workers concurrently up to WORKER_COUNT
  await Promise.all(Array.from({ length: Math.min(WORKER_COUNT, candidates.length) }, () => worker()));

  // audit 2026-12-09: SCANNED now reports files actually fetched+scanned,
  // with the failed count alongside — fetched vs failed are no longer
  // conflated into the candidate count.
  console.log("CONTENT_FILES_SCANNED:", fetchedCount, "of", candidates.length);
  console.log("CONTENT_FETCH_FAILED:", failedCount);
  console.log("CONTENT_HITS:", contentHits === 0 ? "NONE" : JSON.stringify(hitPaths));
  console.log("PAT_VALUE_ON_MAIN:", tokenLeak ? JSON.stringify(tokenLeakPaths) : "NOT_FOUND (good)");

  process.exit(0);
}

main().catch((e: unknown) => {
  console.error("AUDIT_ERROR:", e instanceof Error ? e.message : String(e));
  process.exit(3);
});