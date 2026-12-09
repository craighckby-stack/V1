import { NextResponse } from "next/server";
import { scanContent, summarizeFindings, SENSITIVE_PATTERNS } from "@/lib/pipeline/core/secret-scan";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Retrieves the total count of sensitive patterns defined.
 * @returns {number} The number of patterns.
 */
const getPatternCount = (): number => SENSITIVE_PATTERNS.length;

/**
 * POST /api/secret-scan/scan
 *
 * Scan arbitrary content for secrets. Used by the UI's "scan a paste"
 * tool AND by automated smoke tests. This is the SAME scanner that runs
 * as the pre-push gate (push-target.ts preCommitSecretGate), exposed
 * standalone so the operator can see exactly what the gate would catch.
 * See docs/CONCEPTS-GRAFTED.md GRAFT 1.
 *
 * Body:
 *   { content: string, filePath?: string, blockOnMedium?: boolean }
 *
 * Returns:
 *   { ok, findings, summary: { block, worst, reason }, patternCount }
 */
export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ ok:false, error }) instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as { content?: unknown; filePath?: unknown; blockOnMedium?: unknown } | null;
    if (!body || typeof body.content !== "string") {
      return NextResponse.json(
        { ok: false, error: "body.content (string) is required" },
        { status: 400 }
      );
    }
    const filePath = typeof body.filePath === "string" ? body.filePath : "paste.txt";
    const blockOnMedium = body.blockOnMedium === true;
    const findings = scanContent(body.content, filePath);
    // Strip the matchedText from each finding before returning — the
    // API should never echo a real secret back to the client. The
    // redactedPreview is the safe form.
    const safeFindings = findings.map((f) => ({
      patternId: f.patternId,
      patternName: f.patternName,
      severity: f.severity,
      confidence: f.confidence,
      redactedPreview: f.redactedPreview,
      filePath: f.filePath,
      line: f.line,
      // audit 2026-12-10 (partial-redaction fix): String.replace only
      // swaps the FIRST occurrence — a secret appearing twice on one
      // line leaked the second copy. split/join redacts every occurrence
      // (used instead of replaceAll for a runtime-agnostic guarantee).
      lineContentRedacted: f.lineContent.split(f.matchedText).join(f.redactedPreview),
    }));
    const summary = summarizeFindings(findings, blockOnMedium);
    return NextResponse.json({
      ok: true,
      findings: safeFindings,
      summary: { block: summary.block, worst: summary.worst ? {
        patternId: summary.worst.patternId,
        patternName: summary.worst.patternName,
        severity: summary.worst.severity,
        filePath: summary.worst.filePath,
        line: summary.worst.line,
      } : null, reason: summary.reason },
      patternCount: getPatternCount(),
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/secret-scan/scan]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}