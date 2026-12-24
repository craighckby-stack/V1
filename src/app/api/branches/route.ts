import { NextResponse } from "next/server";
import { getStoredTarget } from "@/lib/pipeline/autonomous/push-target";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/branches[?details=1]
 * Lists the `loop-NN` mutation branches on the configured GitHub remote.
 *
 * WHY THIS EXISTS: the autonomous loop creates one branch per
 * successful enhancement (mutation) — `loop-01` = first mutation,
 * `loop-02` = second, etc. After a sandbox reboot that wiped the local
 * branch counter, the loop was about to reuse `loop-01` and contaminate
 * the first mutation's branch. This endpoint makes the full mutation
 * history visible + inspectable so the operator can audit what the loop
 * has actually produced, and verify the counter reconciliation.
 *
 * PAGINATION (audit 3 F8 — same fix as reconcileBranchNumberFromGitHub):
 * the repo holds 108+ loop branches; the old single `?per_page=100` page
 * silently undercounted. Pages are walked until a short page returns
 * (cap 30 pages ≈ 3000 refs, GitHub's own ceiling). `truncated` now means
 * the cap was hit, not "100 on the first page".
 *
 * DETAILS ON DEMAND: the per-branch commit message/date costs one GitHub
 * GET per branch (108+ calls). The boot splash only needs the COUNT, so
 * per-commit metadata is fetched only when `?details=1` is present (the
 * branches panel passes it; the splash path stays one-cheap-call).
 *
 * Returns: { total, branches: [{ name, number, sha, message, date, url }] }
 */

interface BranchRow {
  name: string;
  commit?: {
    sha?: string;
    commit?: {
      message?: string;
      author?: { date?: string };
      html_url?: string;
    };
  };
  _links?: { html?: string };
}

export async function GET(req: Request) {
  try {
    const wantDetails = new URL(req.url).searchParams.get("details") === "1";
    const target = await getStoredTarget();
    if (!target || !target.token || !target.repo) {
      return NextResponse.json(
        {
          ok: false,
          total: 0,
          branches: [],
          reason: "No push target configured or repository name missing — set the PAT and repo via the [CONFIG] panel.",
        },
        { status: 200 }
      );
    }

    // Walk ALL pages. Short page (<100) = last page. 30-page hard cap
    // mirrors GitHub's ~3000-ref API ceiling.
    const data: BranchRow[] = [];
    let hitCap = false;
    for (let page = 1; page <= 30; page++) {
      const res = await fetch(
        `https://api.github.com/repos/${target.repo}/branches?per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${target.token}`,
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "Architecture-Helper-Pipeline",
          },
        }
      );
      if (!res.ok) {
        return NextResponse.json(
          {
            ok: false,
            total: 0,
            branches: [],
            reason: `GitHub API returned ${res.status}`,
          },
          { status: 200 }
        );
      }
      const pageData = (await res.json()) as BranchRow[];
      data.push(...pageData);
      if (pageData.length < 100) break;
      if (page === 30) hitCap = true;
    }

    const loopMeta: Array<{ name: string; number: number; sha: string }> = [];
    let maxNumber = 0;
    for (const b of data) {
      const m = /^loop-(\d+)$/.exec(b.name);
      if (!m) continue;
      const n = parseInt(m[1], 10);
      if (n > maxNumber) maxNumber = n;
      loopMeta.push({
        name: b.name,
        number: n,
        sha: b.commit?.sha ?? "",
      });
    }

    // Per-commit metadata only when the caller asked for it. The names-only
    // path (splash, counter reconciliation) does ZERO extra GitHub calls.
    // Bounded fan-out (2026-11-17): the old Promise.all fired one fetch per
    // loop branch ALL CONCURRENTLY — a fully-populated repo meant ~3000
    // simultaneous sockets against api.github.com (secondary rate-limit
    // territory + local socket exhaustion), and none of the fetches had a
    // timeout, so a stalled connection hung the whole request. Now: pool of
    // 10 with a 10s per-fetch abort.
    const commitDetails = wantDetails
      ? await (async () => {
          const out: Array<
            (typeof loopMeta)[number] & { message: string; date: string | null; url: string }
          > = new Array(loopMeta.length);
          let cursor = 0;
          const worker = async () => {
            for (;;) {
              const i = cursor++;
              // Ensure we don't access beyond the array bounds
              if (i >= loopMeta.length) return;
              const lm = loopMeta[i];
              if (!lm) return;
              if (!lm.sha) {
                out[i] = { ...lm, message: "(no sha)", date: null, url: "" };
                continue;
              }
              try {
                const cRes = await fetch(
                  `https://api.github.com/repos/${target.repo}/commits/${lm.sha}`,
                  {
                    headers: {
                      Authorization: `Bearer ${target.token}`,
                      Accept: "application/vnd.github.v3+json",
                      "User-Agent": "Architecture-Helper-Pipeline",
                    },
                    signal: AbortSignal.timeout(10_000),
                  }
                );
                if (!cRes.ok) {
                  out[i] = { ...lm, message: `(fetch failed: ${cRes.status})`, date: null, url: "" };
                  continue;
                }
                const cData = (await cRes.json()) as {
                  commit?: { message?: string; author?: { date?: string } };
                  html_url?: string;
                };
                const fullMsg = cData.commit?.message ?? "(no message)";
                out[i] = {
                  ...lm,
                  message: fullMsg.split("\n")[0]?.slice(0, 120) ?? "",
                  date: cData.commit?.author?.date ?? null,
                  url: cData.html_url ?? "",
                };
              } catch {}
            }
          };
          await Promise.all(Array.from({ length: Math.min(10, loopMeta.length) }, worker));
          return out;
        })()
      : loopMeta.map((lm) => ({ ...lm, message: "", date: null, url: "" }));

    const loopBranches = commitDetails
      .map((c) => ({
        name: c.name,
        number: c.number,
        sha: c.sha.slice(0, 7),
        message: c.message,
        date: c.date,
        url:
          c.url ||
          `https://github.com/${target.repo}/tree/${c.name}`,
      }))
      .sort((a, b) => a.number - b.number);

    // Also note the non-loop branches (main, Original, etc.) for context.
    const otherBranches = data
      .filter((b) => !/^loop-\d+$/.test(b.name))
      .map((b) => ({
        name: b.name,
        sha: b.commit?.sha?.slice(0, 7) ?? "?",
        message: "", // not fetched for non-loop branches (not interesting)
      }));

    // BRANCH-NUMBER RECLAIM: the next mutation targets the LOWEST FREE
    // slot (smallest positive integer NOT held by a live loop-NN branch),
    // NOT maxNumber+1. With 50 live branches, this stays bounded ~1-100.
    // We compute it from the loopMeta we already have (the branch list
    // is fully walked above) — no extra GitHub calls. If the branch set
    // is empty (genuinely first run), the next slot is 1.
    const takenNumbers = new Set(loopMeta.map((lm) => lm.number));
    let nextSlot = 1;
    while (takenNumbers.has(nextSlot)) nextSlot++;

    return NextResponse.json({
      ok: true,
      repo: target.repo,
      total: loopBranches.length,
      maxLoopNumber: maxNumber,
      // RECLAIM: next mutation targets the lowest free slot, NOT
      // maxNumber+1. Pruned numbers are immediately reusable.
      nextMutationBranch: `loop-${String(nextSlot).padStart(2, "0")}`,
      nextMutationSlot: nextSlot,
      truncated: hitCap,
      branches: loopBranches,
      otherBranches,
    });
  } catch (_err) {
    // audit 2026-12-10: full detail server-side (git output), fixed message to the client.
    console.error("[api/branches]", _err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log", total: 0, branches: [] },
      { status: 500 }
    );
  }
}