/**
 * wen-harvest-apply.ts — apply the VERIFIED harvest set to wEn's
 * `main-evolution` branch using the loop's own target primitives
 * (ensureTargetBranch + commitTargetFile). NEVER touches `main`.
 *
 * Every file was cleaned/verified locally before this step:
 *   - 2 TS files repaired (comment-swallowed decls,  artifact,
 *     invalid "T is T" alias, GuardResult predicates) — strict-compile PASS
 *   - auto-test-core.ts dep-verified against fetched wEn main tree — PASS
 *   - 3 JSON files JSON.parse-validated — PASS
 *   - migration .prisma scanned for broken @@index — clean
 * SKIPPED (broken in source): prisma/types/prisma.enums.ts (Prisma DSL in
 *   a .ts file + broken @@index), scripts/verify-v1-audit-temp.ts
 *   (unterminated string literal L79 — unrepairable mangle).
 */
import { appendFileSync, readFileSync, writeFileSync } from "fs";
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { ensureTargetBranch, commitTargetFile, listTargetBranches } from "../src/lib/pipeline/target/target-github";
import { logError, logInfo } from "./utils/logger";
import { readFileSync as readFile, writeFileSync as writeFile } from "./utils/file-utils";
import { HarvestEntry } from "./types/harvest-types";

const REPO = "craighckby-stack/wEn";
const EVOLUTION_BRANCH = "main-evolution";
const BASE = "main";
const H = "/home/z/my-project/.zscripts/wen-harvest";

const HARVEST: HarvestEntry[] = [
  { localFile: `${H}/enhanced-types-pipeline__src_lib_v1_mutation-types.ts`, targetPath: "src/lib/v1/mutation-types.ts", fromBranch: "enhanced-types-pipeline", note: "cleaned: stripped trailing  artifact; strict-tsc PASS" },
  { localFile: `${H}/enhanced-mutation-types__src_app_api_brain_schema_index.ts`, targetPath: "src/app/api/brain/schema/index.ts", fromBranch: "enhanced-mutation-types", note: "repaired: comment-swallowed MutationStatus/SchemaValidation decls, invalid 'T is T' alias -> type predicates; strict-tsc PASS" },
  { localFile: `${H}/refactor_auto-test-standalone__src_lib_v1_auto-test-core.ts`, targetPath: "src/lib/v1/auto-test-core.ts", fromBranch: "refactor/auto-test-standalone", note: "dep-verified: compiled clean against mutation-guard fetched from wEn main (strict, stubbed next/server)" },
  { localFile: `${H}/enhanced-env-documentation__docs_ENVIRONMENT_VARIABLES.md`, targetPath: "docs/ENVIRONMENT_VARIABLES.md", fromBranch: "enhanced-env-documentation", note: "docs-only, new file" },
  { localFile: `${H}/enhanced-safety-schema__loop-state_schemas_v1-safety.schema.json`, targetPath: "loop-state/schemas/v1-safety.schema.json", fromBranch: "enhanced-safety-schema", note: "real JSON Schema, JSON.parse PASS" },
  { localFile: `${H}/enhanced-observability-v2_1__loop-state_last-run.schema.json`, targetPath: "loop-state/last-run.schema.json", fromBranch: "enhanced-observability-v2.1", note: "v2.1 enriched last-run reference record, JSON.parse PASS" },
  { localFile: `${H}/enhanced-insights-schema__loop-state_external-insights.schema.json`, targetPath: "loop-state/external-insights.schema.json", fromBranch: "enhanced-insights-schema", note: "curated external-insight records (CWE/OWASP-remediation shape), JSON.parse PASS" },
  { localFile: `${H}/enhanced-prisma-schema-v1__prisma_schema-migration-prisma-v1.prisma`, targetPath: "prisma/schema-migration-prisma-v1.prisma", fromBranch: "enhanced-prisma-schema-v1", note: "static migration reference (never auto-applied), @@index scan clean" },
  { localFile: `${H}/orchestra-documentation-enhanced__src_app_api_evolution_orchestra_ARCHITECTURE.md`, targetPath: "src/app/api/evolution/orchestra/ARCHITECTURE.md", fromBranch: "orchestra-documentation-enhanced", note: "ASCII architecture diagram, clean UTF-8" },
];

async function main(): Promise<void> {
  try {
    const token = await resolveTargetToken();
    if (!token) { 
      logError("FATAL: no stored PAT");
      process.exit(1);
    }

    const brList = await listTargetBranches(REPO, token);
    const existing = brList.ok ? brList.branches.map((b: { name: string }) => b.name) : [];
    logInfo(`existing branches contain main-evolution: ${existing.includes(EVOLUTION_BRANCH)} (${existing.filter(b => b.includes("evolution")).length} evolution branches)`);

    const ensure = await ensureTargetBranch(REPO, EVOLUTION_BRANCH, BASE, token);
    if (!ensure.ok) { 
      logError(`FATAL: cannot ensure ${EVOLUTION_BRANCH}: ${ensure.error}`);
      process.exit(1);
    }
    logInfo(`branch ${EVOLUTION_BRANCH} ensured from ${BASE}\n`);

    const results: Array<{ path: string; fromBranch: string; ok: boolean; sha?: string; error?: string }> = [];
    for (const h of HARVEST) {
      try {
        const content = readFile(h.localFile, "utf8");
        const msg = `harvest(wEn-branch-analysis): graft ${h.targetPath} from ${h.fromBranch} — ${h.note} [operator-approved via LOOP harvest, ${new Date().toISOString().slice(0, 10)}]`;
        const r = await commitTargetFile({
          repo: REPO,
          path: h.targetPath,
          branch: EVOLUTION_BRANCH,
          content,
          message: msg,
          token,
        });
        results.push({ path: h.targetPath, fromBranch: h.fromBranch, ok: r.ok, sha: r.commitSha, error: r.error });
        logInfo(`${r.ok ? "COMMIT " : "FAIL   "} ${h.targetPath} ${r.ok ? r.commitSha?.slice(0, 10) : "| " + (r.error ?? "").slice(0, 120)}`);
      } catch (error) {
        logError(`Error processing ${h.targetPath}: ${error}`);
        results.push({ path: h.targetPath, fromBranch: h.fromBranch, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }

    writeFile(`${H}/harvest-applied.json`, JSON.stringify({
      at: new Date().toISOString(),
      repo: REPO,
      branch: EVOLUTION_BRANCH,
      base: BASE,
      applied: results,
      skipped: [
        { path: "prisma/types/prisma.enums.ts", reason: "Prisma DSL inside a .ts file + broken '@@index(utationsApplied...]' — would poison typecheck" },
        { path: "scripts/verify-v1-audit-temp.ts", reason: "unterminated string literal L79 + cascading syntax errors — unrepairable mangle" },
      ],
    }, null, 2));
    
    appendFileSync("/home/z/my-project/.zscripts/harvest-results.jsonl",
      JSON.stringify({ t: new Date().toISOString(), event: "wen-harvest-applied", repo: REPO, branch: EVOLUTION_BRANCH, ok: results.filter(r => r.ok).length, fail: results.filter(r => !r.ok).length }) + "\n");
    
    logInfo(`\napplied ${results.filter(r => r.ok).length}/${HARVEST.length} — manifest: ${H}/harvest-applied.json`);
  } catch (error) {
    logError(`FATAL: ${error}`);
    process.exit(1);
  }
}

main().catch(e => { 
  logError("FATAL:", e); 
  process.exit(1); 
});