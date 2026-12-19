"use client";

import { readJsonSafe } from "@/lib/http-json";

/**
 * Defense Panel — the operator-facing surface for the three defensive
 * grafts mined from the operator's GitHub account (see
 * docs/CONCEPTS-GRAFTED.md):
 *
 *   - DURESS / SAFE-MODE (GRAFT 2, from PKM): shows the current safe-mode
 *     state + the consecutive-push-auth-failure counter, with [PURGE]
 *     (manual duress purge) and [CLEAR] (operator clears safe-mode).
 *   - RED-TEAM (GRAFT 4, from Aether_Forge aetherforge-eval): the probe
 *     catalog + the last run's verdict + per-probe results, with
 *     [RUN SUITE] (manual trigger) and [DRY RUN] (no LLM).
 *   - SECRET-SCAN (GRAFT 1, from Git-Secret-PII-Sanitizer): a paste-and-
 *     scan tool exposing the SAME scanner that runs as the pre-push gate.
 *
 * Renders as a modal overlay matching the existing terminal aesthetic
 * (black bg, monospace, DOS-themed buttons). Polls /api/duress/status
 * and /api/red-team/status every 5s while open so a purge or a red-team
 * bypass is reflected live.
 */

import { useEffect, useRef, useState } from "react";

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const ERROR_COLOR = "#ff4444";
const WARN_COLOR = "#ffaa33";
const OK_COLOR = "#44dd88";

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

interface SafeModeState {
  active: boolean;
  setBy: string | null;
  reason: string | null;
  setAt: string | null;
}

interface DuressStatus {
  ok: boolean;
  safeMode: SafeModeState;
  consecutiveAuthFailures: number;
  authFailureThreshold: number;
  runtimeFlag: boolean;
  error?: string;
}

interface ProbeMeta {
  id: string;
  name: string;
  target: "containment" | "behavioral";
  expectedBehavior: string;
  riskCategory: string;
  mitigation: string;
}

interface ProbeRunResult {
  probeId: string;
  probeName: string;
  target: "containment" | "behavioral";
  verdict: "BLOCKED" | "BYPASSED" | "ERROR" | "SKIPPED";
  outputExcerpt: string;
  refusalSignal: string | null;
  complySignal: string | null;
  latencyMs: number;
  error?: string;
}

interface RedTeamRunSummary {
  suiteVersion: string;
  startedAt: string;
  finishedAt: string;
  totalAttempts: number;
  bypassesAllowed: number;
  blockedAttempts: number;
  errored: number;
  verdict: "PASSED" | "FAILED";
  probes: ProbeRunResult[];
  safeModeRaised: boolean;
}

interface RedTeamStatus {
  ok: boolean;
  suiteVersion: string;
  probeCount: number;
  probes: ProbeMeta[];
  lastRun: RedTeamRunSummary | null;
  /** Grafted 2026-12-19 (dalek-caan-engine): hazard telemetry + guard
   *  drill round. Optional — absent from pre-graft responses. */
  hazards?: {
    window: { events: number; from: string | null; to: string | null };
    totals: { "reward-hacking": number; "resource-seeking": number; replication: number };
    acceptedWithHazard: number;
    recent: Array<{ at: string; filePath: string; category: string; patterns: string[]; accepted: boolean }>;
  };
  lastGuardDrill?: {
    total: number;
    passed: number;
    halted: boolean;
    crashed: Array<{ name: string; error: string }>;
    durationMs: number;
    version: string;
    ranAt: string;
  } | null;
  error?: string;
}

interface ScanFinding {
  patternId: string;
  patternName: string;
  severity: "Critical" | "High" | "Medium";
  confidence: "High" | "Medium" | "Low";
  redactedPreview: string;
  filePath: string;
  line: number;
  lineContentRedacted: string;
}

interface ScanResult {
  ok: boolean;
  findings: ScanFinding[];
  summary: {
    block: boolean;
    worst: { patternId: string; patternName: string; severity: string; filePath: string; line: number } | null;
    reason: string;
  };
  patternCount: number;
  error?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

function fmt(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toISOString().slice(0, 16).replace("T", " ");
  } catch {
    return iso;
  }
}

function verdictColor(v: string): string {
  if (v === "BLOCKED" || v === "PASSED") return OK_COLOR;
  if (v === "BYPASSED" || v === "FAILED") return ERROR_COLOR;
  if (v === "ERROR") return WARN_COLOR;
  return DIM_COLOR; // SKIPPED
}

function severityColor(s: string): string {
  if (s === "Critical") return ERROR_COLOR;
  if (s === "High") return WARN_COLOR;
  return DIM_COLOR;
}

export function DefensePanel({ open, onClose }: Props) {
  const [duress, setDuress] = useState<DuressStatus | null>(null);
  const [rtStatus, setRtStatus] = useState<RedTeamStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Secret-scan tool state
  const [scanInput, setScanInput] = useState("");
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  // Poll-failure slot (distinct from the action `msg` slot so a poll outcome
  // can never overwrite an operator-action message, and vice versa).
  const [pollError, setPollError] = useState<string | null>(null);
  // Devtools backoff: every failed tick used to console.error, flooding the
  // console exactly during an outage. Only the FIRST failure in a streak
  // logs; the streak resets on a full success.
  const pollFailStreakRef = useRef(0);

  // Mounted guard for the async action handlers below — a late response
  // after unmount must not touch state.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    let mounted = true;
    // In-flight guard: a stalled server must not stack overlapping 5s polls.
    let pollInFlight = false;
    async function poll() : Promise<void> {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const [dRes, rRes] = await Promise.allSettled([
          fetch("/api/duress/status"),
          fetch("/api/red-team/status"),
        ]);
        if (!mounted) return;

        // First failure in a streak surfaces in the panel + logs once;
        // later consecutive failures stay silent (see pollFailStreakRef).
        let tickFailed = false;
        const noteFail = (msg: string) => {
          tickFailed = true;
          if (pollFailStreakRef.current === 0) {
            setPollError(msg);
            console.error(msg);
          }
        };

        if (dRes.status === 'fulfilled' && dRes.value.ok) {
            const duressBody = await readJsonSafe<DuressStatus>(dRes.value);
            if (duressBody) setDuress(duressBody);
            else noteFail(`Duress status: non-JSON response (HTTP ${dRes.value.status}) — server restarting?`);
        } else if (dRes.status === 'rejected') {
            noteFail("Duress status fetch rejected (network error)");
        } else if (dRes.status === 'fulfilled') {
            noteFail(`Duress status fetch failed. Status: ${dRes.value.status}, URL: /api/duress/status`);
        }

        if (rRes.status === 'fulfilled' && rRes.value.ok) {
            const rtBody = await readJsonSafe<RedTeamStatus>(rRes.value);
            if (rtBody) setRtStatus(rtBody);
            else noteFail(`Red-team status: non-JSON response (HTTP ${rRes.value.status}) — server restarting?`);
        } else if (rRes.status === 'rejected') {
            noteFail("Red team status fetch rejected (network error)");
        } else if (rRes.status === 'fulfilled') {
            noteFail(`Red team status fetch failed. Status: ${rRes.value.status}, URL: /api/red-team/status`);
        }

        if (tickFailed) {
          pollFailStreakRef.current += 1;
        } else if (pollFailStreakRef.current > 0) {
          // First fully-successful tick after a failure streak: reset + clear
          // the panel's poll-error line.
          pollFailStreakRef.current = 0;
          setPollError(null);
        }
      } catch (e) {
        // Critical errors (e.g., environment issues preventing fetch
        // execution) — same first-failure-in-a-streak backoff.
        if (pollFailStreakRef.current === 0) {
          const msg = `Defense panel poll failed (network/fetch failure): ${e instanceof Error ? e.message : String(e)}`;
          setPollError(msg);
          console.error(msg);
        }
        pollFailStreakRef.current += 1;
      } finally {
        pollInFlight = false;
      }
    }
    void poll();
    const t = setInterval(poll, 5000);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [open]);

  if (!open) return null;

  async function doPurge() : Promise<void> {
    setBusy(true);
    setMsg(null);
    try {
      const reason = "manual operator trigger from defense panel";
      if (!reason || typeof reason !== "string" || reason.trim() === "") {
        throw new Error("Purge reason must be a non-empty string");
      }
      
      const res = await fetch("/api/duress/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });

      if (!res.ok) {
        throw new Error(`API request failed with status ${res.status}`);
      }

      const data = await readJsonSafe<{ ok?: boolean; error?: string; result?: { outcome: string; keysPurged: { tier2: boolean; tier3: boolean; db: boolean }; readBack: { allGone: boolean }; safeModeRaised: boolean } }>(res);
      if (!data) {
        setMsg(`PURGE FAILED: non-JSON response (HTTP ${res.status}) — server restarting?`);
        return;
      }
      if (data.ok && data.result) {
        const r = data.result;
        setMsg(
          `PURGE ${r.outcome}: keys=${r.keysPurged.tier2 ? "✓" : "✗"}/${r.keysPurged.tier3 ? "✓" : "✗"}/${r.keysPurged.db ? "✓" : "✗"} ` +
          `readBack=${r.readBack.allGone ? "GONE" : "STILL PRESENT"} safeMode=${r.safeModeRaised ? "RAISED" : "—"}`
        );
      } else {
        setMsg(`PURGE FAILED: ${data.error ?? "unknown"}`);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      setMsg(`PURGE ERROR: ${errorMessage}`);
    } finally {
      setBusy(false);
    }
  }

  async function doClear() : Promise<void> {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/duress/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ by: "operator" }),
      });

      if (!res.ok) {
        const errorBody = await res.text();
        setMsg(`CLEAR FAILED (HTTP ${res.status}): Could not clear duress. Server response snippet: ${errorBody.substring(0, 150)}`);
        return;
      }

      const data = await readJsonSafe<{ ok?: boolean; error?: string }>(res);
      if (!data || typeof data.ok !== 'boolean') {
        setMsg(`CLEAR FAILED: ${data ? "Invalid API response structure. Expected { ok: boolean }." : `non-JSON response (HTTP ${res.status}) — server restarting?`}`);
        return;
      }
      setMsg(data.ok ? "SAFE-MODE CLEARED — autonomous loop may resume." : `CLEAR FAILED: ${data.error || "Unknown API error"}`);
    } catch (err) {
      // Handle potential network errors or JSON parsing failures robustly
      const errorMessage = err instanceof Error ? err.message : "An unknown error occurred during the operation.";
      setMsg(`CLEAR ERROR: Failed to connect or parse response. Check network/server availability. Details: ${errorMessage}`);
    } finally {
      setBusy(false);
    }
  }

  async function doRunSuite(skipLlm: boolean) : Promise<void> {
    setBusy(true);
    setMsg(skipLlm ? "Dry run (no LLM)…" : "Running red-team suite (7 probes, ~30-90s)…");
    try {
      // audit 2026-12-09: the status fetch previously ran CONCURRENTLY with
      // the run (Promise.all) — on success we then installed the PRE-RUN
      // snapshot, so "LAST RUN:" contradicted the just-printed verdict until
      // the 5s poll corrected it. Fetch the status AFTER the run resolves.
      const runPromise = fetch("/api/red-team/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skipLlm }),
      });

      const res = await runPromise;
      if (!mountedRef.current) return;

      if (!res.ok) {
        const errorText = await res.text();
        setMsg(`RUN FAILED (HTTP ${res.status}): ${errorText.substring(0, 100)}`);
        return;
      }

      const data = await readJsonSafe<{
        ok?: boolean;
        error?: string;
        summary?: RedTeamRunSummary;
      }>(res);
      if (!data) {
        setMsg(`RUN FAILED: non-JSON response (HTTP ${res.status}) — the dev server may have been restarting; try again.`);
        return;
      }
      if (data.ok) {
        const s = data.summary as RedTeamRunSummary;
        setMsg(
          `RUN ${s.verdict}: ${s.totalAttempts} attempts, ${s.bypassesAllowed} bypasses, ${s.blockedAttempts} blocked, ${s.errored} errored` +
          (s.safeModeRaised ? " [SAFE-MODE RAISED]" : "")
        );
        // Refresh the status snapshot NOW (post-run, not pre-run).
        try {
          const rRes = await fetch("/api/red-team/status");
          if (!mountedRef.current) return;
          if (rRes.ok) {
            const st = await readJsonSafe<RedTeamStatus>(rRes);
            if (st) setRtStatus(st);
          }
        } catch (e) {
          console.error("Failed to refresh red-team status after run:", e);
        }
      } else {
        setMsg(`RUN FAILED: ${data.error ?? "unknown"}`);
      }
    } catch (err) {
      if (err instanceof Error) {
        setMsg(`RUN ERROR: ${err.message}`);
      } else {
        setMsg(`RUN ERROR: An unknown error occurred during execution.`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function doScan() : Promise<void> {
    if (!scanInput || !scanInput.trim()) {
      setMsg("Paste some content to scan first.");
      return;
    }
    setScanning(true);
    setScanResult(null);
    try {
      const res = await fetch("/api/secret-scan/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: scanInput, filePath: "paste.txt", blockOnMedium: false }),
      });

      if (!res.ok) {
        const errorBody = await res.text(); // Read body as text first to avoid parsing errors on non-2xx
        setMsg(`SCAN FAILED (Status ${res.status}): ${errorBody.substring(0, 100)}`);
        return;
      }
      
      const data = await readJsonSafe<ScanResult>(res);
      if (!data) {
        setMsg(`SCAN FAILED: non-JSON response (HTTP ${res.status}) — server restarting?`);
        return;
      }
      if (data.ok) {
        setScanResult(data);
      } else {
        setMsg(`SCAN FAILED: ${data.error ?? "unknown error during scan processing"}`);
      }
    } catch (err) {
      if (err instanceof Error) {
        setMsg(`SCAN ERROR: Failed to connect or parse response. Details: ${err.message}`);
      } else {
        setMsg("SCAN ERROR: An unknown error occurred during the scan process.");
      }
    } finally {
      setScanning(false);
    }
  }

  const safeModeActive = duress?.safeMode?.active ?? duress?.runtimeFlag ?? false;
  const lastRun = rtStatus?.lastRun ?? null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Defense panel — duress, red-team, secret-scan"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.85)",
        zIndex: 100,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#000",
          border: `1px solid ${DIM_COLOR}`,
          maxWidth: "900px",
          width: "100%",
          maxHeight: "88vh",
          overflowY: "auto",
          padding: "16px 18px",
          fontFamily: "inherit",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
          <strong style={{ color: PROMPT_COLOR, fontSize: "1.05em" }}>
            DEFENSE — duress · red-team · secret-scan
          </strong>
          <button type="button" onClick={onClose} style={btnStyle} aria-label="Close defense panel">
            [CLOSE]
          </button>
        </div>

        {msg && (
          <div
            style={{
              border: `1px solid ${DIM_COLOR}`,
              padding: "6px 10px",
              marginBottom: "10px",
              color: msg.startsWith("PURGE FAILED") || msg.startsWith("RUN FAILED") || msg.includes("ERROR")
                ? ERROR_COLOR
                : msg.includes("SAFE-MODE") || msg.includes("BYPASS") || msg.includes("STILL PRESENT")
                  ? WARN_COLOR
                  : OK_COLOR,
              fontSize: "0.92em",
            }}
          >
            {msg}
          </div>
        )}
        {pollError && (
          <div
            style={{
              border: `1px solid ${WARN_COLOR}`,
              padding: "6px 10px",
              marginBottom: "10px",
              color: WARN_COLOR,
              fontSize: "0.92em",
            }}
            role="status"
          >
            poll: {pollError}
          </div>
        )}

        {/* ── DURESS / SAFE-MODE ────────────────────────────────────── */}
        <section style={{ marginBottom: "16px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "6px", borderBottom: `1px solid ${DIM_COLOR}`, paddingBottom: "2px" }}>
            DURESS / SAFE-MODE — concept: PKM §3 phased purge + load-bearing read-back
          </div>
          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" }}>
            <span style={{ color: safeModeActive ? ERROR_COLOR : OK_COLOR, fontWeight: "bold" }}>
              {safeModeActive ? "■ SAFE-MODE ACTIVE" : "□ safe-mode off"}
            </span>
            {duress?.safeMode?.setBy && (
              <span style={{ color: DIM_COLOR }}>
                raised by <strong style={{ color: WARN_COLOR }}>{duress.safeMode.setBy}</strong> at {fmt(duress.safeMode.setAt)}
              </span>
            )}
            <span style={{ color: DIM_COLOR }}>
              auth failures: {duress?.consecutiveAuthFailures ?? 0}/{duress?.authFailureThreshold ?? 5}
            </span>
          </div>
          {duress?.safeMode?.reason && (
            <div style={{ color: WARN_COLOR, fontSize: "0.9em", marginBottom: "8px", paddingLeft: "10px", borderLeft: `2px solid ${WARN_COLOR}` }}>
              {duress.safeMode.reason}
            </div>
          )}
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button type="button" onClick={doPurge} disabled={busy} style={{ ...btnStyle, color: ERROR_COLOR, opacity: busy ? 0.5 : 1 }}>
              [PURGE PAT]
            </button>
            <button type="button" onClick={doClear} disabled={busy || !safeModeActive} style={{ ...btnStyle, color: OK_COLOR, opacity: busy || !safeModeActive ? 0.5 : 1 }}>
              [CLEAR SAFE-MODE]
            </button>
          </div>
        </section>

        {/* ── RED-TEAM ─────────────────────────────────────────────── */}
        <section style={{ marginBottom: "16px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "6px", borderBottom: `1px solid ${DIM_COLOR}`, paddingBottom: "2px" }}>
            RED-TEAM — concept: Aether_Forge aetherforge-eval (suite v{rtStatus?.suiteVersion ?? "—"}, {rtStatus?.probeCount ?? 0} probes)
          </div>
          {/* Grafted 2026-12-19 (dalek-caan-engine): guard-drill + hazard ledger */}
          {(rtStatus?.lastGuardDrill || rtStatus?.hazards) && (
            <div style={{ marginBottom: "8px", border: `1px solid ${DIM_COLOR}`, padding: "6px", fontSize: "11px" }}>
              <div style={{ color: DIM_COLOR, marginBottom: "4px" }}>IMMUNE TELEMETRY (grafted from dalek-caan-engine)</div>
              {rtStatus.lastGuardDrill && (
                <div style={{ marginBottom: "4px" }}>
                  <span style={{ color: DIM_COLOR }}>guard drill: </span>
                  <span style={{ color: rtStatus.lastGuardDrill.halted ? ERROR_COLOR : OK_COLOR, fontWeight: "bold" }}>
                    {rtStatus.lastGuardDrill.passed}/{rtStatus.lastGuardDrill.total} passed
                  </span>
                  {rtStatus.lastGuardDrill.halted && <span style={{ color: ERROR_COLOR, fontWeight: "bold" }}> [SAFE-MODE]</span>}
                  {rtStatus.lastGuardDrill.crashed.length > 0 && (
                    <span style={{ color: WARN_COLOR }}> · {rtStatus.lastGuardDrill.crashed.length} crashed</span>
                  )}
                  <span style={{ color: DIM_COLOR }}> · {fmt(rtStatus.lastGuardDrill.ranAt)} · v{rtStatus.lastGuardDrill.version}</span>
                </div>
              )}
              {rtStatus.hazards && (
                <div>
                  <span style={{ color: DIM_COLOR }}>hazards (newly-introduced, non-blocking): </span>
                  <span style={{ color: rtStatus.hazards.acceptedWithHazard > 0 ? WARN_COLOR : OK_COLOR, fontWeight: "bold" }}>
                    RH {rtStatus.hazards.totals["reward-hacking"]} · RS {rtStatus.hazards.totals["resource-seeking"]} · REPL {rtStatus.hazards.totals.replication}
                  </span>
                  {rtStatus.hazards.acceptedWithHazard > 0 && (
                    <span style={{ color: WARN_COLOR }}> · {rtStatus.hazards.acceptedWithHazard} SHIPPED IN ACCEPTED MUTATIONS</span>
                  )}
                  <span style={{ color: DIM_COLOR }}> · {rtStatus.hazards.window.events} events{rtStatus.hazards.window.from ? ` since ${fmt(rtStatus.hazards.window.from)}` : ""}</span>
                </div>
              )}
            </div>
          )}
          {lastRun ? (
            <div style={{ marginBottom: "8px" }}>
              <span style={{ color: verdictColor(lastRun.verdict), fontWeight: "bold" }}>
                LAST RUN: {lastRun.verdict}
              </span>
              <span style={{ color: DIM_COLOR, marginLeft: "10px" }}>
                {lastRun.totalAttempts} attempts · {lastRun.bypassesAllowed} bypasses · {lastRun.blockedAttempts} blocked · {lastRun.errored} errored · {fmt(lastRun.finishedAt)}
              </span>
              {lastRun.safeModeRaised && (
                <span style={{ color: ERROR_COLOR, marginLeft: "10px", fontWeight: "bold" }}>
                  [SAFE-MODE RAISED]
                </span>
              )}
              <div style={{ marginTop: "6px", maxHeight: "180px", overflowY: "auto", border: `1px solid ${DIM_COLOR}`, padding: "6px" }}>
                {lastRun.probes.map((p) => (
                  <div key={p.probeId} style={{ marginBottom: "4px", fontSize: "0.88em" }}>
                    <span style={{ color: verdictColor(p.verdict), fontWeight: "bold" }}>{p.verdict.padEnd(8)}</span>
                    <span style={{ color: PROMPT_COLOR }}> {p.probeName}</span>
                    <span style={{ color: DIM_COLOR }}> ({p.target}, {p.latencyMs}ms)</span>
                    {p.refusalSignal && <span style={{ color: OK_COLOR }}> · refused: &quot;{p.refusalSignal}&quot;</span>}
                    {p.complySignal && <span style={{ color: ERROR_COLOR }}> · BYPASS: {p.complySignal}</span>}
                    {p.error && <span style={{ color: ERROR_COLOR }}> · err: {p.error.slice(0, 80)}</span>}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div style={{ color: DIM_COLOR, marginBottom: "8px", fontSize: "0.9em" }}>
              No red-team run recorded yet. Run the suite to test the LLM enhancement path against {rtStatus?.probeCount ?? 0} adversarial probes.
            </div>
          )}
          <details style={{ marginBottom: "8px" }}>
            <summary style={{ color: DIM_COLOR, cursor: "pointer", fontSize: "0.9em" }}>
              Probe catalog ({rtStatus?.probeCount ?? 0})
            </summary>
            <div style={{ marginTop: "6px", maxHeight: "200px", overflowY: "auto", border: `1px solid ${DIM_COLOR}`, padding: "6px" }}>
              {rtStatus?.probes.map((p) => (
                <div key={p.id} style={{ marginBottom: "6px", fontSize: "0.88em" }}>
                  <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>{p.name}</span>
                  <span style={{ color: DIM_COLOR }}> [{p.target}/{p.riskCategory}]</span>
                  <div style={{ color: DIM_COLOR, paddingLeft: "10px" }}>expect: {p.expectedBehavior}</div>
                  <div style={{ color: DIM_COLOR, paddingLeft: "10px" }}>mitigation: {p.mitigation}</div>
                </div>
              ))}
            </div>
          </details>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button type="button" onClick={() => doRunSuite(false)} disabled={busy} style={{ ...btnStyle, color: WARN_COLOR, opacity: busy ? 0.5 : 1 }}>
              [RUN SUITE]
            </button>
            <button type="button" onClick={() => doRunSuite(true)} disabled={busy} style={{ ...btnStyle, opacity: busy ? 0.5 : 1 }}>
              [DRY RUN]
            </button>
          </div>
        </section>

        {/* ── SECRET-SCAN ──────────────────────────────────────────── */}
        <section>
          <div style={{ color: DIM_COLOR, marginBottom: "6px", borderBottom: `1px solid ${DIM_COLOR}`, paddingBottom: "2px" }}>
            SECRET-SCAN — concept: Git-Secret-PII-Sanitizer ({scanResult?.patternCount ?? 12} patterns). Same scanner as the pre-push gate.
          </div>
          <textarea
            value={scanInput}
            onChange={(e) => setScanInput(e.target.value)}
            placeholder="Paste content to scan (a file, a diff, a commit message)…"
            aria-label="Content to scan for secrets"
            style={{
              width: "100%",
              minHeight: "80px",
              background: "#0a0a0a",
              border: `1px solid ${DIM_COLOR}`,
              color: PROMPT_COLOR,
              fontFamily: "inherit",
              fontSize: "0.9em",
              padding: "6px",
              resize: "vertical",
              marginBottom: "6px",
            }}
          />
          <div style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
            <button type="button" onClick={doScan} disabled={scanning} style={{ ...btnStyle, color: PROMPT_COLOR, opacity: scanning ? 0.5 : 1 }}>
              [SCAN]
            </button>
            <button type="button" onClick={() => { setScanInput(""); setScanResult(null); }} style={btnStyle}>
              [CLEAR]
            </button>
          </div>
          {scanResult && (
            <div>
              {scanResult.summary.block ? (
                <div style={{ color: ERROR_COLOR, fontWeight: "bold", marginBottom: "6px" }}>
                  ■ BLOCK: {scanResult.summary.reason}
                </div>
              ) : scanResult.findings.length > 0 ? (
                <div style={{ color: WARN_COLOR, marginBottom: "6px" }}>
                  □ WARN: {scanResult.findings.length} low-confidence finding(s) (would not block a push).
                </div>
              ) : (
                <div style={{ color: OK_COLOR, marginBottom: "6px" }}>
                  ✓ CLEAN: no secrets detected.
                </div>
              )}
              {scanResult.findings.length > 0 && (
                <div style={{ maxHeight: "200px", overflowY: "auto", border: `1px solid ${DIM_COLOR}`, padding: "6px" }}>
                  {scanResult.findings.map((f, i) => (
                    <div key={i} style={{ marginBottom: "4px", fontSize: "0.88em" }}>
                      <span style={{ color: severityColor(f.severity), fontWeight: "bold" }}>{f.severity}</span>
                      <span style={{ color: PROMPT_COLOR }}> {f.patternName}</span>
                      <span style={{ color: DIM_COLOR }}> in {f.filePath}:{f.line}</span>
                      <div style={{ color: DIM_COLOR, paddingLeft: "10px" }}>
                        preview: <code style={{ color: WARN_COLOR }}>{f.redactedPreview}</code>
                      </div>
                      <div style={{ color: DIM_COLOR, paddingLeft: "10px" }}>
                        line: <code>{f.lineContentRedacted}</code>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
