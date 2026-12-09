import { NextResponse } from "next/server";
import {
  getPendingQuestions,
  recordAnswer,
  expireOldQuestions,
} from "@/lib/pipeline/autonomous/operator-questions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BAD_REQUEST_STATUS = 400;
const INTERNAL_SERVER_ERROR_STATUS = 500;
const INTERNAL_SERVER_ERROR_RESPONSE_STATUS = 500;

/**
 * /api/operator-questions — the loop's "voice" surface (step 4 of "what
 * the system should be for").
 *
 *   GET  → { pending: [...] } — the list of unanswered questions the loop
 *          posed. Surfaced in the terminal UI by the `answer` command.
 *   POST { answer: "yes"|"no", id?: string, note?: string } — record the
 *          operator's answer. If id is omitted, resolves to the most-recent
 *          pending question. Returns { text, status } on success.
 *
 * The POST is a MUTATING request (sets the answer), so the middleware's
 * x-loop-key auth applies automatically (the patched fetch in page.tsx
 * adds the header from localStorage). The loop can pose questions but
 * can NEVER call this POST — it's operator-only (the loop reads its own
 * answers via getAnswer() in operator-questions.ts, a server-side import,
 * not this HTTP route).
 */

export async function GET() {
  try {
    // Audit fix: this route previously derived the "current cycle" from
    // autonomousLoopRuntime — the TARGET-repo loop's runtime, not the
    // self-enhance worker that poses questions — so expiry swept with 0
    // (or nothing) and pending questions never aged out. Expiry is now
    // wall-clock-first inside expireOldQuestions: sweep age-only here
    // (cycle 0 = no trustworthy cycle), and let the worker's real cycle
    // hook supply the cycle-based clause.
    const [expiryResult, pendingSettled] = await Promise.allSettled([
      expireOldQuestions(0),
      getPendingQuestions(),
    ]);

    if (expiryResult.status === 'rejected') {
      // Log expiry failure but do not fail the GET request, as fetching pending questions is primary.
      console.error("Failed to run old question expiry sweep:", expiryResult.reason instanceof Error ? expiryResult.reason.message : String(expiryResult.reason));
    }

    const pending = pendingSettled.status === "fulfilled" ? pendingSettled.value : [];
    return NextResponse.json({ pending });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/operator-questions:GET]", err);
    return NextResponse.json(
      { error: "internal error — see server log", pending: [] },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
}

export async function POST(req: Request) {
  try {
    let body;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            { error: "Failed to parse request body as JSON. Ensure content-type is application/json." },
            { status: BAD_REQUEST_STATUS }
        );
    }
    
    if (typeof body !== 'object' || body === null) {
        return NextResponse.json(
            { error: "Request body must be a valid JSON object." },
            { status: BAD_REQUEST_STATUS }
        );
    }

    const parsedBody = body as {
      answer?: string;
      id?: string;
      note?: string;
    };

    // Type guard (audit 2026-12-02): a truthy non-string answer (e.g.
    // {answer: 1}) used to throw on .toLowerCase() → misleading 500.
    // Same for a non-string note, which used to surface as a bogus 404
    // ("not found or already answered") when recordAnswer's catch
    // swallowed the TypeError. Both are CLIENT errors — answer 400.
    if (typeof parsedBody.answer !== "string") {
        return NextResponse.json(
            { error: "The 'answer' field must be a string ('yes' or 'no')." },
            { status: BAD_REQUEST_STATUS }
        );
    }
    if (parsedBody.note !== undefined && typeof parsedBody.note !== "string") {
        return NextResponse.json(
            { error: "The 'note' field must be a string when provided." },
            { status: BAD_REQUEST_STATUS }
        );
    }

    if (!parsedBody.answer) {
        return NextResponse.json(
            { error: "The 'answer' field is required in the request body." },
            { status: BAD_REQUEST_STATUS }
        );
    }

    const answerRaw = parsedBody.answer.toLowerCase();
    if (answerRaw !== "yes" && answerRaw !== "no") {
      return NextResponse.json(
        { error: "answer must be 'yes' or 'no'" },
        { status: BAD_REQUEST_STATUS },
      );
    }
    const answer = answerRaw as "yes" | "no";

    // If id is omitted, resolve to the most-recent pending question.
    // Audit 2026-12-02: sweep expired questions FIRST so the resolved
    // "most recent pending" can't be a >24h-old row the sweep would
    // have expired (the GET path swept, the answer path didn't — the
    // two paths disagreed on what "pending" means).
    let questionId = parsedBody.id;
    if (!questionId) {
      await expireOldQuestions(0);
      // Fetch pending questions only when ID is not provided, optimizing for direct ID updates.
      const pending = await getPendingQuestions();
      if (pending.length === 0) {
        return NextResponse.json(
          { error: "no pending questions to answer" },
          { status: 404 },
        );
      }
      // Use the ID of the first element, assuming it is the most recent as per documentation context.
      questionId = pending[0].id; 
    }

    // Audit fix: the cycle here came from autonomousLoopRuntime (the
    // wrong loop — usually idle, totalRuns 0), which wrote answeredCycle 0
    // on every operator answer. With no trustworthy source in this
    // process, omit it: the row keeps answeredCycle null (honest) instead
    // of a fabricated 0. The worker's cycle hook has the real number.
    const result = await recordAnswer(questionId, answer, undefined, parsedBody.note);
    if (!result) {
      return NextResponse.json(
        { error: `Failed to record answer for question ID ${questionId}: question not found or already answered/expired` },
        { status: 404 },
      );
    }
    return NextResponse.json(result);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/operator-questions:POST]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: INTERNAL_SERVER_ERROR_RESPONSE_STATUS },
    );
  }
}