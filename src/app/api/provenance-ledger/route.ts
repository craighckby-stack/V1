import { NextResponse } from "next/server";
import {
  appendProvenanceEvent,
  listProvenanceEvents,
  type ProvenanceActorType,
} from "@/lib/pipeline/autonomous/provenance-ledger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ACTOR_TYPES = new Set<ProvenanceActorType>([
  "human", "external_ai", "loop", "open_source", "platform", "unknown",
]);
const HUMAN_ROLES = new Set([
  "direction", "architecture", "design", "prompting", "review",
  "testing", "verification", "research", "integration", "operation", "maintenance",
]);
const HUMAN_ACTIVITIES = new Set([
  "direction_recorded", "requirement_recorded", "decision_recorded",
  "approval_recorded", "review_recorded", "test_observed",
  "operation_recorded", "source_recommended",
]);

/**
 * GET /api/provenance-ledger
 *
 * Read-only bounded ledger query. Date values must be ISO timestamps.
 * Supports task, activity, commit, provider, actor, artifact and date filters.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const rawTake = url.searchParams.get("take");
  const take = rawTake === null ? 50 : Number(rawTake);
  if (!Number.isInteger(take) || take < 1 || take > 100) {
    return NextResponse.json({ error: "take must be an integer between 1 and 100" }, { status: 400 });
  }

  const rawActor = url.searchParams.get("actorType");
  if (rawActor && !ACTOR_TYPES.has(rawActor as ProvenanceActorType)) {
    return NextResponse.json({ error: "invalid actorType" }, { status: 400 });
  }
  const parseDate = (key: string): Date | undefined => {
    const raw = url.searchParams.get(key);
    if (!raw) return undefined;
    const value = new Date(raw);
    return Number.isNaN(value.getTime()) ? undefined : value;
  };
  for (const key of ["from", "to"]) {
    if (url.searchParams.has(key) && !parseDate(key)) {
      return NextResponse.json({ error: key + " must be a valid ISO date" }, { status: 400 });
    }
  }
  const from = parseDate("from");
  const to = parseDate("to");
  if (from && to && from > to) {
    return NextResponse.json({ error: "from must not be later than to" }, { status: 400 });
  }

  const result = await listProvenanceEvents({
    take,
    actorType: rawActor ? rawActor as ProvenanceActorType : undefined,
    provider: url.searchParams.get("provider") ?? undefined,
    artifactPath: url.searchParams.get("artifactPath") ?? undefined,
    taskId: url.searchParams.get("taskId") ?? undefined,
    activity: url.searchParams.get("activity") ?? undefined,
    commitSha: url.searchParams.get("commitSha") ?? undefined,
    from,
    to,
  });

  if (!result.available) {
    return NextResponse.json({
      available: false,
      events: [],
      note: "Provenance ledger is not ready. Generate the Prisma client and apply the additive schema.",
    }, { status: 503 });
  }
  return NextResponse.json({ available: true, count: result.events.length, events: result.events });
}

/**
 * POST /api/provenance-ledger
 *
 * Authenticated human contribution capture. The global API middleware
 * requires x-loop-key for every POST. Actor identity is server-assigned;
 * callers cannot impersonate LOOP, an LLM provider or an open-source author.
 *
 * Status contract (operator hardening 2026-12-04):
 *   201 saved · 400 invalid payload/validation · 409 duplicate idempotency
 *   key · 503 ledger not deployed · 500 ledger write failed.
 */
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const role = typeof body.role === "string" ? body.role : "";
  const activity = typeof body.activity === "string" ? body.activity : "";
  const summary = typeof body.summary === "string" ? body.summary.trim() : "";
  const dedupeKey = req.headers.get("idempotency-key") ??
    (typeof body.dedupeKey === "string" ? body.dedupeKey : "");
  if (!HUMAN_ROLES.has(role) || !HUMAN_ACTIVITIES.has(activity)) {
    return NextResponse.json({ error: "unsupported human role or activity" }, { status: 400 });
  }
  if (!summary || summary.length > 500) {
    return NextResponse.json({ error: "summary must contain 1–500 characters" }, { status: 400 });
  }
  if (!dedupeKey || dedupeKey.length > 240) {
    return NextResponse.json({ error: "an idempotency-key header or dedupeKey (1–240 chars) is required" }, { status: 400 });
  }

  const optionalString = (key: string, max: number): string | null => {
    const value = body[key];
    return typeof value === "string" && value.trim()
      ? value.trim().slice(0, max)
      : null;
  };
  // The writer returns a discriminated result: ledger-down (503), invalid
  // (400), duplicate idempotency key (409) and genuine write faults (500)
  // are no longer collapsed into one ambiguous status.
  const result = await appendProvenanceEvent({
    actorType: "human",
    actorId: process.env.LOOP_OPERATOR_ID || "craighckby-stack",
    actorDisplay: process.env.LOOP_OPERATOR_DISPLAY || "Project originator (craighckby-stack)",
    role,
    activity,
    summary,
    taskId: optionalString("taskId", 180),
    artifactPath: optionalString("artifactPath", 500),
    sourceUrl: optionalString("sourceUrl", 1000),
    sourceTitle: optionalString("sourceTitle", 300),
    sourceLicence: optionalString("sourceLicence", 120),
    verificationStatus: "not_applicable",
    dedupeKey,
  });
  if (!result.ok) {
    switch (result.reason) {
      case "unavailable":
        return NextResponse.json({
          saved: false,
          error: "provenance ledger is not ready (generate the Prisma client and push the schema, then restart)",
        }, { status: 503 });
      case "invalid":
        return NextResponse.json({
          saved: false,
          error: "event was rejected by ledger validation",
        }, { status: 400 });
      case "duplicate":
        return NextResponse.json({
          saved: false,
          error: "an event with this idempotency key is already recorded",
        }, { status: 409 });
      case "write-error":
        return NextResponse.json({
          saved: false,
          error: "ledger write failed",
          detail: result.detail,
        }, { status: 500 });
    }
  }
  return NextResponse.json({ saved: true }, { status: 201 });
}
