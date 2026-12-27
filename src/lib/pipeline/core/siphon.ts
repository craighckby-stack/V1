export interface SiphonSource {
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly label: string;
  readonly category: "orchestration" | "verification" | "runtime";
  readonly patterns: string[];
}

const SIPHON_SOURCES_ARRAY: readonly SiphonSource[] = [
  {
    id: "pattern-optimizer-helper",
    owner: "craighckby-stack",
    repo: "pattern-optimizer-helper",
    branch: "main",
    label: "Pattern Optimization Helper",
    category: "orchestration",
    patterns: [
      "AST Diff Gate Verification",
      "AES-GCM Encrypted Storage Helper",
      "Context Continuity Protocol",
      "Multi-Model Fallback Helper",
      "Modular Code Architecture",
    ],
  },
  {
    id: "verification-governance-helper",
    owner: "craighckby-stack",
    repo: "verification-governance-helper",
    branch: "main",
    label: "Security & Verification Helper",
    category: "verification",
    patterns: [
      "Tri-Loop Autonomous Refactoring",
      "Tree Fingerprint Saturation Guard",
      "Zero-Diff Code Saturation Check",
      "Consecutive Failure Skip List",
      "Shannon Entropy Secret Sanitizer",
      "Dual-Perspective Code Review",
    ],
  },
  {
    id: "clean-room-agents-helper",
    owner: "craighckby-stack",
    repo: "clean-room-agents-helper",
    branch: "main",
    label: "Modular Agent Engines Helper",
    category: "runtime",
    patterns: [
      "5-Pillar Clean Architecture",
      "Bounded ReAct Reasoning Loop",
      "In-Memory VFS Sandbox",
      "Session Context Compaction",
      "Multi-Agent Coordination Helper",
    ],
  },
];

export const SIPHON_SOURCES: readonly SiphonSource[] = SIPHON_SOURCES_ARRAY;

// Pre-calculate map for O(1) lookups
const SIPHON_SOURCE_MAP = new Map<string, SiphonSource>(
  SIPHON_SOURCES_ARRAY.map(source => [source.id, source])
);

// Pre-calculate default orchestration source ID for O(1) lookup in performArchitecturalVote
const ORCHESTRATION_SOURCE_ID = SIPHON_SOURCES_ARRAY.find(
  (source) => source.category === "orchestration"
)?.id;

export interface ArchitecturalVote {
  source: SiphonSource;
  score: number;
  rationale: string;
  recommendedPattern: string;
}

/**
 * Checks if the provided ID is a non-empty string.
 * @param id The ID to validate.
 * @returns True if valid, false otherwise.
 */
export function isSourceIdValid(id: unknown): id is string {
  return typeof id === "string" && id.trim() !== "";
}

/**
 * Checks if a SiphonSource exists by its ID without throwing an error.
 * @param id The unique identifier of the source to check.
 * @returns True if a matching SiphonSource is found, false otherwise.
 */
export function hasSource(id: string): boolean {
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error("Invalid input: id must be a non-empty string");
  }
  return SIPHON_SOURCE_MAP.has(id);
}

/**
 * Checks if a SiphonSource ID is present within the static array definition.
 * @param id The unique identifier of the source to check.
 * @returns True if the ID exists in the array, false otherwise.
 */
export function isSourceIdPresent(id: string): boolean {
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error("Invalid input: id must be a non-empty string");
  }
  return SIPHON_SOURCES_ARRAY.some(source => source.id === id);
}

/**
 * Checks if a SiphonSource object has a valid category defined in the union.
 * @param source The SiphonSource object to validate.
 * @returns True if the category is valid, false otherwise.
 */
export function isSourceCategoryValid(source: SiphonSource): boolean {
  return (
    source.category === "orchestration" ||
    source.category === "verification" ||
    source.category === "runtime"
  );
}

/**
 * performArchitecturalVote — HONEST NO-OP (audit 7 de-mock).
 *
 * The previous implementation was a MOCK SIMULATION: it matched keywords
 * (crypto/auth/token/key → 96; agent/loop/engine/prompt → 94; else → 92)
 * and returned hardcoded scores + rationale strings, which the manual
 * pipeline's Stage 0 then surfaced as "[STAGE 0] Selected pattern: X
 * (Confidence: 96%)" — presenting a hardcoded constant as a measured
 * confidence. That was dishonest: no measurement happened.
 *
 * The honest replacement returns a NEUTRAL vote: score 0, rationale
 * "no template selection — the LLM refactors directly", recommendedPattern
 * "Direct LLM Refactor". The manual pipeline's Stage 0 now logs this
 * honestly. The SIPHON_SOURCES catalog stays as a small reference list
 * (the three helper repos the system was built from), but it no longer
 * drives a fake selection.
 *
 * The interface is unchanged (returns ArchitecturalVote) so
 * unified-pipeline.ts and its type `patternVote`/`siphonVote` compile
 * without modification. A future real classifier (LLM-based, measured)
 * can replace this no-op; until then, nothing is pretending to measure.
 */
export function performArchitecturalVote(fileName: string, codeSnippet: string): ArchitecturalVote {
  if (typeof fileName !== "string" || fileName.trim() === "") {
    throw new Error(`Invalid input: fileName must be a non-empty string. Received: ${fileName}`);
  }
  if (typeof codeSnippet !== "string" || codeSnippet.trim() === "") {
    throw new Error("Invalid input: codeSnippet must be a non-empty string");
  }
  
  if (!ORCHESTRATION_SOURCE_ID) {
    throw new Error("Internal configuration error: SIPHON_SOURCES is empty or lacks an 'orchestration' category source. Cannot anchor the no-op vote.");
  }

  const defaultSource = SIPHON_SOURCE_MAP.get(ORCHESTRATION_SOURCE_ID);
  if (!defaultSource) {
    throw new Error(`Internal error: orchestration source ID ${ORCHESTRATION_SOURCE_ID} not found in map`);
  }

  return {
    source: defaultSource,
    score: 0,
    rationale:
      "no template selection — the LLM refactors this file directly (audit 7 de-mock: the prior keyword-classifier vote was a hardcoded simulation, not a measurement)",
    recommendedPattern: "Direct LLM Refactor",
  };
}

/**
 * Get a SiphonSource by its ID from the SIPHON_SOURCES catalog.
 * @param id The unique identifier of the source to find
 * @returns The matching SiphonSource
 * @throws Error if no source with the given ID is found
 */
export function getSiphonSourceById(id: string): SiphonSource {
  if (!isSourceIdValid(id)) {
    throw new Error("Invalid input: id must be a non-empty string");
  }
  
  const source = SIPHON_SOURCE_MAP.get(id);
  if (!source) {
    throw new Error(`No SiphonSource found with ID: ${id}`);
  }
  if (!isSourceCategoryValid(source)) {
    // This guards against corrupted data within the static array definition
    throw new Error(`Internal configuration error: SiphonSource ID ${id} has an invalid category.`);
  }
  return source;
}