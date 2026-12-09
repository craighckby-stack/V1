"use client";

/**
 * Oracle Panel — the user-facing surface for the prophecy/evaluation
 * subsystem.
 *
 * Renders as a modal overlay (matching the existing config-modal style:
 * black background, monospace, DOS-themed buttons). Shows:
 *   - The system's track record (counts, calibration per threshold,
 *     Brier score).
 *   - Recent prophecies with status, confidence, claim, deadline.
 *   - [GENERATE] button to make a new prophecy (calls /api/oracle/generate).
 *   - [EVALUATE] button to judge due prophecies (calls /api/oracle/evaluate).
 *
 * The panel polls /api/oracle/status and /api/oracle/prophecies every
 * 5s while open, so newly generated or judged prophecies appear
 * without a manual refresh. Polling stops when the panel closes.
 *
 * Style: matches the existing terminal aesthetic — black background,
 * #e0e0e0 text, #777777 dim, #ff4444 errors, #ffaa33 warnings. The
 * verdict colors are:
 *   fulfilled = #e0e0e0 (neutral white — a fulfilled prophecy is not a
 *               success to celebrate, just an accurate prediction)
 *   failed    = #ff4444 (red — a wrong prediction, surfaced honestly)
 *   retired   = #ffaa33 (warn — the evaluator couldn't judge; honest
 *               "I can't tell")
 *   pending   = #777777 (dim — not yet evaluated)
 */

import { useEffect, useRef, useState } from "react";
import { readJsonSafe } from "@/lib/http-json";
import { OracleTaskFeedPanel } from "./oracle-task-feed-panel";

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const ERROR_COLOR = "#ff4444";
const WARN_COLOR = "#ffaa33";

const btnStyle: React.CSSProperties = {
  background: "#000",
  border: `1px solid ${DIM_COLOR}`,
  color: PROMPT_COLOR,
  fontFamily: "inherit",
  fontSize: "inherit",
  padding: "4px 10px",
  cursor: "pointer",
  /* Panel keys never wrap: '[ CLOSE ]' stacked into 3 vertical lines when
     the mobile header row squeezed this button. */
  whiteSpace: "nowrap",
  flexShrink: 0,
};

interface Prophecy {
  id: string;
  claim: string;
  confidence: number;
  rationale: string;
  falsifiabilityCriterion: string;
  status: 'pending' | 'fulfilled' | 'failed' | 'retired';
  evaluateBy: string;
  evaluatedAt: string | null;
  evaluation: string | null;
  contextSha: string | null;
  historySnapshot: string | null;
  domain: string | null;
  createdAt: string;
  isFulfilled: boolean;
}

interface OracleStatus {
  ok: boolean;
  counts: {
    pending: number;
    fulfilled: number;
    failed: number;
    retired: number;
    total: number; // Total is derived from the sum of component counts
  };
  calibration: Array<{
    threshold: number;
    total: number;
    fulfilled: number;
    fraction: number;
    wellCalibratedIf: number;
  }>;
  brierScore: number;
  judgedCount: number;
}

function verdictColor(status: string): string {
  if (status === "fulfilled") return PROMPT_COLOR;
  if (status === "failed") return ERROR_COLOR;
  if (status === "retired") return WARN_COLOR;
  return DIM_COLOR; // pending
}

function formatConfidence(c: number): string {
  return `${Math.round(c * 100)}%`;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toISOString().slice(0, 16).replace("T", " ");
  } catch {
    return iso;
  }
}

function timeUntil(iso: string): string {
  if (!iso || typeof iso !== 'string') {
    return "?";
  }
  const d = new Date(iso);
  if (isNaN(d.getTime())) {
    return "?";
  }
  const now = Date.now();
  const diff = d.getTime() - now;
  if (diff <= 0) return "due";
  const totalMinutes = Math.round(diff / 60000);
  if (totalMinutes < 60) return `in ${totalMinutes}m`;
  const hr = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  return `in ${hr}h${remainingMinutes}m`;
}

interface ChainStatus {
  ok: boolean;
  total: number;
  linkBreaks: number;
  contentMismatches: number;
  firstBreakAt: number | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

export function OraclePanel({ open, onClose }: Props) {
  const [status, setStatus] = useState<OracleStatus | null>(null);
  const [prophecies, setProphecies] = useState<Prophecy[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [chain, setChain] = useState<ChainStatus | null>(null);
  const [archLoading, setArchLoading] = useState(false);
  // Poll-failure slot (distinct from the action `error` slot so a poll
  // outcome can never wipe an operator-action message, and vice versa).
  const [pollError, setPollError] = useState<string | null>(null);
  // Devtools backoff: every failed tick used to console.error (up to 6
  // lines/tick), flooding the console exactly during an outage. Only the
  // FIRST failure in a streak logs; the streak resets on a full success.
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

  // Poll status + prophecies every 5s while the panel is open
  useEffect(() => {
    if (!open) return;
    let mounted = true;
    // In-flight guard: a stalled server must not stack overlapping 5s polls.
    let pollInFlight = false;

    async function poll() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const [sRes, pRes, cRes] = await Promise.allSettled([
            fetch("/api/oracle/status"),
            fetch("/api/oracle/prophecies?limit=30"),
            fetch("/api/postmortems/chain"),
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

        // Handle Status
        if (sRes.status === 'fulfilled') {
          if (sRes.value.ok) {
            const s = await readJsonSafe<OracleStatus>(sRes.value);
            if (s) setStatus(s);
            else noteFail(`Oracle status: non-JSON response (HTTP ${sRes.value.status}) — server restarting?`);
          } else {
            noteFail(`Failed to fetch oracle status from /api/oracle/status. Status: ${sRes.value.status}`);
          }
        } else {
          noteFail("Failed to fetch oracle status (network error)");
        }

        // Handle Prophecies
        if (pRes.status === 'fulfilled') {
          if (pRes.value.ok) {
            const p = await readJsonSafe<{ prophecies: Prophecy[] }>(pRes.value);
            if (p) setProphecies(p.prophecies ?? []);
            else noteFail(`Prophecies: non-JSON response (HTTP ${pRes.value.status}) — server restarting?`);
          } else {
            noteFail("Failed to fetch prophecies from /api/oracle/prophecies?limit=30. Status:" + pRes.value.status);
          }
        } else {
          noteFail("Failed to fetch prophecies (network error)");
        }

        // Handle Chain Status
        if (cRes.status === 'fulfilled') {
          if (cRes.value.ok) {
            const c = await readJsonSafe<ChainStatus>(cRes.value);
            if (c) setChain(c);
            else noteFail(`Chain status: non-JSON response (HTTP ${cRes.value.status}) — server restarting?`);
          } else {
            noteFail(`Failed to fetch chain status from /api/postmortems/chain. Status: ${cRes.value.status}`);
          }
        } else {
          noteFail("Failed to fetch chain status (network error)");
        }

        if (tickFailed) {
          pollFailStreakRef.current += 1;
        } else if (pollFailStreakRef.current > 0) {
          // First fully-successful tick after a failure streak: reset + clear
          // the panel's poll-error line.
          pollFailStreakRef.current = 0;
          setPollError(null);
        }
      } finally {
        pollInFlight = false;
      }
    }

    poll();
    const interval = setInterval(poll, 5000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [open]);

  if (!open) return null;

  async function generateProphecies() {
    setLoading(true);
    setError(null);
    setActionMsg(null);
    try {
      const res = await fetch("/api/oracle/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 1 }),
      });
      
      if (!res.ok) {
        const errorBody = await res.json().catch(() => ({ failures: [{ reason: "Unknown API error", error: `HTTP status ${res.status}` }] }));
        const f = errorBody.failures?.[0];
        setError(f ? `${f.reason}: ${f.error}` : `Generation failed with status ${res.status}`);
        return;
      }

      // Parse-guard: a non-JSON 200 (server restarting) must not surface
      // as a raw parser exception in the error slot.
      const data = await readJsonSafe<{ ok?: boolean; generated?: Array<{ claim: string }>; failures?: Array<{ reason?: string; error?: string }> }>(res);
      if (!data) {
        setError(`Generation failed — non-JSON response (HTTP ${res.status}) — server restarting?`);
        return;
      }
      if (data.ok) {
        setActionMsg(
          data.generated?.length
            ? `Prophecy made: "${data.generated[0].claim.slice(0, 80)}${data.generated[0].claim.length > 80 ? "…" : ""}"`
            : "Prophecy generation returned no result",
        );
      } else {
        const f = data.failures?.[0];
        setError(f ? `${f.reason}: ${f.error}` : "Generation failed due to internal data error");
      }
      
      // Refresh both views in parallel
      const [sRes, pRes] = await Promise.all([
        fetch("/api/oracle/status"),
        fetch("/api/oracle/prophecies?limit=30"),
      ]);
      if (!mountedRef.current) return;

      if (sRes.ok) {
        const statusData = await readJsonSafe<OracleStatus>(sRes);
        if (statusData) setStatus(statusData);
      } else {
        setError(prev => prev ? `${prev} | Failed to fetch status: ${sRes.status}` : `Failed to fetch status: ${sRes.status}`);
      }

      if (pRes.ok) {
        const p = await readJsonSafe<{ prophecies: Prophecy[] }>(pRes);
        if (p) setProphecies(p.prophecies ?? []);
      } else {
        setError(prev => prev ? `${prev} | Failed to fetch prophecies: ${pRes.status}` : `Failed to fetch prophecies: ${pRes.status}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function evaluateDue() {
    setLoading(true);
    setError(null);
    setActionMsg(null);
    try {
      const res = await fetch("/api/oracle/evaluate", { method: "POST" });
      
      if (!res.ok) {
        // Attempt to read error body if available, otherwise use status text
        const errorBody = await res.text();
        setError(`Evaluation failed: API returned status ${res.status}. Details: ${errorBody.substring(0, 100)}`);
        return;
      }
      
      const data = await readJsonSafe<{ judgedCount?: number; skippedCount?: number }>(res);
      
      if (!data || typeof data.judgedCount === 'undefined' || typeof data.skippedCount === 'undefined') {
        setError(`Evaluation failed — ${data ? "response was incomplete or malformed: missing judgedCount or skippedCount." : `non-JSON response (HTTP ${res.status}) — server restarting?`}`);
        return;
      }

      setActionMsg(
        `Judged ${data.judgedCount} prophecies (${data.skippedCount} skipped)`,
      );
      
      // Refresh status and prophecies in parallel to reduce latency
      const [sRes, pRes] = await Promise.all([
        fetch("/api/oracle/status"),
        fetch("/api/oracle/prophecies?limit=30"),
      ]);
      if (!mountedRef.current) return;

      // Handle status fetch
      if (sRes.ok) {
        const statusData = await readJsonSafe<OracleStatus>(sRes);
        if (statusData) setStatus(statusData);
      } else {
        setError(`Failed to fetch oracle status: ${sRes.status} ${sRes.statusText}`);
      }

      // Handle prophecies fetch
      if (pRes.ok) {
        const pData = await readJsonSafe<{ prophecies: Prophecy[] }>(pRes);
        if (pData) setProphecies(pData.prophecies ?? []);
      } else {
        setError(`Failed to fetch prophecies: ${pRes.status} ${pRes.statusText}`);
      }
    } catch (e) {
      // Use specific error handling for network/parsing issues
      if (e instanceof Error) {
        setError(`Network or parsing error during oracle evaluation: ${e.message}`);
      } else {
        setError("An unknown, non-Error object was caught during oracle evaluation.");
      }
    } finally {
      setLoading(false);
    }
  }

  async function runArchaeology() {
    setArchLoading(true);
    setError(null);
    setActionMsg(null);
    try {
      // Resolve the configured push-target so archaeology mines the SAME
      // repo the loop is mutating — no manual repo entry needed.
      const ptRes = await fetch("/api/self-enhance/push-target");
      let pt: { repo: string; branch: string } | null = null;
      if (ptRes.ok) {
        pt = await readJsonSafe<{ repo: string; branch: string }>(ptRes);
        if (!pt) {
          setError(`Push target fetch returned a non-JSON response (HTTP ${ptRes.status}) — server restarting?`);
          return;
        }
      } else {
        setError(`Failed to fetch push target configuration. Status: ${ptRes.status}`);
        return;
      }
      
      const repo = pt?.repo;
      const branch = pt?.branch ?? "main";
      if (!repo) {
        setError("No push target configured — archaeology needs a repo to mine. Set one via the push command first.");
        return;
      }
      
      const res = await fetch(
        `/api/oracle/archaeology?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}&maxCommits=100`,
        { method: "POST" }
      );
      
      let data: { pairs?: { correct: boolean }[], seeded?: number, error?: string } | null = null;
      if (res.ok) {
        data = await readJsonSafe<{ pairs?: { correct: boolean }[], seeded?: number, error?: string }>(res);
        if (!data) {
          setError(`Archaeology returned a non-JSON response (HTTP ${res.status}) — server restarting?`);
          return;
        }
      } else {
        // Attempt to read error from body if available, otherwise use status
        const errorBody = await res.json().catch(() => ({ error: `HTTP Error ${res.status}` }));
        setError(errorBody.error ?? `Archaeology failed with status ${res.status}`);
        return;
      }

      if (data) {
        setActionMsg(
          `Archaeology: mined ${data.pairs?.length ?? 0} wrong/correct pair(s) from ${repo}:${branch}, seeded ${data.seeded ?? 0} archaeology prophecies.`,
        );
        // Refresh prophecies + chain to show the new ones in parallel
        const pRes2 = await fetch("/api/oracle/prophecies?limit=30");
        if (!mountedRef.current) return;
        if (pRes2.ok) {
          const p = await readJsonSafe<{ prophecies: Prophecy[] }>(pRes2);
          if (p) setProphecies(p.prophecies ?? []);
        } else {
          setError(`Failed to refresh prophecies after archaeology: ${pRes2.statusText}`);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setArchLoading(false);
    }
  }

  const counts = status?.counts;
  const calibration = status?.calibration ?? [];
  const brier = status?.brierScore;

  return (
    <div
      role="dialog"
      aria-label="Oracle panel — the system's prophecies and track record"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.85)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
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
          maxWidth: "900px",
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
          }}
        >
          <div>
            <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>ORACLE</span>
            <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
              — the system predicts its own future
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close the Oracle panel"
            style={btnStyle}
          >
            [ CLOSE ]
          </button>
        </div>

        {/* Track record */}
        <div style={{ marginBottom: "16px" }}>
          <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>TRACK RECORD</div>
          {counts ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "16px" }}>
              <span>
                <span style={{ color: DIM_COLOR }}>total:</span> {counts.total}
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>pending:</span> {counts.pending}
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>fulfilled:</span>{" "}
                <span style={{ color: PROMPT_COLOR }}>{counts.fulfilled}</span>
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>failed:</span>{" "}
                <span style={{ color: ERROR_COLOR }}>{counts.failed}</span>
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>retired:</span>{" "}
                <span style={{ color: WARN_COLOR }}>{counts.retired}</span>
              </span>
            </div>
          ) : (
            <div style={{ color: DIM_COLOR }}>(no track record yet)</div>
          )}
        </div>

        {/* Calibration */}
        {calibration.length > 0 && (
          <div style={{ marginBottom: "16px" }}>
            <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
              CALIBRATION — of prophecies at confidence ≥ T, fraction that came true
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              {calibration.map((c) => (
                <div key={c.threshold} style={{ display: "flex", gap: "12px" }}>
                  <span style={{ color: DIM_COLOR, minWidth: "48px" }}>
                    ≥ {Math.round(c.threshold * 100)}%:
                  </span>
                  <span>
                    {c.fraction === null
                      ? "(none yet)"
                      : `${Math.round(c.fraction * 100)}% fulfilled (${c.fulfilled}/${c.total})`}
                    {c.fraction !== null && (
                      <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
                        {c.fraction >= c.wellCalibratedIf - 0.1 && c.fraction <= c.wellCalibratedIf + 0.1
                          ? "— well-calibrated"
                          : c.fraction < c.wellCalibratedIf - 0.1
                            ? "— overconfident"
                            : "— underconfident"}
                      </span>
                    )}
                  </span>
                </div>
              ))}
              {brier !== null && brier !== undefined && (
                <div style={{ marginTop: "4px" }}>
                  <span style={{ color: DIM_COLOR }}>Brier score:</span>{" "}
                  {brier.toFixed(3)}
                  <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
                    (0 = perfect, 0.25 = random, 1 = always wrong)
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Chain integrity (concept: Aether_Forge Ω darlekRAG) */}
        {chain && (
          <div style={{ marginBottom: "16px" }}>
            <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>POSTMORTEM CHAIN INTEGRITY</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "16px" }}>
              <span>
                <span style={{ color: DIM_COLOR }}>total:</span> {chain.total}
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>status:</span>{" "}
                {chain.ok ? (
                  <span style={{ color: PROMPT_COLOR }}>verified</span>
                ) : (
                  <span style={{ color: ERROR_COLOR }}>broken</span>
                )}
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>link breaks:</span>{" "}
                <span style={{ color: chain.linkBreaks > 0 ? WARN_COLOR : PROMPT_COLOR }}>{chain.linkBreaks}</span>
                <span style={{ color: DIM_COLOR, marginLeft: "6px", fontSize: "11px" }}>
                  (expected on in-place updates)
                </span>
              </span>
              <span>
                <span style={{ color: DIM_COLOR }}>content mismatches:</span>{" "}
                <span style={{ color: chain.contentMismatches > 0 ? ERROR_COLOR : PROMPT_COLOR }}>
                  {chain.contentMismatches}
                </span>
                <span style={{ color: DIM_COLOR, marginLeft: "6px", fontSize: "11px" }}>
                  (tamper alarm if &gt; 0)
                </span>
              </span>
            </div>
          </div>
        )}

        {/* Action buttons */}
        <div style={{ display: "flex", gap: "8px", marginBottom: "12px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={generateProphecies}
            disabled={loading}
            aria-label="Generate one new prophecy via the LLM"
            style={{
              ...btnStyle,
              opacity: loading ? 0.5 : 1,
              cursor: loading ? "wait" : "pointer",
            }}
          >
            [ GENERATE PROPHECY ]
          </button>
          <button
            type="button"
            onClick={evaluateDue}
            disabled={loading}
            aria-label="Evaluate all due prophecies via the LLM"
            style={{
              ...btnStyle,
              opacity: loading ? 0.5 : 1,
              cursor: loading ? "wait" : "pointer",
            }}
          >
            [ EVALUATE DUE ]
          </button>
          <button
            type="button"
            onClick={runArchaeology}
            disabled={archLoading || loading}
            aria-label="Mine the target repo's git history for wrong/correct commit pairs and seed archaeology prophecies"
            style={{
              ...btnStyle,
              opacity: archLoading || loading ? 0.5 : 1,
              cursor: archLoading || loading ? "wait" : "pointer",
            }}
          >
            [ ARCHAEOLOGY: MINE HISTORY ]
          </button>
          {(loading || archLoading) && (
            <span style={{ color: DIM_COLOR, alignSelf: "center" }}>working…</span>
          )}
        </div>

        {actionMsg && (
          <div style={{ color: PROMPT_COLOR, marginBottom: "8px", whiteSpace: "pre-wrap" }}>
            {actionMsg}
          </div>
        )}
        {error && (
          <div style={{ color: ERROR_COLOR, marginBottom: "8px", whiteSpace: "pre-wrap" }}>
            {error}
          </div>
        )}
        {pollError && (
          <div style={{ color: WARN_COLOR, marginBottom: "8px", whiteSpace: "pre-wrap" }} role="status">
            poll: {pollError}
          </div>
        )}

        {/* Prophecies list */}
        <div>
          <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
            RECENT PROPHECIES (newest first)
          </div>
          {prophecies.length === 0 ? (
            <div style={{ color: DIM_COLOR, fontStyle: "italic" }}>
              (no prophecies yet — click GENERATE to make one)
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {prophecies.map((p) => (
                <div
                  key={p.id}
                  style={{
                    border: `1px solid ${DIM_COLOR}`,
                    padding: "8px",
                    background: "#000",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginBottom: "4px" }}>
                    <span style={{ color: verdictColor(p.status), fontWeight: "bold" }}>
                      [{p.status.toUpperCase()}]
                    </span>
                    <span style={{ color: DIM_COLOR, fontSize: "11px" }}>
                      {p.domain ? `${p.domain} · ` : ""}
                      {formatConfidence(p.confidence)} ·{" "}
                      {p.status === "pending"
                        ? `${timeUntil(p.evaluateBy)}`
                        : `judged ${formatDate(p.evaluatedAt)}`}
                    </span>
                  </div>
                  <div style={{ color: PROMPT_COLOR, marginBottom: "4px" }}>
                    {p.claim}
                  </div>
                  <details style={{ color: DIM_COLOR, fontSize: "11px" }}>
                    <summary style={{ cursor: "pointer", color: DIM_COLOR }}>
                      rationale + criterion
                    </summary>
                    <div style={{ marginTop: "4px" }}>
                      <div>
                        <span style={{ color: DIM_COLOR }}>RATIONALE: </span>
                        {p.rationale}
                      </div>
                      <div style={{ marginTop: "4px" }}>
                        <span style={{ color: DIM_COLOR }}>CRITERION: </span>
                        {p.falsifiabilityCriterion}
                      </div>
                      {p.evaluation && (
                        <div style={{ marginTop: "4px" }}>
                          <span style={{ color: DIM_COLOR }}>EVALUATION: </span>
                          {p.evaluation}
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* AUDIT 8 — the oracle-to-task closure, operator-visible. Failed
            self-prophecies feed SelfTasks (oracle-task-feed.ts); this panel
            surfaces both halves of the loop in one place. */}
        <div style={{ marginTop: "16px", paddingTop: "8px", borderTop: `1px solid ${DIM_COLOR}` }}>
          <div style={{ color: DIM_COLOR, fontSize: "11px", marginBottom: "8px" }}>
            FAILED PROPHECIES → SELF-TASKS (the closure: a wrong prediction
            triggers an investigation task on the same file)
          </div>
          <OracleTaskFeedPanel />
        </div>

        <div style={{ marginTop: "16px", paddingTop: "8px", borderTop: `1px solid ${DIM_COLOR}`, color: DIM_COLOR, fontSize: "11px" }}>
          Prophecies are predictions made BEFORE the events they describe,
          judged AFTER. The calibration metric is the system&apos;s
          metacognition — a measurable form of self-reflection. Made-up
          prophecies are never stored; unjudgeable ones are marked
          retired, not silently dropped.
        </div>
      </div>
    </div>
  );
}
