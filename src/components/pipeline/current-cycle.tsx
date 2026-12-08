"use client";

import { motion, AnimatePresence } from "framer-motion";
import { Activity, FileCode, Check, X, GitBranch, Cpu } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { usePipelineStore } from "@/lib/pipeline-store";
import { cn } from "@/lib/utils";

// Memoize consensus display functions to prevent unnecessary re-computations
const consensusMap: Record<string, string> = {
  "APPROVED": "APR",
  "CONDITIONAL_APPROVAL": "COND",
  "REQUIRES_REWRITE": "REJ",
};

const getConsensusDisplay = (consensus: string): string => {
  return consensusMap[consensus] || consensus;
};

const consensusClassMap: Record<string, string> = {
  "APPROVED": "bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
  "CONDITIONAL_APPROVAL": "bg-amber-500/15 text-amber-300 border-amber-500/40",
  "REQUIRES_REWRITE": "bg-rose-500/15 text-rose-300 border-rose-500/40",
};

const getConsensusClass = (consensus: string): string => {
  // Covers REQUIRES_REWRITE and any other unexpected string via default
  return consensusClassMap[consensus] || "bg-rose-500/15 text-rose-300 border-rose-500/40";
};

// Correcting the signature to reflect the actual possible inputs based on usage.
const getCycleStatusDisplay = (status: string | undefined | null): string => {
    if (!status) return "UNKNOWN";
    const statusMap: Record<string, string> = {
        "running": "RUNNING",
        "completed": "COMPLETED",
        "halted": "HALTED",
    };
    // Use the status directly as key, ensuring it exists in the map or defaults to UNKNOWN
    return statusMap[status] || "UNKNOWN";
};

const getCycleSummary = (status: string, totalFiles: number, pushedFiles: number, firstProofHash: string | undefined): string => {
    switch (status) {
        case "RUNNING":
            return `Processing ${totalFiles} files (${pushedFiles} pushed so far).`;
        case "COMPLETED":
            return `Cycle finished: ${pushedFiles}/${totalFiles} files pushed. Proof: ${firstProofHash ? firstProofHash.substring(0, 8) + '...' : 'N/A'}`;
        case "HALTED":
            return `Cycle halted. ${pushedFiles}/${totalFiles} files processed.`;
        case "UNKNOWN":
        default:
            return "Awaiting initial cycle data.";
    }
};

const isCycleStale = (startedAt: string | undefined): boolean => {
    if (!startedAt) return false;
    const started = new Date(startedAt).getTime();
    const now = Date.now();
    // 10 minutes threshold for staleness detection in a polling pipeline
    return (now - started) > (10 * 60 * 1000);
};

export function CurrentCycle() {
  const cycle = usePipelineStore((s) => s.loopState?.currentCycle);

  if (!cycle) {
    return (
      <Card className="bg-slate-950/60 border-slate-800/60 backdrop-blur transition-colors shadow-lg" aria-label="No active pipeline cycle detected">
        <CardHeader className="pb-4">
          <CardTitle className="text-slate-100 flex items-center gap-2 text-lg font-semibold leading-snug">
            <Activity className="h-5 w-5 text-emerald-400" aria-hidden="true" />
            Current Cycle
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-slate-500 italic">
            No active cycle. Trigger one from the Autonomous Loop panel above.
          </p>
        </CardContent>
      </Card>
    );
  }

  // Use the helper function for consistent status handling
  const status = getCycleStatusDisplay(cycle.status);
  const isStale = isCycleStale(cycle.startedAt);

  const fileResults = cycle.fileResults || [];
  const totalFiles = fileResults.length;
  
  // Calculate pushedFiles efficiently using reduce
  const pushedFiles = fileResults.reduce((count, r) => (r.pushed ? count + 1 : count), 0);
  
  // Safely determine firstProofHash only if files exist
  const firstProofHash = totalFiles > 0 ? fileResults[0]?.proofHash : undefined;

  const statusStyles: Record<string, { bgClass: string, badgeClass: string, activityColor: string }> = {
    "RUNNING": {
      bgClass: "bg-cyan-950/40 border-cyan-700/50",
      badgeClass: "bg-cyan-500/15 text-cyan-300 border-cyan-500/40 hover:bg-cyan-500/20",
      activityColor: "text-cyan-400 animate-pulse",
    },
    "COMPLETED": {
      bgClass: "bg-emerald-950/30 border-emerald-800/50",
      badgeClass: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/20",
      activityColor: "text-slate-400",
    },
    "HALTED": {
      bgClass: "bg-amber-950/30 border-amber-800/50",
      badgeClass: "bg-amber-500/15 text-amber-300 border-amber-500/40 hover:bg-amber-500/20",
      activityColor: "text-slate-400",
    },
    "UNKNOWN": {
      bgClass: "bg-rose-950/30 border-rose-800/50",
      badgeClass: "bg-rose-500/15 text-rose-300 border-rose-500/40 hover:bg-rose-500/20",
      activityColor: "text-slate-400",
    }
  };

  const { bgClass, badgeClass, activityColor } = statusStyles[status] || statusStyles["UNKNOWN"];

  const cycleSummary = getCycleSummary(status, totalFiles, pushedFiles, firstProofHash);

  return (
    <Card
      className={cn(
        "backdrop-blur border transition-colors duration-200 shadow-lg",
        bgClass
      )}
      aria-live="polite"
    >
      <CardHeader className="pb-4">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <CardTitle className="text-slate-100 flex items-center gap-2 text-lg leading-snug">
            <Activity
              className={cn(
                "h-5 w-5",
                activityColor
              )}
              aria-hidden="true"
            />
            <span className="font-semibold text-base">Cycle #{cycle.cycleNumber ?? 1}</span>
            <span className="text-xs text-slate-400 font-normal uppercase tracking-widest hidden sm:inline ml-1">
              {cycle.mode ?? 'N/A'}
            </span>
          </CardTitle>
          <Badge
            variant="outline"
            className={cn(
              "uppercase text-[10px] tracking-widest px-3 py-1 transition-colors duration-150",
              badgeClass
            )}
            aria-label={`Current cycle status: ${status}`}
          >
            {status}
          </Badge>
        </div >
        <div className="text-xs text-slate-400 font-mono mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-slate-800/60 pt-3">
          <span aria-label={`Target repository: ${cycle.targetRepo} on branch ${cycle.branch}`} className="flex items-center gap-1">
            <GitBranch className="h-3 w-3 text-slate-500 shrink-0" aria-hidden="true" />
            {cycle.targetRepo ?? 'N/A'}:{cycle.branch ?? 'N/A'}
          </span>
          <span aria-label={`Started at ${cycle.startedAt ? new Date(cycle.startedAt).toLocaleString() : 'unknown time'}`}>
            started: {cycle.startedAt ? new Date(cycle.startedAt).toLocaleTimeString() : 'unknown'}
          </span>
          <span aria-label={`Scanned ${cycle.filesScanned ?? 0} files`}>
            scanned: {cycle.filesScanned ?? 0}
          </span>
          <span aria-label={`Committed ${cycle.filesCommitted ?? 0} files`}>
            committed: {cycle.filesCommitted ?? 0}
          </span>
        </div >
        {isStale && (
            <div className="text-xs text-red-400 font-medium mt-2 flex items-center gap-1">
                <X className="h-3 w-3" aria-hidden="true" />
                Cycle appears stale (no updates in 10+ mins). Check pipeline health.
            </div>
        )}
      </CardHeader>
      <CardContent>
        {totalFiles === 0 ? (
          <p className="text-sm text-slate-500 italic">No file results yet…</p>
        ) : (
          <div className="space-y-2 max-h-80 overflow-y-auto pr-2 custom-scrollbar">
            <AnimatePresence initial={false}>
              {fileResults.map((r, idx) => (
                <motion.div
                  key={`${r.path}-${idx}`}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  transition={{ duration: 0.2 }}
                  whileHover={{ scale: 1.005, boxShadow: "0 4px 12px rgba(0,0,0,0.4)" }}
                  className="flex items-center gap-3 rounded-lg border border-slate-800/60 bg-slate-900/40 px-3 py-2 transition-all duration-150 focus-visible:ring-2 focus-visible:ring-cyan-500"
                  role="listitem"
                  aria-label={`File result for ${r.path} with consensus ${getConsensusDisplay(r.consensus)}`}
                >
                  <FileCode className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                  <span className="text-sm font-mono text-slate-200 truncate flex-1" title={r.path}>
                    {r.path}
                  </span>
                  <span className="text-xs text-amber-300 font-mono tabular-nums shrink-0 hidden sm:inline">AST {r.astScore}</span>
                  <span
                    className={cn(
                      "text-xs px-2 py-0.5 rounded border uppercase tracking-wider shrink-0",
                      getConsensusClass(r.consensus)
                    )}
                  >
                    {getConsensusDisplay(r.consensus)}
                  </span>
                  <span className="text-xs font-mono text-slate-500 shrink-0 hidden md:block">{r.proofHash}</span>
                  <span className="shrink-0" aria-hidden="true">
                    {r.pushed ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <X className="h-3.5 w-3.5 text-slate-600" />
                    )}
                  </span>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )}
        <div className="flex items-center gap-3 pt-4 mt-3 border-t border-slate-800/60 text-xs text-slate-400">
          <Cpu className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
          <span className="text-sm font-medium">
            {cycleSummary}
          </span>
        </div >
      </CardContent>
    </Card>
  );
}