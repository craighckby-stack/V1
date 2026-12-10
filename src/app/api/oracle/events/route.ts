import { NextResponse } from "next/server";
import { readOracleEvents, currentOracleSeq } from "@/lib/pipeline/oracle/oracle-events";
// Boot the scheduler on first events poll too (idempotent) — the events
// poll starts as soon as the page loads, so evaluation begins early.
// import "@/lib/pipeline/oracle/oracle-scheduler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/oracle/events
 *
 * Returns the oracle's in-memory event ring buffer (prophecies made,
 * verdicts rendered, scheduler activity) — the display feed that the
 * unified console stream polls so background oracle activity surfaces
 * live, the same way loop logs do.
 *
 * Query params:
 *   since — sequence cursor (total appends the caller has already
 *   seen). When provided, only events appended after that cursor are
 *   returned. Omit on the first poll to snapshot the whole buffer.
 *
 * Response: { ok, events: OracleEvent[], seq }
 *   `seq` is the total-append high-water mark — pass it back as `since`
 *   on the next poll to receive only fresh events.
 *
 * Ring semantics: the buffer retains the most recent 200 appends. If
 * the caller was idle so long that older fresh events were evicted,
 * they're simply gone (the ring is a display buffer, not a record —
 * the Prophecy table is the record). The caller's timestamp|message
 * dedup makes any overlap harmless.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sinceParam = url.searchParams.get("since");
  let since: number | undefined;

  if (sinceParam !== null) {
    const parsed = parseInt(sinceParam, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      since = parsed;
    } else {
      return NextResponse.json(
        { 
          ok: false, 
          events: [], 
          seq: currentOracleSeq(), 
          error: "Invalid 'since' parameter: must be a non-negative number" 
        },
        { status: 400 }
      );
    }
  }

  try {
    const { events, seq } = readOracleEvents();

    if (!Array.isArray(events) || typeof seq !== 'number' || seq < 0) {
        // Guard against corrupted state from readOracleEvents
        console.error("[api/oracle/events] readOracleEvents returned invalid structure:", { events, seq });
        return NextResponse.json(
            { ok: false, events: [], seq: currentOracleSeq(), error: "Internal state inconsistency detected" },
            { status: 500 },
        );
    }

    if (since === undefined) {
      // First poll — full snapshot.
      return NextResponse.json({ ok: true, events, seq });
    }

    // Cursor poll. The caller has seen `since` appends. Fresh appends
    // are (since+1 .. seq).
    
    // Since 'events' is a ring buffer holding the *last* min(seq, 200) appends,
    // we need to find the index corresponding to 'since' within this buffer.
    // If seq <= 200, the buffer contains all events up to seq.
    // If seq > 200, the buffer contains events from seq-200+1 to seq.
    
    // The number of events we are looking for is seq - since.
    const requestedCount = seq - since;
    
    // We can only return up to the number of events currently in the buffer.
    const freshCount = Math.min(requestedCount, events.length);
    
    if (freshCount > 0) {
        // In a ring buffer implementation where the array holds the *most recent* items,
        // the newest items are at the end. We need the last 'freshCount' items, 
        // provided that the oldest item we need (at index events.length - freshCount) 
        // is actually newer than or equal to the 'since' cursor.
        
        // Given the ring buffer retains the last 200, if requestedCount > 200, 
        // we only get the last 200, which is fine per ring semantics.
        
        // We slice the last 'freshCount' elements.
        const startIndex = events.length - freshCount;
        const fresh = events.slice(startIndex);
        
        // Sanity check: Ensure the oldest event returned (fresh[0]) is at least after 'since'.
        // This relies on the underlying readOracleEvents ensuring the array is ordered 
        // chronologically (oldest in buffer first, newest last).
        // If the buffer is guaranteed to only contain events >= (seq - 200), and since < seq - 200, 
        // then freshCount will be limited by events.length (200), and the slice is correct.
        
        return NextResponse.json({ ok: true, events: fresh, seq });
    }
    
    // No new events since the last poll
    return NextResponse.json({ ok: true, events: [], seq });

  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/oracle/events] Error reading oracle events:", err);
    return NextResponse.json(
      { ok: false, events: [], seq: currentOracleSeq(), error: "Internal server error while accessing oracle state" },
      { status: 500 },
    );
  }
}