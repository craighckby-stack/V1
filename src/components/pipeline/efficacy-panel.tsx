"use client";

/**
 * Efficacy Panel — the operator-facing surface of Phase 0 (Learning
 * Efficacy Milestone baseline). Renders the read-only telemetry from
 * GET /api/self-enhance/efficacy:
 *
 *   1. ATTEMPT AVAILABILITY — what share of cycles could even get a
 *      proposal out (a starved pipeline makes every rate below a small
 *      survivor sample — surfaced FIRST, not footnoted).
 *   2. DOES MEMORY HELP? — pass rate with injected lessons vs without.
 *      Observational, not randomized — the caveat is rendered in the
 *      panel, not hidden.
 *   3. DO SCARS PREVENT REPEATS? — repeat-failure rate + per-failureType
 *      breakdown.
 *   4. DO ADOPTIONS SURVIVE? — 7-day survival via sha-chain rollback
 *      detection.
 *   5. LESSON POPULATION — active/pruned/revoked, help rate, median
 *      score (WHY the arms look the way they do).
 *
 * Polls every 10s while open (read-only endpoint, no side effects).
 * Style: terminal aesthetic matching self-model-panel.
 */

import { useEffect, useState } from "react";

const PROMPT_COLOR = "#e0e0e0";
const DIM_COLOR = "#777777";
const ACCENT_COLOR = "#88cc88";
const WARN_COLOR = "#ffaa33";
const ERROR_COLOR = "#ff4444";
const GOOD_COLOR = "#66ddaa";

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

// ── Payload types (mirror EfficacyTelemetry in efficacy-telemetry.ts) ──

interface EfficacyArm {
  attempts: number;
  passed: number;
  failed: number;
  passRate: number | null;
  excludedNonAttempts: number;
}

interface LessonArmSplit {
  memory: EfficacyArm;
  noMemory: EfficacyArm;
  caveat: string;
  recent30d: { memory: EfficacyArm; noMemory: EfficacyArm };
}

interface RepeatFailure {
  failures: number;
  repeats: number;
  repeatRate: number | null;
  byType: Array<{
    failureType: string;
    failures: number;
    repeats: number;
    repeatRate: number | null;
  }>;
}

interface AdoptionSurvival {
  matured: number;
  rolledBack: number;
  survivalRate: number | null;
  medianDaysToRollback: number | null;
  immature: number;
}

interface LessonPopulation {
  total: number;
  active: number;
  pruned: number;
  revoked: number;
  injected: number;
  helped: number;
  hindered: number;
  outcomeHelpRate: number | null;
  medianActiveScore: number | null;
  medianActiveLapseCount: number | null;
}

interface ClassSurvivalCell {
  fileClass: string;
  attempts: number;
  passed: number;
  adoptionRate: number;
  logOddsVsBaseline: number;
  deferred: boolean;
}

interface FailureModeCluster {
  id: string;
  mode: string;
  label: string;
  scars: number;
  distinctFiles: number;
  totalAttempts: number;
  chronicFile: string | null;
  chronicFileAttempts: number;
}

interface SurvivalWeights {
  classes: ClassSurvivalCell[];
  globalBaseline: { attempts: number; passed: number; adoptionRate: number | null };
  verdictsSpan: { rows: number; resolvable: number; from: string | null; to: string | null };
  failureModes: FailureModeCluster[];
  scarDedup: { activeScars: number; distinctModes: number; failureTypeCount: number };
  generatedAt: string;
}

interface EfficacyTelemetryPayload {
  ok: boolean;
  reason?: string;
  corpusRows: number;
  windowSpan: { from: string; to: string; days: number };
  attemptAvailability: {
    resolvableAttempts: number;
    starvedAttempts: number;
    starvationShare: number | null;
    byOutcome: Array<{ outcome: string; count: number }>;
  };
  lessonSplit: LessonArmSplit;
  repeatFailure: RepeatFailure;
  survival: AdoptionSurvival;
  survivalWeights: SurvivalWeights;
  lessonPopulation: LessonPopulation;
  passRateContext: {
    overallPassRate: number | null;
    trend: string | null;
  };
  generatedAt: string;
  diagnostic?: string; // new field for hidden failure diagnostics
}

interface Props {
  open: boolean;
  onClose: () => void;
}

function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined) return "n/a";
  return `${(v * 100).toFixed(digits)}%`;
}

function num(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined) return "n/a";
  return v.toFixed(digits);
}

/** Rate color: green above 0.5, accent 0.3–0.5, warn below 0.3 — but
 *  DIM when the sample is too small to mean anything. */
function rateColor(rate: number | null, sample: number, minSample = 10): string {
  if (rate === null || sample < minSample) return DIM_COLOR;
  if (rate >= 0.5) return GOOD_COLOR;
  if (rate >= 0.3) return ACCENT_COLOR;
  return WARN_COLOR;
}

export function EfficacyPanel({ open, onClose }: Props) {
  const [data, setData] = useState<EfficacyTelemetryPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let inFlight = false;

    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch("/api/self-enhance/efficacy");
        if (!active) return;
        if (!res.ok) {
          setError(`HTTP ${res.status}`);
          return;
        }
        const payload = (await res.json()) as EfficacyTelemetryPayload;
        if (active) {
          setData(payload);
          setError(payload.ok ? null : payload.reason ?? "telemetry unavailable");
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "network error");
      } finally {
        inFlight = false;
      }
    }

    poll();
    const id = setInterval(poll, 10_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [open]);

  // ESC closes (also handled globally in page.tsx — local for safety).
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [open, onClose]);

  if (!open) return null;

  const avail = data?.attemptAvailability;
  const split = data?.lessonSplit;
  const repeat = data?.repeatFailure;
  const survival = data?.survival;
  const sw = data?.survivalWeights;
  const pop = data?.lessonPopulation;
  const ctx = data?.passRateContext;

  const starvationShare = avail?.starvationShare ?? null;
  const starvedColor =
    starvationShare === null
      ? DIM_COLOR
      : starvationShare > 0.5
        ? ERROR_COLOR
        : starvationShare > 0.2
          ? WARN_COLOR
          : GOOD_COLOR;

  const helpRate = pop?.outcomeHelpRate ?? null;
  const helpRateColor =
    helpRate === null
      ? DIM_COLOR
      : helpRate < 0.4
        ? ERROR_COLOR
        : helpRate < 0.5
          ? WARN_COLOR
          : GOOD_COLOR;

  const repeatColor =
    repeat?.repeatRate === null || repeat === undefined
      ? DIM_COLOR
      : (repeat.repeatRate ?? 0) > 0.5
        ? ERROR_COLOR
        : (repeat.repeatRate ?? 0) > 0.25
          ? WARN_COLOR
          : GOOD_COLOR;

  const survivalColor =
    survival?.survivalRate === null || survival === undefined
      ? DIM_COLOR
      : (survival.survivalRate ?? 0) >= 0.7
        ? GOOD_COLOR
        : (survival.survivalRate ?? 0) >= 0.5
          ? WARN_COLOR
          : ERROR_COLOR;

  return (
    <div
      role="dialog"
      aria-label="Learning efficacy panel — does accumulated experience measurably help"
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
            <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>EFFICACY</span>
            <span style={{ color: DIM_COLOR, marginLeft: "8px" }}>
              — does accumulated experience measurably help? (Phase 0 baseline)
            </span>
          </div>
          <button type="button" onClick={onClose} style={btnStyle} aria-label="Close efficacy panel">
            [ESC]
          </button>
        </div>

        {error && <div style={{ color: ERROR_COLOR, marginBottom: "8px" }}>error: {error}</div>}

        {!data ? (
          <div style={{ color: DIM_COLOR }}>loading telemetry…</div>
        ) : !data.ok ? (
          <div style={{ color: WARN_COLOR }}>
            {data.reason ?? "telemetry unavailable — tables unreadable"}
          </div>
        ) : (
          <>
            {/* Window honesty line */}
            <div style={{ color: DIM_COLOR, marginBottom: "12px", fontSize: "11px" }}>
              corpus window: {data.corpusRows} rows over {num(data.windowSpan.days, 1)}d
              {" "}(retention-capped — all rates are window-local, never lifetime claims)
              {ctx?.overallPassRate !== null && ctx?.overallPassRate !== undefined && (
                <> · overall pass rate <span style={{ color: rateColor(ctx.overallPassRate, 100) }}>{pct(ctx.overallPassRate)}</span> (trend: {ctx.trend ?? "n/a"})</>
              )}
            </div>

            {/* 0. ATTEMPT AVAILABILITY — the starvation headline */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                0. ATTEMPT AVAILABILITY — could the loop even propose? (gates interpretation of everything below)
              </div>
              <div>
                resolvable attempts:{" "}
                <span style={{ color: PROMPT_COLOR, fontWeight: "bold" }}>{avail?.resolvableAttempts ?? 0}</span>
                {"  "}· starved (llm-unavailable/deferred):{" "}
                <span style={{ color: starvedColor, fontWeight: "bold" }}>
                  {avail?.starvedAttempts ?? 0} ({pct(starvationShare)})
                </span>
              </div>
              <div style={{ color: DIM_COLOR, fontSize: "11px", marginTop: "4px" }}>
                {avail && (starvationShare ?? 0) > 0.5
                  ? "WARNING — the window is dominated by starved cycles (LLM chain outages). Every rate below is computed on a tiny survivor sample."
                  : "starvation inside tolerance — resolvable attempts dominate the window."}
              </div>
              {avail && avail.byOutcome.length > 0 && (
                <div style={{ marginTop: "6px", fontSize: "11px", color: DIM_COLOR }}>
                  {avail.byOutcome
                    .slice(0, 7)
                    .map((o) => `${o.outcome}:${o.count}`)
                    .join("  ·  ")}
                </div>
              )}
            </div>

            {/* 1. DOES MEMORY HELP? */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                1. DOES MEMORY HELP? — pass rate with injected lessons vs without
              </div>
              {split && (
                <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
                  <div>
                    <span style={{ color: ACCENT_COLOR }}>with lessons</span>{" "}
                    <span style={{ color: rateColor(split.memory.passRate, split.memory.attempts), fontWeight: "bold" }}>
                      {pct(split.memory.passRate)}
                    </span>{" "}
                    <span style={{ color: DIM_COLOR }}>
                      ({split.memory.passed}/{split.memory.attempts})
                    </span>
                  </div>
                  <div>
                    <span style={{ color: ACCENT_COLOR }}>without lessons</span>{" "}
                    <span style={{ color: rateColor(split.noMemory.passRate, split.noMemory.attempts), fontWeight: "bold" }}>
                      {pct(split.noMemory.passRate)}
                    </span>{" "}
                    <span style={{ color: DIM_COLOR }}>
                      ({split.noMemory.passed}/{split.noMemory.attempts})
                    </span>
                  </div>
                </div>
              )}
              <div style={{ color: DIM_COLOR, fontSize: "11px", marginTop: "4px" }}>
                caveat: observational, not randomized — arms co-vary with codebase regime and gate versions.{" "}
                {split && split.noMemory.attempts === 0
                  ? "NO no-memory arm in this window — the split is currently unanswerable (every resolvable attempt had lessons on board)."
                  : "the Phase 3 parity A/B is the controlled version of this comparison."}
              </div>
            </div>

            {/* 2. DO SCARS PREVENT REPEATS? */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                2. DO SCARS PREVENT REPEATS? — failures on files that had a prior scar available
              </div>
              <div>
                repeat-failure rate:{" "}
                <span style={{ color: repeatColor, fontWeight: "bold" }}>{pct(repeat?.repeatRate ?? null)}</span>{" "}
                <span style={{ color: DIM_COLOR }}>
                  ({repeat?.repeats ?? 0} repeats / {repeat?.failures ?? 0} failures)
                </span>
              </div>
              {repeat && repeat.byType.length > 0 && (
                <div style={{ marginTop: "6px", fontSize: "11px" }}>
                  {repeat.byType.map((t) => (
                    <div key={t.failureType} style={{ display: "flex", gap: "8px" }}>
                      <span style={{ color: PROMPT_COLOR, minWidth: "180px" }}>{t.failureType}</span>
                      <span style={{ color: DIM_COLOR }}>
                        {t.repeats}/{t.failures} repeat ({pct(t.repeatRate)})
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {repeat && repeat.failures < 10 && (
                <div style={{ color: DIM_COLOR, fontSize: "11px", marginTop: "4px" }}>
                  sample too small to interpret — needs more resolvable attempts.
                </div>
              )}
            </div>

            {/* 3. DO ADOPTIONS SURVIVE? */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                3. DO ADOPTIONS SURVIVE? — 7-day survival via sha-chain rollback detection
              </div>
              <div>
                survival rate:{" "}
                <span style={{ color: survivalColor, fontWeight: "bold" }}>
                  {survival?.survivalRate === null || survival?.survivalRate === undefined
                    ? "n/a"
                    : pct(survival.survivalRate)}
                </span>{" "}
                <span style={{ color: DIM_COLOR }}>
                  ({survival ? (survival.matured - survival.rolledBack) : 0}/{survival?.matured ?? 0} matured survived)
                </span>
              </div>
              <div style={{ color: DIM_COLOR, fontSize: "11px", marginTop: "4px" }}>
                {survival && survival.matured === 0
                  ? `no adoptions have matured past 7d yet (${survival.immature} immature — too young to judge). Survival becomes measurable as the corpus ages.`
                  : `rolled back: ${survival?.rolledBack ?? 0} · median days-to-rollback: ${
                      survival?.medianDaysToRollback === null || survival?.medianDaysToRollback === undefined
                        ? "n/a"
                        : num(survival.medianDaysToRollback, 1)
                    } · immature: ${survival?.immature ?? 0}`}
              </div>
            </div>

            {/* 4. SURVIVAL WEIGHTS — the Phase 1 MaxEnt proxy */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                4. SURVIVAL WEIGHTS — where work survives + what actually kills it (Phase 1: lifetime verdicts, not the starved window)
              </div>
              {sw && sw.verdictsSpan.resolvable > 0 ? (
                <>
                  <div style={{ marginBottom: "6px" }}>
                    <span style={{ color: DIM_COLOR }}>class adoption (lifetime, {sw.verdictsSpan.resolvable} verdicts): </span>
                    {sw.classes.filter((c) => !c.deferred).map((c) => (
                      <span key={c.fileClass} style={{ marginRight: "10px" }}>
                        <span style={{ color: PROMPT_COLOR }}>{c.fileClass}</span>{" "}
                        <span
                          style={{
                            color: c.logOddsVsBaseline > 0.15 ? GOOD_COLOR : c.logOddsVsBaseline < -0.15 ? WARN_COLOR : ACCENT_COLOR,
                            fontWeight: "bold",
                          }}
                        >
                          {pct(c.adoptionRate, 0)}
                        </span>
                        <span style={{ color: DIM_COLOR }}> ({c.passed}/{c.attempts})</span>
                      </span>
                    ))}
                  </div>
                  {sw.scarDedup.activeScars > 0 && (
                    <div style={{ marginBottom: "6px" }}>
                      <span style={{ color: DIM_COLOR }}>failure dedup: </span>
                      <span style={{ color: PROMPT_COLOR }}>
                        {sw.scarDedup.activeScars} active scars → {sw.scarDedup.distinctModes} real root causes
                      </span>
                      <span style={{ color: DIM_COLOR }}> ({sw.scarDedup.failureTypeCount} coarse failureTypes compressed)</span>
                    </div>
                  )}
                  {sw.failureModes.slice(0, 6).map((m) => (
                    <div key={m.id} style={{ fontSize: "11px", display: "flex", gap: "8px" }}>
                      <span style={{ color: PROMPT_COLOR, minWidth: "260px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {m.label}
                      </span>
                      <span style={{ color: DIM_COLOR }}>
                        {m.scars} scars / {m.distinctFiles} files / {m.totalAttempts} repeat-attempts
                        {m.chronicFile && m.chronicFileAttempts >= 10 ? ` — chronic: ${m.chronicFile.split("/").pop()} (${m.chronicFileAttempts})` : ""}
                      </span>
                    </div>
                  ))}
                </>
              ) : (
                <div style={{ color: DIM_COLOR }}>no lifetime verdict data — the ProvenanceEvent layer is empty.</div>
              )}
            </div>

            {/* 5. LESSON POPULATION */}
            <div style={{ marginBottom: "12px", padding: "8px", border: `1px solid ${DIM_COLOR}` }}>
              <div style={{ color: DIM_COLOR, marginBottom: "6px" }}>
                5. LESSON POPULATION — why the arms look the way they do
              </div>
              {pop && (
                <>
                  <div>
                    active: <span style={{ color: pop.active < 3 ? WARN_COLOR : GOOD_COLOR, fontWeight: "bold" }}>{pop.active}</span>
                    {"  "}· pruned: <span style={{ color: DIM_COLOR }}>{pop.pruned}</span>
                    {"  "}· revoked: <span style={{ color: DIM_COLOR }}>{pop.revoked}</span>
                    {"  "}· total: <span style={{ color: DIM_COLOR }}>{pop.total}</span>
                  </div>
                  <div>
                    lifetime outcome help rate:{" "}
                    <span style={{ color: helpRateColor, fontWeight: "bold" }}>{pct(helpRate)}</span>{" "}
                    <span style={{ color: DIM_COLOR }}>
                      (helped {pop.helped.toLocaleString()} vs hindered {pop.hindered.toLocaleString()} of{" "}
                      {pop.injected.toLocaleString()} injections)
                    </span>
                  </div>
                  <div>
                    median active score:{" "}
                    <span style={{ color: rateColor(pop.medianActiveScore, pop.active) }}>{num(pop.medianActiveScore)}</span>
                    {"  "}· median active lapse count: <span style={{ color: DIM_COLOR }}>{num(pop.medianActiveLapseCount, 0)}</span>
                  </div>
                  {pop.active < 3 && (
                    <div style={{ color: WARN_COLOR, fontSize: "11px", marginTop: "4px" }}>
                      population collapse — under 3 active lessons means most attempts run with little or no memory.
                      The prune threshold vs the actual score distribution is the Phase 2 target.
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Interpretation footer — the honest one-line read */}
            <div style={{ color: DIM_COLOR, fontSize: "11px", borderTop: `1px solid ${DIM_COLOR}`, paddingTop: "8px" }}>
              generated {new Date(data.generatedAt).toLocaleString()} · read-only telemetry (no loop behavior changed) ·
              baseline for the Phase 3 parity A/B (memory-on vs memory-off by cycle parity)
            </div>
          </>
        )}
      </div>
    </div>
  );
}
