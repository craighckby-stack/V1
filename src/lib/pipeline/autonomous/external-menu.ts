import { join } from "path";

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
  {
    id: "dalek-caan",
    owner: "craighckby-stack",
    repo: "dalek-caan-engine",
    branch: "main",
    url: "https://github.com/craighckby-stack/dalek-caan-engine",
    licence: "MIT",
    label: "Dalek Caan Code Evolution Engine",
    focus:
      "The operator-vouched twin system (adversarial patch factory whose " +
      "counter-patches feed loop hardening). Study its proof harness — " +
      "deterministic fault-injection rollback drills with guard self-checks " +
      "(truncation/TS/Python/shell BLOCKED, differential revert TRIGGERED), " +
      "verified round-trip replication receipts, zero-key resource-seeking " +
      "with consumedByPrompt accounting, and the AST-guided surgical patch " +
      "engine for oversized files (unique-match hunk verification, atomic " +
      "application). Also worth studying as the attack side: wEn " +
      "counter-patch generation and immune signatures — the source of the " +
      "adversarial material the loop hardens against.",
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

/** Finds a system entry based on its human-readable label. Returns undefined if not found. */
export function getSystemByLabel(label: string): ExternalSystem | undefined {
  return EXTERNAL_SYSTEMS.find((s) => s.label === label);
}