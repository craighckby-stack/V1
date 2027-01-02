import { NextResponse } from "next/server";
import { getHeartbeat } from "@/lib/public-heartbeat";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/public/loop-status — the latest pushed heartbeat + server-side
 * receipt age. Public read: the payload is curated, non-sensitive status.
 *
 * CORS (2027-01-02): `Access-Control-Allow-Origin: *` is deliberate — this
 * endpoint is the data source for the public live console, including the
 * standalone "Helper Evolution" artifact page, which renders from a
 * different origin. The payload is curated status only (no tokens, no
 * keys, no code), and the mutating POST sibling stays token-gated.
 */
export async function GET() {
  const { payload, receivedAt } = getHeartbeat();
  const ageSeconds = receivedAt ? Math.round((Date.now() - receivedAt) / 1000) : null;
  return NextResponse.json(
    {
      hasPayload: Boolean(payload),
      receivedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
      ageSeconds,
      payload,
    },
    {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    }
  );
}
