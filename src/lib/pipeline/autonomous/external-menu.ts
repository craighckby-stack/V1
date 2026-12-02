import { join } from "path";

/**
 * EXTERNAL-MENU — the operator-curated reading list for the autonomous
 * siphon. (operator, 2026-12-01 — the "External Architecture Learning"
 * layer the user approved: "If it is possible do it. Also would rather
 * see it done autonomously instead of manually.")
 *
 * WHY THIS EXISTS
 * ───────────────
 * The siphon manual version (core/siphon.ts) is a STATIC catalog of the
 * three helper repos this system was built from, studied ONCE, by hand,
 * before the loop existed (docs/CONCEPTS-GRAFTED.md records the four
 * grafts: secret-scan gate, duress protocol, ancestral RAG, red-team
 * suite). That process can now run inside the loop itself: one study
 * per batch run (external-siphon.ts), lessons into the ExternalGraft
 * ledger, lessons riding proposal prompts, a fifth proposal framing
 * ("graft") while material exists.
 *
 * THE OPERATOR'S RULE (the binding constraint, unchanged from the
 * manual version): "it learns from the repositories; it doesn't blindly
 * copy them." And the menu philosophy from proposal-modes.ts applies
 * to the reading list too: the operator built the MENU; the loop owns
 * the CHOICE. Nothing here is weighted — the siphon's rotation picks
 * the least-recently-studied system (pure fairness, no preference).
 *
 * WHAT THE OPERATOR CURATES (and what the loop can never do)
 * ──────────────────────────────────────────────────────────
 *   - WHICH systems exist on the list (append/remove entries)
 *   - WHAT each system is interesting FOR (the focus field — context,
 *     not direction: the loop decides what, if anything, to take)
 *   - The mirror root (offline hardening: studies read local mirrors
 *     first; the network is only touched for a first-time shallow clone)
 *
 * The loop can never: add a system, remove one, weight one, or study
 * anything NOT on this list. This file is in PROTECTED_FILES — the loop
 * can never rewrite its own reading list. (Same rule as proposal-modes:
 * "never rewrite your own menu" — an editable list would let the loop
 * quietly point the siphon at itself, at nothing, or at worse systems.)
 *
 * VERIFIED ENTRIES ONLY (operator due diligence, 2026-12-01): every
 * entry below was verified to exist via the GitHub API on the day it
 * was added, with its licence recorded. SICA (self-improving coding
 * agent) was considered and LEFT OUT — no canonical public repo could
 * be verified (the blog posts exist; the repo does not, under that
 * name). An unverifiable entry teaches nothing measurable; the operator
 * can append it when a canonical repo appears.
 *
 * FAILURES WELCOME (the user's rule: "include successful and failed
 * projects... the most valuable lesson is discovering why another
 * approach failed"): an entry whose `focus` names failure modes is a
 * first-class citizen. Milo ships with NO licence — it stays on the
 * list precisely because the siphon's concept-only contract (see
 * external-siphon.ts) makes unlicensed repos safe to READ: the study
 * extracts architectural lessons with citations, never code, so no
 * licensed copying occurs and the licence field records that honestly.
 */

export interface ExternalSystem {
  /** Stable id used in ExternalGraft.systemId + the mirrors/<id> dir name. */
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  /** Branch to mirror. */
  readonly branch: string;
  /** github.com/<owner>/<repo> — provenance recorded into every graft row. */
  readonly url: string;
  /** SPDX id, "none", or "NOASSERTION" — honest record, never bypassed. */
  readonly licence: string;
  /** Human label for logs. */
  readonly label: string;
  /** What this system is interesting FOR (context for the study, not a
   *  directive — the loop owns what it takes, if anything). */
  readonly focus: string;
}

export const EXTERNAL_SYSTEMS: readonly ExternalSystem[] = [
  {
    id: "dgm",
    owner: "jennyzzt",
    repo: "dgm",
    branch: "main",
    url: "https://github.com/jennyzzt/dgm",
    licence: "Apache-2.0",
    label: "Darwin Gödel Machine",
    focus:
      "Evolutionary archive of agent variants: how it retains successful " +
      "self-modifications, explores alternative development paths, and " +
      "avoids premature convergence. Also worth studying for its failure " +
      "mode: benchmark-score objectives can be gamed by the evolving agent.",
  },
  {
    id: "evoskill",
    owner: "sentient-agi",
    repo: "EvoSkill",
    branch: "main",
    url: "https://github.com/sentient-agi/EvoSkill",
    licence: "Apache-2.0",
    label: "EvoSkill",
    focus:
      "Extracting reusable skills from FAILED attempts and transferring " +
      "them between agents — the retention side of the loop's lesson-store, " +
      "from a system that made skill reuse its primary mechanism.",
  },
  {
    id: "sigil",
    owner: "dylan-murray",
    repo: "sigil",
    branch: "main",
    url: "https://github.com/dylan-murray/sigil",
    licence: "Apache-2.0",
    label: "Sigil",
    focus:
      "Scheduled repository improvement through GitHub Actions: how a " +
      "watcher analyses a repo and turns observations into pull requests. " +
      "Relevant to the batch runner's episodic cadence and to what a " +
      "proposal boundary looks like in a pure Actions architecture.",
  },
  {
    id: "dodo",
    owner: "jonnyparris",
    repo: "dodo",
    branch: "main",
    url: "https://github.com/jonnyparris/dodo",
    licence: "MIT",
    label: "Dodo",
    focus:
      "Cron-driven clone → change → test → push worker with unattended " +
      "maintenance jobs. Study the gate ordering (tests before push) and " +
      "what unattended operation taught it about failure recovery — and " +
      "what it lacks (no self-modification, no rollback story).",
  },
  {
    id: "milo",
    owner: "acarr",
    repo: "milo",
    branch: "main",
    url: "https://github.com/acarr/milo",
    licence: "none",
    label: "Milo",
    focus:
      "Repository-triggered jobs: labels, PR comments and cron schedules " +
      "dispatch coding agents into isolated git worktrees with verification " +
      "before PRs. Study the worktree isolation and the trigger surface — " +
      "the loop has neither. NO licence: concept-only study, zero code " +
      "may reach the ledger (the contract enforces this for every system).",
  },
  {
    id: "prime-agent",
    owner: "PrimeIntellect-ai",
    repo: "prime-agent",
    branch: "main",
    url: "https://github.com/PrimeIntellect-ai/prime-agent",
    licence: "NOASSERTION",
    label: "Prime Agent",
    focus:
      "Long-running self-improving agent: persistent sessions, schedules, " +
      "background execution, job orchestration at 20k+ stars scale. Study " +
      "how it survives long horizons (session persistence, background task " +
      "management) — the batch runner's hardest problem.",
  },
];

/** The mirror root — where read-only clones live. Env-overridable so a
 *  deployment can point studies at a pre-warmed cache (offline hardening:
 *  with mirrors present, a study needs ZERO network access). Default is
 *  <project>/mirrors, gitignored (re-derivable, never committed). */
export function siphonMirrorRoot(): string {
  return process.env.LOOP_SIPHON_MIRRORS || join(process.cwd(), "mirrors");
}

/** Local mirror path for one system. The siphon reads ONLY from this
 *  path (read-only by construction — the study stage never writes into
 *  a mirror, and the mirror never writes into the loop). */
export function mirrorPathFor(system: ExternalSystem): string {
  return join(siphonMirrorRoot(), system.id);
}

/** The menu entry for an id, or undefined. */
export function findExternalSystem(id: string): ExternalSystem | undefined {
  return EXTERNAL_SYSTEMS.find((s) => s.id === id);
}

/** Checks if a given ID corresponds to a known, curated external system. */
export function isSystemIdValid(id: string): boolean {
  return !!findExternalSystem(id);
}

/** Finds a system entry based on its full URL. Returns undefined if not found. */
export function getSystemByUrl(url: string): ExternalSystem | undefined {
  return EXTERNAL_SYSTEMS.find((s) => s.url === url);
}