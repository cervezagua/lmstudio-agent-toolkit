/** What LM Studio hands back for one or several plugins' tools. */
export interface ToolSession {
  tools: any[];
  [Symbol.dispose](): void;
}

export interface LoadedTools {
  tools: any[];
  /** The plugins whose tools could not be loaded, with the reason. */
  failed: { plugin: string; reason: string }[];
  dispose(): void;
}

const reasonOf = (error: any) => String(error?.message ?? error).split("\n")[0].trim().replace(/\.$/, "");

/**
 * The tools of the chat's enabled plugins. LM Studio's SDK starts them all together and gives up on
 * every one when a single plugin fails (an MCP server that crashed, say), so after such a failure
 * each plugin is asked on its own, and the ones that work are kept.
 */
export async function loadTools(ctl: { startToolUseSession(): Promise<ToolSession> }): Promise<LoadedTools> {
  try {
    const session = await ctl.startToolUseSession();
    return { tools: session.tools, failed: [], dispose: () => session[Symbol.dispose]() };
  } catch (error) {
    // Not in the SDK's public types; without it, the failure is reported as it came.
    const infos = (ctl as any).enabledPluginInfos;
    const plugins: any[] = Array.isArray(infos) ? infos.filter(info => info?.hasToolsProvider && info.identifier) : [];
    if (!plugins.length) return { tools: [], failed: [{ plugin: "the enabled plugins", reason: reasonOf(error) }], dispose: () => {} };

    // The same controller, seeing a single plugin.
    const started = await Promise.allSettled(
      plugins.map(async info => (Object.create(ctl as object, { enabledPluginInfos: { value: [info] } }) as typeof ctl).startToolUseSession()),
    );
    const sessions = started.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
    return {
      tools: sessions.flatMap(session => session.tools),
      failed: started.flatMap((result, i) => {
        if (result.status === "fulfilled") return [];
        // The SDK wraps the plugin's own error in one that only says a session failed.
        const cause = result.reason?.errors?.[0] ?? result.reason;
        return [{ plugin: String(plugins[i].identifier), reason: reasonOf(cause) }];
      }),
      dispose: () => {
        for (const session of sessions) {
          try {
            session[Symbol.dispose]();
          } catch {
            // One that will not close must not keep the others open.
          }
        }
      },
    };
  }
}

/** What the chat shows about plugins that failed; undefined when none did. */
export function toolFailureNotice({ tools, failed }: Pick<LoadedTools, "tools" | "failed">): string | undefined {
  if (!failed.length) return undefined;
  const list = failed.map(f => `${f.plugin} (${f.reason})`).join(", ");
  return tools.length
    ? `The tools of ${list} could not be loaded, so this reply goes on without them. To get them back, turn that plugin off and on again.`
    : `agent-toolkit-loop stopped this reply: no tools could be loaded, from ${list}. Turn the plugin that fails off, or off and on again, then regenerate this reply.`;
}
