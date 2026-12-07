/**
 * MODEL-INDEPENDENCE EXPERIMENT — Section 14 item 2 of the independent
 * review (2026-12-05), operator-approved for immediate execution.
 *
 * The question: the failure-generalization layer reports COMPILE_ERROR as
 * SYSTEMIC (481 failures / 79 files, trend flat). Is that failure class a
 * property of the LOOP PROCESS (prompt shape, gate design, task selection
 * — would reproduce on any model) or of a specific PROVIDER (would change
 * under a different model)?
 *
 * The review's prescribed answer: replay the SAME failure-mutation prompt
 * across independent providers and compare the failure fingerprints.
 *
 *   Same failure class + same fingerprint on every leg
 *     → PROCESS-attributed. Per-provider tuning would not help; the fix
 *       lives in the loop's own design (which is exactly the operator's
 *       "burn it, it's free" stress-test posture — the failures ARE the
 *       signal, not waste).
 *   Failure classes diverge across legs / a leg passes where another fails
 *     → PROVIDER-attributed. Per-provider tuning is warranted.
 *
 * Design (fidelity guarantees):
 *   1. Tasks come from the REAL SelfTask queue — status "failed" rows the
 *      loop itself just burned, with their real kind/line/evidence and the
 *      loop's own lastError for historical comparison.
 *   2. Prompts are built by the loop's own buildTaskPrompt (extracted from
 *      task-executor.ts for exactly this purpose) — byte-identical to what
 *      the running loop sends, including any active postmortem constraints.
 *   3. Each provider leg is called DIRECTLY (no fallback chain, no shared
 *      429 gate) so a leg's result is that provider's raw behavior with the
 *      prompt, not the chain's routing decision. The Z.AI leg mirrors the
 *      loop's own call shape (thinking disabled, temperature 0.1, 180s
 *      deadline race) but deliberately does NOT touch the loop's escalation
 *      gate — an experiment must not corrupt the live loop's cooldown state.
 *   4. Outputs run the IDENTICAL gate ladder as task-executor.executeViaLlm:
 *      extractCodeBlock → detectTruncation → unchanged-check → syntaxCheck
 *      → typecheckRefactor. Same order, same gates, same in-memory-only
 *      guarantee: NOTHING is ever written to the source tree. The experiment
 *      is diagnostic; it never mutates code regardless of armed/freeze state.
 */

import ZAI from "z-ai-web-dev-sdk";
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { db } from "@/lib/db";
import { PROJECT_ROOT } from "../core/paths";
import { extractCodeBlock } from "../llm/agent-llm";
import { nvidiaComplete } from "../llm/nvidia-direct";
import { geminiComplete } from "../llm/gemini-direct";
import { recordLlmUsage } from "../llm/llm-usage";
import { parseOpenAiUsage, type LlmUsageSnapshot } from "../llm/usage-snapshot";
import { detectTruncation } from "./code-analysis";
import { syntaxCheck, typecheckRefactor } from "./in-memory-typecheck";
import { buildTaskPrompt } from "./task-executor";
import { TASK_KINDS } from "./self-task-generator";

const LLM_CALL_TIMEOUT_MS = 180_000; // same deadline as the loop's own legs
const DEFAULT_TASK_LIMIT = 3;

/** Best-effort full GC between full-project typecheck builds. Each
 *  typecheckRefactor() constructs a fresh whole-project TypeScript program
 *  (hundreds of MB peak under bun/JSC). Back-to-back legs previously OOM-
 *  killed the process at ~2.3GB RSS — the sandbox ceiling. Guarded: on a
 *  non-bun runtime (the API route under node) this is a no-op. */
function gcNow(): void {
  try {
    const b = (globalThis as { Bun?: { gc?: (sync: boolean) => unknown } }).Bun;
    if (typeof b?.gc === "function") b.gc(true);
  } catch {
    /* best-effort */
  }
}

/** Kinds the loop executes via the LLM path (the only prompts worth
 *  replaying — deterministic kinds never see a provider). */
const LLM_KINDS: string[] = Object.entries(TASK_KINDS)
  .filter(([, spec]) => spec.method === "llm")
  .map(([kind]) => kind);

// ── Types ────────────────────────────────────────────────────────────────

export type GateVerdict =
  | "PASS"
  | "COMPILE_ERROR"
  | "SYNTAX_ERROR"
  | "TRUNCATED"
  | "NO_CODE"
  | "UNCHANGED";

export interface LegResult {
  provider: "nvidia" | "gemini" | "zai";
  model: string;
  /** Provider returned usable content (fingerprinting applies). */
  served: boolean;
  /** When served=false: the provider-level reason (geo-block, 429, …). */
  providerError?: string;
  /** Verbatim loop-gate decision (contamination included — what the
   *  loop's gate would actually have decided on this output). */
  verdict?: GateVerdict;
  /** Baseline-subtracted decision — what the provider's OUTPUT itself
   *  caused. Attribution uses this, not `verdict`. */
  causalVerdict?: GateVerdict;
  /** Normalized failure fingerprint (first NEW error for COMPILE_ERROR). */
  fingerprint?: string;
  /** Ambient project errors in the baseline program at replay time. */
  ambientErrors?: number;
  latencyMs: number;
}

export interface TaskReplay {
  taskId: string;
  kind: string;
  filePath: string;
  line: number;
  attempts: number;
  /** The loop's own rejection text for this task (truncated) — the
   *  historical fingerprint the replay is compared against. */
  loopLastError?: string;
  /** First TS error code (e.g. "TS2322") found in loopLastError, if any. */
  loopTsCode?: string;
  legs: LegResult[];
  /** Size of the ambient-error baseline for this task's program. >0 means
   *  the project was already type-dirty when replayed — the loop's gate
   *  rejects fixes for reasons a provider cannot control. */
  ambientErrors: number;
  /** process   = same failure class on every served leg (loop-design
   *              shaped, provider-independent) — computed on CAUSAL
   *              (baseline-subtracted) verdicts
   *  provider  = divergent classes / a pass among failures
   *  neither   = every served leg PASSED (the loop's historical failure
   *              did not reproduce anywhere — stochastic, not structural)
   *  inconclusive = fewer than two served legs */
  attribution: "process" | "provider" | "non-reproducing" | "inconclusive";
  /** All failing legs produced the SAME normalized fingerprint. */
  crossProviderFingerprintMatch: boolean | null;
  /** The replay reproduced the loop's own historical TS error code. */
  reproducedLoopFailure: boolean | null;
}

export interface ExperimentRun {
  id: string;
  startedAt: string;
  finishedAt: string;
  taskLimit: number;
  tasks: TaskReplay[];
  summary: {
    tasksReplayed: number;
    legsServed: number;
    legsUnavailable: number;
    processAttributed: number;
    providerAttributed: number;
    nonReproducing: number;
    inconclusive: number;
    compileErrorReproducedAcrossProviders: number;
    /** Tasks whose baseline program was already type-dirty (ambient
     *  contamination present at replay time). */
    ambientContaminatedTasks: number;
    verdict: string;
  };
}

// ── Fingerprinting ───────────────────────────────────────────────────────

/** Normalize a gate error into a comparable fingerprint: paths stripped,
 *  line/col numbers flattened (they shift between semantically-equal
 *  outputs), whitespace collapsed. Two legs "match" when these agree —
 *  that is the cross-provider persistence signal. */
function normalizeFingerprint(err: string): string {
  return err
    .toLowerCase()
    .replaceAll("/home/z/my-project/", "")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

/** Pull the first TypeScript error code ("TS2322") out of an error string. */
function firstTsCode(err: string | undefined): string | undefined {
  if (!err) return undefined;
  return err.match(/\bTS\d+\b/)?.[0];
}

// ── Provider legs (direct, isolated) ─────────────────────────────────────

interface DirectCallResult {
  served: boolean;
  content: string;
  providerError?: string;
  model: string;
  latencyMs: number;
  /** Provider-measured usage when the SDK reports it. */
  usage?: LlmUsageSnapshot;
}

// The SDK's default export has a private constructor — derive the instance
// type from the create() factory (same trick as agent-llm's ZAIType).
type ExperimentZai = Awaited<ReturnType<typeof ZAI.create>>;

/** Chat-completion body type derived from the INSTANCE type (never from a
 *  narrowed variable): `Parameters<typeof zai.…>` inside the function body
 *  resolves `typeof zai` in TYPE position, where control-flow narrowing
 *  does NOT apply — the declared `ExperimentZai | null` leaked TS18047
 *  "'zai' is possibly 'null'" into every full-project typecheck, which the
 *  running loop's gate then attributed to whatever file it was checking,
 *  poisoning its SelfTask queue with false COMPILE_ERRORs (2026-12-06).
 *  Lesson: in a self-mutating codebase, YOUR module's type errors become
 *  EVERY task's gate failure. */
type ZaiChatBody = Parameters<NonNullable<ExperimentZai>["chat"]["completions"]["create"]>[0];

/** Z.AI SDK instance, cached per-process on globalThis (Turbopack loads
 *  this module into multiple instances — same rationale as agent-llm's
 *  gateState). Deliberately SEPARATE from the loop's cached instance and
 *  gate: the experiment must not consume or corrupt the loop's cooldown. */
function experimentZai(): Promise<ExperimentZai | null> {
  const g = globalThis as unknown as {
    __modelIndepZai?: Promise<ExperimentZai | null>;
  };
  if (!g.__modelIndepZai) {
    g.__modelIndepZai = ZAI.create().catch(() => null);
  }
  return g.__modelIndepZai;
}

async function callZaiDirect(system: string, user: string): Promise<DirectCallResult> {
  const started = performance.now();
  try {
    const zai = await experimentZai();
    if (!zai) {
      return { served: false, content: "", providerError: "ZAI SDK unavailable", model: "", latencyMs: 0 };
    }
    // Mirrors the loop's own Z.AI leg call shape (agent-llm.ts): thinking
    // disabled, temperature passthrough, 180s deadline race. NO gate
    // interaction — strikes/cooldowns stay untouched by design.
    const createParams = {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      thinking: { type: "disabled" },
      temperature: 0.1,
    } as ZaiChatBody;

    const timeoutSignal = AbortSignal.timeout(LLM_CALL_TIMEOUT_MS);
    const createWithOptions = zai.chat.completions.create as unknown as (
      body: ZaiChatBody,
      options?: { signal?: AbortSignal }
    ) => Promise<{
      choices?: Array<{ message?: { content?: string } }>;
      model?: string;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    }>;

    const completion = await Promise.race([
      createWithOptions(createParams, { signal: timeoutSignal }),
      new Promise<never>((_, reject) => {
        const timeoutError = () => new Error(`LLM call timed out after ${LLM_CALL_TIMEOUT_MS / 1000}s`);
        if (timeoutSignal.aborted) {
          reject(timeoutError());
          return;
        }
        timeoutSignal.addEventListener("abort", () => reject(timeoutError()), { once: true });
      }),
    ]);
    const content = completion.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      return { served: false, content: "", providerError: "empty response", model: (completion as { model?: string }).model ?? "", latencyMs: Math.round(performance.now() - started) };
    }
    return {
      served: true,
      content,
      model: (completion as { model?: string }).model ?? "zai-unknown",
      latencyMs: Math.round(performance.now() - started),
      usage: parseOpenAiUsage(completion.usage),
    };
  } catch (err) {
    return {
      served: false,
      content: "",
      providerError: (err as Error).message?.slice(0, 300) ?? "unknown error",
      model: "",
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

// ── The gate ladder (same stages as task-executor.executeViaLlm, plus a
//    baseline-error separation the executor itself does not need) ───────
//
// CONTAMINATION LESSON (2026-12-06, live): this experiment's first run
// measured ITS OWN MODULE's type error as a cross-provider COMPILE_ERROR.
// The full-project typecheck gate checks EVERY file — a pre-existing error
// anywhere in the program rejects a task's fix no matter how valid the
// provider's output was. The loop's real gate behaves the same way (that
// IS the process, and it legitimately rejected our fixes), but an
// experiment that wants to compare PROVIDERS must not attribute ambient
// project state to either provider.
//
// So every task computes a BASELINE first: the errors of the UNMODIFIED
// file's program. A leg's compile failure is only provider-caused when it
// introduces errors BEYOND that baseline. Both verdicts are recorded:
//   verdict       — verbatim loop-gate decision (fidelity: what the loop
//                   would have done with this output, contamination and all)
//   causalVerdict — baseline-subtracted (what the provider itself caused)
// Attribution runs on causalVerdicts; `ambientErrors` records the baseline
// size so contamination is measurable, not hidden.

interface GateLadderResult {
  /** Verbatim loop-gate decision. */
  verdict: GateVerdict;
  /** Baseline-subtracted decision (what the provider's output caused).
   *  Equals `verdict` except: ambient-only COMPILE_ERRORs (all errors
   *  present in the unmodified project) become PASS here. */
  causalVerdict: GateVerdict;
  fingerprint?: string;
  /** Number of ambient (baseline) project errors at replay time. */
  ambientErrors: number;
  /** First error introduced BEYOND the baseline, if any. */
  newError?: string;
}

function computeBaselineErrors(absPath: string, baseCode: string): Set<string> {
  const baseline = typecheckRefactor(absPath, baseCode);
  gcNow();
  return new Set(baseline.errors.map((e) => normalizeFingerprint(e)));
}

function runGateLadder(
  newCode: string | null,
  baseCode: string,
  absPath: string,
  relPath: string,
  baseline: Set<string>
): GateLadderResult {
  if (!newCode || newCode.trim().length === 0) {
    return { verdict: "NO_CODE", causalVerdict: "NO_CODE", fingerprint: "empty code block / no fenced output", ambientErrors: baseline.size };
  }

  const truncation = detectTruncation(newCode, baseCode, relPath);
  if (truncation.truncated) {
    const fp = normalizeFingerprint(truncation.reason ?? "truncated (unknown)");
    return { verdict: "TRUNCATED", causalVerdict: "TRUNCATED", fingerprint: fp, ambientErrors: baseline.size };
  }

  if (newCode.trim() === baseCode.trim()) {
    return { verdict: "UNCHANGED", causalVerdict: "UNCHANGED", fingerprint: "returned file unchanged", ambientErrors: baseline.size };
  }

  const syntax = syntaxCheck(newCode, relPath);
  if (!syntax.ok) {
    const fp = normalizeFingerprint(syntax.error ?? "syntax error");
    return { verdict: "SYNTAX_ERROR", causalVerdict: "SYNTAX_ERROR", fingerprint: fp, ambientErrors: baseline.size };
  }

  const check = typecheckRefactor(absPath, newCode);
  gcNow(); // release the full-project program before the next leg's build
  if (!check.ok) {
    // Baseline subtraction: which errors are NEW relative to the
    // unmodified project? Ambient-only failure → the loop would still
    // reject (verdict COMPILE_ERROR) but the provider caused nothing
    // (causalVerdict PASS).
    const newOnes = check.errors.filter((e) => !baseline.has(normalizeFingerprint(e)));
    const first = check.errors[0] ?? "typecheck failed (no error text)";
    if (newOnes.length === 0) {
      return {
        verdict: "COMPILE_ERROR",
        causalVerdict: "PASS",
        fingerprint: `ambient-only: ${normalizeFingerprint(first)}`,
        ambientErrors: baseline.size,
        newError: undefined,
      };
    }
    return {
      verdict: "COMPILE_ERROR",
      causalVerdict: "COMPILE_ERROR",
      fingerprint: normalizeFingerprint(newOnes[0]),
      ambientErrors: baseline.size,
      newError: newOnes[0].slice(0, 300),
    };
  }

  return { verdict: "PASS", causalVerdict: "PASS", ambientErrors: baseline.size };
}

// ── Task selection ───────────────────────────────────────────────────────

/** Pick the loop's own recent FAILED LLM-kind tasks — the exact prompts
 *  the loop just burned. Deduped per file (three failures on one file is
 *  one replay subject, not three) and capped at taskLimit. Fail-soft:
 *  an empty selection is a valid run ("no failed tasks to replay").
 *  Exported for the crash-tolerant runner (one subprocess per task). */
export async function listReplayTaskCandidates(taskLimit: number): Promise<
  Array<{ id: string; kind: string; filePath: string; line: number; evidence: string; attempts: number; lastError: string | null }>
> {
  const failed = await db.selfTask.findMany({
    where: { status: "failed", kind: { in: LLM_KINDS } },
    orderBy: { updatedAt: "desc" },
    take: 60,
  });
  const seenFiles = new Set<string>();
  const picked: typeof failed = [];
  for (const t of failed) {
    if (seenFiles.has(t.filePath)) continue;
    seenFiles.add(t.filePath);
    picked.push(t);
    if (picked.length >= taskLimit) break;
  }
  return picked.map((t) => ({
    id: t.id,
    kind: t.kind,
    filePath: t.filePath,
    line: t.line,
    evidence: t.evidence,
    attempts: t.attempts,
    lastError: t.lastError,
  }));
}

// ── The experiment ───────────────────────────────────────────────────────

function resultFilePath(): string {
  return join(PROJECT_ROOT, ".git", "info", "loop-experiments", "model-independence-latest.json");
}

export async function getLastExperimentRun(): Promise<ExperimentRun | null> {
  const g = globalThis as unknown as { __modelIndepLastRun?: ExperimentRun };
  if (g.__modelIndepLastRun) return g.__modelIndepLastRun;
  const p = resultFilePath();
  if (!existsSync(p)) return null;
  try {
    const run = JSON.parse(readFileSync(p, "utf-8")) as ExperimentRun;
    g.__modelIndepLastRun = run;
    return run;
  } catch {
    return null;
  }
}

export function isExperimentRunning(): boolean {
  const g = globalThis as unknown as { __modelIndepInFlight?: boolean };
  return g.__modelIndepInFlight === true;
}

/** Hard per-leg wall-clock cap. nvidiaComplete/geminiComplete have their
 *  own internal retries + cooldown probes; chained they can exceed any
 *  single-call deadline. The cap guarantees a bounded experiment run:
 *  at 240s/leg a full 3-task run cannot exceed ~36min even in the worst
 *  case, and in practice legs return in 10-40s. */
const LEG_DEADLINE_MS = 240_000;

function withDeadline<T>(p: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} exceeded ${LEG_DEADLINE_MS / 1000}s leg deadline`)), LEG_DEADLINE_MS)
    ),
  ]);
}


/** Replay ONE failed SelfTask across every provider leg and attribute the
 *  outcome. Exported for the crash-tolerant runner: each task replays in
 *  its own process (full-project typecheck programs are the memory hog
 *  that OOM-killed the monolithic run), writes its partial JSON, and
 *  exits — freeing the TS program memory with the process. */
export async function replaySingleTask(
  task: { id: string; kind: string; filePath: string; line: number; evidence: string; attempts: number; lastError: string | null },
  opts?: { onEvent?: (msg: string) => void }
): Promise<TaskReplay> {
  const emit = (msg: string) => {
    try {
      opts?.onEvent?.(msg);
    } catch {
      /* progress is best-effort */
    }
  };
  const base: TaskReplay = {
    taskId: task.id,
    kind: task.kind,
    filePath: task.filePath,
    line: task.line,
    attempts: task.attempts,
    loopLastError: task.lastError?.slice(0, 300) ?? undefined,
    loopTsCode: firstTsCode(task.lastError ?? undefined),
    legs: [],
    ambientErrors: 0,
    attribution: "inconclusive",
    crossProviderFingerprintMatch: null,
    reproducedLoopFailure: null,
  };

  const absPath = join(PROJECT_ROOT, task.filePath);
  let code: string;
  try {
    code = readFileSync(absPath, "utf-8");
  } catch {
    emit(`[${task.filePath}:${task.line}] file unreadable — recorded inconclusive`);
    return base;
  }

  // Baseline FIRST: the unmodified project's own errors. Legs are only
  // charged for errors BEYOND this set (see the contamination lesson above
  // the gate ladder).
  emit(`[${task.filePath.split("/").pop()}:${task.line}] computing ambient-error baseline…`);
  const baseline = computeBaselineErrors(absPath, code);
  base.ambientErrors = baseline.size;
  emit(`[${task.filePath.split("/").pop()}:${task.line}] baseline: ${baseline.size} ambient error(s) ${baseline.size > 0 ? "(PROJECT TYPE-DIRTY)" : "(clean)"}`);

  // The loop's own prompt builder — byte-identical prompts across legs.
  emit(`[${task.filePath}:${task.line}] building prompt (${code.length}B file, ${task.kind})…`);
  const { system, user } = await buildTaskPrompt(task, code);

  // Legs run sequentially: one in-flight provider call at a time, so
  // the experiment adds at most one concurrent call on top of the
  // running loop's own serialized traffic.
  const legs: LegResult[] = [];

  // Leg 1 — NVIDIA NIM (direct)
  {
    emit(`[${task.filePath.split("/").pop()}:${task.line}] leg 1/3: nvidia…`);
    const t0 = performance.now();
    try {
      const nv = await withDeadline(
        nvidiaComplete({ systemPrompt: system, userPrompt: user, temperature: 0.1 }),
        "nvidia"
      );
      if (nv.ok) {
        const gate = runGateLadder(extractCodeBlock(nv.content), code, absPath, task.filePath, baseline);
        legs.push({ provider: "nvidia", model: nv.model, served: true, verdict: gate.verdict, causalVerdict: gate.causalVerdict, fingerprint: gate.fingerprint, ambientErrors: gate.ambientErrors, latencyMs: Math.round(performance.now() - t0) });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] nvidia → ${gate.verdict}${gate.causalVerdict !== gate.verdict ? ` (causal: ${gate.causalVerdict})` : ""} (${Math.round(performance.now() - t0)}ms)`);
        // Direct leg bypasses llmComplete — meter here (operator directive,
        // 2026-12-07: every LLM call lands an LlmUsage row, no exceptions).
        recordLlmUsage({
          provider: "nvidia",
          model: nv.model,
          ok: true,
          usage: nv.usage,
          inputChars: system.length + user.length,
          outputChars: nv.content.length,
          taskId: task.id,
          artifactPath: task.filePath,
          purpose: "model-independence",
          attempts: 1,
          latencyMs: Math.round(performance.now() - t0),
        });
      } else {
        legs.push({ provider: "nvidia", model: nv.model || "", served: false, providerError: `${nv.errorKind ?? "error"}: ${(nv.error ?? "unknown").slice(0, 200)}`, latencyMs: Math.round(performance.now() - t0) });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] nvidia unavailable: ${nv.errorKind ?? "error"} (${Math.round(performance.now() - t0)}ms)`);
      }
    } catch (err) {
      legs.push({ provider: "nvidia", model: "", served: false, providerError: `deadline/error: ${(err as Error).message.slice(0, 200)}`, latencyMs: Math.round(performance.now() - t0) });
      emit(`[${task.filePath.split("/").pop()}:${task.line}] nvidia DEADLINE/ERROR: ${(err as Error).message.slice(0, 120)}`);
    }
  }

  // Leg 2 — Gemini direct. When unconfigured/disabled/geo-blocked it is
  // recorded as unavailable and EXCLUDED from attribution — an
  // unavailability is NOT a code fingerprint.
  {
    emit(`[${task.filePath.split("/").pop()}:${task.line}] leg 2/3: gemini…`);
    const t0 = performance.now();
    try {
      const gem = await withDeadline(
        geminiComplete({ systemPrompt: system, userPrompt: user, temperature: 0.1 }),
        "gemini"
      );
      if (gem.ok) {
        const gate = runGateLadder(extractCodeBlock(gem.content), code, absPath, task.filePath, baseline);
        legs.push({ provider: "gemini", model: gem.model, served: true, verdict: gate.verdict, causalVerdict: gate.causalVerdict, fingerprint: gate.fingerprint, ambientErrors: gate.ambientErrors, latencyMs: Math.round(performance.now() - t0) });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] gemini → ${gate.verdict}${gate.causalVerdict !== gate.verdict ? ` (causal: ${gate.causalVerdict})` : ""} (${Math.round(performance.now() - t0)}ms)`);
        // Direct leg bypasses llmComplete — meter here (a prefetch-cache
        // hit arrives with ZERO_USAGE and costs $0, honestly).
        recordLlmUsage({
          provider: "gemini",
          model: gem.model,
          ok: true,
          usage: gem.usage,
          inputChars: system.length + user.length,
          outputChars: gem.content.length,
          taskId: task.id,
          artifactPath: task.filePath,
          purpose: "model-independence",
          attempts: 1,
          latencyMs: Math.round(performance.now() - t0),
        });
      } else {
        legs.push({ provider: "gemini", model: gem.model || "", served: false, providerError: `${gem.errorKind ?? "error"}: ${(gem.error ?? "unknown").slice(0, 200)}`, latencyMs: Math.round(performance.now() - t0) });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] gemini unavailable: ${gem.errorKind ?? "error"} (${Math.round(performance.now() - t0)}ms)`);
      }
    } catch (err) {
      legs.push({ provider: "gemini", model: "", served: false, providerError: `deadline/error: ${(err as Error).message.slice(0, 200)}`, latencyMs: Math.round(performance.now() - t0) });
      emit(`[${task.filePath.split("/").pop()}:${task.line}] gemini DEADLINE/ERROR: ${(err as Error).message.slice(0, 120)}`);
    }
  }

  // Leg 3 — Z.AI SDK (direct, gate-isolated)
  {
    emit(`[${task.filePath.split("/").pop()}:${task.line}] leg 3/3: zai…`);
    try {
      const r = await withDeadline(callZaiDirect(system, user), "zai");
      if (r.served) {
        const gate = runGateLadder(extractCodeBlock(r.content), code, absPath, task.filePath, baseline);
        legs.push({ provider: "zai", model: r.model, served: true, verdict: gate.verdict, causalVerdict: gate.causalVerdict, fingerprint: gate.fingerprint, ambientErrors: gate.ambientErrors, latencyMs: r.latencyMs });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] zai → ${gate.verdict}${gate.causalVerdict !== gate.verdict ? ` (causal: ${gate.causalVerdict})` : ""} (${r.latencyMs}ms)`);
        // Direct leg bypasses llmComplete — meter here.
        recordLlmUsage({
          provider: "zai",
          model: r.model,
          ok: true,
          usage: r.usage,
          inputChars: system.length + user.length,
          outputChars: r.content.length,
          taskId: task.id,
          artifactPath: task.filePath,
          purpose: "model-independence",
          attempts: 1,
          latencyMs: r.latencyMs,
        });
      } else {
        legs.push({ provider: "zai", model: r.model, served: false, providerError: r.providerError, latencyMs: r.latencyMs });
        emit(`[${task.filePath.split("/").pop()}:${task.line}] zai unavailable: ${r.providerError?.slice(0, 120)} (${r.latencyMs}ms)`);
      }
    } catch (err) {
      legs.push({ provider: "zai", model: "", served: false, providerError: `deadline/error: ${(err as Error).message.slice(0, 200)}`, latencyMs: 0 });
      emit(`[${task.filePath.split("/").pop()}:${task.line}] zai DEADLINE/ERROR: ${(err as Error).message.slice(0, 120)}`);
    }
  }

  // ── Attribution (on CAUSAL verdicts — ambient contamination excluded) ─
  const servedLegs = legs.filter((l) => l.served && l.causalVerdict);
  const failingVerdicts = servedLegs.filter((l) => l.causalVerdict !== "PASS");

  let attribution: TaskReplay["attribution"] = "inconclusive";
  let crossMatch: boolean | null = null;
  if (servedLegs.length >= 2) {
    const classes = new Set(servedLegs.map((l) => l.causalVerdict));
    if (classes.size === 1 && classes.has("PASS")) {
      // Every provider PASSED (causally) where the loop failed: the failure
      // is not a deterministic property of prompt+file — it is sampling
      // variance, ambient gate contamination, or historical file-state.
      attribution = "non-reproducing";
      crossMatch = null;
    } else if (classes.size === 1) {
      // Same failure class on every independent provider → the
      // failure is process-shaped, not model-shaped.
      attribution = "process";
      crossMatch = new Set(failingVerdicts.map((l) => l.fingerprint)).size === 1;
    } else {
      // Divergent verdicts (or a pass among failures) — provider-specific.
      attribution = "provider";
      crossMatch = false;
    }
  }

  const loopTs = firstTsCode(task.lastError ?? undefined);
  const replayTs = servedLegs
    .map((l) => firstTsCode(l.fingerprint))
    .filter((c): c is string => Boolean(c));
  const reproduced = loopTs ? replayTs.includes(loopTs) : null;

  const result: TaskReplay = {
    ...base,
    ambientErrors: base.ambientErrors,
    legs,
    attribution,
    crossProviderFingerprintMatch: crossMatch,
    reproducedLoopFailure: reproduced,
  };
  emit(`[${task.filePath.split("/").pop()}:${task.line}] attribution=${attribution} crossMatch=${crossMatch}`);
  return result;
}

/** Aggregate replayed tasks into the final run + verdict. Exported so the
 *  crash-tolerant runner's merge step computes the EXACT same verdict the
 *  in-process path would have. */
export function aggregateExperimentRun(
  tasks: TaskReplay[],
  meta: { startedAt: string; taskLimit: number }
): ExperimentRun {
  const legsServed = tasks.reduce((n, t) => n + t.legs.filter((l) => l.served).length, 0);
  const legsUnavailable = tasks.reduce((n, t) => n + t.legs.filter((l) => !l.served).length, 0);
  const processAttributed = tasks.filter((t) => t.attribution === "process").length;
  const providerAttributed = tasks.filter((t) => t.attribution === "provider").length;
  const nonReproducing = tasks.filter((t) => t.attribution === "non-reproducing").length;
  const inconclusive = tasks.filter((t) => t.attribution === "inconclusive").length;
  const compileReproduced = tasks.filter(
    (t) => t.legs.filter((l) => l.served && l.causalVerdict === "COMPILE_ERROR").length >= 2
  ).length;
  const ambientContaminatedTasks = tasks.filter((t) => t.ambientErrors > 0).length;

  let verdict: string;
  if (legsServed < 2) {
    verdict = "INCONCLUSIVE — fewer than two provider legs served; nothing to compare. Check provider availability and re-run.";
  } else if (providerAttributed > 0 && processAttributed === 0) {
    verdict = "PROVIDER-ATTRIBUTED — failure classes diverge across providers; per-provider tuning is warranted.";
  } else if (processAttributed > 0 && providerAttributed === 0) {
    verdict = `PROCESS-ATTRIBUTED — identical failure classes reproduce across independent providers (${compileReproduced} task(s) with cross-provider COMPILE_ERROR). The gate failures are properties of the loop's prompt/gate/task design, not of any single model; per-provider tuning would not change the outcome.`;
  } else if (processAttributed > 0 && providerAttributed > 0) {
    verdict = `MIXED — ${processAttributed} task(s) reproduce identically across providers (process-shaped), ${providerAttributed} diverge (provider-specific). Fix the process-shaped classes first; tune per-provider only where the data says so.`;
  } else if (nonReproducing > 0) {
    verdict = `NOT-REPRODUCING — every served leg passed where the loop failed (${nonReproducing} task(s)). The historical COMPILE_ERROR mass is not a deterministic property of prompt+file: it is sampling variance and historical file-state, not a structural bug in the prompt.`;
  } else {
    verdict = "INCONCLUSIVE — tasks replayed but no attribution signal emerged (provider unavailability dominated).";
  }

  return {
    id: `mi-${Date.now()}`,
    startedAt: meta.startedAt,
    finishedAt: new Date().toISOString(),
    taskLimit: meta.taskLimit,
    tasks,
    summary: {
      tasksReplayed: tasks.length,
      legsServed,
      legsUnavailable,
      processAttributed,
      providerAttributed,
      nonReproducing,
      inconclusive,
      compileErrorReproducedAcrossProviders: compileReproduced,
      ambientContaminatedTasks,
      verdict,
    },
  };
}

function persistRun(run: ExperimentRun): void {
  try {
    const dir = join(PROJECT_ROOT, ".git", "info", "loop-experiments");
    mkdirSync(dir, { recursive: true });
    writeFileSync(resultFilePath(), JSON.stringify(run, null, 2), "utf-8");
  } catch {
    // Persistence is best-effort; the caller still gets the full run.
  }
}

/** In-process full run (API-route path). NOTE on memory: each task's gate
 *  ladder builds full-project TypeScript programs — under bun the whole
 *  run can exceed the sandbox's RSS ceiling and be OOM-killed. The
 *  crash-tolerant runner (.zscripts/run-model-independence.ts) replays
 *  one task per process instead; prefer it for CLI execution. */
export async function runModelIndependenceExperiment(opts?: {
  taskLimit?: number;
  /** Progress sink for CLI runners (the module itself is silent).
   *  Fatal errors in the sink never affect the run. */
  onEvent?: (msg: string) => void;
}): Promise<ExperimentRun> {
  const emit = (msg: string) => {
    try {
      opts?.onEvent?.(msg);
    } catch {
      /* progress is best-effort */
    }
  };
  const g = globalThis as unknown as { __modelIndepInFlight?: boolean; __modelIndepLastRun?: ExperimentRun };
  if (g.__modelIndepInFlight) {
    throw new Error("an experiment run is already in flight");
  }
  g.__modelIndepInFlight = true;
  const startedAt = new Date().toISOString();
  const taskLimit = Math.max(1, Math.min(6, opts?.taskLimit ?? DEFAULT_TASK_LIMIT));

  try {
    const selected = await listReplayTaskCandidates(taskLimit);
    emit(`selected ${selected.length} failed SelfTask(s) for replay`);
    const tasks: TaskReplay[] = [];
    for (const task of selected) {
      tasks.push(await replaySingleTask(task, { onEvent: opts?.onEvent }));
      gcNow();
    }
    const run = aggregateExperimentRun(tasks, { startedAt, taskLimit });
    persistRun(run);
    g.__modelIndepLastRun = run;
    return run;
  } finally {
    g.__modelIndepInFlight = false;
  }
}
