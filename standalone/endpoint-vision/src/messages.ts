import { type ChatMessage, type LLMTool } from "@lmstudio/sdk";
// Copied from agent-toolkit by `npm run sync-standalone`.
import { stripThinking } from "./shared/compaction/history";

/** The parts of an LM Studio chat this file reads, so tests can pass plain objects. */
export type HistoryMessage = Pick<ChatMessage, "getRole" | "getText" | "getToolCallRequests" | "getToolCallResults">;

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/**
 * Converts LM Studio's chat into OpenAI chat messages. A user message's images (as data: URLs,
 * from `imagesOf`) go along as image_url parts; the original plugin sent the text alone.
 */
export async function toOpenAIMessages(
  history: Iterable<HistoryMessage>,
  imagesOf: (message: HistoryMessage) => Promise<string[]>,
): Promise<object[]> {
  const messages: object[] = [];
  for (const message of history) {
    switch (message.getRole()) {
      case "system":
        messages.push({ role: "system", content: message.getText() });
        break;

      case "user": {
        const text = message.getText();
        const images = await imagesOf(message);
        if (images.length === 0) {
          messages.push({ role: "user", content: text });
          break;
        }
        const content: ContentPart[] = [];
        if (text) content.push({ type: "text", text });
        // A data: URL is an image; anything else is a note about one that was left out.
        for (const url of images) content.push(url.startsWith("data:") ? { type: "image_url", image_url: { url } } : { type: "text", text: url });
        messages.push({ role: "user", content });
        break;
      }

      case "assistant": {
        const toolCalls = message.getToolCallRequests().map(call => ({
          id: call.id ?? "",
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        }));
        // Without the reply's thinking, which LM Studio keeps in the text: sent back every round, it
        // fills the server's context. Only the latest reply's thinking matters, and the model has it.
        messages.push({
          role: "assistant",
          content: stripThinking(message.getText(), { fresh: true }),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });
        break;
      }

      case "tool":
        for (const result of message.getToolCallResults()) {
          messages.push({ role: "tool", tool_call_id: result.toolCallId ?? "", content: result.content });
        }
        break;
    }
  }
  return messages;
}

/** LM Studio's tool definitions as OpenAI function tools, or undefined when there are none. */
export function toOpenAITools(definitions: LLMTool[]): object[] | undefined {
  const tools = definitions.map(tool => ({
    type: "function",
    function: {
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters ?? {},
    },
  }));
  return tools.length ? tools : undefined;
}
