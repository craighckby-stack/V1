import { NextResponse } from "next/server";
import {
  markUnrestrictedFiles,
  readUnrestrictedFilesState,
  unrestrictedFilesNotice,
} from "@/lib/pipeline/autonomous/unrestricted-files";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/self-enhance/unrestricted
 *
 * The current unrestricted-files state — the same object the status route
 * mirrors into /api/self-enhance/status. Read-only; safe to poll.
 */
export async function GET() {
  const state = readUnrestrictedFilesState();
  return NextResponse.json({
    ok: true,
    unrestricted: state?.enabled === true,
    state,
    notice: unrestrictedFilesNotice(),
  });
}

/**
 * Helper to read and return the current unrestricted state.
 */
function getUnrestrictedState() {
  return readUnrestrictedFilesState();
}

/**
 * POST /api/self-enhance/unrestricted   body: { unrestricted: boolean, pin?: string, reason?: string }
 *
 * The operator's "unrestricted ALL files" toggle — lifts every PATH
 * restriction the loop runs under:
 *
 *   - protected-files.ts: PROTECTED_FILES + PROTECTED_PREFIXES (the
 *     runtime/gates/UI control surface) — scan scope, task generator,
 *     chat-task plans, merge-back all treat every file as in-scope.
 *   - mutation-guard finalAuthority's scaffolding layer (package.json,
 *     prisma/schema.prisma, Caddyfile, tsconfig, ...).
 *
 * What the toggle does NOT lift (by design — "unrestricted FILES" is not
 * "unrestricted CODE"): every CONTENT gate keeps enforcing —
 * HARD_EVIL_TOKENS (eval/child_process/exfil), secret-scan, AST symbol
 * retention, structural validation, the sandboxed test gate, typecheck,
 * the debate tribunal, the commit-message guard.
 *
 *   { unrestricted: true }  — ENABLE. PINLESS (operator, 2026-12-08):
 *                       the last remaining PIN was retired from the
 *                       dangerous-direction transitions (it protected
 *                       nothing the gate chain doesn't already protect,
 *                       and a lost secret while restrictions were off
 *                       created a deadlock class we lived through). The
 *                       danger is handled where it actually lives: a
 *                       deliberate confirm dialog in the UI, the
 *                       operator-set reason on the persisted record, and
 *                       the fact that RESTORE is always one click away.
 *                       Content gates still enforce in every mode.
 *   { unrestricted: false } — RESTORE. The SAFE direction: re-arms the
 *                       full protection set instantly.
 *
 * The persisted tier (.git/info/loop-unrestricted-files.json) is
 * wipe-proof (never committed, survives restarts and sandbox rollbacks)
 * and is read LIVE by every guard in both the server and the worker —
 * the toggle lands instantly, mid-cycle included. Tests can never write
 * the tier (test-origin refused in markUnrestrictedFiles).
 */
export async function POST(req: Request) {
  try {
    let body: { unrestricted?: unknown; pin?: unknown; reason?: unknown } = {};
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid JSON in request body" },
        { status: 400 }
      );
    }

    const { unrestricted, reason } = body;
    if (typeof unrestricted !== "boolean") {
      return NextResponse.json(
        {
          ok: false,
          error:
            "'unrestricted' must be a boolean (true = lift all path restrictions, false = restore them)",
        },
        { status: 400 }
      );
    }
    const reasonStr = typeof reason === "string" ? reason.trim() : "";

    // ── ENABLE: PINless (operator, 2026-12-08) ─────────────────────
    // A legacy `pin` field from old UI payloads is accepted and dropped.
    // The deliberate-action proof now lives in the UI confirm dialog +
    // the operator-set reason on the persisted record.
    if (unrestricted) {
      markUnrestrictedFiles(true, "operator-enable", reasonStr || undefined);
      console.log(
        "[UNRESTRICTED] unrestricted-files mode ENGAGED — every path restriction lifted; content gates still enforce"
      );
      const state = getUnrestrictedState();
      return NextResponse.json({
        ok: true,
        unrestricted: true,
        state: state,
        notice: unrestrictedFilesNotice(),
        message:
          "UNRESTRICTED FILES engaged — every path restriction is lifted (protected files, prefixes, scaffolding): all files are in scope. Content gates (evil tokens, secret scan, AST, sandboxed tests, typecheck, debate) still enforce. The next scan/task cycle sees the open scope; restrictions can be restored any time via [RESTRICT] (one click).",
      });
    }

    // ── RESTORE: no PIN (safe direction) ─────────────────────────────
    markUnrestrictedFiles(false, "operator-restore", reasonStr || undefined);
    console.log("[UNRESTRICTED] unrestricted-files mode LIFTED — all path restrictions restored");
    const state = getUnrestrictedState();
    return NextResponse.json({
      ok: true,
      unrestricted: false,
      state: state,
      notice: null,
      message:
        "Unrestricted files restored — the full protection set (protected files, prefixes, scaffolding) is active again in every process, mid-cycle included.",
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/unrestricted]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}