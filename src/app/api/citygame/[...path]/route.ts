/**
 * /api/citygame/[...path] — proxy to the SkyMetropolis game backend
 * (mini-services/city-game, port 3015).
 *
 * The built game bundle is served as static assets from public/citygame/
 * (loaded by the dashboard's CITY-GAME overlay iframe). The game's client
 * prefixes every backend call with /api/citygame so those calls land here
 * and are forwarded to the game server — which hosts the AI mayor LLM
 * chain (/api/llm/*) and the rules mutation loop (/loop/*).
 */
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const GAME_PORT = 3015;
const GAME_BASE = `http://127.0.0.1:${GAME_PORT}`;

async function proxy(
  req: NextRequest,
  segments: string[]
): Promise<NextResponse> {
  if (!segments || segments.length === 0) {
    return NextResponse.json(
      { error: "No path segments provided" },
      { status: 400 }
    );
  }

  const incoming = new URL(req.url);
  const targetUrl = `${GAME_BASE}/${segments.join("/")}${incoming.search}`;

  let body: string | undefined = undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    // Read body only if necessary, but await it before fetch if method requires it
    body = await req.text();
  }

  try {
    const headers = new Headers();
    const ct = req.headers.get("content-type");
    if (ct) headers.set("content-type", ct);

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(5000), // 5 second timeout
    });

    const resHeaders = new Headers();
    const upstreamCt = upstream.headers.get("content-type");
    if (upstreamCt) resHeaders.set("content-type", upstreamCt);
    resHeaders.set("cache-control", "no-store");

    // Read text only after checking status, to correctly handle non-2xx responses
    const text = await upstream.text();
    return new NextResponse(text, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return NextResponse.json(
        {
          error: "City-game backend request timed out",
        },
        { status: 504 }
      );
    }

    return NextResponse.json(
      {
        error:
          "City-game backend unreachable (is mini-services/city-game running on port 3015?).",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 502 }
    );
  }
}

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await ctx.params;
  return proxy(req, path);
}

export async function HEAD(
  req: NextRequest,
  ctx: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await ctx.params;
  return proxy(req, path);
}