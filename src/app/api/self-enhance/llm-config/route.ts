import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { geminiHealthSnapshot } from "@/lib/pipeline/llm/gemini-direct";
import { nvidiaHealthSnapshot, verifyNvidiaKey, isNvidiaDegradedFunctionBody } from "@/lib/pipeline/llm/nvidia-direct";
import { isSealedEnvelope, sealToken } from "@/lib/pipeline/crypto/token-vault";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SINGLETON_ID = "singleton";

/** GET — public view (key NEVER included). Reports both NVIDIA and Gemini
 *  leg status. The providerOrder field surfaces the live chain order so
 *  the UI can render "nvidia → gemini → z.ai" or the collapsed forms. */
export async function GET() {
  const row = await db.llmConfig.findUnique({ where: { id: SINGLETON_ID } });

  // In-memory health snapshots — zero I/O, safe on every poll.
  const geminiHealth = geminiHealthSnapshot();
  const nvidiaHealth = nvidiaHealthSnapshot();

  if (!row) {
    return NextResponse.json({
      configured: false,
      providerOrder: "z.ai", // Default order when no config exists
      nvidia: { configured: false, health: nvidiaHealth },
      gemini: { configured: false, health: geminiHealth },
    }, { status: 404 }); // Explicitly return 404 if config is missing
  }

  const nvidiaConfigured = !!row.nvidiaApiKey;
  const geminiConfigured = !!row.geminiApiKey;

  // Lazy at-rest migration (audit 2026-12-04): LLM provider keys were
  // historically stored plaintext. sealToken is idempotent (envelope in →
  // unchanged), so rewriting here converts legacy plaintext to sealed
  // envelopes on the first GET after deployment. The call path reads via
  // openToken, which passes legacy plaintext through unchanged either way.
  try {
    const needsMigration =
      (row.nvidiaApiKey && !isSealedEnvelope(row.nvidiaApiKey)) ||
      (row.geminiApiKey && !isSealedEnvelope(row.geminiApiKey));
    if (needsMigration) {
      await db.llmConfig.update({
        where: { id: SINGLETON_ID },
        data: {
          nvidiaApiKey: sealToken(row.nvidiaApiKey),
          geminiApiKey: sealToken(row.geminiApiKey),
        },
      });
    }
  } catch {
    /* migration is best-effort — plaintext passthrough still works */
  }

  // Live provider chain order. The actual call path in agent-llm.ts
  // always tries NVIDIA first when configured, then Gemini, then Z.AI.
  const legs: string[] = [];
  if (nvidiaConfigured) legs.push("nvidia");
  if (geminiConfigured) legs.push("gemini");
  legs.push("z.ai");
  const providerOrder = legs.join(" → ");

  return NextResponse.json({
    configured: geminiConfigured, // legacy field kept for the existing UI panel
    model: row.geminiModel,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastError: row.lastError,
    providerOrder,
    // NVIDIA leg — surfaced separately so the panel can render its
    // own status block (model id, last-used, last-error, breakers).
    nvidia: {
      configured: nvidiaConfigured,
      model: row.nvidiaModel || "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      lastUsedAt: row.nvidiaLastUsedAt?.toISOString() ?? null,
      lastError: row.nvidiaLastError,
      health: nvidiaHealth,
    },
    gemini: {
      configured: geminiConfigured,
      model: row.geminiModel,
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      lastError: row.lastError,
      health: geminiHealth,
    },
  });
}

/** POST — verify + persist either a Gemini or an NVIDIA key.
 *
 *  The body selects which leg to update via the `kind` field:
 *    { kind: "gemini", geminiApiKey, model, forceSave? }
 *    { kind: "nvidia", nvidiaApiKey, model, forceSave? }
 *  Omitting `kind` defaults to "gemini" for backwards compatibility
 *  with the existing panel's POST body.
 */
export async function POST(req: Request) {
  let body: {
    kind?: "gemini" | "nvidia";
    geminiApiKey?: string;
    nvidiaApiKey?: string;
    model?: string;
    forceSave?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  const kind = body.kind ?? "gemini";

  // ── NVIDIA leg ──────────────────────────────────────────────────────
  if (kind === "nvidia") {
    return handleNvidiaPost(body);
  }

  // ── Gemini leg (historical path) ────────────────────────────────────
  return handleGeminiPost(body);
}

async function handleNvidiaPost(body: {
  nvidiaApiKey?: string;
  model?: string;
  forceSave?: boolean;
}) {
  const key = (body.nvidiaApiKey ?? "").trim();
  const model = (body.model ?? "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning").trim();
  const forceSave = !!body.forceSave;

  if (!key) {
    return NextResponse.json({ ok: false, error: "Missing nvidiaApiKey" }, { status: 400 });
  }
  // NVIDIA keys start with "nvapi-" and are ~70 chars. Be lenient on
  // length but reject obviously malformed input (no whitespace, 20+).
  if (key.length < 20 || /\s/.test(key)) {
    return NextResponse.json({ ok: false, error: "Key looks malformed (expected 20+ chars, no whitespace)" }, { status: 400 });
  }

  // Verify the key with a guided_json probe — the same call shape the
  // tribunal makes. A 3-token "say OK" probe was NOT enough: live proof,
  // nemotron-3.5-lightning-30b-a3b passed it but returned EMPTY content
  // on the guided path (verify hardening, 2026-12-15). A 410/404/400-
  // DEGRADED here means the model id is dead — the operator (or the
  // loop's catalog auto-swap) needs a current id from the catalog.
  const verify = await verifyNvidiaKey(key, model);

  // Key works RIGHT NOW — fall through to save below.
  if (verify.ok) {
    await db.llmConfig.upsert({
      where: { id: SINGLETON_ID },
      update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: null },
      // geminiApiKey: "" — the schema's @default("") only applies on
      // fresh databases; an existing db (pre-NVIDIA) has geminiApiKey
      // as a NOT NULL column with no default. The first NVIDIA-only
      // save (no Gemini key yet) needs to supply it explicitly so the
      // create path doesn't fail on the missing required field.
      create: {
        id: SINGLETON_ID,
        geminiApiKey: "",
        nvidiaApiKey: sealToken(key),
        nvidiaModel: model,
      },
    });
    return NextResponse.json({ ok: true, kind: "nvidia", model, verified: true });
  }

  // 429 (quota) — key is valid, save anyway so the loop uses it when
  // quota resets.
  if (verify.status === 429) {
    await db.llmConfig.upsert({
      where: { id: SINGLETON_ID },
      update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: `429 quota cooling (key valid)` },
      create: { id: SINGLETON_ID, geminiApiKey: "", nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: `429 quota cooling (key valid)` },
    });
    return NextResponse.json({
      ok: true,
      kind: "nvidia",
      model,
      verified: false,
      warning: `Key accepted by NVIDIA but the catalog is rate-cooling (429). Key saved — the loop will use it when the rate limit clears.`,
    });
  }

  // 410 / 404 — the MODEL ID is dead/gone, but the KEY might be fine.
  // 400 with a "DEGRADED function cannot be invoked" body is the same
  // condition via a different status — NVIDIA's hosted catalog returns
  // this when a preview model's window closes (the model is still
  // listed but the platform marked its function DEGRADED). The operator
  // needs to swap the model id. forceSave lets them store the key with
  // the dead model id so they can update the model later (though usually
  // they'd just paste both at once).
  const isModelEol =
    verify.status === 410 ||
    verify.status === 404 ||
    (verify.status === 400 && isNvidiaDegradedFunctionBody(verify.error));
  if (isModelEol) {
    const reason =
      verify.status === 410
        ? "end-of-life"
        : verify.status === 404
          ? "not found"
          : "degraded (function cannot be invoked — preview window likely closed)";
    const msg = `Model '${model}' is ${reason} on the NVIDIA catalog. The key may still be valid — pick a current model id from build.nvidia.com and try again.`;
    if (forceSave) {
      await db.llmConfig.upsert({
        where: { id: SINGLETON_ID },
        update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg },
        create: { id: SINGLETON_ID, geminiApiKey: "", nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg },
      });
      return NextResponse.json({ ok: true, kind: "nvidia", model, verified: false, forceSaved: true, warning: msg });
    }
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  // 401 / 403 — the KEY is bad. Saving it would just make every loop
  // call fail at the NVIDIA leg before falling through to Gemini.
  // forceSave lets the operator store it anyway (the chain will
  // route around it), but without forceSave we reject.
  if (verify.status === 401 || verify.status === 403) {
    const msg = `NVIDIA rejected the key (${verify.status}): ${verify.error ?? "unauthorized"}. Check the key at build.nvidia.com (profile → API keys → generate).`;
    if (forceSave) {
      await db.llmConfig.upsert({
        where: { id: SINGLETON_ID },
        update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg },
        create: { id: SINGLETON_ID, geminiApiKey: "", nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg },
      });
      return NextResponse.json({ ok: true, kind: "nvidia", model, verified: false, forceSaved: true, warning: msg });
    }
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  // 200-but-empty — the model id ANSWERS but returns empty content on a
  // guided_json call (verify hardening, 2026-12-15: live proof —
  // nemotron-3.5-lightning-30b-a3b). Half-broken: existence probes pass,
  // the loop's tribunal/refactor calls all fail with "empty content".
  // Same operator guidance as a dead model: pick a different id.
  if (verify.status === 200) {
    const msg = `Model '${model}' answered the verify probe but returned EMPTY content on a guided_json call — it cannot serve the loop's tribunal/refactor calls. Pick a different model id from build.nvidia.com.`;
    if (forceSave) {
      await db.llmConfig.upsert({
        where: { id: SINGLETON_ID },
        update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg.slice(0, 200) },
        create: { id: SINGLETON_ID, geminiApiKey: "", nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: msg.slice(0, 200) },
      });
      return NextResponse.json({ ok: true, kind: "nvidia", model, verified: false, forceSaved: true, warning: msg });
    }
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  // Network error / unknown HTTP status. With forceSave, store the key
  // anyway — the catalog may be temporarily unreachable from this
  // network (though HK egress should be fine, unlike Google).
  if (forceSave) {
    await db.llmConfig.upsert({
      where: { id: SINGLETON_ID },
      update: { nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: `Verify failed (${verify.status ?? "network"}): ${verify.error ?? ""}`.slice(0, 200) },
      create: { id: SINGLETON_ID, geminiApiKey: "", nvidiaApiKey: sealToken(key), nvidiaModel: model, nvidiaLastError: `Verify failed (${verify.status ?? "network"}): ${verify.error ?? ""}`.slice(0, 200) },
    });
    return NextResponse.json({
      ok: true,
      kind: "nvidia",
      model,
      verified: false,
      forceSaved: true,
      warning: `Verification failed (${verify.status ?? "network"}): ${verify.error ?? "unknown error"}. Key saved anyway (forceSave) — the loop will try it on the next call and fall through to Gemini on any failure.`,
    });
  }
  return NextResponse.json({
    ok: false,
    error: `Verification failed (${verify.status ?? "network"}): ${verify.error ?? "unknown error"}`,
  }, { status: 500 });
}

async function handleGeminiPost(body: {
  geminiApiKey?: string;
  model?: string;
  forceSave?: boolean;
}) {
  const key = (body.geminiApiKey ?? "").trim();
  const model = (body.model ?? "gemini-2.5-flash").trim();
  // forceSave lets the operator store a key that CANNOT be verified from this
  // sandbox — e.g. a key restricted to a region Google refuses to serve from
  // here, or a key that will only become usable once the geo-bypass proxy in
  // /proxy/ is deployed and GEMINI_PROXY_BASE_URL is set. The verify step is
  // still RUN (its result is returned as a warning) but it no longer blocks
  // the save. This is the answer to "I can't get my key to save": without
  // forceSave, a 400/401/403 from Google throws the key away; with it, the
  // key lands in the DB and the loop uses it the moment a path to Google
  // opens up (proxy deployed, region change, or the key's restrictions
  // lifted). Default OFF so fat-fingered garbage still gets rejected.
  const forceSave = !!body.forceSave;
  if (!key) {
    return NextResponse.json({ ok: false, error: "Missing geminiApiKey" }, { status: 400 });
  }
  // Gemini API keys start with "AIza" and are ~39 chars. Be lenient on length
  // but reject obviously malformed input. When the proxy is in use, the
  // "key" is actually the proxy's shared secret (openssl rand -hex 32 = 64
  // hex chars), so we accept any 20+ char no-whitespace string.
  if (key.length < 20 || /\s/.test(key)) {
    return NextResponse.json({ ok: false, error: "Key looks malformed (expected 20+ chars, no whitespace)" }, { status: 400 });
  }

  // Verify the key with a minimal generateContent call. Route through the
  // proxy if GEMINI_PROXY_BASE_URL is set — otherwise the verify step hits
  // Google directly from the HK sandbox and fails the geo-block even when
  // the proxy is configured and working. The proxy swaps this secret for
  // the real Google key on its side.
  const VERIFY_BASE = process.env.GEMINI_PROXY_BASE_URL?.replace(/\/$/, "") ?? "https://generativelanguage.googleapis.com";
  const usingProxy = !!process.env.GEMINI_PROXY_BASE_URL;

  let locationBlocked = false;
  // verifyError is populated when the verify step fails AND forceSave is on
  // (so the caller sees WHY the key didn't verify, even though it saved).
  let verifyError: string | null = null;
  try {
    const url = `${VERIFY_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const verify = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "say OK" }] }],
        generationConfig: { maxOutputTokens: 5, temperature: 0 },
      }),
    });

    // Decode the Google error envelope once (Google returns { error: { code, message, status, details } })
    const readGoogleErr = async (): Promise<{ code?: number; message?: string; status?: string }> => {
      try {
        const body = (await verify.clone().json().catch(() => null)) as { error?: { code?: number; message?: string; status?: string } } | null;
        return body?.error ?? {};
      } catch {
        return {};
      }
    };

    if (verify.ok) {
      // Key works RIGHT NOW — fall through to save below.
    } else if (verify.status === 429) {
      // Key is valid, Google quota temporarily exhausted — save anyway so
      // the loop uses it when quota resets.
    } else if (verify.status === 400 || verify.status === 403 || verify.status === 401) {
      const gerr = await readGoogleErr();
      const status = gerr.status ?? "";
      const msg = gerr.message ?? "";

      // FAILED_PRECONDITION with "location is not supported" = the KEY is
      // valid, but the current network egress region isn't supported by
      // Google's free-tier Gemini API (e.g. HK, CN, ...). The key will work
      // from a supported region. SAVE it (don't punish a good key for the
      // sandbox's geography) and return a clear "saved but location-blocked"
      // status so the UI can show what's going on.
      //
      // When using the proxy, a location-block here means the PROXY is also
      // in a blocked region — which is a real config error, not just
      // geography. Surface that distinctly so the operator knows to redeploy
      // the proxy to a supported region (see /proxy/README.md).
      if (status === "FAILED_PRECONDITION" && /location/i.test(msg)) {
        locationBlocked = true;
        // fall through to save
      } else if (usingProxy && verify.status === 401) {
        // The proxy returns a Gemini-shaped 401 when the shared secret is
        // wrong. Distinguish from a Google 401 (which would mean the real
        // Gemini key is bad) so the operator knows which credential to fix.
        if (forceSave) {
          verifyError = `Proxy rejected the shared secret (401). PROXY_SECRET doesn't match — re-enter the value from 'fly secrets get PROXY_SECRET'. Key saved anyway (forceSave), but it will NOT work until the secret matches.`;
        } else {
          return NextResponse.json({ ok: false, error: `Proxy rejected the shared secret (401). The proxy is up but PROXY_SECRET doesn't match — re-enter the value from 'fly secrets get PROXY_SECRET'.` }, { status: 400 });
        }
      } else if (status === "INVALID_ARGUMENT" && /api key/i.test(msg)) {
        if (forceSave) {
          verifyError = `Google rejected the key as invalid: ${msg || "API key not valid"}. Key saved anyway (forceSave) — this usually means the key itself is wrong, but if it's a region/restriction issue it may work through the geo-bypass proxy once deployed.`;
        } else {
          return NextResponse.json({ ok: false, error: `Key rejected by Google: ${msg || "API key not valid"}` }, { status: 400 });
        }
      } else if (verify.status === 403) {
        if (forceSave) {
          verifyError = `Google rejected the key (403 PERMISSION_DENIED): ${msg || "key not permitted for this API"}. Key saved anyway (forceSave) — enable the "Generative Language API" on the key's Google Cloud project, or lift any IP/referrer restrictions.`;
        } else {
          return NextResponse.json({ ok: false, error: `Key rejected by Google (403 PERMISSION_DENIED): ${msg || "key not permitted for this API"}` }, { status: 400 });
        }
      } else if (verify.status === 401) {
        if (forceSave) {
          verifyError = `Google rejected the key (401): ${msg || "unauthorized"}. Key saved anyway (forceSave) — check the key is enabled for the Generative Language API.`;
        } else {
          return NextResponse.json({ ok: false, error: `Key rejected by Google (401): ${msg || "unauthorized"}` }, { status: 400 });
        }
      } else {
        if (forceSave) {
          verifyError = `Google verification failed (${verify.status} ${status}): ${msg}. Key saved anyway (forceSave).`;
        } else {
          return NextResponse.json({ ok: false, error: `Google verification failed (${verify.status} ${status}): ${msg}` }, { status: 400 });
        }
      }
    } else if (!verify.ok) {
      const errBody = await verify.text().catch(() => "");
      if (forceSave) {
        verifyError = `Google verification failed (HTTP ${verify.status}): ${errBody.slice(0, 200)}. Key saved anyway (forceSave).`;
      } else {
        return NextResponse.json({ ok: false, error: `Google verification failed (HTTP ${verify.status}): ${errBody.slice(0, 200)}` }, { status: 400 });
      }
    }
  } catch (e) {
    // Network error reaching Google (DNS, connection refused, TLS). With
    // forceSave, store the key anyway — the proxy, once deployed, provides
    // the path to Google. Without forceSave, surface the network error so
    // the operator knows the verify step couldn't even run.
    if (forceSave) {
      verifyError = `Network error verifying key: ${(e as Error).message}. Key saved anyway (forceSave) — if the geo-bypass proxy is later deployed, the loop will use this key through it.`;
    } else {
      // audit 2026-12-10: full detail server-side, fixed message to the client
      // (the raw network error text used to ride to the client).
      console.error("[api/self-enhance/llm-config] verify network error", e);
      return NextResponse.json({ ok: false, error: "internal error — see server log (key verification could not reach the provider)" }, { status: 500 });
    }
  }

  await db.llmConfig.upsert({
    where: { id: SINGLETON_ID },
    update: { geminiApiKey: sealToken(key), geminiModel: model, lastError: locationBlocked ? `Location not supported by Google Gemini API (key is valid; will work from a supported region)` : verifyError },
    create: { id: SINGLETON_ID, geminiApiKey: sealToken(key), geminiModel: model, lastError: locationBlocked ? `Location not supported by Google Gemini API (key is valid; will work from a supported region)` : verifyError },
  });

  if (locationBlocked) {
    return NextResponse.json({
      ok: true,
      kind: "gemini",
      model,
      verified: false,
      locationBlocked: true,
      warning: `Key is valid but this network's egress region is not supported by Google's Gemini API. Key saved — it will work if the system runs from a supported region (US, EU, etc.). Until then, the loop falls back to the Z.AI model chain.`,
    });
  }

  // forceSave path: key saved despite a verify failure. Return ok:true so
  // the panel's reboot-on-save still fires, but surface the verify error
  // as a warning so the operator knows the key is stored but unverified.
  if (verifyError) {
    return NextResponse.json({
      ok: true,
      kind: "gemini",
      model,
      verified: false,
      forceSaved: true,
      warning: verifyError,
    });
  }

  return NextResponse.json({ ok: true, kind: "gemini", model, verified: true });
}

/** DELETE — clear the Gemini config, the NVIDIA config, or both.
 *  Body: { kind: "gemini" | "nvidia" } (default: "gemini" for backwards
 *  compat with the existing panel's DELETE call).
 */
export async function DELETE(req: Request) {
  let body: { kind?: "gemini" | "nvidia" } = {};
  try {
    body = await req.json().catch(() => ({})) as { kind?: "gemini" | "nvidia" };
  } catch {
    // Some callers send no body — default to clearing Gemini (the
    // historical behavior).
  }
  const kind = body.kind ?? "gemini";

  // Cripple-check F11: this handler used to swallow ALL update errors
  // (`.catch(() => {})`) and then unconditionally return ok:true — the
  // exact fake-success pattern the codebase otherwise purged. An operator
  // "clearing" a key with a broken DB was told it succeeded when nothing
  // happened. The update result is now reported honestly.
  const clearFields = kind === "nvidia"
    ? // Clear the NVIDIA fields but leave the Gemini key untouched.
      {
        nvidiaApiKey: "",
        nvidiaModel: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
        nvidiaLastUsedAt: null,
        nvidiaLastError: null,
      }
    : // Clear the Gemini fields but leave the NVIDIA key untouched.
      {
        geminiApiKey: "",
        geminiModel: "gemini-2.5-flash",
        lastUsedAt: null,
        lastError: null,
      };

  try {
    await db.llmConfig.update({ where: { id: SINGLETON_ID }, data: clearFields });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (the raw DB error text used to ride to the client).
    console.error(`[api/self-enhance/llm-config] DELETE (${kind}) failed:`, err);
    return NextResponse.json(
      { ok: false, kind, error: "internal error — see server log" },
      { status: 500 }
    );
  }
  return NextResponse.json({ ok: true, kind });
}
