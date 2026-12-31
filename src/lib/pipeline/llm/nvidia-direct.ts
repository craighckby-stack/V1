/**
 * NVIDIA Direct — calls NVIDIA's hosted NIM catalog (integrate.api.nvidia.com)
 * with the user-pasted API key. OpenAI-compatible Chat Completions endpoint.
 *
 * ── TIER 1 in the provider chain ──────────────────────────────────────
 * agent-llm.ts tries NVIDIA first (when a key is configured), then Gemini
 * (with the geo-bypass proxy), then the Z.AI SDK chain. NVIDIA is first
 * because:
 *   1. NO GEO-BLOCK from the HK sandbox (unlike Google Gemini). Saves the
 *      entire proxy deploy + cold-start dance.
 *   2. The hosted free catalog is fast — tested p50 ~1.7s tribunal,
 *      ~14s refactor on Bolt (nemotron-3.5-bolt-e4b — went 400 DEGRADED
 *      2026-12-15; current default nemotron-3-nano-omni-30b-a3b-reasoning
 *      verified ~1.9s guided_json). 18× the 30s target.
 *   3. $0 — rate-limit-only free tier, ~6K calls/month for LOOP vs
 *      125K-2M headroom depending on plan.
 *
 * ── The trade-off NVIDIA's docs won't tell you about ──────────────────
 * The hosted API catalog is a PROTOTYPE endpoint. Models rotate WITHOUT
 * NOTICE — every model NVIDIA's own docs recommend in this conversation
 * (qwen/qwen2.5-coder-32b-instruct, meta/llama-3.3-70b-instruct,
 * deepseek-ai/deepseek-r1) was already HTTP 410 Gone when tested. The
 * default model below (Bolt) is itself a ~6-month preview window.
 *
 * That's why this module classifies 410 as a permanent error
 * (`errorKind: "model-not-found"`) — so the chain falls through to the
 * next provider without burning retries on a dead model id. The operator
 * swaps in a new model id via the config panel; the loop never stalls.
 *
 * ── guided_json for the review tribunal ───────────────────────────────
 * NVIDIA NIM supports `guided_json` (constrained decoding at the token
 * level — output is guaranteed valid JSON against the supplied schema).
 * Used by the debate tribunal in debate-llm.ts via the `guidedJson`
 * option below. Schema adherence: 3/3 in testing vs prompt-only ~70%.
 *
 * ── Error classification ──────────────────────────────────────────────
 * Mirrors GeminiCallResult's errorKind enum so agent-llm.ts can switch
 * uniformly across providers. Kinds:
 *   - "model-not-found" (404 / 410) — permanent; advance to next provider
 *   - "quota" (429) — permanent; agent-llm.ts owns the cooldown gate
 *   - "auth" (401/403) — permanent; bad key, no retry
 *   - "network" — transient; retryable
 *   - "transient" (502/503/504/overloaded) — retryable
 *   - "empty" — the model returned 200 with no content; not retryable
 *   - "http" — generic other-HTTP error
 *   - "not-configured" — no NVIDIA key saved; tier 1 is a no-op
 */
import { db } from "@/lib/db";
import { openToken } from "../crypto/token-vault";
import { parseOpenAiUsage, type LlmUsageSnapshot } from "./usage-snapshot";

const SINGLETON_ID = "singleton";

// ── Endpoint ───────────────────────────────────────────────────────────
const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1/chat/completions";
// OpenAI-compatible catalog list — the live model inventory used by the
// auto-swap self-heal (and the operator's catalog-pick script).
const NVIDIA_MODELS_URL = "https://integrate.api.nvidia.com/v1/models";

// ── Call deadline ──────────────────────────────────────────────────────
// Mirrors agent-llm.ts LLM_CALL_TIMEOUT_MS. Without a hard ceiling, a
// hung socket (connection open, zero bytes flowing) stalls the
// process-wide serialized llmComplete queue — every consumer (ratchet,
// enhance, tribunal, red-team) waits on that one queue.
const NVIDIA_CALL_TIMEOUT_MS = 120_000; // 120s
const NVIDIA_PROBE_TIMEOUT_MS = 15_000; // 15s for verify + recovery probes

// ── Retry config ──────────────────────────────────────────────────────
// Transient errors get retried up to MAX_RETRIES times. 429 is NOT
// retried here — agent-llm.ts owns the cross-provider 429 cooldown.
const MAX_RETRIES = 2;
const RETRY_DELAYS_MS = [500, 1500]; // 0.5s, then 1.5s (plus jitter)
const JITTER_MS = 200;

// ── Per-model circuit breaker (concept: same as gemini-direct.ts) ────
// When a model returns 429 / 503, trip a 15s breaker so subsequent
// calls skip it. The 410 case (model gone) does NOT trip the breaker —
// a deprecated model id is a config issue, not an overload, and we
// don't want to penalize a future reconfiguration.
const CIRCUIT_BREAKER_COOLDOWN_MS = 15_000;
const modelCircuitBreakers = new Map<string, number>();

function breakerClear(model: string): boolean {
  const until = modelCircuitBreakers.get(model);
  if (!until) return true;
  if (Date.now() >= until) {
    modelCircuitBreakers.delete(model);
    return true;
  }
  return false;
}

function tripBreaker(model: string): void {
  modelCircuitBreakers.set(model, Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS);
}

/** Snapshot of the per-model breaker map — for the status API + UI. */
export function nvidiaModelBreakers(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [model, until] of modelCircuitBreakers) {
    if (until > Date.now()) out[model] = until;
  }
  return out;
}

/** One-shot health snapshot for the status API + UI. Pure in-memory read
 *  — cheap enough for every status poll, no I/O, never throws. */
export function nvidiaHealthSnapshot(): {
  breakers: Record<string, number>;
  disabled: boolean;
} {
  return {
    breakers: nvidiaModelBreakers(),
    disabled: process.env.NVIDIA_DISABLED === "true",
  };
}

// ── Cooldown state for the whole NVIDIA leg (mirrors gemini-direct.ts) ──
// 410 Gone on the configured model arms a 10-min cooldown so subsequent
// calls skip straight to the next provider (Gemini → Z.AI) instead of
// re-burning a request on a known-dead model id. Every 60s during
// cooldown, a recovery probe is sent — if the operator swapped the
// model id (and the new one works), the cooldown clears immediately.
// Both slots live on globalThis (same rule as gemini-direct's shared
// slot): module-local `let`s fragment across Turbopack route graphs, so
// a dead-model cooldown discovered in one graph stayed unknown in the
// rest and every graph re-burned a request on the dead model.
const __nvidiaSharedSlot = globalThis as unknown as {
  __nvidiaDirectShared?: {
    modelDeadUntil: number;
    lastProbeAt: number;
    // AUTO-SWAP self-heal state (2026-12-15): single-flight + spacing so
    // a persistent catalog outage can't hammer GET /v1/models from every
    // model-not-found path.
    lastAutoSwapAt: number;
    autoSwapInFlight: boolean;
  };
};
if (!__nvidiaSharedSlot.__nvidiaDirectShared) {
  __nvidiaSharedSlot.__nvidiaDirectShared = {
    modelDeadUntil: 0,
    lastProbeAt: 0,
    lastAutoSwapAt: 0,
    autoSwapInFlight: false,
  };
}
const nvidiaShared = __nvidiaSharedSlot.__nvidiaDirectShared;
const DEAD_COOLDOWN_MS = 10 * 60 * 1000; // 10 min
const RECOVERY_PROBE_INTERVAL_MS = 60 * 1000; // 60s
// audit 2026-12-09: NVIDIA NIM answers 404 for a retired/unknown model id
// as well as 410 — the old classifier only matched 410 (+ body text), so a
// dead 404 model was misclassified as generic "http", never armed the
// dead-model cooldown, and re-burned a request on every call until the
// cascade fell through to Gemini.
const MODEL_NOT_FOUND_STATUSES = new Set([404, 410]);
const MODEL_NOT_FOUND_ERROR_TEXT_PATTERN = /end of life|no longer available|degraded function cannot be invoked/i;

/** Detect the NVIDIA hosted-catalog "DEGRADED function cannot be invoked"
 *  400 body. The platform returns this (instead of a 410) when a preview
 *  model's window closes — the model is still listed but its function is
 *  marked DEGRADED and cannot be invoked. Semantically identical to 410
 *  Gone for our purposes: the operator needs to swap the model id, and
 *  the loop should arm the dead-model cooldown instead of re-burning a
 *  request on every call. Used by the llm-config route to route this
 *  status to the model-EOL branch (clear message + forceSave) instead of
 *  the generic 500 "Verification failed" fallthrough. */
export function isNvidiaDegradedFunctionBody(text: string | null | undefined): boolean {
  return !!text && /degraded function cannot be invoked/i.test(text);
}

interface NvidiaConfig {
  apiKey: string;
  model: string;
}

/** Read the stored NVIDIA config (with key) — server-side only. */
export async function getNvidiaConfig(): Promise<NvidiaConfig | null> {
  try {
    const row = await db.llmConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!row) return null;
    // Empty key = not configured (the column has @default("")). Treat the
    // same as no row — agent-llm.ts falls through to the next provider.
    if (!row.nvidiaApiKey) return null;
    // openToken unwraps sealed envelopes; legacy plaintext passes through
    // unchanged. A failed open (missing/corrupt vault key) yields "" —
    // treat as not-configured rather than calling with an empty key.
    const apiKey = openToken(row.nvidiaApiKey);
    if (!apiKey) return null;
    return { apiKey, model: row.nvidiaModel || "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning" };
  } catch (error) {
    // Throw a contextual error on DB failure with full error information
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Database error retrieving NVIDIA configuration for ID ${SINGLETON_ID}: ${errorMessage}`);
  }
}

/** Public view (key never included) — for the UI status indicator. */
export async function getNvidiaConfigPublic(): Promise<{
  configured: boolean;
  model?: string;
  lastUsedAt?: string | null;
}> {
  if (!SINGLETON_ID) return { configured: false };
  try {
    const row = await db.llmConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!row || !row.nvidiaApiKey) return { configured: false };
    return {
      configured: true,
      model: row.nvidiaModel,
      lastUsedAt: row.nvidiaLastUsedAt?.toISOString() ?? null,
    };
  } catch (error) {
    // Log the error contextually instead of failing silently or crashing
    console.error(`Failed to retrieve Nvidia configuration for ID ${SINGLETON_ID}:`, error);
    return { configured: false };
  }
}

export interface NvidiaCallResult {
  ok: boolean;
  content: string;
  error?: string;
  latencyMs: number;
  model: string;
  /** Provider-measured token usage, when NIM reports it. Absent on failures. */
  usage?: LlmUsageSnapshot;
  // Error classification — mirrors GeminiCallResult's errorKind enum so
  // agent-llm.ts can switch uniformly. Omitted when ok:true.
  errorKind?:
    | "model-not-found"
    | "quota"
    | "auth"
    | "network"
    | "transient"
    | "empty"
    | "http"
    | "not-configured";
  retries?: number;
}

// ── Helpers ───────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  const jitter = Math.floor(Math.random() * JITTER_MS);
  return new Promise((r) => setTimeout(r, ms + jitter));
}

/** Is this HTTP status worth retrying? (transient server-side issues.) */
function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** Does this error body suggest a transient issue worth retrying? */
function isTransientBody(errText: string): boolean {
  return /overloaded|temporarily|try again|rate limit/i.test(errText);
}

/** Classify an error into a kind. Mirrors gemini-direct.ts. */
function classifyError(status: number | null, errText: string): NvidiaCallResult["errorKind"] {
  if (status == null) return "network";
  if (typeof status !== "number" || !Number.isFinite(status)) return "http";
  if (MODEL_NOT_FOUND_STATUSES.has(status) || MODEL_NOT_FOUND_ERROR_TEXT_PATTERN.test(errText)) return "model-not-found";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "quota";
  if (isTransientStatus(status) || isTransientBody(errText)) return "transient";
  return "http";
}

// ── The single attempt ────────────────────────────────────────────────
interface CallOpts {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  /** Optional JSON schema for `guided_json` (constrained decoding).
   *  Used by the debate tribunal to guarantee schema adherence. */
  guidedJson?: Record<string, unknown>;
}

async function callNvidiaOnce(
  cfg: NvidiaConfig,
  opts: CallOpts,
  started: number,
  model: string,
): Promise<{ result: NvidiaCallResult; transient: boolean; overload: boolean }> {
  // OpenAI-compatible Chat Completions body. `guided_json` is a NIM-
  // specific extension; the endpoint ignores fields it doesn't know.
  const body: Record<string, unknown> = {
    model,
    messages: [
      // "system" (not "assistant"): instruction authority of the
      // tribunal/gate prompts depends on the provider treating this
      // turn as a directive, not as a prior assistant reply it may
      // freely continue or contradict.
      { role: "system", content: opts.systemPrompt },
      { role: "user", content: opts.userPrompt },
    ],
    temperature: opts.temperature ?? 0.1,
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.guidedJson !== undefined) body.guided_json = opts.guidedJson;

  try {
    const res = await fetch(NVIDIA_BASE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      // Hard 120s deadline: on abort the fetch rejects, the catch
      // below classifies it as network/transient, and the cascade
      // either retries or falls through to the Gemini leg.
      signal: AbortSignal.timeout(NVIDIA_CALL_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const kind = classifyError(res.status, errText);
      const transient = kind === "transient";
      const overload = kind === "quota" || kind === "transient";

      // Arm the dead-model cooldown ONLY for model-not-found — the
      // failure mode that persists until the operator swaps the id.
      if (kind === "model-not-found") {
        nvidiaShared.modelDeadUntil = Date.now() + DEAD_COOLDOWN_MS;
      }

      // Friendly error: surface dead-model statuses distinctly so the
      // operator knows to swap the model id (not the key, not the network).
      // 400 DEGRADED is now classified as model-not-found too — state it
      // honestly as "degraded" rather than the misleading "not found".
      const modelGoneReason =
        res.status === 410
          ? "end-of-life"
          : res.status === 400
            ? "degraded (function cannot be invoked — preview window likely closed)"
            : "not found";
      const friendlyError =
        kind === "model-not-found"
          ? `NVIDIA ${model} ${res.status} (model ${modelGoneReason} — open the NVIDIA panel and pick a current model id from the catalog; cool-down 10min)`
          : `NVIDIA ${model} ${res.status}: ${errText.slice(0, 160)}`;

      return {
        result: {
          ok: false,
          content: "",
          error: friendlyError,
          latencyMs: Math.round(performance.now() - started),
          model,
          errorKind: kind,
        },
        transient,
        overload,
      };
    }

    // Parse-guard (2026-12-09 audit): a 200 with an HTML gateway error
    // page (proxy/CDN interference) would throw here, fall into the outer
    // catch, and be misclassified "network" → burned retries + cascade
    // churn instead of failing fast as an http-kind error.
    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
      error?: { message?: string };
    } | null;
    if (!json) {
      return {
        result: {
          ok: false,
          content: "",
          error: `NVIDIA ${model} returned a non-JSON 200 body (gateway interference?)`,
          latencyMs: Math.round(performance.now() - started),
          model,
          errorKind: "http",
        },
        transient: false,
        overload: false,
      };
    }

    // NIM can return 200 with an error envelope (rare, but real).
    if (json.error?.message && !json.choices?.length) {
      return {
        result: {
          ok: false,
          content: "",
          error: `NVIDIA error: ${json.error.message}`,
          latencyMs: Math.round(performance.now() - started),
          model,
          errorKind: "http",
        },
        transient: false,
        overload: false,
      };
    }

    const content = json.choices?.[0]?.message?.content ?? "";
    if (!content.trim()) {
      return {
        result: {
          ok: false,
          content: "",
          error: "NVIDIA returned empty content",
          latencyMs: Math.round(performance.now() - started),
          model,
          errorKind: "empty",
        },
        transient: false,
        overload: false,
      };
    }

    return {
      result: {
        ok: true,
        content,
        latencyMs: Math.round(performance.now() - started),
        model,
        usage: parseOpenAiUsage(json.usage),
      },
      transient: false,
      overload: false,
    };
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    return {
      result: {
        ok: false,
        content: "",
        error: `NVIDIA network error: ${msg}`,
        latencyMs: Math.round(performance.now() - started),
        model,
        errorKind: "network",
      },
      transient: true, // network blips often clear on retry
      overload: true, // a network error on one model is worth trying the next
    };
  }
}

// ── Recovery probe (mirrors gemini-direct.ts probeGemini) ────────────
async function probeNvidia(cfg: NvidiaConfig, model: string): Promise<{ ok: boolean; error?: string }> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: "hi" }],
    temperature: 0,
    max_tokens: 1,
  };
  try {
    const res = await fetch(NVIDIA_BASE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(NVIDIA_PROBE_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const errText = await res.text().catch(() => "");
    const kind = classifyError(res.status, errText);
    // Only model-not-found or auth means "still dead/bad".
    // 429 / 503 / etc. mean the upstream is reachable, just busy —
    // treat those as "block lifted, but busy" and clear the cooldown.
    if (kind === "model-not-found" || kind === "auth") {
      return { ok: false, error: `probe ${kind}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "probe network error" };
  }
}

// ── AUTO-SWAP SELF-HEAL (loop enhancement, 2026-12-15) ──────────────
// The hosted catalog is a prototype endpoint: models rotate without
// notice, and the loop used to demand an OPERATOR visit to pick a new
// id every time one died — 10 minutes of cooldown per dead id, every
// cycle falling through to Gemini (geo-blocked) → Z.AI while the panel
// sat there saying "pick a current model id". But NVIDIA exposes an
// OpenAI-compatible catalog list (GET /v1/models), so the loop can heal
// itself: on a model-not-found failure, list the live catalog, rank the
// chat-capable ids (fast Nemotron/Qwen families first), probe the top
// candidates with a guided_json tribunal-style call, and write the
// first live id into the config. The cooldown clears immediately and
// the loop stays on tier 1 ($0, no geo-block) with zero operator help.
//
// Why a guided_json probe (not the bare "say OK" probe): live proof —
// nemotron-3.5-lightning-30b-a3b passed a 3-token probe but returned
// EMPTY content on the guided path the tribunal actually uses. The swap
// must validate the call shape the loop really makes.
//
// Safety rails:
//   - single-flight (autoSwapInFlight) + 5-min spacing (lastAutoSwapAt)
//     so a persistent outage can't hammer the catalog;
//   - fire-and-forget from nvidiaComplete — the swap runs OUTSIDE the
//     serialized llmComplete queue (worst case ~75s must not stall it);
//   - the swap writes an honest note into nvidiaLastError
//     ("auto-swapped X → Y") which the panel surfaces until the next
//     successful call clears it — the operator sees the self-heal, not
//     a mysterious model change.

const AUTO_SWAP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const AUTO_SWAP_MAX_PROBES = 4; // rate-limit friendly

/** Non-chat NIM endpoints (embeddings, rerankers, vision, audio, video,
 *  safety screens, PII/segmentation tools) — never candidates for the
 *  chat leg. */
const AUTO_SWAP_EXCLUDE_PATTERN =
  /embed|rerank|ranker|reward|guard|safety|moderation|ocr|vision|vlm|\bvl\b|diffusion|image|audio|speech|\btts\b|\basr\b|transcri|capti|riva|bge|clip|sdxl|stable|flux|cosmos|drive|dream|video|render|mesh|physics|translat|retriev|nemoretriever|nemo-guard|pii|calibration|decider|ising|yolo|detr|sam-|segformer|fuyu|paddle|deplot|donut|neva|kosmos|swin|dinov|siglip/i;

/** Chat models that are usable in principle but too slow for LOOP's
 *  cadence (300B+ monsters, full reasoning trunks, trillion-param MoEs). */
const AUTO_SWAP_SLOW_PATTERN =
  /\b\d{3}b\b|deepseek-r1\b|deepseek-v[23]\b|235b|709b|109b|253b|398b|498b|\b1t\b/i;

/** Ordered preference — first matching tier wins. The panel's tested-fast
 *  Nemotron family leads; code-focused Qwen/coder follows (the loop's main
 *  workload is source-code refactor/tribunal calls). */
const AUTO_SWAP_PREFER_PATTERNS: RegExp[] = [
  /nemotron.*(nano|bolt|lightning|laguna)/i,
  /nemotron-(super|ultra)\b/i,
  /nemotron/i,
  /qwen.*coder/i,
  /mistral.*(small|7b|8b|24b)/i,
  /llama-3\.\d-(8|70)b-instruct/i,
  /qwen.*instruct/i,
  /deepseek.*distill/i,
];

/** Rank catalog ids for the chat leg: exclude non-chat + slow, sort by
 *  preference tier (alphabetical inside a tier), always drop the current
 *  (dead) model. Exported for the operator script (.zscripts/). */
export function rankNvidiaCatalogCandidates(catalog: string[], currentModel: string): string[] {
  const seen = new Set<string>();
  const tier = (id: string): number => {
    const hit = AUTO_SWAP_PREFER_PATTERNS.findIndex((p) => p.test(id));
    return hit === -1 ? AUTO_SWAP_PREFER_PATTERNS.length : hit;
  };
  return catalog
    .filter((id) => {
      if (!id || id === currentModel || seen.has(id)) return false;
      seen.add(id);
      return !AUTO_SWAP_EXCLUDE_PATTERN.test(id) && !AUTO_SWAP_SLOW_PATTERN.test(id);
    })
    .sort((a, b) => tier(a) - tier(b) || a.localeCompare(b));
}

/** GET the live catalog (OpenAI-compatible /v1/models). Empty on failure.
 *  Exported for the operator script (.zscripts/nvidia-catalog-pick.ts). */
export async function listNvidiaCatalogModels(apiKey: string): Promise<string[]> {
  try {
    const res = await fetch(NVIDIA_MODELS_URL, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(NVIDIA_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const json = (await res.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
    } | null;
    return (json?.data ?? []).map((m) => m?.id ?? "").filter(Boolean);
  } catch {
    return [];
  }
}

/** Tribunal-style aliveness probe: a guided_json chat completion. This is
 *  the probe the swap (and key verify) trust because a bare "say OK"
 *  probe can bless a half-broken model. 429/5xx/overloaded count as ALIVE
 *  (upstream busy — the model itself is fine). A 200 with EMPTY content
 *  is the half-broken discriminator and counts as DEAD. */
export async function probeNvidiaModelAlive(apiKey: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(NVIDIA_BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: 'Reply with the JSON object {"ok":true}' }],
        temperature: 0,
        max_tokens: 300,
        guided_json: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
      }),
      signal: AbortSignal.timeout(NVIDIA_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      // Busy upstream ≠ dead model — quota/overload counts as alive.
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) return true;
      if (/overloaded|temporarily|try again|rate limit/i.test(errText)) return true;
      return false; // model-not-found, auth, malformed request, degraded
    }
    const json = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
    } | null;
    // The discriminator: a 200 with EMPTY content is a half-broken model.
    return !!json?.choices?.[0]?.message?.content?.trim();
  } catch {
    return false;
  }
}

export interface NvidiaAutoSwapResult {
  swapped: boolean;
  from?: string;
  to?: string;
  note: string;
}

/** Self-heal a dead NVIDIA model id: swap to a live catalog model.
 *  Guarded (single-flight + 5-min spacing) — safe to fire-and-forget from
 *  every model-not-found path in nvidiaComplete. */
export async function autoSwapDeadNvidiaModel(reason: string): Promise<NvidiaAutoSwapResult> {
  const now = Date.now();
  if (nvidiaShared.autoSwapInFlight) {
    return { swapped: false, note: "auto-swap already in flight" };
  }
  if (nvidiaShared.lastAutoSwapAt && now - nvidiaShared.lastAutoSwapAt < AUTO_SWAP_MIN_INTERVAL_MS) {
    return { swapped: false, note: "auto-swap in 5-min backoff" };
  }
  nvidiaShared.autoSwapInFlight = true;
  nvidiaShared.lastAutoSwapAt = now;
  try {
    if (process.env.NVIDIA_DISABLED === "true") {
      return { swapped: false, note: "auto-swap skipped: NVIDIA disabled" };
    }
    const cfg = await getNvidiaConfig();
    if (!cfg) return { swapped: false, note: "auto-swap skipped: NVIDIA not configured" };

    const catalog = await listNvidiaCatalogModels(cfg.apiKey);
    if (!catalog.length) {
      return { swapped: false, from: cfg.model, note: "auto-swap failed: catalog unreachable" };
    }
    const candidates = rankNvidiaCatalogCandidates(catalog, cfg.model);
    for (const model of candidates.slice(0, AUTO_SWAP_MAX_PROBES)) {
      if (!(await probeNvidiaModelAlive(cfg.apiKey, model))) continue;
      // Winner — persist it and clear the dead-model cooldown immediately.
      const note = `auto-swapped ${cfg.model} → ${model} (${reason})`;
      await db.llmConfig
        .update({ where: { id: SINGLETON_ID }, data: { nvidiaModel: model, nvidiaLastError: note.slice(0, 200) } })
        .catch(() => {});
      nvidiaShared.modelDeadUntil = 0;
      console.warn(`[NVIDIA] ${note} — catalog self-heal kept the loop on tier 1`);
      return { swapped: true, from: cfg.model, to: model, note };
    }
    return {
      swapped: false,
      from: cfg.model,
      note: `auto-swap failed: no live model among probed candidates (${candidates.slice(0, AUTO_SWAP_MAX_PROBES).join(", ") || "none ranked"}) — falling through to Gemini → Z.AI`,
    };
  } catch (e) {
    return { swapped: false, note: `auto-swap failed: ${(e as Error).message?.slice(0, 120) ?? "error"}` };
  } finally {
    nvidiaShared.autoSwapInFlight = false;
  }
}

/**
 * Call NVIDIA's hosted NIM catalog. Returns the first choice's content.
 * On any failure (429, 5xx, network, malformed response, 410 dead model),
 * returns ok:false so the caller (agent-llm.ts) can fall through to the
 * next provider in the chain.
 *
 * Retry behavior: transient errors (network, 502/503/504, "overloaded")
 * get retried up to MAX_RETRIES times. Permanent errors (401, 410, 429)
 * return immediately.
 *
 * Cooldown behavior: model-not-found (410/404) arms a 10-min cooldown
 * during which calls short-circuit. Every 60s during cooldown, a tiny
 * recovery probe is sent; if the operator swapped the model id and the
 * new one works, the cooldown clears immediately.
 *
 * OpenAI Chat Completions format:
 *   POST /v1/chat/completions  (Authorization: Bearer KEY)
 *   body: { model, messages: [{role, content}], temperature?, max_tokens?, guided_json? }
 *   resp: { choices: [{ message: { content, role }, finish_reason }], usage }
 */
export async function nvidiaComplete(opts: {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  /** JSON schema for NIM `guided_json` (constrained decoding). When
   *  set, the output is guaranteed valid JSON against the schema at
   *  the token-sampling level — better than prompt-only enforcement. */
  guidedJson?: Record<string, unknown>;
}): Promise<NvidiaCallResult> {
  const started = performance.now();

  // ── NVIDIA_DISABLED: zero-overhead skip ────────────────────────────
  if (process.env.NVIDIA_DISABLED === "true") {
    return {
      ok: false,
      content: "",
      error: "NVIDIA disabled (NVIDIA_DISABLED=true) — running Gemini → Z.AI only",
      latencyMs: 0,
      model: "",
      errorKind: "not-configured",
    };
  }

  // Run config fetch and dead-model check in parallel for latency reduction
  const [cfg, isDeadModel] = await Promise.all([
    getNvidiaConfig(),
    Promise.resolve(nvidiaShared.modelDeadUntil > Date.now()),
  ]);

  if (!cfg) {
    return {
      ok: false,
      content: "",
      error: "NVIDIA not configured",
      latencyMs: 0,
      model: "",
      errorKind: "not-configured",
    };
  }

  // ── Dead-model cooldown short-circuit, with recovery probe ────────
  if (isDeadModel) {
    const dueForProbe = Date.now() - nvidiaShared.lastProbeAt > RECOVERY_PROBE_INTERVAL_MS;
    if (dueForProbe) {
      nvidiaShared.lastProbeAt = Date.now();
      const probe = await probeNvidia(cfg, cfg.model);
      if (probe.ok) {
        nvidiaShared.modelDeadUntil = 0;
        // Continue to breaker check if probe succeeded
      } else {
        // FIRE-AND-FORGET AUTO-SWAP: the probe confirmed the id is still
        // dead — let the loop heal itself from the live catalog instead of
        // waiting out the 10-min cooldown for an operator. Single-flight +
        // 5-min spacing inside autoSwapDeadNvidiaModel make this safe to
        // fire on every probe failure. (Auth failures don't swap — a bad
        // key is not a model problem.)
        if (probe.error === "probe model-not-found") {
          void autoSwapDeadNvidiaModel("dead model id (recovery probe failed)").catch(() => {});
        }
        return {
          ok: false,
          content: "",
          error: `NVIDIA model ${cfg.model} is gone (cooldown — recovery probe failed: ${probe.error}; next probe in ${Math.round(RECOVERY_PROBE_INTERVAL_MS / 1000)}s)`,
          latencyMs: Math.round(performance.now() - started),
          model: cfg.model,
          errorKind: "model-not-found",
        };
      }
    } else {
      const secondsUntilProbe = Math.round(
        (RECOVERY_PROBE_INTERVAL_MS - (Date.now() - nvidiaShared.lastProbeAt)) / 1000,
      );
      return {
        ok: false,
        content: "",
        error: `NVIDIA model ${cfg.model} is gone (cooldown — recovery probe in ${secondsUntilProbe}s)`,
        latencyMs: 0,
        model: cfg.model,
        errorKind: "model-not-found",
      };
    }
  }

  // ── Skip if the configured model's breaker is tripped ──────────────
  if (!breakerClear(cfg.model)) {
    return {
      ok: false,
      content: "",
      error: `NVIDIA ${cfg.model} on circuit breaker (recent 429/503) — defer to next provider`,
      latencyMs: Math.round(performance.now() - started),
      model: cfg.model,
      errorKind: "quota",
      retries: 0,
    };
  }

  let lastResult: NvidiaCallResult | null = null;
  let totalAttemptsUsed = 0;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    totalAttemptsUsed++;
    const { result, transient, overload } = await callNvidiaOnce(cfg, opts, started, cfg.model);
    lastResult = result;

    if (result.ok) {
      await db.llmConfig
        .update({
          where: { id: SINGLETON_ID },
          data: { nvidiaLastUsedAt: new Date(), nvidiaLastError: null },
        })
        .catch(() => {});
      return { ...result, retries: totalAttemptsUsed - 1 };
    }

    // Permanent errors — return immediately (don't burn retries).
    if (
      result.errorKind === "model-not-found" ||
      result.errorKind === "auth" ||
      result.errorKind === "empty" ||
      result.errorKind === "quota"
    ) {
      // FIRE-AND-FORGET AUTO-SWAP (first discovery): the just-armed
      // cooldown would otherwise sit for 10 minutes waiting for an
      // operator to paste a new id. The catalog self-heal picks a live
      // replacement in the background; the NEXT call (or the 60s recovery
      // probe, which re-reads the config) lands on it. Single-flight +
      // 5-min spacing make repeat fires harmless.
      if (result.errorKind === "model-not-found") {
        void autoSwapDeadNvidiaModel("dead model id (call failed)").catch(() => {});
      }
      await db.llmConfig
        .update({
          where: { id: SINGLETON_ID },
          data: { nvidiaLastError: result.error?.slice(0, 200) ?? "NVIDIA error" },
        })
        .catch(() => {});
      // Quota trips the breaker so the next call skips for 15s.
      if (overload) tripBreaker(cfg.model);
      return { ...result, retries: totalAttemptsUsed - 1 };
    }

    // Transient (network / 502/503/504 / overloaded): retry if we
    // have retries left AND the error is transient. Otherwise trip
    // the breaker and return.
    if (transient && attempt < MAX_RETRIES) {
      await sleep(RETRY_DELAYS_MS[attempt] ?? 1500);
      continue;
    }

    // Either retries exhausted on a transient, or generic http error.
    // Trip the breaker if overload-class; record and return.
    if (overload) tripBreaker(cfg.model);
    await db.llmConfig
      .update({
        where: { id: SINGLETON_ID },
        data: { nvidiaLastError: result.error?.slice(0, 200) ?? "NVIDIA error" },
      })
      .catch(() => {});
    return { ...result, retries: totalAttemptsUsed - 1 };
  }

  // lastResult must be defined here because MAX_RETRIES >= 0, ensuring at least one call was made.
  return { ...(lastResult as NvidiaCallResult), retries: totalAttemptsUsed - 1 };
}

/**
 * Verify an NVIDIA API key with a guided_json probe. Used by the
 * llm-config POST route to validate the key before persisting it.
 *
 * HARDENED (2026-12-15): upgraded from a bare 3-token "say OK" to a
 * guided_json call — the same shape the tribunal uses. Live proof why:
 * nemotron-3.5-lightning-30b-a3b passed "say OK" (3 tokens) but returned
 * EMPTY content on the guided path, so a verified save produced a config
 * that failed every real call. The status returned for that case is 200
 * (the HTTP layer was fine) with an explanatory error — the route maps
 * it to its own "pick a different model id" branch.
 *
 * Returns the upstream HTTP status so the route can give a precise
 * "key bad" vs "key valid, model gone" vs "key valid, network error"
 * message — same idea as the Gemini verify step.
 */
export async function verifyNvidiaKey(
  apiKey: string,
  model: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (!apiKey || !model) {
    return { ok: false, error: "API key and model name must be provided to verifyNvidiaKey." };
  }
  try {
    const res = await fetch(NVIDIA_BASE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        // BUGFIX (2026-12-08, config-error audit): the probe body shipped
        // WITHOUT a `messages` array. The comment said "say OK" probe, but
        // an empty input tripped NVIDIA NIM's content-safety screen →
        // HTTP 422 "input rejected by content safety screening" for EVERY
        // key, valid or not. With forceSave off (the default) the route
        // then refused to store a perfectly good key. Send the messages
        // array the comment always promised: a 3-token reply proves the
        // key authenticates AND the model answers.
        messages: [{ role: "user", content: 'Reply with the JSON object {"ok":true}' }],
        temperature: 0,
        max_tokens: 300,
        guided_json: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
      }),
      signal: AbortSignal.timeout(NVIDIA_PROBE_TIMEOUT_MS),
    });
    if (res.ok) {
      // 200 is not enough: an empty-content 200 is a half-broken model
      // (answers existence probes, cannot serve the loop). Reject it so
      // the save route can tell the operator to pick a different id.
      const json = (await res.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: string } }>;
      } | null;
      const content = json?.choices?.[0]?.message?.content ?? "";
      if (!content.trim()) {
        return {
          ok: false,
          status: 200,
          error:
            "model returned empty content on a guided_json probe — the id answers but cannot serve the loop's guided_json calls; pick a different model id",
        };
      }
      return { ok: true, status: 200 };
    }
    const errText = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: errText.slice(0, 200) };
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      return { ok: false, error: `Nvidia API call timed out after ${NVIDIA_PROBE_TIMEOUT_MS}ms.` };
    }
    if (e instanceof Error) {
      return { ok: false, error: e.message };
    }
    return { ok: false, error: "An unknown error occurred during Nvidia API verification." };
  }
}