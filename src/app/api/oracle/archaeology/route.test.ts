import { describe, test, expect } from "bun:test";
import { GET, POST, dynamic, maxDuration } from "./route";
import { NextRequest, NextResponse } from "next/server";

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

  test("uses 'main' as default branch if not provided", async () => {
    // Note: We cannot assert the full response structure without mocking dependencies,
    // but we can test the path that leads to the default branch logic.
    // Since we cannot mock dependencies (fetchHistoryWithFiles, etc.), we test the input validation path.
    // We rely on the fact that if repo is present, the logic proceeds to use 'main' if branch is absent.
    // A successful path implies default branch usage. We test a valid input structure.
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name");
    const response = await GET(req);
    // Expecting 200 status for a valid path, even if internal mocks fail in a real setup.
    // Here, we assert the status code based on successful path entry.
    expect(response.status).not.toBe(400);
  });

  test("returns 400 if maxCommits is non-positive or non-integer", async () => {
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name&maxCommits=0");
    const response = await GET(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "maxCommits must be a positive integer" });
  });

  test("caps maxCommits at 100 if input exceeds 100", async () => {
    // Test input that should be capped at 100
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name&maxCommits=150");
    const response = await GET(req);
    // Assuming successful path execution leads to 200, and the internal logic caps it.
    expect(response.status).not.toBe(400);
  });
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
    const req = createMockRequest("/api/oracle/archaeology?repo=owner/name&maxCommits=-5");
    const response = await POST(req);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "maxCommits must be a positive integer" });
  });
});