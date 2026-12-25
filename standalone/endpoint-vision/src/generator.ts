import { type Chat, type GeneratorController, type LMStudioClient } from "@lmstudio/sdk";
import { configSchematics, globalConfigSchematics } from "./config";
import { chooseModel, EndpointError, streamChat } from "./endpoint";
import { imageDataUrl } from "./image";
import { type HistoryMessage, toOpenAIMessages, toOpenAITools } from "./messages";

/** The GeneratorController calls the stream is relayed to. */
export type GeneratorSink = Pick<
  GeneratorController,
  | "fragmentGenerated"
  | "toolCallGenerationStarted"
  | "toolCallGenerationNameReceived"
  | "toolCallGenerationArgumentFragmentGenerated"
  | "toolCallGenerationEnded"
  | "toolCallGenerationFailed"
>;

const THINK_START = "<think>";
const THINK_END = "</think>";

interface PendingToolCall {
  index: number;
  id: string;
  name: string | null;
  arguments: string;
}

/**
 * Passes a streamed chat completion on to LM Studio: reasoning (reasoning_content, as llama.cpp
 * and vLLM send it) inside think tags, the answer, and tool calls, one after another.
 */
export async function relayStream(events: AsyncIterable<any>, sink: GeneratorSink): Promise<void> {
  let reasoning = false;
  let current: PendingToolCall | null = null;
  let cutOff = false;

  const endReasoning = () => {
    if (!reasoning) return;
    sink.fragmentGenerated("</think>", { reasoningType: "reasoningEndTag" });
    reasoning = false;
  };

  const think = (text: string) => {
    if (!text) return;
    if (!reasoning) sink.fragmentGenerated("<think>", { reasoningType: "reasoningStartTag" });
    reasoning = true;
    sink.fragmentGenerated(text, { reasoningType: "reasoning" });
  };

  // Some models now and then write their thinking into the answer, opening it with <think>, and may
  // stop without closing it. It is passed on as thinking, so it neither looks like an answer nor
  // goes back to the model as one. `opening` holds the answer's first characters until they tell.
  let opening: string | null = "";
  let inlineThinking = false;
  let held = "";
  // Whether the answer has yet to start after such thinking: the blank lines between are dropped.
  let afterThinking = false;
  const content = (text: string): void => {
    if (inlineThinking) {
      held += text;
      const end = held.indexOf(THINK_END);
      if (end < 0) {
        // The end tag may be split over two pieces: its possible start waits for the next one.
        let keep = Math.min(held.length, THINK_END.length - 1);
        while (keep > 0 && !THINK_END.startsWith(held.slice(-keep))) keep--;
        think(held.slice(0, held.length - keep));
        held = held.slice(held.length - keep);
        return;
      }
      think(held.slice(0, end));
      endReasoning();
      inlineThinking = false;
      afterThinking = true;
      const answer = held.slice(end + THINK_END.length);
      held = "";
      return content(answer);
    }
    if (opening !== null) {
      opening += text;
      const start = opening.trimStart();
      if (start.startsWith(THINK_START)) {
        opening = null;
        inlineThinking = true;
        return content(start.slice(THINK_START.length));
      }
      if (THINK_START.startsWith(start)) return;
      text = opening;
      opening = null;
    }
    if (afterThinking) text = text.trimStart();
    if (!text) return;
    afterThinking = false;
    endReasoning();
    sink.fragmentGenerated(text);
  };
  /** Passes on what is still held, before a tool call or at the end. */
  const flushContent = () => {
    if (inlineThinking) think(held);
    else if (opening?.trim()) {
      endReasoning();
      sink.fragmentGenerated(opening);
    }
    inlineThinking = false;
    held = "";
    opening = null;
  };

  const finishToolCall = () => {
    if (current === null) return;
    const call = current;
    current = null;
    if (call.name === null) {
      sink.toolCallGenerationFailed(new Error("The model started a tool call without naming the tool."));
      return;
    }
    let parsed: unknown;
    try {
      parsed = call.arguments.trim() ? JSON.parse(call.arguments) : {};
    } catch {
      sink.toolCallGenerationFailed(new Error(`The arguments for ${call.name} are not valid JSON: ${call.arguments}`));
      return;
    }
    // LM Studio takes only an object; null, a list or a string would end the whole reply.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sink.toolCallGenerationFailed(new Error(`The arguments for ${call.name} must be a JSON object, not: ${call.arguments}`));
      return;
    }
    sink.toolCallGenerationEnded({ type: "function", name: call.name, arguments: parsed as Record<string, unknown>, ...(call.id ? { id: call.id } : {}) });
  };

  for await (const event of events) {
    const choice = event?.choices?.[0];
    const delta = choice?.delta;
    if (delta) {
      const thought = delta.reasoning_content ?? delta.reasoning;
      if (typeof thought === "string") think(thought);

      if (typeof delta.content === "string" && delta.content) content(delta.content);

      for (const piece of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        flushContent();
        endReasoning();
        const index: number = typeof piece.index === "number" ? piece.index : (current?.index ?? 0);
        // A new index (or, from servers that number every call 0, a new id) starts the next call.
        const startsNew = current === null || index !== current.index || (piece.id && current.id && piece.id !== current.id);
        if (startsNew) {
          finishToolCall();
          current = { index, id: piece.id ?? "", name: null, arguments: "" };
          sink.toolCallGenerationStarted(piece.id ? { toolCallId: piece.id } : undefined);
        }
        const call = current!;
        if (piece.id && !call.id) call.id = piece.id;
        const name = piece.function?.name;
        if (typeof name === "string" && name && call.name === null) {
          call.name = name;
          sink.toolCallGenerationNameReceived(name);
        }
        const fragment = piece.function?.arguments;
        if (typeof fragment === "string" && fragment) {
          call.arguments += fragment;
          sink.toolCallGenerationArgumentFragmentGenerated(fragment);
        }
      }
    }
    if (choice?.finish_reason) finishToolCall();
    if (choice?.finish_reason === "length") cutOff = true;
  }
  flushContent();
  endReasoning();
  finishToolCall();
  // LM Studio gives a plugin no way to say why a reply stopped, and a cut-off reply looked finished.
  // agent-toolkit-loop knows this error, makes room and goes on.
  if (cutOff) throw new EndpointError("The server cut this reply off: its context is full, or its limit on a reply's length was reached.");
}

/**
 * The images attached to a user message, as data: URLs. One that can't be sent (too big, a format
 * the server can't take) becomes a note in its place: otherwise every later message in the chat
 * failed on it.
 */
async function imagesOf(client: LMStudioClient, message: HistoryMessage): Promise<string[]> {
  const files = (message as any).getFiles?.(client) ?? [];
  const parts: string[] = [];
  for (const file of files) {
    if (!file.isImage()) continue;
    try {
      parts.push(await imageDataUrl(await file.getFilePath()));
    } catch (error: any) {
      parts.push(`[An attached image was left out: ${error?.message ?? error}]`);
    }
  }
  return parts;
}

export async function generate(ctl: GeneratorController, history: Chat): Promise<void> {
  const global = ctl.getGlobalPluginConfig(globalConfigSchematics);
  const settings = { baseUrl: global.get("baseUrl"), apiKey: global.get("apiKey") };
  const signal = ctl.abortSignal;

  try {
    const model = await chooseModel(settings, ctl.getPluginConfig(configSchematics).get("model"), { signal });
    const messages = await toOpenAIMessages(history, message => imagesOf(ctl.client, message));
    const tools = toOpenAITools(ctl.getToolDefinitions());
    await relayStream(streamChat(settings, { model, messages, ...(tools ? { tools } : {}) }, signal), ctl);
  } catch (error: any) {
    if (signal.aborted || error?.name === "AbortError") return; // the user stopped it
    if (error instanceof EndpointError) throw new Error(error.message);
    throw error;
  }
}
