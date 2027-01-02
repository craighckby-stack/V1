import { NextResponse } from "next/server";
import {
  saveHeartbeat,
  getHeartbeat,
  MAX_HEARTBEAT_BYTES,
  type LoopHeartbeat,
} from "@/lib/public-heartbeat";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/public/loop-heartbeat — the sandbox loop pushes its live status
 * here so the deployed snapshot site can show a real loop on /live.
 *
 * AUTH: middleware exempts this path ONLY with a valid x-heartbeat-token
 * (same bridge pattern as /api/oracle/events/ingest); this route
 * re-validates the token itself — defense in depth is unchanged.
 * Payload is curated status (never tokens, keys, or code) and hard-capped
 * in size. Overwrite-only: the newest heartbeat replaces the old one.
 */
export async function POST(req: Request) {
  const expected = process.env.LOOP_HEARTBEAT_TOKEN;
  if (!expected) {
    return NextResponse.json(
      { error: "heartbeat sink not configured (LOOP_HEARTBEAT_TOKEN unset)" },
      { status: 503 }
    );
  }
  const provided = req.headers.get("x-heartbeat-token") ?? "";
  if (provided !== expected) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const raw = await req.text();
  if (raw.length > MAX_HEARTBEAT_BYTES) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }

  let body: LoopHeartbeat;
  try {
    body = JSON.parse(raw) as LoopHeartbeat;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  if (!body || typeof body.pushedAt !== "string" || !body.worker || !body.selfEnhance) {
    return NextResponse.json({ error: "missing required fields" }, { status: 400 });
  }

  saveHeartbeat(body);
  return NextResponse.json({ ok: true, receivedAt: new Date().toISOString() });
}

/** GET: small diagnostics view of the sink (no payload — use loop-status). */
export async function GET() {
  const { payload, receivedAt } = getHeartbeat();
  return NextResponse.json({
    configured: Boolean(process.env.LOOP_HEARTBEAT_TOKEN),
    hasPayload: Boolean(payload),
    receivedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
  });
}
