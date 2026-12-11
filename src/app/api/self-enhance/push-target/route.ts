import { NextResponse } from "next/server";
import {
  getPushTargetPublic,
  setPushTarget,
  clearPushTarget,
} from "@/lib/pipeline/autonomous/push-target";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/self-enhance/push-target
 * Returns the public view of the push target — the token is NEVER included.
 */
export async function GET() {
  try {
    const target = await getPushTargetPublic();
    return NextResponse.json(target);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/push-target:GET]", err);
    return NextResponse.json({ configured: false, error: "internal error — see server log" }, { status: 500 });
  }
}

/**
 * GET /api/self-enhance/push-target/status
 * Returns 200 if a target is configured, 404 otherwise, without body.
 */
export async function GET_STATUS() {
    try {
        await getPushTargetPublic();
        return new NextResponse(null, { status: 200 });
    } catch (err) {
        // Assuming getPushTargetPublic throws specific error on absence, otherwise 500
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("not found")) {
            return new NextResponse(null, { status: 404 });
        }
        console.error("[api/self-enhance/push-target:GET_STATUS]", err);
        return new NextResponse(null, { status: 500 });
    }
}

/**
 * HEAD /api/self-enhance/push-target
 * Returns status 200 if a target is configured, 404/500 otherwise, without body.
 */
export async function HEAD() {
  try {
    await getPushTargetPublic();
    return new NextResponse(null, { status: 200 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("not found")) { // Assuming getPushTargetPublic throws specific error on absence
        return new NextResponse(null, { status: 404 });
    }
    console.error("[api/self-enhance/push-target:HEAD]", err);
    return new NextResponse(null, { status: 500 });
  }
}

/**
 * POST /api/self-enhance/push-target
 * Body: { repo: string, token: string, isPublic?: boolean, createIfMissing?: boolean }
 *
 * Verifies the token with GitHub, verifies (or auto-creates) the repo,
 * persists the target, and points the git `origin` remote at it.
 * createIfMissing defaults to true — when false, missing repos are rejected.
 */
export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ ok:false, error }) instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as {
      repo?: string;
      token?: string;
      isPublic?: boolean;
      createIfMissing?: boolean;
    } | null;

    if (!body || !body.repo || !body.token) {
      return NextResponse.json(
        { error: "Both repo and token are required" },
        { status: 400 }
      );
    }

    const createIfMissing = body.createIfMissing !== false; // default true

    const result = await setPushTarget({
      repo: body.repo,
      token: body.token,
      isPublic: Boolean(body.isPublic),
      createIfMissing,
    });

    return NextResponse.json({
      ok: true,
      repo: result.repo,
      login: result.login,
      created: result.created,
      message: result.created
        ? `Repo ${result.repo} created — pushing to it now`
        : `Connected to ${result.repo} as ${result.login}`,
    });
  } catch (err) {
    // audit 2026-12-10 (status-split): the single catch used to answer 400
    // for EVERY failure — DB/vault/GitHub outages looked identical to a
    // typo'd repo. Split:
    //   client-validation (the local format/credential checks in
    //     setPushTarget, plus a GitHub 401 on the submitted credential)
    //     → 400 with their curated operator guidance;
    //   downstream (GitHub verify/create/check, vault/DB persist, git
    //     remote) → 502 with a sanitized message; full detail goes to the
    //     server log only.
    console.error("[api/self-enhance/push-target:POST]", err);
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.startsWith("Invalid repo format") ||
      msg.startsWith("Invalid token") ||
      msg.startsWith("Token rejected by GitHub (401)")
    ) {
      return NextResponse.json({ ok: false, error: msg }, { status: 400 });
    }
    return NextResponse.json(
      {
        ok: false,
        error:
          "push target setup failed — GitHub verification or persistence did not succeed (see server log)",
      },
      { status: 502 }
    );
  }
}

/**
 * DELETE /api/self-enhance/push-target
 * Clears the stored target and removes the origin remote.
 */
export async function DELETE() {
  try {
    const result = await clearPushTarget();
    return NextResponse.json({ ok: true, cleared: result.cleared });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/push-target:DELETE]", err);
    return NextResponse.json({ ok: false, error: "internal error — see server log" }, { status: 500 });
  }
}