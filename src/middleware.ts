import { NextRequest, NextResponse } from "next/server";

/**
 * API-key gate for mutating routes (audit: "zero auth on 56 API routes" —
 * anyone could POST to chat-task/apply, push, push-target, duress/purge…).
 *
 * Scope:
 *   - Matcher: /api/:path* ONLY. Pages, assets, and _next internals never
 *     touch this middleware.
 *   - Only POST/PUT/PATCH/DELETE are gated. GET/HEAD/OPTIONS pass through
 *     untouched so the UI's polling and health checks keep working.
 *
 * Auth:
 *   - process.env.LOOP_API_KEY must equal the request header "x-loop-key".
 *     Missing/wrong key → 401 with a message pointing the operator at the
 *     UI unlock panel (page.tsx patches fetch to attach the key from
 *     localStorage and listens for these 401s — see
 *     src/components/pipeline/api-unlock.tsx).
 *   - FAIL-CLOSED (operator hardening 2026-11-23, reviewer Priority 1):
 *     if LOOP_API_KEY is unset/empty, every mutating request is REJECTED
 *     with 503. The old fail-open ("keeps the system bootable") left all
 *     mutating routes unprotected whenever the key was forgotten — for a
 *     system that mutates its own code, an unauthenticated POST is not a
 *     boot-convenience issue, it is the whole threat model. A missing key
 *     must lock the gate, not open it. One console.error per process so
 *     the operator sees WHY the gate is closed.
 *     The env var is read per-request (not at module load) so a dev-server
 *     env reload is honored without recompiling.
 *
 * Rate limiting (mutations only):
 *   - In-memory sliding window: max 60 requests / 60s → 429.
 *   - TWO buckets (operator hardening 2026-12-10: split the shared pool):
 *       "authed" — requests whose x-loop-key MATCHES the configured key.
 *       <ip>     — requests that do NOT match (or omit) the key.
 *     The old single per-IP pool let any unauthenticated attacker spend
 *     the shared 60/min budget and 429-lock the OPERATOR's own mutations
 *     out indefinitely. The key comparison now runs BEFORE the limiter:
 *     authed traffic is accounted separately and an attacker without the
 *     key can never touch that budget.
 *   - The limiter still runs BEFORE the 401 for NON-matching requests, so
 *     unauthenticated x-loop-key guesses are counted (the old-old order
 *     returned 401 before any accounting — unlimited brute force on the
 *     API key). With no key configured the fail-closed 503 short-circuits
 *     before accounting — there is no key to brute force in that state.
 *   - IP comes from the first x-forwarded-for segment ONLY when
 *     TRUST_PROXY=1 (set it only if the fronting proxy is configured to
 *     OVERWRITE client-supplied XFF). Without TRUST_PROXY every client
 *     shares the single "local" bucket — an XFF-spoofing client cannot
 *     rotate rate-limit identities, which is exactly the spoof the old
 *     permissive XFF read enabled (reviewer finding, 2026-11-23).
 *   - The bucket map is capped at ~1000 entries; when the cap is exceeded
 *     the LEAST-RECENTLY-USED entries are evicted (touch on every hit —
 *     Map.set on an existing key does NOT refresh insertion order, so the
 *     old eviction was FIFO and could evict an ACTIVE client while a
 *     stale identity lingered; the old wholesale clear() reset every
 *     IP's window — a spoofed-XFF flood rotating identities got a fresh
 *     window each time and the limit never tripped).
 *
 * Runtime: EDGE — middleware.ts compiles to the Edge Runtime in this
 * setup (verified live 2026-11-23: a node:crypto import failed the Edge
 * module check and 500'd every mutating route). Only Web APIs are
 * available here — the constant-time compare below uses WebCrypto
 * digests, NOT node:crypto. The worker (:3004) runs on Bun and uses
 * node:crypto's timingSafeEqual for the same guarantee.
 */

/** Verbs that mutate state — the only ones this middleware gates. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Sliding-window rate limit: max mutations per bucket… */
const RATE_LIMIT_MAX = 60;
/** …inside this window. */
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Cap on tracked buckets — the map is trimmed when exceeded. */
const RATE_LIMIT_MAX_IPS = 1000;

/** bucket → timestamps (ms) of accepted mutating requests still in the
 *  window. Buckets are "authed" (x-loop-key matched) and client IPs. */
const hitsByIp = new Map<string, number[]>();

/** Bucket key for requests whose x-loop-key matched LOOP_API_KEY — a
 *  private pool the operator never shares with unauthenticated traffic. */
const AUTHED_BUCKET = "authed";

/** Fail-closed warning fires at most once per server process. */
let warnedUnconfigured = false;

/** Trust x-forwarded-for ONLY when the operator explicitly opted in —
 * the header is client-controlled unless the fronting proxy overwrites
 * it, and a spoofed XFF rotates rate-limit identities. */
function clientBucket(req: NextRequest): string {
  if (process.env.TRUST_PROXY === "1") {
    const xff = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
    if (xff) return xff;
  }
  return "local";
}

/** Consume one rate-limit token for `bucket`. Returns false when the
 *  sliding window is exhausted (the caller answers 429).
 *
 *  LRU fix (audit 2026-12-10): the entry is delete()d and re-set() on
 *  EVERY hit so Map insertion order always reflects most-recent use.
 *  Map.set on an existing key updates the value but NOT the position —
 *  the old eviction loop was therefore FIFO (evicting the longest-lived
 *  ACTIVE clients while stale identities lingered), not LRU. The
 *  rate-limited path also re-sets the trimmed window so the client stays
 *  blocked until the window slides. */
function consumeRateToken(bucket: string): boolean {
  const now = Date.now();
  // Cap the bucket map by evicting the LEAST-RECENTLY-USED entries (Map
  // preserves insertion order, and every touch moves the entry to the
  // end). The old wholesale clear() reset every IP's window when a
  // spoofed-XFF flood rotated past the cap — the flood itself never got
  // limited and legit clients lost their counts too.
  while (hitsByIp.size > RATE_LIMIT_MAX_IPS) {
    const oldestKey = hitsByIp.keys().next().value;
    if (oldestKey === undefined) break;
    hitsByIp.delete(oldestKey);
  }

  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (hitsByIp.get(bucket) ?? []).filter((t) => t > windowStart);
  hitsByIp.delete(bucket); // refresh insertion order (LRU touch)
  if (recent.length >= RATE_LIMIT_MAX) {
    hitsByIp.set(bucket, recent);
    return false;
  }
  recent.push(now);
  hitsByIp.set(bucket, recent);
  return true;
}

/** Constant-time key comparison (operator, 2026-11-23 round 3): the old
 * `provided !== expected` string compare short-circuits on the first
 * differing byte — a remote caller could statistically recover the key
 * prefix byte-by-byte from response-time deltas. Hashing both sides to
 * fixed-length SHA-256 digests (WebCrypto — the Edge Runtime has no
 * node:crypto) makes the comparison length-independent, and the XOR
 * accumulator never short-circuits. Digest comparison leaks nothing
 * about the key itself. */
async function keyMatches(provided: string | null, expected: string): Promise<boolean> {
  if (!provided) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

export async function middleware(req: NextRequest) {
  // ── 1. Read-only verbs pass through untouched (polling, health checks) ──
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
    return NextResponse.next();
  }

  // ── 1.5 WORKER BRIDGE EXEMPTION (audit 2026-12-09: moved ABOVE the rate
  // limiter). The exemption previously ran AFTER the request had already
  // been counted in the "local" sliding window — so a burst of oracle
  // bridge POSTs (or a misconfigured worker retrying into the fail-closed
  // 503 path) drained the shared 60-mutations/60s bucket and the OPERATOR
  // started getting 429s on their own clicks, with no signal why. The
  // exemption is auth-only, not accounting: check it first, and exempted
  // requests never enter the window at all. Defense in depth is unchanged
  // — the ingest route still re-validates the worker token itself.
  if (req.nextUrl.pathname === "/api/oracle/events/ingest") {
    const expectedWorkerToken = process.env.LOOP_WORKER_TOKEN;
    if (
      expectedWorkerToken &&
      (await keyMatches(req.headers.get("x-loop-worker-token"), expectedWorkerToken))
    ) {
      return NextResponse.next();
    }
  }

  // ── 1.6 PUBLIC HEARTBEAT BRIDGE (2027-01-02, option 3): the deployed
  // snapshot site accepts the sandbox loop's status pushes on
  // /api/public/loop-heartbeat so /live can show a real loop. Same bridge
  // semantics as the worker exemption above: auth-only (valid
  // x-heartbeat-token skips the shared mutation budget), no accounting,
  // and the route re-validates the token itself.
  if (req.nextUrl.pathname === "/api/public/loop-heartbeat") {
    const expectedBeatToken = process.env.LOOP_HEARTBEAT_TOKEN;
    if (
      expectedBeatToken &&
      (await keyMatches(req.headers.get("x-heartbeat-token"), expectedBeatToken))
    ) {
      return NextResponse.next();
    }
  }

  // ── 2. Auth compare FIRST (constant-time) ────────────────────────────
  // The compare runs BEFORE the limiter so a matched request can be
  // accounted in its own private bucket. The limiter-before-401 order is
  // preserved BELOW for non-matching requests, so key guesses stay
  // counted (brute-force throttle). Read per-request so an env reload
  // (next dev watches .env files) is picked up without touching this
  // module.
  const expectedKey = process.env.LOOP_API_KEY;
  if (!expectedKey) {
    // FAIL-CLOSED: no key configured → the gate is LOCKED, not open.
    // Short-circuits before rate accounting: there is no key to brute
    // force in this state, and letting the flood consume the shared
    // bucket would hand an attacker a free 429-lockout lever against
    // nobody — the gate is closed for everyone here anyway.
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.error(
        "[middleware] LOOP_API_KEY is not set — mutating API routes are LOCKED (fail-closed). " +
          "Set LOOP_API_KEY in .env to enable mutations with the x-loop-key header."
      );
    }
    return NextResponse.json(
      {
        error:
          "mutation gate locked — LOOP_API_KEY is not configured on the server (fail-closed). Set it in .env, then send it as the x-loop-key header.",
      },
      { status: 503 }
    );
  }
  const authed = await keyMatches(req.headers.get("x-loop-key"), expectedKey);

  // ── 3. Rate limit — split buckets ────────────────────────────────────
  // Authed requests consume the private "authed" pool; everything else
  // shares the per-client-IP pool and is accounted BEFORE the 401 so
  // x-loop-key guesses cannot be fired unthrottled. An attacker without
  // the key can no longer spend the operator's mutation budget
  // (shared-bucket 429-lockout finding, 2026-12-10).
  if (!consumeRateToken(authed ? AUTHED_BUCKET : clientBucket(req))) {
    return NextResponse.json({ error: "rate limited" }, { status: 429 });
  }

  // ── 4. Unauthorized — only AFTER accounting (see section 3) ──────────
  if (!authed) {
    return NextResponse.json(
      {
        error:
          "unauthorized — mutating API requires the x-loop-key header (the terminal auto-fetches it from /api/self-enhance/session-key)",
      },
      { status: 401 }
    );
  }

  return NextResponse.next();
}

export const config = {
  // API routes only — never intercept pages, static assets, or RSC payloads.
  matcher: "/api/:path*",
};
