/**
 * Per-route cooldown guard (concept: Commit-puller repo's
 * RATE_LIMIT_COOLDOWNS middleware + Harvester's cooldown-timers-anywhere).
 *
 * A tiny in-memory route-level cooldown that prevents the trigger
 * endpoints (self-enhance/trigger, autonomous/trigger) from being
 * fired twice in quick succession. The loop runtime already guards
 * against re-entry (status === "running" check), but a SECOND request
 * that arrives while the first is still compiling the route handler
 * can slip through before the runtime flips to "running" — this guard
 * catches it at the HTTP layer with a clear 429 + Retry-After, instead
 * of letting both requests race into the runtime.
 *
 * State is module-level (process-wide), keyed by route path. Each
 * entry holds the cooldown duration + the last-fired epoch ms. The
 * guard is OPT-IN: a route calls assertRouteCooldown(path, minIntervalMs)
 * and gets back { ok, retryAfterMs } — ok:false means reject with 429.
 *
 * Not a full rate-limiter (no sliding window, no per-IP) — the loop is
 * a single-operator tool, not a public API. This is specifically the
 * "you just clicked the button, wait for the cycle to start before
 * clicking again" guard.
 */

interface RouteCooldownEntry {
  intervalMs: number;
  lastFired: number;
}

// globalThis slot (audit 2026-12-04): a module-level Map is PER-MODULE-
// INSTANCE under Turbopack dev — every route boundary gets a fresh Map
// after a hot-swap, silently resetting every cooldown and letting the
// double-trigger this guard exists to prevent right back through. One
// object per PROCESS via globalThis (same pattern as loop-worker-client).
const routeCooldowns: Map<string, RouteCooldownEntry> = (() => {
  const g = globalThis as unknown as { __routeCooldowns?: Map<string, RouteCooldownEntry> };
  if (!g.__routeCooldowns) g.__routeCooldowns = new Map<string, RouteCooldownEntry>();
  return g.__routeCooldowns;
})();

/** Check + arm a route cooldown. Returns ok:true if the caller may
 *  proceed (and arms the cooldown for minIntervalMs); ok:false with
 *  retryAfterMs if the route is still cooling (caller should 429).
 *
 *  Usage in a route:
 *    const cd = assertRouteCooldown("/api/self-enhance/trigger", 5000);
 *    if (!cd.ok) return NextResponse.json({error: ...}, {status: 429, headers: {...}});
 */
export function assertRouteCooldown(
  route: string,
  minIntervalMs: number
): { ok: boolean; retryAfterMs: number } {
  if (minIntervalMs <= 0) {
    throw new Error(`Invalid minIntervalMs provided for route ${route}: must be a positive number.`);
  }

  const now = Date.now();
  const entry = routeCooldowns.get(route);

  if (entry && entry.intervalMs === minIntervalMs) {
    const elapsed = now - entry.lastFired;
    if (elapsed < minIntervalMs) {
      const remainingMs = minIntervalMs - elapsed;
      // Calculate retryAfterMs in seconds, ensuring at least 1 if remainingMs > 0
      return { ok: false, retryAfterMs: Math.ceil(Math.max(1, remainingMs / 1000)) };
    }
    // Cooldown expired, update time and allow proceed
    entry.lastFired = now;
    return { ok: true, retryAfterMs: 0 };
  }

  // No existing entry or interval mismatch, set new entry and allow proceed
  routeCooldowns.set(route, { intervalMs: minIntervalMs, lastFired: now });
  return { ok: true, retryAfterMs: 0 };
}

/** Clear the cooldown state for a specific route. Useful for testing
 *  or emergency recovery when a route gets stuck in cooldown.
 */
export function clearRouteCooldown(route: string): void {
  routeCooldowns.delete(route);
}

/** Get the current cooldown status for a route. Returns null if no
 *  cooldown is active, otherwise returns the remaining cooldown time
 *  in milliseconds and the configured interval.
 */
export function getRouteCooldownStatus(route: string): 
  { remainingMs: number; intervalMs: number } | null {
  if (!route) {
    // Input validation: route must be provided to check status
    return null;
  }
  const entry = routeCooldowns.get(route);
  if (!entry) return null;
  
  const now = Date.now();
  const elapsed = now - entry.lastFired;
  const remainingMs = Math.max(0, entry.intervalMs - elapsed);
  
  return { remainingMs, intervalMs: entry.intervalMs };
}