import { NextResponse } from "next/server";
import { getHeartbeat } from "@/lib/public-heartbeat";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/public/loop-status — the latest pushed heartbeat + server-side
 * receipt age. Public read: the payload is curated, non-sensitive status.
 */
export async function GET() {
  const { payload, receivedAt } = getHeartbeat();
  const ageSeconds = receivedAt ? Math.round((Date.now() - receivedAt) / 1000) : null;
  return NextResponse.json({
    hasPayload: Boolean(payload),
    receivedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
    ageSeconds,
    payload,
  });
}
