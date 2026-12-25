import { Chat, ChatMessage } from "@lmstudio/sdk";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capTools } from "./capTools";
import { fromChat, roughSize } from "./history";
import { openTasks } from "./pinned";
import { isContextFull, runReply, usableContext, type ReplyOutput, type ReplySettings } from "./reply";
import { readSummaryState, writeSummaryState } from "./summary";
import { updateTranscript } from "./transcript";

let chatDir: string;
beforeEach(async () => {
  chatDir = await mkdtemp(join(tmpdir(), "reply-"));
});
afterEach(async () => {
  await rm(chatDir, { recursive: true, force: true });
});

const settings: ReplySettings = {
  usable: 100_000,
  high: 0.7,
  low: 0.45,
  keepRounds: 6,
  maxResultChars: 16_000,
  summarize: true,
  taskReminderEvery: 4,
  showNotices: true,
};

/** Records everything a reply shows, in order. */
function recorder() {
  const events: string[] = [];
  const out: ReplyOutput = {
    newRound: () => events.push("round"),
    text: t => events.push(`text:${t}`),
    reasoning: t => events.push(`think:${t}`),
    reasoningEnded: () => events.push("think-end"),
    toolRequest: (id, r) => events.push(`call#${id}:${r.name}`),
    toolResult: (id, _toolCallId, content) => events.push(`result#${id}:${content}`),
    notice: t => events.push(`notice:${t}`),
    sideAnswer: t => events.push(`btw:${t}`),
  };
  return { events, out };
}

const assistantCall = (id: string, name: string, args: Record<string, unknown>, text = "") =>
  ChatMessage.from({
    role: "assistant",
    content: [...(text ? [{ type: "text", text }] : []), { type: "toolCallRequest", toolCallRequest: { type: "function", id, name, arguments: args } }],
  } as any);
const toolResult = (id: string, content: string) => ChatMessage.from({ role: "tool", content: [{ type: "toolCallResult", toolCallId: id, content }] } as any);
/** One assistant message with several calls, and one tool message with their results: [id, name] and [id, content]. */
const assistantCalls = (...calls: [string | undefined, string][]) =>
  ChatMessage.from({
    role: "assistant",
    content: calls.map(([id, name]) => ({ type: "toolCallRequest", toolCallRequest: { type: "function", id, name, arguments: {} } })),
  } as any);
const toolResults = (...results: [string | undefined, string][]) =>
  ChatMessage.from({ role: "tool", content: results.map(([id, content]) => ({ type: "toolCallResult", toolCallId: id, content })) } as any);
/** What the SDK throws when a reply is stopped mid-act. */
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

/** A model whose act() plays a script, and whose token count is the rough length of the prompt. */
function fakeModel(script: (chat: any, opts: any, call: number) => Promise<void>) {
  const model = {
    actCalls: [] as any[],
    respondCalls: [] as any[],
    countTokens: async (text: string) => Math.ceil(text.length / 3.5),
    applyPromptTemplate: async (chat: any) => chat.getMessagesArray().map((m: any) => `${m.getRole()}: ${m.getText()}`).join("\n"),
    async act(chat: any, _tools: any[], opts: any) {
      this.actCalls.push(chat);
      await script(chat, opts, this.actCalls.length);
    },
    async respond(chat: any, opts: any) {
      this.respondCalls.push(chat);
      opts?.onPredictionFragment?.({ content: "A regex is a pattern.", reasoningType: "none" });
      return { content: "A regex is a pattern." };
    },
  };
  return model;
}

/** A chat from plain { role, content } entries and SDK messages (Chat.from takes only the former). */
const chatOf = (history: any[]) => {
  const chat = Chat.empty();
  for (const entry of history) {
    if (typeof entry.getRole === "function") chat.append(entry);
    else chat.append(entry.role, entry.content);
  }
  return chat;
};

const run = (model: any, history: any[], overrides: Partial<ReplySettings> = {}, tools: any[] = []) => {
  const { events, out } = recorder();
  return runReply({
    sdk: { Chat },
    model,
    history: chatOf(history),
    tools,
    toolTokens: 0,
    chatDir,
    settings: { ...settings, ...overrides },
    out,
    signal: new AbortController().signal,
  }).then(() => events);
};

describe("runReply", () => {
  it("streams text and reasoning, drops LM Studio's start marker, and numbers tool calls", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionFragment({ content: "__LM_STUDIO_INTERNAL_START__", reasoningType: "reasoningStartTag" });
      opts.onPredictionFragment({ content: "Let me look.", reasoningType: "reasoning" });
      opts.onPredictionFragment({ content: "", reasoningType: "reasoningEndTag" });
      opts.onPredictionFragment({ content: "Reading it.", reasoningType: "none" });
      opts.onToolCallRequestEnd(0, 1, { toolCallRequest: { id: "call_abc", name: "read_file", arguments: { path: "a.js" } } });
      opts.onMessage(assistantCall("call_abc", "read_file", { path: "a.js" }, "Reading it."));
      opts.onMessage(toolResult("call_abc", "1\tconst a = 1;"));
    });
    const events = await run(model, [{ role: "system", content: "sys" }, { role: "user", content: "read a.js" }]);
    expect(events).toEqual(["round", "think:Let me look.", "think-end", "text:Reading it.", "call#1:read_file", "result#1:1\tconst a = 1;"]);
    expect(events.join()).not.toContain("LM_STUDIO_INTERNAL");
  });

  it("answers /btw from the conversation with no tools, and keeps earlier side questions out of the task", async () => {
    const model = fakeModel(async () => {
      throw new Error("act must not run for a side question");
    });
    const events = await run(model, [
      { role: "user", content: "fix the parser" },
      { role: "assistant", content: "Fixed." },
      { role: "user", content: "/btw what is a lexer?" },
      { role: "assistant", content: "It splits text into tokens." },
      { role: "user", content: "/btw what is a regex?" },
    ]);
    expect(events).toEqual(["btw:A regex is a pattern."]);
    const prompt = model.respondCalls[0].getMessagesArray().map((m: any) => m.getText());
    expect(prompt[0]).toBe("fix the parser");
    expect(prompt.at(-1)).toMatch(/Earlier side questions:\nQ: what is a lexer\?\nA: It splits text into tokens\.\n\nQuestion: what is a regex\?$/);
    expect(prompt.filter((t: string) => t.startsWith("/btw"))).toEqual([]);
  });

  it("leaves side questions out of a normal reply's prompt", async () => {
    const model = fakeModel(async () => {});
    await run(model, [
      { role: "user", content: "fix the parser" },
      { role: "user", content: "/btw what is a lexer?" },
      { role: "assistant", content: "It splits text into tokens." },
      { role: "user", content: "now add tests" },
    ]);
    const texts = model.actCalls[0].getMessagesArray().map((m: any) => m.getText());
    expect(texts).toEqual(["fix the parser", "now add tests"]);
  });

  // A remote model (a generator plugin such as remote-lmstudio) has act and respond but cannot count
  // tokens: sizes are estimated, and compaction and tools still work.
  it("works with a remote model that cannot count tokens", async () => {
    const model: any = fakeModel(async (_chat, opts) => {
      opts.onPredictionFragment({ content: "Done.", reasoningType: "none" });
    });
    delete model.countTokens;
    delete model.applyPromptTemplate;
    const events = await run(
      model,
      [{ role: "user", content: "start" }, { role: "assistant", content: "x".repeat(4000) }, { role: "user", content: "next" }],
      { usable: 1000 },
    );
    expect(events.some(e => e.startsWith("notice:Context: summarized"))).toBe(true);
    expect(events).toContain("text:Done.");
  });

  it("forgets side questions on /btw clear", async () => {
    const model = fakeModel(async () => {});
    expect(await run(model, [{ role: "user", content: "/btw clear" }])).toEqual(["btw:Earlier side questions are forgotten."]);
  });

  it("refuses a call that already failed twice exactly as written, and turns an unreadable call into a message", async () => {
    let denied = "";
    let invalid = "";
    const model = fakeModel(async (_chat, opts) => {
      for (const id of ["c1", "c2"]) {
        opts.onMessage(assistantCall(id, "edit_file", { path: "x.js", old_string: "a" }));
        opts.onMessage(toolResult(id, "Error: old_string was not found in the file."));
      }
      opts.guardToolCall(0, 3, {
        toolCallRequest: { name: "edit_file", arguments: { path: "x.js", old_string: "a" } },
        allow: () => {},
        deny: (reason: string) => (denied = reason),
      });
      invalid = opts.handleInvalidToolRequest(new Error("Unterminated string in JSON at position 208"), { name: "edit_file", arguments: {} });
    });
    await run(model, [{ role: "user", content: "edit it" }]);
    expect(denied).toBe("This exact call already failed twice (old_string was not found in the file.). Change the arguments, or try another way.");
    expect(invalid).toMatch(/^That tool call could not be used: Unterminated string in JSON at position 208\. Write it again/);
  });

  it("refuses a call that got the same result twice, unless a real change came in between", async () => {
    const decisions: string[] = [];
    const guard = (name: string, args: Record<string, unknown>, id?: string) => ({
      toolCallRequest: { id, name, arguments: args },
      allow: () => decisions.push(`allow ${name}`),
      deny: (reason: string) => decisions.push(`deny ${name}: ${reason}`),
    });
    const write = { path: "t.csv", content: "a,b" };
    const read = { path: "sum.js" };
    const model = fakeModel(async (_chat, opts) => {
      // The same file written again and again: the tool says nothing changed.
      for (const id of ["w1", "w2"]) {
        opts.onMessage(assistantCall(id, "write_file", write));
        opts.onMessage(toolResult(id, '"No change: t.csv already has exactly this content."'));
      }
      await opts.guardToolCall(0, 3, guard("write_file", write, "w3"));
      // The refusal is not a result of the call: asking again is refused again.
      opts.onMessage(assistantCall("w3", "write_file", write));
      opts.onMessage(toolResult("w3", '{"error":"You already made this exact call twice"}'));
      await opts.guardToolCall(0, 4, guard("write_file", write, "w4"));
      // The same file read twice, but with a real edit after: reading it again is news.
      for (const id of ["r1", "r2"]) {
        opts.onMessage(assistantCall(id, "read_file", read));
        opts.onMessage(toolResult(id, "1\tconst a = 1;"));
      }
      opts.onMessage(assistantCall("e1", "edit_file", { path: "other.js", old_string: "a", new_string: "b" }));
      opts.onMessage(toolResult("e1", "Edited other.js: 1 replacement."));
      await opts.guardToolCall(0, 5, guard("read_file", read));
      // Waiting on a task, or checking whether a server is up, repeats by design.
      for (const id of ["o1", "o2", "c1", "c2"]) {
        const [name, args] = id.startsWith("o") ? ["task_output", { id: "t1" }] : ["run_command", { command: "curl localhost:3000" }];
        opts.onMessage(assistantCall(id, name as string, args as any));
        opts.onMessage(toolResult(id, "exit_code: 7"));
      }
      await opts.guardToolCall(0, 6, guard("task_output", { id: "t1" }));
      await opts.guardToolCall(0, 7, guard("run_command", { command: "curl localhost:3000" }));
    });
    await run(model, [{ role: "user", content: "build it" }]);
    const refusal =
      "You already made this exact call twice and got the same result both times (No change: t.csv already has exactly this content.). Repeating it changes nothing: take the next step of the task.";
    expect(decisions).toEqual([`deny write_file: ${refusal}`, `deny write_file: ${refusal}`, "allow read_file", "allow task_output", "allow run_command"]);
  });

  it("asks the user before each call, and never runs one it could not ask about", async () => {
    const decisions: string[] = [];
    const guard = (args: Record<string, unknown>) => ({
      toolCallRequest: { id: `id-${JSON.stringify(args)}`, name: "run_command", arguments: args },
      tool: { pluginIdentifier: "local/agent-toolkit" },
      allow: () => decisions.push("allow"),
      allowAndOverrideParameters: (p: unknown) => decisions.push(`override ${JSON.stringify(p)}`),
      deny: (reason: string) => decisions.push(`deny: ${reason}`),
    });
    const model = fakeModel(async (_chat, opts) => {
      await opts.guardToolCall(0, 1, guard({ command: "ls" }));
      await opts.guardToolCall(0, 2, guard({ command: "rm -rf build" }));
      await opts.guardToolCall(0, 3, guard({ command: "echo hi" }));
      await opts.guardToolCall(0, 4, guard({ command: "boom" }));
    });
    const asked: string[] = [];
    const statuses: string[] = [];
    const { out } = recorder();
    out.toolStatus = (callId, status) => statuses.push(`${callId}:${status.type}`);
    await runReply({
      sdk: { Chat },
      model,
      history: chatOf([{ role: "user", content: "clean up" }]),
      tools: [],
      toolTokens: 0,
      chatDir,
      settings,
      out,
      signal: new AbortController().signal,
      confirm: async (_callId, request) => {
        asked.push(`${request.pluginIdentifier} ${request.name} ${request.arguments.command}`);
        if (request.arguments.command === "rm -rf build") return { allow: false, reason: "Not now." };
        if (request.arguments.command === "echo hi") return { allow: true, arguments: { command: "echo hello" } };
        if (request.arguments.command === "boom") throw new Error("the chat closed");
        return { allow: true };
      },
    });
    expect(asked[0]).toBe("local/agent-toolkit run_command ls");
    // Each call's status card is told it is waiting for the user, then what the user decided.
    expect(statuses).toEqual([
      "1:confirmingToolCall",
      "1:callingTool",
      "2:confirmingToolCall",
      "2:toolCallDenied",
      "3:confirmingToolCall",
      "3:callingTool",
      "4:confirmingToolCall",
      "4:toolCallDenied",
    ]);
    expect(decisions).toEqual([
      "allow",
      "deny: Not now.",
      'override {"command":"echo hello"}',
      "deny: The user could not be asked to approve this call (the chat closed), so it was not run.",
    ]);
  });

  it("restates the open tasks at the end of the prompt every few messages", async () => {
    const model = fakeModel(async () => {});
    const todos = { todos: [{ content: "write the parser", status: "completed" }, { content: "add tests", status: "pending" }] };
    await run(
      model,
      [{ role: "user", content: "plan it" }, assistantCall("t1", "todo_write", todos), toolResult("t1", "ok"), { role: "user", content: "go on" }],
      { taskReminderEvery: 2 },
    );
    const lastUser = model.actCalls[0].getMessagesArray().filter((m: any) => m.getRole() === "user").at(-1).getText();
    expect(lastUser).toBe("go on\n\n(Your task list ([>] in progress, [x] done):\n[x] write the parser\n[ ] add tests)");
  });

  it("restates the last task list the tool accepted, not one it refused", () => {
    const good = { todos: [{ content: "write the parser", status: "in_progress" }] };
    const bad = { todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }] };
    const msgs = fromChat(
      chatOf([
        { role: "user", content: "plan it" },
        assistantCall("t1", "todo_write", good),
        toolResult("t1", "ok"),
        assistantCall("t2", "todo_write", bad),
        toolResult("t2", "Error: only one task can be in progress."),
      ]).getMessagesArray(),
    );
    expect(openTasks(msgs)).toBe("Your task list ([>] in progress, [x] done):\n[>] write the parser");
  });

  it("compacts a prompt that is too big and says so", async () => {
    const model = fakeModel(async () => {});
    const events = await run(
      model,
      [{ role: "user", content: "start" }, { role: "assistant", content: "x".repeat(4000) }, { role: "user", content: "next" }],
      { usable: 1000 },
    );
    expect(events.find(e => e.startsWith("notice:"))).toMatch(/^notice:Context: summarized the earlier conversation, (about )?[\d,]+ → [\d,]+ tokens\./);
  });

  it("makes room and carries on when a reply outgrows the context between rounds", async () => {
    // Callbacks in the SDK's order: the prediction completes, the assistant message and the tool
    // results follow, then the round ends; only then may the reply stop to make room.
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 1) return;
      for (const [round, id] of [[0, "r1"], [1, "r2"]] as const) {
        opts.onRoundStart(round);
        opts.onToolCallRequestEnd(round, round + 1, { toolCallRequest: { id, name: "read_file", arguments: { path: `${id}.txt` } } });
        opts.onPredictionCompleted({ stats: { promptTokensCount: round ? 9000 : 2000, predictedTokensCount: 100 } });
        opts.onMessage(assistantCall(id, "read_file", { path: `${id}.txt` }));
        opts.onMessage(toolResult(id, "y".repeat(5000)));
        opts.onRoundEnd(round);
        if (opts.signal.aborted) {
          const error = new Error("aborted");
          error.name = "AbortError";
          throw error;
        }
      }
    });
    const events = await run(model, [{ role: "user", content: "read everything" }], { usable: 10_000, keepRounds: 3 });
    expect(model.actCalls).toHaveLength(2);
    expect(events).toContain("notice:Context: the reply was filling the context, so older tool output and thinking were left out before it went on.");
    // Every call shown once, with the SDK's number, and every call has its result.
    expect(events.filter(e => e.startsWith("call#") || e.startsWith("result#"))).toEqual(["call#1:read_file", "result#1:" + "y".repeat(5000), "call#2:read_file", "result#2:" + "y".repeat(5000)]);
    const second = model.actCalls[1].getMessagesArray();
    expect(second.map((m: any) => m.getRole())).toEqual(["user", "assistant", "tool", "assistant", "tool"]);
    expect(second[2].getToolCallResults()[0].content).toBe("[output of read_file r1.txt (5000 characters) hidden to save context; call the tool again if you need it]");
  });

  // The SDK sends each round's thinking back in later rounds; some models' templates keep it, and a
  // 16k context filled in three rounds with no old tool output to hide.
  it("leaves earlier thinking out when a reply fills the context, even with no output to hide", async () => {
    const marker = "__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_f4e9a8d2c6b14d0c9e5f3a7b8c1d2e6a__";
    const thought = "Let me check every candidate carefully. ".repeat(200);
    // The second act call fills up the same way: a template may drop the thinking anyway, so the
    // prompt is rebuilt for it only once per reply.
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 2) return;
      opts.onRoundStart(0);
      opts.onPredictionFragment({ content: thought, reasoningType: "reasoning" });
      opts.onPredictionFragment({ content: "", reasoningType: "reasoningEndTag" });
      opts.onToolCallRequestEnd(0, 1, { toolCallRequest: { id: "l1", name: "list_dir", arguments: {} } });
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9400, predictedTokensCount: 2500 } });
      opts.onMessage(assistantCall("l1", "list_dir", {}, thought + marker + "Looking."));
      opts.onMessage(toolResult("l1", "(empty)"));
      opts.onRoundEnd(0);
      if (opts.signal.aborted) {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
    });
    const events = await run(model, [{ role: "user", content: "build it" }], { usable: 12_000 });
    expect(model.actCalls).toHaveLength(2);
    expect(events).toContain("notice:Context: the reply was filling the context, so the model's earlier thinking was left out before it went on.");
    const assistant = model.actCalls[1].getMessagesArray().find((m: any) => m.getRole() === "assistant");
    expect(assistant.getText()).toBe("Looking.");
    expect(assistant.getToolCallRequests().map((r: any) => r.name)).toEqual(["list_dir"]);
  });

  it("drops the summary when the user edited an earlier message", async () => {
    const msgs = (first: string) => fromChat(chatOf([{ role: "user", content: first }, { role: "assistant", content: "ok" }]).getMessagesArray());
    await updateTranscript(chatDir, msgs("fix the parser"));
    await writeSummaryState(chatDir, { coversUpTo: 2, summary: "Goal: fix the parser.", failures: 0, cutAt: 2 });
    await updateTranscript(chatDir, msgs("fix the parser"));
    expect((await readSummaryState(chatDir)).summary).toBe("Goal: fix the parser.");
    await updateTranscript(chatDir, msgs("fix the lexer"));
    expect(await readSummaryState(chatDir)).toEqual({ coversUpTo: 0, summary: "", failures: 0 });
    expect(await readFile(join(chatDir, ".agent-toolkit", "compaction", "transcript.md"), "utf-8")).not.toContain("parser");
  });

  it("keeps the summary when only a message after it was edited", async () => {
    const msgs = (latest: string) =>
      fromChat(chatOf([{ role: "user", content: "fix the parser" }, { role: "assistant", content: "ok" }, { role: "user", content: latest }]).getMessagesArray());
    await updateTranscript(chatDir, msgs("now add tests"));
    await writeSummaryState(chatDir, { coversUpTo: 2, summary: "Goal: fix the parser.", failures: 0, cutAt: 3 });
    await updateTranscript(chatDir, msgs("now add more tests"));
    expect((await readSummaryState(chatDir)).summary).toBe("Goal: fix the parser.");
    expect(await readFile(join(chatDir, ".agent-toolkit", "compaction", "transcript.md"), "utf-8")).toContain("now add more tests");
  });

  // LM Studio's chat only shows a call's confirmation if the call has a status card: without one a
  // reply sat waiting for an approval nobody could give.
  it("keeps a status for each call, from the moment it is written until its result", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onToolCallRequestStart(0, 5, {});
      opts.onToolCallRequestNameReceived(0, 5, "read_file");
      opts.onToolCallRequestEnd(0, 5, { toolCallRequest: { id: "a", name: "read_file", arguments: { path: "x.js" } } });
      await opts.guardToolCall(0, 5, { toolCallRequest: { id: "a", name: "read_file", arguments: { path: "x.js" } }, allow: () => {}, deny: () => {} });
      opts.onToolCallRequestStart(0, 6, {});
      opts.onToolCallRequestFailure(0, 6, new Error("Unterminated string in JSON"));
      opts.onMessage(assistantCall("a", "read_file", { path: "x.js" }));
      opts.onMessage(toolResult("a", "Error: x.js does not exist."));
    });
    const statuses: string[] = [];
    const { out } = recorder();
    out.toolStatus = (callId, status) => statuses.push(`${callId}:${status.type}${"name" in status && status.name ? ` ${status.name}` : ""}`);
    await runReply({ sdk: { Chat }, model, history: chatOf([{ role: "user", content: "read it" }]), tools: [], toolTokens: 0, chatDir, settings, out, signal: new AbortController().signal });
    expect(statuses).toEqual(["5:generatingToolCall", "5:generatingToolCall read_file", "5:callingTool", "6:generatingToolCall", "6:toolCallGenerationFailed", "5:toolCallFailed"]);
  });

  it("shows a call without an id once, with the SDK's number, and gives its result the same number", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onToolCallRequestEnd(0, 7, { toolCallRequest: { name: "list_dir", arguments: {} } });
      opts.onMessage(assistantCall(undefined as any, "list_dir", {}));
      opts.onMessage(toolResult(undefined as any, "a.js"));
    });
    const events = await run(model, [{ role: "user", content: "look" }]);
    expect(events.filter(e => e.startsWith("call#") || e.startsWith("result#"))).toEqual(["call#7:list_dir", "result#7:a.js"]);
  });

  it("answers a side question without asking the model for a summary", async () => {
    await writeSummaryState(chatDir, { coversUpTo: 0, summary: "", failures: 1, cutAt: 3 });
    const model = fakeModel(async () => {});
    const history = [
      { role: "user", content: "start " + "u".repeat(3000) },
      { role: "assistant", content: "a".repeat(3000) },
      { role: "user", content: "next" },
      { role: "assistant", content: "b".repeat(3000) },
      { role: "user", content: "/btw what is a lexer?" },
    ];
    await run(model, history, { usable: 2000 });
    // The one model call is the answer itself, and the chat's compaction state is as it was.
    expect(model.respondCalls).toHaveLength(1);
    expect(await readSummaryState(chatDir)).toEqual({ coversUpTo: 0, summary: "", failures: 1, cutAt: 3 });
  });

  // A model reasoning at length filled the context mid-sentence, and the reply simply stopped.
  it("carries on a reply that a full context cut off, after making room", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 1) return;
      for (const [round, id] of [[0, "r1"], [1, "r2"], [2, "r3"]] as const) {
        opts.onRoundStart(round);
        opts.onPredictionCompleted({ stats: { promptTokensCount: 2000, predictedTokensCount: 100, stopReason: "toolCalls" } });
        opts.onMessage(assistantCall(id, "read_file", { path: `${id}.txt` }));
        opts.onMessage(toolResult(id, "y".repeat(5000)));
        opts.onRoundEnd(round);
      }
      opts.onRoundStart(3);
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9000, predictedTokensCount: 1000, stopReason: "contextLengthReached" } });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "So the driver was never" }] } as any));
      opts.onRoundEnd(3);
    });
    const events = await run(model, [{ role: "user", content: "why is the GPU idle?" }], { usable: 100_000, keepRounds: 3 });
    expect(model.actCalls).toHaveLength(2);
    expect(events).toContain("notice:Context: the reply was cut off by a full context, so older tool output was hidden and it went on.");
    const second = model.actCalls[1].getMessagesArray();
    // The unfinished message is left out, as when there is nothing to hide: its thinking has no end marker.
    expect(second.map((m: any) => m.getText())).not.toContain("So the driver was never");
    expect(second.at(-2).getRole()).toBe("tool");
    expect(second.at(-1).getText()).toMatch(/^\(Your last message was cut off because the context was full, so it was left out/);
  });

  // With many tools on a 16k context, a model wrote a whole program in one call and ran out of room.
  it("asks a reply cut off with nothing to hide to go on in smaller steps, once", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9400, predictedTokensCount: 6600, stopReason: "contextLengthReached" } });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "thinking ".repeat(2000) }] } as any));
      opts.onRoundEnd(0);
    });
    const events = await run(model, [{ role: "user", content: "build csvstats.js" }], { usable: 16_000 }, [{ name: "write_file" }]);
    expect(model.actCalls).toHaveLength(2);
    const retry = model.actCalls[1].getMessagesArray();
    // The cut-off message is dropped: its thinking would fill the context again.
    expect(retry.map((m: any) => m.getText())).not.toContain("thinking ".repeat(2000));
    // With nothing else written, the note goes in the user's message: two user messages in a row break some templates.
    expect(retry.map((m: any) => m.getRole())).toEqual(["user"]);
    expect(retry[0].getText()).toMatch(/^build csvstats\.js\n\n\(Your last message was cut off[\s\S]*only about 6600 tokens are left for each reply[\s\S]*write_file with append: true/);
    expect(events).toContain("notice:Context: the reply was cut off by a full context, so the model was asked to go on in smaller steps.");
    // Cut off again: it stops, and says why.
    expect(events).toContain("notice:Context: the context is full, so the reply was cut off. Start a new chat, or raise the model's context length.");
  });

  it("says so when a full context cut a reply off and there is no room left at all", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9500, predictedTokensCount: 500, stopReason: "contextLengthReached" } });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "So" }] } as any));
      opts.onRoundEnd(0);
    });
    const events = await run(model, [{ role: "user", content: "why?" }], { usable: 10_000 });
    expect(model.actCalls).toHaveLength(1);
    expect(events).toContain("notice:Context: the context is full, so the reply was cut off. Start a new chat, or raise the model's context length.");
  });

  // A reasoning model planned a command in its thinking and stopped: the user saw nothing happen.
  it("asks once for an answer when a reply ends inside the model's thinking", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      opts.onRoundStart(0);
      opts.onPredictionFragment({ content: "I should run nvidia-smi.", reasoningType: "reasoning" });
      opts.onPredictionFragment({ content: "", reasoningType: "reasoningEndTag" });
      if (call === 2) opts.onPredictionFragment({ content: "Running it now.", reasoningType: "none" });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: call === 2 ? "Running it now." : "" }] } as any));
      opts.onRoundEnd(0);
    });
    const events = await run(model, [{ role: "user", content: "check the GPU" }]);
    expect(model.actCalls).toHaveLength(2);
    expect(model.actCalls[1].getMessagesArray().at(-1).getText()).toMatch(/^\(Your reply ended inside your thinking/);
    expect(events).toContain("text:Running it now.");
  });

  // The whole message was "<think>I need continue. [...] Apply multi_edit exact.", as plain text: it
  // looked like an answer, and the reply ended there.
  it("asks for an answer when a reply is only thinking written as plain text", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      const text = call === 1 ? "<think>I need continue. Apply multi_edit exact." : call === 2 ? "<think>Which one?</think>Applied it." : "";
      opts.onRoundStart(0);
      opts.onPredictionFragment({ content: text, reasoningType: "none" });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text }] } as any));
      opts.onRoundEnd(0);
    });
    await run(model, [{ role: "user", content: "resume" }]);
    // Asked once; thinking that is closed and followed by an answer is an answer.
    expect(model.actCalls).toHaveLength(2);
    const retry = model.actCalls[1].getMessagesArray().map((m: any) => m.getText());
    expect(retry.at(-1)).toMatch(/^\(Your reply ended inside your thinking/);
    expect(retry.join("\n")).not.toContain("<think>");
  });

  it("follows up an empty reply only once", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionFragment({ content: "Hmm.", reasoningType: "reasoning" });
      opts.onRoundEnd(0);
    });
    await run(model, [{ role: "user", content: "check the GPU" }]);
    expect(model.actCalls).toHaveLength(2);
  });

  it("does not restart when there is no old output to hide", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9000, predictedTokensCount: 100 } });
      opts.onMessage(assistantCall("r1", "read_file", { path: "big.txt" }));
      opts.onMessage(toolResult("r1", "y".repeat(5000)));
      opts.onRoundEnd(0);
    });
    await run(model, [{ role: "user", content: "read it" }], { usable: 10_000 });
    expect(model.actCalls).toHaveLength(1);
  });

  // A web page bigger than the room left made the next prediction fail outright: "request (43796
  // tokens) exceeds the available context size (32768 tokens)".
  it("tells capped tools how much room is left after each prediction", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9000, predictedTokensCount: 100 } });
      opts.onRoundEnd(0);
    });
    const fits: number[] = [];
    const { out } = recorder();
    await runReply({
      sdk: { Chat },
      model,
      history: chatOf([{ role: "user", content: "fetch it" }]),
      tools: [],
      fitToolResults: tokens => fits.push(tokens),
      toolTokens: 0,
      chatDir,
      settings: { ...settings, usable: 16_000 },
      out,
      signal: new AbortController().signal,
    });
    // Before the prompt is sent, for tools that start while the prediction streams (a prompt only
    // estimated is taken at the dense end: 11 tokens as 16); then after it.
    expect(fits).toEqual([16_000 - 16 - 1000, 16_000 - 9100 - 1000]);
  });

  it("keeps a summarized prompt on the next message instead of summarizing again", async () => {
    const model: any = fakeModel(async () => {});
    let summaries = 0;
    model.respond = async () => {
      summaries++;
      return { content: "Goal: test." };
    };
    const long = (i: number) => [
      { role: "user", content: `step ${i} ` + "u".repeat(300) },
      { role: "assistant", content: "a".repeat(1200) },
    ];
    const history = [...[0, 1, 2, 3, 4, 5].flatMap(long), { role: "user", content: "go on" }];
    const first = await run(model, history, { usable: 2000, keepRounds: 1 });
    expect(summaries).toBe(1);
    expect(first.filter(e => e.startsWith("notice:"))).toHaveLength(1);
    const firstPrompt = model.actCalls[0].getMessagesArray()[0].getText();

    const second = await run(model, [...history, { role: "assistant", content: "ok" }, { role: "user", content: "and more" }], { usable: 2000, keepRounds: 1 });
    expect(summaries).toBe(1);
    expect(second.filter(e => e.startsWith("notice:"))).toEqual([]);
    expect(model.actCalls[1].getMessagesArray()[0].getText()).toBe(firstPrompt);
  });

  // A call with broken JSON gets no result from the SDK, and the reply simply stopped there.
  it("asks again for a tool call the SDK could not read, twice at most", async () => {
    const model = fakeModel(async (_chat, opts) => {
      opts.onRoundStart(0);
      opts.onToolCallRequestStart(0, 1, {});
      opts.onToolCallRequestFailure(0, 1, new Error("Unterminated string in JSON at position 208"));
      opts.onPredictionCompleted({ stats: { promptTokensCount: 100, predictedTokensCount: 50, stopReason: "eosFound" } });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "Writing it." }] } as any));
      opts.onRoundEnd(0);
    });
    const events = await run(model, [{ role: "user", content: "write it" }]);
    expect(model.actCalls).toHaveLength(3);
    expect(model.actCalls[1].getMessagesArray().map((m: any) => m.getText())).toEqual([
      "write it",
      "Writing it.",
      "(Your last tool call was not valid JSON, so it could not be run. Write it again as one complete call.)",
    ]);
    expect(events.filter(e => e.startsWith("notice:"))).toHaveLength(2);
  });

  // A call to a tool that does not exist got a second card, marked as succeeded, and without ids
  // the results after it landed on the wrong cards.
  for (const withIds of [true, false]) {
    it(`keeps an unusable call on its own card, with${withIds ? "" : "out"} ids`, async () => {
      const id = (name: string) => (withIds ? name : undefined);
      const model = fakeModel(async (_chat, opts) => {
        opts.onRoundStart(0);
        opts.onToolCallRequestEnd(0, 1, { toolCallRequest: { id: id("a"), name: "read_file", arguments: {} } });
        opts.onToolCallRequestStart(0, 2, {});
        opts.onToolCallRequestFailure(0, 2, Object.assign(new Error("Cannot find tool with name reed_file."), { toolName: "reed_file" }));
        opts.onToolCallRequestEnd(0, 3, { toolCallRequest: { id: id("c"), name: "list_dir", arguments: {} } });
        opts.onMessage(assistantCalls([id("a"), "read_file"], [id("b"), "reed_file"], [id("c"), "list_dir"]));
        opts.onMessage(toolResults([id("a"), "A"], [id("b"), '"That tool call could not be used: Cannot find tool with name reed_file."'], [id("c"), "C"]));
      });
      const statuses: string[] = [];
      const { events, out } = recorder();
      out.toolStatus = (callId, status) => statuses.push(`${callId}:${status.type}`);
      await runReply({ sdk: { Chat }, model, history: chatOf([{ role: "user", content: "look" }]), tools: [], toolTokens: 0, chatDir, settings, out, signal: new AbortController().signal });
      expect(events.filter(e => e.startsWith("call#") || e.startsWith("result#"))).toEqual([
        "call#1:read_file",
        "call#3:list_dir",
        "call#2:reed_file",
        "result#1:A",
        'result#2:"That tool call could not be used: Cannot find tool with name reed_file."',
        "result#3:C",
      ]);
      expect(statuses.filter(s => s.startsWith("2:"))).toEqual(["2:generatingToolCall", "2:toolCallGenerationFailed"]);
      expect(statuses.filter(s => s.startsWith("3:")).at(-1)).toBe("3:toolCallSucceeded");
    });
  }

  // A remote model reports no token counts, so the reply never made room and overflowed.
  it("estimates how full the context is when the model reports no stats", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 1) return;
      for (const [round, id] of [[0, "r1"], [1, "r2"]] as const) {
        opts.onRoundStart(round);
        opts.onPredictionCompleted({ content: "" });
        opts.onMessage(assistantCall(id, "read_file", { path: `${id}.txt` }));
        opts.onMessage(toolResult(id, "y".repeat(20_000)));
        opts.onRoundEnd(round);
        if (opts.signal.aborted) throw abortError();
      }
    });
    const events = await run(model, [{ role: "user", content: "read everything" }], { usable: 10_000, keepRounds: 3 });
    expect(model.actCalls).toHaveLength(2);
    expect(events).toContain("notice:Context: the reply was filling the context, so older tool output and thinking were left out before it went on.");
  });

  // After a cut-off prediction left no room, every later result was cut to 200 characters.
  it("gives tool results room again once a cut-off reply starts over", async () => {
    const tools = capTools([{ name: "read_file", implementation: async () => "z".repeat(3000) }], { perResult: 10_000, budget: 20_000 });
    let read = "";
    const model = fakeModel(async (_chat, opts, call) => {
      opts.onRoundStart(0);
      if (call === 2) {
        read = String(await tools[0].implementation());
        return;
      }
      opts.onPredictionCompleted({ stats: { promptTokensCount: 9400, predictedTokensCount: 6600, stopReason: "contextLengthReached" } });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "thinking ".repeat(2000) }] } as any));
      opts.onRoundEnd(0);
    });
    const { out } = recorder();
    await runReply({
      sdk: { Chat },
      model,
      history: chatOf([{ role: "user", content: "read it" }]),
      tools,
      refillToolBudget: tools.refill,
      fitToolResults: tokens => tools.fit(tokens * 2.5),
      toolTokens: 0,
      chatDir,
      settings: { ...settings, usable: 16_000 },
      out,
      signal: new AbortController().signal,
    });
    expect(model.actCalls).toHaveLength(2);
    expect(read).toBe("z".repeat(3000));
  });

  // At 16k, LM Studio refused a request "(17585 tokens) [that] exceeds the available context size":
  // a fast tool's result came while the prediction streamed, against room measured before it, and
  // the measurement after it forgot that result and handed the same room to the next one.
  it("keeps the next prompt within the context when results come while the model writes", async () => {
    const tools = capTools([{ name: "read_file", implementation: async () => "x".repeat(30_000) }], { perResult: 40_000, budget: 40_000 });
    let nextPrompt = 0;
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 1) return;
      opts.onRoundStart(0);
      for (let i = 0; i < 20; i++) opts.onPredictionFragment({ content: "Let me read both. ".repeat(6), tokensCount: 100, reasoningType: "reasoning" });
      const fast = String(await tools[0].implementation());
      // Code runs denser than the estimate: the prompt was 30% bigger than it guessed.
      opts.onPredictionCompleted({ stats: { promptTokensCount: 6000, predictedTokensCount: 2000, stopReason: "toolCalls" } });
      const slow = String(await tools[0].implementation());
      nextPrompt = 8000 + (fast.length + slow.length) / 2.5;
    });
    const { out } = recorder();
    await runReply({
      sdk: { Chat },
      model,
      history: chatOf([{ role: "user", content: "c".repeat(16_100) }]),
      tools,
      refillToolBudget: tools.refill,
      fitToolResults: tokens => tools.fit(tokens * 2.5),
      takeToolRoom: tokens => tools.take(tokens * 2.5),
      startToolRound: tools.startRound,
      toolTokens: 0,
      chatDir,
      settings: { ...settings, usable: 16_000 },
      out,
      signal: new AbortController().signal,
    });
    expect(nextPrompt).toBeGreaterThan(8000);
    expect(nextPrompt).toBeLessThanOrEqual(16_000);
  });

  // The follow-ups for an empty or cut-off reply used up the restarts meant for making room.
  it("goes on making room as often as it frees a useful amount, after a follow-up too", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      if (call === 1) {
        opts.onRoundStart(0);
        opts.onPredictionFragment({ content: "Hmm.", reasoningType: "reasoning" });
        opts.onRoundEnd(0);
        return;
      }
      if (call > 7) return;
      for (const [round, id] of [[0, "r1"], [1, "r2"]] as const) {
        opts.onRoundStart(round);
        opts.onPredictionCompleted({ stats: { promptTokensCount: round ? 9000 : 2000, predictedTokensCount: 100 } });
        opts.onMessage(assistantCall(id, "read_file", { path: `${id}.txt` }));
        opts.onMessage(toolResult(id, "y".repeat(5000)));
        opts.onRoundEnd(round);
        if (opts.signal.aborted) throw abortError();
      }
    });
    await run(model, [{ role: "user", content: "read everything" }], { usable: 10_000, keepRounds: 3 });
    // The follow-up, six restarts that make room, and the round that ends the reply.
    expect(model.actCalls).toHaveLength(8);
  });

  /**
   * A model that works through `rounds` calls of read_file in one reply, thinking before each, and
   * sees its context fill as a real one does. `remote`: it reports no token counts, but the server
   * still refuses a prompt that is too big.
   */
  const longTask = async (options: { usable: number; rounds: number; thinking: number; result: number; remote?: boolean; dropsThinking?: boolean; samePath?: boolean; args?: number; density?: number; context?: number; history?: any[] }) => {
    const { usable, rounds } = options;
    const context = options.context ?? usable;
    const end = "__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_f4e9a8d2c6b14d0c9e5f3a7b8c1d2e6a__";
    const tools = capTools([{ name: "read_file", implementation: async () => "z".repeat(options.result) }], { perResult: 14_000, budget: Math.floor(usable * 0.5 * 3.5) });
    const results: string[] = [];
    let done = 0;
    let biggest = 0;
    let refusals = 0;
    const size = (messages: any[]) =>
      fromChat(messages).reduce((sum, m) => sum + roughSize(options.dropsThinking ? { ...m, text: m.text.replace(/^[\s\S]*__/, "") } : m), 0);
    const model: any = fakeModel(async (chat, opts, call) => {
      if (call > 150) throw new Error("the reply never ends");
      const messages = [...chat.getMessagesArray()];
      for (let round = 0; done < rounds; round++) {
        opts.onRoundStart(round);
        const prompt = Math.ceil(size(messages) * (options.density ?? 1));
        if (prompt >= context) refusals++;
        else biggest = Math.max(biggest, prompt);
        if (prompt >= context) throw new Error(`request exceeds the context window: prompt (${prompt} tokens)`);
        const id = `c${call}-${round}`;
        const args = { path: options.samePath ? "same.txt" : `f${done}.txt`, ...(options.args ? { content: "w".repeat(options.args) } : {}) };
        const text = `${"t".repeat(options.thinking)}${end}Next.`;
        const request = { id, name: "read_file", arguments: args };
        let denied = "";
        await opts.guardToolCall(round, round, { toolCallRequest: request, allow: () => {}, deny: (reason: string) => (denied = reason) });
        opts.onToolCallRequestEnd(round, round, { toolCallRequest: request });
        opts.onPredictionCompleted(options.remote ? { content: text } : { stats: { promptTokensCount: prompt, predictedTokensCount: Math.ceil(text.length / 3.5) } });
        const asked = assistantCall(id, "read_file", args, text);
        opts.onMessage(asked);
        const content = denied ? JSON.stringify({ error: denied }) : String(await tools[0].implementation());
        const answer = toolResult(id, content);
        opts.onMessage(answer);
        messages.push(asked, answer);
        results.push(content);
        done++;
        opts.onRoundEnd(round);
        if (opts.signal.aborted) throw abortError();
      }
    });
    if (options.remote) {
      delete model.countTokens;
      delete model.applyPromptTemplate;
    }
    const { events, out } = recorder();
    await runReply({
      sdk: { Chat },
      model,
      history: chatOf(options.history ?? [{ role: "user", content: "read everything" }]),
      tools,
      refillToolBudget: tools.refill,
      fitToolResults: tokens => tools.fit(tokens * 2.5),
      takeToolRoom: tokens => tools.take(tokens * 2.5),
      startToolRound: tools.startRound,
      toolTokens: 0,
      chatDir,
      settings: { ...settings, usable },
      out,
      signal: new AbortController().signal,
    });
    return { model, results, events, done, biggest, refusals };
  };

  // Room was made three times in a reply and never again: in a real chat, most of the output after
  // that was cut to a few hundred characters and the model was told to stop calling tools.
  it("gives tool output its room all through a long reply", async () => {
    const { model, results, done } = await longTask({ usable: 32_000, rounds: 250, thinking: 300, result: 3500 });
    expect(done).toBe(250);
    expect(model.actCalls.length).toBeGreaterThan(4);
    expect(results.filter(r => r.length !== 3500)).toEqual([]);
  });

  // Thinking already left out of a remote model's prompt was still counted as filling the context.
  it("keeps a remote model that thinks at length within its context, with room for tool output", async () => {
    const { model, results, done, biggest } = await longTask({ usable: 32_000, rounds: 60, thinking: 12_000, result: 1500, remote: true });
    expect(done).toBe(60);
    // One round of long thinking can take the last of the room just before more is made.
    expect(results.filter(r => r.length !== 1500).length).toBeLessThanOrEqual(1);
    expect(biggest).toBeLessThan(32_000);
    // Nor does it start over after every round.
    expect(model.actCalls.length).toBeLessThan(30);
  });

  it("does not start over again and again for thinking the model's template drops anyway", async () => {
    const { model, done } = await longTask({ usable: 12_000, rounds: 30, thinking: 9000, result: 250, dropsThinking: true });
    expect(done).toBe(30);
    expect(model.actCalls.length).toBeLessThanOrEqual(2);
  });

  // Making room lets a call be made again, which must not let a stuck model go on for ever.
  it("refuses a call that keeps giving the same result, however often room is made", async () => {
    const { results } = await longTask({ usable: 16_000, rounds: 40, thinking: 6000, result: 9000, samePath: true });
    expect(results.filter(r => !r.startsWith("{")).length).toBeLessThanOrEqual(6);
    expect(results.at(-1)).toMatch(/You already made this exact call/);
  });

  // A reply of 221 tool calls ended at its third unreadable one, though the model had recovered twice.
  // Only tool output was ever hidden, so files the model wrote itself filled the context.
  it("summarizes a reply's earlier steps when hiding output is not enough, keeping the request word for word", async () => {
    const { model, done, biggest, events } = await longTask({
      usable: 16_000,
      rounds: 60,
      thinking: 300,
      result: 60,
      args: 4000,
      history: [{ role: "system", content: "sys" }, { role: "user", content: "Hello" }, { role: "assistant", content: "Hi." }, { role: "user", content: "Write all 60 files, tabs only." }],
    });
    expect(done).toBe(60);
    expect(biggest).toBeLessThan(16_000);
    expect(events).toContain("notice:Context: the reply was filling the context, so its earlier steps were summarized before it went on.");
    const last = model.actCalls.at(-1).getMessagesArray();
    expect(last.map((m: any) => m.getRole()).slice(0, 3)).toEqual(["system", "user", "assistant"]);
    const opening = last[1].getText();
    // One record, however often it was made; the request stands outside it, once.
    expect(opening.match(/<earlier-conversation /g)).toHaveLength(1);
    expect(opening.split("</earlier-conversation>")[1]).toMatch(/The request you are working on:\nWrite all 60 files, tabs only\./);
    expect(opening.match(/tabs only/g)).toHaveLength(1);
    expect(opening).toMatch(/\[#m2\] Hello/);
    expect(opening).toMatch(/## Summary\nA regex is a pattern\./);
    // Not stopping to make room after every step.
    expect(model.actCalls.length).toBeLessThan(25);
  });

  it("only hides output when summaries are switched off", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 1) return;
      for (let round = 0; round < 4; round++) {
        opts.onRoundStart(round);
        opts.onPredictionCompleted({ stats: { promptTokensCount: 2500 * (round + 1), predictedTokensCount: 100 } });
        opts.onMessage(assistantCall(`w${round}`, "write_file", { path: `${round}.txt`, content: "w".repeat(8000) }));
        opts.onMessage(toolResult(`w${round}`, "ok"));
        opts.onRoundEnd(round);
        if (opts.signal.aborted) throw abortError();
      }
    });
    await run(model, [{ role: "user", content: "write" }], { usable: 10_000, summarize: false });
    expect(model.respondCalls).toHaveLength(0);
    expect(model.actCalls).toHaveLength(1);
  });

  // The server counted 130,566 tokens where the estimate was about 105,000: it refused the prompt,
  // and the reply ended there.
  it("goes on when a server says its context is full sooner than estimated", async () => {
    const { done, refusals } = await longTask({ usable: 32_000, context: 32_000, density: 1.35, rounds: 80, thinking: 2000, result: 3000, args: 1500, remote: true });
    expect(refusals).toBeGreaterThan(0);
    // It learns from it: the server is not asked again and again with too much.
    expect(refusals).toBeLessThanOrEqual(2);
    expect(done).toBe(80);
  });

  it("gives up with the server's reason when it keeps saying its context is full, or for any other error", async () => {
    const steps = [{ role: "user", content: "go" }];
    const failing = (message: string) =>
      fakeModel(async (_chat, opts) => {
        opts.onRoundStart(0);
        opts.onMessage(assistantCall("a", "read_file", { path: "a.txt" }));
        opts.onMessage(toolResult("a", "Error: nope"));
        for (let k = 0; k < 9; k++) {
          opts.onMessage(assistantCall(`a${k}`, "write_file", { path: `${k}`, content: "w".repeat(9000) }));
          opts.onMessage(toolResult(`a${k}`, "Error: nope"));
        }
        opts.onRoundStart(1);
        throw new Error(message);
      });
    const full = failing("request exceeds the context window: prompt (131100 tokens)");
    await expect(run(full, steps, { usable: 20_000 })).rejects.toThrow(/131100/);
    expect(full.actCalls).toHaveLength(3);
    const other = failing("connection refused");
    await expect(run(other, steps, { usable: 20_000 })).rejects.toThrow(/refused/);
    expect(other.actCalls).toHaveLength(1);
  });

  it("leaves a margin for a remote model, whose tokens are only estimated", () => {
    expect(usableContext({ remote: true, cap: 110_000 })).toBe(88_000);
    expect(usableContext({ remote: true, cap: 0 })).toBe(26_214);
    expect(usableContext({ remote: false, cap: 0, loaded: 16_000 })).toBe(16_000);
    expect(usableContext({ remote: false, cap: 20_000, loaded: 16_000 })).toBe(16_000);
    expect(isContextFull(new Error("The server cut this reply off: its context is full, or its limit was reached."))).toBe(true);
    expect(isContextFull(new Error("Could not reach http://localhost:8080"))).toBe(false);
  });

  it("gives a later slip its own retries once a tool call has worked", async () => {
    const model = fakeModel(async (_chat, opts, call) => {
      if (call > 6) return;
      opts.onRoundStart(0);
      opts.onMessage(assistantCall(`ok${call}`, "read_file", { path: `f${call}.txt` }));
      opts.onMessage(toolResult(`ok${call}`, "fine"));
      opts.onRoundEnd(0);
      opts.onRoundStart(1);
      if (call % 2) {
        opts.onToolCallRequestStart(1, 9, {});
        opts.onToolCallRequestFailure(1, 9, new Error("Unterminated string in JSON"));
      } else opts.onPredictionFragment({ content: "Hmm.", reasoningType: "reasoning" });
      opts.onMessage(ChatMessage.from({ role: "assistant", content: [{ type: "text", text: "" }] } as any));
      opts.onRoundEnd(1);
    });
    await run(model, [{ role: "user", content: "do it all" }]);
    expect(model.actCalls).toHaveLength(7);
  });

  it("lets a call that failed be tried again after a change, documents and commits included", async () => {
    const decisions: string[] = [];
    const guard = (name: string, args: Record<string, unknown>) => ({
      toolCallRequest: { name, arguments: args },
      allow: () => decisions.push(`allow ${name}`),
      deny: (reason: string) => decisions.push(`deny ${name}: ${reason}`),
    });
    const both = (opts: any, id: string, name: string, args: Record<string, unknown>, content: string) => {
      opts.onMessage(assistantCall(id, name, args));
      opts.onMessage(toolResult(id, content));
    };
    const model = fakeModel(async (_chat, opts) => {
      // Failed twice, then the missing file was written: reading it may work now.
      for (const id of ["r1", "r2"]) both(opts, id, "read_file", { path: "notes.txt" }, '"Error: notes.txt does not exist."');
      both(opts, "w1", "write_file", { path: "notes.txt", content: "x" }, '"Wrote notes.txt."');
      await opts.guardToolCall(0, 1, guard("read_file", { path: "notes.txt" }));
      // The same result twice, then a document written or a commit made: news again.
      for (const id of ["s1", "s2"]) both(opts, id, "git_status", {}, '"2 files changed"');
      both(opts, "d1", "write_document", { path: "report.docx" }, '"Wrote report.docx."');
      await opts.guardToolCall(0, 2, guard("git_status", {}));
      for (const id of ["s3", "s4"]) both(opts, id, "git_status", {}, '"1 file changed"');
      both(opts, "g1", "git_commit", { message: "fix" }, '"Committed."');
      await opts.guardToolCall(0, 3, guard("git_status", {}));
    });
    await run(model, [{ role: "user", content: "write the notes" }]);
    expect(decisions).toEqual(["allow read_file", "allow git_status", "allow git_status"]);
  });

  // The reminder was put only on the latest message, so the next prompt differed from the last one
  // there and the model re-read the whole previous turn.
  it("keeps a task reminder where it was added, so the next prompt starts the same", async () => {
    const todos = { todos: [{ content: "add tests", status: "in_progress" }] };
    const history = [{ role: "user", content: "plan it" }, assistantCall("t1", "todo_write", todos), toolResult("t1", "ok"), { role: "user", content: "go on" }];
    const model = fakeModel(async () => {});
    await run(model, history, { taskReminderEvery: 2 });
    const first = model.actCalls[0].getMessagesArray().map((m: any) => m.getText());
    expect(first.at(-1)).toMatch(/^go on\n\n\(Your task list/);
    await run(model, [...history, { role: "assistant", content: "Working on it." }, { role: "user", content: "and then?" }], { taskReminderEvery: 2 });
    const second = model.actCalls[1].getMessagesArray().map((m: any) => m.getText());
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.at(-1)).toBe("and then?");
  });

  it("does not count a prompt far above the high mark exactly", async () => {
    const lengths: number[] = [];
    const model: any = fakeModel(async () => {});
    const countTokens = model.countTokens;
    model.countTokens = async (text: string) => {
      lengths.push(text.length);
      return countTokens(text);
    };
    const events = await run(
      model,
      [{ role: "user", content: "start" }, assistantCall("r1", "read_file", { path: "big.txt" }), toolResult("r1", "y".repeat(100_000)), { role: "user", content: "next" }],
      { usable: 10_000 },
    );
    expect(lengths.every(length => length < 50_000)).toBe(true);
    expect(events.find(e => e.startsWith("notice:"))).toMatch(/, about [\d,]+ → /);
  });
});
