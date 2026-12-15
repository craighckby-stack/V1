/**
 * wen-harvest-fetch.ts — fetch candidate enhancement files from wEn branches.
 * READ-ONLY on GitHub; writes fetched content to .zscripts/wen-harvest/ for
 * operator review. Never prints the PAT.
 */
import { mkdirSync, writeFileSync } from "fs";
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { fetchTargetFile } from "../src/lib/pipeline/target/target-github";

const REPO = "craighckby-stack/wEn";
const OUT_DIR = "/home/z/my-project/.zscripts/wen-harvest";

// [branch, path] — the concrete added-file delta per enhancement branch
const CANDIDATES: Array<[string, string]> = [
  ["enhanced-env-documentation", "docs/ENVIRONMENT_VARIABLES.md"],
  ["enhanced-insights-schema", "loop-state/external-insights.schema.json"],
  ["enhanced-observability-v2.1", "loop-state/last-run.schema.json"],
  ["enhanced-safety-schema", "loop-state/schemas/v1-safety.schema.json"],
  ["enhanced-prisma-schema-v1", "prisma/schema-migration-prisma-v1.prisma"],
  ["enhanced-types-pipeline", "src/lib/v1/mutation-types.ts"],
  ["enhanced-mutation-types", "src/app/api/brain/schema/index.ts"],
  ["enhanced-audit-scaffolding", "scripts/verify-v1-audit-temp.ts"],
  ["enhanced-prisma-schema", "prisma/types/prisma.enums.ts"],
  ["orchestra-documentation-enhanced", "src/app/api/evolution/orchestra/ARCHITECTURE.md"],
  ["refactor/auto-test-standalone", "src/lib/v1/auto-test-core.ts"],
];

async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log("FATAL: no stored PAT"); process.exit(1); }
  mkdirSync(OUT_DIR, { recursive: true });

  const manifest: Array<{ branch: string; path: string; ok: boolean; bytes: number; error?: string; outFile: string }> = [];
  for (const [branch, path] of CANDIDATES) {
    const res = await fetchTargetFile(REPO, path, branch, token);
    const slug = branch.replace(/[^a-z0-9-]/gi, "_") + "__" + path.replace(/[^a-z0-9.-]/gi, "_");
    const outFile = `${OUT_DIR}/${slug}`;
    if (res.ok) {
      writeFileSync(outFile, res.file.content);
      manifest.push({ branch, path, ok: true, bytes: res.file.content.length, outFile });
      console.log(`OK   ${branch} :: ${path} (${res.file.content.length}B)`);
    } else {
      manifest.push({ branch, path, ok: false, bytes: 0, error: res.error, outFile });
      console.log(`FAIL ${branch} :: ${path} — ${res.error}`);
    }
  }
  writeFileSync(`${OUT_DIR}/manifest.json`, JSON.stringify(manifest, null, 2));
  const okCount = manifest.filter((m) => m.ok).length;
  console.log(`\nfetched ${okCount}/${CANDIDATES.length} -> ${OUT_DIR}`);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
