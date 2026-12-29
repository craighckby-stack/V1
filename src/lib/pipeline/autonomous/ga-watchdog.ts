/**
 * GA Watchdog — detects GitHub-side automation death from inside the loop.
 *
 * WHY THIS EXISTS (operator-approved 2026-12-28, closing the babysitter
 * blind spot triaged earlier)
 * ────────────────────────────────────────────────────────────────────
 * On 2026-12-14 the LOOP_PUSH_TOKEN PAT went bad. EVERY scheduled
 * workflow on craighckby-stack/V1 failed at checkout for TWO WEEKS
 * (gemini-prefetch: 42 consecutive failures; loop-batch: state saves
 * died at the push step) and NOT ONE local layer noticed. The operator
 * got GitHub's email but nobody responded for 14 days — the Gemini
 * prefetch pipeline was silently dead while the local loop kept running
 * on its Z.AI fallback, perfectly healthy and perfectly blind.
 *
 * The loop already holds the same PAT. This module uses it to probe, on
 * a slow cadence, whether the GitHub side is still alive, and records a
 * postmortem scar (the system: convention, same as system:push-
 * divergence) when it is not. Detection only — no auto-remediation, no
 * workflow dispatches, no pushes from here. The point is that the NEXT
 * two-week outage is a postmortem entry on day one instead of a
 * surprise buried in an email inbox.
 *
 * WHAT IT PROBES (3 API calls per sweep — nothing at 5k/hour limits)
 *   1. GET /user with the resolved PAT          → auth alive?
 *   2. GET .../actions/workflows/gemini-prefetch.yml/runs (latest)
 *   3. GET .../actions/workflows/loop.yml/runs (latest)
 *
 * REPO IDENTITY: parsed from the working tree's own `origin` remote in
 * .git/config — zero config, zero DB. This watchdog watches exactly
 * what THIS checkout pushes to (observed live: getTargetConfig() is
 * null in this install — the target row was never persisted — while
 * resolveTargetToken() works, so the DB config path would have
 * silently disabled the whole watchdog).
 *
 * INCIDENT RULES (honest, no cry-wolf)
 *   - auth: 401, or 403 WITHOUT a rate-limit-zero header → PAT rejected.
 *     Network errors / timeouts / 5xx are NOT auth death (sandbox egress
 *     flakes daily; a probe failure must never fabricate an outage).
 *   - workflow: the newest FAILURE run is newer than the newest SUCCESS
 *     run (status-filtered per_page=1 queries). A bare "latest run
 *     failed" check is NOT enough: loop-batch's outage tail was ~84
 *     cancelled runs deep (the concurrency group churns queued runs
 *     once one fails fast), so the tail shape must be compared, not
 *     just the head.
 *   - a run id is recorded at most once (dedup via the state file), so a
 *     persistent outage increments the SAME postmortem record's attempts
 *     per new failed run — a bounded persistence signal, same ledger
 *     semantics as system:push-divergence.
 *   - no token / no origin remote = unconfigured, NOT an incident.
 *
 * STATE: .git/info/ga-watchdog-state.json — the same wipe-proof tier as
 * the armed-state and crash-budget files, so the incident memory (which
 * run ids were already recorded) survives recycles and DB rollbacks.
 *
 * Pure detection leaf: no scheduler of its own. The in-app supervisor
 * (src/lib/supervise/supervisor.ts) calls runGaWatchdog() every 6h —
 * chosen deliberately OUTSIDE loop-runtime so the watchdog still runs
 * while the loop is walled, paused, or stopped: an outage that kills
 * the GitHub side must not be missed just because the local loop is
 * itself in a defensive pause.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../core/atomic-file";
import { PROJECT_ROOT } from "../core/paths";

const WATCHDOG_STATE_FILE = join(PROJECT_ROOT, ".git/info/ga-watchdog-state.json");
const GIT_CONFIG_FILE = join(PROJECT_ROOT, ".git", "config");

/**
 * owner/repo parsed from the checkout's own origin remote — the repo
 * THIS working tree pushes to. null when absent or not a github remote.
 * Strict charset validation so a poisoned remote URL can never inject
 * into the API path (owner/repo may only be [A-Za-z0-9._-]).
 */
export function originOwnerRepo(): string | null {
  try {
    const raw = readFileSync(GIT_CONFIG_FILE, "utf8");
    const section = raw.match(/\[remote "origin"\]([^\[]*)/);
    if (!section) return null;
    const urlLine = section[1].match(/^\s*url\s*=\s*(\S+)\s*$/m);
    if (!urlLine) return null;
    const repo = urlLine[1].match(/github\.com[\/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
    if (!repo) return null;
    return `${repo[1]}/${repo[2]}`;
  } catch {
    return null;
  }
}

/** Workflows whose death matters to the loop's GitHub-side halves. */
const WATCHED_WORKFLOWS = ["gemini-prefetch.yml", "loop.yml"] as const;

const API_TIMEOUT_MS = 15_000;
/** Cap per postmortem evidence field (push-target convention). */
const EVIDENCE_CAP = 500;

interface WatchdogIncident {
  firstSeenAt: string;
  lastSeenAt: string;
  /** Run ids already turned into postmortem updates — dedup key. */
  recordedRunIds: string[];
  lastEvidence: string;
}

interface WatchdogState {
  lastRunAt: string | null;
  lastTokenOk: boolean | null; // null = probe failed (network) — unknown, not dead
  incidents: Record<string, WatchdogIncident>;
}

function readWatchdogState(): WatchdogState {
  try {
    const raw = readFileSync(WATCHDOG_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as WatchdogState;
    if (parsed !== null && typeof parsed === "object") {
      return {
        lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
        lastTokenOk: typeof parsed.lastTokenOk === "boolean" ? parsed.lastTokenOk : null,
        incidents: parsed.incidents && typeof parsed.incidents === "object" ? parsed.incidents : {},
      };
    }
  } catch (err) {
    console.error(`Failed to read watchdog state from ${WATCHDOG_STATE_FILE}:`, err);
  }
  return { lastRunAt: null, lastTokenOk: null, incidents: {} };
}

function writeWatchdogState(s: WatchdogState): void {
  try {
    atomicWriteFileSync(WATCHDOG_STATE_FILE, JSON.stringify(s, null, 2));
  } catch (err) {
    console.error(
      `[ga-watchdog] state write failed (best-effort): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Record one postmortem scar update. Fire-and-forget, best-effort,
 *  exactly the push-target system:scar convention. The key is slugged
 *  into a filesystem-safe filePath — a raw key like "wf:loop.yml"
 *  would land verbatim in the postmortems/<repo>/<branch>/<file>.json
 *  disk layout, and colons in filenames are a portability trap. */
function recordIncidentScar(key: string, symptom: string, evidence: string, constraints: string): void {
  const slug = key.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  import("../postmortem/postmortem-store")
    .then(({ postmortemStore }) => {
      postmortemStore.recordFailure({
        repo: "self",
        branch: "main",
        filePath: `system:ga-${slug}`,
        failureType: "OTHER",
        symptom,
        evidence: evidence.slice(0, EVIDENCE_CAP),
        constraints,
        observed: false,
      })
      .catch((err) => {
        console.error(
          `[ga-watchdog] postmortem record failed for system:ga-${key} (best-effort): ` +
            `${err instanceof Error ? err.message : String(err)}`
        );
      });
    })
    .catch(() => {
      /* module load failure — best-effort */
    });
}

interface GhRun {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  head_sha: string;
}

async function ghGetJson(url: string, token: string): Promise<{
  ok: boolean;
  status: number;
  rateLimited: boolean;
  json: unknown;
}> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "loop-ga-watchdog",
      },
      signal: ctrl.signal,
    });
    const rateLimited =
      res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON body — callers only need ok/status */
    }
    return { ok: res.ok, status: res.status, rateLimited, json };
  } finally {
    clearTimeout(timer);
  }
}

/** Newest-success-vs-newest-failure via status-filtered single-run
 *  queries — robust to arbitrarily deep cancelled tails (observed live:
 *  loop-batch's outage tail is ~84 cancelled runs deep because the
 *  concurrency group churns queued runs once one fails fast; a shallow
 *  "latest 6 runs" scan sees only 'cancelled' and misses the outage
 *  entirely). Returns the failure to report, or null when healthy or
 *  unknowable (query failures are treated as unknown, never incidents). */
async function pickWorkflowIncident(
  repo: string,
  wf: string,
  token: string
): Promise<{ run: GhRun; shape: string } | null> {
  let newestSuccess: GhRun | undefined;
  let newestFailure: GhRun | undefined;
  try {
    const [okRes, failRes] = await Promise.all([
      ghGetJson(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=1&status=success`, token),
      ghGetJson(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=1&status=failure`, token),
    ]);
    if (okRes.ok) newestSuccess = (okRes.json as { workflow_runs?: GhRun[] })?.workflow_runs?.[0];
    if (failRes.ok) newestFailure = (failRes.json as { workflow_runs?: GhRun[] })?.workflow_runs?.[0];
  } catch {
    return null; // network flake — unknown, never fabricate an incident
  }
  if (!newestFailure) return null;
  if (!newestSuccess || newestSuccess.created_at < newestFailure.created_at) {
    return {
      run: newestFailure,
      shape: `newest failure (${newestFailure.created_at}) newer than newest success ` +
        (newestSuccess ? `(${newestSuccess.created_at})` : "— none ever"),
    };
  }
  return null;
}

/**
 * One watchdog sweep. Never throws — every failure path is logged and
 * swallowed; a broken watchdog must never take the loop or the
 * supervisor down with it.
 */
export async function runGaWatchdog(): Promise<void> {
  const state = readWatchdogState();
  state.lastRunAt = new Date().toISOString();

  // Repo identity: the checkout's own origin remote (leaf parse of
  // .git/config — deliberately NOT getTargetConfig(), which is null in
  // this install and would have silently disabled the whole watchdog).
  // Absent remote = nothing to watch, not an incident.
  const repo = originOwnerRepo();
  if (!repo) {
    writeWatchdogState(state);
    return;
  }
  // PAT: resolved from the push-target store (the same credential the
  // loop's own pushes use). Unconfigured = nothing to probe, not an
  // incident.
  let token: string | null = null;
  try {
    const { resolveTargetToken } = await import("../target/target-store");
    token = await resolveTargetToken();
  } catch {
    token = null;
  }
  if (!token) {
    writeWatchdogState(state);
    return;
  }

  const nowIso = new Date().toISOString();

  // ── 1. PAT probe ────────────────────────────────────────────────────
  let tokenAlive: boolean | null = null; // null = unknown (network), not dead
  try {
    const probe = await ghGetJson("https://api.github.com/user", token);
    if (probe.ok) {
      tokenAlive = true;
    } else if (probe.status === 401 || (probe.status === 403 && !probe.rateLimited)) {
      tokenAlive = false;
    } else {
      tokenAlive = null; // 403 rate-limited, 5xx, etc. — NOT auth death
    }
  } catch {
    tokenAlive = null; // network flake — unknown, never fabricate an outage
  }
  state.lastTokenOk = tokenAlive;

  if (tokenAlive === false) {
    const key = "auth:pat-rejected";
    const existing = state.incidents[key];
    if (!existing) {
      state.incidents[key] = {
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        recordedRunIds: [],
        lastEvidence: "GET /user rejected the LOOP_PUSH_TOKEN PAT",
      };
    } else {
      state.incidents[key].lastSeenAt = nowIso;
    }
    // One scar per detection (no run-id dedup here — auth rejection has
    // no run ids; the supervisor's 6h cadence bounds the increment rate).
    recordIncidentScar(
      key,
      "GitHub-side automation auth-dead: the loop's PAT (LOOP_PUSH_TOKEN) is rejected by the API",
      "GET https://api.github.com/user returned 401/403. Every scheduled workflow " +
        "(gemini-prefetch, loop-batch) fails at checkout/push while the PAT is bad. " +
        "Observed live 2026-12-14 → 2026-12-28 (42 consecutive gemini-prefetch failures) " +
        "before this watchdog existed.",
      "A rejected PAT strands ALL GitHub-side automation. Renew the PAT in the target " +
        "config panel and verify with a manual workflow dispatch. Do not assume the local " +
        "loop is unhealthy — it runs on its own egress and this incident is about the " +
        "GitHub side only."
    );
    console.log("[ga-watchdog] INCIDENT auth:pat-rejected — PAT rejected by api.github.com");
    writeWatchdogState(state);
    return; // workflow probes would 401 identically — evidence redundant
  }

  // ── 2. Workflow probes (only reachable when the token is alive or unknown) ──
  if (tokenAlive === true) {
    for (const wf of WATCHED_WORKFLOWS) {
      const incident = await pickWorkflowIncident(repo, wf, token);
      const key = `wf:${wf}`;
      if (incident) {
        const runKey = String(incident.run.id);
        const existing = state.incidents[key];
        if (!existing) {
          state.incidents[key] = {
            firstSeenAt: nowIso,
            lastSeenAt: nowIso,
            recordedRunIds: [runKey],
            lastEvidence: `run ${runKey} (${incident.shape})`,
          };
        } else if (!existing.recordedRunIds.includes(runKey)) {
          existing.lastSeenAt = nowIso;
          existing.recordedRunIds.push(runKey);
          // Bound the dedup memory — attempts keep growing in the
          // postmortem ledger anyway; this array only exists to avoid
          // re-recording the SAME failed run on the next sweep.
          if (existing.recordedRunIds.length > 50) existing.recordedRunIds.shift();
          existing.lastEvidence = `run ${runKey} (${incident.shape})`;
        } else {
          existing.lastSeenAt = nowIso;
          writeWatchdogState(state);
          continue; // already scarred this exact run — nothing new to say
        }
        recordIncidentScar(
          key,
          `GitHub workflow ${wf} on ${repo} is failing — newest failure run (${incident.run.created_at}) is newer than the newest success run`,
          `run ${incident.run.id} event=${incident.run.event} created=${incident.run.created_at} ` +
            `head=${incident.run.head_sha.slice(0, 10)} shape=${incident.shape}. ` +
            "Historical reference: the 2026-12-14→28 PAT outage failed every scheduled run " +
            "at checkout with 'could not read Username' — check the run's failed step first.",
          "A failing scheduled workflow means a GitHub-side half of the loop (Gemini " +
            "prefetch, or the GA batch loop) is silently dead. Inspect the run's job log " +
            "and annotations, fix the root cause, and verify the next scheduled run goes " +
            "green. The local loop degrades gracefully but does not know this happened."
        );
        console.log(
          `[ga-watchdog] INCIDENT ${key} — run ${incident.run.id} (${incident.shape}, ` +
            `created ${incident.run.created_at})`
        );
      } else if (state.incidents[key]) {
        // Recovery: newest success is newer than any failure. Drop the
        // incident memory so a future recurrence scars fresh.
        console.log(`[ga-watchdog] RECOVERED ${key} — newest success is now newer than any failure`);
        delete state.incidents[key];
      }
    }
  }

  writeWatchdogState(state);
}
