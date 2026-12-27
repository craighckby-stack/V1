import { NextResponse } from "next/server";
import { buildBenchmarkReport } from "@/lib/pipeline/autonomous/benchmark";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const INTERNAL_SERVER_ERROR_STATUS = 500;

// Helper to format error responses
function formatErrorResponse(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

// Helper to return successful JSON response
function returnNextResponse(report: BenchmarkReport): NextResponse {
  return NextResponse.json(report);
}

// Define type for the report
type BenchmarkReport = Record<string, unknown>;

export async function GET() {
  try {
    const report = await buildBenchmarkReport();

    // Early 503 if report is null/undefined
    if (report === null || report === undefined) {
      return formatErrorResponse(503, "benchmark unavailable: corpus read failed or report generation returned no data");
    }

    // Validate that report is a non‑empty object
    if (typeof report !== "object" || Object.keys(report).length === 0) {
      return formatErrorResponse(503, "benchmark unavailable: generated report is empty");
    }

    // Success path
    return returnNextResponse(report);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Error generating benchmark report:", errorMessage);
    return formatErrorResponse(INTERNAL_SERVER_ERROR_STATUS, "internal server error while generating benchmark report. Check server logs for details.");
  }
}