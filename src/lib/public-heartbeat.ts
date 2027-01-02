/**
 * Public heartbeat store (2027-01-02, operator-approved option 3).
 *
 * WHY: the deployed site (helper-evolution-cdx3.zai-ai.site) is a standalone
 * snapshot with no loop worker, so its dashboard shows the WORKER DOWN
 * placeholder forever. The live loop runs in the dev sandbox, which the
 * operator often cannot open (mobile chat UI). This module lets the sandbox
 * PUSH its live loop status here, so the public /live page shows the real
 * loop instead of the placeholder.
 *
 * DESIGN: module-level singleton + best-effort file persistence. No DB, no
 * auth beyond the shared token, payload is CURATED status only (never
 * tokens/keys/code). The hosted process may recycle — the file softens cold
 * starts; `receivedAt` tells the viewer how fresh any snapshot is.
 */

/** Cap: a heartbeat larger than this is rejected before parsing. */
export const MAX_HEARTBEAT_BYTES = 24 * 1024;

export interface LoopHeartbeat {
  /** Pusher-side UTC timestamp (ISO). */
  pushedAt: string;
  worker: { ok: boolean; running: boolean; continuous: boolean; pid: number };
  /** Operator state chips (2027-01-02): mutation freeze + unrestricted-files.
   *  Optional — heartbeats pushed before this field existed lack it. */
  flags?: { freeze: boolean; unrestricted: boolean };
  /** Curated subset of /api/autonomous/status. */
  autonomous: {
    status: string;
    livePhase: string;
    mode: string;
    targetRepo: string;
    branch: string;
    totalRuns: number;
    lastRunTime: string | null;
  };
  /** Curated subset of /api/self-enhance/status. */
  selfEnhance: {
    running: boolean;
    totalScanned: number;
    totalEnhanced: number;
    totalPushed: number;
    cyclesCompleted: number;
    lastEnhancementAt: string | null;
  };
  /** Last few loop log lines (already non-sensitive UI chatter). */
  logs: { timestamp: string; message: string; type: string }[];
}

interface Store {
  payload: LoopHeartbeat | null;
  /** Server-side receipt time — the source of truth for staleness. */
  receivedAt: number;
}

// globalThis pin: route modules can be re-instantiated per compile in dev;
// the store must survive that (same pattern as the supervisor's guards).
const g = globalThis as typeof globalThis & { __publicHeartbeat?: Store };
const store: Store = (g.__publicHeartbeat ??= { payload: null, receivedAt: 0 });

/** Best-effort persistence target — next to the server cwd. */
const STORE_FILE = join(process.cwd(), "loop-heartbeat-store.json");

import { join } from "path";
import { readFileSync, writeFileSync } from "fs";

// Cold start: try to rehydrate from the last persisted snapshot (fail-soft —
// a missing/stale file just means "no data yet").
try {
  const raw = JSON.parse(readFileSync(STORE_FILE, "utf-8")) as {
    payload: LoopHeartbeat;
    receivedAt: number;
  };
  if (raw?.payload && typeof raw.receivedAt === "number") {
    store.payload = raw.payload;
    store.receivedAt = raw.receivedAt;
  }
} catch {
  /* first boot or unreadable file — start empty */
}

export function saveHeartbeat(payload: LoopHeartbeat): void {
  store.payload = payload;
  store.receivedAt = Date.now();
  try {
    writeFileSync(
      STORE_FILE,
      JSON.stringify({ payload, receivedAt: store.receivedAt })
    );
  } catch {
    /* read-only fs or disk hiccup — in-memory copy still serves */
  }
}

export function getHeartbeat(): { payload: LoopHeartbeat | null; receivedAt: number } {
  return { payload: store.payload, receivedAt: store.receivedAt };
}
