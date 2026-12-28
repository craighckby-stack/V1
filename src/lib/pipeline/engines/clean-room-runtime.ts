import { llmComplete, extractCodeBlock } from "../llm/agent-llm";

export type LifecycleState =
  | "uninitialized"
  | "booting"
  | "ready"
  | "running"
  | "degraded"
  | "disposed";

export class LifecycleKernel {
  private state: LifecycleState = "uninitialized";
  private abortController: AbortController | null = null;
  private readonly listeners = new Set<(state: LifecycleState) => void>();

  public boot(): void {
    if (this.state === "ready" || this.state === "running") return;
    this.transition("booting");
    this.abortController = new AbortController();
    this.transition("ready");
  }

  public getSignal(): AbortSignal | undefined {
    return this.abortController?.signal;
  }

  public transition(next: LifecycleState): void {
    this.state = next;
    for (const l of this.listeners) {
      try {
        l(next);
      } catch (e) {
        // Log listener error with context instead of silently ignoring
        console.error(`LifecycleKernel listener failed during transition to ${next}:`, e);
      }
    }
  }

  public getState(): LifecycleState {
    return this.state;
  }

  public isReadyOrRunning(): boolean {
    return this.state === "ready" || this.state === "running";
  }

  public onStateChange(listener: (state: LifecycleState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public dispose(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.transition("disposed");
    this.listeners.clear();
  }
}

export interface ReactStep {
  stepNumber: number;
  thought: string;
  actionName?: string;
  actionPayload?: unknown;
  observation?: string;
  isTerminal: boolean;
  llmUsed?: boolean;
  llmLatencyMs?: number;
}

export class ReactLoopEngine {
  private readonly maxSteps: number;

  constructor(maxSteps = 8) {
    this.maxSteps = maxSteps;
  }

  public async runLoop(
    goal: string,
    executeStep: (stepNumber: number, previousSteps: ReactStep[]) => Promise<ReactStep>
  ): Promise<ReactStep[]> {
    if (!goal || typeof goal !== 'string') {
      throw new Error('Invalid goal: must be a non-empty string');
    }
    if (typeof executeStep !== 'function') {
      throw new Error('Invalid executeStep: must be a function');
    }

    const history: ReactStep[] = [];
    const seenActions = new Set<string>();

    for (let step = 1; step <= this.maxSteps; step++) {
      const current = await executeStep(step, history);
      if (!current || typeof current !== 'object') {
        throw new Error(`Invalid step result at step ${step}: must be an object`);
      }
      
      history.push(current);
      if (current.isTerminal) break;
      
      if (current.actionName) {
        if (!current.actionName || typeof current.actionName !== 'string') {
          throw new Error(`Invalid actionName at step ${step}: must be a string`);
        }
        
        try {
          const actionSig = `${current.actionName}:${JSON.stringify(current.actionPayload || {})}`;
          if (seenActions.has(actionSig)) {
            history.push({
              stepNumber: step + 1,
              thought: `CYCLE DETECTED: Action ${current.actionName} previously executed with identical arguments. Tripping loop circuit breaker.`,
              isTerminal: true,
              observation: "Loop terminated by defensive invariant.",
            });
            break;
          }
          seenActions.add(actionSig);
        } catch (e) {
          throw new Error(`Failed to serialize action payload at step ${step}: ${e instanceof Error ? e.message : 'unknown error'}`);
        }
      }
    }

    if (history.length >= this.maxSteps && !history[history.length - 1]?.isTerminal) {
      history.push({
        stepNumber: this.maxSteps + 1,
        thought: `MAX STEPS REACHED: Loop terminated after ${this.maxSteps} steps without reaching a terminal state.`,
        isTerminal: true,
        observation: "Loop terminated by step limit.",
      });
    }

    return history;
  }
}

export interface StreamChunk {
  type: "delta" | "thought" | "tool_call" | "finish";
  content: string;
}

export class UnifiedModelStreamAdapter {
  public async *decodeStream(chunks: string[]): AsyncGenerator<StreamChunk> {
    for (const chunk of chunks) {
      yield { type: "delta", content: chunk };
    }
    yield { type: "finish", content: "" };
  }
}

export class ToolSandboxVFSEngine {
  private readonly memoryFs = new Map<string, string>();

  private sanitizePath(path: string): string {
    const normalized = path.replace(/\\/g, "/");
    if (normalized.includes("../") || normalized.startsWith("../") || normalized === "..") {
      throw new Error(`SECURITY ALERT: Path traversal barrier breached (${path}). Sandbox access denied.`);
    }
    return normalized.startsWith("/") ? normalized.slice(1) : normalized;
  }

  public writeFile(path: string, content: string): void {
    const safePath = this.sanitizePath(path);
    this.memoryFs.set(safePath, content);
  }

  public readFile(path: string): string {
    const safePath = this.sanitizePath(path);
    const content = this.memoryFs.get(safePath);
    if (content === undefined) {
      throw new Error(`Virtual file not found: ${path}`);
    }
    return content;
  }

  public listFiles(): string[] {
    return Array.from(this.memoryFs.keys());
  }

  public hasFile(path: string): boolean {
    try {
      const safe = this.sanitizePath(path);
      return this.memoryFs.has(safe);
    } catch {
      return false;
    }
  }

  public clear(): void {
    this.memoryFs.clear();
  }
}

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tokensEstimate: number;
  timestamp: number;
}

export class SessionTreeTokenBudgetEngine {
  private readonly nodes = new Map<string, SessionTreeNode>();
  private activeLeafId: string | null = null;
  private readonly tokenCap: number;

  constructor(tokenCap = 8192) {
    this.tokenCap = tokenCap;
  }

  public addMessage(
    role: SessionTreeNode["role"],
    content: string,
    parentId?: string
  ): SessionTreeNode {
    const node: SessionTreeNode = {
      id: `node-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      parentId: parentId ?? this.activeLeafId,
      role,
      content,
      tokensEstimate: Math.ceil(content.length / 4),
      timestamp: Date.now(),
    };
    this.nodes.set(node.id, node);
    this.activeLeafId = node.id;
    return node;
  }

  public getActivePath(): SessionTreeNode[] {
    const path: SessionTreeNode[] = [];
    let currentId = this.activeLeafId;
    while (currentId) {
      const node = this.nodes.get(currentId);
      if (!node) break;
      path.unshift(node);
      currentId = node.parentId;
    }
    return path;
  }

  public getTotalBudget(): { used: number; cap: number; percentage: number } {
    const path = this.getActivePath();
    const used = path.reduce((sum, n) => sum + n.tokensEstimate, 0);
    return {
      used,
      cap: this.tokenCap,
      percentage: Math.min(100, Math.round((used / this.tokenCap) * 100)),
    };
  }

  public compactHistory(): number {
    const path = this.getActivePath();
    const totalTokens = path.reduce((sum, n) => sum + n.tokensEstimate, 0);
    let pruned = 0;
    if (totalTokens > this.tokenCap * TOKEN_COMPACT_THRESHOLD && path.length > MIN_PATH_LENGTH_FOR_PRUNING) {
      const toPrune = path.slice(1, path.length - PRUNE_KEEP_COUNT);
      for (const node of toPrune) {
        this.nodes.delete(node.id);
        pruned++;
      }
    }
    return pruned;
  }
}

export interface EngineExecutionResult {
  engineId: string;
  goal: string;
  status: "COMPLETED" | "DEGRADED" | "HALTED";
  lifecycleState: LifecycleState;
  tokenBudget: { used: number; cap: number; percentage: number };
  vfsFiles: string[];
  steps: ReactStep[];
  finalAnswer: string;
  proposedEvolvedCode: string;
  llmUsed: boolean;
  llmTotalLatencyMs: number;
  llmError?: string;
}

const PLAN_SYSTEM = `You are the planning step inside a bounded ReAct agent loop. Given a code refactor goal and the current file contents, output a concise refactor plan in 3-5 bullet points. Do NOT output the refactored code — only the plan. Keep it under 200 words.`;

const REFACTOR_SYSTEM = `You are the execution step inside a bounded ReAct agent loop. You receive a refactor plan and the COMPLETE original code. Output ONLY the refactored code in a single fenced code block. The output MUST be the complete file — every import, declaration, and statement of the original must appear in your output (refactored as instructed); do not omit, summarize, or elide any part. Preserve every public symbol name exactly. Apply the plan faithfully without changing public API. Do not include any explanation, preamble, or conversational text outside the code block.`;

// CONTEXT CEILING (fix 2026-12-14, "TARGET always fails at last pass"): the
// engine used to slice the prompt to MAX_CODE_LENGTH=6000 chars AND its
// system prompt demanded "resulting file size under 18000 bytes". For any
// real file (e.g. AgentOrchestra.tsx at 36KB) that guaranteed one of two
// honest-failure modes: the model refactored a 6KB fragment that could
// never pass the full-file AST gate (score 0 → REJECTED), or it complied
// with the 18KB cap by destroying half the file / refusing with prose
// (0-diff → HALTED). The pipeline then burns a tribunal on an objectively
// broken proposal and the operator sees "all stages green, fails at the
// last pass". Now: the prompt carries the WHOLE file up to a generous
// ceiling; files past the ceiling fail FAST with an honest reason instead
// of a fragment rewrite (the output of a fragment rewrite would REPLACE
// the whole file at push time — silent data loss). 120k chars ≈ 30k
// tokens input/output — within every provider in the LLM chain.
const MAX_CONTEXT_CHARS = 120_000;
const MAX_FALLBACK_PLAN_LENGTH = 240;
const DEFAULT_MAX_STEPS = 5;
const TOKEN_COMPACT_THRESHOLD = 0.8;
const MIN_PATH_LENGTH_FOR_PRUNING = 4;
const PRUNE_KEEP_COUNT = 3;

export async function executeCleanRoomEngine(
  engineId: string,
  goal: string,
  options?: { originalCode?: string; filePath?: string; postmortemConstraints?: string }
): Promise<EngineExecutionResult> {
  const lifecycle = new LifecycleKernel();
  lifecycle.boot();
  lifecycle.transition("running");

  const vfs = new ToolSandboxVFSEngine();
  const session = new SessionTreeTokenBudgetEngine();
  const reactLoop = new ReactLoopEngine(DEFAULT_MAX_STEPS);

  const originalCode = options?.originalCode ?? "";
  const filePath = options?.filePath ?? "workspace/target.ts";
  const postmortemConstraints = options?.postmortemConstraints ?? "";
  vfs.writeFile(filePath, originalCode || `// Target code for engine ${engineId}`);
  session.addMessage("user", goal);

  // Oversized-file fast-fail: honest DEGRADED result, no LLM spend, no
  // fragment rewrite that would silently replace the whole file on push.
  if (originalCode.length > MAX_CONTEXT_CHARS) {
    const reason = `file exceeds engine context ceiling (${originalCode.length} > ${MAX_CONTEXT_CHARS} chars) — refusing to refactor a truncated fragment, because the fragment would REPLACE the whole file at push time`;
    session.addMessage("assistant", `Engine degraded: ${reason}`);
    lifecycle.transition("ready");
    return {
      engineId,
      goal,
      status: "DEGRADED",
      lifecycleState: lifecycle.getState(),
      tokenBudget: session.getTotalBudget(),
      vfsFiles: vfs.listFiles(),
      steps: [],
      finalAnswer: `Clean-Room Engine [${engineId}] degraded: ${reason}.`,
      proposedEvolvedCode: "",
      llmUsed: false,
      llmTotalLatencyMs: 0,
      llmError: reason,
    };
  }

  let proposedEvolvedCode = "";
  let llmUsed = false;
  let llmTotalLatencyMs = 0;
  let llmError: string | undefined;

  const steps = await reactLoop.runLoop(goal, async (stepNumber) => {
    if (stepNumber === 1) {
      const planUser = `Goal: ${goal}

File contents (COMPLETE file, ${originalCode.length} chars):
\`\`\`
${originalCode}
\`\`\`

Output a 3-5 bullet refactor plan only.`;
      const planRes = await llmComplete({
        systemPrompt: PLAN_SYSTEM,
        userPrompt: planUser,
        temperature: 0.2,
        // Plan output is tiny (≤200 words), but the INPUT is now the whole
        // file — small explicit budget keeps short-output providers happy.
        maxTokens: 1024,
      });
      llmTotalLatencyMs += planRes.latencyMs;
      if (planRes.ok) {
        llmUsed = true;
        session.addMessage("assistant", planRes.content);
        return {
          stepNumber,
          thought: `[Pillar 1/2] Inspected ${filePath} in VFS sandbox (${originalCode.length} bytes). Asked LLM for a refactor plan.`,
          actionName: "plan",
          actionPayload: { filePath },
          observation: planRes.content.slice(0, MAX_FALLBACK_PLAN_LENGTH),
          isTerminal: false,
          llmUsed: true,
          llmLatencyMs: planRes.latencyMs,
        };
      }
      llmError = planRes.error;
      // No fallback plan is invented here (de-mock): a canned plan would
      // inject fabricated planning content into the session history. The
      // observation records the truth; the refactor step below will also
      // fail without the LLM, and the downstream pipeline keeps the
      // original code unchanged.
      return {
        stepNumber,
        thought: `[Pillar 1/2] LLM unavailable (${planRes.error}). Planning cannot proceed without the LLM.`,
        actionName: "plan_unavailable",
        actionPayload: { filePath },
        observation: `LLM unavailable (${planRes.error}) — planning step skipped, no plan fabricated.`,
        isTerminal: false,
        llmUsed: false,
        llmLatencyMs: planRes.latencyMs,
      };
    }

    if (stepNumber === 2) {
      const lang = filePath.toLowerCase().split(".").pop() || "ts";
      const planContext = session.getActivePath().slice(-2).map((n) => n.content).join("\n\n");
      const postmortemBlock = postmortemConstraints
        ? `${postmortemConstraints}\n\nThe constraints above are from previous failed attempts on this file. You MUST follow them.`
        : "";
      const refactorUser = `Refactor plan:
${planContext}
${postmortemBlock}

Original code (\`${lang}\`, COMPLETE file, ${originalCode.length} chars — your output must cover ALL of it):
\`\`\`${lang}
${originalCode}
\`\`\`

Output ONLY the refactored code in a single \`\`\`${lang} fenced block — the COMPLETE refactored file (same scope as the input, nothing omitted). Preserve every public symbol name exactly.`;
      const refactorRes = await llmComplete({
        systemPrompt: REFACTOR_SYSTEM,
        userPrompt: refactorUser,
        temperature: 0.2,
        // OUTPUT BUDGET (fix 2026-12-14): without an explicit maxTokens the
        // providers apply their ~4-5k default and the refactored file is
        // CUT mid-body (~18KB observed on a 36KB input) — the AST gate
        // then scores 0 on the truncated output (AST_SYMBOL_DROPPED +
        // AST_STRUCTURAL_DRIFT) and the run REJECTs at the last pass.
        // Budget = input size estimate + refactor churn headroom, clamped
        // to a range every provider in the chain accepts.
        maxTokens: Math.min(16384, Math.max(8192, Math.ceil(originalCode.length / 3))),
      });
      llmTotalLatencyMs += refactorRes.latencyMs;
      if (refactorRes.ok) {
        const code = extractCodeBlock(refactorRes.content);
        if (code) {
          proposedEvolvedCode = code;
          llmUsed = true;
          session.addMessage("assistant", code);
          return {
            stepNumber,
            thought: `[Pillar 4/5] LLM produced refactored code (${code.length} bytes). VFS sandbox remains isolated.`,
            actionName: "refactor",
            actionPayload: { engine: engineId, bytes: code.length },
            observation: `Refactored code emitted (${code.length} bytes).`,
            isTerminal: false,
            llmUsed: true,
            llmLatencyMs: refactorRes.latencyMs,
          };
        }
      }
      llmError = llmError ?? refactorRes.error;
      return {
        stepNumber,
        thought: `[Pillar 4/5] LLM unavailable for refactor step (${refactorRes.error}). No code produced; downstream keeps the original unchanged.`,
        actionName: "refactor_fallback",
        actionPayload: { engine: engineId },
        observation: "No LLM code produced; downstream pipeline keeps the original code unchanged (0-diff halt).",
        isTerminal: false,
        llmUsed: false,
        llmLatencyMs: refactorRes.latencyMs,
      };
    }

    return {
      stepNumber,
      thought: `[Pillar 3] Engine '${engineId}' concluded${
        llmUsed ? " via LLM" : " without LLM (no fallback plan fabricated)"
      }.`,
      isTerminal: true,
      observation: `Execution concluded within step budget. LLM used: ${llmUsed}.`,
    };
  });

  const status: EngineExecutionResult["status"] = llmUsed ? "COMPLETED" : "DEGRADED";
  const finalAnswer = llmUsed
    ? `Clean-Room Engine [${engineId}] produced ${proposedEvolvedCode.length} bytes of refactored code via LLM. Token budget at ${session.getTotalBudget().percentage}%.`
    : `Clean-Room Engine [${engineId}] degraded: LLM unavailable (${llmError}). No refactored code produced; downstream pipeline keeps the original code unchanged.`;

  session.addMessage("assistant", finalAnswer);
  lifecycle.transition("ready");

  return {
    engineId,
    goal,
    status,
    lifecycleState: lifecycle.getState(),
    tokenBudget: session.getTotalBudget(),
    vfsFiles: vfs.listFiles(),
    steps,
    finalAnswer,
    proposedEvolvedCode,
    llmUsed,
    llmTotalLatencyMs,
    llmError,
  };
}