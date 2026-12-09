/**
 * Console commands — the `target` subcommand dispatcher (external-target
 * mode — DIRECTIONS.md Direction 3, strict-gate variant).
 *
 * History: this module once held a full duplicate of page.tsx's console
 * dispatcher (`executeCommand` + `CommandContext`, ~780 lines). It was
 * imported by NOTHING — page.tsx kept its own inline switch — and had
 * already drifted (no memory/provenance/benchmark/policy/dropbox/autofork
 * cases). Removed 2026-12-08 as residual dead code; only the genuinely
 * shared dispatcher (`executeTargetCommand`, called from page.tsx) stays.
 *
 * Contract: returns the lines to print; `emitOutput` streams progress
 * lines to the console while the request is in flight.
 */

"use client";

import { readJsonSafe } from "./http-json";

/**
 * Target-mode console commands (external-target mode — DIRECTIONS.md
 * Direction 3, strict-gate variant).
 *
 * Called from page.tsx's inline dispatcher: bare `target` / `rea` opens
 * the 6-stage TARGET panel there, while the SUBCOMMANDS
 * (`target dry|run|status|off|<owner/repo> [branch]`) delegate HERE.
 * All state changes go through /api/target/* (middleware auth applies);
 * local type mirrors keep this client file dependency-free.
 */
export async function executeTargetCommand(
  parts: string[],
  emitOutput?: (lines: string[]) => void
): Promise<string[]> {
  const sub = (parts[1] ?? "").toLowerCase();
  try {
    if (!sub || sub === "status") {
      const res = await fetch("/api/target/config");
      // audit 2026-12-09: guarded parses — an HTML gateway page (dev-server
      // restarting) surfaced as raw "Unexpected token '<'" in the console.
      const data = (await readJsonSafe<{
        config: { repo: string; branch: string | null; updatedAt: string } | null;
        lastRun?: {
          at?: string;
          status?: string;
          file?: string;
          branch?: string;
          commitSha?: string;
          reason?: string;
        } | null;
      }>(res));
      if (!data) return [`Target status failed — non-JSON response (HTTP ${res.status}). Try again.`];
      if (!data.config) {
        return [
          "No target repository configured.",
          "",
          "Target mode points the loop at an EXTERNAL GitHub repo:",
          "  target <owner/repo> [branch] — set the target (reachability-verified)",
          "  target dry                   — full gate chain, nothing lands",
          "  target dry --main            — rehearse landing directly on main",
          "  target run                   — land one gated loop-t-NN branch",
          "  target run --main            — land one gated commit on main",
          "  target status                — this panel",
          "  target off                   — disconnect",
          "",
          "Every proposal passes the same gate chain as self-mutations:",
          "mutation-guard → structural → ast-diff(strict) → syntax → secret-scan →",
          "debate tribunal. Typecheck/sandbox are skipped honestly (no local dep",
          "tree). Default landing is an isolated loop-t-NN branch (reviewable,",
          "reversible). Pass --main to commit the survivor directly to the base",
          "branch (main may be protected → honest 403).",
          "(Bare 'target' opens the 6-stage rea pipeline panel instead.)",
        ];
      }
      const lines = [
        `Target repo:    github.com/${data.config.repo}`,
        `Base branch:    ${data.config.branch ?? "(repo default)"}`,
        `Updated:        ${data.config.updatedAt}`,
      ];
      if (data.lastRun) {
        lines.push(`Last run:       ${data.lastRun.status} at ${data.lastRun.at}`);
        if (data.lastRun.file) lines.push(`  file:         ${data.lastRun.file}`);
        if (data.lastRun.branch) lines.push(`  branch:       ${data.lastRun.branch}`);
        if (data.lastRun.commitSha) lines.push(`  commit:       ${data.lastRun.commitSha}`);
        if (data.lastRun.reason) lines.push(`  reason:       ${data.lastRun.reason}`);
      } else {
        lines.push("Last run:       never");
      }
      lines.push(
        "",
        "Run 'target dry' for a no-write rehearsal, 'target run' to land a mutation.",
        "Add --main to either to land directly on the base branch."
      );
      return lines;
    }

    if (sub === "off") {
      const res = await fetch("/api/target/config", { method: "DELETE" });
      const data = (await readJsonSafe<{ had?: boolean }>(res));
      if (!data) return [`Target off failed — non-JSON response (HTTP ${res.status}). Try again.`];
      return [data.had ? "Target repository disconnected" : "No target was configured"];
    }

    if (sub === "dry" || sub === "run") {
      const dry = sub === "dry";
      // `--main` (or `-m`) opts into land-on-main: the survivor commits
      // directly to the base ref instead of an isolated loop-t-NN branch.
      const landOnMain = parts.slice(2).some((p) => p === "--main" || p === "-m");
      emitOutput?.([
        dry
          ? landOnMain
            ? "[TARGET DRY --main] Rehearsing a direct-to-main landing — nothing lands on GitHub..."
            : "[TARGET DRY] Probing, generating, gating — nothing lands on GitHub..."
          : landOnMain
            ? "[TARGET RUN --main] Probing, generating, gating — survivor commits directly to main..."
            : "[TARGET RUN] Probing, generating, gating — survivor commits to loop-t-NN...",
      ]);
      const res = await fetch("/api/target/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: dry, landOnMain }),
      });
      const data = (await readJsonSafe<{ ok?: boolean; error?: string; log?: string[] }>(res));
      if (!data) {
        return [`Target ${sub} failed — non-JSON response (HTTP ${res.status}). The dev server may have been restarting; try again.`];
      }
      const lines = [...(data.log ?? [])];
      if (!data.ok) lines.push(`FAILED: ${data.error ?? "unknown error"}`);
      return lines.length > 0 ? lines : [`Target ${sub} returned no output (HTTP ${res.status})`];
    }

    // target <owner/repo> [branch] — configure
    const repoArg = parts[1] ?? "";
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.test(repoArg)) {
      emitOutput?.([`[TARGET] Verifying ${repoArg} is reachable...`]);
      const res = await fetch("/api/target/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: parts[1], branch: parts[2] }),
      });
      const data = (await readJsonSafe<{
        ok?: boolean;
        error?: string;
        config?: { repo: string; branch: string | null };
      }>(res));
      if (!data) return [`Target config failed — non-JSON response (HTTP ${res.status}). Try again.`];
      if (!data.ok || !data.config) return [`Target config failed: ${data.error ?? "unknown"}`];
      return [
        `Target configured: github.com/${data.config.repo} (base: ${data.config.branch ?? "repo default"})`,
        "'target dry' = no-write gate rehearsal. 'target run' = land one gated",
        "loop-t-NN branch (or 'target run --main' to commit on main directly).",
        "'target status' = audit trail. 'target off' = disconnect.",
      ];
    }

    return [
      `Unknown target subcommand "${sub}".`,
      "Usage: target <owner/repo> [branch] | target dry [--main] | target run [--main] | target status | target off",
      "(Bare 'target' opens the 6-stage rea pipeline panel.)",
    ];
  } catch (e) {
    return [`Error: ${(e as Error).message}`];
  }
}
