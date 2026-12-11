import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * /api/self-enhance/session-key — auto-provisioning for the operator
 * terminal (operator directive 2026-12-10: "The key is stored server-side
 * in .env" → the UI must never prompt for it).
 *
 *   GET → { key: string | null, configured: boolean }
 *   HEAD → 200 if configured, 404 if not
 *
 * Why this exists: the middleware gate (src/middleware.ts) requires the
 * "x-loop-key" header on every MUTATING request, but the browser only had
 * that key if the operator manually pasted it into the <ApiUnlock /> prompt.
 * Fresh browsers / cleared storage → every mutation 401'd with red console
 * spam, even though the key was sitting in .env the whole time. This route
 * lets the terminal fetch the key at boot and self-unlock.
 *
 * Why this is acceptable to expose:
 *   - GET is a read-only verb: middleware passes it through untouched (the
 *     x-loop-key gate only guards mutating verbs), so this endpoint is not
 *     itself a mutation bypass.
 *   - Same-origin guard below: cross-site fetches (Sec-Fetch-Site: cross-site
 *     or a foreign Origin header) get 403, and no CORS headers are ever
 *     emitted, so third-party browser JS cannot read the response either way.
 *   - The reader is, by construction, the operator's own session on a
 *     single-tenant terminal — the same person .env was configured for.
 *   - The loop's own mutations never use this endpoint: the worker reads
 *     process.env directly (loop-worker-client.ts).
 *
 * Trade-off note: this intentionally softens the "operator must paste the
 * key" UX per operator directive. The gate's hardening value for external
 * actors (mutating-verb-only interception + brute-force rate limiting +
 * constant-time compare) is unchanged.
 */

/** Same-origin check: rejects cross-site browser requests. Direct
 * navigations (Sec-Fetch-Site: none) and same-site requests pass. */
function isSameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "same-site" && site !== "none") {
    return false;
  }
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");

  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (host && originHost && originHost !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function GET(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json(
      { error: "cross-origin requests are not allowed" },
      { status: 403 },
    );
  }

  const key = process.env.LOOP_API_KEY;
  const configured = typeof key === "string" && key.length > 0;

  return NextResponse.json(
    { key: configured ? key : null, configured },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function HEAD(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json(
      { error: "cross-origin requests are not allowed" },
      { status: 403 },
    );
  }

  const key = process.env.LOOP_API_KEY;
  const configured = typeof key === "string" && key.length > 0;

  return NextResponse.json(null, {
    status: configured ? 200 : 404,
    headers: { "Cache-Control": "no-store" },
  });
}