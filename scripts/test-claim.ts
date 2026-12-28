/**
 * Debug tool: peek at which SelfTask the loop's claimer would pick next.
 *
 * Cripple-check F18: this script used to HAND-DUPLICATE the claimNextTask
 * query (a "simulate exactly what claimNextTask does" copy). If the
 * ordering or filters ever changed in self-task-generator.ts, this script
 * drifted silently and showed a winner that was no longer real. It now
 * imports peekNextTask — the side-effect-free view over the SAME
 * taskClaimQuery object the claimer uses — so it can never disagree with
 * production. (The old copy also lacked the onlyDeterministic filter
 * dimension entirely.)
 */
import { peekNextTask } from "../src/lib/pipeline/autonomous/self-task-generator";

interface TaskDisplay {
  kind: string;
  filePath: string;
  line: number;
  deferred: number;
  priority: number;
}

function logTaskDetails(prefix: string, task: TaskDisplay | undefined) {
  if (task) {
    console.log(
      `${prefix}: [${task.kind}] ${task.filePath}:${task.line} deferred=${task.deferred} priority=${task.priority}`
    );
  } else {
    console.log(`${prefix}: NONE`);
  }
}

async function main() {
  try {
    // Run independent reads in parallel to reduce latency
    const [next, det] = await Promise.all([
      peekNextTask(),
      peekNextTask(true),
    ]);

    logTaskDetails("peekNextTask (full queue)", next as TaskDisplay | undefined);
    logTaskDetails(
      "peekNextTask (deterministic-only, LLM-rate-limited mode)",
      det as TaskDisplay | undefined,
    );
  } catch (e) {
    let errorInfo: { name: string; message: string; stack?: string };
    if (e instanceof Error) {
      errorInfo = e;
    } else if (e !== null && typeof e === 'object') {
      // Handle non-Error objects gracefully, preserving context from String(e)
      errorInfo = { name: 'UnknownError', message: `Non-Error object caught during task claim peek: ${String(e)}` };
    } else {
      // Handle primitives (including strings) and null/undefined explicitly
      errorInfo = {
        name: 'UnknownError',
        message: `Unexpected error type (${typeof e}) caught during task claim peek: ${String(e)}`,
      };
    }

    console.error(
      `Error during task claim peek: Failed to retrieve next task state. Type: ${errorInfo.name}. Context: ${errorInfo.message}`
    );
    if (errorInfo.stack) {
      console.error("Full stack trace:", errorInfo.stack);
    }
    process.exit(1);
  }
}

main();