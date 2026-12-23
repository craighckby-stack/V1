"use client";

/**
 * API UNLOCK — the UI half of the API-key gate (auth middleware, audit:
 * "zero auth on 56 API routes").
 *
 * Contract with the gate:
 *   - page.tsx patches window.fetch so every mutating /api/* request
 *     carries the "x-loop-key" header from localStorage["loopApiKey"],
 *     and any 401 from an /api/* path dispatches the
 *     "loop-api-unauthorized" CustomEvent on window.
 *   - This panel listens for that event.
 *
 * AUTO-PROVISION (operator directive 2026-12-10: "The key is stored
 * server-side in .env" → never prompt):
 *   - On mount it fetches GET /api/self-enhance/session-key and stores the
 *     server's key into localStorage, so the patched fetch self-unlocks
 *     every mutation without any operator action.
 *   - On a 401 event it FIRST retries the session-key fetch (covers .env
 *     wipes that were healed after boot, and server-side key rotation).
 *     Only when the server reports no configured key does the manual
 *     BIOS-styled prompt appear, as a last-resort fallback.
 *
 * Behavior:
 *   - On mount it checks localStorage for a stored key; when absent it
 *     renders a subtle dim hint (no key = every mutation will 401) — but
 *     only when the server CONFIRMS its mutation gate is configured, and
 *     only after the auto-provision fetch had its chance (it clears the
 *     hint on success).
 *   - Escape dismisses the manual panel until the next 401.
 *
 * Aesthetic: amber/emerald phosphor on black, monospace — matches the
 * BIOS terminal. No blue/indigo.
 */

import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "loopApiKey";
const UNAUTHORIZED_EVENT = "loop-api-unauthorized";

/** Fetch the server's key from the session-key endpoint and store it.
 * Returns true when a key was obtained and persisted, false otherwise
 * (server unconfigured, network failure, or storage denied). */
async function fetchAndStoreSessionKey(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch("/api/self-enhance/session-key", {
      cache: "no-store",
      signal: controller.signal,
    });

    if (!res.ok) {
      console.error(`Failed to fetch session key. HTTP status: ${res.status} ${res.statusText} from /api/self-enhance/session-key`);
      return false;
    }

    // Attempt to parse JSON concurrently with validation setup
    let data: { key?: string; configured?: boolean } | null = null;
    try {
      data = await res.json();
    } catch (e) {
      console.error("Failed to parse session key response JSON. Response body was not valid JSON. Error:", e, "Response text:", await res.text());
      return false;
    }

    // Validate structure and content in one block
    if (!data || data.configured !== true || typeof data.key !== "string" || !data.key) {
      console.error("Session key response validation failed: expected { configured: true, key: string } but received:", data);
      return false;
    }

    const key = data.key;

    // Store key if different from existing, avoiding redundant writes
    try {
      const existing = window.localStorage.getItem(STORAGE_KEY);
      if (existing !== key) {
        window.localStorage.setItem(STORAGE_KEY, key);
      }
      return true;
    } catch (e) {
      // private-browsing / storage-denied
      console.error("Failed to store API key in localStorage due to storage access error:", e);
      return false;
    }
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      console.warn("Session key fetch aborted due to timeout (3000ms).");
    } else {
      console.error("Error fetching session key due to network or request failure:", e);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function ApiUnlock() {
  const [locked, setLocked] = useState(false);
  // null until mounted (avoids SSR/hydration mismatch), then whether a
  // key is already stored in localStorage.
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  // null until the healthz fetch lands, then whether the server's
  // middleware is actually configured to gate mutations (LOOP_API_KEY
  // is set in .env). The middleware fails CLOSED when the env var is
  // unset (operator hardening 2026-11-23) — mutations are rejected
  // with 503 — but in that state every mutation gets a 503 rather than
  // the 401 this panel listens for, so the hint is how the operator
  // learns WHY. We only claim "locked" when the server confirms it has
  // the key configured. On fetch failure we leave this null (fail-safe:
  // don't claim "locked" when we can't verify) — the manual unlock panel
  // on 401 is independent and still fires.
  const [mutationGateConfigured, setMutationGateConfigured] = useState<boolean | null>(null);
  const [value, setValue] = useState("");

  // Stable handle used by both the mount effect and the 401 listener.
  const ensureKey = useCallback(() => fetchAndStoreSessionKey(), []);

  // Diagnostic helper to check local storage status without triggering state updates
  const isKeyPresentLocally = () => {
    try {
      return window.localStorage.getItem(STORAGE_KEY) !== null;
    } catch {
      return false;
    }
  };

  // Diagnostic helper to log current unlock state for debugging
  const logUnlockState = useCallback(() => {
    console.log('ApiUnlock state:', {
      hasKey,
      mutationGateConfigured,
      locked,
      isKeyPresentLocally: isKeyPresentLocally()
    });
  }, [hasKey, mutationGateConfigured, locked]);

  // Listen for 401s from the patched fetch; also detect whether a key is
  // already stored (drives the subtle "not set" hint). The hint only shows
  // when BOTH (a) no key is in localStorage AND (b) the server confirms
  // it has LOOP_API_KEY configured — see mutationGateConfigured above.
  useEffect(() => {
    if (typeof window === "undefined") return;

    // 1. Check localStorage synchronously in microtask
    queueMicrotask(() => {
      setHasKey(isKeyPresentLocally());
    });

    let cancelled = false;
    let abortController: AbortController | null = null;

    const checkHealthz = async () => {
      abortController = new AbortController();
      // Arm the abort timer: the controller was built but never armed, so a
      // hung /api/healthz fetch kept the effect alive forever. 3s cap.
      const abortTimer = setTimeout(() => abortController?.abort(), 3000);
      try {
        const response = await fetch("/api/healthz", {
          cache: "no-store",
          signal: abortController.signal
        });
        if (!response.ok) {
          setMutationGateConfigured(null);
          return;
        }
        const data = await response.json();
        if (cancelled) return;

        // Safely access nested properties, ensuring cfg is checked before type assertion
        const cfg = (data as { mutationGate?: { configured?: unknown } } | null)?.mutationGate?.configured;

        if (typeof cfg === "boolean") {
          setMutationGateConfigured(cfg);
        } else {
          setMutationGateConfigured(null);
        }
      } catch (error) {
        if (!cancelled && error instanceof Error && error.name !== "AbortError") {
          setMutationGateConfigured(null);
        }
      } finally {
        clearTimeout(abortTimer);
      }
    };

    // Run healthz check and key fetch in parallel
    const healthzPromise = checkHealthz();
    const keyFetchPromise = ensureKey().then((ok) => {
      if (ok) setHasKey(true);
    });

    Promise.allSettled([healthzPromise, keyFetchPromise]).then((results) => {
      // Log state after async operations complete
      logUnlockState();
      
      // Handle any errors from the promises
      results.forEach(result => {
        if (result.status === 'rejected') {
          console.error('ApiUnlock async operation failed:', result.reason);
        }
      });
    });


    // AUTO-HEAL on 401: a mutation was rejected — before showing the manual
    // prompt, re-fetch the session key (covers .env wipes healed after boot
    // and server-side rotation). Only a server WITHOUT a configured key
    // (or a network failure) falls through to the manual panel.
    const onUnauthorized = () => {
      void ensureKey().then((ok) => {
        if (!ok) setLocked(true);
        else setHasKey(true);
        // Log state after unauthorized event
        logUnlockState();
      });
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);

    return () => {
      cancelled = true;
      if (abortController) {
        abortController.abort();
      }
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    };
  }, [ensureKey, logUnlockState]);

  // Escape dismisses the panel until the next 401.
  useEffect(() => {
    if (!locked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setLocked(false);
        // Log state after escape
        logUnlockState();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [locked, logUnlockState]);

  const unlock = useCallback(() => {
    const key = value.trim();
    if (!key) {
      // Input validation: do not proceed if key is empty or only whitespace
      return;
    }
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STORAGE_KEY, key);
      } catch (error) {
        // Handle potential localStorage errors (e.g., quota exceeded)
        console.error("Failed to store API key:", error);
        return;
      }
    }
    // Reload so the patched fetch attaches the key to every mutation.
    window.location.reload();
  }, [value]);

  // ── Locked: the BIOS-styled key prompt (bottom-right, z-50) ─────────────
  if (locked) {
    return (
      <div
        role="dialog"
        aria-label="API locked — enter API key"
        className="fixed bottom-4 right-4 z-50 w-[min(380px,92vw)] border border-amber-500/70 bg-black/95 p-4 font-mono text-xs leading-relaxed text-emerald-400 shadow-[0_0_32px_rgba(0,0,0,0.9)]"
      >
        <div className="mb-2 border-b border-amber-500/40 pb-1 font-bold tracking-[0.2em] text-amber-400">
          API LOCKED
        </div>
        <p className="mb-3 text-emerald-300/90">
          A mutating request was rejected and the automatic key fetch
          failed. Enter the API key manually to unlock this terminal.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            unlock();
          }}
        >
          <label
            htmlFor="api-unlock-key"
            className="mb-1 block tracking-widest text-emerald-400"
          >
            ENTER API KEY
          </label>
          <div className="flex gap-2">
            <input
              id="api-unlock-key"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="••••••••••••"
              className="min-w-0 flex-1 border border-emerald-800 bg-black px-2 py-1 font-mono text-emerald-300 caret-emerald-400 outline-none placeholder:text-emerald-900 focus:border-emerald-400"
            />
            <button
              type="submit"
              disabled={!value.trim()}
              className="cursor-pointer border border-amber-500/70 bg-black px-3 py-1 font-mono tracking-widest text-amber-400 hover:bg-amber-500/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              UNLOCK
            </button>
          </div>
          <p className="mt-1 text-[10px] text-neutral-500">
            Key is stored on this device (localStorage) for convenience.
          </p>
        </form>
        <p className="mt-3 border-t border-amber-500/30 pt-2 text-[10px] text-amber-500/90">
          Normally the terminal auto-fetches the key from the server&apos;s
          .env (LOOP_API_KEY). This panel means the server reports no key
          configured.
        </p>
        <p className="mt-1 text-[10px] text-neutral-500">
          ESC dismisses until the next rejected request
        </p>
      </div>
    );
  }

  // ── Unlocked but keyless: a subtle hint that mutations are gated.
  // ONLY shown when the server CONFIRMS it has LOOP_API_KEY configured
  // (when the env var is unset the middleware fails CLOSED with 503 on
  // every mutation — the hint would be redundant and the 503s already
  // say why; when we can't verify, `mutationGateConfigured` is null and
  // the hint stays hidden — we never claim "locked" without proof).
  // The auto-provision fetch on mount normally clears this hint by
  // storing the fetched key before it ever paints.
  if (hasKey === false && mutationGateConfigured === true) {
    return (
      <div className="pointer-events-none fixed bottom-1.5 right-2 z-50 font-mono text-[10px] tracking-widest text-amber-600/50">
        API KEY NOT SET — MUTATIONS LOCKED
      </div>
    );
  }

  return null;
}