import { peekNextTask } from "../src/lib/pipeline/autonomous/self-task-generator";

async function main() {
  try {
    // Run independent reads in parallel to reduce latency
    const [next, det] = await Promise.all([
      peekNextTask(),
      peekNextTask(true),
    ]);

    if (next) {
      console.log(
        "peekNextTask (full queue):",
        `[${next.kind}] ${next.filePath}:${next.line} deferred=${next.deferred} priority=${next.priority}`
      );
    } else {
      console.log("peekNextTask (full queue): NONE");
    }

    if (det) {
      console.log(
        "peekNextTask (deterministic-only, LLM-rate-limited mode):",
        `[${det.kind}] ${det.filePath}:${det.line} deferred=${det.deferred} priority=${det.priority}`
      );
    } else {
      console.log("peekNextTask (deterministic-only, LLM-rate-limited mode): NONE");
    }
  } catch (e) {
    const errorInfo = e instanceof Error ? e : new Error(`Non-Error object caught during task claim peek: ${String(e)}`);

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