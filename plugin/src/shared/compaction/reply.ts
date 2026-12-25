import { compact, type CompactOptions, earlierRecord, foldable } from "./compact";
import { fromChat, isFailure, isSideQuestion, roughSize, roughTokens, stripThinking, toMessageData, withoutSideQuestions, withoutThinking, withText, type Msg } from "./history";
import { maskToolResults } from "./mask";
import { CHANGES, openTasks } from "./pinned";
import { readSummaryState, writeSummary, writeSummaryState } from "./summary";
import { TRANSCRIPT_PATH, updateTranscript } from "./transcript";

/**
 * Where a reply goes. agent-toolkit-loop shows it in LM Studio's chat; the eval runner records it.
 * Text and tool requests of one round belong together, so `newRound` starts fresh blocks.
 */
export interface ReplyOutput {
  newRound(): void;
  text(content: string): void;
  reasoning(content: string): void;
  reasoningEnded(): void;
  toolRequest(callId: number, request: { id?: string; name: string; arguments?: Record<string, unknown>; pluginIdentifier?: string }): void;
  /**
   * The state of one call, as LM Studio's own loop shows it: generating, confirming, calling, then
   * succeeded, failed or denied. LM Studio's chat shows a confirmation only for a call it has a status for.
   */
  toolStatus?(callId: number, status: ToolStatus): void;
  toolResult(callId: number, toolCallId: string | undefined, content: string): void;
  /** Shown to the user but kept out of what the model sees later. */
  notice(text: string): void;
  /** A side question's answer: shown, kept out of the conversation. */
  sideAnswer(content: string): void;
}

/** The SDK's ToolStatusStepStateStatus, kept here so the eval runner needs no SDK types. */
export type ToolStatus =
  | { type: "generatingToolCall"; name?: string; pluginIdentifier?: string }
  | { type: "toolCallGenerationFailed"; error: string }
  | { type: "confirmingToolCall" }
  | { type: "toolCallDenied"; denyReason?: string }
  | { type: "callingTool" }
  | { type: "toolCallFailed"; error: string }
  | { type: "toolCallSucceeded"; timeMs: number };

export interface ReplySettings extends CompactOptions {
  /** Every this many user messages, the open tasks are restated at the end of the prompt; 0 only when compacting. */
  taskReminderEvery: number;
  showNotices: boolean;
}

/** Side questions answered from what is already known: at most this many earlier ones are kept. */
const MAX_SIDE_EXCHANGES = 20;
/**
 * Times one reply may stop to make room between rounds however little that frees. After that it still
 * stops, as often as the work needs, but only when it frees a useful amount: the model re-reads the
 * prompt each time. A fixed limit left long replies with no room for tool output, and then none at all.
 */
const FREE_RESTARTS = 3;
/**
 * Times one exact call may give the same result in a reply. Making room lets a call be repeated, as
 * its output may be hidden by then; this ends a model that only reads the same files over and over.
 */
const MAX_SAME_RESULT = 6;
/** Tokens kept free of tool results: the template's markers around them, and a start on the next message. */
const RESULT_MARGIN = 1000;
/** Times in a row one reply asks again for a tool call the SDK could not read, with no call working in between. */
const MAX_INVALID_RETRIES = 2;

/**
 * The first line of a result, without "Error:", for a card or a refusal. The SDK sends a tool's text
 * as a JSON string, so it is read as one first: its line breaks are escaped in it.
 */
function firstLine(content: string, max: number): string {
  let text = content;
  if (text.startsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") text = parsed;
    } catch {
      // not a JSON string after all
    }
  }
  return text.replace(/^Error:\s*/, "").split(/\r?\n/)[0].slice(0, max);
}

/** Times in a row one reply goes on after the server said its context is full, with no call working in between. */
const MAX_FULL_RETRIES = 2;
/**
 * A remote model cannot count tokens, so its prompts are measured by their length, and code, JSON and
 * paths run denser than the estimate: a 131k context was full at an estimate of about 105k.
 */
const REMOTE_SHARE = 0.8;

/** The context a reply may use: the loaded size or the user's cap, less for a model whose tokens are only estimated. */
export function usableContext(options: { remote: boolean; loaded?: number; cap: number }): number {
  const { cap, loaded } = options;
  if (options.remote) return Math.floor((cap || 32_768) * REMOTE_SHARE);
  return cap > 0 ? Math.min(loaded ?? cap, cap) : (loaded ?? 32_768);
}

/** Whether an error is the model or its server saying that the prompt, or the reply, no longer fits the context. */
export const isContextFull = (error: unknown) =>
  /context (window|size|length)|context is full|context_length_exceeded|maximum context|prompt is too long/i.test(String((error as any)?.message ?? error));

/**
 * Whether two results are the same output. capTools cuts one to the room there was at the time, so
 * the same file can come back at different lengths: a cut one is compared by its start and its end.
 */
function sameOutput(a: string, b: string): boolean {
  if (a === b) return true;
  const note = /(\\n|\n)\[cut to fit the context[\s\S]*$/;
  if (!note.test(a) && !note.test(b)) return false;
  const ends = (text: string) => {
    const body = text.replace(note, "").replace(/^"|"$/g, "");
    return `${body.slice(0, 90)}\n${body.slice(-90)}`;
  };
  return ends(a) === ends(b);
}

/**
 * One reply of agent-toolkit-loop: answers a /btw side question without tools, or runs the model on
 * a prompt made to fit (see compact), restating the open tasks at the end, refusing a call that
 * already failed twice exactly as it is, turning an unreadable tool call into a message the model
 * can fix instead of a dead reply, and making room between rounds when a long reply outgrows the
 * context.
 */
export async function runReply(input: {
  sdk: { Chat: any };
  model: any;
  history: any;
  tools: any[];
  /** Tokens the tool definitions take in every prompt. */
  toolTokens: number;
  chatDir: string;
  settings: ReplySettings;
  out: ReplyOutput;
  signal: AbortSignal;
  /**
   * Asks the user to approve a tool call before it runs. agent-toolkit-loop passes LM Studio's
   * confirmation dialog; left out, every call runs (the eval runner, which has no user).
   */
  confirm?: (
    callId: number,
    request: { name: string; arguments: Record<string, unknown>; pluginIdentifier?: string },
  ) => Promise<{ allow: true; arguments?: Record<string, unknown> } | { allow: false; reason?: string }>;
  /** Most rounds of tool calls in the whole reply, restarts included (none: the SDK's default). */
  maxRounds?: number;
  /** Called whenever the reply starts on a new prompt, so capped tools may hand out their full share again. */
  refillToolBudget?: () => void;
  /** Called before each prompt is sent and after each prediction with the tokens left for tool results, so capped tools hand out no more. */
  fitToolResults?: (tokens: number) => void;
  /**
   * Called with the tokens the model writes as it writes them, and when each round starts: tools
   * run while the prediction streams, and the room for their results shrinks with it.
   */
  takeToolRoom?: (tokens: number) => void;
  startToolRound?: () => void;
  /** For the eval runner: every message the reply produces, and every prediction's stats. */
  hooks?: { onMessage?: (message: any) => void; onPredictionCompleted?: (result: any) => void };
}): Promise<void> {
  const { sdk, model, out } = input;
  // A copy: a server that says its context is full sooner than estimated lowers what is usable.
  const settings = { ...input.settings };
  const all = fromChat(input.history.getMessagesArray());
  const system = all[0]?.role === "system" ? all[0].text : "";
  const msgs = all.filter(m => m.role !== "system");
  await updateTranscript(input.chatDir, all).catch(() => {});

  const build = (systemText: string, list: Msg[]) => {
    const chat = sdk.Chat.from(systemText ? [{ role: "system", content: systemText }] : []);
    for (const msg of list.map(withoutThinking)) chat.append(msg.original ?? toMessageData(msg));
    return chat;
  };
  const estimate = (systemText: string, list: Msg[]) => roughTokens(systemText) + list.reduce((s, m) => s + roughSize(m), 0) + input.toolTokens;
  // The estimate is fair for English text and code only: images, files and other scripts (Chinese
  // runs near one character a token) are counted exactly whatever the size.
  const estimateIsFair = (systemText: string, list: Msg[]) => {
    if (list.some(m => (m.original as any)?.hasFiles?.())) return false;
    const text = systemText + list.map(m => m.text).join("");
    return (text.match(/[^\x00-\x7f]/g)?.length ?? 0) < text.length * 0.1;
  };
  const count = async (systemText: string, list: Msg[]) => {
    const rough = estimate(systemText, list);
    // Counting exactly renders and tokenizes the whole prompt; not worth it far below the high mark.
    if (rough < settings.usable * settings.high * 0.5 && estimateIsFair(systemText, list)) return rough;
    try {
      return (await model.countTokens(await model.applyPromptTemplate(build(systemText, list)))) + input.toolTokens;
    } catch {
      // Some templates refuse a prompt they did not make (no user turn, say); estimate instead.
      return rough;
    }
  };
  // Nor is the whole history worth counting when it is far over the high mark: compacting is due
  // whatever the exact number. Only that first size is taken this way; the sizes compacting decides
  // by are counted, as code can run well over the estimate.
  const roughly = (systemText: string, list: Msg[]) => {
    const rough = estimate(systemText, list);
    return rough > settings.usable * settings.high * 1.3 && estimateIsFair(systemText, list) ? rough : undefined;
  };
  // The size of a prompt about to be sent, for the room tool results have: counted, or when it was
  // only estimated (a small prompt), taken at the dense end, as code and data run near 2.5
  // characters a token. Too little room only cuts a result; too much overflows the context.
  const sizeForRoom = (counted: number, systemText: string, list: Msg[]) =>
    counted === estimate(systemText, list) ? Math.ceil(counted * 1.4) : counted;

  const last = msgs[msgs.length - 1];
  if (last && isSideQuestion(last)) return answerSideQuestion();

  // The conversation without side questions, made to fit.
  let compacted;
  try {
    compacted = await compact({ system, msgs: withoutSideQuestions(msgs), count, roughly, model, chatDir: input.chatDir, options: settings, signal: input.signal });
    if (compacted.fresh && settings.showNotices) {
      const how = compacted.stage === 1 ? "hid older tool output" : "summarized the earlier conversation";
      const about = compacted.beforeEstimated ? "about " : "";
      out.notice(`Context: ${how}, ${about}${compacted.before.toLocaleString("en-US")} → ${compacted.after.toLocaleString("en-US")} tokens.${compacted.note ? ` (${compacted.note})` : ""}`);
    }
  } catch (error: any) {
    if (input.signal.aborted) throw error;
    out.notice(`Context: could not compact (${error?.message ?? error}); the full conversation was sent.`);
    compacted = { system, msgs: withoutSideQuestions(msgs), stage: 0 as const, before: 0, after: 0 };
  }

  // The open tasks, restated at the very end where a small model attends most. A reminder stays on
  // the message it was added to in later prompts too: taken off, the prompt would differ from the
  // last one there, and the model re-read everything after it.
  // Kept without thinking, as it is sent: a remote model's prompt is measured from this list, and
  // thinking left in it was counted as filling a context it was no longer in.
  let prompt = compacted.msgs.map(withoutThinking);
  const userTurns = prompt.filter(m => m.role === "user").length;
  const tasks = openTasks(withoutSideQuestions(msgs));
  const reminderDue = settings.taskReminderEvery > 0 && userTurns % settings.taskReminderEvery === 0;
  const saved = (await readSummaryState(input.chatDir)).reminders ?? [];
  let reminders = saved.filter(r => prompt.some(m => m.n === r.n && m.role === "user"));
  const latest = prompt.map(m => m.role).lastIndexOf("user");
  if (tasks && (compacted.stage > 0 || reminderDue) && latest >= 0) {
    reminders = [...reminders.filter(r => r.n !== prompt[latest].n), { n: prompt[latest].n, text: tasks }];
  }
  if (JSON.stringify(reminders) !== JSON.stringify(saved)) {
    await writeSummaryState(input.chatDir, { ...(await readSummaryState(input.chatDir)), reminders }).catch(() => {});
  }
  const reminderOf = new Map(reminders.map(r => [r.n, r.text]));
  prompt = prompt.map(m => (m.role === "user" && reminderOf.has(m.n) ? withText(m, `${m.text}\n\n(${reminderOf.get(m.n)})`) : m));

  // A call that failed twice exactly as written is refused the third time, with the reason.
  const failures = new Map<string, { count: number; reason: string }>();
  const keyOf = (name: string, args: unknown) => `${name} ${JSON.stringify(args ?? {})}`;
  const pendingKeys = new Map<string, string>();
  // And so is a call that already got the very same result twice: a small model can rewrite the same
  // files until it runs out of rounds, each call "working". Waiting on a task, or checking whether a
  // server is up, is meant to repeat.
  const repeats = new Map<string, { content: string; count: number }>();
  // The same count over the whole reply, which making room does not reset.
  const sameResults = new Map<string, { content: string; count: number }>();
  const MEANT_TO_REPEAT = new Set(["task_output", "task_wait", "task_list", "run_command"]);
  // A refusal's text is not a result of the call, and must not reset or feed either count.
  const refused = new Set<string>();

  // The SDK numbers each call (callId) when the model finishes writing it; the request block, the
  // confirmation and the result all use that number, matched to the result by the request's id.
  const callIds = new Map<string, number>();
  const shown = new Set<number>();
  let nextOwnId = 1_000_000;
  const numberFor = (id: string | undefined) => {
    if (!id) return nextOwnId++;
    if (!callIds.has(id)) callIds.set(id, nextOwnId++);
    return callIds.get(id)!;
  };
  // Which plugin each tool comes from, for the request block and the status, as LM Studio shows them.
  // The SDK runs the last tool of a name, so the last one names the plugin, identifier or not.
  const pluginOf = new Map<string, string | undefined>(input.tools.map(t => [t?.name, t?.pluginIdentifier]));
  const showRequest = (callId: number, request: { id?: string; name: string; arguments?: Record<string, unknown> }) => {
    if (shown.has(callId)) return;
    shown.add(callId);
    if (!statusOf.has(callId)) setStatus(callId, { type: "generatingToolCall", name: request.name, pluginIdentifier: pluginOf.get(request.name) });
    out.toolRequest(callId, { id: request.id, name: request.name, arguments: request.arguments, pluginIdentifier: pluginOf.get(request.name) });
  };
  // Each call's state, and when it started running, for the time LM Studio shows once it is done.
  const statusOf = new Map<number, ToolStatus["type"]>();
  const startedAt = new Map<number, number>();
  const setStatus = (callId: number, status: ToolStatus) => {
    statusOf.set(callId, status.type);
    if (status.type === "callingTool") startedAt.set(callId, Date.now());
    out.toolStatus?.(callId, status);
  };
  const finish = (callId: number, content: string) => {
    const state = statusOf.get(callId);
    // A call the SDK could not use already says so; its result is only the reason.
    if (state === "toolCallDenied" || state === "toolCallSucceeded" || state === "toolCallFailed" || state === "toolCallGenerationFailed") return;
    // MCP tools report a failure as {"isError": true, ...} rather than with "Error:".
    if (isFailure(content) || /^\s*\{[\s\S]*"isError"\s*:\s*true/.test(content)) {
      setStatus(callId, { type: "toolCallFailed", error: firstLine(content, 300) });
    } else {
      setStatus(callId, { type: "toolCallSucceeded", timeMs: Date.now() - (startedAt.get(callId) ?? Date.now()) });
    }
  };

  const restartMask = { keepRounds: Math.max(1, settings.keepRounds - 2), maxResultChars: settings.maxResultChars };
  const headroom = Math.min(8000, Math.max(1500, Math.floor(settings.usable * 0.15)));
  // Under the headroom, so output worth hiding builds up before the context runs out.
  const usefulRoom = Math.floor(headroom / 2);
  let current = build(compacted.system, prompt);
  let produced: Msg[] = [];
  let roundsDone = 0;
  // The SDK's numbers for this round's calls, in order, and those of the last assistant message.
  let roundCallIds: number[] = [];
  let lastCallNumbers: number[] = [];
  // A reply that ended with nothing but thinking is followed up once, not again and again, until a
  // tool call works: a long reply can end that way more than once.
  let nudgedEmpty = false;
  // A reply cut off with nothing to hide is tried once more, asked to fit in the room there is.
  let askedToFit = false;
  // Whether the prompt was rebuilt just to leave out thinking, and whether the model's template sends
  // earlier thinking back at all (undefined until two rounds have shown it).
  let shedThinking = false;
  let sendsThinking: boolean | undefined;
  // Times the reply stopped to make room (hiding older output, or leaving out thinking), and times
  // in a row it asked again for a tool call the SDK could not read.
  let restarts = 0;
  let invalidRetries = 0;
  const carriedThinking = (list: Msg[]) => list.reduce((sum, m) => sum + roughTokens(m.text) - roughTokens(withoutThinking(m).text), 0);
  const sizeOf = (list: Msg[]) => list.reduce((sum, m) => sum + roughSize(m), 0);
  // Everything said so far, whole, for the record that replaces older steps: the conversation, then
  // the finished messages of this reply. `prompt` has the same messages with older output hidden.
  const conversation = withoutSideQuestions(msgs).map(withoutThinking);
  const request = conversation.filter(m => m.role === "user").at(-1);
  const written: Msg[] = [];
  let replySummary: { text: string; upTo: number } | undefined;
  let fullRetries = 0;
  const foldGain = (list: Msg[]) => (settings.summarize ? foldable(list, settings.usable, request).gain : 0);
  /**
   * The prompt with older output hidden and, when that leaves it nearly full, everything before the
   * last steps replaced by a record: the user's request stays word for word, and the steps are listed
   * from the tool calls and summarized by the model. `now` is how full the context is.
   */
  const makeRoom = async (list: Msg[], now: number): Promise<{ msgs: Msg[]; hidden: boolean; folded: boolean }> => {
    const masked = maskToolResults(list, restartMask);
    const msgs = masked.msgs.map(withoutThinking);
    const freed = sizeOf(list) - sizeOf(msgs);
    const { cut, gain } = foldable(msgs, settings.usable, request);
    const nearlyFull = now - freed > settings.usable * 0.75 || freed < usefulRoom;
    if (!settings.summarize || !nearlyFull || gain < usefulRoom) return { msgs, hidden: masked.hidden > 0, folded: false };

    const tail = msgs.slice(cut);
    const all = [...conversation, ...written];
    // Notes to the model (user messages without a number) are only in the prompt.
    const older = all.slice(0, all.length - tail.filter(m => m.role !== "user" || m.n > 0).length);
    const state = await readSummaryState(input.chatDir);
    const previous = replySummary?.text ?? state.summary;
    const fresh = replySummary ? older.slice(replySummary.upTo) : older.filter(m => m.n === 0 || m.n > state.coversUpTo);
    let summary = previous;
    try {
      summary = await writeSummary(model, previous, fresh, { inputTokens: Math.floor(settings.usable * 0.5), signal: input.signal });
      replySummary = { text: summary, upTo: older.length };
    } catch (error) {
      if (input.signal.aborted) throw error;
      // Without a new summary, the last one and the list of steps still say what was done.
    }
    const asked = request && !tail.some(m => m.role === "user" && m.n === request.n) ? request : undefined;
    const record = earlierRecord(older.filter(m => m !== asked), {
      usable: settings.usable,
      summary,
      where:
        `The conversation so far, and the first steps of the reply you are writing, were compacted to save context. The full text of the messages before this reply is in ${TRANSCRIPT_PATH} ` +
        "in the chat's folder; for a step of this reply, read the file or make the call again if you need a detail.",
    });
    const tasks = openTasks(all);
    const text = [record, ...(asked ? [`The request you are working on:\n${asked.text}`] : []), "(You already did the steps in the record. Carry on from there; do not start over.)", ...(tasks ? [`(${tasks})`] : [])].join("\n\n");
    const opening: Msg = asked ? withText(asked, text) : { role: "user", text, calls: [], results: [], n: tail[0]?.n ?? 0 };
    const opened = !asked && tail[0]?.role === "user" ? [withText(tail[0], `${text}\n\n${tail[0].text}`), ...tail.slice(1)] : [opening, ...tail];
    return { msgs: opened, hidden: true, folded: true };
  };
  const writesInParts = input.tools.some(t => t?.name === "write_file");
  // A note to the model at the end of the prompt, added to the user message there if there is one:
  // two user messages in a row break some templates.
  const withNote = (written: Msg[], note: string): Msg[] => {
    const list = written.map(withoutThinking);
    const end = list.at(-1);
    if (end?.role === "user") return [...list.slice(0, -1), withText(end, `${end.text}\n\n${note}`)];
    return [...list, { role: "user", text: note, calls: [], results: [], n: 0 }];
  };
  // The first prompt's size is known from compacting it; the reminders add little.
  let promptSize: number | undefined = compacted.after
    ? sizeForRoom(compacted.after, compacted.system, compacted.msgs) + reminders.reduce((sum, r) => sum + roughTokens(r.text), 0)
    : undefined;
  for (;;) {
    if (input.maxRounds !== undefined && roundsDone >= input.maxRounds) return;
    // Results take their share again on each new prompt, within the room it leaves. Told now, not
    // only after a prediction: the SDK starts tools while the prediction is still streaming.
    input.refillToolBudget?.();
    if (input.fitToolResults) {
      promptSize ??= sizeForRoom(await count(compacted.system, prompt), compacted.system, prompt);
      input.fitToolResults(settings.usable - promptSize - RESULT_MARGIN);
    }
    promptSize = undefined;
    const stop = new AbortController();
    const signal = AbortSignal.any([input.signal, stop.signal]);
    let overflowing = false;
    // Tokens the last prediction filled, plus the rough size of the results that came after it.
    let used = 0;
    let promptTokens = 0;
    // The size of this prompt as first sent, and what the reply had added to it by the last prediction.
    let firstPromptTokens: number | undefined;
    let addedBefore: Msg[] = [];
    let roundResults = 0;
    // Whether the restart about to happen hides old tool output (rather than only leaving out thinking).
    let hidesOutput = false;
    // Whether the last prediction stopped because the context was full, cut off mid-sentence.
    let cutOff = false;
    // What the model wrote outside its thinking in the latest round, and whether it thought at all.
    let roundSaid = "";
    let roundThought = false;
    // Whether the model wrote a tool call in the latest round that the SDK could not read at all.
    let roundUnreadable = false;
    /**
     * Tokens of thinking that a rebuilt prompt would leave out. Some templates drop it anyway, which
     * shows in how much the prompt grew since this one was first sent. Until that is known, a rebuild
     * is tried once.
     */
    const thinkingToShed = () => {
      const earlier = carriedThinking(addedBefore);
      if (sendsThinking === undefined && earlier >= 500 && firstPromptTokens !== undefined) {
        const grown = promptTokens - firstPromptTokens;
        sendsThinking = grown - sizeOf(addedBefore.map(withoutThinking)) > earlier / 2;
      }
      if (sendsThinking === false || (sendsThinking === undefined && shedThinking)) return 0;
      return carriedThinking(produced);
    };
    try {
      await model.act(current, input.tools, {
        signal,
        ...(input.maxRounds !== undefined ? { maxPredictionRounds: input.maxRounds - roundsDone } : {}),
        onRoundStart: () => {
          roundsDone++;
          roundResults = 0;
          roundCallIds = [];
          roundSaid = "";
          roundThought = false;
          roundUnreadable = false;
          input.startToolRound?.();
          out.newRound();
        },
        onPredictionFragment: (fragment: any) => {
          input.takeToolRoom?.(fragment.tokensCount ?? roughTokens(fragment.content ?? ""));
          if (fragment.reasoningType === "reasoning") {
            roundThought = true;
            out.reasoning(fragment.content);
          } else if (fragment.reasoningType === "reasoningEndTag") out.reasoningEnded();
          else if (fragment.reasoningType === "none" || !fragment.reasoningType) {
            roundSaid += fragment.content;
            out.text(fragment.content);
          }
          // reasoningStartTag is dropped: its text is LM Studio's internal marker.
        },
        // A status for each call from the moment the model starts writing it, as LM Studio's own loop
        // keeps; the chat shows a confirmation only for a call that has one.
        onToolCallRequestStart: (_round: number, callId: number) => setStatus(callId, { type: "generatingToolCall" }),
        onToolCallRequestNameReceived: (_round: number, callId: number, name: string) =>
          setStatus(callId, { type: "generatingToolCall", name, pluginIdentifier: pluginOf.get(name) }),
        // A call's arguments (a whole file, for write_file) take room too, and may not come as
        // fragments; counted twice at worst, which only cuts this round's results sooner.
        onToolCallRequestArgumentFragmentGenerated: (_round: number, _callId: number, content: string) => input.takeToolRoom?.(roughTokens(String(content ?? ""))),
        onToolCallRequestFailure: (_round: number, callId: number, error: any) => {
          setStatus(callId, { type: "toolCallGenerationFailed", error: String(error?.message ?? error).split(/\r?\n/)[0].slice(0, 300) });
          // A call to an unknown tool, or with arguments that do not fit, is in the assistant message
          // and gets handleInvalidToolRequest's text as its result: it keeps its place in the round,
          // so the calls after it keep theirs. One the SDK could not read at all is in neither.
          if (typeof error?.toolName === "string") roundCallIds.push(callId);
          else roundUnreadable = true;
        },
        // Shown as soon as the call is written, so a confirmation never names a call the chat has not shown.
        onToolCallRequestEnd: (_round: number, callId: number, info: any) => {
          const request = info?.toolCallRequest;
          if (!request) return;
          if (request.id) callIds.set(request.id, callId);
          roundCallIds.push(callId);
          showRequest(callId, request);
        },
        onMessage: (message: any) => {
          input.hooks?.onMessage?.(message);
          // Not numbered: the transcript gets this reply's messages next time, as LM Studio saved them.
          const msg = { ...fromChat([message])[0], n: 0 };
          produced.push(msg);
          if (msg.calls.length) {
            // Each call gets the SDK's number by its place in the round, where every call written has
            // one (an unusable one too); the result finds it by the call's id, or by the same place.
            lastCallNumbers = msg.calls.map((call, k) => {
              const number = roundCallIds[k] ?? numberFor(call.id);
              if (call.id) callIds.set(call.id, number);
              return number;
            });
          }
          msg.calls.forEach((call, k) => {
            showRequest(lastCallNumbers[k], { id: call.id, name: call.name, arguments: call.args });
            if (call.id) pendingKeys.set(call.id, keyOf(call.name, call.args));
          });
          for (const [k, result] of msg.results.entries()) {
            roundResults += roughTokens(result.content);
            const resultCallId = result.id ? numberFor(result.id) : (lastCallNumbers[k] ?? numberFor(undefined));
            finish(resultCallId, result.content);
            out.toolResult(resultCallId, result.id, result.content);
            if (result.id && refused.has(result.id)) continue;
            if (!isFailure(result.content)) {
              // A call worked, so the reply is getting somewhere: later slips get their own retries.
              invalidRetries = 0;
              nudgedEmpty = false;
              fullRetries = 0;
            }
            const key = result.id ? pendingKeys.get(result.id) : undefined;
            if (key && isFailure(result.content)) {
              const seen = failures.get(key);
              failures.set(key, { count: (seen?.count ?? 0) + 1, reason: firstLine(result.content, 160) });
            } else if (key) {
              // After a real change, the same tests failing the same way is news, not a loop, and a
              // call that failed before may work now.
              if (CHANGES.has(key.split(" ")[0]) && !/^"?No change/.test(result.content)) {
                for (const seen of [repeats, sameResults]) for (const other of [...seen.keys()]) if (other !== key) seen.delete(other);
                failures.clear();
              }
              const seen = repeats.get(key);
              repeats.set(key, { content: result.content, count: seen?.content === result.content ? seen.count + 1 : 1 });
              const same = sameResults.get(key);
              sameResults.set(key, { content: result.content, count: same && sameOutput(same.content, result.content) ? same.count + 1 : 1 });
            }
          }
        },
        onPredictionCompleted: (result: any) => {
          input.hooks?.onPredictionCompleted?.(result);
          if (result?.stats?.promptTokensCount !== undefined) {
            promptTokens = result.stats.promptTokensCount;
            used = promptTokens + (result.stats.predictedTokensCount ?? 0);
            cutOff = result.stats.stopReason === "contextLengthReached";
          } else {
            // A remote model's result has no stats: the prompt and the reply are estimated, and
            // nothing says the reply was cut off.
            promptTokens = estimate(compacted.system, [...prompt, ...produced]);
            used = promptTokens + roughTokens(result?.content ?? "");
            cutOff = false;
          }
          firstPromptTokens ??= promptTokens;
          addedBefore = [...produced];
          // The round's results must fit what is left, or the next prediction is refused outright
          // (a web page or PDF can be larger than the whole context). Room past the headroom is
          // still made by hiding older output, between rounds.
          input.fitToolResults?.(settings.usable - used - RESULT_MARGIN);
        },
        // Checked once the round's tools have finished and their results are in: stopping earlier
        // would abort the tools mid-run and leave calls without results.
        onRoundEnd: () => {
          // Leave the next round room to think and write a whole tool call: running out mid-call ends
          // the chat, and a model that reasons at length spends thousands of tokens before it writes.
          if (!roundResults || used + roundResults + headroom <= settings.usable) return;
          // Only worth a restart (the model re-reads the prompt) if there is old output to hide,
          // thinking from earlier rounds that the SDK sends back and a rebuilt prompt leaves out, or
          // enough older steps to replace with a record of them.
          const list = [...prompt, ...produced];
          const masked = maskToolResults(list, restartMask);
          hidesOutput = masked.hidden > 0;
          const thinking = thinkingToShed();
          const canFold = foldGain(masked.msgs.map(withoutThinking)) >= usefulRoom;
          if (!canFold) {
            if (!hidesOutput && thinking < (shedThinking ? usefulRoom : 500)) return;
            if (restarts >= FREE_RESTARTS && sizeOf(list) - sizeOf(masked.msgs) + thinking < usefulRoom) return;
          }
          if (!hidesOutput) shedThinking = true;
          overflowing = true;
          stop.abort();
        },
        guardToolCall: async (_round: number, callId: number, guard: any) => {
          const request = guard.toolCallRequest;
          const deny = (reason: string) => {
            if (request.id) refused.add(request.id);
            setStatus(callId, { type: "toolCallDenied", denyReason: reason });
            guard.deny(reason);
          };
          const allow = (args?: Record<string, unknown>) => {
            setStatus(callId, { type: "callingTool" });
            if (args) guard.allowAndOverrideParameters(args);
            else guard.allow();
          };
          const failed = failures.get(keyOf(request.name, request.arguments));
          if (failed && failed.count >= 2) {
            deny(`This exact call already failed twice (${failed.reason}). Change the arguments, or try another way.`);
            return;
          }
          const repeated = repeats.get(keyOf(request.name, request.arguments));
          if (repeated && repeated.count >= 2 && !MEANT_TO_REPEAT.has(request.name)) {
            const said = firstLine(repeated.content, 160);
            deny(`You already made this exact call twice and got the same result both times (${said}). Repeating it changes nothing: take the next step of the task.`);
            return;
          }
          const same = sameResults.get(keyOf(request.name, request.arguments));
          if (same && same.count >= MAX_SAME_RESULT && !MEANT_TO_REPEAT.has(request.name)) {
            deny(`You already made this exact call ${same.count} times in this reply and it always gave the same result (${firstLine(same.content, 160)}). Work with what you know: take the next step of the task.`);
            return;
          }
          if (!input.confirm) {
            allow();
            return;
          }
          // The user approves each call, as in LM Studio's own loop. If asking fails, the call does not run.
          try {
            setStatus(callId, { type: "confirmingToolCall" });
            const decision = await untilAborted(
              input.confirm(callId, {
                name: request.name,
                arguments: request.arguments ?? {},
                pluginIdentifier: guard.tool?.pluginIdentifier,
              }),
              signal,
            );
            if (!decision.allow) deny(decision.reason ?? "The user declined this tool call.");
            else allow(decision.arguments);
          } catch (error: any) {
            deny(`The user could not be asked to approve this call (${error?.message ?? error}), so it was not run.`);
          }
        },
        // The SDK can give a result only to a call it could read; one it could not is asked for
        // again once the round is over.
        handleInvalidToolRequest: (error: Error, request?: unknown) =>
          request
            ? `That tool call could not be used: ${error.message.split(/\r?\n/)[0].slice(0, 200)}. Write it again as one complete call with valid JSON arguments.`
            : undefined,
      });
      if (input.signal.aborted) return;
      // A call the SDK could not read (broken JSON) gets no result, so the reply just ended there.
      // The model is told, and writes it again.
      if (!cutOff && roundUnreadable && produced.at(-1)?.role === "assistant" && invalidRetries < MAX_INVALID_RETRIES) {
        invalidRetries++;
        written.push(...produced);
        prompt = withNote([...prompt, ...produced], "(Your last tool call was not valid JSON, so it could not be run. Write it again as one complete call.)");
        produced = [];
        current = build(compacted.system, prompt);
        if (settings.showNotices) out.notice("Context: a tool call could not be read, so the model was asked to write it again.");
        continue;
      }
      // A reply that ends inside the model's thinking, with no answer and no tool call, shows the
      // user nothing (a reasoning model can plan a command in its thinking and stop there). The
      // model is asked once to give its answer or make the call.
      // Thinking can also come as plain text, opened with <think> and never closed.
      const saidNothing = !stripThinking(roundSaid, { fresh: true }).trim();
      const lastCalls = produced.at(-1)?.role === "assistant" ? produced.at(-1)!.calls.length : 0;
      if (!cutOff && (roundThought || roundSaid.trim()) && saidNothing && roundCallIds.length === 0 && lastCalls === 0 && !nudgedEmpty) {
        nudgedEmpty = true;
        // Sent back as an answer, unclosed thinking invites more of it.
        const end = produced.at(-1);
        if (end?.role === "assistant") produced[produced.length - 1] = { ...end, text: stripThinking(end.text, { fresh: true }), original: undefined };
        written.push(...produced);
        prompt = withNote(
          [...prompt, ...produced],
          "(Your reply ended inside your thinking, with no answer and no tool call. Give your answer now, or make a tool call if one is still needed.)",
        );
        produced = [];
        current = build(compacted.system, prompt);
        if (settings.showNotices) out.notice("Context: the reply ended inside the model's thinking, so it was asked for its answer.");
        continue;
      }
      // The context filled while the model was still writing: its message stops mid-sentence and,
      // left alone, the reply just ends. It goes on instead, if older output can make room.
      if (!cutOff) return;
      // The cut-off message is dropped unless it made calls: unfinished, its thinking has no end
      // marker and would go back as answer text, and it would fill the context again.
      const end = produced.at(-1);
      const kept = end?.role === "assistant" && end.calls.length === 0 ? produced.slice(0, -1) : produced;
      const room = maskToolResults([...prompt, ...kept], restartMask);
      const canFold = foldGain(room.msgs.map(withoutThinking)) >= usefulRoom;
      // Nothing to hide, typically on a small context with many tools: the model spent the room on
      // thinking, or on one big file in a single call. It goes again, told how much room there is.
      const free = settings.usable - promptTokens;
      // Thinking from the rounds before counts as room too, as a rebuilt prompt leaves it out.
      const canGoOn = canFold || room.hidden > 0 || (sendsThinking !== false && carriedThinking(kept) >= usefulRoom);
      if (!canGoOn && !askedToFit && free >= 1000) {
        askedToFit = true;
        written.push(...kept);
        const parts = writesInParts ? " Write a long file in parts: write_file with the first part, then write_file with append: true for each next part." : "";
        prompt = withNote(
          [...prompt, ...kept],
          `(Your last message was cut off because the context was full: only about ${free} tokens are left for each reply, thinking included. Think briefly and keep each message short.${parts} Carry on.)`,
        );
        produced = [];
        current = build(compacted.system, prompt);
        if (settings.showNotices) out.notice("Context: the reply was cut off by a full context, so the model was asked to go on in smaller steps.");
        continue;
      }
      // No limit needed: what was hidden or left out stays so, and going on again takes new output.
      if (!canGoOn) {
        out.notice("Context: the context is full, so the reply was cut off. Start a new chat, or raise the model's context length.");
        return;
      }
      restarts++;
      written.push(...kept);
      const made = await makeRoom([...prompt, ...kept], settings.usable);
      prompt = withNote(
        made.msgs,
        made.hidden
          ? "(Your last message was cut off because the context was full, so it was left out. Older steps were shortened to make room: carry on from your last complete step.)"
          : "(Your last message was cut off because the context was full, so it was left out. Think briefly, and carry on from your last complete step.)",
      );
      produced = [];
      // Output just hidden may need reading again, as its placeholder says.
      repeats.clear();
      failures.clear();
      current = build(compacted.system, prompt);
      if (settings.showNotices) out.notice(`Context: the reply was cut off by a full context, so ${made.folded ? "its earlier steps were summarized" : made.hidden ? "older tool output was hidden" : "the model's earlier thinking was left out"} and it went on.`);
      continue;
    } catch (error) {
      if (input.signal.aborted) throw error;
      if (!overflowing) {
        // The server refused the prompt, or cut the reply off, because the context is full: sooner
        // than the estimate had it. The finished steps are kept, and the reply goes on with less.
        if (!isContextFull(error) || fullRetries >= MAX_FULL_RETRIES) throw error;
        const end = produced.at(-1);
        const kept = end?.role === "assistant" && end.calls.length > 0 ? produced.slice(0, -1) : produced;
        const list = [...prompt, ...kept];
        const masked = maskToolResults(list, restartMask);
        if (masked.hidden === 0 && carriedThinking(kept) < usefulRoom && foldGain(masked.msgs.map(withoutThinking)) < usefulRoom) throw error;
        fullRetries++;
        restarts++;
        for (const [callId, state] of statusOf) if (state === "generatingToolCall") setStatus(callId, { type: "toolCallGenerationFailed", error: "The context was full before the call was finished." });
        settings.usable = Math.max(Math.floor(settings.usable * 0.6), Math.min(settings.usable, Math.floor(estimate(compacted.system, list) * 0.95)));
        written.push(...kept);
        const made = await makeRoom(list, settings.usable);
        prompt = withNote(made.msgs, "(Your last message was cut off because the context was full, so it was left out. Older steps were shortened to make room: carry on from your last complete step.)");
        produced = [];
        repeats.clear();
        failures.clear();
        current = build(compacted.system, prompt);
        if (settings.showNotices) out.notice(`Context: the model's server said its context is full, so ${made.folded ? "the reply's earlier steps were summarized" : "older tool output and thinking were left out"} and it went on.`);
        continue;
      }
    }
    // Make room and carry on from where the reply got to: older tool output is hidden, the reply's
    // own messages so far included, and older steps are summarized if that is not enough.
    restarts++;
    written.push(...produced);
    const made = await makeRoom([...prompt, ...produced], used + roundResults);
    prompt = made.msgs;
    produced = [];
    current = build(compacted.system, prompt);
    if (made.hidden) {
      // Output just hidden may need reading again, as its placeholder says.
      repeats.clear();
      failures.clear();
    }
    if (settings.showNotices) {
      out.notice(
        made.folded
          ? "Context: the reply was filling the context, so its earlier steps were summarized before it went on."
          : made.hidden
          ? "Context: the reply was filling the context, so older tool output and thinking were left out before it went on."
          : "Context: the reply was filling the context, so the model's earlier thinking was left out before it went on.",
      );
    }
  }

  /** The promise's outcome, or a rejection as soon as the signal aborts (a confirmation left open). */
  function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new Error("the reply was stopped"));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error("the reply was stopped"));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  async function answerSideQuestion(): Promise<void> {
    const question = last.text.replace(/^\s*\/btw\b\s*/i, "").trim();
    // Side exchanges since the last "/btw clear", newest last, at most MAX_SIDE_EXCHANGES of them.
    const exchanges: string[] = [];
    for (let i = 0; i < msgs.length - 1; i++) {
      if (!isSideQuestion(msgs[i])) continue;
      const asked = msgs[i].text.replace(/^\s*\/btw\b\s*/i, "").trim();
      if (/^clear$/i.test(asked)) {
        exchanges.length = 0;
        continue;
      }
      const answer = msgs[i + 1]?.role === "assistant" ? msgs[i + 1].text : "";
      exchanges.push(`Q: ${asked}\nA: ${answer}`);
    }
    if (/^clear$/i.test(question)) {
      out.sideAnswer("Earlier side questions are forgotten.");
      return;
    }
    if (!question) {
      out.sideAnswer("Ask a side question after /btw, like: /btw what does this regex do? It is answered from what this chat already knows, and kept out of the conversation.");
      return;
    }
    const context = withoutSideQuestions(msgs.slice(0, -1));
    const fitted = await compact({
      system,
      msgs: context,
      count,
      model,
      chatDir: input.chatDir,
      options: { ...settings, summarize: false },
      signal: input.signal,
      readOnly: true,
    }).catch(
      () => ({ system, msgs: context }),
    );
    const recent = exchanges.slice(-MAX_SIDE_EXCHANGES);
    const ask = [
      "A side question, separate from the task. Answer it briefly from what this conversation already shows. No tools are available for it, and the task does not change.",
      recent.length ? `Earlier side questions:\n${recent.join("\n\n")}` : "",
      `Question: ${question}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const chat = build(fitted.system, [...fitted.msgs, { role: "user", text: ask, calls: [], results: [], n: 0 }]);
    let answer = "";
    await model.respond(chat, {
      signal: input.signal,
      onPredictionFragment: (fragment: any) => {
        if (fragment.reasoningType === "none" || !fragment.reasoningType) answer += fragment.content;
      },
    });
    if (/<tool_call>|"name"\s*:\s*"\w+"\s*,\s*"arguments"/.test(answer)) answer += "\n\n(Nothing was run: side questions have no tools.)";
    out.sideAnswer(answer.trim() || "(no answer)");
  }
}
