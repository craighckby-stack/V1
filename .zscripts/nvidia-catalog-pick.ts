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

interface NvidiaConfig {
  apiKey: string;
  model: string;
}

interface ProbeResult {
  model: string;
  isLive: boolean;
}

interface ProbeConfig {
  maxProbes: number;
  minLiveAlternates: number;
}

const probeConfig: ProbeConfig = {
  maxProbes: MAX_PROBES,
  minLiveAlternates: 3,
};

async function getStoredConfig(): Promise<NvidiaConfig | null> {
  const cfg = await getNvidiaConfig();
  if (!cfg) {
    console.error("NVIDIA not configured (no stored key) — nothing to pick.");
    process.exitCode = 1;
    return null;
  }
  console.log("stored key: present (not shown); current model:", cfg.model);
  return cfg;
}

async function getCatalogModels(apiKey: string): Promise<string[]> {
  const ids = await listNvidiaCatalogModels(apiKey);
  if (!ids.length) {
    console.error("catalog list failed (unreachable or unauthorized) — nothing to pick.");
    process.exitCode = 1;
    return [];
  }
  console.log(`catalog size: ${ids.length} models`);
  return ids;
}

async function probeModels(apiKey: string, candidates: string[]): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  let probed = 0;
  
  for (const model of candidates) {
    if (probed >= probeConfig.maxProbes) break;
    probed++;
    const isLive = await probeNvidiaModelAlive(apiKey, model);
    console.log(`probe [${probed}/${probeConfig.maxProbes}] ${model}: ${isLive ? "LIVE" : "dead/unreachable"}`);
    results.push({ model, isLive });
    
    const liveCount = results.filter(r => r.isLive).length;
    if (liveCount >= probeConfig.minLiveAlternates) break;
  }
  
  return results;
}

async function saveLiveModel(liveModels: string[]): Promise<void> {
  if (!liveModels.length) {
    console.error("no live model found among the probed candidates — NOT saving; operator must pick manually.");
    process.exitCode = 1;
    return;
  }

  const winner = liveModels[0];
  await db.llmConfig.update({
    where: { id: "singleton" },
    data: { nvidiaModel: winner, nvidiaLastError: null },
  });
  console.log(`SAVED nvidiaModel = ${winner} (nvidiaLastError cleared); live alternates: ${liveModels.slice(1).join(", ") || "none probed"}`);
}

async function main(): Promise<void> {
  const cfg = await getStoredConfig();
  if (!cfg) return;
  
  const ids = await getCatalogModels(cfg.apiKey);
  if (!ids.length) return;
  
  const candidates = rankNvidiaCatalogCandidates(ids, cfg.model);
  console.log(`chat-capable candidates (scored, current excluded): ${candidates.length}`);
  console.log("probe order (top 12):", candidates.slice(0, 12).join(", "));
  
  const probeResults = await probeModels(cfg.apiKey, candidates);
  const liveModels = probeResults
    .filter(result => result.isLive)
    .map(result => result.model);
  
  await saveLiveModel(liveModels);
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e: unknown) => {
    console.error("catalog pick failed:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  });