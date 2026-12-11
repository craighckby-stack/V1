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
    if (!Number.isFinite(parsed) || parsed < 0) {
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
    since = parsed;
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

    // Added check: If seq > 0 but events is empty, state is inconsistent.
    if (seq > 0 && events.length === 0) {
        console.error("[api/oracle/events] State inconsistency: seq > 0 but events array is empty.");
        return NextResponse.json(
            { ok: false, events: [], seq: currentOracleSeq(), error: "Internal state inconsistency detected: sequence counter mismatch with event buffer" },
            { status: 500 },
        );
    }

    if (since === undefined) {
      // First poll — full snapshot.
      return NextResponse.json({ ok: true, events, seq });
    }

    // Cursor poll. The caller has seen `since` appends. Fresh appends
    // are (since+1 .. seq).
    
    const requestedCount = seq - since;
    
    if (requestedCount <= 0) {
        // No new events since the last poll
        return NextResponse.json({ ok: true, events: [], seq });
    }
    
    // We only need the last 'requestedCount' elements, capped by buffer size.
    const freshCount = Math.min(requestedCount, events.length);
    
    if (freshCount > 0) {
        // Slice the last 'freshCount' elements.
        const startIndex = events.length - freshCount;
        const fresh = events.slice(startIndex);
        
        return NextResponse.json({ ok: true, events: fresh, seq });
    }
    
    // If requestedCount > 0 but freshCount is 0, it implies a state inconsistency 
    // (e.g., seq > since but events.length < seq - since, which shouldn't happen 
    // if events reflects all seq items up to ring size). Return 200 OK with no events 
    // to prevent client polling loops on perceived errors.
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