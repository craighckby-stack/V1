"use client";

/**
 * Target panel — the external-repository pipeline (the "rea" revival,
 * DIRECTIONS.md Direction 3).
 *
 * The system was BORN as an external-repo pipeline: fetch a real repo,
 * find real issues, push verified fixes to an evolution branch. The
 * self-enhance loop was built to harden the machinery; this panel points
 * the hardened machinery back OUTWARD.
 *
 * House modal pattern (same as OraclePanel): page.tsx owns open/close
 * (Escape + click-outside + the [TARGET] header button); the panel body
 * renders the ManualPipelineRunner card plus a compact run-history strip
 * backed by /api/pipeline/history (PipelineRun table, newest 25).
 */

import { useCallback, useEffect, useState, useRef } from "react";
import { ManualPipelineRunner } from "./manual-runner";
import { AutoPipelineRunner } from "./auto-runner";

/** The operator's decided target (GET /api/target/config public view —
 *  never a token). Both runner cards pre-fill from it so nobody retypes
 *  the repo/branch on every run. */
export interface TargetPreset {
  repo: string;
  branch: string | null;
}

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const GOOD_COLOR = "#22c55e";
const BAD_COLOR = "#ff4444";
const WARN_COLOR = "#ffaa33";

const btnStyle: React.CSSProperties = {
  background: "transparent",
  border: `1px solid ${DIM_COLOR}`,
  color: PROMPT_COLOR,
  fontFamily: "inherit",
  fontSize: "12px",
  padding: "2px 8px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  flexShrink: 0,
};

interface HistoryRun {
  id: string;
  targetRepo: string;
  filePath: string;
  evolutionBranch: string;
  status: string;
  astScore: number;
  consensus: string;
  proofHash: string;
  triggeredBy: string;
  createdAt: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
}

function statusColor(status: string): string {
  if (status === "COMPLETED") return GOOD_COLOR;
  if (status === "REJECTED" || status === "HALTED") return BAD_COLOR;
  return WARN_COLOR;
}

function triggeredByColor(source: string): string {
  if (source === "auto") return "#22d3ee"; // cyan — one-click gauntlet runs
  if (source === "autonomous") return "#ffaa33"; // the self-enhance loop
  return DIM_COLOR; // manual
}

export function TargetPanel({ open, onClose }: Props) {
  const [runs, setRuns] = useState<HistoryRun[]>([]);
  const [loading, setLoading] = useState(false);
  const [preset, setPreset] = useState<TargetPreset | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Decided-target prefill: load the saved target config once per open
  // (read-only GET, no auth) and hand it to both runner cards. Silent on
  // failure — an unloaded preset just means the cards stay blank, exactly
  // as before this existed.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      cancelled = true;
      controller.abort();
    }, 5000);

    fetch("/api/target/config", { signal: controller.signal })
      .then((r) => {
        clearTimeout(timeoutId);
        if (!r.ok) {
          throw new Error(`Failed to fetch target config: HTTP status ${r.status}`);
        }
        return r.json();
      })
      .then((d: { ok?: boolean; config?: { repo?: string; branch?: string | null } } | null) => {
        if (cancelled) return;
        if (!d || typeof d !== 'object') {
          throw new Error('Invalid target config: response is not an object');
        }
        const cfg = d?.config;
        if (!cfg || typeof cfg !== 'object') {
          throw new Error('Invalid target config: missing config object');
        }
        if (!cfg.repo || typeof cfg.repo !== "string" || cfg.repo.trim() === "") {
          throw new Error('Invalid target config: missing or empty repo');
        }
        console.info(`Target config loaded: repo=${cfg.repo}${cfg.branch ? `, branch=${cfg.branch}` : ""}`);
        setPreset({ repo: cfg.repo, branch: cfg.branch ?? null });
      })
      .catch((error) => {
        if (error.name === "AbortError") {
          console.warn("Target config fetch aborted after 5 s timeout");
        } else if (error instanceof Error) {
          console.error("Error loading target configuration:", error.message);
        } else {
          console.error("Error loading target configuration:", "Unknown error");
        }
      });
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [open]);

  const loadHistory = useCallback(async () => {
    // Cancel any ongoing request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;
    
    setLoading(true);
    // Do not reset runs immediately; only reset on failure/timeout
    
    // Set up timeout mechanism
    const TIMEOUT_MS = 10000;
    const timeoutPromise = new Promise<void>((_, reject) => {
        timeoutRef.current = setTimeout(() => {
            if (signal.aborted) return;
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
            console.error("Pipeline history request timed out after 10s.");
            setRuns([]); // Reset on timeout
            setLoading(false);
            timeoutRef.current = null;
            reject(new Error("Timeout"));
        }, TIMEOUT_MS);
    });

    try {
      // Run fetch and timeout setup in parallel
      const fetchPromise = fetch("/api/pipeline/history", { signal });
      
      const [res, _] = await Promise.all([fetchPromise, timeoutPromise]);
      
      // Clear external timeout if request completes successfully or with HTTP error (timeoutPromise resolved/rejected)
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      
      if (signal.aborted) return;
      
      if (!res.ok) {
        const errorText = await res.text().catch(() => "Could not read error body.");
        // Provide actionable error context including status and truncated body
        console.error(`Failed to load pipeline history: HTTP status ${res.status}. Context: ${errorText.substring(0, 100)}`);
        setRuns([]); // Reset on HTTP error
        setLoading(false);
        return;
      }
      
      const data = await res.json();
      
      // Validate response structure
      if (!data || !Array.isArray(data.runs)) {
        console.error("Unexpected response structure from pipeline history API: expected { runs: [...] }");
        setRuns([]); // Reset on structure error
        setLoading(false);
        return;
      }
      
      setRuns(data.runs);
      setLoading(false);
    } catch (error) {
      // Ignore abort errors
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      
      // Network or parsing error: log error with context but ensure loading state is resolved.
      console.error("Network or parsing error fetching pipeline history:", error instanceof Error ? error.message : "Unknown error during fetch/parse");
      setRuns([]); // Reset on network/parse error
      setLoading(false);
    } finally {
      // Ensure cleanup of timeout reference, even if fetch succeeded/failed before timeout fired
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    if (open) {
      // Only load when opening
      loadHistory();
    }
    
    // Cleanup function to cancel pending requests when component unmounts or closes
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      // Reset refs after cleanup to prevent stale state if component remounts quickly
      abortControllerRef.current = null;
      timeoutRef.current = null;
    };
  }, [open, loadHistory]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label="Target panel — run the 6-stage verified pipeline against an external repository"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.85)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        // Same 16px gutter as every other modal — without it the 980px-max
        // body sat flush against a phone's screen edges.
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
          maxWidth: "980px",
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
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div>
            <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>TARGET</span>
            <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
              — the 6-stage gauntlet, pointed at any GitHub repo
            </span>
          </div>
          <button type="button" onClick={onClose} aria-label="Close the Target panel" style={btnStyle}>
            [ CLOSE ]
          </button>
        </div>

        {/* Explanation strip — one honest paragraph, house voice */}
        <div style={{ color: DIM_COLOR, marginBottom: "12px" }}>
          fetch a repo → pick a file → sanitize → reason (LLM) → AST gate →
          debate tribunal → push survivors to an{" "}
          <span style={{ color: PROMPT_COLOR }}>&lt;branch&gt;-evolution</span> branch
          — never the target branch itself. Reads work anonymously on public
          repos; pushes need a PAT with repo scope. The{" "}
          <span style={{ color: "#22d3ee" }}>auto</span> card below does all
          of it in one click — auto runs are labeled{" "}
          <span style={{ color: "#22d3ee" }}>triggeredBy=auto</span> and feed
          postmortem scars per target repo, never the autonomous loop&apos;s
          lessons (sandbox, not population).
        </div>

        {/* The one-click auto runner (pick → gauntlet → push → feedback) —
            pre-filled with the decided target */}
        <AutoPipelineRunner preset={preset} />

        <div style={{ height: "12px" }} />

        {/* The manual runner (repo/branch/token + file list + code + run button) —
            pre-filled with the decided target */}
        <ManualPipelineRunner preset={preset} />

        {/* Run history strip */}
        <div style={{ marginTop: "14px" }}>
          <div
            style={{
              color: DIM_COLOR,
              marginBottom: "6px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <span>RECENT RUNS (newest 25, persisted in PipelineRun)</span>
            <button type="button" onClick={loadHistory} style={btnStyle} aria-label="Refresh run history">
              [ REFRESH ]
            </button>
          </div>
          {loading ? (
            <div style={{ color: DIM_COLOR }}>loading…</div>
          ) : runs.length === 0 ? (
            <div style={{ color: DIM_COLOR }}>
              no runs yet — scan a repo above and run the pipeline
            </div>
          ) : (
            <div style={{ maxHeight: "180px", overflowY: "auto", border: `1px solid ${DIM_COLOR}`, padding: "4px 8px" }}>
              {runs.slice(0, 25).map((r) => (
                <div
                  key={r.id}
                  style={{
                    display: "flex",
                    gap: "10px",
                    flexWrap: "wrap",
                    padding: "2px 0",
                    borderBottom: `1px solid #1a1a1a`,
                  }}
                >
                  <span style={{ color: statusColor(r.status), minWidth: "110px" }}>{r.status}</span>
                  <span
                    style={{
                      color: triggeredByColor(r.triggeredBy),
                      minWidth: "86px",
                      border: `1px solid ${DIM_COLOR}`,
                      padding: "0 4px",
                      fontSize: "11px",
                    }}
                  >
                    {r.triggeredBy}
                  </span>
                  <span style={{ color: PROMPT_COLOR, flex: 1, minWidth: "180px", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {r.targetRepo}:{r.filePath}
                  </span>
                  <span style={{ color: DIM_COLOR }}>AST {r.astScore}</span>
                  <span style={{ color: DIM_COLOR, maxWidth: "140px", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {r.consensus}
                  </span>
                  <span style={{ color: DIM_COLOR }}>{new Date(r.createdAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}