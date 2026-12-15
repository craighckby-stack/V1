/**
 * nvidia-catalog-pick — operator companion to the NVIDIA tier-1 leg's
 * AUTO-SWAP self-heal (nvidia-direct.ts). The loop swaps automatically
 * on a dead model; this script is the manual/inspection variant:
 *
 *   1. reads the STORED key from the DB (server-side only — never printed),
 *   2. queries the live catalog (GET /v1/models, via listNvidiaCatalogModels),
 *   3. ranks the chat-capable ids (rankNvidiaCatalogCandidates — same
 *      scoring the auto-swap uses),
 *   4. probes candidates with the tribunal-style guided_json probe
 *      (probeNvidiaModelAlive — the discriminator that caught Lightning
 *      30B passing a naive probe but failing the real call shape),
 *   5. persists the FIRST LIVE model to LlmConfig.nvidiaModel and clears
 *      nvidiaLastError so the panel status line recovers.
 *
 * The running dev server re-reads the config on every recovery probe
 * (60s cadence), so the in-memory dead-model cooldown self-clears within
 * a minute of this script's write — no restart needed.
 *
 * Run: bun .zscripts/nvidia-catalog-pick.ts
 */
import { db } from "@/lib/db";
import {
  getNvidiaConfig,
  listNvidiaCatalogModels,
  rankNvidiaCatalogCandidates,
  probeNvidiaModelAlive,
} from "@/lib/pipeline/llm/nvidia-direct";

const MAX_PROBES = 5; // rate-limit friendly: never more than 5 probe calls

async function main(): Promise<void> {
  const cfg = await getNvidiaConfig();
  if (!cfg) {
    console.error("NVIDIA not configured (no stored key) — nothing to pick.");
    process.exitCode = 1;
    return;
  }
  console.log("stored key: present (not shown); current model:", cfg.model);

  const ids = await listNvidiaCatalogModels(cfg.apiKey);
  if (!ids.length) {
    console.error("catalog list failed (unreachable or unauthorized) — nothing to pick.");
    process.exitCode = 1;
    return;
  }
  console.log(`catalog size: ${ids.length} models`);

  const candidates = rankNvidiaCatalogCandidates(ids, cfg.model);
  console.log(`chat-capable candidates (scored, current excluded): ${candidates.length}`);
  console.log("probe order (top 12):", candidates.slice(0, 12).join(", "));

  const live: string[] = [];
  let probed = 0;
  for (const model of candidates) {
    if (probed >= MAX_PROBES) break;
    probed++;
    const ok = await probeNvidiaModelAlive(cfg.apiKey, model);
    console.log(`probe [${probed}/${MAX_PROBES}] ${model}: ${ok ? "LIVE" : "dead/unreachable"}`);
    if (ok) live.push(model);
    if (live.length >= 3) break; // winner + 2 documented alternates is enough
  }

  if (!live.length) {
    console.error("no live model found among the probed candidates — NOT saving; operator must pick manually.");
    process.exitCode = 1;
    return;
  }

  const winner = live[0];
  await db.llmConfig.update({
    where: { id: "singleton" },
    data: { nvidiaModel: winner, nvidiaLastError: null },
  });
  console.log(`SAVED nvidiaModel = ${winner} (nvidiaLastError cleared); live alternates: ${live.slice(1).join(", ") || "none probed"}`);
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e: unknown) => {
    console.error("catalog pick failed:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
