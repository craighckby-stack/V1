"use client";

import { Activity, Wifi, WifiOff, Cpu } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { usePipelineStore } from "@/lib/pipeline-store";
import { cn } from "@/lib/utils";

const STATUS_COLOR_MAP: Record<string, string> = {
  idle: "bg-slate-500/15 text-slate-300 border-slate-500/40",
  running: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
  paused: "bg-amber-500/15 text-amber-300 border-amber-500/40",
  error: "bg-rose-500/15 text-rose-300 border-rose-500/40",
};

const getLoopStatusColor = (status: string): string => {
  return STATUS_COLOR_MAP[status] || STATUS_COLOR_MAP.idle;
};

const getLoopStatusText = (status: string): string => {
  return status.charAt(0).toUpperCase() + status.slice(1);
};

interface StatusBadgeProps {
  status: string;
}

const StatusBadge: React.FC<StatusBadgeProps> = ({ status }) => {
  const colorClass = getLoopStatusColor(status);
  const statusText = getLoopStatusText(status);
  
  return (
    <Badge
      variant="outline"
      className={cn(
        "text-[11px] uppercase tracking-widest whitespace-nowrap transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-amber-500/70", 
        "px-3 py-1", // Increased touch target size
        colorClass
      )}
    >
      <span
        className={cn(
          "mr-1 inline-block h-1.5 w-1.5 rounded-full",
          status === "running" ? "bg-emerald-400 animate-pulse" : "bg-current"
        )}
        aria-hidden="true"
      />
      <span className="sr-only">{statusText} status</span>
      {statusText}
    </Badge>
  );
};

export function HeaderBar() {
  const { wsConnected, loopState } = usePipelineStore((s) => ({
    wsConnected: s.wsConnected,
    loopState: s.loopState,
  }));
  
  const status = loopState?.status ?? "idle";
  
  return (
    <header className="sticky top-0 z-40 backdrop-blur-md bg-slate-950/70 border-b border-slate-800/60" aria-label="Pipeline Status Header">
      <div className="mx-auto max-w-[1600px] px-4 sm:px-6 py-3 flex flex-col md:flex-row items-center justify-between gap-4 md:gap-6 flex-wrap">
        <div className="flex items-center gap-3 min-w-0 flex-grow">
          <div className="relative h-10 w-10 shrink-0 rounded-lg overflow-hidden ring-1 ring-amber-500/40 bg-slate-900">
            {/* eslint-disable-next-line @next/next/no-img-element -- small inline brand glyph in a 10x10 box, intentional raw img to avoid next/image sizing/optimization side effects */}
            <img
              src="/pipeline-hero.png"
              alt="Pipeline Logo"
              className="h-full w-full object-cover opacity-80"
            />
            <div className="absolute inset-0 bg-gradient-to-br from-amber-500/20 to-rose-500/20" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-slate-100 truncate">
              Architecture Helper Pipeline
              <span className="ml-2 text-xs text-amber-300 font-mono uppercase tracking-widest">
                v4.2 · LLM-enhanced
              </span>
            </h1>
            <p className="text-sm text-slate-500 truncate mt-0.5">
              Autonomous self-enhancement · 6-stage refactoring · real LLM + TS Compiler API AST + TF-IDF RAG
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap justify-center md:justify-end">
          {/* Subsystem health */}
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 focus-visible:ring-2 focus-visible:ring-amber-500/70 bg-slate-900/60 text-slate-300 border-slate-700/60 transition-colors duration-150"
            aria-label="6-Stage Refactoring"
          >
            <Cpu className="h-3 w-3 mr-1 text-cyan-400" aria-hidden="true" />
            6-Stage
          </Badge>
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 focus-visible:ring-2 focus-visible:ring-amber-500/70 bg-emerald-900/40 text-emerald-300 border-emerald-700/40 transition-colors duration-150"
            title="Real LLM via z-ai-web-dev-sdk"
            aria-label="Real LLM integration"
          >
            <Activity className="h-3 w-3 mr-1 text-emerald-400" aria-hidden="true" />
            LLM
          </Badge>
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 focus-visible:ring-2 focus-visible:ring-amber-500/70 bg-cyan-900/40 text-cyan-300 border-cyan-700/40 transition-colors duration-150"
            title="TypeScript Compiler API AST parser"
            aria-label="TypeScript Compiler API AST parser"
          >
            <Activity className="h-3 w-3 mr-1 text-cyan-400" aria-hidden="true" />
            TS AST
          </Badge>
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 focus-visible:ring-2 focus-visible:ring-amber-500/70 bg-slate-900/60 text-slate-300 border-slate-700/60 transition-colors duration-150"
            aria-label="Sanitizer component"
          >
            <Activity className="h-3 w-3 mr-1 text-rose-400" aria-hidden="true" />
            Sanitizer
          </Badge>
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 focus-visible:ring-2 focus-visible:ring-amber-500/70 bg-slate-900/60 text-slate-300 border-slate-700/60 transition-colors duration-150"
            aria-label="AST Gate mechanism"
          >
            <Activity className="h-3 w-3 mr-1 text-emerald-400" aria-hidden="true" />
            AST Gate
          </Badge>

          {/* Loop status */}
          <StatusBadge status={status} />

          {/* WS connection */}
          <Badge
            variant="outline"
            className={cn(
              "text-[11px] uppercase tracking-widest px-3 py-1 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-amber-500/70",
              wsConnected
                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                : "bg-slate-500/15 text-slate-400 border-slate-500/40"
            )}
            aria-label={wsConnected ? "WebSocket connection live" : "WebSocket connection idle"}
          >
            {wsConnected ? <Wifi className="h-3 w-3 mr-1" aria-hidden="true" /> : <WifiOff className="h-3 w-3 mr-1" aria-hidden="true" />}
            {wsConnected ? "ws live" : "ws idle"}
          </Badge>

          {/* Cycle count */}
          <Badge
            variant="outline"
            className="text-[11px] uppercase tracking-widest px-3 py-1 bg-slate-900/60 text-amber-300 border-amber-700/40 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-amber-500/70 whitespace-nowrap"
            aria-label={`Total cycles run: ${loopState?.stats?.totalRuns ?? 0}`}
          >
            cycles: <span className="ml-1 font-mono tabular-nums">{loopState?.stats?.totalRuns ?? 0}</span>
          </Badge>
        </div >
      </div >
    </header>
  );
}