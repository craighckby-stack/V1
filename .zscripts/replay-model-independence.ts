/**
 * SECTION-14 EXPERIMENT 2 — MODEL INDEPENDENCE TEST (operator go, 2026-12-06)
 *
 * Question: are the loop's dominant failure fingerprints (COMPILE_ERROR —
 * 481 corpus rows, 79 files, trend=flat) a property of the loop's PROCESS,
 * or of the specific provider that served the mutation?
 *
 * Protocol:
 *   1. Take historical failure attempts from the mutation corpus.
 *   2. Recover the EXACT pre-mutation file content from git history
 *      (sha256[:16] match against the corpus row's originalSha).
 *   3. Rebuild the mutation prompt byte-for-byte the way enhanceFile does
 *      (same templates, same context blocks, same framing, same temperature).
 *   4. Send the IDENTICAL prompt to three pinned provider legs:
 *        - zai    (Z.AI GLM — the loop's historical baseline)
 *        - nvidia (nemotron-3.5-bolt-e4b — tier 1 today)
 *        - gemini (gemini-2.5-flash — tier 2; geo-block may make this leg fail)
 *   5. Run each output through the loop's own mechanical gates in the same
 *      order: no-code → truncation-suspect → no-change → cosmetic →
 *      in-memory typecheck (full project) → AST diff.
 *   6. Compare failure fingerprints across legs.
 *
 * Usage (crash-tolerant: one process per case×leg, resume-aware):
 *   bun .zscripts/replay-model-independence.ts sample            # build cases.json
 *   bun .zscripts/replay-model-independence.ts run <caseIdx> <leg>
 *   bun .zscripts/replay-model-independence.ts status            # progress counts
 *
 * This script NEVER writes to the repo, never pushes, never spawns the
 * loop. The only side effects are lesson-injection stamps from
 * buildEnhanceContext (the same stamps a normal cycle makes).
 */

import { createHash } from "crypto";
import { appendFileSync, writeFileSync, existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { PrismaClient } from "@prisma/client";
import ZAI from "z-ai-web-dev-sdk";
import { nvidiaComplete } from "../src/lib/pipeline/llm/nvidia-direct";
import { geminiComplete } from "../src/lib/pipeline/llm/gemini-direct";
import { extractSummaryAndCode } from "../src/lib/pipeline/llm/agent-llm";
import { buildEnhanceContext } from "../src/lib/pipeline/autonomous/prompt-context";
import { renderGoalsBullets } from "../src/lib/pipeline/autonomous/goal-engine";
import { FRAMING_INSTRUCTION } from "../src/lib/pipeline/autonomous/proposal-modes";
import { syntaxCheck, typecheckRefactor } from "../src/lib/pipeline/autonomous/in-memory-typecheck";
import { evaluateAstDiff } from "../src/lib/pipeline/core/ast-diff-gate";
import { stripComments } from "../src/lib/pipeline/autonomous/code-analysis";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";

// Constants
const OUT_JSONL = resolve(PROJECT_ROOT, "tool-results", "replay-run.jsonl");
const OUT_CASES = resolve(PROJECT_ROOT, "tool-results", "replay-cases.json");
const IDEA_TEMPERATURE = 0.4; // current MetaParam value (verified before run)
const MAX_FAIL_FILES = 10;
const MAX_PASS_CONTROLS = 3;

// Type definitions
type LegResult =
  | { ok: true; content: string; model: string; latencyMs: number }
  | { ok: false; error: string; latencyMs: number };

interface GateFingerprint {
  outcome: "no-code" | "truncation-suspect" | "no-change" | "cosmetic" | "typecheck-fail" | "pass";
  failureType: "COMPILE_ERROR" | "OTHER" | "PASS" | "TRUNCATION" | "NO_CHANGE" | "COSMETIC";
  tsCodes: string[];
  firstError?: string;
  astViolations: string[];
  newBytes: number;
}

interface CaseMeta {
  idx: number;
  filePath: string;
  originalSha: string;
  cycleNumber: number;
  historical: string;
  control: boolean;
}

// ── provider legs module ───────────────────────────────────────────────────

class ProviderLegs {
  private legs: Record<string, (s: string, u: string) => Promise<LegResult>>;

  constructor() {
    this.legs = {
      zai: this.legZai.bind(this),
      nvidia: this.legNvidia.bind(this),
      gemini: this.legGemini.bind(this),
    };
  }

  async legZai(system: string, user: string): Promise<LegResult> {
    const t0 = performance.now();
    try {
      const zai = await ZAI.create();
      const res = (await zai.chat.completions.create({
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: IDEA_TEMPERATURE,
        thinking: { type: "disabled" },
      })) as { choices?: Array<{ message?: { content?: string } }>; model?: string };
      const content = res.choices?.[0]?.message?.content ?? "";
      if (!content) return { ok: false, error: "empty response", latencyMs: Math.round(performance.now() - t0) };
      return { ok: true, content, model: res.model ?? "glm-4-plus", latencyMs: Math.round(performance.now() - t0) };
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 200), latencyMs: Math.round(performance.now() - t0) };
    }
  }

  async legNvidia(system: string, user: string): Promise<LegResult> {
    const t0 = performance.now();
    const r = await nvidiaComplete({ systemPrompt: system, userPrompt: user, temperature: IDEA_TEMPERATURE });
    if (r.ok) return { ok: true, content: r.content, model: r.model, latencyMs: Math.round(performance.now() - t0) };
    return { ok: false, error: `${r.errorKind ?? "error"}: ${(r.error ?? "").slice(0, 160)}`, latencyMs: Math.round(performance.now() - t0) };
  }

  async legGemini(system: string, user: string): Promise<LegResult> {
    const t0 = performance.now();
    const r = await geminiComplete({ systemPrompt: system, userPrompt: user, temperature: IDEA_TEMPERATURE });
    if (r.ok) return { ok: true, content: r.content, model: r.model, latencyMs: Math.round(performance.now() - t0) };
    return { ok: false, error: `${r.errorKind ?? "error"}: ${(r.error ?? "").slice(0, 160)}`, latencyMs: Math.round(performance.now() - t0) };
  }

  getLeg(name: string): (s: string, u: string) => Promise<LegResult> {
    const leg = this.legs[name];
    if (!leg) throw new Error(`unknown leg ${name}`);
    return leg;
  }
}

// ── gates module ───────────────────────────────────────────────────────────

class GatePipeline {
  private gates: Array<(originalCode: string, code: string, absPath: string, relPath: string) => GateFingerprint>;

  constructor() {
    this.gates = [
      this.noCodeGate,
      this.truncationGate,
      this.noChangeGate,
      this.cosmeticGate,
      this.typecheckGate,
      this.astDiffGate,
    ];
  }

  private noCodeGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    if (!code || code.trim().length === 0) {
      return { outcome: "no-code", failureType: "OTHER", tsCodes: [], astViolations: [], newBytes: 0 };
    }
    return null as any; // Continue to next gate
  }

  private truncationGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    if (code.trim().length < originalCode.length * 0.5) {
      return { outcome: "truncation-suspect", failureType: "TRUNCATION", tsCodes: [], astViolations: [], newBytes: code.length };
    }
    return null as any; // Continue to next gate
  }

  private noChangeGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    if (code.trim() === originalCode.trim()) {
      return { outcome: "no-change", failureType: "NO_CHANGE", tsCodes: [], astViolations: [], newBytes: code.length };
    }
    return null as any; // Continue to next gate
  }

  private cosmeticGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    if (this.isCosmetic(originalCode, code)) {
      return { outcome: "cosmetic", failureType: "COSMETIC", tsCodes: [], astViolations: [], newBytes: code.length };
    }
    return null as any; // Continue to next gate
  }

  private typecheckGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    const tc = typecheckRefactor(absPath, code);
    if (!tc.ok) {
      const codes = [...new Set(tc.errors.map((e) => /error (TS\d+)/.exec(e)?.[1] ?? "TS???"))].slice(0, 8);
      return {
        outcome: "typecheck-fail",
        failureType: "COMPILE_ERROR",
        tsCodes: codes,
        firstError: tc.errors[0],
        astViolations: [],
        newBytes: code.length,
      };
    }
    return null as any; // Continue to next gate
  }

  private astDiffGate(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    const ast = evaluateAstDiff(originalCode, code, relPath);
    const violations = ast.violations.map((v) => `${v.code}(${v.severity}): ${v.message}`.slice(0, 90));
    return { outcome: "pass", failureType: "PASS", tsCodes: [], astViolations: violations.slice(0, 5), newBytes: code.length };
  }

  private isCosmetic(original: string, refactored: string): boolean {
    const strip = (s: string) => stripComments(s).replace(/\s+/g, "");
    return strip(original) === strip(refactored);
  }

  run(originalCode: string, code: string, absPath: string, relPath: string): GateFingerprint {
    for (const gate of this.gates) {
      const result = gate(originalCode, code, absPath, relPath);
      if (result) return result;
    }
    throw new Error("No gate matched - this should not happen");
  }
}

// ── prompt service ─────────────────────────────────────────────────────────

class PromptService {
  async buildPrompt(absPath: string, relPath: string, originalCode: string): Promise<{ system: string; user: string; lessonIds: number }> {
    const goalsBullets = await renderGoalsBullets();
    const enhanceCtx = await buildEnhanceContext(absPath, relPath, "refactor");
    const systemTail = enhanceCtx.systemBlocks.join("");
    const userTail = enhanceCtx.userBlocks.join("");
    const framingInstruction = FRAMING_INSTRUCTION["repair"];

    const refactorSystem = `You are a senior code reviewer improving a TypeScript file inside an autonomous self-improvement pipeline. Your changes will be typechecked and pushed to GitHub as the system's live state.

Your job: find and fix REAL issues. Do NOT make cosmetic changes (type annotations, magic numbers, syntax modernization). Those are pointless. Instead, look for:

1. BUGS: null/undefined crashes, missing error handling, unhandled edge cases, race conditions, off-by-one errors, resource leaks (unclosed handles)
2. ERROR HANDLING: bare try/catch that swallows errors, missing error context, unhelpful error messages. Add actionable error messages with context.
3. INPUT VALIDATION: functions that assume valid input and would crash or misbehave on bad input. Add guard clauses with clear errors.
4. PERFORMANCE: obvious inefficiencies — O(n²) where O(n) works, repeated computations in loops, unnecessary allocations, synchronous I/O that could be async.
5. SECURITY: injection risks, unsafe eval, hardcoded secrets, missing input sanitization.
6. DEAD CODE: unused imports, unreachable branches, commented-out code.

SYSTEM DIRECTION — higher-level goals (self-governed: seeded by the operator, owned, reviewed and updated by the loop's own goal review; rank above more hardening):
This codebase is a live, long-running autonomous pipeline: a Next.js dashboard polling many APIs on timers, a background loop worker, and a WebSocket state stream. When the file offers the opportunity, spend your change budget moving these goals forward:
${goalsBullets}
Robustness budget rule: if this file ALREADY has its basic robustness in place (guards, error handling, validation present and correct), do NOT add more defensive null-checks — improve the design or performance instead. A fourth null-guard on already-guarded code is churn, not improvement.

HARD RULES (violating any rule fails the pipeline):
- Preserve EVERY top-level exported symbol (function, class, interface, type, const). Do not rename or remove them.
- Do NOT add header comments, banners, or branding.
- Do NOT add unused interfaces or types.
- Do NOT change the public API signature of any export (parameter names, types, return type must stay the same).
- Keep changes focused — don't rewrite the whole file. Only fix real issues.
- If there are NO real issues to fix, output the original code unchanged.

OUTPUT FORMAT (mandatory):
- First, write a SHORT summary (1-5 bullet points) of what you changed and why. Start with "## Changes" on its own line.
- Then output the complete refactored code in a single fenced \`\`\`typescript block.
- Example:
## Changes
- Added null check in parseX() — could crash on undefined input
- Replaced bare catch with contextual error message in fetchY()
- Added input validation for limit parameter (negative values caused infinite loop)

\`\`\`typescript
// the full file with fixes applied
\`\`\`
${systemTail}`;

    const refactorUser = `File: ${relPath}\n\n\`\`\`typescript\n${originalCode}\n\`\`\`\n${userTail}${framingInstruction} Use the architecture context above (if present) to avoid breaking changes that would affect importing modules. Output the summary first, then the code.`;

    return { system: refactorSystem, user: refactorUser, lessonIds: enhanceCtx.lessonIds.length };
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function sha16(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

async function sh(cmd: string): Promise<string> {
  const proc = Bun.spawn(["bash", "-c", cmd], { cwd: PROJECT_ROOT });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

/** Walk git history of a path newest-first; return content whose sha256[:16] matches. */
async function recoverBySha(relPath: string, wantSha: string): Promise<string | null> {
  const log = await sh(`git log --format=%H -- "${relPath}" | head -150`);
  for (const c of log.split("\n").filter(Boolean)) {
    const content = await sh(`git show ${c}:"${relPath}" 2>/dev/null`);
    if (content && sha16(content) === wantSha) return content;
  }
  return null;
}

function appendJsonl(row: Record<string, unknown>): void {
  console.log(JSON.stringify(row));
  appendFileSync(OUT_JSONL, JSON.stringify(row) + "\n");
}

// ── modes ────────────────────────────────────────────────────────────────

class ReplayService {
  private providerLegs: ProviderLegs;
  private gatePipeline: GatePipeline;
  private promptService: PromptService;

  constructor() {
    this.providerLegs = new ProviderLegs();
    this.gatePipeline = new GatePipeline();
    this.promptService = new PromptService();
  }

  async sample(): Promise<void> {
    const db = new PrismaClient();
    const failRows = await db.mutationCorpus.findMany({
      where: { failureType: "COMPILE_ERROR" },
      orderBy: { createdAt: "desc" },
      take: 400,
    });
    const seen = new Set<string>();
    const cases: CaseMeta[] = [];
    let idx = 0;
    for (const r of failRows) {
      if (seen.has(r.filePath)) continue;
      seen.add(r.filePath);
      cases.push({ idx: idx++, filePath: r.filePath, originalSha: r.originalSha, cycleNumber: r.cycleNumber, historical: r.gateOutcome, control: false });
      if (cases.length >= MAX_FAIL_FILES) break;
    }
    const nFail = cases.length;
    const passRows = await db.mutationCorpus.findMany({
      where: { gateOutcome: "enhanced" },
      orderBy: { createdAt: "desc" },
      take: 60,
    });
    const seenPass = new Set<string>();
    for (const r of passRows) {
      if (seenPass.has(r.filePath) || seen.has(r.filePath)) continue;
      seenPass.add(r.filePath);
      cases.push({ idx: idx++, filePath: r.filePath, originalSha: r.originalSha, cycleNumber: r.cycleNumber, historical: r.gateOutcome, control: true });
      if (cases.length - nFail >= MAX_PASS_CONTROLS) break;
    }
    writeFileSync(OUT_CASES, JSON.stringify(cases, null, 1));
    console.log(`cases: ${cases.length} (${nFail} failure files, ${cases.length - nFail} controls) → ${OUT_CASES}`);
    await db.$disconnect();
  }

  async run(caseIdx: number, leg: string): Promise<void> {
    const cases: CaseMeta[] = JSON.parse(readFileSync(OUT_CASES, "utf-8"));
    const c = cases.find((x) => x.idx === caseIdx);
    if (!c) throw new Error(`no case idx=${caseIdx}`);

    const originalCode = await recoverBySha(c.filePath, c.originalSha);
    if (!originalCode) {
      appendJsonl({ kind: "sha-miss", file: c.filePath, cycle: c.cycleNumber, leg });
      return;
    }
    const absPath = resolve(PROJECT_ROOT, c.filePath);
    const prompt = await this.promptService.buildPrompt(absPath, c.filePath, originalCode);

    const legFn = this.providerLegs.getLeg(leg);
    const r = await legFn(prompt.system, prompt.user);
    if (!r.ok) {
      appendJsonl({ kind: "leg-error", file: c.filePath, cycle: c.cycleNumber, control: c.control, leg, error: r.error, latencyMs: r.latencyMs });
      return;
    }
    const { summary, code } = extractSummaryAndCode(r.content);
    const syn = syntaxCheck(code, c.filePath);
    const fp: GateFingerprint = syn.ok
      ? this.gatePipeline.run(originalCode, code, absPath, c.filePath)
      : { outcome: "typecheck-fail", failureType: "COMPILE_ERROR", tsCodes: ["SYNTAX"], firstError: syn.error, astViolations: [], newBytes: code.length };
    appendJsonl({
      kind: "verdict",
      file: c.filePath,
      cycle: c.cycleNumber,
      control: c.control,
      leg,
      model: r.model,
      latencyMs: r.latencyMs,
      summaryLine: (summary || "").split("\n")[0]?.slice(0, 90),
      outcome: fp.outcome,
      failureType: fp.failureType,
      tsCodes: fp.tsCodes,
      firstError: fp.firstError?.slice(0, 220),
      astViolations: fp.astViolations,
      origBytes: originalCode.length,
      newBytes: fp.newBytes,
    });
  }

  status(): void {
    if (!existsSync(OUT_JSONL)) {
      console.log("no runs yet");
      return;
    }
    const lines = readFileSync(OUT_JSONL, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const verdicts = lines.filter((l) => l.kind === "verdict");
    const errors = lines.filter((l) => l.kind === "leg-error");
    const byLeg: Record<string, { verdicts: number; pass: number; compile: number; other: number; errors: number }> = {};
    for (const leg of ["zai", "nvidia", "gemini"]) byLeg[leg] = { verdicts: 0, pass: 0, compile: 0, other: 0, errors: 0 };
    for (const v of verdicts) {
      const b = byLeg[v.leg] ?? (byLeg[v.leg] = { verdicts: 0, pass: 0, compile: 0, other: 0, errors: 0 });
      b.verdicts++;
      if (v.outcome === "pass") b.pass++;
      else if (v.outcome === "typecheck-fail") b.compile++;
      else b.other++;
    }
    for (const e of errors) {
      const b = byLeg[e.leg];
      if (b) b.errors++;
    }
    console.log(JSON.stringify(byLeg, null, 1));
  }
}

// ── entry ────────────────────────────────────────────────────────────────

const mode = process.argv[2];
const replayService = new ReplayService();

(async () => {
  if (mode === "sample") await replayService.sample();
  else if (mode === "run") await replayService.run(Number(process.argv[3]), process.argv[4]);
  else if (mode === "status") replayService.status();
  else {
    console.log("usage: sample | run <caseIdx> <leg> | status");
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  console.error("fatal:", e);
  process.exit(1);
});