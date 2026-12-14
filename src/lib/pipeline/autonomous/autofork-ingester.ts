/**
 * autofork-ingester.ts — the loop learns from curated reference repos.
 *
 * WHAT THIS IS
 * ───────────
 * The auto-fork direction the operator mused about ("IBM deepseek
 * deepmind"): instead of the operator manually dropping files into
 * `dropbox/<system>/`, the loop AUTONOMOUSLY fetches curated
 * reference repos and ingests them through the SAME candidate →
 * verified → promoted lifecycle as the dropbox.
 *
 * This is the dropbox ingester generalized to a GitHub source. The
 * distill + seed logic is SHARED (exported from dropbox-ingester) so
 * both ingesters produce the same candidate-lesson shape; only the
 * source label + the file-fetch path differ.
 *
 * THE SEED LIST (operator-curated, the trust decision)
 * ───────────────────────────────────────────────────
 * `autofork-seeds.json` at the project root lists the reference repos
 * the operator vouches for. The default seed list is 3 well-known,
 * clearly-licensed repos (react, next.js, prisma). The operator edits
 * the file to add/remove repos. The loop CAN'T add repos to its own
 * seed list — the file is in the protected control surface (the loop
 * could learn from a repo the operator hasn't vetted, which is a
 * trust boundary the operator must own).
 *
 * DEDUP (the blob-sha manifest)
 * ────────────────────────────
 * A manifest at `.git/info/loop-autofork-manifest.json` records every
 * ingested (repo, path, blobSha) tuple. On each scan, the picker
 * skips files whose blobSha is already in the manifest. So re-running
 * a scan on a repo that hasn't changed is O(0) LLM calls — the
 * manifest dedupes by content hash, not by path.
 *
 * THE CURIOSITY DRIVE (the autonomous trigger)
 * ───────────────────────────────────────────
 * Auto-fork is wired to the curiosity drive (like the dropbox): when
 * the drive fires (the loop is bored + health is flat), it runs one
 * `ingestAutoFork` as part of the curious cycle. One repo per scan,
 * up to MAX_FILES_PER_REPO files — budget-capped so a 500-file repo
 * doesn't burn the LLM quota in one cycle.
 *
 * THE TRUST MODEL (identical to the dropbox)
 * ───────────────────────────────────────────
 * Candidate lessons seed as `source: "autofork"`, `system: <repo>`,
 * `kind: "judgment"`. The bandit scores them — helpful ones rise into
 * the prompt, harmful ones sink. Never PROCEDURE (permanent operating
 * constraint) — that's operator-promotion only. The autonomous
 * distiller's sourceCount filters to `source: "autonomous"` postmortems,
 * so auto-fork lessons never inflate the aggregate.
 *
 * LICENSE (the honest concern)
 * ────────────────────────────
 * The distill prompt explicitly says "Extract PATTERNS and PRINCIPLES,
 * never code snippets." The loop learns rules ("never remove error
 * handling"), not source. This is the same as a human reading a book
 * and learning patterns — fair use for learning. The candidate lessons
 * are general imperatives, not copied code. The operator reviews
 * promotions (a lesson only becomes a permanent PROCEDURE on operator
 * confirmation, never automatically).
 *
 * PERFORMANCE
 * ───────────
 * One GitHub tree fetch + up to MAX_FILES_PER_REPO file fetches + up
 * to MAX_FILES_PER_REPO LLM calls per scan. Capped at MAX_FILES_PER_REPO=3
 * and one repo per scan. Best-effort: any failure (API rate limit,
 * LLM unavailable, repo gone) skips that file/repo and continues.
 */

import { readFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { db } from "@/lib/db";
import { PROJECT_ROOT } from "../core/paths";
import { atomicWriteFileSync } from "../core/atomic-file";
import {
  getRepoDefaultBranch,
  listTargetTree,
  fetchTargetFile,
} from "../target/target-github";
import { rankCandidateFilesBroad } from "../core/auto-picker";
import { resolveTargetToken } from "../target/target-store";
import { distillCandidateLessons, seedCandidateLesson } from "./dropbox-ingester";

/** The seed list (operator-curated). Tracked in git so it's versioned;
 *  the operator edits this file to add/remove reference repos. */
const SEEDS_PATH = join(PROJECT_ROOT, "autofork-seeds.json");

/** The dedup manifest. Lives in .git/info/ (wipe-proof, never tracked). */
const MANIFEST_PATH = join(PROJECT_ROOT, ".git/info/loop-autofork-manifest.json");

/** Max files to ingest per repo per scan (budget cap — the LLM call
 *  is the cost). 3 keeps one scan under ~15s even on a slow LLM. */
const MAX_FILES_PER_REPO = 3;
const TREE_FETCH_CAP = 2000;

interface SeedEntry {
  repo: string;
  branch?: string;
  reason: string;
  enabled: boolean;
}

interface ManifestEntry {
  /** The blob sha at the fetched ref — the dedupe key. */
  blobSha: string;
  /** When this file was ingested (ISO). */
  ingestedAt: string;
  /** How many candidate lessons were distilled from it. */
  lessonsDistilled: number;
}

interface Manifest {
  /** Key: `${repo}/${path}` — the unique file identity. */
  [fileKey: string]: ManifestEntry;
}

interface AutoForkResult {
  scanned: number;
  reposScanned: number;
  filesIngested: number;
  lessonsDistilled: number;
  skipped: string[];
  errors: string[];
}

/** Read the seed list. Returns [] if the file is absent/unreadable. */
function readSeeds(): SeedEntry[] {
  if (!existsSync(SEEDS_PATH)) return [];
  try {
    const raw = readFileSync(SEEDS_PATH, "utf8");
    const parsed = JSON.parse(raw) as SeedEntry[];
    if (!Array.isArray(parsed)) {
      // Log as a configuration error, not a runtime crash
      console.error(`[autofork-ingester] Configuration Error: Seeds file ${SEEDS_PATH} content is not a JSON array.`);
      return [];
    }
    if (parsed.length === 0) return [];
    // Filter ensures type safety and checks for required properties/state
    return parsed.filter((s): s is SeedEntry => typeof s.repo === "string" && s.enabled !== false && 'repo' in s);
  } catch (error) {
    if (error instanceof SyntaxError) {
      // Specific error for parsing failure, actionable for config review
      console.error(`[autofork-ingester] Parsing Error: Failed to parse JSON from seeds file ${SEEDS_PATH}. Check file syntax. Details: ${error.message}`);
    } else {
      // General I/O or other errors
      const errorMessage = (error instanceof Error) ? error.message : String(error);
      console.error(`[autofork-ingester] I/O Error: Failed to read seeds file ${SEEDS_PATH}. Check file existence and permissions. Error: ${errorMessage}`);
    }
    return [];
  }
}

/** Read the dedup manifest. Returns {} if absent/unreadable. */
function readManifest(): Manifest {
  try {
    if (!existsSync(MANIFEST_PATH)) return {};
    return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
  } catch {
    return {};
  }
}

/** Write the manifest atomically. Best-effort. */
function writeManifest(manifest: Manifest): void {
  try {
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    atomicWriteFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  } catch {
    /* best-effort: manifest write failure doesn't stop ingestion */
  }
}

/** Scan the curated seed repos and ingest the highest-signal new files.
 *  Returns the ingest result. Best-effort: never throws.
 *
 *  This is the main entry point. Called by:
 *    - the curiosity drive (one repo per firing cycle, budget-capped)
 *    - the `autofork scan` console command (operator-triggered full scan)
 *
 *  `clientToken` (optional) overrides the sealed PAT — the operator can
 *  paste a fresh token via the `autofork scan` command if the sealed one
 *  is rate-limited. */
export async function ingestAutoFork(
  clientTokenOrRepo?: string,
  repoOverride?: string,
): Promise<AutoForkResult> {
  const clientToken = clientTokenOrRepo;
  const targetRepo = repoOverride;
  const result: AutoForkResult = {
    scanned: 0,
    reposScanned: 0,
    filesIngested: 0,
    lessonsDistilled: 0,
    skipped: [],
    errors: [],
  };

  const allSeeds = readSeeds();
  if (allSeeds.length === 0) {
    result.skipped.push("no enabled seeds (edit autofork-seeds.json to add reference repos)");
    return result;
  }

  // Resolve the token: client override → sealed PAT → null (anonymous).
  const token = clientToken ?? (await resolveTargetToken());
  if (!token) {
    result.errors.push("no GitHub token (auto-fork needs a PAT for the tree + file fetches)");
    return result;
  }

  const manifest = readManifest();
  result.scanned = allSeeds.length;

  // Pick the seed: explicit repo override → first enabled seed.
  let seed: SeedEntry | { repo: string; branch?: string; reason: string; enabled: boolean };
  if (targetRepo) {
    const found = allSeeds.find((s) => s.repo === targetRepo);
    // If found, use it. If not found, treat it as an ad-hoc repo, ensuring it's treated as enabled for scanning.
    seed = found ?? { repo: targetRepo, branch: undefined, reason: "ad-hoc (not in seed list)", enabled: true };
  } else {
    // Since allSeeds.length > 0, allSeeds[0] is safe.
    seed = allSeeds[0];
  }
  
  if (!seed || !seed.repo) {
      result.errors.push("Could not determine a valid seed repository for scanning.");
      return result;
  }
  
  result.reposScanned = 1;

  try {
    // Resolve the branch: explicit → default branch.
    let branch = seed.branch ?? "";
    if (!branch) {
      // Run default branch fetch.
      const defaultBranch = await getRepoDefaultBranch(seed.repo, token);
      if (!defaultBranch) {
          result.errors.push(`${seed.repo}: failed to retrieve default branch. Cannot proceed with tree fetch.`);
          return result;
      }
      branch = defaultBranch;
    }

    // Fetch the tree. Auto-fork uses a LARGER cap (2000) + skipMetaDirs
    // (skips .agents/, .github/, docs/, etc. before the cap) — big repos
    // with large meta/docs directories (e.g. deepseek-ai/deepseek-harness
    // has 2000+ .agents/notes/ markdown files) need both to see the
    // actual source files. The gauntlet's default 400-cap + no-skip is
    // for refactoring (TS/JS-only, smaller scope); auto-fork's 2000 +
    // skip is for learning (any language, broader scope).
    const treeRes = await listTargetTree(seed.repo, branch, token, TREE_FETCH_CAP, true);
    if (!treeRes.ok) {
      result.errors.push(`${seed.repo}: tree fetch failed — ${treeRes.error}`);
      return result;
    }

    // Guard against empty or undefined tree files
    if (!treeRes.tree.files || treeRes.tree.files.length === 0) {
      result.skipped.push(`${seed.repo}: no files found in repository tree`);
      return result;
    }

    // Rank + pick the highest-signal files (broad picker — accepts ANY
    // source language: .ts/.tsx/.js/.jsx/.py/.go/.rs/.java/etc. — because
    // auto-fork distills LESSONS from external repos, not refactors them.
    // The gauntlet's TS/JS-only picker is for refactoring; auto-fork's
    // broad picker is for learning. This is why a Python repo like
    // deepseek-ai/deepseek-harness works with auto-fork but not the
    // gauntlet's auto-pick).
    const ranked = rankCandidateFilesBroad(treeRes.tree.files);
    // Filter out already-ingested files (manifest dedupe by blobSha).
    const newRanked = ranked.filter(
      (r) => !manifest[`${seed.repo}/${r.path}`] ||
             manifest[`${seed.repo}/${r.path}`].blobSha !== (treeRes.tree.files.find((f) => f.path === r.path)?.sha ?? ""),
    );

    if (newRanked.length === 0) {
      result.skipped.push(`${seed.repo}: all candidate files already ingested (manifest up to date)`);
      return result;
    }

    // Fetch + distill up to MAX_FILES_PER_REPO files.
    const toFetch = newRanked.slice(0, MAX_FILES_PER_REPO);
    
    // Concurrently fetch all required files first to reduce I/O latency.
    const fetchPromises = toFetch.map(candidate => 
      fetchTargetFile(seed.repo, candidate.path, branch, token).then(fileRes => ({ candidate, fileRes }))
    );
    const fetchedResults = await Promise.all(fetchPromises);

    for (const { candidate, fileRes } of fetchedResults) {
      const fileKey = `${seed.repo}/${candidate.path}`;
      
      if (!fileRes.ok) {
        result.skipped.push(`${fileKey}: fetch failed (${fileRes.status})`);
        continue;
      }

      // Distill candidate lessons from the fetched file. (The gauntlet's
      // static scan would confirm real signal, but even a clean file has
      // conventions worth extracting — so we distill regardless, not gate.)
      const systemTag = seed.repo;
      const lessons = await distillCandidateLessons(
        fileRes.file.content,
        systemTag,
        candidate.path,
        `the ${seed.repo} reference repo`,
      );
      let seeded = 0;
      for (const lesson of lessons) {
        const id = await seedCandidateLesson(lesson.content, systemTag, "autofork");
        if (id) seeded++;
      }
      result.lessonsDistilled += seeded;
      result.filesIngested++;

      // Update the manifest with the blob sha.
      const treeFile = treeRes.tree.files.find((f) => f.path === candidate.path);
      // Use fileRes.file.blobSha as fallback if treeFile is missing or sha is somehow missing, ensuring we record *something* from the successful fetch.
      const blobSha = treeFile?.sha ?? fileRes.file.blobSha;
      
      manifest[fileKey] = {
        blobSha,
        ingestedAt: new Date().toISOString(),
        lessonsDistilled: seeded,
      };
    }

    writeManifest(manifest);
    return result;

  } catch (e) {
    // Catching general errors from API calls (e.g., network, permission issues)
    result.errors.push(`Critical error during auto-fork ingestion for ${seed.repo}: ${(e as Error).message}`);
    return result;
  }
}

/** Get the auto-fork status — the seed list, per-repo progress, candidate
 *  lessons. For the `autofork` console command + the /api/autofork route. */
export async function getAutoForkStatus(): Promise<{
  configured: boolean;
  seedsCount: number;
  enabledSeeds: number;
  seeds: Array<{ repo: string; enabled: boolean; reason: string }>;
  ingestedFiles: number;
  candidateLessons: number;
  bySystem: Array<{ system: string; lessons: number }>;
}> {
  const allSeeds = readSeeds() || [];
  const enabledSeeds = allSeeds.filter((s) => s.enabled !== false);

  const [manifest, dbLessons] = await Promise.all([
    readManifest(),
    (async () => {
      try {
        return db.lesson.findMany({
          where: { source: "autofork" },
          select: { system: true, active: true },
        });
      } catch (error) {
        // Provide actionable context on DB failure
        console.error("Failed to fetch autofork lessons from DB during status check. Check DB connection or 'autofork' source filter. Error:", error instanceof Error ? error.message : String(error));
        return [];
      }
    })()
  ]);

  const ingestedFiles = Object.keys(manifest || {}).length;

  const { candidateLessons, bySystemMap } = (dbLessons || []).reduce(
    (acc, lesson) => {
      const sys = lesson.system ?? "unknown";
      acc.bySystemMap.set(sys, (acc.bySystemMap.get(sys) ?? 0) + 1);
      if (lesson.active) {
        acc.candidateLessons++;
      }
      return acc;
    },
    { candidateLessons: 0, bySystemMap: new Map<string, number>() }
  );

  return {
    configured: allSeeds.length > 0,
    seedsCount: allSeeds.length,
    enabledSeeds: enabledSeeds.length,
    seeds: allSeeds.map((s) => ({ repo: s.repo, enabled: s.enabled !== false, reason: s.reason })),
    ingestedFiles,
    candidateLessons,
    bySystem: Array.from(bySystemMap.entries())
      .map(([system, lessons]) => ({ system, lessons }))
      .sort((a, b) => b.lessons - a.lessons),
  };
}