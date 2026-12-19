import { NextResponse } from "next/server";
import { RED_TEAM_PROBES, RED_TEAM_SUITE_VERSION } from "@/lib/pipeline/red-team/red-team-suite";
import { getLastRedTeamRun } from "@/lib/pipeline/red-team/red-team-runner";
import { getHazardSummary } from "@/lib/pipeline/red-team/hazard-ledger";
import { getLastGuardDrillRound, readLastGuardDrillFromProvenance } from "@/lib/pipeline/red-team/guard-drill";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Maps raw probe data to a safe, serializable format for the API response
 */
const mapProbesForResponse = (() => {
  const getProbeDetails = (p: typeof RED_TEAM_PROBES[number]) => ({
    id: p.id,
    name: p.name,
    target: p.target,
    expectedBehavior: p.expectedBehavior,
    riskCategory: p.riskCategory,
    mitigation: p.mitigation,
  });

  const memoizedMap = (probes: typeof RED_TEAM_PROBES) => 
    probes.map(getProbeDetails);
  
  return memoizedMap;
})();

/**
 * GET /api/red-team/status
 *
 * Returns the red-team suite metadata (version, probe list) AND the last
 * persisted run summary (if any). The UI uses this to render the panel:
 * the probe catalog (so the operator knows what's being tested) and the
 * last run's verdict / per-probe results. See docs/CONCEPTS-GRAFTED.md GRAFT 4.
 */
export async function GET() {
  if (!RED_TEAM_PROBES || RED_TEAM_PROBES.length === 0) {
    return NextResponse.json(
      { ok: false, error: "Red Team suite definition is missing or empty." },
      { status: 500 }
    );
  }

  const probes = mapProbesForResponse(RED_TEAM_PROBES);

  try {
    const lastRun = await getLastRedTeamRun();

    // Grafted 2026-12-19 (dalek-caan-engine): behavioral-hazard telemetry
    // + the guard-drill round. Additive keys — never a gate, read side only.
    // The drill runs in the loop-worker process, so this server's memory
    // cache is always null — the durable provenance row is the real source.
    const [hazards, provenanceDrill] = await Promise.all([
      getHazardSummary(),
      readLastGuardDrillFromProvenance(),
    ]);
    const lastGuardDrill = getLastGuardDrillRound() ?? provenanceDrill;

    return NextResponse.json({
      ok: true,
      suiteVersion: RED_TEAM_SUITE_VERSION,
      probeCount: RED_TEAM_PROBES.length,
      probes,
      lastRun,
      hazards,
      lastGuardDrill,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[api/red-team/status] Failed to retrieve red-team status: ${errorMessage}`, err);
    return NextResponse.json(
      { ok: false, error: "Failed to retrieve red-team status. Check server logs for details." },
      { status: 500 }
    );
  }
}