"use client";

import { useEffect, useState } from "react";

/**
 * /live — public read-only mirror of the sandbox loop (2027-01-02).
 *
 * The deployed site has no worker, so this page does NOT probe :3004.
 * It renders whatever the sandbox pushes to /api/public/loop-heartbeat
 * and says plainly how fresh the data is. Styled to match the terminal
 * dashboard, but deliberately minimal.
 */

interface HeartbeatResponse {
  hasPayload: boolean;
  receivedAt: string | null;
  ageSeconds: number | null;
  payload: {
    pushedAt: string;
    worker: { ok: boolean; running: boolean; continuous: boolean; pid: number };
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
        if (alive) setErr("status fetch failed");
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
        padding: "24px 16px",
        fontSize: 14,
        lineHeight: 1.6,
      }}
    >
      <h1 style={{ fontSize: 22, margin: "0 0 4px", color: "#fff" }}>LOOP — live mirror</h1>
      <p style={{ margin: "0 0 16px", color: "#737373" }}>
        pushed from the dev sandbox — the deployed site cannot host the worker itself
      </p>

      {err && <p style={{ color: RED }}>status fetch failed — retrying…</p>}
      {!data && !err && <p style={{ color: "#737373" }}>loading…</p>}
      {data && !p && (
        <p style={{ color: AMBER }}>
          no heartbeat received yet — the sandbox pusher has not run (or the sink is not
          configured on this deployment).
        </p>
      )}

      {p && (
        <>
          <div
            style={{
              border: `1px solid ${fresh ? GREEN : RED}`,
              padding: "10px 14px",
              marginBottom: 16,
              display: "inline-block",
            }}
          >
            {fresh ? (
              <span style={{ color: GREEN }}>
                LIVE — heartbeat {age}s old (received {data?.receivedAt})
              </span>
            ) : (
              <span style={{ color: RED }}>
                STALE — last heartbeat {age != null && age > 3600
                  ? `${Math.round(age / 3600)}h`
                  : `${Math.round((age ?? 0) / 60)}m`} ago — sandbox may be down
              </span>
            )}
          </div>

          <section style={{ marginBottom: 16 }}>
            <div>
              worker:{" "}
              <span style={{ color: workerUp ? GREEN : RED }}>
                {workerUp ? `RUNNING (pid ${p.worker.pid}, continuous)` : "DOWN"}
              </span>
            </div>
            <div>
              loop phase: <span style={{ color: "#fff" }}>{p.autonomous.livePhase}</span> · mode{" "}
              {p.autonomous.mode} · target {p.autonomous.targetRepo}
            </div>
            <div>
              cycles completed: {p.selfEnhance.cyclesCompleted} · enhancements:{" "}
              {p.selfEnhance.totalEnhanced} · pushes: {p.selfEnhance.totalPushed} · scans:{" "}
              {p.selfEnhance.totalScanned}
            </div>
            <div style={{ color: "#737373" }}>
              last enhancement: {p.selfEnhance.lastEnhancementAt ?? "—"} · last run:{" "}
              {p.autonomous.lastRunTime ?? "—"}
            </div>
          </section>

          <section>
            <div style={{ color: "#737373", marginBottom: 6 }}>recent loop log</div>
            <div style={{ border: "1px solid #262626", padding: "8px 12px", maxWidth: 720 }}>
              {(p.logs ?? []).slice(-8).map((l, i) => (
                <div key={i} style={{ color: l.type === "error" ? RED : "#a3a3a3" }}>
                  [{l.timestamp}] {l.message}
                </div>
              ))}
              {(p.logs ?? []).length === 0 && <div style={{ color: "#525252" }}>no log lines pushed</div>}
            </div>
          </section>
        </>
      )}
    </main>
  );
}
