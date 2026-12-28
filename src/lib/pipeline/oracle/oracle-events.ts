/**
 * Oracle Events — a globalThis-guarded in-memory ring buffer of oracle
 * lifecycle events (prophecy made, prophecy judged, scheduler runs).
 *
 * Why this exists: the oracle runs partially in the background (the
 * scheduler auto-evaluates due prophecies; the self-enhance loop
 * auto-generates one prophecy per completed cycle). Background events
 * need to surface in the unified console stream — the system narrating
 * its own predictions — the same way the loop's own logs do.
 *
 * Design constraints that shaped this module:
 *
 *   1. DEV-SAFE: Next.js dev mode recompiles modules and can create a
 *      new module instance per compile. A bare module-level buffer
 *      would silently reset (or worse, multiple instances would each
 *      hold part of the history). The globalThis guard — the same
 *      pattern as the Prisma client singleton in src/lib/db.ts —
 *      ensures exactly ONE buffer per Node process, no matter how
 *      many times the module is re-instantiated.
 *
   2. BOUNDED: a fixed-size ring (200 entries). Old events are
 *      dropped. This is a *display* buffer, not a record — the DB
 *      (Prophecy rows) is the record. Nothing is lost that matters.
 *
   3. DEDUP-FRIENDLY: each event carries a unique key (timestamp +
 *      sequence). The page.tsx poller uses the same dedup approach it
 *      uses for loop logs: once a key is seen, it's never re-added.
 *
 *   4. NO PERSISTENCE: events survive within a server process's
 *      lifetime only. A restart clears them — acceptable, because the
 *      prophecies themselves live in the DB and re-appear via the
 *      /api/oracle/prophecies poll.
 *
 * The buffer is intentionally dumb: append, read, clear. No filtering,
 * no aggregation — the UI and the terminal commands shape the display.
 */

/** One oracle lifecycle event. Shape mirrors the loop's LogEntry so
 *  the console stream can render both through the same path. */
export interface OracleEvent {
  /** ISO timestamp — the display key. */
  timestamp: string;
  /** Human-readable message, one line, terminal-friendly. */
  message: string;
  /** Event classification — maps to the console stream's logType. */
  type: "info" | "success" | "warn" | "error";
  /** Which oracle stage produced it: generator | evaluator | scheduler |
   *  auto-adjudicator (the deterministic self-prophecy judge from
   *  oracle-auto.ts, audit 7). */
  source: "generator" | "evaluator" | "scheduler" | "auto-adjudicator";
}

const MAX_EVENTS = 200;

/** The shared buffer state, stored on globalThis so dev-mode module
 *  re-instantiation can't reset or duplicate it. */
interface OracleEventState {
  buffer: OracleEvent[];
  /** Monotonic sequence — makes dedup keys collision-proof even when
   *  two events share a millisecond timestamp. */
  seq: number;
  /** Last time the buffer was read — the events route uses this to
   *  offer a cheap `since` cursor. */
  lastReadAt: number;
}

const g = globalThis as unknown as { __oracleEvents?: OracleEventState };

function state(): OracleEventState {
  if (!g.__oracleEvents) {
    g.__oracleEvents = { buffer: [], seq: 0, lastReadAt: Date.now() };
  }
  return g.__oracleEvents;
}

function isValidSource(source: string): source is OracleEvent["source"] {
  const validSources: OracleEvent["source"][] = ["generator", "evaluator", "scheduler", "auto-adjudicator"];
  return validSources.includes(source as OracleEvent["source"]);
}

function isValidType(type: string): type is OracleEvent["type"] {
  const validTypes: OracleEvent["type"][] = ["info", "success", "warn", "error"];
  return validTypes.includes(type as OracleEvent["type"]);
}

function sendEventToServer(event: OracleEvent): void {
  const token = process.env.LOOP_WORKER_TOKEN;
  if (!token) {
    if (!bridgeTokenWarnedOnce) {
      bridgeTokenWarnedOnce = true;
      console.warn(
        "[oracle-events] LOOP_WORKER_TOKEN is unset — worker→server event bridge is DISABLED. " +
        "Set LOOP_WORKER_TOKEN in .env (same value on dev server and worker) to restore."
      );
    }
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);

  const serverUrl = process.env.LOOP_SERVER_URL;
  if (!serverUrl) {
    console.error(`[oracle-events] LOOP_SERVER_URL is unset. Cannot send event to server (source: ${event.source}, type: ${event.type}).`);
    clearTimeout(timeoutId);
    return;
  }

  fetch(
    `${serverUrl}/api/oracle/events/ingest`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-loop-worker-token": token,
      },
      body: JSON.stringify(event),
      signal: controller.signal,
    }
  )
  .then((res) => {
    clearTimeout(timeoutId);
    if (!res.ok && !bridgeDropWarnedOnce) {
      bridgeDropWarnedOnce = true;
      console.warn(
        `[oracle-events] worker→server event bridge is DROPPING events: ingest responded HTTP ${res.status} ` +
        `(source: ${event.source}, type: ${event.type}). Check LOOP_WORKER_TOKEN on both server and worker — a mismatch fails closed at the ingest route.`
      );
    }
  })
  .catch((error) => {
    clearTimeout(timeoutId);
    console.error(`Failed to send oracle event to server (source: ${event.source}, type: ${event.type}, message: "${event.message}"):`, error);
  });
}

/** Evict old events from the buffer to maintain MAX_EVENTS size. */
function evictOldEvents(buffer: OracleEvent[], maxEvents: number): void {
  while (buffer.length > maxEvents) {
    buffer.shift();
  }
}

/** Append an event. Old entries are evicted beyond MAX_EVENTS.
 *  Truncates messages to 300 chars — the console stream is a terminal,
 *  not a document; long claims get clipped with an ellipsis. */
export function emitOracleEvent(
  message: string,
  type: OracleEvent["type"] = "info",
  source: OracleEvent["source"] = "scheduler",
): OracleEvent {
  if (typeof message !== "string" || message.length === 0) {
    throw new TypeError("Oracle event message must be a non-empty string.");
  }

  if (!isValidSource(source)) {
    throw new TypeError(`Invalid event source: ${source}. Must be one of: generator, evaluator, scheduler, auto-adjudicator`);
  }

  if (!isValidType(type)) {
    throw new TypeError(`Invalid event type: ${type}. Must be one of: info, success, warn, error`);
  }

  const s = state();
  const trimmed =
    message.length > 300 ? `${message.slice(0, 299)}…` : message;
  const event: OracleEvent = {
    timestamp: new Date().toISOString(),
    message: trimmed,
    type,
    source,
  };
  
  s.buffer.push(event);
  evictOldEvents(s.buffer, MAX_EVENTS);
  s.seq += 1;

  // ── WORKER BRIDGE (loop worker split) ────────────────────────────────
  // Since the self-enhance loop moved to mini-services/loop-worker, the
  // oracle events it generates (auto-prophecy after a cycle, self-prophecy
  // adjudication) are emitted in the WORKER process — whose ring buffer
  // nobody reads. The display ring lives in the Next.js server (the
  // console stream polls /api/oracle/events there). In the worker, dual-
  // write each event to the server's ingest endpoint so the console keeps
  // ONE ring and ONE sequence space. Fire-and-forget: a slow or down
  // server must never block or throw inside the loop's oracle paths.
  //
  // SHARED TOKEN (LOOP_WORKER_TOKEN): the ingest route fails CLOSED when
  // the token is unset (a source-readable default was deliberately removed
  // — see ingest/route.ts). Do NOT fall back to a hard-coded default here:
  // in any environment where .env doesn't carry the real token, posting
  // the stale default just earns a 401 per event (the worker's oracle
  // stream silently disappears from the UI while dev.log floods with
  // 401s). Instead: no token → no POST + ONE local warning per process.
  // A correct .env (LOOP_WORKER_TOKEN on both server and worker) restores
  // the bridge.
  if (process.env.LOOP_WORKER === "1") {
    sendEventToServer(event);
  }

  return event;
}

/** One-shot guard so the missing-TOKEN warning fires once per process
 *  rather than on every emitted event (the bridge is hot on every oracle
 *  event; a per-event warning would be its own noise flood). */
let bridgeTokenWarnedOnce = false;

/** One-shot guard for the non-OK-response warning (wrong token, server
 *  down-with-500, etc.). Same noise-flood rationale as above. */
let bridgeDropWarnedOnce = false;

/** Read events, optionally only those after a given sequence number.
 *  Returns the events and the current high-water sequence — the caller
 *  passes it back on the next poll to get only fresh events. */
export function readOracleEvents(afterSeq?: number): {
  events: OracleEvent[];
  seq: number;
} {
  const s = state();
  const currentSeq = s.seq;
  const bufferLength = s.buffer.length;

  // Validate afterSeq parameter
  if (afterSeq !== undefined && (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0)) {
    throw new TypeError("afterSeq must be a non-negative integer");
  }

  if (afterSeq !== undefined && afterSeq >= currentSeq) {
    // No new events since the last check.
    return { events: [], seq: currentSeq };
  }

  if (afterSeq === undefined) {
    // Read all events if no sequence is provided
    s.lastReadAt = Date.now();
    return { events: s.buffer, seq: currentSeq };
  }

  // Calculate start index when afterSeq is provided
  // The oldest sequence in the buffer is currentSeq - bufferLength + 1
  const oldestSeq = currentSeq - bufferLength + 1;
  
  // We want the first event whose sequence is > afterSeq, i.e., sequence >= afterSeq + 1.
  // Index = (Target Sequence - Oldest Sequence)
  // Target Sequence is afterSeq + 1.
  const startIndex = Math.max(0, Math.min(bufferLength, (afterSeq + 1) - oldestSeq));
  
  // If startIndex equals bufferLength, it means no events match the criteria (e.g., afterSeq was just before the oldest event, or afterSeq was too high but < currentSeq).
  if (startIndex >= bufferLength) {
      return { events: [], seq: currentSeq };
  }

  const events = s.buffer.slice(startIndex);

  // Update lastReadAt only when events are successfully retrieved based on sequence
  s.lastReadAt = Date.now();
  
  return {
    events,
    seq: currentSeq,
  };
}

/** Current sequence — lets a first-time caller snapshot "now" and only
 *  receive events appended after its subscription started. */
export function currentOracleSeq(): number {
  return state().seq;
}

/** Get the current number of events in the buffer. */
export function getOracleEventCount(): number {
    return state().buffer.length;
}

/** Clear (used by tests / manual reset via the terminal). */
export function clearOracleEvents(): void {
  const s = state();
  s.buffer = [];
  // seq keeps counting — never resets — so old dedup keys stay dead.
  // Resetting bridgeTokenWarnedOnce here is necessary for proper test isolation.
  bridgeTokenWarnedOnce = false;
  bridgeDropWarnedOnce = false;
}

/** Get diagnostic stats about the buffer state without consuming events. */
export function getOracleEventStats(): {
  count: number;
  oldestSeq?: number;
  newestSeq?: number;
  lastReadAt?: number;
} {
  const s = state();
  const count = s.buffer.length;
  
  if (count === 0) {
    return {
      count: 0,
      lastReadAt: s.lastReadAt,
    };
  }
  
  return {
    count,
    oldestSeq: s.seq - count + 1,
    newestSeq: s.seq,
    lastReadAt: s.lastReadAt,
  };
}

/** Safely inspect events without consuming them (useful for diagnostics). */
export function peekOracleEvents(limit?: number): OracleEvent[] {
  const s = state();
  const buffer = s.buffer;
  
  if (limit === undefined || limit <= 0) {
    return buffer;
  }
  
  const startIdx = Math.max(0, buffer.length - limit);
  return buffer.slice(startIdx);
}