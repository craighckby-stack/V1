"use client";

import { motion, AnimatePresence } from "framer-motion";
import { Scale, ShieldCheck, GitGraph, CheckCircle2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { usePipelineStore } from "@/lib/pipeline-store";
import { cn } from "@/lib/utils";

const SPEAKER_COLOR: Record<string, string> = {
  security: "from-rose-500/30 to-rose-700/20 ring-rose-500/40",
  architecture: "from-cyan-500/30 to-cyan-700/20 ring-cyan-500/40",
  lead: "from-emerald-500/30 to-emerald-700/20 ring-emerald-500/40",
};

const STANCE_COLOR: Record<string, string> = {
  OPPOSE: "bg-rose-500/15 text-rose-300 border-rose-500/40 hover:bg-rose-500/20",
  ENDORSE: "bg-emerald-500/15 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/20",
  SYNTHESIS: "bg-cyan-500/15 text-cyan-300 border-cyan-500/40 hover:bg-cyan-500/20",
};

/**
 * Safely calculates the friction percentage from an argument object.
 * Defaults to 0 if cognitiveFriction is missing or not a number.
 */
const getFrictionPercentage = (arg: { cognitiveFriction?: number }): number => {
  return (typeof arg.cognitiveFriction === 'number' ? arg.cognitiveFriction : 0) * 100;
};

export function DebateChamber() {
  const report = usePipelineStore((s) => s.pipelineReport);

  if (!report) {
    return (
      <Card className="bg-slate-950/60 border-slate-800/60 backdrop-blur transition-shadow hover:shadow-xl focus-visible:ring-2 focus-visible:ring-cyan-500/50 rounded-xl p-6 sm:p-8">
        <CardHeader className="pb-4">
          <CardTitle className="text-slate-100 flex items-center gap-3 text-xl">
            <Scale className="h-6 w-6 text-emerald-400" aria-hidden="true" />
            Code Review Tribunal
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-base text-slate-400 italic py-8 text-center">
            Run the pipeline to convene the dual-perspective review (Security vs Architecture).
          </p>
        </CardContent>
      </Card>
    );
  }

  const verdict = report.reviewVerdict;
  if (!verdict) {
    return (
      <Card className="bg-slate-950/60 border-slate-800/60 backdrop-blur transition-shadow hover:shadow-xl focus-visible:ring-2 focus-visible:ring-cyan-500/50 rounded-xl p-6 sm:p-8">
        <CardHeader className="pb-4">
          <CardTitle className="text-slate-100 flex items-center gap-3 text-xl">
            <Scale className="h-6 w-6 text-emerald-400" aria-hidden="true" />
            Code Review Tribunal
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-base text-slate-400 italic py-8 text-center">
            Review verdict not available yet.
          </p>
        </CardContent>
      </Card>
    );
  }

  // Ensure coefficients are treated as numbers before calculation, defaulting to 0 if not a number
  const consensusCoefficient = typeof verdict.consensusCoefficient === 'number' ? verdict.consensusCoefficient : 0;
  const cognitiveFriction = typeof verdict.cognitiveFriction === 'number' ? verdict.cognitiveFriction : 0;

  const consensusPct = Math.round(consensusCoefficient * 100);
  const frictionPct = Math.round(cognitiveFriction * 100);

  const consensusStatus = verdict.consensus as string | undefined;
  
  const statusMap: Record<string, string> = {
    "APPROVED": "bg-emerald-500/15 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/20",
    "CONDITIONAL_APPROVAL": "bg-amber-500/15 text-amber-300 border-amber-500/40 hover:bg-amber-500/20",
    // Default/Oppose style
    "DEFAULT": "bg-rose-500/15 text-rose-300 border-rose-500/40 hover:bg-rose-500/20",
  };

  // Use status directly if present, otherwise default to "DEFAULT"
  const finalConsensusStatus = consensusStatus || "DEFAULT";
  const badgeClasses = statusMap[finalConsensusStatus] || statusMap["DEFAULT"];

  return (
    <Card className="bg-slate-950/60 border-slate-800/60 backdrop-blur transition-shadow hover:shadow-xl focus-visible:ring-2 focus-visible:ring-cyan-500/50 rounded-xl p-6 sm:p-8">
      <CardHeader className="pb-5">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <CardTitle className="text-slate-100 flex items-center gap-3 text-xl">
            <Scale className="h-6 w-6 text-emerald-400" aria-hidden="true" />
            Code Review Tribunal
          </CardTitle>
          <div className="flex items-center gap-3">
            <Badge
              variant="outline"
              className={cn(
                "uppercase text-xs tracking-widest transition-colors duration-150",
                badgeClasses
              )}
              aria-label={`Consensus status: ${finalConsensusStatus.replace("_", " ")}`}
            >
              {finalConsensusStatus.replace("_", " ")}
            </Badge>
            <div className="text-right">
              <div className="text-xs uppercase tracking-widest text-slate-500">Consensus</div>
              <div className="text-2xl font-bold text-emerald-300 tabular-nums leading-none">
                {consensusPct}%
              </div>
            </div>
          </div>
        </div>
        <div className="space-y-3 mt-5">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between">
            <div className="text-xs uppercase tracking-widest text-slate-500 mb-1 sm:mb-0">Consensus Coefficient</div>
            <span className="tabular-nums text-emerald-300 text-base font-medium">{consensusPct}%</span>
          </div>
          <Progress
            value={consensusPct}
            className="h-2 bg-slate-800/60 [&>div]:bg-emerald-500 transition-all duration-300"
          />
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between">
            <div className="text-xs uppercase tracking-widest text-slate-500 mb-1 sm:mb-0">Cognitive Friction</div>
            <span className="tabular-nums text-amber-300 text-base font-medium">{frictionPct}%</span>
          </div>
          <Progress
            value={frictionPct}
            className="h-2 bg-slate-800/60 [&>div]:bg-amber-500 transition-all duration-300"
          />
        </div>
      </CardHeader>
      <CardContent>
        <div className="space-y-6">
          <AnimatePresence>
            {verdict.arguments?.length > 0 ? (
              verdict.arguments.map((arg, idx) => {
                // Calculate friction value once per argument
                const frictionValue = getFrictionPercentage(arg);
                
                return (
                  <motion.div
                    key={`${arg.speaker}-${idx}`}
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 12 }}
                    transition={{ delay: idx * 0.08, duration: 0.3 }}
                    className={cn(
                      "rounded-xl border p-4 bg-gradient-to-br transition-shadow duration-200 hover:shadow-lg focus-visible:ring-2 focus-visible:ring-cyan-500/50",
                      SPEAKER_COLOR[arg.speaker] ?? SPEAKER_COLOR.lead,
                      "border-slate-700/60"
                    )}
                  >
                    <div className="flex items-center gap-3 mb-3">
                      <span className="text-2xl">{arg.avatar}</span>
                      <span className="text-base font-semibold text-slate-100">{arg.speakerName}</span>
                      <Badge
                        variant="outline"
                        className={cn("text-[10px] uppercase tracking-widest transition-colors duration-150", STANCE_COLOR[arg.stance] ?? "")}
                        aria-label={`Stance: ${arg.stance}`}
                      >
                        {arg.stance}
                      </Badge>
                      <span className="ml-auto text-sm text-slate-400 font-mono">
                        {frictionValue.toFixed(0)}%
                      </span>
                    </div>
                    <p className="text-sm text-slate-200 leading-relaxed">{arg.statement}</p>
                    {arg.citations?.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {arg.citations.map((c, citationIdx) => (
                          <span
                            key={`${c}-${citationIdx}`}
                            className="text-[10px] text-slate-400 font-mono px-2 py-0.5 rounded bg-slate-950/40 border border-slate-800/60 focus-visible:ring-1 focus-visible:ring-cyan-500 transition-colors"
                            role="listitem"
                            tabIndex={0}
                            aria-label={`Citation: ${c}`}
                          >
                            {c}
                          </span>
                        ))}
                      </div>
                    )}
                  </motion.div>
                );
              })
            ) : (
              <p className="text-base text-slate-400 italic p-4 border border-dashed border-slate-800 rounded-lg text-center">
                No arguments recorded for this review.
              </p>
            )}
          </AnimatePresence>
        </div>

        <div className="mt-8 pt-6 border-t border-slate-800/60 space-y-4">
          <div className="flex items-start gap-3">
            <ShieldCheck className="h-5 w-5 text-rose-300 mt-0.5 shrink-0 flex-shrink-0" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <div className="text-xs uppercase tracking-widest text-slate-500">Security Findings</div>
              <ul className="text-sm text-slate-300 space-y-1 mt-1 list-disc list-inside ml-2">
                {verdict.securityPoints?.length > 0 ? (
                  verdict.securityPoints.map((p, i) => (
                    <li key={i} className="pl-1">{p}</li>
                  ))
                ) : (
                  <li className="pl-1 text-slate-400">No security findings reported.</li>
                )}
              </ul>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <GitGraph className="h-5 w-5 text-cyan-300 mt-0.5 shrink-0 flex-shrink-0" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <div className="text-xs uppercase tracking-widest text-slate-500">Architecture Findings</div>
              <ul className="text-sm text-slate-300 space-y-1 mt-1 list-disc list-inside ml-2">
                {verdict.architecturePoints?.length > 0 ? (
                  verdict.architecturePoints.map((p, i) => (
                    <li key={i} className="pl-1">{p}</li>
                  ))
                ) : (
                  <li className="pl-1 text-slate-400">No architecture findings reported.</li>
                )}
              </ul>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <CheckCircle2 className="h-5 w-5 text-emerald-300 mt-0.5 shrink-0 flex-shrink-0" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <div className="text-xs uppercase tracking-widest text-slate-500">Lead Verdict</div>
              <p className="text-sm text-slate-200 mt-1">{verdict.leadSummary || "No summary available"}</p>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}