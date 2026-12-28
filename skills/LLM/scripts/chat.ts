import ZAI, { ChatMessage } from "z-ai-web-dev-sdk";

interface CompletionResult {
  content?: string;
}

function buildMessages(prompt: string): ChatMessage[] {
  return [
    {
      role: "assistant",
      content: "Hi, I'm a helpful assistant."
    },
    {
      role: "user",
      content: prompt,
    },
  ];
}

const ChatOptions = {
  stream: false,
  thinking: { type: "disabled" } as const,
};

function logResponse(output: string | any): void {
  console.log("Chat reply:");
  if (typeof output === "string") {
    console.log(output);
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
}

async function main(prompt: string) {
  try {
    const zai = await ZAI.create();

    const messages: ChatMessage[] = buildMessages(prompt);

    const response = await zai.chat.completions.create({
      messages,
      ...ChatOptions,
    });

    const reply = (response.choices?.[0]?.message as CompletionResult)?.content;
    logResponse(reply ?? JSON.stringify(response, null, 2));
  } catch (err: any) {
    console.error("Chat failed:", err?.message || err);
  }
}

main('What is the capital of France?');