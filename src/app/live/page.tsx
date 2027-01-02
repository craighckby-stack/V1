"use client";

import { useEffect, useState } from "react";

/**
 * /live — public read-only live console for the sandbox loop.
 *
 * HISTORY: the deployed site has no worker, so this site's own dashboard
 * shows the WORKER DOWN placeholder forever — that confused the operator,
 * who kept opening the static "Helper Evolution" chat artifact instead
 * (also a snapshot replica, also permanently WORKER DOWN). This page is
 * the finished replacement: it renders what the sandbox ACTUALLY pushes
 * to /api/public/loop-heartbeat every 5 minutes and labels the data's age
 * honestly. It cannot control the loop — it is a window, not the system.
 */

interface HeartbeatResponse {
  hasPayload: boolean;
  receivedAt: string | null;
  ageSeconds: number | null;
  payload: {
    pushedAt: string;
    worker: { ok: boolean; running: boolean; continuous: boolean; pid: number };
    flags?: { freeze: boolean; unrestricted: boolean };
    autonomous: {
      status: string;
      livePhase: string;
      mode: string;
      targetRepo: string;
      branch: string;
      totalRuns: number;
      lastRunTime: string | null;
    };
    selfEnhance: {
      running: boolean;
      totalScanned: number;
      totalEnhanced: number;
      totalPushed: number;
      cyclesCompleted: number;
      lastEnhancementAt: string | null;
    };
    logs: { timestamp: string; message: string; type: string }[];
  } | null;
}

const GREEN = "#22c55e";
const RED = "#ef4444";
const AMBER = "#f59e0b";
const DIM = "#737373";
const LINE = "#262626";

function Chip({ label, tone }: { label: string; tone: "green" | "red" | "amber" | "dim" }) {
  const color = tone === "green" ? GREEN : tone === "red" ? RED : tone === "amber" ? AMBER : DIM;
  return (
    <span
      style={{
        border: `1px solid ${color}`,
        color,
        padding: "2px 8px",
        marginRight: 8,
        fontSize: 12,
        display: "inline-block",
        marginBottom: 4,
      }}
    >
      {label}
    </span>
  );
}

function ageLabel(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

export default function LivePage() {
  const [data, setData] = useState<HeartbeatResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/public/loop-status", { cache: "no-store" });
        const json = (await res.json()) as HeartbeatResponse;
        if (alive) {
          setData(json);
          setErr(null);
        }
      } catch {
        if (alive) setErr("status fetch failed — retrying");
      }
    };
    poll();
    const t = setInterval(poll, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const p = data?.payload ?? null;
  const age = data?.ageSeconds ?? null;
  // Fresh = received within 15 minutes (push cadence is 5 min).
  const fresh = age !== null && age < 900;
  const workerUp = Boolean(p?.worker.ok && p.worker.running);

  return (
    <main
      style={{
        minHeight: "100vh",
        background: "#0a0a0a",
        color: "#d4d4d4",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        padding: "20px 14px 40px",
        fontSize: 14,
        lineHeight: 1.6,
      }}
    >
      <h1 style={{ fontSize: 24, margin: "0 0 2px", color: "#fff" }}>
        LOOP <span style={{ color: GREEN }}>·</span> live console
      </h1>
      <p style={{ margin: "0 0 14px", color: DIM, fontSize: 12 }}>
        read-only window into the dev-sandbox loop · pushed heartbeat · NOT the control surface
      </p>

      {err && <p style={{ color: RED }}>status fetch failed — retrying…</p>}
      {!data && !err && <p style={{ color: DIM }}>loading…</p>}
      {data && !p && (
        <p style={{ color: AMBER }}>
          no heartbeat received yet — the sandbox pusher has not run (or the sink is not configured
          on this deployment).
        </p>
      )}

      {p && (
        <>
          {/* freshness */}
          <div
            style={{
              border: `1px solid ${fresh ? GREEN : RED}`,
              padding: "8px 12px",
              marginBottom: 14,
              display: "inline-block",
              fontSize: 13,
            }}
          >
            {fresh ? (
              <span style={{ color: GREEN }}>
                LIVE — heartbeat {ageLabel(age)} old (received {data?.receivedAt})
              </span>
            ) : (
              <span style={{ color: RED }}>
                STALE — last heartbeat {ageLabel(age)} ago — sandbox likely down or recycled
              </span>
            )}
          </div>

          {/* chips */}
          <div style={{ marginBottom: 12 }}>
            {workerUp ? (
              <Chip label={`worker RUNNING (pid ${p.worker.pid})`} tone="green" />
            ) : (
              <Chip label="sandbox worker DOWN" tone="red" />
            )}
            <Chip label={p.autonomous.livePhase} tone={p.autonomous.status === "running" ? "green" : "amber"} />
            <Chip label={`mode ${p.autonomous.mode}`} tone="dim" />
            {p.flags?.freeze ? <Chip label="FROZEN" tone="amber" /> : null}
            {p.flags?.unrestricted ? <Chip label="UNRESTRICTED" tone="amber" /> : null}
          </div>

          {/* counters */}
          <section style={{ marginBottom: 14 }}>
            <div>
              cycles completed: <span style={{ color: "#fff" }}>{p.selfEnhance.cyclesCompleted}</span> ·
              enhancements: <span style={{ color: GREEN }}>{p.selfEnhance.totalEnhanced}</span> · pushes:{" "}
              {p.selfEnhance.totalPushed} · scans: {p.selfEnhance.totalScanned}
            </div>
            <div style={{ color: DIM }}>
              target {p.autonomous.targetRepo}:{p.autonomous.branch} · total autonomous runs{" "}
              {p.autonomous.totalRuns}
            </div>
            <div style={{ color: DIM }}>
              last enhancement: {p.selfEnhance.lastEnhancementAt ?? "—"} · last run:{" "}
              {p.autonomous.lastRunTime ?? "—"} · pushed: {p.pushedAt}
            </div>
          </section>

          {/* log stream */}
          <section style={{ marginBottom: 14 }}>
            <div style={{ color: DIM, marginBottom: 6 }}>recent loop log (last {Math.min((p.logs ?? []).length, 10)})</div>
            <div style={{ border: `1px solid ${LINE}`, padding: "8px 12px", maxWidth: 760, overflowWrap: "anywhere" }}>
              {Array.isArray(p.logs) && p.logs.length > 0 ? (
                p.logs.slice(-10).map((l, i) => (
                  <div key={i} style={{ color: l.type === "error" ? RED : l.type === "success" ? GREEN : "#a3a3a3" }}>
                    [{l.timestamp}] {l.message}
                  </div>
                ))
              ) : (
                <div style={{ color: "#525252" }}>no log lines pushed</div>
              )}
            </div>
          </section>

          {/* honesty footer */}
          <p style={{ color: DIM, fontSize: 12, maxWidth: 760, marginTop: 18 }}>
            WHY the other page says WORKER DOWN: this deployed site cannot host the loop worker — it
            has no bun runtime and no sandbox. The worker runs in the dev sandbox and pushes its
            status here every 5 minutes. This page mirrors that status; it never fakes a DOWN or a
            RUNNING. The full control surface (START/STOP, freeze, gates) lives in the sandbox
            dashboard, not here.
          </p>
        </>
      )}
    </main>
  );
}