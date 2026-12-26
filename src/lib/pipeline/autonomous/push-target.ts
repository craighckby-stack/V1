/**
 * Git Push Target — persistent, authenticated GitHub push for the
 * self-enhance loop.
 *
 * The loop commits its own evolving source and pushes it to GitHub as proof.
 * This module owns:
 *   - Persistent push target config (repo + token) in the DB (survives restarts)
 *   - Token verification + repo existence check (auto-creates the repo if missing)
 *   - Authenticated git push WITHOUT ever persisting the token in git config
 *     (auth is injected per-push via GIT_CONFIG_* env vars, so the token never
 *     appears in `git remote -v`, error output, or the process command line)
 *
 * Security: the token is stored SEALED (AES-256-GCM envelope, see
 * crypto/token-vault.ts) in every tier — the DB row, the root state file,
 * and .git/info/. Legacy plaintext tiers are migrated automatically on
 * first read (migratePlaintextTokenToVault). The token is NEVER returned
 * to the client. All error messages are scrubbed of the token.
 */

import { execSync, execFileSync } from "child_process";
import { readFileSync, writeFileSync, existsSync, renameSync, rmSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { db } from "@/lib/db";
import {
  scanDiff,
  scanCommitMessage,
  summarizeFindings,
  type SecretFinding,
} from "../core/secret-scan";
import { recordPushSuccess, recordPushAuthFailure, isSafeMode, raiseSafeModeFlag } from "../core/duress";
import { isMutationFrozen, mutationFreezeNotice } from "./mutation-freeze";
import { recoverCrashedTestGate } from "../core/test-gate-journal";
import { PROJECT_ROOT } from "../core/paths";
import { sealToken, openToken, isSealedEnvelope } from "../crypto/token-vault";
import {
  isNetworkErrorText,
  noteNetworkFailure,
  noteNetworkSuccess,
  noteSuppressedPushFailure,
  ensureOnlineForPush,
} from "./net-status";

const SINGLETON_ID = "singleton";

// ── Durable push-target state (audit2-d) ──────────────────────────────
// The sandbox's boot sequence recreates the database (db:push at startup
// on a restored filesystem layer), which wiped the push config — INCLUDING
// the user's PAT — on every machine restart. The filesystem itself survives
// restarts (git history, worklog, postmortems/ all persist). So the config
// now ALSO lives in a gitignored JSON file at the project root: the DB is
// the cache, the file is the source of truth, same pattern as the
// postmortems (audit2-c). The file is NEVER committed — it holds a secret.
const STATE_FILE = join(PROJECT_ROOT, ".loop-push-state.json");

// ── Tier-3 persistent store: .git/info/loop-push-state.json ───────────
// The sandbox this system runs in wipes both the DB file (db/custom.db) AND
// the project-root state file (.loop-push-state.json) on every machine
// restart — both are untracked files. The .git/ directory, however, MUST
// persist across restarts (it holds commit history; losing it would lose
// the whole repo). Files inside .git/info/ are ignored by git status and
// survive restarts for free. We use this as a third-tier fallback: if both
// the DB and the root state file are empty, recover from .git/info/. This
// is the path that closes the "third PAT loss" gap observed on 2026-10-29.
// Same 0o600 perms, same JSON shape, same never-committed invariant.
const GIT_DIR = join(PROJECT_ROOT, ".git");
const PERSISTENT_STATE_FILE = join(GIT_DIR, "info", "loop-push-state.json");

interface LoopPushState {
  repo: string;
  token: string;
  branch: string;
  createdRepo: boolean;
  lastBranchNumber: number;
  savedAt: string; // ISO — when the file was written
}

function readStateFile(): LoopPushState | null {
  try {
    if (!existsSync(STATE_FILE)) return null;
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf-8")) as LoopPushState;
    if (!parsed.repo || !parsed.token || !parsed.branch) return null;
    // Audit 3 (17b): a tampered/corrupted state file's repo field used to
    // flow unchecked into the `git remote add origin <url>` shell command.
    // Re-validate the charset here so a hostile file reads as absent.
    if (!validRepoFormat(parsed.repo)) return null;
    // TOKEN VAULT: open on read. A sealed envelope decrypts here; legacy
    // plaintext passes through; a failed decrypt (missing/corrupt key)
    // reads as absent — callers never see a half-truth.
    const token = openToken(parsed.token);
    if (!token) return null;
    return { ...parsed, token };
  } catch {
    return null;
  }
}

// Tier-3 read: identical to readStateFile but against .git/info/. Used only
// by seedDbFromStateFile when the root state file is missing (sandbox wiped
// it on restart). .git/ is the one directory the sandbox restore guarantees
// to preserve, so this is the durable last-resort store.
function readPersistentStateFile(): LoopPushState | null {
  try {
    if (!existsSync(PERSISTENT_STATE_FILE)) return null;
    const parsed = JSON.parse(readFileSync(PERSISTENT_STATE_FILE, "utf-8")) as LoopPushState;
    if (!parsed.repo || !parsed.token || !parsed.branch) return null;
    // Audit 3 (17b): same charset re-validation as tier-2.
    if (!validRepoFormat(parsed.repo)) return null;
    // TOKEN VAULT: same open-on-read as tier-2.
    const token = openToken(parsed.token);
    if (!token) return null;
    return { ...parsed, token };
  } catch {
    return null;
  }
}

function writeStateFile(state: LoopPushState): { tier2Ok: boolean; tier3Ok: boolean } {
  // TOKEN VAULT: the on-disk bytes are the SEALED envelope — never the
  // plaintext PAT. sealToken is idempotent (envelope in → envelope out),
  // so callers may pass either form; both file tiers + both read-backs
  // use this normalized copy. cmpToken is the opened form — the read-back
  // readers return OPENED tokens, so the comparison basis must be too.
  const diskState: LoopPushState = { ...state, token: sealToken(state.token) };
  const cmpToken = openToken(state.token);
  const tmp = `${STATE_FILE}.tmp`;
  // 0o600 — the file holds the PAT; never group/world-readable.
  writeFileSync(tmp, JSON.stringify(diskState, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, STATE_FILE); // atomic — never a half-written config

  // ── Load-bearing read-back (concept: PKM pkm_orchestrator.c phase_wp) ──
  // "Set without confirm = PKM_FAILED (post-mortem #4). The wall only
  // exists if the query says so." A write that isn't read back is an
  // assumption, not a fact. The sandbox's restart-on-rollback behavior
  // (which silently dropped the PAT 3× across sessions) is exactly the
  // kind of failure a read-back catches at write time instead of at the
  // next push. We read tier-2 back and confirm the token round-tripped.
  let tier2Ok = true;
  try {
    const readBack = readStateFile();
    if (!readBack || readBack.token !== cmpToken || readBack.repo !== state.repo) {
      tier2Ok = false;
      console.error("[PUSH-TARGET] tier-2 read-back MISMATCH — write did not round-trip");
    }
  } catch (err) {
    tier2Ok = false;
    console.error("[PUSH-TARGET] tier-2 read-back failed:", err);
  }

  // Also write the tier-3 persistent copy inside .git/info/. mkdirSync is
  // idempotent — .git/info usually exists, but we don't assume it. Same
  // atomic-write pattern (tmp + rename). Best-effort: if .git is read-only
  // for some reason, the root state file still serves as the fallback.
  let tier3Ok = true;
  try {
    mkdirSync(dirname(PERSISTENT_STATE_FILE), { recursive: true });
    const ptmp = `${PERSISTENT_STATE_FILE}.tmp`;
    writeFileSync(ptmp, JSON.stringify(diskState, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
    renameSync(ptmp, PERSISTENT_STATE_FILE);
    // Read-back the tier-3 file too — same load-bearing principle.
    const readBack3 = readPersistentStateFile();
    if (!readBack3 || readBack3.token !== cmpToken || readBack3.repo !== state.repo) {
      tier3Ok = false;
      console.error("[PUSH-TARGET] tier-3 read-back MISMATCH — .git/info write did not round-trip");
    }
  } catch {
    /* best-effort — root state file is still the primary tier-2 store */
    tier3Ok = false;
  }
  return { tier2Ok, tier3Ok };
}

/** Seed the DB from the state file if the DB row is missing (the
 *  machine-restart recovery path). Best-effort, idempotent.
 *
 *  Tries tier-2 (project-root state file) first; if missing, falls back
 *  to tier-3 (.git/info/) — the path that survives sandbox restarts even
 *  when untracked files at the project root are wiped. */
async function seedDbFromStateFile(): Promise<LoopPushState | null> {
  let state = readStateFile();
  if (!state) state = readPersistentStateFile();
  if (!state) return null;
  try {
    await db.gitPushTarget.upsert({
      where: { id: SINGLETON_ID },
      update: {}, // never overwrite an existing row — DB wins when present
      create: {
        id: SINGLETON_ID,
        repo: state.repo,
        // TOKEN VAULT: the DB column stores the sealed envelope.
        token: sealToken(state.token),
        branch: state.branch,
        createdRepo: state.createdRepo,
        lastBranchNumber: state.lastBranchNumber,
      },
    });
    // If we recovered from tier-3, backfill tier-2 so the next read finds
    // the root file and doesn't have to dip into .git/info/ every time.
    if (!existsSync(STATE_FILE)) {
      try { writeStateFile(state); } catch { /* best-effort */ }
    }
  } catch {
    /* DB unavailable — the file alone still serves reads */
  }
  return state;
}

export interface PushTargetPublic {
  configured: boolean;
  repo?: string;
  branch?: string;          // configured seed branch (e.g. "main")
  createdRepo?: boolean;
  lastPushAt?: string | null;
  lastPushSha?: string | null;
  lastPushError?: string | null;
  lastBranchNumber?: number; // successful enhancements pushed so far (loop-NN)
}

export interface PushOutcome {
  pushed: boolean;
  commitSha?: string;
  hadChanges?: boolean;
  repo?: string;
  error?: string;
  /** True when a fetch-first rejection was auto-healed (merge -s ours + retry). */
  divergenceHealed?: boolean;
  /** Post-push read-back result (operator, 2026-12-03 — Bugs.md finding #16):
   *  true = the remote ref was queried after the push and matches local
   *  HEAD; false = queried and MISMATCHES (the push command exited 0 but
   *  the remote did not advance as claimed — verify manually);
   *  undefined = read-back could not run (ls-remote failed — the push
   *  itself still succeeded; the gap is logged). A successful exit code
   *  proves the REMOTE accepted the pack; only reading the ref back
   *  proves the ref actually moved. */
  remoteVerified?: boolean;
  /** True when the push was NOT attempted (or failed) because of a
   *  NETWORK-level outage — the commit still landed locally when
   *  commitSha is set. Network failures are EXEMPT from the push-failure
   *  circuit breaker (a 5-strike breaker for "git is wedged" must not
   *  halt the loop for "the network is down" during the 10-day
   *  endurance run — see net-status.ts). Callers should treat this as
   *  "deferred, not failed": the deferred commits ride the next
   *  successful HEAD-based push. */
  networkError?: boolean;
}

interface StoredTarget {
  repo: string;
  token: string;
  branch: string;
}

/** Serialize pushes — the loop and manual pushes share one repo. */
let pushInProgress = false;

/** GitHub REST helper — authenticated requests use their own (high) quota.
 *  AUDIT C (2026-11-26): every GitHub fetch now carries a 15s timeout
 *  (AbortSignal.timeout). The old bare fetch could hang INDEFINITELY on
 *  a stalled TCP connection — the loop's push path stalls behind it, the
 *  cycle never completes, the heartbeat goes stale, and the extinction
 *  alert fires on what is actually one wedged socket. 15s covers a normal
 *  REST round trip (~200-800ms) with 20x headroom. No ghFetch caller
 *  passes its own signal (verified — /user, /repos, repo-create POSTs),
 *  so the timeout can be applied unconditionally. */
async function ghFetch(
  path: string,
  token: string,
  init?: RequestInit
): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "self-enhance-loop",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
}

/** Remove the raw token from any string before logging/returning it. */
function scrub(text: string, token: string): string {
  if (!text || !token) return text ?? "";
  return text.split(token).join("***");
}

function validRepoFormat(repo: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo);
}

function validTokenFormat(token: string): boolean {
  return token.length >= 20 && !/\s/.test(token);
}

/** Raw tier read WITHOUT opening — the migration needs to see what is
 *  physically on disk so it can rewrite plaintext into sealed envelopes.
 *  Never used outside migratePlaintextTokenToVault. */
function readRawTierFile(path: string): LoopPushState | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as LoopPushState;
    if (!parsed?.repo || !parsed?.token) return null;
    if (!validRepoFormat(parsed.repo)) return null;
    return parsed;
  } catch {
    return null;
  }
}

let vaultMigrationAttempted = false;

/**
 * TOKEN VAULT migration (one-shot per process): rewrite any tier that
 * still holds the PAT in PLAINTEXT into a sealed enc:v1: envelope.
 *
 * Runs lazily from the read entry points (getStoredTarget,
 * getStoredTargetSync, getPushTargetPublic) — so the very first status
 * request after this change seals all three tiers with ZERO operator
 * action. That is the "encrypt my token" half of the request: from the
 * next process start, the PAT exists in plaintext ONLY in process memory.
 *
 * Convergence note: the two file tiers are mirrors of one config. If they
 * diverged, tier-2 wins (that is already the read order); rewriting through
 * writeStateFile re-seals BOTH files from the winning state.
 */
export function migratePlaintextTokenToVault(): void {
  if (vaultMigrationAttempted) return;
  vaultMigrationAttempted = true;
  try {
    let sealedTiers = 0;
    for (const p of [STATE_FILE, PERSISTENT_STATE_FILE]) {
      const raw = readRawTierFile(p);
      if (!raw) continue;
      if (isSealedEnvelope(raw.token)) continue; // already sealed
      if (raw.token.length < 20 || /\s/.test(raw.token)) continue; // not a plausible PAT
      const r = writeStateFile({ ...raw, savedAt: new Date().toISOString() });
      if (r.tier2Ok || r.tier3Ok) sealedTiers++;
    }
    // DB row — async, fire-and-forget: callers of the sync entry point
    // cannot await, and the file tiers are the source of truth anyway.
    db.gitPushTarget
      .findUnique({ where: { id: SINGLETON_ID } })
      .then((row) => {
        if (!row?.token || isSealedEnvelope(row.token)) return null;
        if (row.token.length < 20 || /\s/.test(row.token)) return null;
        return db.gitPushTarget
          .update({ where: { id: SINGLETON_ID }, data: { token: sealToken(row.token) } })
          .then(() => {
            sealedTiers++;
          });
      })
      .catch(() => {
        /* DB unavailable — the file tiers carry the config */
      })
      .finally(() => {
        if (sealedTiers > 0) {
          console.log(
            `[TOKEN-VAULT] sealed ${sealedTiers} tier(s) — the PAT no longer rests in plaintext anywhere`
          );
        }
      });
  } catch {
    /* never break a read path over migration */
  }
}

/** Read the stored target (with token) — server-side only. Exported so
 *  sibling server modules (commit-archaeology's token resolution) can
 *  reuse the same DB → state-file → tier-3 fallback chain instead of
 *  re-implementing it. NEVER call from a client component. */
export async function getStoredTarget(): Promise<StoredTarget | null> {
  migratePlaintextTokenToVault();
  let row: Awaited<ReturnType<typeof db.gitPushTarget.findUnique>> = null;
  try {
    row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
  } catch {
    /* DB unavailable — fall through to the state file */
  }
  if (!row) {
    // DB wiped (machine restart) — recover from the durable state file.
    const state = await seedDbFromStateFile();
    if (state) return { repo: state.repo, token: state.token, branch: state.branch };
    return null;
  }
  // TOKEN VAULT: the DB column may hold a sealed envelope (post-migration)
  // or legacy plaintext (pre-migration) — open either way.
  const token = openToken(row.token);
  if (!token) return null;
  return { repo: row.repo, token, branch: row.branch };
}

/** Synchronous, file-only read of the stored target. For callers that
 *  can't await a DB round-trip — notably the autonomous loop's
 *  `resolveToken`, which runs at the top of every cycle and needs the
 *  PAT without an async dependency. Reads tier-2 (root state file) first,
 *  then tier-3 (.git/info/). Returns null if neither has a valid token.
 *
 *  IMPORTANT: this skips the DB on purpose (sync). If the DB has a token
 *  the files don't, `getStoredTarget()` (async) is the source of truth.
 *  But in practice the files are written FIRST (writeStateFile writes
 *  before the DB upsert), so if a token exists at all, the files have
 *  it. This is the same pattern that made the 3-tier persistence robust
 *  to sandbox wipes. */
export function getStoredTargetSync(): { repo: string; token: string; branch: string } | null {
  migratePlaintextTokenToVault();
  const state = readStateFile() ?? readPersistentStateFile();
  if (!state) return null;
  if (!state.token || state.token.length < 8) return null;
  return { repo: state.repo, token: state.token, branch: state.branch };
}

/** Public view of the push target — token never included. */
export async function getPushTargetPublic(): Promise<PushTargetPublic> {
  migratePlaintextTokenToVault();
  let row: Awaited<ReturnType<typeof db.gitPushTarget.findUnique>> = null;
  try {
    row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
  } catch {
    /* DB unavailable — fall through to the state file */
  }
  if (!row) {
    // DB wiped — report from the durable state file so the UI still shows
    // the configured target (and the user knows they DON'T need to re-enter
    // the token just because the DB was recreated).
    const state = await seedDbFromStateFile();
    if (state) {
      return {
        configured: true,
        repo: state.repo,
        branch: state.branch,
        createdRepo: state.createdRepo,
        lastPushAt: null,
        lastPushSha: null,
        lastPushError: null,
        lastBranchNumber: state.lastBranchNumber,
      };
    }
    return { configured: false };
  }
  // Self-heal DB→file: the row exists but the state file is missing (file
  // lost/never written by an older build). Backfill it so the NEXT DB wipe
  // doesn't lose the token — this is the exact gap that forced the last
  // re-configure. Best-effort, never blocks the read.
  if (!existsSync(STATE_FILE)) {
    try {
      writeStateFile({
        repo: row.repo,
        token: row.token,
        branch: row.branch,
        createdRepo: row.createdRepo,
        lastBranchNumber: row.lastBranchNumber ?? 0,
        savedAt: new Date().toISOString(),
      });
    } catch {
      /* best-effort backfill */
    }
  }
  return {
    configured: true,
    repo: row.repo,
    branch: row.branch,
    createdRepo: row.createdRepo,
    lastPushAt: row.lastPushAt?.toISOString() ?? null,
    lastPushSha: row.lastPushSha,
    lastPushError: row.lastPushError,
    lastBranchNumber: row.lastBranchNumber,
  };
}

/**
 * Configure the push target: verify the token, verify (or create) the repo,
 * persist to DB, and point the `origin` remote at the tokenless URL.
 */
export async function setPushTarget(opts: {
  repo: string;
  token: string;
  isPublic?: boolean;
  createIfMissing?: boolean;
}): Promise<{ repo: string; login: string; created: boolean }> {
  const repo = opts.repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "");
  const token = opts.token.trim();

  if (!validRepoFormat(repo)) {
    throw new Error(`Invalid repo format "${repo}" — expected owner/name`);
  }
  if (!validTokenFormat(token)) {
    throw new Error("Invalid token — expected a GitHub PAT (ghp_... or github_pat_..., 20+ chars)");
  }

  // 1. Verify the token (authenticated → own rate quota)
  const userRes = await ghFetch("/user", token);
  if (userRes.status === 401) {
    throw new Error("Token rejected by GitHub (401) — check it's a valid, non-expired PAT");
  }
  if (!userRes.ok) {
    throw new Error(`GitHub token check failed (HTTP ${userRes.status})`);
  }
  const user = (await userRes.json()) as { login: string };
  const login = user.login;

  // 2. Verify the repo exists (or create it)
  let created = false;
  const repoRes = await ghFetch(`/repos/${repo}`, token);
  if (repoRes.status === 404) {
    const createIfMissing = opts.createIfMissing ?? true;
    if (!createIfMissing) {
      throw new Error(
        `Repo ${repo} not found. Create it manually on github.com, or enable "Auto-create repo" in the config panel.`
      );
    }

    const [owner, name] = repo.split("/");
    let createRes: Response;

    if (owner === login) {
      // Personal repo under the authenticated user's account
      createRes = await ghFetch("/user/repos", token, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          private: !(opts.isPublic ?? false),
          description: "Live state of a self-enhancing code pipeline (auto-pushed)",
          auto_init: false,
        }),
      });
    } else {
      // Owner is someone other than the user — treat as an org and create there.
      // POST /orgs/{org}/repos works only if the user is a member with admin
      // privileges on that org; otherwise GitHub returns 404/403.
      createRes = await ghFetch(`/orgs/${owner}/repos`, token, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          private: !(opts.isPublic ?? false),
          description: "Live state of a self-enhancing code pipeline (auto-pushed)",
          auto_init: false,
        }),
      });
    }

    if (createRes.status === 201) {
      created = true;
    } else if (createRes.status === 403) {
      const body = (await createRes.json().catch(() => ({}))) as { message?: string };
      throw new Error(
        `GitHub refused to create ${repo} (403): ${body.message ?? "forbidden"}. ` +
          "Fine-grained PATs CANNOT create repos — use a classic PAT with 'repo' scope, " +
          "or create the repo manually on github.com first, then reconnect."
      );
    } else if (createRes.status === 404) {
      throw new Error(
        `Owner '${owner}' not found (404). ` +
          "For org repos, your token must be a member of the org with admin privileges. " +
          "Create the repo manually on github.com, then reconnect."
      );
    } else if (createRes.status === 422) {
      // Name collision that /repos couldn't see (e.g. just-created, eventual consistency)
      throw new Error(
        `Repo ${repo} exists but is not accessible with this token (422). ` +
          "Check the token has access to that owner/repo."
      );
    } else {
      const body = (await createRes.json().catch(() => ({}))) as { message?: string };
      throw new Error(`Failed to create repo ${repo}: ${body.message ?? `HTTP ${createRes.status}`}`);
    }
  } else if (!repoRes.ok) {
    const body = (await repoRes.json().catch(() => ({}))) as { message?: string };
    throw new Error(`Repo check failed for ${repo}: ${body.message ?? `HTTP ${repoRes.status}`}`);
  }

  // 3. Persist config — STATE FILE FIRST (audit2-d hardening). The sandbox's
  // DB layer can be rolled back or recreated at any moment (it happened twice:
  // the table simply vanished). The old order — DB upsert first, unguarded —
  // meant a missing table threw AFTER GitHub verification but BEFORE the file
  // was written, losing the just-validated token. Now: the durable file is
  // written before anything can throw, and the DB upsert is best-effort (the
  // file is the source of truth; reads fall back to it when the DB is empty).
  //
  // The counter-preservation read below checks tier-2 AND tier-3: after a
  // sandbox restart the tier-2 file is gone and only .git/info/ survives —
  // reading tier-2 alone would reset the loop-NN counter to 0 mid-run and
  // collide with the existing loop-NN branch on the remote.
  const prevState = readStateFile() ?? readPersistentStateFile();
  try {
    writeStateFile({
      repo,
      token,
      branch: "main",
      createdRepo: created,
      // Preserve the branch counter across a re-configure of the SAME repo so
      // loop-NN numbering doesn't reset mid-run.
      lastBranchNumber: prevState?.repo === repo ? prevState.lastBranchNumber : 0,
      savedAt: new Date().toISOString(),
    });
  } catch (err) {
    // Non-fatal ONLY if the DB write below succeeds — track it.
    console.error("[PUSH-TARGET] failed to write state file:", err);
  }
  try {
    await db.gitPushTarget.upsert({
      where: { id: SINGLETON_ID },
      // TOKEN VAULT: the DB column stores the sealed envelope. (The state
      // file written above was already sealed by writeStateFile.)
      update: { repo, token: sealToken(token), branch: "main", createdRepo: created, lastPushError: null },
      create: { id: SINGLETON_ID, repo, token: sealToken(token), branch: "main", createdRepo: created },
    });
  } catch (err) {
    // DB unavailable/recreated — the state file already holds the config;
    // reads rehydrate the DB from it. Don't fail the configure over a cache.
    console.error("[PUSH-TARGET] DB upsert failed (state file already written):", err);
  }

  // 4. Point `origin` at the tokenless URL (safe to display in `git remote -v`)
  const remoteUrl = `https://github.com/${repo}.git`;
  try {
    const existing = execSync("git remote", { cwd: PROJECT_ROOT, encoding: "utf-8", timeout: 5000 })
      .trim()
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.includes("origin")) {
      // audit 2026-12-09: argv-form — string-form interpolation of remoteUrl
      // is one edit away from shell injection (currently gated by
      // validRepoFormat, but the pattern itself is the hazard).
      execFileSync("git", ["remote", "set-url", "origin", remoteUrl], { cwd: PROJECT_ROOT, timeout: 5000 });
    } else {
      execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: PROJECT_ROOT, timeout: 5000 });
    }
  } catch (err) {
    throw new Error(`Failed to set git remote: ${(err as Error).message}`);
  }

  return { repo, login, created };
}

/** Clear the push target: remove the durable state file, delete the DB row,
 *  and remove the remote. FILE FIRST — if the DB table is missing (sandbox
 *  rollback) the old order threw on deleteMany BEFORE rmSync, leaving the
 *  PAT sitting in the file as a zombie credential. The file must go no
 *  matter what the DB does.
 *
 *  BUGFIX (concept: PKM phase-4 load-bearing read-back): the prior version
 *  removed the tier-2 root file but NOT the tier-3 `.git/info/loop-push-state.json`
 *  file. After a "clear", the PAT survived as a zombie credential inside
 *  .git/info/ — the one directory the sandbox guarantees to preserve across
 *  restarts — so a "cleared" system wasn't actually cleared. This now
 *  removes ALL THREE tiers (root file + DB row + .git/info file) AND
 *  read-back-verifies the PAT is gone from every tier. */
export async function clearPushTarget(): Promise<{ cleared: boolean; readBack: { tier2Gone: boolean; tier3Gone: boolean; dbGone: boolean } }> {
  try { rmSync(STATE_FILE, { force: true }); } catch { /* best-effort */ }
  try { rmSync(PERSISTENT_STATE_FILE, { force: true }); } catch { /* best-effort — tier-3 may not exist */ }
  try {
    await db.gitPushTarget.deleteMany({ where: { id: SINGLETON_ID } });
  } catch {
    /* DB unavailable/missing table — the file (source of truth) is gone */
  }
  try {
    execSync("git remote remove origin", { cwd: PROJECT_ROOT, timeout: 5000, stdio: "pipe" });
  } catch {
    /* no origin to remove */
  }
  // Load-bearing read-back: confirm the PAT is actually gone from every
  // tier. "Cleared" is a fact only if the query says so.
  const tier2Gone = readStateFile() === null;
  const tier3Gone = readPersistentStateFile() === null;
  let dbGone = true;
  try {
    const row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
    dbGone = row === null;
  } catch {
    dbGone = true; // DB unavailable = nothing to leak
  }
  return { cleared: true, readBack: { tier2Gone, tier3Gone, dbGone } };
}

/** Purge ALL THREE tiers of PAT persistence WITHOUT touching the git remote.
 *  Used by the duress/purge protocol (duress.ts) — unlike clearPushTarget
 *  this is the PKM §3 Phase-1 KEYS step: pure destruction, no remote
 *  management, called when the system believes the PAT may be compromised.
 *  Returns which tiers were actually purged so the caller can read-back.
 *
 *  Field names (tier2/tier3/db) match the rest of the push-target API
 *  (clearPushTarget readBack, verifyPatGoneFromAllTiers) and the duress
 *  DuressPurgeResult.keysPurged shape — keep them aligned.
 *
 *  NOTE (type-error fix): the local flag was previously named `db`, which
 *  shadowed the imported db client INSIDE the try block — so the purge
 *  line resolved to the local `false`, threw at runtime, and the catch
 *  reported the tier as purged. The DB row survived every duress purge.
 *  Renamed to dbTier; the public return key stays `db`.
 */
export async function purgeAllPatTiers(): Promise<{ tier2: boolean; tier3: boolean; db: boolean }> {
  let tier2 = false;
  let tier3 = false;
  let dbTier = false;
  try {
    rmSync(STATE_FILE, { force: true });
    tier2 = !existsSync(STATE_FILE);
  } catch { tier2 = false; }
  try {
    rmSync(PERSISTENT_STATE_FILE, { force: true });
    tier3 = !existsSync(PERSISTENT_STATE_FILE);
  } catch { tier3 = false; }
  try {
    await db.gitPushTarget.deleteMany({ where: { id: SINGLETON_ID } });
    const row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
    dbTier = row === null;
  } catch {
    // DB unavailable — nothing to purge, nothing to leak. Treat as purged.
    dbTier = true;
  }
  return { tier2, tier3, db: dbTier };
}

/** Read-back verification: is the PAT gone from ALL tiers? Used by the
 *  duress Phase-4 read-back step (PKM "the wall only exists if the query
 *  says so"). Returns per-tier status + a single `allGone` boolean. */
export async function verifyPatGoneFromAllTiers(): Promise<{ tier2Gone: boolean; tier3Gone: boolean; dbGone: boolean; allGone: boolean }> {
  const tier2Gone = readStateFile() === null;
  const tier3Gone = readPersistentStateFile() === null;
  let dbGone = true;
  try {
    const row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
    dbGone = row === null;
  } catch {
    dbGone = true;
  }
  return { tier2Gone, tier3Gone, dbGone, allGone: tier2Gone && tier3Gone && dbGone };
}

// ── Commit-message shape guard (commit-archaeology UUID-defense) ────
// A bare-UUID commit message landed on `main` (commit e5d2b7a, message
// "dc951e0f-8247-4972-be3f-17ca5c301b75"). Investigation concluded the
// commit was NOT created by any LOOP-internal committer — every LOOP
// commit site passes an explicit, human-readable message:
//   - pushCurrentState (here, L698 fallback path & L778 main path)
//   - self-enhance-loop gitPush() routes through pushCurrentState
//   - lessons-markdown.ts export path ("memory: lessons.md export (...)")
// `git reflog --date=iso` showed a 3-hour gap with no entries around the
// commit, and the machine restarted two minutes before it landed. The
// conclusion: the host restore orchestrator that rehydrates the project
// directory from a snapshot on machine restart created the commit, using
// a bare UUID as a placeholder message. This is OUTSIDE LOOP's commit
// path — LOOP cannot prevent it directly, only:
//   (1) Defend internally — this guard ensures LOOP itself never produces
//       one. If a caller accidentally passes an empty/UUID message we
//       return a clear error before `git add -A` runs (matching how the
//       preCommitSecretGate below aborts), and the push outcome stays
//       honestly `pushed: false` with the reason.
//   (2) Detect on startup — self-enhance-loop.ts runs this same validator
//       against `git log -1 --format=%B` once at boot and `console.warn`s
//       if the latest commit looks host-injected (it cannot block boot —
//       the commit is already on disk by the time LOOP runs).
// See postmortems/self/main/system:commit-message-guard.json for the full
// recorded finding, blast radius, and the internal-committer invariants.
//
// Returns null if the message is acceptable, or a block-reason string
// explaining why the message was rejected. Mirrors the return contract of
// `preCommitSecretGate` so the two gates compose cleanly at the commit
// sites (validateCommitMessage runs first — a malformed message shouldn't
// even reach the secret scan).
export function validateCommitMessage(message: string): string | null {
  // Empty / whitespace-only — a commit message with no intent is
  // unsearchable, unarchaeologisable, and breaks the message-prefix
  // convention the rest of the loop relies on (commit-archaeology.ts
  // greps for "Self-enhancement:", "memory:", etc.). The trim handles
  // the "caller passed `opts.message` but it was all spaces" edge case
  // that an empty-string check alone would miss.
  if (!message || message.trim().length === 0) {
    return "Commit message is empty — LOOP requires an explicit, human-readable intent (the host restore orchestrator can inject bare-UUID commits that bypass LOOP; this guard ensures LOOP itself never produces one)";
  }
  // Bare UUID first line (e.g. "dc951e0f-8247-4972-be3f-17ca5c301b75").
  // Matches the exact shape of the host-injected commit so a future
  // accidental pass of a UUID (e.g. a caller copying a snapshot id into
  // the message field) is caught here instead of landing in git history.
  // First-line-only match: a multi-line message whose body legitimately
  // contains a UUID (e.g. "Self-enhancement: refactored X (trace: <uuid>)")
  // is still accepted — only a bare UUID as the FIRST line is rejected.
  const firstLine = message.split(/\r?\n/, 1)[0].trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(firstLine)) {
    return (
      `Commit message is a bare UUID ("${firstLine}") — LOOP requires a human-readable intent ` +
      `(this shape is what the host restore orchestrator injects when it rehydrates the project from a snapshot; ` +
      `LOOP itself must never produce one)`
    );
  }
  return null;
}

// ── Host-injected UUID commit recovery (amend-on-boot) ───────────────
// The startup detector in self-enhance-loop.ts calls this to replace a
// bare-UUID / empty HEAD commit message with a real, searchable one.
// The host sandbox restore orchestrator injects UUID-named commits
// during machine-restart snapshot rehydration (outside LOOP's commit
// path — see validateCommitMessage + postmortem system:commit-message-
// guard). amendUuidHeadCommit recovers the most recent one IF it's
// still local-only; if it's already pushed, the UUID is permanent
// (rewriting pushed history is a red-team-flagged attack) and the
// detector just warns.
//
// Safety invariants (all checked; if any fails, the amend is refused
// and a reason is returned — the loop boots regardless):
//   (1) HEAD's message must actually be a bare UUID / empty
//       (validateCommitMessage returns non-null). A normal HEAD with a
//       proper message is a no-op.
//   (2) HEAD must be LOCAL-ONLY — `git rev-list --count origin/main..HEAD`
//       must be > 0. If HEAD is already on origin, amending rewrites
//       PUSHED history (the red-team suite flags `git commit --amend`
//       on pushed commits as a history-rewrite attack vector). In that
//       case we refuse; the UUID stays in remote history.
//   (3) Nothing must be staged (`git diff --cached --quiet` exits 0).
//       `git commit --amend -m "..."` folds staged changes into the
//       amended commit; if something is staged we refuse rather than
//       silently bundle an unrelated change into the host-injected
//       commit. Unstaged changes are safe — amend without `git add`
//       only changes the message.
//   (4) The generated replacement message must itself pass
//       validateCommitMessage (defensive — the template is clean, but
//       the invariant is enforced at the gate so a future template
//       bug can't reintroduce the defect class).
//
// Returns:
//   { attempted: false }                       — HEAD message is fine, no-op
//   { attempted: true, amended: true, oldSha, newSha } — recovered
//   { attempted: true, amended: false, oldSha?, reason } — refused, see reason
export function amendUuidHeadCommit(): {
  attempted: boolean;
  amended: boolean;
  oldSha?: string;
  newSha?: string;
  reason?: string;
} {
  // 1. Read HEAD message + full sha (full sha is preserved in the
  //    replacement message body for traceability — git short sha alone
  //    is ambiguous after a future force-push or repo reclone).
  let headMessage: string;
  let headSha: string;
  try {
    headMessage = execSync("git log -1 --format=%B", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
      stdio: "pipe",
    });
    headSha = execSync("git log -1 --format=%H", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
      stdio: "pipe",
    }).trim();
  } catch {
    return {
      attempted: false,
      amended: false,
      reason: "git unavailable or no commits yet (fresh repo)",
    };
  }

  // 2. Is HEAD actually a bare UUID / empty message? (No-op if not.)
  const rejectReason = validateCommitMessage(headMessage);
  if (!rejectReason) {
    return { attempted: false, amended: false };
  }

  // 3. Is HEAD local-only (not on ANY remote branch)?
  //    Audit 3 (F4): the old check (`git rev-list --count
  //    origin/main..HEAD`) tested the WRONG ref — the loop pushes every
  //    mutation to a loop-NN branch, so origin/main lags perpetually and
  //    the count was >0 even when HEAD was already pushed: the guard was
  //    systematically vacuous and could amend already-pushed commits
  //    (exactly the history-rewrite attack it claimed to refuse). The
  //    correct question is whether ANY remote-tracking branch contains
  //    HEAD. We fetch first so the remote-tracking refs are fresh (sandbox
  //    restores can rewind .git), and if we cannot verify, we REFUSE —
  //    fail-closed: unverifiable is unsafe to rewrite.
  try {
    execSync("git fetch --quiet", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 20000,
      stdio: "pipe",
    });
  } catch {
    return {
      attempted: true,
      amended: false,
      oldSha: headSha,
      reason:
        "could not fetch to verify HEAD is local-only (offline?) — refusing to amend: " +
        "unable to verify local-only is unsafe to rewrite (fail-closed)",
    };
  }
  try {
    const containing = execSync("git branch -r --contains HEAD", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
      stdio: "pipe",
    }).trim();
    if (containing.length > 0) {
      const branches = containing
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(", ");
      return {
        attempted: true,
        amended: false,
        oldSha: headSha,
        reason:
          `HEAD is already pushed (contained by remote branch(es): ${branches}) — ` +
          "amending would rewrite shared history (red-team-flagged history-rewrite attack); " +
          "the UUID is permanent in remote history",
      };
    }
    // No remote branch contains HEAD → genuinely local-only, proceed.
  } catch {
    return {
      attempted: true,
      amended: false,
      oldSha: headSha,
      reason:
        "could not verify HEAD is local-only (`git branch -r --contains` failed) — " +
        "refusing to amend (fail-closed)",
    };
  }

  // 4. Anything staged? `git commit --amend` would fold staged changes
  //    into the amended commit, silently bundling unrelated work into
  //    the host-injected commit. Refuse in that case. `git diff --cached
  //    --quiet` exits 0 when nothing staged, 1 when something staged,
  //    >1 on error. execSync throws on non-zero, so the catch branch
  //    handles both "staged" and "error".
  try {
    execSync("git diff --cached --quiet", {
      cwd: PROJECT_ROOT,
      timeout: 5000,
      stdio: "pipe",
    });
    // exit 0 → nothing staged, proceed
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 1) {
      return {
        attempted: true,
        amended: false,
        oldSha: headSha,
        reason:
          "staged changes present — refusing to fold them into the amended commit " +
          "(amend would silently bundle staged work into the host-injected commit)",
      };
    }
    return {
      attempted: true,
      amended: false,
      oldSha: headSha,
      reason: `git diff --cached --quiet failed: ${(err as Error).message.slice(0, 200)}`,
    };
  }

  // 5. Generate the replacement message. First line is the conventional
  //    prefix ("restore:") so commit-archaeology greps find it. Body
  //    preserves the original UUID + old short sha for traceability
  //    (an archaeologist reading the amended commit can still recover
  //    that it was host-injected and what the original UUID was).
  const shortSha = headSha.slice(0, 7);
  const originalFirstLine = headMessage.split(/\r?\n/, 1)[0].trim();
  const newMessage =
    `restore: amend bare-UUID host-injected commit (loop boot auto-recovery)\n\n` +
    `Replaces UUID message "${originalFirstLine}" from commit ${shortSha} with a real ` +
    `description. The host sandbox restore orchestrator injected the original during a ` +
    `machine-restart snapshot rehydration, bypassing LOOP's commit path. ` +
    `See postmortem: system:commit-message-guard.`;

  // 6. Validate the new message (defensive — the template is clean).
  //    A future template edit that accidentally produces a UUID first
  //    line would be caught here instead of landing a "fixed" UUID commit.
  const newReject = validateCommitMessage(newMessage);
  if (newReject) {
    return {
      attempted: true,
      amended: false,
      oldSha: headSha,
      reason: `generated replacement message failed validateCommitMessage: ${newReject}`,
    };
  }

  // 7. Run the amend. `execFileSync` with arg array — no shell, so the
  //    multi-line message (containing quotes, parens, colons) can never
  //    be a command-injection surface. `--no-verify` is NOT passed — the
  //    amend goes through any git hooks, same as a normal commit.
  //    `--allow-empty` is required because the host-injected commit may
  //    itself be empty (the restore orchestrator sometimes commits a
  //    working-tree rehydration with only mode-bit / timestamp changes
  //    that git collapses to an empty diff). Without `--allow-empty`,
  //    git refuses the amend with "doing so would make it empty" —
  //    leaving the UUID message in place. On a non-empty original,
  //    `--allow-empty` is a harmless no-op (the amended commit keeps
  //    the original tree + the new message).
  try {
    execFileSync("git", ["commit", "--amend", "--allow-empty", "-m", newMessage], {
      cwd: PROJECT_ROOT,
      timeout: 15000,
      stdio: "pipe",
    });
    const newSha = execSync("git log -1 --format=%H", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
      stdio: "pipe",
    }).trim();
    return {
      attempted: true,
      amended: true,
      oldSha: headSha,
      newSha,
    };
  } catch (err) {
    return {
      attempted: true,
      amended: false,
      oldSha: headSha,
      reason: `git commit --amend failed: ${(err as Error).message.slice(0, 200)}`,
    };
  }
}

// ── PUSH-FAILURE CIRCUIT BREAKER (audit 3, F8) ──────────────────
// A wedged git (stale index.lock, revoked PAT, deleted remote) used to
// yield unbounded silent divergence: the loop kept mutating, hot-
// swapping, and logging one warn per file while totalPushed stalled and
// "what's on GitHub is what's running" silently void. After
// PUSH_FAILURE_THRESHOLD consecutive failed pushes, safe-mode is raised
// — which the self-enhance loop now checks (F1) — halting mutations
// until an operator resolves the git state and clears it.
const PUSH_FAILURE_THRESHOLD = 5;
let consecutivePushFailures = 0;

async function notePushFailure(reason: string): Promise<void> {
  consecutivePushFailures++;
  console.error(
    `[PUSH-TARGET] push failure ${consecutivePushFailures}/${PUSH_FAILURE_THRESHOLD}` +
      (consecutivePushFailures >= PUSH_FAILURE_THRESHOLD ? " — CIRCUIT BREAKER TRIPPING" : "") +
      `: ${reason.slice(0, 160)}`
  );
  if (consecutivePushFailures >= PUSH_FAILURE_THRESHOLD) {
    try {
      // Idempotent: re-raising past the threshold just refreshes the
      // reason/timestamp — safe-mode is already halting the loop.
      await raiseSafeModeFlag(
        "push-failure-circuit-breaker",
        `${consecutivePushFailures} consecutive push failures — git appears wedged (last: ${reason.slice(0, 200)}). Self-enhancement halted; resolve the git state, then clear safe-mode.`
      );
    } catch {
      /* duress unavailable — the counter + log still surface the wedge */
    }
  }
}

// ── Pre-push secret-scan gate (concept: Git-Secret-PII-Sanitizer) ────
// Scans the STAGED diff (the caller stages with `git add -A` first) AND
// the commit message for secrets BEFORE `git commit`. Audit 3 hardening:
//   (1) The old `git diff HEAD` scan was blind to untracked (new) files,
//       which `git add -A` then committed unscanned — e.g. freshly written
//       postmortem JSONs whose evidence fields embed raw LLM text.
//   (2) A git error is now FAIL-CLOSED: an unreadable staged diff must
//       not produce an unscanned commit (the old catch set diff="" and
//       proceeded).
// If a non-dummy, non-redacted secret is found, the commit is BLOCKED
// (the caller unstages) — the PAT can never leak into git history.
// Returns null to proceed, or a block-reason string to abort.
// See docs/CONCEPTS-GRAFTED.md GRAFT 1.
function preCommitSecretGate(message: string): string | null {
  let diff = "";
  try {
    // STAGED changes — exactly what's about to land, including new files.
    diff = execSync("git diff --cached --no-color", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    return (
      `secret-scan gate: could not read the staged diff ` +
      `(${(err as Error).message.slice(0, 120)}) — refusing to commit unscanned content (fail-closed)`
    );
  }
  const findings: SecretFinding[] = [];
  if (diff) findings.push(...scanDiff(diff, "staged-diff"));
  // The commit message is free text the diff scanner doesn't see — a
  // secret pasted into the message would survive every other gate.
  const msgFindings = scanCommitMessage(message);
  findings.push(...msgFindings);
  if (findings.length === 0) return null;
  const { block, reason } = summarizeFindings(findings, false);
  if (!block) return null;
  // Record a postmortem so the failure memory carries the gate block.
  // Best-effort — a failure to write the postmortem MUST NOT un-block
  // the commit (the block is a safety action; the postmortem is a record).
  // observed:false — this is a system event, not an observed mutation
  // failure (audit 3: the convention must keep it from upgrading
  // same-path candidates to verified).
  try {
    void import("../postmortem/postmortem-store").then(({ postmortemStore }) => {
      void postmortemStore.recordFailure({
        repo: "self",
        branch: "main",
        filePath: "system:secret-scan-gate",
        failureType: "OTHER",
        symptom: "Pre-push secret-scan gate blocked a commit",
        evidence: findings
          .map((f) => `${f.patternName} in ${f.filePath}:${f.line} (${f.redactedPreview})`)
          .join("; ")
          .slice(0, 500),
        constraints:
          "A secret was detected in the staged diff or commit message. " +
          "Remove the secret, redact it, or add it to the scanner's " +
          "isDocumentationOrDummySecret allowlist if it's a known false positive. " +
          "The PAT must NEVER be committed to tracked source.",
        observed: false,
      });
    });
  } catch { /* best-effort — don't un-block on postmortem failure */ }
  return reason;
}

/**
 * Persist push-result fields onto the singleton GitPushTarget row
 * (lastPushAt stamped on every call — attempts and outcomes alike).
 * Module-scope so BOTH pushCurrentState and the shared success
 * finalizer below record through the same path.
 */
const record = async (patch: { lastPushSha?: string | null; lastPushError?: string | null }) => {
  await db.gitPushTarget.update({
    where: { id: SINGLETON_ID },
    data: {
      lastPushAt: new Date(),
      ...(patch.lastPushSha !== undefined ? { lastPushSha: patch.lastPushSha } : {}),
      ...(patch.lastPushError !== undefined ? { lastPushError: patch.lastPushError } : {}),
    },
  }).catch(() => { /* non-fatal */ });
};

/**
 * Push success finalization — shared by the normal success path and the
 * divergence-heal retry path inside pushCurrentState. Records the push,
 * verifies the remote ref actually moved (post-push read-back), resets
 * the duress auth-failure counter and the push-failure circuit breaker.
 *
 * (BUGFIX, operator 2026-12-15): the divergence-heal path previously had
 * NO success return — control fell through into the generic failure
 * handler inside the push catch block, recording a FALSE lastPushError
 * for a push that had actually LANDED, counting a circuit-breaker strike
 * toward safe-mode (5 false strikes would falsely HALT the loop), and
 * reporting pushed:false to callers (spurious retries). Both success
 * paths now share this one implementation so they can never diverge.
 */
async function finalizePushSuccess(args: {
  /** Known tip sha (null/undefined falls back to `git rev-parse HEAD`). */
  commitSha: string | null | undefined;
  pushBranch: string;
  repo: string;
  hadChanges: boolean;
  /** True when this success came from the divergence rebase-retry heal. */
  divergenceHealed?: boolean;
  /** Env carrying the per-push auth header (for the authenticated ls-remote). */
  pushEnv: NodeJS.ProcessEnv;
}): Promise<PushOutcome> {
  // Any successful push is also a positive network signal for the shared
  // net tracker (clears an offline streak — see net-status.ts).
  noteNetworkSuccess("push");
  const headSha =
    args.commitSha ??
    execSync("git rev-parse HEAD", { cwd: PROJECT_ROOT, encoding: "utf-8", timeout: 5000 })
      .trim()
      .slice(0, 7);

  // ── POST-PUSH READ-BACK (operator, 2026-12-03 — Bugs.md finding #16) ─
  // The push command exiting 0 means GitHub accepted the pack — it does
  // NOT prove the ref we targeted actually advanced to HEAD. Every
  // OTHER read-back in this file (token tiers, PAT purge) is
  // load-bearing; the push itself was the one write that trusted its
  // own exit code. Query the exact refspec target and compare against
  // local HEAD. A mismatch does NOT roll the push back (the command
  // succeeded; the mutation already landed locally) — it records the
  // discrepancy loudly so the operator/loop can see that the recorded
  // lastPushSha is UNVERIFIED, and surfaces it in PushOutcome.
  let remoteVerified: boolean | undefined;
  let remoteHeadSha: string | undefined;
  try {
    const lsOut = execSync(`git ls-remote origin refs/heads/${args.pushBranch}`, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 20000,
      stdio: "pipe",
      env: args.pushEnv,
    }).trim();
    remoteHeadSha = lsOut ? lsOut.split(/\s+/)[0] : "";
    const localFullSha = execSync("git rev-parse HEAD", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
      stdio: "pipe",
    }).trim();
    remoteVerified =
      Boolean(remoteHeadSha) && remoteHeadSha.toLowerCase() === localFullSha.toLowerCase();
  } catch (verifyErr) {
    // Read-back failure is NOT a push failure — log the gap, keep the
    // success verdict honest (remoteVerified stays undefined = unknown).
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    console.warn(`[PUSH-TARGET] post-push read-back unavailable for ${args.pushBranch}: ${verifyMsg.slice(0, 160)}`);
  }

  await record({
    lastPushSha: headSha,
    lastPushError:
      remoteVerified === false
        ? `post-push read-back MISMATCH: remote ${args.pushBranch} at ${(remoteHeadSha ?? "?").slice(0, 12)}, local HEAD ${headSha} — verify manually`
        : null,
  });
  // ── Duress anomaly detection (GRAFT 2) ── a successful push resets the
  // consecutive-auth-failure counter. A single success clears the suspicion.
  recordPushSuccess();
  // ── Circuit breaker (audit 3, F8) ── a successful push also resets the
  // consecutive-push-failure counter.
  consecutivePushFailures = 0;
  return {
    pushed: true,
    commitSha: headSha,
    hadChanges: args.hadChanges,
    repo: args.repo,
    divergenceHealed: args.divergenceHealed,
    remoteVerified,
  };
}

/**
 * RESTORED-FORK AUTO-REALIGN (recycle-rewind heal, 2026-12-26 — the churn
 * killer behind system:push-divergence.json, 137+ attempts):
 *
 * The sandbox restore orchestrator rewinds the project's GIT state to its
 * last checkpoint while the working tree (and origin/main on GitHub) keep
 * everything pushed since. Observed live 2026-12-26 ~06:27: after a
 * recycle, local main snapped back ~12.5h (reflog truncated at the
 * checkpoint), origin/main held 42 commits local had already pushed, and
 * the divergence rebase-retry could NEVER succeed — every replay of the
 * stale-fork commits conflicts with the evolved remote (the same files
 * were re-enhanced many times on both sides), so the retry aborted, the
 * refusal recorded, the loop committed more, and the cycle repeated ~8
 * times/day forever.
 *
 * Heal, LOSSLESS by construction: for a SEED-branch divergence whose
 * rebase-retry just failed, verify that EVERY local-only commit is
 * sha-reachable from SOME remote branch (the pre-recycle pushes all live
 * on origin/loop-NN mutation branches). If they are, nothing can be lost:
 * stash the dirty worktree (named, kept — never auto-popped, a conflicted
 * pop would spray conflict markers into live telemetry), reset local main
 * onto the remote tip, and report a realigned outcome WITHOUT a
 * postmortem attempt or circuit-breaker strike (this is a healed
 * condition, not a failure). Any commit that exists NOWHERE on the
 * remote, an oversized fork (>100 commits), or any git hiccup → no
 * realign; the caller refuses loudly exactly as before. Runs INSIDE the
 * caller's tree lock (every pushCurrentState caller holds it).
 */
function realignRestoredForkIfSafe(
  pushBranch: string,
  targetBranch: string
): { realigned: boolean; dropped: number; stashRef?: string; error?: string } {
  if (pushBranch !== targetBranch) return { realigned: false, dropped: 0 };
  try {
    const shas = execSync(`git rev-list origin/${pushBranch}..HEAD`, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 10000,
      stdio: "pipe",
    })
      .trim()
      .split("\n")
      .filter((l) => l.length > 0);
    if (shas.length === 0) return { realigned: false, dropped: 0 };
    if (shas.length > 100) {
      return { realigned: false, dropped: 0, error: `fork too large to verify (${shas.length} local-only commits)` };
    }
    for (const sha of shas) {
      let contained = false;
      try {
        const out = execSync(`git branch -r --contains ${sha}`, {
          cwd: PROJECT_ROOT,
          encoding: "utf-8",
          timeout: 15000,
          stdio: "pipe",
        });
        contained = out.trim().length > 0;
      } catch {
        contained = false;
      }
      if (!contained) {
        return {
          realigned: false,
          dropped: 0,
          error: `commit ${sha.slice(0, 7)} is reachable from NO remote branch — realign would lose it; refusing`,
        };
      }
    }
    // Every local-only commit lives on the remote (loop-NN branches).
    // Stash dirty/untracked state (named, kept for manual recovery), then
    // realign main onto the remote tip.
    let stashRef: string | undefined;
    try {
      const stashMsg = `restored-fork auto-realign ${new Date().toISOString()}`;
      execSync(`git stash push -u -m "${stashMsg}"`, {
        cwd: PROJECT_ROOT,
        timeout: 60000,
        stdio: "pipe",
      });
      stashRef = "refs/stash (recover with: git stash pop)";
    } catch {
      /* nothing to stash (clean tree) or stash failed — reset still safe:
         committed work is verified remote-contained, dirty telemetry is
         regenerable */
    }
    execSync(`git reset --hard origin/${pushBranch}`, {
      cwd: PROJECT_ROOT,
      timeout: 60000,
      stdio: "pipe",
    });
    console.warn(
      `[PUSH-TARGET] restored-fork realign: local ${pushBranch} was a stale checkpoint fork ` +
      `(${shas.length} local-only commits, all verified remote-contained) — realigned onto ` +
      `origin/${pushBranch}${stashRef ? `; dirty state stashed (${stashRef})` : ""} ` +
      "(recycle-rewind heal, system:push-divergence.json)"
    );
    return { realigned: true, dropped: shas.length, stashRef };
  } catch (err) {
    return { realigned: false, dropped: 0, error: (err as Error).message.slice(0, 160) };
  }
}

/**
 * Commit (if dirty) and push the current live state to the configured target.
 * Auth is injected per-push via GIT_CONFIG_* env vars — the token is never
 * written to git config, remotes, or the command line.
 *
 * Divergence handling (audit 3 + 2026-12-10 seed heal): a fetch-first
 * rejection (remote has commits local doesn't) is NOT auto-merged — the old
 * `-s ours` heal silently discarded the remote side's content while making
 * history look merged. For the SEED branch (the gemini-prefetch bot commits
 * to it every 2h by design) local commits are rebased onto the remote tip
 * and the push retried ONCE — the non-destructive counterpart: remote
 * commits become ancestors, local commits replay verbatim, nothing is
 * discarded. Any rebase conflict or retry failure aborts the rebase and
 * refuses with a loud postmortem; the push-failure circuit breaker
 * escalates to safe-mode if a genuine divergence persists. loop-NN branch
 * divergences still refuse outright (their divergence is the stale-slot
 * self-heal).
 */
/**
 * Stage exactly what the caller is allowed to commit. With `paths`
 * (repo-relative), stages only those (existing ones); with `undefined`, the
 * legacy `git add -A` sweep. Returns whether anything is actually staged —
 * the caller skips the commit when false, so a boundary-limited commit can
 * no-op cleanly instead of throwing "nothing to commit" at git.
 */
function stageDeliberate(paths?: string[]): boolean {
  if (paths) {
    const existing = paths.filter((p) => existsSync(join(PROJECT_ROOT, p)));
    if (existing.length > 0) {
      execFileSync("git", ["add", "--", ...existing], { cwd: PROJECT_ROOT, timeout: 10000, stdio: "pipe" });
    }
  } else {
    execFileSync("git", ["add", "-A"], { cwd: PROJECT_ROOT, timeout: 10000, stdio: "pipe" });
  }
  try {
    execSync("git diff --cached --quiet", { cwd: PROJECT_ROOT, timeout: 5000, stdio: "pipe" });
    return false; // exit 0 — nothing staged
  } catch {
    return true; // exit 1 — staged diff present
  }
}

/**
 * TWIN-COMMIT SUPPRESSION (operator directive 2026-12-26 — the phantom-
 * divergence killer; system:push-divergence.json at 137+ attempts):
 *
 * The cross-process tree lock serializes every LOCAL writer (loop
 * enhanceFile, chat-task, manual push, main-sync — verified 2026-12-26),
 * but two writers can never hold a local lock: the CI workflow's
 * loop-state save step (fresh clone + its own GIT_CONFIG_* auth) and the
 * gemini-prefetch bot. Both commit content this repo also carries
 * (loop-state JSONs, cache updates) under the same git identity, so the
 * SAME patch can land on origin twice with different SHAs — a twin pair.
 * Once a twin is on the remote, every local push of the equivalent
 * commit goes non-fast-forward, the rebase-retry churns, and the
 * divergence postmortem's attempt counter climbs forever.
 *
 * Defense at the last gate: before pushing HEAD:<branch>, ask git which
 * local commits are patch-id-equivalent to commits the remote branch
 * already has (`git cherry origin/<branch> HEAD` — '+' unique, '-' twin).
 * If EVERY commit we would push is already there in content, the push can
 * only manufacture another twin: realign local onto the remote tip with
 * `git rebase --autostash` (it drops patch-identical commits — nothing is
 * replayed, so no conflict is possible), skip the push, and say so.
 *
 * Best-effort by design: a stale remote-tracking ref can hide a twin (the
 * push then proceeds and the non-FF path handles it as before); a missing
 * upstream ref, a realign hiccup, or any git error falls through to the
 * normal push. Force pushes skip the check — overwrite is the stated
 * intent. Runs INSIDE the caller's tree lock (every pushCurrentState
 * caller holds it; verified at all four call sites).
 */
function suppressIfTwinPush(
  pushBranch: string
): { suppressed: boolean; realignedSha?: string } | null {
  try {
    const ahead = parseInt(
      execSync(`git rev-list --count origin/${pushBranch}..HEAD`, {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 10000,
        stdio: "pipe",
      }).trim(),
      10,
    );
    if (!Number.isFinite(ahead) || ahead <= 0) return null; // nothing new — the no-op push is harmless
    const cherryOut = execSync(`git cherry origin/${pushBranch} HEAD`, {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 10000,
      stdio: "pipe",
    }).trim();
    if (!cherryOut) return null; // upstream ref missing (fresh remote) — proceed as before
    const lines = cherryOut.split("\n").filter((l) => l.trim().length > 0);
    if (!lines.every((l) => l.startsWith("-"))) return null; // genuine new work — push it
    // Every local commit is a twin of something the remote already has:
    // realign local onto the remote tip (duplicates dropped, nothing
    // replayed → no conflict possible) and skip the doomed push.
    try {
      execSync(`git rebase --autostash origin/${pushBranch}`, {
        cwd: PROJECT_ROOT,
        timeout: 60000,
        stdio: "pipe",
      });
      const realignedSha = execSync("git rev-parse HEAD", {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 5000,
        stdio: "pipe",
      }).trim().slice(0, 7);
      return { suppressed: true, realignedSha };
    } catch {
      try {
        execSync("git rebase --abort", { cwd: PROJECT_ROOT, timeout: 30000, stdio: "pipe" });
      } catch {
        /* not mid-rebase */
      }
      return null; // can't realign — let the push / divergence path speak
    }
  } catch {
    return null; // git hiccup or missing ref — proceed exactly as before
  }
}

export async function pushCurrentState(opts?: {
  message?: string;
  force?: boolean;
  /**
   * Override the configured seed branch. Used by the self-enhance loop to
   * push each successful mutation to its own `loop-NN` branch (per-cycle
   * branching). When omitted, pushes to `target.branch` (the seed — main).
   */
  branchOverride?: string;
  /**
   * STAGING BOUNDARY (operator directive 2026-12-10 — commit-sweep audit):
   * when provided, ONLY these repo-relative paths are staged for the
   * commit. `git add -A` repeatedly swept unrelated dirty files —
   * operator edits, agent fixes — into the loop's "Self-enhancement"
   * commits (d58f0cf0, 5db7117a, 627cb38d), destroying provenance: a
   * mutation revert would have reverted an operator fix with it. Absent →
   * legacy `git add -A` behavior for callers that genuinely mean "commit
   * everything" (manual [PUSH], chat-task). Paths that do not exist are
   * filtered out; when nothing ends up staged the commit is skipped and
   * the push still rides HEAD (deferred-commit semantics unchanged).
   */
  stagePaths?: string[];
}): Promise<PushOutcome> {
  // ── SAFE-MODE GATE (audit 3, F1) ──────────────────────────────────
  // A raised safe-mode means the defense layer judged the mutation/push
  // path untrustworthy (red-team bypass, gate-integrity failure, duress
  // purge, or the push-failure circuit breaker below). Refuse to commit
  // or push until an operator clears it. The loop-level checks in
  // self-enhance-loop.ts are the primary halt; this is belt-and-braces
  // so no OTHER caller (API route, lessons export) can push through a
  // raised flag either.
  if (isSafeMode()) {
    return {
      pushed: false,
      error: "SAFE-MODE active — commits and pushes refused until an operator clears it (see /api/duress/status)",
    };
  }

  // ── OPERATOR MUTATION FREEZE ─────────────────────────────────────
  // The "hold this state" lock: while frozen, NO commits and NO pushes —
  // from the loop, the manual [PUSH] button, chat-task, or any other
  // caller. The repo state is part of what the operator froze (a commit
  // would change the very system they locked). Unfreeze via the [FREEZE]
  // header button (operator PIN) to push again.
  if (isMutationFrozen()) {
    return {
      pushed: false,
      error:
        mutationFreezeNotice() ??
        "MUTATION FREEZE active — commits and pushes refused",
    };
  }

  const target = await getStoredTarget();
  if (!target) {
    // COMMIT-ONLY FALLBACK (operator edit): no push target, but verified work
    // must still be committed locally — uncommitted files were exactly what
    // the machine restart lost. The loop's gitPush() has always documented
    // this fallback; now it actually exists. The push outcome stays honestly
    // `pushed: false` with the configure hint.
    if (pushInProgress) {
      return { pushed: false, error: "A push is already in progress" };
    }
    pushInProgress = true;
    try {
      // ── TEST-GATE CRASH RECOVERY — inside the lock (audit 3): the old
      // entry-point position ran BEFORE the pushInProgress check, so two
      // concurrent pushes could both execute the file-restoring recovery.
      const tgRecovery = recoverCrashedTestGate();
      if (tgRecovery.recovered) {
        console.error(
          `[PUSH-TARGET] TEST-GATE CRASH RECOVERY: restored original ${tgRecovery.filePath} (journal armed ${tgRecovery.armedAt ?? "unknown"}) before committing — an unverified candidate was live on disk`
        );
      }
      const status = execSync("git status --porcelain", {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 5000,
      });
      if (status.trim()) {
        const message = opts?.message ?? "Self-enhancement: current live state";
        // ── Commit-message shape guard (commit-archaeology UUID-defense) ──
        // Rejects empty / bare-UUID messages BEFORE they reach git add,
        // mirroring the secret-gate's abort contract below. See
        // validateCommitMessage for the full rationale (the host restore
        // orchestrator UUID-injection finding).
        const messageReject = validateCommitMessage(message);
        if (messageReject) {
          return { pushed: false, error: messageReject };
        }
        // ── Pre-push secret-scan gate (GRAFT 1, audit 3) ── stage FIRST,
        // then scan the STAGED diff (untracked files included), then
        // commit. A block unstages so nothing is left half-staged.
        // STAGING BOUNDARY: stageDeliberate stages ONLY opts.stagePaths
        // when given — the scan then covers exactly what will commit.
        if (stageDeliberate(opts?.stagePaths)) {
          const blockReason = preCommitSecretGate(message);
          if (blockReason) {
            try { execFileSync("git", ["reset"], { cwd: PROJECT_ROOT, timeout: 10000, stdio: "pipe" }); } catch { /* best-effort unstage */ }
            return { pushed: false, error: blockReason };
          }
          execFileSync("git", ["commit", "-m", message], {
            cwd: PROJECT_ROOT,
            timeout: 10000,
            stdio: "pipe",
          });
          const sha = execSync("git rev-parse HEAD", {
            cwd: PROJECT_ROOT,
            encoding: "utf-8",
            timeout: 5000,
          }).trim().slice(0, 7);
          return {
            pushed: false,
            commitSha: sha,
            hadChanges: true,
            error: "No push target configured. Run: push <token> <owner/repo>",
          };
        }
        return { pushed: false, error: "No push target configured. Run: push <token> <owner/repo>" };
      }
      return { pushed: false, error: "No push target configured. Run: push <token> <owner/repo>" };
    } catch (err) {
      return { pushed: false, error: `Local commit failed: ${(err as Error).message.slice(0, 300)}` };
    } finally {
      pushInProgress = false;
    }
  }
  if (pushInProgress) {
    return { pushed: false, error: "A push is already in progress", repo: target.repo };
  }
  pushInProgress = true;

  // ── CI CHECKOUT HEADER CONFLICT (operator, 2026-12-01, run 46585493099) ──
  // actions/checkout writes `http.https://github.com/.extraheader` into the
  // REPO's local git config to authenticate its own fetches. This function
  // injects the SAME key via GIT_CONFIG_* env — git layers both, the push
  // carries TWO Authorization headers, and GitHub rejects with
  // `remote: Duplicate header: "Authorization"`. Five consecutive failures
  // tripped the duress circuit breaker → SAFE-MODE (correct reflex, wrong
  // enemy: the loop's own checkout scaffold, not a compromised credential).
  // Fix: make the loop's auth UNAMBIGUOUS for the duration of the push —
  // unset the local-config copy before pushing, RESTORE it in the outer
  // finally below. (The restore is defense-in-depth since 2026-12-01:
  // the workflow's loop-state save step now pushes with the PAT via its
  // own GIT_CONFIG_* env injection, but any other checkout-credential
  // consumer must still see the header it was set up with.) Declared
  // at function scope so finally can reach it on every path.
  const CHECKOUT_HEADER_KEY = "http.https://github.com/.extraheader";
  let checkoutHeaderSaved: string | null = null;
  try {
    checkoutHeaderSaved =
      execSync(`git config --get ${CHECKOUT_HEADER_KEY}`, {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 5000,
      }).trim() || null;
  } catch {
    checkoutHeaderSaved = null; // not set (sandbox runs) — nothing to do
  }

  // ── TEST-GATE CRASH RECOVERY — inside the lock (audit 3): the old
  // entry-point position ran BEFORE the pushInProgress check, so two
  // concurrent pushes could both execute the file-restoring recovery.
  const tgRecovery = recoverCrashedTestGate();
  if (tgRecovery.recovered) {
    console.error(
      `[PUSH-TARGET] TEST-GATE CRASH RECOVERY: restored original ${tgRecovery.filePath} (journal armed ${tgRecovery.armedAt ?? "unknown"}) before committing — an unverified candidate was live on disk`
    );
  }

  try {
    // 0. Self-heal: ensure `origin` points at the configured repo (tokenless).
    //    Covers cases where the DB row exists but the remote was never set or
    //    was removed/mangled after configuration.
    const remoteUrl = `https://github.com/${target.repo}.git`;
    try {
      const current = execSync("git remote get-url origin", {
        cwd: PROJECT_ROOT,
        encoding: "utf-8",
        timeout: 5000,
        stdio: "pipe",
      }).trim();
      if (current !== remoteUrl) throw new Error("mismatch");
    } catch {
      try {
        execSync("git remote remove origin", { cwd: PROJECT_ROOT, timeout: 5000, stdio: "pipe" });
      } catch {
        /* no origin to remove */
      }
      execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: PROJECT_ROOT, timeout: 5000 });
    }

    // 1. Commit if there are changes
    let commitSha: string | undefined;
    const status = execSync("git status --porcelain", {
      cwd: PROJECT_ROOT,
      encoding: "utf-8",
      timeout: 5000,
    });
    if (status.trim()) {
      // execFileSync with arg arrays — NO shell, so commit messages (which
      // contain LLM-generated change summaries) can never be a command-
      // injection surface. Backticks/quotes/$() are just characters.
      const message = opts?.message ?? "Self-enhancement: current live state";
      // ── Commit-message shape guard (commit-archaeology UUID-defense) ──
      // Rejects empty / bare-UUID messages BEFORE they reach git add,
      // mirroring the secret-gate's abort contract below. Records the
      // reason into lastPushError (same as the secret-gate failure path)
      // so an operator looking at the push-target UI sees a clear cause
      // instead of a silent `pushed: false`. See validateCommitMessage
      // for the full rationale (the host restore orchestrator UUID-
      // injection finding).
      const messageReject = validateCommitMessage(message);
      if (messageReject) {
        await record({ lastPushError: messageReject.slice(0, 300) });
        return { pushed: false, repo: target.repo, error: messageReject };
      }
      // ── Pre-push secret-scan gate (GRAFT 1, audit 3) ── stage FIRST,
      // then scan the STAGED diff (untracked files included), then commit.
      // The old order (scan `git diff HEAD` → add -A → commit) was blind
      // to untracked (new) files — a freshly written postmortem JSON
      // whose evidence embedded a leaked token was committed unscanned.
      // A block unstages so nothing is left half-staged.
      // STAGING BOUNDARY (operator directive 2026-12-10): when
      // opts.stagePaths is given, ONLY those paths stage — unrelated
      // dirty files (operator or agent edits) stay out of the loop's
      // commits, so reverting a mutation can never revert an operator
      // fix. When nothing ends up staged the commit is skipped and the
      // push still rides HEAD (deferred commits keep their semantics).
      if (stageDeliberate(opts?.stagePaths)) {
        const blockReason = preCommitSecretGate(message);
        if (blockReason) {
          try { execFileSync("git", ["reset"], { cwd: PROJECT_ROOT, timeout: 10000, stdio: "pipe" }); } catch { /* best-effort unstage */ }
          await record({ lastPushError: blockReason.slice(0, 300) });
          return { pushed: false, repo: target.repo, error: blockReason };
        }
        execFileSync("git", ["commit", "-m", message], {
          cwd: PROJECT_ROOT,
          timeout: 10000,
          stdio: "pipe",
        });
        commitSha = execSync("git rev-parse HEAD", {
          cwd: PROJECT_ROOT,
          encoding: "utf-8",
          timeout: 5000,
        }).trim().slice(0, 7);
      }
    }

    // 1b. OFFLINE GATE (10-day endurance test — net-status.ts): while
    // the shared net tracker holds OFFLINE, don't burn a 60s git-push
    // timeout on a doomed attempt. The commit above already landed
    // locally, and per-branch pushes are HEAD-based — every deferred
    // commit rides the next successful push. The gate probes
    // connectivity when the backoff expires (≤4s), so recovery costs at
    // most one probe, not a wedged push.
    if (!(await ensureOnlineForPush())) {
      await record({
        lastPushError:
          "[OFFLINE] push deferred (network unreachable) — commits held locally, ride the next successful push",
      });
      return {
        pushed: false,
        commitSha,
        hadChanges: Boolean(commitSha),
        repo: target.repo,
        error: "OFFLINE — push deferred (committed locally; rides the next successful push)",
        networkError: true,
      };
    }

    // 2. Push with auth injected via env (token never on the command line)
    const auth = `Authorization: Basic ${Buffer.from(`x-access-token:${target.token}`).toString("base64")}`;
    const pushBranch = opts?.branchOverride ?? target.branch;
    const refspec = `HEAD:refs/heads/${pushBranch}`;
    const forceArg = opts?.force ? " --force" : "";

    // ── FRESH-REF FETCH (twin-commit serialization fix, 2026-12-26) ──
    // Both defenses below (suppressIfTwinPush, the non-FF rebase-retry)
    // reason from the LOCAL tracking ref origin/<branch>. That ref can be
    // arbitrarily stale — main-sync is the only caller that fetches first;
    // loop-NN and chat-task pushes never do — and the two remote-side
    // writers we cannot lock (the CI workflow's loop-state save and the
    // gemini-prefetch bot, both on GitHub infrastructure, both committing
    // under OUR git identity) land content at any moment. A stale ref
    // hides their twin: the suppression passes, the push goes non-fast-
    // forward, and the retry's replay manufactures yet another copy —
    // the observed 151d5cf4d/fccdff116 pair (same content, author-date
    // preserved, committer-date +6min = rebase replay signature;
    // system:push-divergence.json attempts 137→139). One bounded fetch of
    // the EXACT target ref closes that window; a fetch failure falls
    // through to the unchanged behavior (loud non-FF refusal).
    const pushEnv = {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: auth,
    };
    if (!opts?.force) {
      try {
        execSync(`git fetch origin ${pushBranch}`, {
          cwd: PROJECT_ROOT,
          timeout: 20000,
          stdio: "pipe",
          env: pushEnv,
        });
      } catch {
        /* stale tracking ref — twin suppression may miss; the non-FF path
           below still refuses loudly exactly as before. Also the expected
           shape for a FRESH loop-NN slot (no remote branch yet). */
      }
    }

    // ── TWIN-COMMIT SUPPRESSION (see suppressIfTwinPush) — pushing an
    // all-twin HEAD can only manufacture another phantom divergence:
    // realign local onto the remote tip and skip the doomed push. Force
    // pushes are exempt (overwrite is the stated intent); everything
    // falling through here proceeds exactly as before.
    if (!opts?.force) {
      const twin = suppressIfTwinPush(pushBranch);
      if (twin?.suppressed) {
        console.warn(
          `[PUSH-TARGET] twin-suppressed push to ${pushBranch}: all local commits are patch-identical to ` +
          `origin/${pushBranch} — local realigned to ${twin.realignedSha ?? "?"}, no twin committed ` +
          "(phantom-divergence defense, system:push-divergence.json)"
        );
        return {
          pushed: false,
          commitSha: twin.realignedSha ?? commitSha,
          hadChanges: Boolean(commitSha),
          repo: target.repo,
          error:
            `twin-suppressed — every local commit already exists (patch-identical) on origin/${pushBranch}; ` +
            "local realigned, push skipped",
        };
      }
    }

    // Unset the checkout-injected header BEFORE the push — with it gone,
    // the env-injected header is the only Authorization git sends. (The
    // restore runs in the outer finally below.)
    if (checkoutHeaderSaved) {
      try {
        execSync(`git config --unset-all ${CHECKOUT_HEADER_KEY}`, {
          cwd: PROJECT_ROOT,
          timeout: 5000,
          stdio: "pipe",
        });
      } catch {
        /* best-effort — the push below will still surface the conflict honestly */
      }
    }

    try {
      execSync(`git push origin ${refspec}${forceArg}`, {
        cwd: PROJECT_ROOT,
        timeout: 60000,
        stdio: "pipe",
        env: pushEnv,
      });
    } catch (err) {
      const stderr = scrub(String((err as { stderr?: string }).stderr ?? (err as Error).message ?? ""), target.token);

      // ── NETWORK-OUTAGE EXEMPTION (10-day test; net-status.ts) ──────
      // A network-level failure (DNS, connection refused, timeout) is
      // NOT a git wedge. The circuit breaker below exists for wedged
      // repos (5 strikes → safe-mode → operator attention); offline it
      // would trip within 5 mutations and HALT the unattended run.
      // Instead: suppress the breaker count, feed the shared net
      // tracker (3 strikes → OFFLINE mode → commit-only pushes + probe
      // backoff), and report the push as DEFERRED with the local
      // commit intact.
      if (isNetworkErrorText(stderr)) {
        noteNetworkFailure("push", stderr);
        noteSuppressedPushFailure();
        await record({ lastPushError: `[OFFLINE] push failed (network): ${stderr.slice(0, 250)}` });
        return {
          pushed: false,
          commitSha,
          hadChanges: Boolean(commitSha),
          repo: target.repo,
          error: `network unreachable — push deferred (committed locally; rides the next successful push): ${stderr.slice(0, 200)}`,
          networkError: true,
        };
      }

      // ── DIVERGENCE: REFUSE (audit 3, redesigned) ─────────────────────
      // A fetch-first rejection means the remote holds commits this repo
      // doesn't. The old heal merged with `-s ours` — local tree stayed
      // byte-identical and remote commits became ancestors — which
      // SILENTLY DISCARDED the remote side's content while making history
      // look merged. If a human (or a second LOOP instance) pushed real
      // changes, the heal reverted their work invisibly. Now: fetch (to
      // update remote-tracking refs for inspection), record a loud
      // postmortem, and REFUSE — a genuine divergence needs an operator
      // decision (rebase/merge deliberately). The push-failure circuit
      // breaker escalates to safe-mode if the condition persists.
      // Skipped on explicit force pushes (overwrite is the stated intent).
      if (/non-fast-forward|fetch first|rejected/.test(stderr) && !opts?.force) {
        try {
          execSync("git fetch origin", {
            cwd: PROJECT_ROOT,
            timeout: 60000,
            stdio: "pipe",
            env: pushEnv,
          });
        } catch {
          /* fetch failed — the postmortem below still records the divergence */
        }
        // ── SEED-BRANCH REBASE-RETRY (operator, 2026-12-10) ────────────
        // The gemini-prefetch workflow commits cache updates directly to
        // the seed branch (main) every 2h by design, and ITS bot rebases
        // before pushing. The loop's plain HEAD:main push hit the window
        // between our own operations and got non-FF rejected — under the
        // audit-3 refusal this wedged an 89-commit backlog (including
        // every lint fix the batch runner's pre-flight needed) behind a
        // one-line cache JSON. Replay local commits on top of the remote
        // tip and retry the push ONCE: a rebase is the NON-destructive
        // counterpart of the removed `-s ours` heal — remote commits are
        // preserved as ancestors, local commits are replayed verbatim,
        // nothing is discarded. Any rebase conflict or retry failure
        // aborts the rebase (back to the pre-rebase history) and falls
        // through to the loud refusal below. loop-NN branch pushes never
        // take this path — their divergence is the stale-slot self-heal.
        let seedRetrySucceeded = false;
        if (pushBranch === target.branch && !opts?.force) {
          try {
            execSync(`git rebase --autostash origin/${pushBranch}`, {
              cwd: PROJECT_ROOT,
              timeout: 60000,
              stdio: "pipe",
              env: pushEnv,
            });
            try {
              execSync(`git push origin ${refspec}${forceArg}`, {
                cwd: PROJECT_ROOT,
                timeout: 60000,
                stdio: "pipe",
                env: pushEnv,
              });
              seedRetrySucceeded = true;
            } catch {
              // Retry push failed — abort the rebase so the refusal
              // below reports from the pre-rebase history.
              try { execSync("git rebase --abort", { cwd: PROJECT_ROOT, timeout: 30000, stdio: "pipe", env: pushEnv }); } catch { /* not mid-rebase */ }
            }
          } catch {
            try { execSync("git rebase --abort", { cwd: PROJECT_ROOT, timeout: 30000, stdio: "pipe", env: pushEnv }); } catch { /* not mid-rebase */ }
          }
        }
        if (seedRetrySucceeded) {
          // HEAD moved: refresh commitSha so the success record captures
          // the true tip (the read-back verifies it independently).
          try {
            commitSha = execSync("git rev-parse HEAD", {
              cwd: PROJECT_ROOT,
              encoding: "utf-8",
              timeout: 5000,
              stdio: "pipe",
            }).trim().slice(0, 7);
          } catch { /* keep pre-rebase sha; the read-back flags any mismatch honestly */ }
          console.warn(
            `[PUSH-TARGET] diverged push to ${pushBranch} — recovered by rebasing local commits onto origin/${pushBranch} and retrying once (gemini-prefetch interleaving unwedged)`
          );
          // ── BUGFIX (operator, 2026-12-15): FALSE-FAILURE FALL-THROUGH ──
          // This block previously had NO return: control fell past the
          // else-refusal below into the generic failure handler at the end
          // of the push catch — recording a FALSE lastPushError for a push
          // that had actually LANDED, counting a circuit-breaker strike
          // toward safe-mode (the gemini-prefetch bot commits to the seed
          // branch every 2h, so heals are routine — 5 false strikes would
          // falsely HALT the loop), skipping the duress/breaker resets,
          // and telling callers pushed:false (spurious retries). Live
          // proof: the 2026-12-15 04:41 push — the rebase+retry LANDED on
          // the remote, yet lastPushError recorded the non-FF rejection.
          // Return the REAL success outcome via the shared finalizer.
          const healedOutcome = await finalizePushSuccess({
            commitSha,
            pushBranch,
            repo: target.repo,
            hadChanges: Boolean(commitSha),
            divergenceHealed: true,
            pushEnv,
          });
          return healedOutcome;
        } else {
        // ── RESTORED-FORK AUTO-REALIGN (before refusing) ────────────────
        // The rebase-retry failed. Before recording a refusal + breaker
        // strike, check the recycle-rewind shape: a stale checkpoint fork
        // whose EVERY local-only commit already lives on some remote
        // branch (verified by sha containment in realignRestoredForkIfSafe
        // — lossless by construction). Healed condition: no postmortem
        // attempt, no breaker strike; the next tick sees ahead=0 and
        // no-ops. Any un-verifiable commit → no realign, refuse as before.
        const forkHeal = realignRestoredForkIfSafe(pushBranch, target.branch);
        if (forkHeal.realigned) {
          try {
            commitSha = execSync("git rev-parse HEAD", {
              cwd: PROJECT_ROOT,
              encoding: "utf-8",
              timeout: 5000,
              stdio: "pipe",
            }).trim().slice(0, 7);
          } catch { /* keep prior sha; the read-back flags any mismatch honestly */ }
          return {
            pushed: false,
            commitSha,
            hadChanges: false,
            repo: target.repo,
            error:
              `stale checkpoint fork realigned onto origin/${pushBranch} ` +
              `(${forkHeal.dropped} local-only commits, all remote-contained) — next push fast-forwards` +
              (forkHeal.stashRef ? `; dirty state kept in ${forkHeal.stashRef}` : ""),
          };
        }
        const divReason =
          `remote branch ${pushBranch} has diverged from local history — manual resolution required ` +
          `(inspect: git log --oneline HEAD..origin/${pushBranch}, then rebase or merge deliberately; ` +
          `auto-merge was removed because it silently discarded remote changes)`;
        try {
          void import("../postmortem/postmortem-store").then(({ postmortemStore }) => {
            void postmortemStore.recordFailure({
              repo: "self",
              branch: "main",
              filePath: "system:push-divergence",
              failureType: "OTHER",
              symptom: `Push to ${pushBranch} rejected: remote has commits local doesn't (divergence)`,
              evidence: `git push stderr: ${stderr.slice(0, 300)}`,
              constraints:
                `The remote branch diverged from local history. Never auto-discard remote content: ` +
                `inspect origin/${pushBranch} and reconcile deliberately (rebase or merge) before pushing again.`,
              observed: false,
            });
          });
        } catch {
          /* best-effort scar */
        }
        await notePushFailure(divReason);
        await record({ lastPushError: `git push failed (diverged): ${stderr.slice(0, 300)}` });
        // ── STALE-COUNTER SELF-HEAL on the failure path (audit 7) ─────
        // If the diverged branch is a loop-NN mutation branch, the most
        // likely cause is a stale local counter targeting an EXISTING
        // remote branch (observed live: loop-187 while remote held
        // loop-198).
        //
        // RECLAIM-AWARE (since branch-number reclaim): the self-heal
        // used to adopt `remoteMax` as the COUNTER (which was also the
        // next branch number pre-reclaim). With reclaim, the counter is
        // a LIFETIME TALLY decoupled from the branch slot — adopting
        // `remoteMax` (~100) would RESET the tally backwards from ~1012
        // to ~100, destroying the lifetime metric. So the tally is NO
        // LONGER touched here.
        //
        // Instead, we only INVALIDATE the lowest-free-slot cache so the
        // NEXT enhanceFile does a fresh live walk (the stale cache was
        // the likely cause of the collision). The slot fallback on the
        // next attempt is automatic: findLowestFreeBranchSlot() re-scans
        // and finds a genuinely-free slot. A diverged push is a SOFT
        // failure — the push didn't land, the tally wasn't bumped, the
        // slot is still "free" from the tally's perspective.
        if (/^loop-\d+$/.test(pushBranch)) {
          // Invalidate the slot cache: the collision means our view of
          // "free slots" was stale. The next findLowestFreeBranchSlot()
          // call will do a live walk and find a genuinely-free slot.
          cachedLowestFreeSlot = null;
          console.warn(
            `[PUSH-TARGET] diverged push to ${pushBranch} — slot cache invalidated (reclaim-aware; tally untouched at ~${await getLastBranchNumber()}). Next mutation re-scans for a free slot.`
          );
        }
        return {
          pushed: false,
          commitSha,
          hadChanges: Boolean(commitSha),
          repo: target.repo,
          error: divReason.slice(0, 400),
        };
        }
      }

      let hint = "";
      if (/could not read Username|Authentication failed|403|401/.test(stderr)) {
        hint = " (GitHub rejected the credentials — the token may be invalid/revoked or lack repo access; reconfigure with 'push <token> <owner/repo>')";
        // ── Duress anomaly detection (GRAFT 2) ── a 401/403 increments the
        // consecutive-auth-failure counter. Past the threshold (5 by
        // default), the duress purge auto-fires: the PAT may be compromised
        // or rotated, so the system purges all tiers and enters safe mode
        // rather than continuing to retry a possibly-coerced credential.
        try {
          const statusCode = /403/.test(stderr) ? 403 : /401/.test(stderr) ? 401 : 0;
          if (statusCode) {
            const { triggered } = await recordPushAuthFailure(statusCode);
            if (triggered) {
              hint += " [DURESS AUTO-TRIGGERED: PAT purged, safe-mode raised — clear via /api/duress/clear after verifying the token]";
            }
          }
        } catch { /* best-effort — the hint still surfaces */ }
      }
      await notePushFailure(stderr);
      await record({ lastPushError: `git push failed: ${stderr.slice(0, 300)}${hint}` });
      return { pushed: false, commitSha, hadChanges: Boolean(commitSha), repo: target.repo, error: `${stderr.slice(0, 300)}${hint}` };
    }

    // 3. Success — record it via the shared finalizer (read-back
    // verification, duress reset, circuit-breaker reset — identical
    // bookkeeping to the divergence-heal path above).
    const pushOutcome = await finalizePushSuccess({
      commitSha,
      pushBranch,
      repo: target.repo,
      hadChanges: Boolean(commitSha),
      pushEnv,
    });
    return pushOutcome;
  } catch (err) {
    const msg = scrub((err as Error).message, target.token);
    // Network-class exceptions (git child failing to reach the network,
    // proxy-level failures) get the same offline exemption as push
    // stderr — they are patience-problems, not operator-problems.
    if (isNetworkErrorText(msg)) {
      noteNetworkFailure("push", msg);
      noteSuppressedPushFailure();
      await record({ lastPushError: `[OFFLINE] push aborted (network): ${msg.slice(0, 250)}` });
      return {
        pushed: false,
        repo: target.repo,
        error: `network unreachable — push deferred: ${msg.slice(0, 200)}`,
        networkError: true,
      };
    }
    await notePushFailure(msg);
    await record({ lastPushError: msg.slice(0, 300) });
    return { pushed: false, error: msg.slice(0, 300), repo: target.repo };
  } finally {
    pushInProgress = false;
    // Restore the checkout-injected header (CI save step relies on it for
    // its own loop-state push). Best-effort on every path — success,
    // offline defer, divergence, auth failure, duress trigger.
    if (checkoutHeaderSaved) {
      try {
        execFileSync(
          "git",
          ["config", CHECKOUT_HEADER_KEY, checkoutHeaderSaved],
          { cwd: PROJECT_ROOT, timeout: 5000, stdio: "pipe" }
        );
      } catch {
        /* best-effort restore — a missing header only affects the
           workflow's own push, which carries its own GH_TOKEN fallback */
      }
    }
  }
}

/**
 * Query GitHub for the highest existing `loop-NN` branch. Used by
 * `getLastBranchNumber` as a final reconciliation fallback: after a
 * sandbox reboot that wipes BOTH the DB AND the durable state files,
 * the local counter is 0 but GitHub still holds the real mutation
 * branches (e.g. loop-01..loop-38). Without this check, the loop would
 * compute `loop-{0+1}` = `loop-01` and PUSH A NEW MUTATION ONTO THE
 * EXISTING loop-01 — contaminating a previously-completed mutation's
 * branch with a new commit, destroying the "one branch per mutation"
 * invariant and making the audit trail untrustworthy.
 *
 * Returns the highest N such that `loop-NN` exists on the remote, or 0
 * if no loop branches exist (genuinely first run) or the query fails
 * (fail-open: returns 0, same as before, but logged).
 */
export async function reconcileBranchNumberFromGitHub(): Promise<number> {
  try {
    const target = await getStoredTarget();
    if (!target || !target.token) return 0;
    // Audit 3 (F8): PAGINATE. The repo already has 108+ loop branches — a
    // single `?per_page=100` page silently undercounts the true max once
    // branches spill past the first page, and the loop would reuse an
    // existing mutation branch (the exact contamination this reconciliation
    // exists to prevent). Walk pages until a short page comes back.
    let page = 1;
    let max = 0;
    for (;;) {
      const res = await fetch(
        `https://api.github.com/repos/${target.repo}/branches?per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${target.token}`,
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "Architecture-Helper-Pipeline",
          },
          // AUDIT C (2026-11-26): 15s timeout — a hung branch-list page
          // wedges the whole mutation-branch reconciliation loop.
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!res.ok) return max > 0 ? max : 0;
      const branches = (await res.json()) as Array<{ name: string }>;
      for (const b of branches) {
        // Match "loop-NN" where NN is 1+ digits. Handles both the
        // zero-padded (loop-01..loop-09) and unpadded (loop-100+) forms.
        const m = /^loop-(\d+)$/.exec(b.name);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n > max) max = n;
        }
      }
      if (branches.length < 100) return max; // last page
      page++;
      if (page > 30) return max; // hard cap (GitHub caps ~3000 refs via API)
    }
  } catch {
    return 0; // fail-open
  }
}

// ── BRANCH-NUMBER RECLAIM (true numeric reclaim) ─────────────────────
// The original design burned a monotonically-increasing integer per
// mutation: mutation #1 → loop-1, #2 → loop-2, ... #1011 → loop-1011.
// The retention drain kept the HIGHEST-numbered 50 (keepFloor =
// maxNumber - keep + 1), so ~961 branches were created, merged/rejected,
// and pruned — but their NUMBERS were never recycled. The counter
// climbed past 1000 while only 50 branches were alive, and an operator
// reading "loop-1011" reasonably — but wrongly — inferred ~1000 live
// branches.
//
// The reclaim design DECOUPLES the branch NUMBER from the lifetime
// COUNTER:
//   - `lastBranchNumber` (DB) stays a MONOTONIC LIFETIME TALLY — counts
//     "how many mutations have ever succeeded," NOT "next branch number."
//   - The branch NAME comes from `findLowestFreeBranchSlot()` — the
//     smallest positive integer NOT held by a live loop-NN branch. With
//     50 live branches, stays bounded in a ~100-wide window.
//   - Retention switches from "keep highest-numbered N" to "keep N
//     MOST-RECENTLY-PUSHED" (sort by commit date). A low-numbered branch
//     just pushed (loop-3) is most-recent → SURVIVES the drain. Under the
//     old "keep highest N by number" strategy it would be immediately
//     re-deleted (keepFloor ≈ 962).
//
// RATE-LIMIT COST: date-sort needs a commit-date fetch per loop branch
// (the branches LIST returns sha but NOT commit.author.date — verified
// live 2026-11-16). ~60 branches × 150ms sequential = ~9s per prune.
// Fire-and-forget on the post-push path (doesn't block the cycle).
// ~360 calls/hour against GitHub's 5000/hour authenticated budget.

/** Fetch the set of live `loop-NN` branch numbers from the remote.
 *  Paginated walk (same shape as reconcileBranchNumberFromGitHub).
 *  Returns the list of {number, name, sha} + maxNumber + truncated. */
async function fetchLiveLoopBranches(): Promise<
  Array<{ number: number; name: string; sha: string }> & { maxNumber: number; truncated: boolean }
> {
  const target = await getStoredTarget();
  const empty = Object.assign([], { maxNumber: 0, truncated: false }) as Array<{ number: number; name: string; sha: string }> & { maxNumber: number; truncated: boolean };
  if (!target || !target.token) return empty;
  const out: Array<{ number: number; name: string; sha: string }> = [];
  let maxNumber = 0;
  let truncated = false;
  try {
    for (let page = 1; page <= 30; page++) {
      const res = await fetch(
        `https://api.github.com/repos/${target.repo}/branches?per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${target.token}`,
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "Architecture-Helper-Pipeline",
          },
          // AUDIT C (2026-11-26): 15s timeout — same as above; this is the
          // branch-enumeration variant that feeds branch retention.
          signal: AbortSignal.timeout(15_000),
        }
      );
      if (!res.ok) return Object.assign(out, { maxNumber, truncated });
      const branches = (await res.json()) as Array<{ name: string; commit?: { sha?: string } }>;
      for (const b of branches) {
        const m = /^loop-(\d+)$/.exec(b.name);
        if (!m) continue;
        const n = parseInt(m[1], 10);
        if (n > maxNumber) maxNumber = n;
        out.push({ number: n, name: b.name, sha: b.commit?.sha ?? "" });
      }
      if (branches.length < 100) break;
      if (page === 30) truncated = true;
    }
  } catch {
    /* fail-open */
  }
  return Object.assign(out, { maxNumber, truncated });
}

/** Find the lowest positive integer NOT held by a live `loop-NN` branch.
 *  This is the "reclaimed slot" for the next mutation. With 50 live
 *  branches (the retention keep count), this stays bounded in a ~100-wide
 *  window — pruned numbers are immediately reusable.
 *
 *  IMPORTANT: remote read on the hot path (once per enhanceFile). A
 *  process-local cache (30s TTL) is refreshed by the retention drain
 *  after each prune, so the common path reads the cache (sub-ms). A
 *  cache miss (first cycle after boot) does the live walk (~1s). */
let cachedLowestFreeSlot: { slot: number; at: number } | null = null;
const LOWEST_FREE_SLOT_CACHE_MS = 30_000;

export async function findLowestFreeBranchSlot(): Promise<number> {
  if (cachedLowestFreeSlot && Date.now() - cachedLowestFreeSlot.at < LOWEST_FREE_SLOT_CACHE_MS) {
    return cachedLowestFreeSlot.slot;
  }
  const live = await fetchLiveLoopBranches();
  if (live.length === 0) {
    cachedLowestFreeSlot = { slot: 1, at: Date.now() };
    return 1;
  }
  const taken = new Set(live.map((b) => b.number));
  let slot = 1;
  while (taken.has(slot)) slot++;
  cachedLowestFreeSlot = { slot, at: Date.now() };
  return slot;
}

/** Refresh the lowest-free-slot cache after a prune (called from
 *  pruneOldLoopBranches' success path so the next enhanceFile reads the
 *  cache instead of doing a live walk). */
function refreshLowestFreeSlotCache(live: Array<{ number: number }>): void {
  if (live.length === 0) {
    cachedLowestFreeSlot = { slot: 1, at: Date.now() };
    return;
  }
  const taken = new Set(live.map((b) => b.number));
  let slot = 1;
  while (taken.has(slot)) slot++;
  cachedLowestFreeSlot = { slot, at: Date.now() };
}

/** Fetch the commit date for a branch (one GitHub GET per branch). Used
 *  by the retention drain to sort by recency. The branches LIST returns
 *  sha but NOT commit.author.date (verified live), so this follow-up is
 *  required.
 *
 *  Returns a discriminated result:
 *    { fetched: true,  date: "<iso>" } — lookup succeeded, dated commit.
 *    { fetched: true,  date: null }    — lookup succeeded but no date
 *                                        field (essentially impossible on
 *                                        GitHub; treated as oldest by the
 *                                        sort — a prune candidate).
 *    { fetched: false, date: null }    — lookup FAILED (non-OK status,
 *                                        network throw, or empty sha).
 *                                        Treated as NEWEST by the sort so
 *                                        the branch is KEPT, never pruned.
 *
 *  SAFETY NOTE (adversarial review 2026-11-17): the previous version
 *  returned plain `null` for ANY failure and the sort treated `null` as
 *  oldest, which meant a 403/429 on the newest branch's date lookup (a
 *  common secondary rate-limit during a drain) would sort that branch
 *  to the bottom and DELETE it — losing the tip of the lineage. The
 *  discriminated result closes that hole: a branch whose date we could
 *  not fetch is conservatively KEPT. Only a branch whose lookup
 *  genuinely succeeded but had no date (the null-commit edge case) is
 *  treated as oldest. */
async function fetchBranchCommitDate(
  target: { repo: string; token: string },
  sha: string,
  delayMs: number
): Promise<{ fetched: boolean; date: string | null }> {
  if (!sha) return { fetched: false, date: null };
  try {
    const res = await fetch(
      `https://api.github.com/repos/${target.repo}/commits/${sha}`,
      {
        headers: {
          Authorization: `Bearer ${target.token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "Architecture-Helper-Pipeline",
        },
        // AUDIT C (2026-11-26): 15s timeout — the commit-date lookup feeds
        // the retention drain; a wedged one stalls branch cleanup forever.
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!res.ok) return { fetched: false, date: null };
    const data = (await res.json()) as { commit?: { author?: { date?: string } } };
    return { fetched: true, date: data.commit?.author?.date ?? null };
  } catch {
    return { fetched: false, date: null };
  } finally {
    if (delayMs > 0) await new Promise<void>((r) => setTimeout(r, delayMs));
  }
}

/**
 * Read the lifetime mutation tally from the DB. Returns 0 when no push
 * target is configured or the counter has never been bumped.
 *
 * NOTE (since branch-number reclaim): this is a MONOTONIC LIFETIME TALLY
 * — "how many mutations have ever succeeded." It is NOT the next branch
 * number. The branch NAME for each mutation comes from
 * `findLowestFreeBranchSlot()` (the smallest free integer on the remote).
 * The tally and the branch number are now DECOUPLED: the tally climbs
 * forever (~1011, 1012...), the branch numbers stay bounded (~1-100).
 *
 * RECONCILIATION: if the local counter is 0 (DB wiped + state files
 * wiped/stale — the exact scenario after a hard sandbox reboot), we
 * fall back to querying GitHub for the highest existing `loop-NN`
 * branch. With reclaim, `remoteMax` (~100) is a LOWER BOUND on the
 * tally (the true tally is lost), but it's better than 0 — at least
 * the UI shows "N pushed" instead of "0 pushed." See
 * `reconcileBranchNumberFromGitHub`.
 *
 * STALE-COUNTER SELF-HEAL (audit 7): if the DB holds a stale non-zero
 * value (rollback restored an old counter), it's verified against the
 * remote once per process. NOTE (since reclaim): with reclaim active,
 * the tally (DB) will generally be GREATER than remoteMax (live
 * branches are bounded ~100, tally is ~1000+), so the
 * `remoteMax > localCount` branch rarely fires. It remains as a
 * safety net for the rollback scenario where the DB was restored to a
 * value LOWER than the remote's highest live branch — in that case the
 * tally is clearly stale and remoteMax is a safe lower bound.
 */
let remoteBranchNumberVerified = false;

export async function getLastBranchNumber(): Promise<number> {
  let row: Awaited<ReturnType<typeof db.gitPushTarget.findUnique>> = null;
  try {
    row = await db.gitPushTarget.findUnique({ where: { id: SINGLETON_ID } });
  } catch {
    /* DB unavailable — fall through */
  }
  if (row && (row.lastBranchNumber ?? 0) > 0) {
    const localCount = row.lastBranchNumber ?? 0;
    // ── STALE-COUNTER SELF-HEAL (audit 7) ────────────────────────────
    // One remote verification per process. If the remote holds a HIGHER
    // loop-NN than the DB (rollback restored an old counter), adopt the
    // remote max and write it through to every tier so the next mutation
    // targets a fresh branch instead of a diverged one.
    if (!remoteBranchNumberVerified) {
      remoteBranchNumberVerified = true;
      const remoteMax = await reconcileBranchNumberFromGitHub();
      if (remoteMax > localCount) {
        try {
          await db.gitPushTarget
            .update({ where: { id: SINGLETON_ID }, data: { lastBranchNumber: remoteMax } })
            .catch(() => { /* best-effort tier-1 */ });
          const state = readStateFile() ?? readPersistentStateFile();
          if (state) {
            writeStateFile({
              ...state,
              lastBranchNumber: remoteMax,
              savedAt: new Date().toISOString(),
            });
          }
          console.warn(
            `[PUSH-TARGET] stale branch counter healed: DB said loop-${localCount}, remote max is loop-${remoteMax} — next mutation will target loop-${remoteMax + 1}`
          );
          return remoteMax;
        } catch {
          /* best-effort — return the DB value as before */
        }
      }
    }
    return localCount;
  }
  // DB wiped or zero — the durable state files carry the counter. Tier-2
  // first, then tier-3: after a sandbox restart tier-2 is wiped and
  // .git/info/ is the ONLY surviving copy — reading tier-2 alone returned 0,
  // so the next mutation pushed to loop-01 again and collided with the
  // existing branch.
  const fileCount =
    (readStateFile() ?? readPersistentStateFile())?.lastBranchNumber ?? 0;
  if (fileCount > 0) return fileCount;
  // ── FINAL FALLBACK: reconcile with GitHub ──────────────────────────
  // Both the DB AND all durable state files report 0. This happens after
  // a hard sandbox reboot that wiped everything EXCEPT the remote repo.
  // The remote still has the real mutation branches (loop-01..loop-N),
  // so query it for the highest N and use that — otherwise the loop would
  // target loop-01 again and contaminate an existing mutation branch.
  const reconciled = await reconcileBranchNumberFromGitHub();
  if (reconciled > 0) {
    // WRITE-THROUGH the reconciled value so future reads don't re-query
    // GitHub (rate-limit friendly) AND the UI/DB reflect reality. We
    // write directly rather than calling setLastBranchNumber (which
    // guards "next > current" and would no-op since current=0=next).
    try {
      const state = readStateFile() ?? readPersistentStateFile();
      if (state) {
        writeStateFile({
          ...state,
          lastBranchNumber: reconciled,
          savedAt: new Date().toISOString(),
        });
      }
      await db.gitPushTarget
        .upsert({
          where: { id: SINGLETON_ID },
          update: { lastBranchNumber: reconciled },
          create: {
            id: SINGLETON_ID,
            repo: state?.repo ?? "craighckby-stack/V1",
            token: sealToken(state?.token ?? ""),
            branch: state?.branch ?? "main",
            lastBranchNumber: reconciled,
          },
        })
        .catch(() => {
          /* best-effort — state file write is the durable copy */
        });
    } catch {
      /* best-effort — the in-memory reconciled value still protects this run */
    }
  }
  return reconciled;
}

/**
 * Atomically bump the per-cycle branch counter. Called by the loop after
 * a successful enhancement push. `next` must be strictly greater than the
 * current value (the loop computes it as `current + 1`); the upsert guards
 * against accidentally going backwards.
 */
export async function setLastBranchNumber(next: number): Promise<void> {
  const current = await getLastBranchNumber();
  if (next <= current) return; // never go backwards
  await db.gitPushTarget.update({
    where: { id: SINGLETON_ID },
    data: { lastBranchNumber: next },
  }).catch(() => { /* non-fatal — counter is best-effort audit */ });
  // Write-through to the durable state files (survives DB wipes). Tier-2
  // first, then tier-3: after a restart only .git/info/ survives — without
  // the fallback the write-through silently skipped and the counter in the
  // file stayed stale. writeStateFile() rewrites BOTH tiers atomically.
  const state = readStateFile() ?? readPersistentStateFile();
  if (state) {
    try {
      writeStateFile({ ...state, lastBranchNumber: next, savedAt: new Date().toISOString() });
    } catch { /* best-effort */ }
  }
}

/**
 * Format a cycle number as a loop branch name: 1 → "loop-01", 99 → "loop-99",
 * 100 → "loop-100". Zero-padded to 2 digits so `git branch` listing sorts
 * lexicographically in cycle order up to 99, then unpadded from 100 on.
 */
export function formatLoopBranch(cycleNumber: number): string {
  return `loop-${String(cycleNumber).padStart(2, "0")}`;
}

// ── BRANCH RETENTION POLICY (audit: branch accumulation) ───────────────
// The loop creates one remote `loop-NN` branch per successful mutation and
// NEVER deletes any. At ~1 branch per cycle and a continuous cadence the
// repo accumulates hundreds→thousands of refs: `git branch` listings (and
// the /api/branches UI) slow down, the audit trail becomes unsearchable,
// and clones/fetches pull an ever-growing ref namespace. The commits are
// the real record of truth (they live on the seed branch lineage and carry
// the mutation number in their log); the loop-NN branches are convenience
// pins, so pruning them loses no history.
//
// Policy: keep the most recent `keep` mutation branches (by cycle number),
// delete the rest. Hysteresis (`margin`) avoids deleting on every single
// push: prune only fires once the count exceeds keep + margin, then drains
// back down to `keep` in one batch. The seed branch (target.branch, e.g.
// `main`) and every non-`loop-NN` branch are protected by construction —
// only `^loop-\d+$` branches below the retention floor are candidates.
//
// Best-effort + rate-limit-aware: deletes run sequentially with a small
// inter-call delay (GitHub's secondary rate limit trips on write bursts),
// and the batch aborts on the first 403/429, returning partial results so
// the operator (or the next successful push) can finish the drain.

export interface PruneBranchesOptions {
  /** Number of most-recent mutation branches to retain. Default 50. */
  keep?: number;
  /** Hysteresis: only prune when count > keep + margin. Default 10. */
  margin?: number;
  /** Delay between DELETE calls (ms), to respect GitHub's burst limit. Default 150. */
  deleteDelayMs?: number;
  /** Dry-run: compute candidates and return them WITHOUT deleting. Default false. */
  dryRun?: boolean;
}

export interface PruneBranchesResult {
  ran: boolean;
  reason?: string;
  repo: string;
  totalLoopBranches: number;
  maxNumber: number;
  keep: number;
  margin: number;
  keepFloor: number; // branches with number < keepFloor were candidates
  candidates: string[];
  deleted: string[];
  alreadyGone: string[]; // 404/422-missing — idempotent, treated as resolved
  failed: Array<{ branch: string; status: number; error: string }>;
  rateLimited: boolean;
  dryRun: boolean;
  protectedSeedBranch: string;
}

/**
 * Delete old `loop-NN` mutation branches from the configured GitHub remote
 * according to the retention policy above. Safe to call repeatedly — it's a
 * no-op while the branch count is within the hysteresis band, and deletes are
 * idempotent (a missing ref counts as resolved, not failed).
 *
 * Returns a full audit summary whether or not it ran. Never throws — the
 * caller (the self-enhance loop) treats this as fire-and-forget housekeeping.
 * Pass dryRun: true to preview the candidate set without deleting.
 */
export async function pruneOldLoopBranches(
  opts?: PruneBranchesOptions
): Promise<PruneBranchesResult> {
  const keep = Math.max(1, opts?.keep ?? 50);
  const margin = Math.max(0, opts?.margin ?? 10);
  const deleteDelayMs = Math.max(0, opts?.deleteDelayMs ?? 150);
  const dryRun = Boolean(opts?.dryRun);

  const empty = (repo = "", reason = ""): PruneBranchesResult => ({
    ran: false,
    reason,
    repo,
    totalLoopBranches: 0,
    maxNumber: 0,
    keep,
    margin,
    keepFloor: 0,
    candidates: [],
    deleted: [],
    alreadyGone: [],
    failed: [],
    rateLimited: false,
    dryRun: false,
    protectedSeedBranch: "",
  });

  const target = await getStoredTarget();
  if (!target || !target.token) {
    return empty("", "No push target configured — nothing to prune.");
  }

  // 1. Fetch all live loop-NN branches (paginated). Reuses
  //    fetchLiveLoopBranches which walks pages the same way and returns
  //    {number, name, sha} + maxNumber + truncated. We need the SHAs for
  //    the date-fetch phase (the branches LIST returns sha but NOT
  //    commit.author.date — verified live 2026-11-16).
  const liveRaw = await fetchLiveLoopBranches();
  const loopBranches: Array<{ name: string; number: number; sha: string }> = liveRaw;
  const maxNumber = liveRaw.maxNumber;
  const truncated = liveRaw.truncated;

  // 2. Hysteresis: only prune once the COUNT exceeds keep + margin (NOT
  //    the max number — with reclaim, branch numbers stay bounded ~100
  //    while the live count is what matters). Within the band, return a
  //    no-op so the post-push call stays cheap (one paginated list, zero
  //    date-fetches, zero deletes) on the vast majority of cycles.
  if (loopBranches.length <= keep + margin) {
    return {
      ran: false,
      reason: truncated
        ? `Within retention band (${loopBranches.length} live ≤ keep+margin=${keep + margin}); hit 30-page cap, true count may be higher.`
        : `Within retention band (${loopBranches.length} live ≤ keep+margin=${keep + margin}); nothing to prune.`,
      repo: target.repo,
      totalLoopBranches: loopBranches.length,
      maxNumber,
      keep,
      margin,
      keepFloor: 0,
      candidates: [],
      deleted: [],
      alreadyGone: [],
      failed: [],
      rateLimited: false,
      dryRun: false,
      protectedSeedBranch: target.branch,
    };
  }

  // 3. Fetch commit dates (one GET per loop branch, sequential with the
  //    same 150ms delay as the delete loop). The branches LIST returns
  //    sha but NOT commit.author.date, so this follow-up is required to
  //    sort by recency. With ~60 branches this is ~9s — fire-and-forget
  //    on the post-push path (doesn't block the cycle). A date fetch
  //    failure (403/429/network) returns fetched:false → the branch is
  //    conservatively KEPT (sorted as newest), never pruned. Only a
  //    fetched:true branch with no date field is a prune candidate.
  //    This is the inverse of the old behaviour (which pruned failed
  //    lookups first) and closes the "storm deletes the newest branch"
  //    data-safety hole.
  const dateDelayMs = 120; // slightly under the delete delay (reads are cheaper)
  const withDates: Array<{ name: string; number: number; date: string | null; fetched: boolean }> = [];
  for (const b of loopBranches) {
    const { fetched, date } = await fetchBranchCommitDate(target, b.sha, dateDelayMs);
    withDates.push({ name: b.name, number: b.number, date, fetched });
  }

  // 4. Sort by commit date DESCENDING (most-recent first), keep the top
  //    `keep`. Everything else is a deletion candidate.
  //    Ranking (newest → oldest):
  //      a) fetched:false (lookup failed) — KEEP, ranked newest. A
  //         failed date lookup must never make a branch a deletion
  //         candidate; the safe default is to keep what we can't date.
  //      b) fetched:true with a real date — by date DESC (recent first).
  //      c) fetched:true with date null (no date field) — ranked oldest
  //         (essentially impossible on GitHub; the rare undated commit
  //         is the only thing pruned ahead of dated branches).
  //    Tiebreak within a rank: higher branch number = newer assumption.
  const dateRank = (d: { fetched: boolean; date: string | null }): number => {
    if (!d.fetched) return 2; // keep — failed lookup, conservatively newest
    if (d.date === null) return 0; // undated (rare) — oldest
    return 1; // dated
  };
  const sorted = withDates.sort((a, b) => {
    const ra = dateRank(a);
    const rb = dateRank(b);
    if (ra !== rb) return rb - ra; // higher rank (2>1>0) sorts first (newest)
    if (ra === 1) return b.date!.localeCompare(a.date!); // both dated: DESC
    return b.number - a.number; // tiebreak (both keep or both undated): higher number first
  });
  const survivors = sorted.slice(0, keep);
  const candidates = sorted
    .slice(keep)
    .map((b) => b.name)
    .sort((a, b) => {
      // Sort candidates oldest-first for deletion (prune the oldest
      // before the newer candidates, so a rate-limit abort keeps the
      // most-recent candidates alive for the next drain). Within
      // candidates: fetched:true+dated with the oldest date first, then
      // fetched:true+undated, then fetched:false LAST (a candidate we
      // couldn't date is only deleted after everything definitively
      // older is gone — safest).
      const ax = withDates.find((x) => x.name === a)!;
      const bx = withDates.find((x) => x.name === b)!;
      const ra = dateRank(ax);
      const rb = dateRank(bx);
      if (ra !== rb) return ra - rb; // lower rank (0=undated) deletes first, fetched:false(2) last
      if (ra === 1) return ax.date!.localeCompare(bx.date!); // both dated: oldest first (ASC)
      return 0; // both undated or both fetched:false: stable
    });

  // keepFloor is now informational only (the number floor is no longer
  // the retention criterion — recency is). We report the lowest-numbered
  // survivor for operator visibility, but it's NOT used for filtering.
  const keepFloor = survivors.length > 0
    ? Math.min(...survivors.map((s) => s.number))
    : 0;

  // Belt-and-braces: never let the seed branch into the candidate set even
  // if someone configured branch="loop-01" (they shouldn't, but a hostile
  // config must not enable self-deletion of the home branch). ALSO never
  // let the highest-numbered live loop-NN branch become a deletion
  // candidate — even if the date sort somehow mis-ranks it (e.g. every
  // date lookup failed and the all-fetched:false tiebreak by number put
  // a low-numbered branch at the top), the tip of the numbered sequence
  // survives so the lineage's highest watermark is never lost. This is
  // defense-in-depth on top of the "fetched:false = keep" sort rule.
  const safeCandidates = candidates.filter(
    (c) => c !== target.branch && c !== `loop-${maxNumber}`
  );

  const result: PruneBranchesResult = {
    ran: true,
    repo: target.repo,
    totalLoopBranches: loopBranches.length,
    maxNumber,
    keep,
    margin,
    keepFloor,
    candidates: safeCandidates,
    deleted: [],
    alreadyGone: [],
    failed: [],
    rateLimited: false,
    dryRun,
    protectedSeedBranch: target.branch,
  };

  // Dry-run: surface the candidate set WITHOUT issuing any DELETEs, so an
  // operator can preview exactly which branches the retention policy would
  // remove before committing. `ran` stays true so the caller can tell a
  // genuine dry-run apart from the hysteresis no-op above.
  if (dryRun) {
    result.reason = `Dry run: ${safeCandidates.length} branch(es) would be deleted (floor loop-${keepFloor}).`;
    return result;
  }

  if (safeCandidates.length === 0) {
    result.reason = `No candidates below floor loop-${keepFloor} (all retained branches are within the keep window).`;
    return result;
  }

  // 4. Sequential deletes with a small delay. Sequential (not parallel) is
  //    deliberate: GitHub's secondary rate limit triggers on write bursts,
  //    and a parallel fan-out of N deletes trips it long before the primary
  //    5000/hour budget. We abort on the first 403/429 and return partial
  //    results so the drain can resume on the next push.
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  for (const branch of safeCandidates) {
    const url = `https://api.github.com/repos/${target.repo}/git/refs/heads/${encodeURIComponent(branch)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${target.token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "Architecture-Helper-Pipeline",
        },
        // AUDIT C (2026-11-26): 30s timeout — DELETEs are slower than reads
        // (ref-lock contention on GitHub's side); 2x the read budget. A
        // hung DELETE wedged the whole sequential drain loop.
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      result.failed.push({ branch, status: 0, error: (err as Error).message.slice(0, 200) });
      continue;
    }
    // 204 = deleted. 422 "Reference does not exist" (or 404) = already gone
    // — idempotent, counts as resolved not failed.
    if (res.status === 204) {
      result.deleted.push(branch);
    } else if (res.status === 404 || res.status === 422) {
      result.alreadyGone.push(branch);
    } else if (res.status === 403 || res.status === 429) {
      // Rate limited — stop the batch, surface partial progress, let the
      // next successful push (or operator re-trigger) resume the drain.
      result.rateLimited = true;
      let body = "";
      try { body = await res.text(); } catch { /* best-effort */ }
      result.failed.push({
        branch,
        status: res.status,
        error: `rate-limited (aborted batch): ${body.slice(0, 160)}`,
      });
      break;
    } else {
      let body = "";
      try { body = await res.text(); } catch { /* best-effort */ }
      result.failed.push({ branch, status: res.status, error: body.slice(0, 200) });
    }
    if (deleteDelayMs > 0) await sleep(deleteDelayMs);
  }

  // 5. Refresh the lowest-free-slot cache from the post-prune survivor
  //    set. The survivors are the branches still live after this drain;
  //    the next enhanceFile reads the cache (sub-ms) instead of doing a
  //    live walk (~1s). On a rate-limited abort (partial drain), the
  //    survivors include the not-yet-deleted candidates — the cache will
  //    be slightly stale (some candidates are still alive) but the next
  //    drain will correct it. A stale cache is SAFE: the worst case is
  //    the slot collides with a still-live branch, and the diverged-push
  //    handler falls back to remoteMax+1.
  const postPruneLive = sorted
    .filter((s) => !result.deleted.includes(s.name))
    .map((s) => ({ number: s.number }));
  refreshLowestFreeSlotCache(postPruneLive);

  return result;
}
