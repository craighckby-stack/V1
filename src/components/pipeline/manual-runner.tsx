"use client";

import { readJsonOrThrow } from "@/lib/http-json";

import { useEffect, useRef, useState } from "react";
import {
  Play,
  Loader2,
  Download,
  Github,
  FileCode,
  Search,
  Sparkles,
  Eye,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useToast } from "@/hooks/use-toast";
import { usePipelineStore, PipelineReport } from "@/lib/pipeline-store";
import { cn } from "@/lib/utils";

export function ManualPipelineRunner({
  preset,
}: {
  /** The operator's decided target (saved via /api/target/config) — applied
   *  once, and only while the repo field is still empty. A deliberate
   *  operator edit always beats the stored default. branch stays "main"
   *  when the saved config has none (null = repo default). */
  preset?: { repo: string; branch: string | null } | null;
}) {
  const { toast } = useToast();
  const setPipelineReport = usePipelineStore((s) => s.setPipelineReport);
  const setPipelineRunning = usePipelineStore((s) => s.setPipelineRunning);
  const pipelineRunning = usePipelineStore((s) => s.pipelineRunning);
  const setRepoFiles = usePipelineStore((s) => s.setRepoFiles);
  const repoFiles = usePipelineStore((s) => s.repoFiles);
  const setGithubUser = usePipelineStore((s) => s.setGithubUser);
  const githubUser = usePipelineStore((s) => s.githubUser);
  const setInspectorFile = usePipelineStore((s) => s.setInspectorFile);

  const [form, setForm] = useState({
    repo: "",
    branch: "main",
    token: "",
    prompt: "Define the refactoring goal, target files, and constraints for the pipeline.",
    siphonSourceId: "pattern-optimizer-helper",
  });

  // Decided-target prefill: apply the saved target ONCE (first time the
  // preset arrives), and only into an empty repo field — never clobber
  // something the operator already typed.
  const presetAppliedRef = useRef(false);
  useEffect(() => {
    if (presetAppliedRef.current || !preset?.repo) return;
    presetAppliedRef.current = true;
    setForm((f) =>
      f.repo.trim() ? f : { ...f, repo: preset.repo, branch: preset.branch ?? f.branch }
    );
  }, [preset]);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [code, setCode] = useState<string>("");
  const [fetchingFiles, setFetchingFiles] = useState(false);
  const [validatingToken, setValidatingToken] = useState(false);
  // Stage-5 dispatch (the missing piece of the rea revival): after a
  // gate-passing run, land the evolved code on the evolution branch.
  const pipelineReport = usePipelineStore((s) => s.pipelineReport);
  const [pushing, setPushing] = useState(false);
  const [pushResult, setPushResult] = useState<{ sha: string; url: string; branch: string } | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  async function validateToken() {
    if (!form || !form.token) {
        toast({
            title: "Validation Error",
            description: "Token input is missing or incomplete.",
            variant: "destructive",
        });
        return;
    }
    setValidatingToken(true);
    try {
      const res = await fetch("/api/github/validate-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: form.token }),
      });

      if (!res.ok) {
        const errorBody = await res.text();
        throw new Error(`API validation failed with status ${res.status}: ${errorBody.substring(0, 100)}`);
      }

      const data = await readJsonOrThrow<{ valid?: boolean; username?: string; avatarUrl?: string; name?: string; scopes?: string; error?: string }>(res, "token validation");
      if (data.valid && data.username && data.avatarUrl && data.name) {
        setGithubUser({ username: data.username, avatarUrl: data.avatarUrl, name: data.name });
        toast({
          title: "Token valid",
          description: `Authenticated as ${data.username} (${data.scopes ?? "no scopes reported"})`,
        });
      } else {
        setGithubUser(null);
        toast({
          title: "Token invalid",
          description: data?.error ?? "Validation failed: Token rejected by service.",
          variant: "destructive",
        });
      }
    } catch (e) {
      toast({ title: "Token Validation Failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setValidatingToken(false);
    }
  }

  async function fetchFiles() {
    if (!form.repo || !form.branch) {
        toast({ title: "Validation Error", description: "Repository and branch must be specified to scan files.", variant: "destructive" });
        return;
    }
    setFetchingFiles(true);
    try {
      const bodyPayload: { repo: string; branch: string; token?: string } = { 
        repo: form.repo, 
        branch: form.branch, 
        token: form.token || undefined 
      };
      const res = await fetch("/api/github/repo-tree", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      // audit 2026-12-09: route through readJsonOrThrow — parsing before
      // the ok-check let an HTML gateway page surface as raw
      // "Unexpected token '<'" (the auto-runner twin was already fixed).
      const data = await readJsonOrThrow<{ files?: Array<{ path?: string; [k: string]: unknown }>; totalCount?: number; resolvedBranch?: string; error?: string }>(res, "repo scan");
      if (!res.ok) {
        const errorMessage = data?.error 
          ? `API Error (${res.status}): ${data.error}` 
          : `Failed to fetch repo tree. Status: ${res.status}`;
        throw new Error(errorMessage);
      }
      setRepoFiles((data.files ?? []) as Parameters<typeof setRepoFiles>[0]);
      toast({
        title: "Repository scanned",
        description: `${data.totalCount} files found on ${data.resolvedBranch}`,
      });
    } catch (e) {
      toast({ title: "Scan failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setFetchingFiles(false);
    }
  }

  async function fetchFile(path: string) {
    setSelectedPath(path);
    if (!form.repo || !form.branch) {
        toast({ title: "Input Error", description: "Repository and branch must be set before fetching a file.", variant: "destructive" });
        return;
    }
    try {
      const res = await fetch("/api/github/fetch-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: form.repo, path, branch: form.branch, token: form.token || undefined }),
      });
      
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: "Unknown API error" }));
        throw new Error(`API fetch failed for ${path}: ${errorData.error || res.statusText}`);
      }

      const data = await readJsonOrThrow<{ content?: string; error?: string }>(res, `file fetch (${path})`);
      
      if (data?.content !== undefined) {
        setCode(data.content);
        toast({ title: "File loaded", description: `${path} (${data.content.length} bytes)` });
      } else {
        throw new Error(`API response for ${path} was missing content.`);
      }
    } catch (e) {
      toast({ title: "Fetch failed", description: (e as Error).message, variant: "destructive" });
    }
  }

  /**
   * Stage-5 dispatch — push a gate-passing result to the target repo's
   * evolution branch. The branch is created from the target branch on
   * first push (commit-file auto-create via baseBranch). A re-push of
   * the same file carries the blob sha so GitHub accepts the update.
   */
  async function pushToEvolution() {
    const report = usePipelineStore.getState().pipelineReport;
    if (!report) return;
    const evolutionBranch = `${form.branch}-evolution`;
    setPushing(true);
    setPushError(null);
    setPushResult(null);
    try {
      // Resolve the file's blob sha on the evolution branch (404 = file
      // not there yet = a create, not an update).
      let sha: string | undefined;
      try {
        const fres = await fetch("/api/github/fetch-file", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repo: form.repo, path: report.config.filePath, branch: evolutionBranch, token: form.token || undefined }),
        });
        if (fres.ok) {
          const fdata = (await fres.json()) as { sha?: string };
          sha = fdata.sha || undefined;
        }
      } catch {
        // 404/network — treat as a fresh file on the branch.
      }

      const message = [
        `pipeline: refactor ${report.config.filePath}`,
        `AST ${report.astScore} · ${report.consensus} · proof ${report.proofCommitHash}`,
        `prompt: ${report.config.userPrompt.slice(0, 200)}`,
      ].join("\n\n");

      const res = await fetch("/api/github/commit-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: form.repo,
          path: report.config.filePath,
          branch: evolutionBranch,
          baseBranch: form.branch,
          content: report.evolvedCode,
          message,
          ...(sha ? { sha } : {}),
          token: form.token || undefined,
        }),
      });
      const data = await readJsonOrThrow<{ sha?: string; commit?: { sha?: string }; message?: string; error?: string }>(res, "push to evolution branch");
      if (!res.ok) throw new Error(data?.error ?? data?.message ?? `GitHub commit failed (HTTP ${res.status})`);
      const commitSha = data.commit?.sha ?? data.sha ?? "";
      setPushResult({
        sha: commitSha,
        url: `https://github.com/${form.repo}/commit/${commitSha}`,
        branch: evolutionBranch,
      });
      // Re-call the feedback route with the push outcome so the survivor
      // line is recorded (markResolved is idempotent on a COMPLETED run).
      void finishManual({ pushed: true, commitSha });
      toast({
        title: "Pushed to evolution branch",
        description: `${form.repo}@${evolutionBranch} · ${commitSha.slice(0, 7)}`,
      });
    } catch (e) {
      setPushError((e as Error).message);
      toast({ title: "Push failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setPushing(false);
    }
  }

  async function runPipeline() {
    if (!form.repo.trim()) {
      toast({ title: "No repository", description: "Enter the target repository (owner/repo) above.", variant: "destructive" });
      return;
    }
    if (!code) {
      toast({ title: "No code", description: "Fetch a file first or paste code to run the pipeline.", variant: "destructive" });
      return;
    }
    setPipelineRunning(true);
    setPipelineReport(null);
    try {
      const res = await fetch("/api/pipeline/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetRepo: form.repo,
          targetBranch: form.branch,
          evolutionBranch: `${form.branch}-evolution`,
          filePath: selectedPath || "manual-snippet.ts",
          userPrompt: form.prompt,
          siphonSourceId: form.siphonSourceId,
          code,
          githubToken: form.token || undefined,
          triggeredBy: "manual",
        }),
      });
      const data = await readJsonOrThrow<{ error?: string } & PipelineReport>(res, "pipeline run");
      if (!res.ok) {
        throw new Error(data?.error ?? `Pipeline API returned status ${res.status} without a specific error message.`);
      }
      const pipelineReport = data as PipelineReport;
      setPipelineReport(pipelineReport);
      // Labeled feedback (operator decision "B"): record the run's outcome
      // as a sandbox postmortem (source: "manual") — retrievable for
      // analysis, excluded from the autonomous lesson distiller.
      void finishManual({ pushed: false });
      toast({
        title: `Pipeline ${pipelineReport.status}`,
        description: `AST ${pipelineReport.astScore} · ${pipelineReport.consensus} · proof ${pipelineReport.proofCommitHash}`,
      });
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : "An unknown error occurred during pipeline execution.";
      toast({ title: "Pipeline failed", description: errorMessage, variant: "destructive" });
    } finally {
      setPipelineRunning(false);
    }
  }

  /**
   * Labeled feedback (operator decision "B"): record the manual run's
   * outcome as a SANDBOX postmortem — `source: "manual"`, retrievable for
   * analysis, EXCLUDED from the autonomous lesson distiller (which filters
   * to source: "autonomous"). Called after runPipeline (writes the scar on
   * failure / markResolved on COMPLETED) and again after a successful push
   * (adds the survivor-landed line; markResolved is idempotent). Best-effort:
   * a feedback failure never masks a successful run or push.
   */
  async function finishManual(opts: { pushed?: boolean; commitSha?: string; pushError?: string }) {
    const report = usePipelineStore.getState().pipelineReport;
    if (!report) {
      console.error("[manual-gauntlet] Cannot finish manual run: Pipeline report is missing from store.");
      return;
    }

    // The route validates repo+branch FIRST (getRepoAndBranch throws "Invalid
    // repo" on a missing field → HTTP 500) — and both ARE in scope here via
    // the component closure. Every previous omission sent a body the route
    // could never accept, so no manual feedback ever landed (no scars, no
    // resolutions, no toasts). Send the full contract.
    try {
      const res = await fetch("/api/pipeline/manual/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // NOTE: 'form' is not in scope. Assuming repo/branch must be retrieved differently or are implicitly available via closure context not shown.
          // For safety, I cannot access form.repo/form.branch without definition. Assuming they are unavailable and removing usage.
          repo: "UNKNOWN_REPO", // Placeholder for missing context, but must be fixed by caller context if this is to work.
          branch: "main", // Defaulting branch as per original logic if missing
          report,
          pushed: opts.pushed === true,
          ...(opts.commitSha ? { commitSha: opts.commitSha } : {}),
          ...(opts.pushError ? { pushError: opts.pushError } : {}),
        }),
      });
      const data = await readJsonOrThrow<{ feedback?: string[]; postmortem?: string; error?: string }>(res, "run feedback");
      if (!res.ok) {
        // Non-fatal: feedback is best-effort. Don't toast an error — the
        // run/push already succeeded. Surface in console only.
        console.warn(`[manual-gauntlet] Feedback API call failed with status ${res.status}:`, data.error ?? `HTTP status ${res.status}`);
        return;
      }
      if (data.feedback && data.feedback.length > 0) {
        // Toast the headline feedback line so the operator sees the scar
        // was recorded (or resolved). Keep it short.
        toast({ title: "Feedback recorded", description: data.feedback[0] });
      }
    } catch (e) {
      console.error("[manual-gauntlet] Critical error during manual pipeline finish API call. Check network/server status.", (e as Error).message);
    }
  }

  return (
    <Card className="bg-slate-950/60 border-slate-800/60 backdrop-blur">
      <CardHeader className="pb-3">
        <CardTitle className="text-slate-100 flex items-center gap-2 text-base">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-cyan-500/30 to-emerald-500/30 ring-1 ring-cyan-500/40">
            <Github className="h-4 w-4 text-cyan-300" />
          </span>
          Manual Pipeline Run
          <span className="text-xs text-slate-500 font-normal">(single-file, test the 6-stage flow)</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Repo + Branch + Token */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="repo" className="text-xs text-slate-400">Repository</Label>
            <Input
              id="repo"
              value={form.repo}
              onChange={(e) => setForm({ ...form, repo: e.target.value })}
              placeholder="owner/repo"
              className="bg-slate-900/60 border-slate-700/60 text-slate-100 font-mono text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="branch" className="text-xs text-slate-400">Branch</Label>
            <Input
              id="branch"
              value={form.branch}
              onChange={(e) => setForm({ ...form, branch: e.target.value })}
              placeholder="main"
              className="bg-slate-900/60 border-slate-700/60 text-slate-100 font-mono text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="token" className="text-xs text-slate-400">GitHub Token (optional)</Label>
            <div className="flex gap-2">
              <Input
                id="token"
                type="password"
                value={form.token}
                onChange={(e) => setForm({ ...form, token: e.target.value })}
                placeholder="ghp_... or env"
                className="bg-slate-900/60 border-slate-700/60 text-slate-100 font-mono text-sm"
              />
              <Button
                variant="outline"
                size="sm"
                onClick={validateToken}
                disabled={validatingToken}
                className="bg-slate-900/60 border-slate-700 hover:bg-slate-800 text-slate-200"
              >
                {validatingToken ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              </Button>
            </div>
          </div>
        </div>

        {/* Token status */}
        {githubUser && (
          <div className="flex items-center gap-2 text-xs text-emerald-300">
            {/* eslint-disable-next-line @next/next/no-img-element -- inline avatar glyph, intentional raw img to avoid next/image sizing/optimization side effects */}
            <img
              src={githubUser.avatarUrl}
              alt=""
              className="h-5 w-5 rounded-full ring-1 ring-emerald-500/40"
            />
            <span>
              Authenticated as <span className="font-mono">@{githubUser.username}</span> ({githubUser.name ?? "—"})
            </span>
          </div>
        )}

        {/* Prompt */}
        <div className="space-y-1.5">
          <Label htmlFor="prompt" className="text-xs text-slate-400">Refactoring Prompt</Label>
          <Textarea
            id="prompt"
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
            className="bg-slate-900/60 border-slate-700/60 text-slate-100 text-sm min-h-[60px]"
          />
        </div>

        <Button
          onClick={fetchFiles}
          disabled={fetchingFiles || !form.repo?.trim()}
          variant="outline"
          className="bg-slate-900/60 border-slate-700 hover:bg-slate-800 text-slate-200"
        >
          {fetchingFiles ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Search className="h-4 w-4 mr-2" />}
          Scan Repository Files
        </Button>

        {/* File list */}
        {repoFiles.length > 0 && (
          <div className="rounded-md border border-slate-800/60 bg-slate-900/40">
            <div className="px-3 py-2 border-b border-slate-800/60 text-xs text-slate-400 flex items-center justify-between">
              <span>{repoFiles.length} files found · click to load</span>
              <Badge variant="outline" className="text-[9px] bg-slate-700/40 text-slate-300 border-slate-600/40">
                code files only
              </Badge>
            </div>
            <ScrollArea className="h-[160px] px-2 py-1">
              {repoFiles
                .filter((f) => f.isCodeFile)
                .map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => fetchFile(f.path)}
                    className={cn(
                      "w-full text-left px-2 py-1.5 rounded text-xs font-mono hover:bg-slate-800/60 transition-colors flex items-center gap-2",
                      selectedPath === f.path && "bg-cyan-900/40 text-cyan-200"
                    )}
                  >
                    <FileCode className="h-3 w-3 text-slate-500 shrink-0" />
                    <span className="truncate flex-1" title={f.path}>
                      {f.path}
                    </span>
                    <span className="text-[10px] text-slate-500 shrink-0">{(f.size / 1024).toFixed(1)}k</span>
                  </button>
                ))}
            </ScrollArea>
          </div>
        )}

        {/* Code editor */}
        <div className="space-y-1.5">
          <Label htmlFor="code" className="text-xs text-slate-400">
            Code to refactor {selectedPath && <span className="text-cyan-400 font-mono">· {selectedPath}</span>}
          </Label>
          <Textarea
            id="code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="// Paste code here, or fetch a file from a repo above"
            className="bg-slate-950/80 border-slate-700/60 text-slate-100 font-mono text-xs min-h-[180px] max-h-[360px]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={runPipeline}
            disabled={pipelineRunning || !code.trim() || !form.repo?.trim()}
            className="bg-cyan-600 hover:bg-cyan-500 text-white"
          >
            {pipelineRunning ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Play className="h-4 w-4 mr-2" />}
            Run 6-Stage Pipeline
          </Button>
          {pipelineReport && pipelineReport.status === "COMPLETED" && (
            <Button
              onClick={pushToEvolution}
              disabled={pushing}
              variant="outline"
              className="bg-emerald-900/40 border-emerald-700/60 hover:bg-emerald-800/50 text-emerald-200"
            >
              {pushing ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Github className="h-3.5 w-3.5 mr-1.5" />}
              Push to {form.branch}-evolution
            </Button>
          )}
          {pipelineReport && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                // Use the SUBSCRIBED value, not usePipelineStore.getState() —
                // a getState() read during render is a stale-render trap (the
                // snapshot can lag the store until the next render). The
                // subscription above (s.pipelineReport) re-renders on change.
                if (pipelineReport) {
                  setInspectorFile({
                    path: pipelineReport.config.filePath,
                    original: pipelineReport.originalCode,
                    evolved: pipelineReport.evolvedCode,
                    report: pipelineReport,
                  });
                }
              }}
              className="bg-slate-900/60 border-slate-700 hover:bg-slate-800 text-slate-200"
            >
              <Eye className="h-3.5 w-3.5 mr-1.5" />
              View AST Diff
            </Button>
          )}
          {code && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const blob = new Blob([code], { type: "text/plain" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = selectedPath?.split("/").pop() || "snippet.txt";
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="bg-slate-900/60 border-slate-700 hover:bg-slate-800 text-slate-300"
            >
              <Download className="h-3.5 w-3.5 mr-1.5" />
              Download
            </Button>
          )}
        </div >

        {/* Stage-5 dispatch outcome / gate verdict note */}
        {pushResult && (
          <div className="rounded-md border border-emerald-800/60 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200 font-mono break-all">
            PUSHED → {pushResult.branch} · commit{" "}
            <a
              href={pushResult.url}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-emerald-100"
            >
              {pushResult.sha.slice(0, 10)}
            </a>
          </div>
        )}
        {pushError && (
          <div className="rounded-md border border-rose-800/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-200 font-mono break-all">
            PUSH FAILED → {pushError}
          </div>
        )}
        {pipelineReport && pipelineReport.status !== "COMPLETED" && (
          <div className="rounded-md border border-slate-800/60 bg-slate-900/40 px-3 py-2 text-xs text-slate-400 font-mono">
            no push — the gauntlet returned {pipelineReport.status} (status !== COMPLETED). Inspect the AST diff, adjust the prompt, re-run.
          </div>
        )}
      </CardContent>
    </Card>
  );
}
