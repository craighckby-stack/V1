import { NextResponse } from "next/server";
import { SIPHON_SOURCES, SiphonSource } from "@/lib/pipeline/core/siphon";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface CatalogEntry {
  source: SiphonSource;
  count: number;
  complianceStandard: string;
  status: string;
}

interface InvalidSource {
  index: number;
  reason: string;
}

type ValidationResult = CatalogEntry | InvalidSource;

function validateSource(source: unknown, index: number): ValidationResult {
  if (!source) {
    return { index, reason: "Source element is null or undefined." } as InvalidSource;
  }

  // Safely check if source conforms to SiphonSource structure before accessing properties
  if (typeof source !== 'object' || source === null) {
    return { index, reason: "Source element is not an object." } as InvalidSource;
  }

  const patterns = (source as SiphonSource).patterns;

  if (!patterns || !Array.isArray(patterns)) {
    return { index, reason: "Source is missing 'patterns' array or 'patterns' is not an array." } as InvalidSource;
  }

  if (patterns.length === 0) {
    return { index, reason: "Source patterns array is empty." } as InvalidSource;
  }

  // Check all patterns for validity
  const hasInvalidPattern = patterns.some(p => typeof p !== 'string');
  if (hasInvalidPattern) {
    return { index, reason: "One or more patterns in the source array are not strings." } as InvalidSource;
  }

  // Source is valid, construct CatalogEntry
  return {
    source: source as SiphonSource,
    count: patterns.length,
    complianceStandard: "AST Diff Gate + Shannon Entropy Sanitizer",
    status: "configured",
  } as CatalogEntry;
}

function getValidCatalogEntries(sources: unknown[]): { validSources: CatalogEntry[], invalidSources: InvalidSource[] } {
  const results = sources.map((source, i) => validateSource(source, i));

  const validSources: CatalogEntry[] = [];
  const invalidSources: InvalidSource[] = [];

  results.forEach(result => {
    if ('source' in result && 'count' in result) { // Type guard for CatalogEntry
      validSources.push(result as CatalogEntry);
    } else if ('index' in result && 'reason' in result) { // Type guard for InvalidSource
      invalidSources.push(result as InvalidSource);
    }
  });
  
  return { validSources, invalidSources };
}

const _getInvalidSourceCount = (sources: unknown[]): number => {
    const results = sources.map((source, i) => validateSource(source, i));
    return results.filter(result => 'index' in result && 'reason' in result).length;
};

/**
 * GET /api/engines/catalog
 * Lists every siphon (architectural template) source available to the pipeline.
 */
export async function GET() {
  const INTERNAL_SERVER_ERROR_STATUS = 500;
  const BAD_REQUEST_STATUS = 400;
  if (!SIPHON_SOURCES) {
    return NextResponse.json(
      { error: "Catalog sources not available: SIPHON_SOURCES is undefined or null. Check pipeline initialization." },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }

  if (!Array.isArray(SIPHON_SOURCES)) {
    return NextResponse.json(
      { error: "SIPHON_SOURCES must be an array, received type: " + typeof SIPHON_SOURCES },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }

  if (SIPHON_SOURCES.length === 0) {
    return NextResponse.json({ sources: [] });
  }

  const { validSources, invalidSources } = getValidCatalogEntries(SIPHON_SOURCES);

  if (invalidSources.length > 0) {
    return NextResponse.json(
      { 
        error: "Input validation failed: One or more siphon sources are invalid.", 
        invalidSources: invalidSources
      },
      { status: BAD_REQUEST_STATUS }
    );
  }
    
  return NextResponse.json({ sources: validSources });
}