"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { RefreshCw, Brain, AlertTriangle, CheckCircle, Clock, Loader2 } from "lucide-react";

interface SelfTask {
  id: string;
  kind: string;
  filePath: string;
  line: number;
  evidence: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
  attempts: number;
  deferred: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

const STATUS_STYLES: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: typeof Clock }> = {
  pending: { label: "Pending", variant: "outline", icon: Clock },
  in_progress: { label: "In Progress", variant: "default", icon: Loader2 },
  done: { label: "Done", variant: "default", icon: CheckCircle },
  failed: { label: "Failed", variant: "destructive", icon: AlertTriangle },
  skipped: { label: "Skipped", variant: "secondary", icon: CheckCircle },
};

/**
 * Helper function to extract summary details from a SelfTask.
 * @param task The task object.
 * @returns An object containing relevant display metadata.
 */
const getTaskSummary = (task: SelfTask) => ({
    attempts: task.attempts,
    deferred: task.deferred,
    lastError: task.lastError,
});

export function OracleTaskFeedPanel() {
  const [tasks, setTasks] = useState<SelfTask[]>([]);
  const [isLoadingInitial, setIsLoadingInitial] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const intervalRef = useRef<NodeJS.Timeout | null>(null);
  const _lastFetchTimeRef = useRef<number>(0);
  // In-flight guard via ref (not the `isRefreshing` STATE: a state read
  // inside the useCallback closure is stale — it never blocked, and
  // listing `isRefreshing` in the deps would churn the callback identity
  // and re-arm the polling effect on every toggle).
  const isRefreshingRef = useRef(false);

  const fetchTasks = useCallback(async (isInitialLoad: boolean = false) => {
    const _now = Date.now();
    // Only throttle subsequent polls, not the initial load
    if (!isInitialLoad && _now - _lastFetchTimeRef.current < 1000) {
      return;
    }
    _lastFetchTimeRef.current = _now;

    if (!isInitialLoad && isRefreshingRef.current) return;
    
    if (isInitialLoad) {
        setIsLoadingInitial(true);
        setError(null);
    } else {
        isRefreshingRef.current = true;
        setIsRefreshing(true);
        setError(null);
    }

    try {
      const response = await fetch("/api/self-enhance/tasks?limit=50");
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: Failed to fetch tasks from /api/self-enhance/tasks. ${response.statusText}`);
      }
      
      const data = await response.json();
      
      // Validate API response structure
      if (typeof data !== 'object' || data === null || !('tasks' in data) || !Array.isArray((data as { tasks?: unknown }).tasks)) {
        throw new Error("API response validation failed: Expected an object containing a 'tasks' array.");
      }
      
      // Safely assert tasks array and filter
      const rawTasks = (data as { tasks?: unknown }).tasks as unknown[];

      const oracleTasks: SelfTask[] = rawTasks.filter((t): t is SelfTask => {
        if (t && 
            typeof t === 'object' && 
            'id' in t && typeof t.id === 'string' &&
            'kind' in t && typeof t.kind === 'string' &&
            'filePath' in t && typeof t.filePath === 'string' &&
            'evidence' in t && typeof t.evidence === 'string' &&
            'status' in t && (t.status === "pending" || t.status === "in_progress" || t.status === "done" || t.status === "failed" || t.status === "skipped") &&
            t.kind === "oracle-failed-prophecy" // Filter oracle tasks during validation
        ) {
          // Type guard ensures t conforms to SelfTask structure
          return true;
        }
        return false;
      });
      
      setTasks(oracleTasks);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error during task fetch.";
      // Provide actionable error context
      setError(`Failed to refresh tasks from /api/self-enhance/tasks: ${msg}. Displaying cached data.`);
    } finally {
      isRefreshingRef.current = false;
      setIsRefreshing(false);
      if (isInitialLoad) {
        setIsLoadingInitial(false);
      }
    }
  }, []);

  useEffect(() => {
    // Initial load runs first
    fetchTasks(true);
    
    // Set up polling with bounded interval
    intervalRef.current = setInterval(() => {
        fetchTasks(false);
    }, 30_000);
    
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [fetchTasks]);

  const statusStyles = useMemo(() => STATUS_STYLES, []);

  if (isLoadingInitial) {
    return (
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Brain className="h-5 w-5" />
            Oracle → Task Feed
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-gray-400">Loading failed-prophecy tasks...</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="w-full">
      <CardHeader className="flex flex-col sm:flex-row items-start sm:items-center justify-between space-y-2 sm:space-y-0 pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Brain className="h-5 w-5" />
          Oracle → Task Feed
          {tasks.length > 0 && (
            <Badge variant="secondary" className="ml-2 text-xs h-6 px-2">
              {tasks.length}
            </Badge>
          )}
        </CardTitle>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => fetchTasks(false)}
          disabled={isRefreshing}
          className="h-10 w-10 p-0 transition-colors duration-150 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-indigo-500"
          aria-label="Refresh oracle task feed"
        >
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? "animate-spin" : ""}`} />
        </Button>
      </CardHeader>
      <CardContent>
        {error && (
          <p className="text-sm text-amber-600 mb-3 p-2 bg-amber-50 border border-amber-200 rounded" role="alert">
            {error}
          </p>
        )}
        {tasks.length === 0 && !error && !isRefreshing ? (
          <p className="text-sm text-gray-500 p-4 bg-gray-50 rounded-lg">
            No failed prophecies feeding tasks. The oracle&apos;s predictions are
            either unjudged, fulfilled, or not yet past their deadline.
          </p>
        ) : (
          <ScrollArea className="max-h-[400px]">
            <ul className="space-y-3 pr-2 sm:space-y-4">
              {tasks.map((task) => {
                const style = statusStyles[task.status] ?? statusStyles.pending;
                const StatusIcon = style.icon;
                const summary = getTaskSummary(task);
                return (
                  <li
                    key={task.id}
                    className="border border-gray-200 rounded-xl p-3 space-y-2 transition-all duration-150 hover:shadow-sm hover:border-indigo-300 focus-within:ring-2 focus-within:ring-indigo-500"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-mono text-gray-700 truncate" title={task.filePath}>
                        {task.filePath}
                      </span>
                      <Badge variant={style.variant} className="text-xs uppercase tracking-wider flex items-center gap-1 h-7 px-2">
                        <StatusIcon className="h-3 w-3" />
                        <span className="sr-only">{style.label} status</span>
                        {style.label}
                      </Badge>
                    </div>
                    <p className="text-sm text-gray-700 line-clamp-2" title={task.evidence}>
                      {task.evidence}
                    </p>
                    {(summary.attempts > 0 || summary.deferred > 0 || summary.lastError) && (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
                        {summary.attempts > 0 && <span className="flex items-center gap-1"><Clock className="h-3 w-3" /> Attempts: {summary.attempts}</span>}
                        {summary.deferred > 0 && <span className="flex items-center gap-1"><Clock className="h-3 w-3" /> Deferred: {summary.deferred}</span>}
                        {summary.lastError && (
                          <span className="text-amber-600 truncate" title={summary.lastError}>
                            Error: {summary.lastError.slice(0, 60)}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}