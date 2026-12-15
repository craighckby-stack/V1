"use client";

/**
 * NVIDIA Panel — operator surface for the tier-1 LLM provider.
 *
 * LOOP's LLM chain is: nvidia → gemini → z.ai. When an NVIDIA key is
 * configured, every llmComplete call tries NVIDIA's free hosted NIM
 * catalog FIRST — no geo-block from the HK sandbox, ~1.7s tribunal /
 * 14s refactor on Bolt, $0 rate-limit-only free tier. Only on any
 * NVIDIA failure does the call fall through to Gemini, then Z.AI.
 *
 * This panel:
 *   - Polls GET /api/self-enhance/llm-config every 5s while open
 *     (NVIDIA status, model id, last error, circuit breakers). The
 *     key itself is NEVER returned by the API.
 *   - [SAVE & VERIFY] POSTs { kind:"nvidia", nvidiaApiKey, model }:
 *     the route calls NIM with a 3-token "say OK" probe. 429 (quota
 *     cooling) and 410 (model EOL — pick a new model id) are saved
 *     with warnings so the operator knows the key state precisely.
 *   - [CLEAR] DELETEs { kind:"nvidia" } (confirms first; the Gemini
 *     key is untouched).
 *
 * Why a separate panel: the existing Gemini panel is already ~440
 * lines and concerns itself with the geo-block cooldown / proxy
 * state. The NVIDIA leg has NONE of those concerns (no geo-block
 * from HK), so a separate panel keeps each provider's surface
 * focused. The header bar shows both [NVIDIA] and [GEMINI] buttons.
 *
 * Style: matches the existing terminal aesthetic.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { readJsonSafe } from "@/lib/http-json";

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const ERROR_COLOR = "#ff4444";
const WARN_COLOR = "#ffaa33";
const OK_COLOR = "#7ee787";

const btnStyle: React.CSSProperties = {
  background: "#000",
  border: `1px solid ${DIM_COLOR}`,
  color: PROMPT_COLOR,
  fontFamily: "inherit",
  fontSize: "inherit",
  padding: "4px 10px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0,
};

const inputStyle: React.CSSProperties = {
  flex: 1,
  background: "#000",
  border: `1px solid ${DIM_COLOR}`,
  color: PROMPT_COLOR,
  fontFamily: "inherit",
  fontSize: "inherit",
  padding: "4px 8px",
  outline: "none",
  minWidth: 0,
};

interface NvidiaHealth {
  breakers: Record<string, number>;
  disabled?: boolean;
}

interface NvidiaConfigView {
  configured: boolean;
  model?: string;
  lastUsedAt?: string | null;
  lastError?: string | null;
  health?: NvidiaHealth;
}

interface LlmConfigView {
  configured: boolean;
  providerOrder?: string;
  nvidia?: NvidiaConfigView;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

// Datalist suggestions for the model-id field. Verified LIVE on the
// 2026-12-15 catalog scan via the tribunal-style guided_json probe
// (probeNvidiaModelAlive): nemotron-3-nano-omni-30b-a3b-reasoning, ~1.9s.
// History: nemotron-3.5-bolt-e4b (the old default) went 400 DEGRADED;
// nemotron-3.5-lightning-30b-a3b answers existence probes but returns
// EMPTY content on guided_json — neither is offered anymore. When the
// configured id dies, the loop's AUTO-SWAP self-heal picks a live id
// from GET /v1/models on its own; this datalist only pins a preference.
const MODEL_OPTIONS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "poolside/laguna-xs-2.1",
  "minimaxai/minimax-m3.1-flash",
  "moonshotai/kimi-k3.1-pro",
  "stepfun-ai/step-5-preview",
  "z-ai/glm-5.3-flash",
];

export function NvidiaPanel({ open, onClose }: Props) {
  const [cfg, setCfg] = useState<LlmConfigView | null>(null);
  const [nvCfg, setNvCfg] = useState<NvidiaConfigView | null>(null);
  const [key, setKey] = useState("");
  const [model, setModel] = useState(MODEL_OPTIONS[0]);
  const [showKey, setShowKey] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rebooting, setRebooting] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);
  // Poll-failure slot (distinct from the action `msg` slot so a poll outcome
  // can never overwrite an operator-action message, and vice versa).
  const [pollError, setPollError] = useState<string | null>(null);
  // Devtools backoff: every failed tick used to console.error, flooding the
  // console exactly during an outage. Only the FIRST failure in a streak
  // logs; the streak resets on the next success.
  const pollFailStreakRef = useRef(0);
  // BUG-4 fix: capture the auto-close timeout so a stale one can't close
  // a re-opened panel. Cleared on unmount + at the top of save() + on reopen.
  const autoCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Initialize to 0 (not Date.now()) so the server-rendered HTML and the
  // client's first render produce the SAME value — `Date.now()` as the
  // useState initializer runs on both server and client at different
  // instants, causing a hydration mismatch on any visible countdown text.
  // The real wall-clock value is set by the useEffect below the moment the
  // panel opens, before the first interval tick, so the countdown is
  // correct from the first visible frame.
  const [nowTick, setNowTick] = useState(0);

  // Sync-once gate: the 5s poll must NOT keep resetting the free-text model
  // input while the operator is typing/pasting a new id — previously every
  // poll overwrote the field with the stored catalog model, silently losing
  // the in-progress edit before [SAVE]. The server value is read once per
  // open; after that the local state is the source of truth until SAVE.
  const syncedModelRef = useRef(false);

  const poll = useCallback(async () => {
    try {
      const res = await fetch("/api/self-enhance/llm-config", { cache: "no-store" });
      // 404 = "no config row yet" — the route's documented empty state
      // (configured:false + health snapshots), not an error. Treating it
      // as one spammed the console every 5s while unconfigured.
      if (!res.ok && res.status !== 404) {
        // Throw with specific context for better debugging/logging downstream
        throw new Error(`Failed to fetch LLM config from /api/self-enhance/llm-config: HTTP status ${res.status}`);
      }
      // Parse-guard: a non-JSON 200 (gateway page during a dev-server
      // restart) surfaces as an honest message, not a parser exception.
      const data = await readJsonSafe<LlmConfigView>(res);
      if (!data) {
        throw new Error(`LLM config returned a non-JSON response (HTTP ${res.status}) — server restarting?`);
      }

      const llmConfig = data;

      // Update state based on fetched configuration
      setCfg(llmConfig);
      setNvCfg(llmConfig.nvidia || null);

      // Only update model if not already synced and the model is in the allowed options
      const model = llmConfig.nvidia?.model;
      if (!syncedModelRef.current && model && MODEL_OPTIONS.includes(model)) {
        syncedModelRef.current = true;
        setModel(model);
      }
      // Success — reset the failure streak + clear the panel's poll-error line.
      if (pollFailStreakRef.current > 0) {
        pollFailStreakRef.current = 0;
        setPollError(null);
      }
    } catch (error) {
      // Poll failure is non-fatal — keep the last snapshot on screen.
      // Log to devtools only on the FIRST failure in a streak (backoff);
      // the message always lands in the panel's pollError slot.
      pollFailStreakRef.current += 1;
      const text = error instanceof Error ? error.message : "Unknown error during LLM config polling";
      setPollError(
        pollFailStreakRef.current > 1
          ? `${text} (×${pollFailStreakRef.current} consecutive failed polls)`
          : text
      );
      if (pollFailStreakRef.current === 1) {
        console.error("Error polling /api/self-enhance/llm-config:", text);
      }
    }
  }, []);

  // Poll while open; tick every second so the breaker countdown animates.
  useEffect(() => {
    // Guard: this panel stays MOUNTED even when closed (page.tsx keeps it
    // rendered for mutual-exclusivity state). Without this early return the
    // closed panel polled llm-config every 5s and re-rendered a nowTick
    // state every 1s — forever, for every visitor, burning battery and
    // server cycles on a panel nobody is looking at.
    if (!open) return;
    // Set the real wall-clock value NOW (before the first interval tick at
    // +1000ms) so the countdown is correct on the first visible frame.
    // The useState initializer is 0 to avoid the hydration mismatch
    // described above; this is where the real time enters the state.
    setNowTick(Date.now());
    // In-flight guard: a stalled server must not stack overlapping 5s polls
    // — skip the tick while the previous fetch is still hanging.
    let pollInFlight = false;
    const tickPoll = async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await poll();
      } finally {
        pollInFlight = false;
      }
    };
    const pollIv = setInterval(tickPoll, 5000);
    const tickIv = setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      clearInterval(pollIv);
      clearInterval(tickIv);
    };
  }, [open, poll]);

  // Reset transient state when the panel reopens.
  useEffect(() => {
    if (open) {
      // Clear stale auto-close timer from a prior save so it
      // can't fire onClose on the freshly re-opened panel.
      if (autoCloseTimer.current) {
        clearTimeout(autoCloseTimer.current);
      }
    }
  }, [open]);

  // BUG-4 fix: clear the auto-close timer on unmount so it can't fire after
  // the panel is gone (which would call onClose on a null component).
  useEffect(() => () => {
    if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
  }, []);

  if (!open) return null;

  const save = async () => {
    const trimmed = key.trim();
    if (!trimmed) {
      setMsg({ kind: "err", text: "Paste an NVIDIA API key first (build.nvidia.com → profile → API keys)." });
      return;
    }
    setLoading(true);
    setMsg(null);
    try {
      const res = await fetch("/api/self-enhance/llm-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "nvidia", nvidiaApiKey: trimmed, model }),
      });
      // audit 2026-12-09: the gemini-panel twin has an ok-check + body-
      // snippet guard on the error path; the nvidia panel silently drifted
      // without one — a non-JSON gateway page surfaced as a raw
      // "Unexpected token '<'" in the panel's message slot. Same guard, same contract.
      if (!res.ok) {
        const snippet = (await res.text().catch(() => "")).slice(0, 160);
        setMsg({
          kind: "err",
          text: `Save failed (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`,
        });
        return;
      }
      const data = (await readJsonSafe<{
        ok?: boolean;
        error?: string;
        warning?: string;
        model?: string;
        verified?: boolean;
        forceSaved?: boolean;
      }>(res));
      if (!data) {
        setMsg({ kind: "err", text: `Save failed — non-JSON response (HTTP ${res.status}). Try again.` });
        return;
      }
      if (!data.ok) {
        setMsg({ kind: "err", text: data.error ?? "Save failed" });
        return;
      }

      // Key saved (verified, or saved-with-warning). The loop does NOT
      // auto-reboot on key save — that was the reported "starts straight
      // away" bug. Saving a key is now a pure config change; the loop
      // picks up the new provider on its next cycle (if running) or when
      // the operator presses [REBOOT LOOP NOW] / [START].
      setKey("");
      setMsg({
        kind: data.verified === false && data.warning ? "warn" : "ok",
        text:
          (data.warning ??
          `Key verified and saved — the loop calls ${data.model ?? model} FIRST (NVIDIA → Gemini → Z.AI).`) +
          "\n\nThe loop picks up the new provider on its next cycle. Press [REBOOT LOOP NOW] to apply immediately.",
      });
      void poll();
      // H2: auto-close after 2s so the operator sees the "saved ✓" message
      // then the panel clears. BUG-4 fix: capture the timer so a stale one
      // can't close a re-opened panel (cleared on unmount + at top of save()).
      if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = setTimeout(() => onClose(), 2000);
    } catch (e) {
      setMsg({ kind: "err", text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  };

  // [REBOOT LOOP NOW] — the explicit "apply the new key now" gesture.
  // Decoupled from save() so a key save never starts the loop (the
  // reported "starts straight away" bug). Restarts the loop in this
  // session; does NOT change the [START]/[STOP] armed state (a stopped
  // loop stays stopped for future boots — press [START] to re-arm).
  const rebootNow = async () => {
    setRebooting(true);
    setMsg(null);
    try {
      const rb = await fetch("/api/self-enhance/reboot", { method: "POST" });
      
      if (!rb.ok) {
        const errorText = await rb.text().catch(() => `HTTP error ${rb.status}`);
        setMsg({ kind: "err", text: `Reboot request failed with status ${rb.status}: ${errorText}` });
        setRebooting(false);
        return;
      }

      const rbData = (await rb.json()) as { rebooted?: boolean; message?: string; error?: string };
      
      if (rbData.rebooted === true) {
        setMsg({
          kind: "ok",
          text: `Loop rebooted — ${rbData.message ?? "running with the new NVIDIA provider chain."}`,
        });
        // SMELL-12 fix: refresh the panel's status after a successful reboot
        void poll();
      } else {
        setMsg({
          kind: "err",
          text: `Reboot failed: ${rbData.error ?? "unknown error"}`,
        });
      }
    } catch (e) {
      // Catch network errors or JSON parsing errors
      const errorMessage = e instanceof Error ? e.message : "Unknown error during reboot request.";
      setMsg({ kind: "err", text: `Reboot request failed due to network or parsing error: ${errorMessage}` });
    } finally {
      setRebooting(false);
    }
  };

  const clearNvidiaConfig = async () => {
  const res = await fetch("/api/self-enhance/llm-config", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "nvidia" }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || data.ok === false) {
    throw new Error(`Clear failed — the key is still stored and active. ${data.error ?? `HTTP ${res.status}`}`);
  }
  return data;
};

const clear = async () => {
  if (!window.confirm("Clear the stored NVIDIA key?\n\nThe loop falls back to Gemini → Z.AI until a new NVIDIA key is saved.")) return;
  setLoading(true);
  setMsg(null);
  try {
    await clearNvidiaConfig();
    setMsg({ kind: "ok", text: "NVIDIA config cleared — provider chain is Gemini → Z.AI again." });
    await poll();
  } catch (error) {
    // Provide context on failure instead of a generic message
    setMsg({ kind: "err", text: `Failed to clear NVIDIA config. Error: ${error instanceof Error ? error.message : 'Unknown error'}. The key may still be stored.` });
  } finally {
    setLoading(false);
  }
};

  const health = nvCfg?.health;
  const activeBreakers = Object.entries(health?.breakers ?? {});

  return (
    <div
      role="dialog"
      aria-label="NVIDIA panel — tier-1 LLM provider configuration"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.85)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "16px",
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#000",
          border: `1px solid ${DIM_COLOR}`,
          color: PROMPT_COLOR,
          fontFamily: "'Courier New', 'Lucida Console', monospace",
          fontSize: "13px",
          lineHeight: 1.4,
          padding: "16px",
          maxWidth: "640px",
          width: "calc(100% - 32px)",
          maxHeight: "calc(100vh - 64px)",
          overflowY: "auto",
        }}
      >
        {/* Header */}
        <div
          style={{
            borderBottom: `1px solid ${DIM_COLOR}`,
            paddingBottom: "8px",
            marginBottom: "12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>NVIDIA</span>
            <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
              — tier 1 LLM, chain: {cfg?.providerOrder ?? "nvidia → gemini → z.ai"}
            </span>
          </div>
          <button type="button" onClick={onClose} aria-label="Close the NVIDIA panel" style={btnStyle}>
            [ CLOSE ]
          </button>
        </div>

        {/* Provider chain explainer */}
        <div style={{ color: DIM_COLOR, marginBottom: "12px", fontSize: "12px", lineHeight: 1.5 }}>
          Paste an NVIDIA API key (from <span style={{ color: PROMPT_COLOR }}>build.nvidia.com</span>) and the
          loop calls the hosted NIM catalog FIRST — <span style={{ color: OK_COLOR }}>no geo-block from the
          HK sandbox</span>, ~1.9s guided_json tribunal on the current Nemotron id, $0 rate-limit-only free tier. Falls through
          to Gemini → Z.AI on any NVIDIA failure. NVIDIA failures never trip the Gemini or Z.AI gates (separate
          quotas). Prompts (your source code) will be sent to NVIDIA while this is active.{" "}
          <span style={{ color: WARN_COLOR }}>Saving a verified key does NOT start the loop — it is a pure config change. The loop picks up the new provider on its next cycle (if running). Press [REBOOT LOOP NOW] to apply immediately, or [START] in the console to arm + start.</span>
        </div>

        {/* NVIDIA status */}
        <div style={{ borderTop: `1px solid ${DIM_COLOR}`, paddingTop: "8px", marginBottom: "12px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>STATUS</div>
          <div>
            {nvCfg?.configured ? (
              <>
                configured · model <span style={{ color: OK_COLOR }}>{nvCfg.model}</span>
                {nvCfg.lastUsedAt && (
                  <span style={{ color: DIM_COLOR }}>
                    {" "}· last used {new Date(nvCfg.lastUsedAt).toLocaleTimeString()}
                  </span>
                )}
              </>
            ) : (
              <span style={{ color: WARN_COLOR }}>
                not configured — loop runs on the Gemini → Z.AI chain only (no tier-1 NVIDIA leg)
              </span>
            )}
          </div>
          {nvCfg?.lastError && (
            <div style={{ color: ERROR_COLOR, marginTop: "4px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              last error: {nvCfg.lastError}
            </div>
          )}
          {pollError && (
            <div style={{ color: ERROR_COLOR, marginTop: "4px", whiteSpace: "pre-wrap", wordBreak: "break-word" }} role="status">
              poll: {pollError}
            </div>
          )}
          {activeBreakers.length > 0 && (
            <div style={{ color: WARN_COLOR, marginTop: "4px" }}>
              circuit breakers tripped:{" "}
              {activeBreakers
                .map(([m, until]) => `${m} (${Math.max(0, Math.round(((until as number) - nowTick) / 1000))}s)`)
                .join(", ")}
            </div>
          )}
          {health?.disabled && (
            <div style={{ color: WARN_COLOR, marginTop: "4px" }}>
              ⏸ NVIDIA_DISABLED=true — NVIDIA leg skipped entirely. Clear the env var to re-enable.
            </div>
          )}
        </div>

        {/* Key input */}
        <div style={{ marginBottom: "12px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>NVIDIA API Key</div>
          <div style={{ display: "flex", gap: "4px" }}>
            <input
              type={showKey ? "text" : "password"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !loading) save();
              }}
              placeholder="nvapi-... (from build.nvidia.com)"
              autoComplete="off"
              spellCheck={false}
              aria-label="NVIDIA API key"
              style={inputStyle}
            />
            <button type="button" onClick={() => setShowKey((v) => !v)} style={btnStyle}>
              {showKey ? "[HIDE]" : "[SHOW]"}
            </button>
          </div>
        </div>

        {/* Model select */}
        <div style={{ marginBottom: "12px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>Model id</div>
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
            autoComplete="off"
            spellCheck={false}
            aria-label="NVIDIA model id"
            list="nv-model-options"
            style={{ ...inputStyle, flex: "0 1 auto", width: "100%" }}
          />
          <datalist id="nv-model-options">
            {MODEL_OPTIONS.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <div style={{ color: DIM_COLOR, fontSize: "12px", marginTop: "4px" }}>
            Free-catalog model id from build.nvidia.com. Verified live (2026-12-15,
            guided_json probe): nemotron-3-nano-omni-30b-a3b-reasoning (~1.9s). Bolt and
            Laguna XS went degraded; Lightning answers probes but returns empty content on
            guided_json. If the configured id dies, the loop AUTO-SWAPS to a live catalog id
            on its own — re-saving here only pins a specific id.
          </div>
        </div>

        {/* Actions */}
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "4px" }}>
          <button
            type="button"
            onClick={save}
            disabled={loading}
            style={{
              ...btnStyle,
              opacity: loading ? 0.5 : 1,
              cursor: loading ? "wait" : "pointer",
              borderColor: OK_COLOR,
              color: OK_COLOR,
            }}
          >
            {loading ? "[ … ]" : "[ SAVE · VERIFY ]"}
          </button>
          {nvCfg?.configured && (
            <button
              type="button"
              onClick={rebootNow}
              disabled={loading || rebooting}
              style={{
                ...btnStyle,
                opacity: loading || rebooting ? 0.5 : 1,
                cursor: loading || rebooting ? "wait" : "pointer",
                borderColor: WARN_COLOR,
                color: WARN_COLOR,
              }}
            >
              {rebooting ? "[ … ]" : "[ REBOOT LOOP NOW ]"}
            </button>
          )}
          {nvCfg?.configured && (
            <button
              type="button"
              onClick={clear}
              disabled={loading}
              style={{
                ...btnStyle,
                opacity: loading ? 0.5 : 1,
                cursor: loading ? "wait" : "pointer",
                borderColor: ERROR_COLOR,
                color: ERROR_COLOR,
              }}
            >
              [ CLEAR KEY ]
            </button>
          )}
          <button type="button" onClick={onClose} style={btnStyle}>
            [ CLOSE ]
          </button>
        </div>

        {/* Status / error */}
        {msg && (
          <div
            style={{
              color: msg.kind === "ok" ? OK_COLOR : msg.kind === "warn" ? WARN_COLOR : ERROR_COLOR,
              marginTop: "10px",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
            role="status"
          >
            {msg.text}
          </div>
        )}

        {/* Footer hint */}
        <div style={{ color: DIM_COLOR, marginTop: "12px", fontSize: "12px", lineHeight: 1.5 }}>
          The key is stored server-side in the local database only — never returned by any API, never pushed
          to Git. Get a free key at <span style={{ color: PROMPT_COLOR }}>build.nvidia.com</span> (profile →
          API keys → generate). The free hosted catalog is a prototype endpoint: models rotate without
          notice. LOOP classifies 410 Gone AND 400 &quot;DEGRADED function cannot be invoked&quot; as a permanent
          model-not-found error — arms a 10-min cool-down (60s recovery probe) and falls through to the
          next provider automatically. On a confirmed dead id, LOOP now also SELF-HEALS: it lists the
          live catalog (GET /v1/models), ranks chat-capable ids, probes the top candidates with the
          same guided_json shape the tribunal uses, and swaps the first live one into the config
          (single-flight, 5-min spacing — the last-error line shows &quot;auto-swapped X → Y&quot; when it
          happens). You only need this panel to PIN a specific id.
        </div>
      </div>
    </div>
  );
}
