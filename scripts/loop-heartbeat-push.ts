/**
 * loop-heartbeat-push — pushes the sandbox loop's live status to the deployed
 * site's public sink (option 3, operator-approved 2027-01-02).
 *
 * Reads the same read-only endpoints the dashboard uses (:3000 proxies),
 * curates a non-sensitive payload, and POSTs it to
 * $LOOP_HEARTBEAT_URL (default: the deployed site) with the shared
 * $LOOP_HEARTBEAT_TOKEN. Fail-soft: always exits 0, prints one line.
 *
 * Scheduled via the platform cron (5-min cadence). Never prints tokens.
 */

const DEV = "http://localhost:3000";
const WORKER = "http://localhost:3004";
const URL_DEFAULT = "https://helper-evolution-cdx3.zai-ai.site/api/public/loop-heartbeat";

async function getJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

async function main(): Promise<void> {
  const token = process.env.LOOP_HEARTBEAT_TOKEN;
  const target = process.env.LOOP_HEARTBEAT_URL || URL_DEFAULT;
  if (!token) {
    console.log("[heartbeat-push] skipped — LOOP_HEARTBEAT_TOKEN not set in sandbox .env");
    return;
  }

  // Gather from the read-only proxies (never mutate anything here).
  const [health, autonomous, selfEnhance] = await Promise.all([
    getJson(`${WORKER}/health`),
    getJson(`${DEV}/api/autonomous/status`),
    getJson(`${DEV}/api/self-enhance/status`),
  ]) as [
    { ok: boolean; running: boolean; continuous: boolean; pid: number },
    {
      status: string;
      livePhase: string;
      config: { mode: string; targetRepo: string; branch: string };
      stats: { totalRuns: number; lastRunTime: string | null };
      logs: { timestamp: string; message: string; type: string }[];
    },
    {
      running: boolean;
      stats: {
        totalScanned: number;
        totalEnhanced: number;
        totalPushed: number;
        cyclesCompleted: number;
        lastEnhancementAt: string | null;
      };
      logs: { timestamp: string; message: string; type: string }[];
    },
  ];

  const payload = {
    pushedAt: new Date().toISOString(),
    worker: {
      ok: Boolean(health?.ok),
      running: Boolean(health?.running),
      continuous: Boolean(health?.continuous),
      pid: Number(health?.pid ?? 0),
    },
    // Operator state chips for the public console (2027-01-02). Read
    // straight from the wipe-proof state files — the pusher stays
    // dependency-light (no Prisma, no duress imports).
    flags: {
      freeze: await (async () => {
        try {
          const raw = await import("node:fs/promises");
          const txt = await raw.readFile(
            "/home/z/my-project/.git/info/loop-mutation-freeze.json",
            "utf8"
          );
          return JSON.parse(txt).frozen === true;
        } catch {
          return false;
        }
      })(),
      unrestricted: await (async () => {
        try {
          const raw = await import("node:fs/promises");
          const txt = await raw.readFile(
            "/home/z/my-project/.git/info/loop-unrestricted-files.json",
            "utf8"
          );
          return JSON.parse(txt).enabled === true;
        } catch {
          return false;
        }
      })(),
    },
    autonomous: {
      status: String(autonomous?.status ?? "unknown"),
      livePhase: String(autonomous?.livePhase ?? "unknown"),
      mode: String(autonomous?.config?.mode ?? "unknown"),
      targetRepo: String(autonomous?.config?.targetRepo ?? "unknown"),
      branch: String(autonomous?.config?.branch ?? "unknown"),
      totalRuns: Number(autonomous?.stats?.totalRuns ?? 0),
      lastRunTime: autonomous?.stats?.lastRunTime ?? null,
    },
    selfEnhance: {
      running: Boolean(selfEnhance?.running),
      totalScanned: Number(selfEnhance?.stats?.totalScanned ?? 0),
      totalEnhanced: Number(selfEnhance?.stats?.totalEnhanced ?? 0),
      totalPushed: Number(selfEnhance?.stats?.totalPushed ?? 0),
      cyclesCompleted: Number(selfEnhance?.stats?.cyclesCompleted ?? 0),
      lastEnhancementAt: selfEnhance?.stats?.lastEnhancementAt ?? null,
    },
    logs: [...(selfEnhance?.logs ?? []), ...(autonomous?.logs ?? [])].slice(-6),
  };

  const res = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json", "x-heartbeat-token": token },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const bodyText = await res.text();
  console.log(
    `[heartbeat-push] ${res.status} → ${target} (${bodyText.slice(0, 120)})`
  );
}

main().catch((e: Error) => {
  console.log(`[heartbeat-push] failed (fail-soft): ${(e as Error).message.slice(0, 120)}`);
});
