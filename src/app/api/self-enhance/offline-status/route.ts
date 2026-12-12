import { NextResponse } from "next/server";
import { workerFetch } from "@/lib/pipeline/autonomous/loop-worker-client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/self-enhance/offline-status — one-stop visibility route
 * (audit G, 2026-11-26): answers the question the extinction detector
 * and the operator both need answered in ONE call —
 *
 *   "Is the system DOWN, or is it OFFLINE-BUT-ALIVE?"
 *
 * During the 10-day endurance test the loop can enter OFFLINE mode
 * (net-status.ts: LLM/API unreachable → cycles idle, deterministic
 * SelfTasks still apply locally, pushes defer commit-only until the
 * probe recovers). That is NOT an extinction event — the process is
 * alive, the heartbeat flows, and the system self-recovers when the
 * network returns. But nothing surfaced that distinction: the
 * dashboard showed "0 cycles", the heartbeat-check workflow saw
 * staleness, and the operator had to SSH in and read dev.log to tell
 * the two apart.
 *
 * This route consolidates the three signals:
 *   1. SERVER liveness  — this route returning 200 at all (implicit)
 *   2. WORKER liveness  — the :3004 health probe (3s timeout, fast fail)
 *   3. NETWORK state    — the worker's net-status snapshot (the
 *      authoritative one: the loop's LLM calls and pushes happen in
 *      the worker process, so ITS offline tracker is the truth)
 *
 * Response `status` values:
 *   "online"         — everything healthy, network reachable
 *   "offline-alive"  — network down, process alive (NOT extinction)
 *   "stalled"        — worker unreachable (IS extinction — check the
 *                      watchdog / respawn, this is the alert case)
 *
 * Read-only, no DB, no LLM, no auth (the classification carries no
 * secrets — the lastError field is already truncated + scrubbed by
 * net-status.ts). Safe for the cron heartbeat and the dashboard to
 * poll on any cadence.
 */

interface WorkerStatusShape {
  running?: boolean;
  stats?: {
    cyclesCompleted?: number;
    lastEnhancementAt?: string | null;
  };
  net?: {
    offline?: boolean;
    since?: string | null;
    consecutiveFailures?: number;
    lastError?: string | null;
    lastSuccessAt?: string | null;
    nextProbeAt?: number | null;
    probeIntervalMs?: number;
    totalSuppressedPushFailures?: number;
  };
  mutationFrozen?: boolean;
}

interface StatusResponse {
  status: "online" | "offline-alive" | "stalled";
  serverAlive: boolean;
  workerAlive: boolean;
  loopRunning?: boolean;
  mutationFrozen?: boolean;
  net?: {
    since?: string | null;
    consecutiveFailures?: number;
    lastError?: string | null;
    lastSuccessAt?: string | null;
    nextProbeAt?: number | undefined;
    probeIntervalMs?: number | undefined;
    deferredPushFailures?: number;
  };
  detail: string;
  lastEnhancementAt?: string | null;
  checkedAt: string;
}

const getNetPayload = (net: WorkerStatusShape['net'] | undefined): Partial<StatusResponse['net']> => {
  if (!net) {
    return {
      since: null,
      consecutiveFailures: 0,
      lastError: null,
      lastSuccessAt: null,
      nextProbeAt: undefined,
      probeIntervalMs: undefined,
      deferredPushFailures: 0,
    };
  }
  return {
    since: net.since ?? null,
    consecutiveFailures: net.consecutiveFailures ?? 0,
    lastError: net.lastError ?? null,
    lastSuccessAt: net.lastSuccessAt ?? null,
    nextProbeAt: net.nextProbeAt ?? undefined,
    probeIntervalMs: net.probeIntervalMs ?? undefined,
    deferredPushFailures: net.totalSuppressedPushFailures ?? 0,
  };
};

const formatStatusResponse = (
  status: "online" | "offline-alive" | "stalled",
  serverAlive: boolean,
  workerAlive: boolean,
  data: WorkerStatusShape | null,
  detail: string,
  lastEnhancementAt: string | null
): StatusResponse => {
  const checkedAt = new Date().toISOString();
  const baseResponse: Partial<StatusResponse> = {
    status,
    serverAlive,
    workerAlive,
    detail,
    lastEnhancementAt,
    checkedAt,
  };

  if (status === "stalled") {
    return {
      ...baseResponse,
      loopRunning: false,
      mutationFrozen: false,
      net: undefined,
    } as StatusResponse;
  }

  const running = data?.running === true;
  const mutationFrozen = data?.mutationFrozen === true;
  const net = data?.net;

  const netPayload = getNetPayload(net);

  if (status === "online") {
    // For 'online', ensure lastSuccessAt is explicitly set from data if available, though getNetPayload handles null/undefined
    // We rely on getNetPayload for consistency.
    return {
      ...baseResponse,
      loopRunning: running,
      mutationFrozen: mutationFrozen,
      net: netPayload as StatusResponse['net'],
    } as StatusResponse;
  }

  // status === "offline-alive"
  return {
    ...baseResponse,
    loopRunning: running,
    mutationFrozen: mutationFrozen,
    net: netPayload as StatusResponse['net'],
  } as StatusResponse;
};

export async function GET() {
  try {
    // 3s timeout: this route's whole value is a FAST honest answer —
    // a wedged worker must not turn the visibility route into a 5s
    // hang on every poll. `workerFetch` returns null on timeout →
    // "stalled" (the honest classification).
    const r = await workerFetch<WorkerStatusShape>("/status", { timeoutMs: 3000 });

    if (!r || !r.ok || !r.data) {
      return NextResponse.json(
        formatStatusResponse(
          "stalled",
          true,
          false,
          null,
          "loop worker unreachable on :3004 — the dev-watchdog or instrumentation respawn owns recovery; if this persists, the extinction alert is REAL",
          null
        ),
        { status: 200 } // 200 on purpose: the ROUTE works; the status field carries the truth
      );
    }

    const data = r.data;
    const net = data.net;
    const offline = net?.offline === true;
    const lastEnhancementAt = data.stats?.lastEnhancementAt ?? null;

    if (offline) {
      return NextResponse.json(
        formatStatusResponse(
          "offline-alive",
          true,
          true,
          data,
          "network unreachable — loop is in OFFLINE mode (cycles idle, commits held locally, pushes ride the next recovery). NOT an extinction event: the process is alive and will self-recover when the probe succeeds.",
          lastEnhancementAt
        ),
        { status: 200 }
      );
    }

    return NextResponse.json(
      formatStatusResponse(
        "online",
        true,
        true,
        data,
        "all systems nominal and network reachable.",
        lastEnhancementAt
      ),
      { status: 200 }
    );
  } catch (err) {
    // audit 2026-12-10: the raw err.message used to ride to the client in
    // the health payload. Log server-side, keep the honest "stalled" shape.
    console.error("[api/self-enhance/offline-status]", err);
    return NextResponse.json(
      formatStatusResponse(
        "stalled",
        true,
        false,
        null,
        "offline-status check failed — see server log",
        null
      ),
      { status: 200 }
    );
  }
}