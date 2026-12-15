import { describe, test, expect } from "bun:test";
import { GET, POST, dynamic, maxDuration } from "./route";
import { parseMaxCommitsParam } from "@/lib/pipeline/oracle/commit-archaeology";
import { NextRequest } from "next/server";

/**
 * Test contract (operator, 2026-12-15):
 *
 * The handler-level tests pin VALIDATION only, and every request carries an
 * explicit x-github-token HEADER — the explicit-token path short-circuits
 * resolveToken BEFORE the stored-target DB read and before any fetch, so the
 * tests are deterministic (no DB state, no network). Handler tests WITHOUT
 * the header were removed: since the audit-3 token-binding change, a
 * non-configured repo without a token is correctly rejected 400 BEFORE
 * maxCommits validation (the old "uses 'main' as default branch" /
 * "caps maxCommits at 100" handler tests predate that gate, and their
 * success paths would proceed into a LIVE GitHub fetch for a fake repo).
 * The maxCommits parse/cap contract itself is pinned directly against
 * parseMaxCommitsParam — the shared helper the handlers call.
 */

// ≥20 chars: passes resolveToken's explicit-token length gate. Dummy —
// never sent anywhere, because these tests never reach fetchHistoryWithFiles.
const EXPLICIT_TOKEN = "x-github-token-dummy-0123456789abcdef";

describe("route constants", () => {
  test("dynamic constant must be 'force-dynamic'", () => {
    expect(dynamic).toBe("force-dynamic");
  });
  test("maxDuration constant must be 60", () => {
    expect(maxDuration).toBe(60);
  });
});

describe("GET endpoint behavior", () => {
  // Mock NextRequest structure for testing route handlers
  const createMockRequest = (
    url: string,
    headers: Record<string, string> = {},
    searchParams: Record<string, string> = {}
  ): NextRequest => {
    const nextUrl = new URL(`http://localhost${url}`);
    Object.keys(searchParams).forEach(key => {
      nextUrl.searchParams.set(key, searchParams[key]);
    });
    return {
      nextUrl,
      headers: new Headers(headers),
    } as unknown as NextRequest;
  };

  test("returns 400 if 'repo' query param is missing", async () => {
    const req = createMockRequest("/api/oracle/archaeology");
    const response = await GET(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "repo query param required (owner/name)" });
  });

  test("returns 400 if maxCommits is non-positive or non-integer", async () => {
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name&maxCommits=0", {
      "x-github-token": EXPLICIT_TOKEN,
    });
    const response = await GET(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "maxCommits must be a positive integer" });
  });

  // NOTE (audit-3 token-binding gate, not handler-tested): a tokenless
  // request for a repo other than the configured target is rejected 400
  // BEFORE maxCommits validation (resolveToken → getStoredTarget). That
  // gate is deliberately NOT pinned here — without an explicit ≥20-char
  // token the handler reads the PRODUCTION push-target DB row, so the
  // assertion would depend on operator state (and with no target
  // configured it would proceed into a live GitHub fetch). The gate's
  // contract lives in the route docblock above resolveToken; the
  // deterministic surface (validation with an explicit token, which
  // short-circuits before the DB read) is what this file pins.
});

describe("POST endpoint behavior", () => {
  // Mock NextRequest structure for testing route handlers
  const createMockRequest = (
    url: string,
    headers: Record<string, string> = {},
    searchParams: Record<string, string> = {}
  ): NextRequest => {
    const nextUrl = new URL(`http://localhost${url}`);
    Object.keys(searchParams).forEach(key => {
      nextUrl.searchParams.set(key, searchParams[key]);
    });
    return {
      nextUrl,
      headers: new Headers(headers),
    } as unknown as NextRequest;
  };

  test("returns 400 if 'repo' query param is missing", async () => {
    const req = createMockRequest("/api/oracle/archaeology");
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "repo query param required (owner/name)" });
  });

  test("returns 400 if maxCommits is non-positive or non-integer", async () => {
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name&maxCommits=-5", {
      "x-github-token": EXPLICIT_TOKEN,
    });
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "maxCommits must be a positive integer" });
  });
});

describe("parseMaxCommitsParam (shared handler helper)", () => {
  test("defaults to 30 when the param is absent or empty", () => {
    expect(parseMaxCommitsParam(null)).toEqual({ maxCommits: 30, error: null });
    expect(parseMaxCommitsParam("")).toEqual({ maxCommits: 30, error: null });
  });

  test("caps at 100 (input exceeding 100 is clamped, not rejected)", () => {
    // The old handler-level "caps maxCommits at 100" test drove the fetch
    // path with a live GitHub call for a fake repo — replaced by this
    // direct pin of the cap contract.
    expect(parseMaxCommitsParam("150")).toEqual({ maxCommits: 100, error: null });
    expect(parseMaxCommitsParam("101")).toEqual({ maxCommits: 100, error: null });
  });

  test("rejects zero, negative, and non-numeric values", () => {
    expect(parseMaxCommitsParam("0")!.error).toBe("maxCommits must be a positive integer");
    expect(parseMaxCommitsParam("-5")!.error).toBe("maxCommits must be a positive integer");
    expect(parseMaxCommitsParam("abc")!.error).toBe("maxCommits must be a positive integer");
  });

  test("passes ordinary values through unchanged", () => {
    expect(parseMaxCommitsParam("1")).toEqual({ maxCommits: 1, error: null });
    expect(parseMaxCommitsParam("30")).toEqual({ maxCommits: 30, error: null });
    expect(parseMaxCommitsParam("100")).toEqual({ maxCommits: 100, error: null });
  });
});
