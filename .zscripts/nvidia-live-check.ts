/**
 * nvidia-live-check — A/B a model id through the REAL call path
 * (nvidiaComplete: config read → dead-cooldown check → guided_json
 * chat completion → usage parse). Temporarily points LlmConfig at the
 * requested model, runs one tribunal-style guided_json call, prints
 * latency + content + JSON validity, then RESTORES the previous model.
 *
 * Run: bun .zscripts/nvidia-live-check.ts <model-id>
 */
import { db } from "@/lib/db";
import { nvidiaComplete } from "@/lib/pipeline/llm/nvidia-direct";

interface JsonVerdict {
  verdict: "approve" | "reject";
  reason: string;
}

async function switchModel(modelId: string): Promise<string> {
  const row = await db.llmConfig.findUnique({ where: { id: "singleton" } });
  const prevModel = row?.nvidiaModel ?? "";
  await db.llmConfig.update({ where: { id: "singleton" }, data: { nvidiaModel: modelId } });
  return prevModel;
}

async function restoreModel(prevModel: string): Promise<void> {
  await db.llmConfig.update({ where: { id: "singleton" }, data: { nvidiaModel: prevModel } }).catch(() => {});
}

function validateJsonVerdict(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { verdict?: string };
    return typeof parsed.verdict === "string";
  } catch {
    return false;
  }
}

function validateModelId(modelId: string): void {
  if (!modelId || !modelId.includes("/")) {
    throw new Error("Invalid model ID format. Expected format: 'model-name/version'");
  }
}

async function main(): Promise<void> {
  const model = process.argv[2];
  validateModelId(model);
  
  const prevModel = await switchModel(model);
  
  try {
    let result;
    try {
      result = await nvidiaComplete({
        systemPrompt: "You are a code review judge. Answer ONLY with the requested JSON object.",
        userPrompt:
          'Review this one-line change: "- oldFunc(a, b);" → "+ newFunc(a, b);". Reply as JSON: {"verdict":"approve"|"reject","reason":"<short text>"}',
        temperature: 0.1,
        maxTokens: 300,
        guidedJson: {
          type: "object",
          properties: {
            verdict: { type: "string", enum: ["approve", "reject"] },
            reason: { type: "string" },
          },
          required: ["verdict", "reason"],
        },
      });
    } catch (error) {
      result = {
        ok: false,
        latencyMs: 0,
        retries: 0,
        content: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    
    const jsonValid = validateJsonVerdict(result.content);
    
    console.log(
      JSON.stringify(
        {
          model,
          ok: result.ok,
          latencyMs: result.latencyMs,
          retries: result.retries ?? 0,
          guidedJsonValid: jsonValid,
          content: result.content.slice(0, 300),
          error: result.error?.slice(0, 200) ?? null,
        },
        null,
        2,
      ),
    );
  } finally {
    await restoreModel(prevModel);
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e: unknown) => {
    console.error("live check failed:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  });