import { NextResponse } from "next/server";
import {
  markUnrestrictedFiles,
  readUnrestrictedFilesState,
  unrestrictedFilesNotice,
} from "@/lib/pipeline/autonomous/unrestricted-files";
import { constantTimeEqual } from "@/lib/pipeline/core/constant-time";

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
 *   { unrestricted: true, pin } — ENABLE. Operator PIN required: lifting
 *                       the protection set is the DANGEROUS direction, the
 *                       same one that proves operator presence (mirrors
 *                       the freeze route's PIN rule, inverted to match —
 *                       there, unlocking is dangerous; here, opening is).
 *                       Constant-time compare; the PIN is never logged.
 *   { unrestricted: false } — RESTORE. No PIN: restoring protection is
 *                       the SAFE direction.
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

    const { unrestricted, pin, reason } = body;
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

    // ── ENABLE: operator PIN required (dangerous direction) ──────────
    if (unrestricted) {
      // AUDIT FIX: the fallback used to be the literal "691" — hardcoded
      // in a PUBLIC repo. Fail closed: unset = route refuses (same
      // contract as LOOP_API_KEY), never fall back to a committed secret.
      const operatorPin = (process.env.LOOP_UNLOCK_PIN ?? "").trim();
      if (!operatorPin) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "LOOP_UNLOCK_PIN is not configured on the server — unrestricted mode is disabled (fail-closed). Set LOOP_UNLOCK_PIN in .env and restart.",
          },
          { status: 503 }
        );
      }
      const pinStr = typeof pin === "string" ? pin.trim() : "";
      if (!pinStr) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "pin is required to enable unrestricted files — lifting every path restriction proves operator presence (operator PIN documented mid-README)",
          },
          { status: 400 }
        );
      }
      // Constant-time compare — same class of protection as the unfreeze
      // path: a !== chain leaks PIN-prefix knowledge through timing.
      if (!constantTimeEqual(pinStr, operatorPin)) {
        // Never log the submitted PIN — outcome only.
        console.warn("[UNRESTRICTED] enable refused: wrong PIN");
        return NextResponse.json(
          { ok: false, error: "wrong PIN — enabling unrestricted files refused" },
          { status: 403 }
        );
      }
      markUnrestrictedFiles(true, "operator-enable", reasonStr || undefined);
      console.log(
        "[UNRESTRICTED] unrestricted-files mode ENGAGED — every path restriction lifted; content gates still enforce"
      );
      return NextResponse.json({
        ok: true,
        unrestricted: true,
        state: readUnrestrictedFilesState(),
        notice: unrestrictedFilesNotice(),
        message:
          "UNRESTRICTED FILES engaged — every path restriction is lifted (protected files, prefixes, scaffolding): all files are in scope. Content gates (evil tokens, secret scan, AST, sandboxed tests, typecheck, debate) still enforce. The next scan/task cycle sees the open scope; restrictions can be restored any time via [RESTRICT] (no PIN).",
      });
    }

    // ── RESTORE: no PIN (safe direction) ─────────────────────────────
    markUnrestrictedFiles(false, "operator-restore", reasonStr || undefined);
    console.log("[UNRESTRICTED] unrestricted-files mode LIFTED — all path restrictions restored");
    return NextResponse.json({
      ok: true,
      unrestricted: false,
      state: readUnrestrictedFilesState(),
      notice: null,
      message:
        "Unrestricted files restored — the full protection set (protected files, prefixes, scaffolding) is active again in every process, mid-cycle included.",
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    );
  }
}
