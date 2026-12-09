/**
 * Client-side JSON response reader for the pipeline UI's multi-fetch flows
 * (auto-runner pick → gauntlet → finish, manual-runner's operator steps).
 *
 * WHY THIS EXISTS (operator bug report, 2026-11-28: "Auto Pipeline Run
 * doesn't work — Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON")
 * ─────────────────────────────────────────────────────────────────────────
 * An auto run is a 3-fetch choreography over several minutes. On a 3.9GB
 * no-swap box, the autonomous loop's per-cycle `bun test` children spike
 * ~1.3GB; an in-flight gauntlet run overlapping such a cycle got the whole
 * dev tier OOM-killed and respawned mid-request (dmesg 05:20:52 + 05:23:22
 * 2026-11-28). The browser's next fetch then received the proxy layer's
 * HTML error page instead of JSON, and the bare `res.json()` surfaced the
 * useless "Unexpected token '<'" SyntaxError.
 *
 * This helper translates that failure mode into an honest, actionable
 * message: which phase died, what actually came back, and what to do.
 */

export async function readJsonOrThrow<T>(res: Response, phase: string): Promise<T> {
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    const ct = res.headers.get("content-type") ?? "";
    throw new Error(
      `${phase}: server sent a non-JSON response (HTTP ${res.status}` +
        `${ct ? `, ${ct.split(";")[0]}` : ""}) — the dev server was most likely ` +
        "restarted or memory-killed (OOM) mid-run. Give it a few seconds and retry."
    );
  }
  return data as T;
}

/** Audit 2026-12-09: the silent twin of readJsonOrThrow for handlers that
 *  render their own error UI (panels, console commands). Returns the parsed
 *  body, or null on a non-JSON body — callers show an honest
 *  "HTTP <status>, try again" message instead of a parser exception. */
export async function readJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
