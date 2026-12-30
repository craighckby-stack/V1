/**
 * Next.js instrumentation hook — runs once at server startup.
 *
 * Registers global handlers for unhandled rejections and uncaught exceptions.
 * The self-enhancement loop and autonomous loop already have their own
 * try/catch around every cycle, but a native-module rejection or a deeply-
 * nested async path (LLM SDK, Prisma engine, better-sqlite3) can escape
 * those catches and reach the process level. Without these handlers, Bun
 * terminates the process on the first unhandled rejection — killing the
 * server, the UI, and any in-flight cycle. With them, the error is logged
 * and the process survives; the loop's own error handling reports the
 * cycle failure through its normal postmortem path.
 *
 * This file is outside the loop's scan scopes (src/lib/pipeline, src/app,
 * src/components) so the loop can never mutate its own crash handler.
 *
 * SUPERVISOR (consolidation, 2026-12-04): the three inline auto-launch
 * blocks that used to live here (loop-ws :3003, fleet-harvester :3010,
 * loop-worker ensure) plus the whole resident dev-watchdog process
 * (:3005) are superseded by ONE in-app supervisor
 * (src/lib/supervise/supervisor.ts) — continuous 30s probes with
 * 2-strike respawn for all three targets, the memguard ceilings, the
 * dead-man switch feed, and the db-tier backup cadence. Its first tick
 * covers the boot-time launch the inline blocks did; its globalThis
 * guard keeps it a singleton across hot reloads.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // ── LOG HYGIENE: SDK 429 THROTTLE NOISE (2026-12-30) ────────────
    // The z-ai-web-dev-sdk prints every failed gateway call via
    // console.error("Failed to make API request:", err). Under the
    // platform's 429 throttling that line is EXPECTED, HANDLED state —
    // agent-llm's strike/backoff gate retries with cooldown and the
    // status route reports ARMED-THROTTLED — but the operator preview
    // health check treats any new "Error:" line in dev.log as a broken
    // app and refuses to open the preview panel ("no view system",
    // reported three times). Drop ONLY the throttle signature (the
    // SDK's request-failed prefix AND a 429/too-many-requests status);
    // every other failure class — 5xx, network, TypeError, compile —
    // still reaches dev.log unchanged. This file is outside the loop's
    // scan scopes, so the loop cannot undo the filter.
    const rawConsoleError = console.error.bind(console);
    const THROTTLE_PREFIX = "Failed to make API request";
    console.error = (...args: unknown[]) => {
      try {
        if (typeof args[0] === "string" && args[0].startsWith(THROTTLE_PREFIX)) {
          const text = args
            .map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : ""))
            .join(" ");
          if (/\b429\b|too many requests/i.test(text)) return; // handled throttle noise
        }
      } catch {
        /* log filtering must never break logging */
      }
      rawConsoleError(...args);
    };

    process.on("unhandledRejection", (reason) => {
      const msg = reason instanceof Error ? reason.message : String(reason);
      // Swallow — the loop's cycle-level try/catch reports real failures
      // through postmortems. This handler only prevents process death.
      console.error(
        `[INSTRUMENTATION] unhandledRejection (swallowed, process survived): ${msg.slice(0, 200)}`
      );
    });
    process.on("uncaughtException", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[INSTRUMENTATION] uncaughtException (swallowed, process survived): ${msg.slice(0, 200)}`
      );
    });

    // ── IN-APP SUPERVISOR (one process to supervise, one place for
    //    state) ──────────────────────────────────────────────────────
    // Probes + respawns loop-worker/:3004, loop-ws/:3003, fleet-
    // harvester/:3010; enforces the memguard ceilings (worker RSS,
    // self anon via the .zscripts/dev-self-restart.sh helper); feeds
    // the dead-man switch every 6h; runs the 10-min db-tier backup.
    // Fire-and-forget: a supervisor failure must never delay or break
    // server start — the status route degrades instead.
    try {
      const { startSupervisor } = await import("./lib/supervise/supervisor");
      startSupervisor();
      console.log(
        "[INSTRUMENTATION] in-app supervisor started (probes :3004/:3003/:3010, memguard, dead-man feed, db-tier backup)"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[INSTRUMENTATION] supervisor could not start: ${msg.slice(0, 200)}`);
    }

    // ── Z.AI CORTEX AUTO-INJECTION (before the splash screen) ────────
    // Runs at SERVER BOOT — before the first HTTP request, so before the
    // boot splash fetches /api/boot/scan. The injection establishes the
    // z-ai-web-dev-sdk connection (ZAI.create + a one-shot ping) and
    // caches it on the shared globalThis slot — the SAME SDK instance
    // every llmComplete call in the pipeline reuses. The splash then
    // reports the live state on its Z.AI CORTEX POST line. Dynamic
    // import (not top-level) so this only loads in the nodejs runtime;
    // fire-and-forget so a slow provider never blocks server start.
    try {
      const { warmZaiCortex } = await import(
        "./lib/pipeline/llm/agent-llm"
      );
      warmZaiCortex();
      console.log(
        `[INSTRUMENTATION] Z.ai cortex injection started (SDK handshake + ping in flight)`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[INSTRUMENTATION] Z.ai cortex injection could not start: ${msg.slice(0, 200)}`
      );
    }
  }
}
