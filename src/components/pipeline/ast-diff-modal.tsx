"use client";

/**
 * AST DIFF MODAL — the renderer the `[ View AST Diff ]` buttons lost.
 *
 * History: manual-runner and auto-runner have always written an
 * `inspectorFile` ({path, original, evolved, report}) into the shared
 * pipeline store, but the modal that consumed it was removed during the
 * DOS-dashboard rebuild and never re-homed. Both buttons kept rendering —
 * and kept doing NOTHING visible on click. This component restores the
 * consumer: a line-level diff of originalCode vs evolvedCode from the
 * gauntlet's report, DOS-styled to match the terminal surface.
 *
 * Mounted once in page.tsx (next to the other panels). Any runner can
 * open it by writing the store slice; ESC / [ CLOSE ] / overlay click
 * clear it.
 *
 * Diff algorithm: classic LCS on lines with a hard size guard — beyond
 * MAX_DIFF_LINES per side the panel degrades honestly to a "side too
 * large for inline diff" notice instead of an O(n*m) memory blowup.
 */

import { useEffect, useMemo } from "react";
import { usePipelineStore } from "@/lib/pipeline-store";

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const ERROR_COLOR = "#ff4444";
const GOOD_COLOR = "#7ee787";
const WARN_COLOR = "#ffaa33";

/** LCS guard — 2000 × 2000 = 4M cells is fine; unbounded files are not. */
const MAX_DIFF_LINES = 2000;

type DiffRow = { kind: "same" | "del" | "add"; text: string };
type DiffResult = { diff: DiffRow[] | null; isTooLarge: boolean };

/** Line-level LCS diff. Returns a result object indicating success or size overflow. */
function lineDiff(a: string, b: string): DiffResult {
  if (typeof a !== 'string' || typeof b !== 'string') {
    // Treat invalid input as unprocessable/too large for this function's scope
    return { diff: null, isTooLarge: true };
  }

  if (MAX_DIFF_LINES <= 0) {
    // Guard against invalid configuration of MAX_DIFF_LINES
    return { diff: null, isTooLarge: true };
  }

  const al = a.length === 0 ? [] : a.split("\n");
  const bl = b.length === 0 ? [] : b.split("\n");
  if (al.length > MAX_DIFF_LINES || bl.length > MAX_DIFF_LINES) return { diff: null, isTooLarge: true };

  // Trim common prefix/suffix first — shrinks the LCS table dramatically
  // for the typical gauntlet case (a localized edit inside a big file).
  let start = 0;
  while (start < al.length && start < bl.length && al[start] === bl[start]) start++;
  let endA = al.length, endB = bl.length;
  while (endA > start && endB > start && al[endA - 1] === bl[endB - 1]) { endA--; endB--; }
  
  const midA = al.slice(start, endA);
  const midB = bl.slice(start, endB);

  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i++) rows.push({ kind: "same", text: al[i] });

  // LCS table over the middle sections.
  const n = midA.length, m = midB.length;
  
  if (n === 0 && m === 0) {
      // Files were identical or only had common prefix/suffix
      for (let k = endA; k < al.length; k++) rows.push({ kind: "same", text: al[k] });
      return { diff: rows, isTooLarge: false };
  }

  // Handle cases where one middle section is empty but the other is not
  if (n === 0) {
      for (let j = 0; j < m; j++) rows.push({ kind: "add", text: midB[j] });
  } else if (m === 0) {
      for (let i = 0; i < n; i++) rows.push({ kind: "del", text: midA[i] });
  } else {
      // DP table size is (n+1) x (m+1)
      // Early exit if the diff would be too large
      if (n + m > MAX_DIFF_LINES) {
        return { diff: null, isTooLarge: true };
      }
      
      const dp = new Int32Array((n + 1) * (m + 1));
      
      // Fill DP table (bottom-up approach for easier traceback indexing later)
      for (let i = 0; i <= n; i++) {
        for (let j = 0; j <= m; j++) {
          if (i === 0 || j === 0) {
            dp[i * (m + 1) + j] = 0;
            continue;
          }
          
          const currentMatch = midA[i - 1] === midB[j - 1];
          
          if (currentMatch) {
            dp[i * (m + 1) + j] = dp[(i - 1) * (m + 1) + (j - 1)] + 1;
          } else {
            // Use Math.max of neighbors
            const up = dp[(i - 1) * (m + 1) + j];
            const left = dp[i * (m + 1) + (j - 1)];
            dp[i * (m + 1) + j] = Math.max(up, left);
          }
        }
      }
      
      // Traceback from (n, m)
      let i = n, j = m;
      const tracebackRows: DiffRow[] = [];

      while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && midA[i - 1] === midB[j - 1]) {
          // Match
          tracebackRows.push({ kind: "same", text: midA[i - 1] });
          i--; j--;
        } else if (i > 0 && (j === 0 || dp[(i - 1) * (m + 1) + j] >= dp[i * (m + 1) + (j - 1)])) {
          // Deletion (move up in midA) - Move up if score is greater or equal (tie-breaker favors deletion/up)
          tracebackRows.push({ kind: "del", text: midA[i - 1] });
          i--;
        } else if (j > 0) {
          // Addition (move left in midB)
          tracebackRows.push({ kind: "add", text: midB[j - 1] });
          j--;
        }
      }
      
      // Rows are generated in reverse order, so reverse them back
      tracebackRows.reverse();
      
      // Combine prefix, middle diff, and suffix
      rows.push(...tracebackRows);
  }

  for (let k = endA; k < al.length; k++) rows.push({ kind: "same", text: al[k] });

  if (rows.length > MAX_DIFF_LINES) {
    // Truncate to respect the maximum line limit if the diff exceeds it
    rows.length = MAX_DIFF_LINES;
    return { diff: rows, isTooLarge: true };
  }
  
  return { diff: rows, isTooLarge: false };
}

function getDiffSummary(result: DiffResult): { delCount: number; addCount: number; } {
    if (result.isTooLarge || !result.diff || !Array.isArray(result.diff)) {
        return { delCount: 0, addCount: 0 };
    }
    const del = result.diff.filter((r) => r.kind === "del").length;
    const add = result.diff.filter((r) => r.kind === "add").length;
    return { delCount: del, addCount: add };
}

export function AstDiffModal() {
  const inspectorFile = usePipelineStore((s) => s.inspectorFile);
  const setInspectorFile = usePipelineStore((s) => s.setInspectorFile);

  // ESC closes — same affordance as the other DOS panels.
  useEffect(() => {
    if (!inspectorFile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setInspectorFile(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inspectorFile, setInspectorFile]);

  const { diff, delCount, addCount, identical, isTooLarge } = useMemo(() => {
    if (!inspectorFile) {
      return { diff: null, delCount: 0, addCount: 0, identical: false, isTooLarge: false };
    }
    
    // Input validation guard for lineDiff
    if (typeof inspectorFile.original !== 'string' || typeof inspectorFile.evolved !== 'string') {
        return { diff: null, delCount: 0, addCount: 0, identical: false, isTooLarge: true };
    }

    const result = lineDiff(inspectorFile.original, inspectorFile.evolved);
    const isIdentical = inspectorFile.original === inspectorFile.evolved;
    
    let del = 0;
    let add = 0;

    if (result.diff) {
        const { delCount: delSummary, addCount: addSummary } = getDiffSummary(result);
        del = delSummary;
        add = addSummary;
    }

    return { 
        diff: result.diff, 
        delCount: del, 
        addCount: add, 
        identical: isIdentical, 
        isTooLarge: result.isTooLarge 
    };
  }, [inspectorFile]);

  if (!inspectorFile) return null;

  const { path, report } = inspectorFile;

  const getRowStyle = (row: DiffRow) => {
    switch (row.kind) {
      case "del":
        return {
          color: ERROR_COLOR,
          background: "rgba(255,68,68,0.06)",
        };
      case "add":
        return {
          color: GOOD_COLOR,
          background: "rgba(126,231,135,0.06)",
        };
      case "same":
      default:
        return {
          color: DIM_COLOR,
          background: "transparent",
        };
    }
  };

  return (
    <div
      role="dialog"
      aria-label={`AST diff — ${path}`}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.85)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1100,
        padding: "16px",
      }}
      onClick={() => setInspectorFile(null)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#000",
          border: `1px solid ${DIM_COLOR}`,
          color: PROMPT_COLOR,
          fontFamily: "'Courier New', 'Lucida Console', monospace",
          fontSize: "12px",
          lineHeight: 1.45,
          padding: "16px",
          maxWidth: "900px",
          width: "calc(100% - 32px)",
          maxHeight: "calc(100vh - 64px)",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        {/* Header */}
        <div
          style={{
            borderBottom: `1px solid ${DIM_COLOR}`,
            paddingBottom: "8px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <span style={{ fontWeight: "bold" }}>AST DIFF</span>
            <span style={{ color: DIM_COLOR, marginLeft: "8px", wordBreak: "break-all" }}>
              {path}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setInspectorFile(null)}
            aria-label="Close the AST diff viewer"
            style={{
              background: "#000",
              border: `1px solid ${DIM_COLOR}`,
              color: PROMPT_COLOR,
              fontFamily: "inherit",
              fontSize: "inherit",
              padding: "4px 10px",
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            [ CLOSE ]
          </button>
        </div>

        {/* Verdict strip from the gauntlet report */}
        <div style={{ color: DIM_COLOR, display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
          <span>
            status:{" "}
            <span style={{ color: report.status === "COMPLETED" ? GOOD_COLOR : WARN_COLOR }}>
              {report.status}
            </span>
          </span>
          <span>ast score: {report.astDiffResult?.astScore ?? report.astScore}</span>
          <span>
            tribunal:{" "}
            <span style={{ color: report.reviewVerdict?.consensus === "REJECTED" ? ERROR_COLOR : PROMPT_COLOR }}>
              {report.reviewVerdict?.consensus ?? report.consensus}
            </span>
          </span>
          <span>
            Δ lines:{" "}
            <span style={{ color: ERROR_COLOR }}>−{delCount}</span>
            {"/"}
            <span style={{ color: GOOD_COLOR }}>+{addCount}</span>
          </span>
        </div>

        {/* The diff body */}
        {identical ? (
          <div style={{ color: WARN_COLOR }}>
            zero-diff — the proposed code is identical to the original (the gauntlet counts this as saturation, not progress).
          </div>
        ) : isTooLarge ? (
          <div style={{ color: WARN_COLOR }}>
            file too large for inline diff (&gt;{MAX_DIFF_LINES} lines per side) — use the [ Download ] button or the report&apos;s original/evolved payloads.
          </div>
        ) : diff ? (
          <div
            className="loop-scroll"
            style={{
              maxHeight: "55vh",
              overflowY: "auto",
              border: `1px solid ${DIM_COLOR}`,
              background: "#000",
            }}
          >
            {diff.map((row, idx) => (
              <div
                key={idx}
                style={{
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                  padding: "0 8px",
                  ...getRowStyle(row),
                }}
              >
                {`${row.kind === "del" ? "−" : row.kind === "add" ? "+" : " "} ${row.text}`}
              </div>
            ))}
          </div>
        ) : (
            // Fallback for unexpected null diff when not identical and not too large
            <div style={{ color: ERROR_COLOR }}>
                Error calculating diff: inputs were valid strings but lineDiff returned null/no diff, yet the result was not marked identical or too large. Check lineDiff implementation integrity.
            </div>
        )}

        <div style={{ color: DIM_COLOR, fontSize: "11px" }}>
          − removed (original) · + added (proposed) · ESC or [ CLOSE ] to dismiss
        </div>
      </div>
    </div >
  );
}