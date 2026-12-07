"use client";

import { useEffect, useRef } from "react";
import { BookOpen } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { usePipelineStore } from "@/lib/pipeline-store";
import { cn } from "@/lib/utils";

const PROVENANCE_META: Record<string, { icon: typeof BookOpen; color: string; bg: string }> = {
  clean: { icon: BookOpen, color: "text-emerald-300", bg: "bg-emerald-500/15 border-emerald-500/40" },
  failure: { icon: BookOpen, color: "text-rose-300", bg: "bg-rose-500/15 border-rose-500/40" },
  synthesis: { icon: BookOpen, color: "text-cyan-300", bg: "bg-cyan-500/15 border-cyan-500/40" },
  contradicted: { icon: BookOpen, color: "text-amber-300", bg: "bg-amber-500/15 border-amber-500/40" },
};

export function MemoryBank() {
  const entries = usePipelineStore((s) => s.memoryEntries);
  const setEntries = usePipelineStore((s) => s.setMemoryEntries);
  const hasFetchedRef = useRef(false);
  const isFetchingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  const isLoading = isFetchingRef.current && !hasFetchedRef.current;

  useEffect(() => {
    return () => {
      // Cleanup on unmount
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  useEffect(() => {
    // Only run if not already fetched and not currently fetching
    if (hasFetchedRef.current || isFetchingRef.current) return;

    const fetchMemoryEntries = async () => {
      isFetchingRef.current = true;
      const abortController = new AbortController();
      abortControllerRef.current = abortController;
      
      const timeoutId = setTimeout(() => {
        abortController.abort();
      }, 10000);

      try {
        const fetchPromise = fetch("/api/memory/entries", {
          signal: abortController.signal
        });
        
        const res = await Promise.race([fetchPromise, new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("Request timeout after 10 seconds")), 10000))]);
        
        clearTimeout(timeoutId);

        if (!res.ok) {
          throw new Error(`Failed to fetch memory entries: HTTP status ${res.status} for endpoint /api/memory/entries`);
        }
        
        // Attempt to parse JSON, handling potential parsing errors explicitly
        const data = await res.json();
        
        // Input Validation Guard Clause
        if (!data || !Array.isArray(data.entries)) {
          throw new Error("Invalid API response structure: expected 'entries' array in response body. Received: " + JSON.stringify(data));
        }
        
        setEntries(data.entries);
        hasFetchedRef.current = true;
      } catch (error) {
        clearTimeout(timeoutId); // Ensure timeout is cleared even on error
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        if (error instanceof Error) {
          if (error.name === 'AbortError') {
            // Expected on component unmount or explicit abort
            console.log("Memory entry fetch aborted.");
          } else if (errorMessage.includes("Request timeout")) {
            console.error("Error loading memory entries from API: Request timed out.", { 
              context: "MemoryBank fetch",
              timestamp: new Date().toISOString()
            });
          } else {
            console.error("Error loading memory entries from API:", { 
              error: errorMessage, 
              context: "MemoryBank fetch",
              timestamp: new Date().toISOString()
            });
          }
        } else {
            // Handle non-Error objects that might be thrown (e.g., network errors without standard Error structure)
            console.error("Error loading memory entries from API: Unknown error type.", { 
              error: errorMessage, 
              context: "MemoryBank fetch",
              timestamp: new Date().toISOString()
            });
        }
      } finally {
        isFetchingRef.current = false;
        // Only clear the ref if this specific controller is still the active one
        if (abortControllerRef.current === abortController) {
          abortControllerRef.current = null;
        }
      }
    };

    fetchMemoryEntries();
  }, []);

  const validEntries = entries.filter(entry => {
    // Validate each entry to prevent crashes on malformed data
    return entry && 
           typeof entry === 'object' && 
           'id' in entry && 
           typeof entry.id === 'string' && // Added check for string ID
           'provenance' in entry &&
           typeof entry.provenance === 'string';
  }).map(entry => {
    // Diagnostic check: Ensure provenance exists in PROVENANCE_META
    if (!PROVENANCE_META[entry.provenance]) {
      console.warn(`MemoryBank received unknown provenance type: ${entry.provenance}. Defaulting to 'clean'.`);
      return { ...entry, provenance: 'clean' };
    }
    return entry;
  });

  return (
    <Card className="bg-slate-950/60 border border-slate-800/60 backdrop-blur transition-shadow duration-200 hover:shadow-2xl">
      <CardHeader className="pb-4 pt-6 sm:pb-6">
        <CardTitle className="text-slate-100 flex items-center gap-3 text-xl sm:text-2xl">
          <span 
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500/30 to-cyan-500/30 ring-1 ring-emerald-500/40 transition-transform duration-150 hover:scale-[1.05] focus-visible:ring-2 focus-visible:ring-emerald-400"
            aria-label="Memory Bank Icon representing stored knowledge"
          >
            <BookOpen className="h-5 w-5 text-emerald-300" aria-hidden="true" />
          </span>
          Memory Bank 
          <span className="text-xs text-slate-400 font-normal ml-2 hidden sm:inline">(RAG)</span >
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        {isLoading ? (
          <div className="py-16 text-center px-6">
            <p className="text-base text-slate-500 italic">Fetching memory entries... Check the network console for API errors if this persists.</p>
          </div>
        ) : validEntries.length === 0 ? (
          <div className="py-16 text-center px-6">
            <p className="text-base text-slate-500 italic">No memory entries found. The pipeline has not yet stored any knowledge, or the API returned an empty set.</p>
          </div>
        ) : (
          <ScrollArea className="h-[300px] pr-4">
            <div className="space-y-4 p-4 sm:p-6">
              {validEntries.map((entry) => {
                const meta = PROVENANCE_META[entry.provenance] ?? PROVENANCE_META.clean;
                const Icon = meta.icon;
                return (
                  <div
                    key={entry.id}
                    className="rounded-xl border border-slate-800/60 bg-slate-900/40 p-4 transition-all duration-200 hover:border-emerald-600/50 focus-visible:ring-2 focus-visible:ring-emerald-500"
                    role="region"
                    aria-labelledby={`entry-title-${entry.id}`}
                  >
                    <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 mb-3">
                      <Icon className={cn("h-4 w-4", meta.color)} aria-hidden="true" />
                      <Badge
                        variant="outline"
                        className={cn("text-[11px] uppercase tracking-wider transition-colors duration-150", meta.bg)}
                        aria-label={`${entry.provenance} provenance`}
                      >
                        {entry.provenance}
                      </Badge>
                      <Badge
                        variant="outline"
                        className="text-[11px] uppercase tracking-wider bg-slate-700/40 text-slate-300 border-slate-600/40 transition-colors duration-150"
                        aria-label={`Trust level: ${entry.trust ?? "unknown"}`}
                      >
                        {entry.trust ?? "unknown"}
                      </Badge>
                      {entry.filePath && (
                        <span className="ml-auto text-[10px] text-slate-500 font-mono truncate px-1 whitespace-nowrap" title={entry.filePath}>
                          {entry.filePath}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-slate-200 leading-relaxed mb-2">{entry.content ?? ""}</p>
                    {entry.diagnosis && (
                      <p className="text-xs text-slate-400 mt-1 italic border-l-2 border-cyan-600/50 pl-2">→ {entry.diagnosis}</p>
                    )}
                    {entry.cleanSnippet && (
                      <pre className="text-[10px] font-mono text-cyan-300 mt-3 bg-slate-950/60 border border-slate-800/60 rounded px-3 py-2 overflow-x-auto whitespace-pre-wrap break-words shadow-inner">
                        {entry.cleanSnippet}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}