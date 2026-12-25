import { describe, expect, it } from "vitest";
import { loadTools, toolFailureNotice } from "./toolSessions";

/** A controller that loads tools as the SDK's does: all the plugins together, or none. */
class FakeController {
  readonly open = new Set<string>();
  asked: string[][] = [];
  constructor(private enabledPluginInfos: any, private broken: Record<string, string> = {}) {}
  async startToolUseSession() {
    const ids: string[] = (this.enabledPluginInfos ?? []).filter((p: any) => p.hasToolsProvider).map((p: any) => p.identifier);
    this.asked.push(ids);
    const errors = ids.filter(id => this.broken[id]).map(id => new Error(this.broken[id]));
    if (errors.length) throw new AggregateError(errors, "Failed to initialize some tool use sessions.");
    ids.forEach(id => this.open.add(id));
    return {
      tools: ids.map(id => ({ name: `${id}-tool` })),
      [Symbol.dispose]: () => {
        ids.forEach(id => this.open.delete(id));
      },
    };
  }
}
const plugin = (identifier: string, hasToolsProvider = true) => ({ identifier, hasToolsProvider });

describe("loadTools", () => {
  it("loads every plugin at once when all of them work", async () => {
    const ctl = new FakeController([plugin("a"), plugin("b")]);
    const loaded = await loadTools(ctl);
    expect(loaded.tools.map(t => t.name)).toEqual(["a-tool", "b-tool"]);
    expect(ctl.asked).toHaveLength(1);
    expect(toolFailureNotice(loaded)).toBeUndefined();
    expect([...ctl.open]).toEqual(["a", "b"]);
    loaded.dispose();
    expect([...ctl.open]).toEqual([]);
  });

  // A crashed MCP server took the tools of every other plugin with it.
  it("keeps the other plugins' tools when one fails, and names it", async () => {
    const ctl = new FakeController([plugin("a"), plugin("mcp/dead"), plugin("no-tools", false), plugin("b")], { "mcp/dead": "Not connected" });
    const loaded = await loadTools(ctl);
    expect(loaded.tools.map(t => t.name)).toEqual(["a-tool", "b-tool"]);
    expect(loaded.failed).toEqual([{ plugin: "mcp/dead", reason: "Not connected" }]);
    expect(ctl.asked.slice(1)).toEqual([["a"], ["mcp/dead"], ["b"]]);
    expect(toolFailureNotice(loaded)).toMatch(/^The tools of mcp\/dead \(Not connected\) could not be loaded, so this reply goes on/);
    expect([...ctl.open]).toEqual(["a", "b"]);
    loaded.dispose();
    expect([...ctl.open]).toEqual([]);
  });

  it("says the reply stops when no plugin's tools load", async () => {
    const loaded = await loadTools(new FakeController([plugin("a"), plugin("b")], { a: "Not connected", b: "Timed out." }));
    expect(loaded.tools).toEqual([]);
    expect(toolFailureNotice(loaded)).toMatch(/stopped this reply: no tools could be loaded, from a \(Not connected\), b \(Timed out\)\./);
  });

  it("reports the failure as it came when the SDK does not say which plugins are on", async () => {
    const ctl = { startToolUseSession: async () => Promise.reject(new Error("Something else")) };
    expect((await loadTools(ctl)).failed).toEqual([{ plugin: "the enabled plugins", reason: "Something else" }]);
  });

  it("carries on without a word when no plugin has tools", async () => {
    const loaded = await loadTools(new FakeController([plugin("a", false)]));
    expect(loaded.tools).toEqual([]);
    expect(toolFailureNotice(loaded)).toBeUndefined();
  });
});
