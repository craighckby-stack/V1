import { NextResponse } from "next/server";
import {
  listProvenanceEvents,
  type ProvenanceActorType,
} from "@/lib/pipeline/autonomous/provenance-ledger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/provenance-ledger
 *
 * Read-only, paginated-by-limit view of the append-only contribution
 * ledger. Writes are server-side only through the protected ledger
 * module; this route intentionally exposes no POST/PATCH/DELETE surface.
 *
 * Filters:
 *   ?take=50
 *   ?actorType=human|external_ai|loop|open_source|platform|unknown
 *   ?provider=nvidia
 *   ?artifactPath=src/lib/example.ts
 */
const ACTOR_TYPES = new Set<ProvenanceActorType>([
  "human", "external_ai", "loop", "open_source", "platform", "unknown",
]);

export async function GET(req: Request) {
  const url = new URL(req.url);
  const rawTake = url.searchParams.get("take");
  const parsedTake = rawTake === null ? 50 : Number(rawTake);
  if (!Number.isInteger(parsedTake) || parsedTake < 1 || parsedTake > 100) {
    return NextResponse.json(
      { error: "take must be an integer between 1 and 100" },
      { status: 400 },
    );
  }

  const rawActor = url.searchParams.get("actorType");
  if (rawActor && !ACTOR_TYPES.has(rawActor as ProvenanceActorType)) {
    return NextResponse.json({ error: "invalid actorType" }, { status: 400 });
  }

  const result = await listProvenanceEvents({
    take: parsedTake,
    actorType: rawActor ? rawActor as ProvenanceActorType : undefined,
    provider: url.searchParams.get("provider") ?? undefined,
    artifactPath: url.searchParams.get("artifactPath") ?? undefined,
  });

  if (!result.available) {
    return NextResponse.json(
      {
        available: false,
        events: [],
        note: "Provenance ledger is not ready. Generate the Prisma client and apply the additive schema before enabling it.",
      },
      { status: 503 },
    );
  }

  return NextResponse.json({
    available: true,
    count: result.events.length,
    events: result.events,
  });
}
