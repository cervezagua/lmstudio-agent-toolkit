// A small client for an OpenAI-compatible server: list models, stream a chat, or get one reply.
// Plain fetch, so the plugin needs no OpenAI SDK.

export interface EndpointSettings {
  baseUrl: string;
  apiKey: string;
}

export interface EndpointModel {
  id: string;
  /** true or false when the server says whether the model takes images; null when it doesn't say. */
  vision: boolean | null;
}

/** A problem with the server or its settings, worded for the person (or model) who has to fix it. */
export class EndpointError extends Error {}

const LIST_TIMEOUT_MS = 15_000;

/** Accepts ".../v1", ".../v1/" or a pasted ".../v1/chat/completions". */
export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  if (!trimmed) throw new EndpointError("Set the server's Base URL in this plugin's settings (e.g. http://localhost:8080/v1).");
  if (!/^https?:\/\//i.test(trimmed)) throw new EndpointError(`Base URL "${url}" must start with http:// or https://.`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EndpointError("Base URL is not a valid URL.");
  }
  // Not repeated in the message: errors reach the model and the saved chat.
  if (parsed.username || parsed.password) {
    throw new EndpointError("Base URL has a user name or password in it. Put the key in the API Key setting instead, and remove it from the URL.");
  }
  return trimmed;
}

function headers(settings: EndpointSettings): Record<string, string> {
  const result: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey.trim()) result.Authorization = `Bearer ${settings.apiKey.trim()}`;
  return result;
}

async function request(settings: EndpointSettings, path: string, init: RequestInit): Promise<Response> {
  const url = `${normalizeBaseUrl(settings.baseUrl)}${path}`;
  let response: Response;
  try {
    // Not followed: a redirect would send the whole chat, images included, on to another address.
    response = await fetch(url, { ...init, headers: headers(settings), redirect: "manual" });
  } catch (error: any) {
    if (error?.name === "AbortError") throw error;
    if (error?.name === "TimeoutError") throw new EndpointError(`${url} did not answer in time.`);
    throw new EndpointError(`Could not reach ${url}: ${error?.cause?.message ?? error?.message ?? error}`);
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    throw new EndpointError(
      `${url} redirects${location ? ` to ${location.split("?")[0]}` : ""}. Set Base URL to the address it should use; redirects are not followed, so the chat is never sent somewhere you didn't choose.`,
    );
  }
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).trim().slice(0, 500);
    throw new EndpointError(`${url} answered HTTP ${response.status}${body ? `: ${body}` : "."}`);
  }
  return response;
}

/** Reads whether a model takes images from the fields servers use for it, when there is one. */
function visionOf(model: any): boolean | null {
  const modalities = model?.architecture?.input_modalities ?? model?.input_modalities ?? model?.modalities?.input;
  if (Array.isArray(modalities)) return modalities.includes("image");
  if (typeof model?.capabilities?.vision === "boolean") return model.capabilities.vision;
  if (Array.isArray(model?.capabilities)) return model.capabilities.includes("vision");
  return null;
}

export async function listModels(settings: EndpointSettings, signal?: AbortSignal): Promise<EndpointModel[]> {
  const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
  const response = await request(settings, "/models", { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const body: any = await response.json().catch(() => null);
  const data = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
  return data
    .filter((model: any) => typeof model?.id === "string" && model.id)
    .map((model: any) => ({ id: model.id, vision: visionOf(model) }));
}

/**
 * The model to send to: the configured one, else the first the server lists (the first that takes
 * images, when `forImages` and the server says which do).
 */
export async function chooseModel(
  settings: EndpointSettings,
  configured: string,
  options: { forImages?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const wanted = configured.trim();
  if (wanted && !options.forImages) return wanted;

  let models: EndpointModel[];
  try {
    models = await listModels(settings, options.signal);
  } catch (error) {
    // A server without /models still works when the model is named.
    if (wanted) return wanted;
    throw error;
  }

  if (wanted) {
    const found = models.find(model => model.id === wanted);
    if (options.forImages && found?.vision === false) {
      throw new EndpointError(`The server says ${wanted} does not take images. Pick a vision model in this plugin's Model setting.`);
    }
    return wanted;
  }
  if (models.length === 0) throw new EndpointError("The server lists no models. Name one in this plugin's Model setting.");
  if (options.forImages) {
    const seeing = models.find(model => model.vision === true) ?? models.find(model => model.vision === null);
    if (!seeing) {
      throw new EndpointError(`None of the server's models takes images (${models.map(model => model.id).join(", ")}).`);
    }
    return seeing.id;
  }
  return models[0].id;
}

/** Yields each `data:` event of a streamed chat completion, parsed, until `[DONE]`. */
export async function* streamChat(settings: EndpointSettings, body: object, signal?: AbortSignal): AsyncGenerator<any> {
  const response = await request(settings, "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!response.body) return;

  const decoder = new TextDecoder();
  let buffer = "";
  const chunks = (response.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<Uint8Array>;
    try {
      next = await chunks.next();
    } catch (error: any) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      // Otherwise a server that crashed or restarted mid-reply showed only "terminated".
      throw new EndpointError(`The connection to ${normalizeBaseUrl(settings.baseUrl)} dropped in the middle of the reply (${error?.cause?.code ?? error?.message ?? error}).`);
    }
    if (next.done) break;
    buffer += decoder.decode(next.value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      const event = parseDataLine(line);
      if (event === "done") return;
      if (event !== null) yield event;
    }
  }
  const last = parseDataLine(buffer.trim());
  if (last !== null && last !== "done") yield last;
}

/** The server's own words for an error it sends inside the stream. */
function serverError(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as any)?.message;
  return typeof message === "string" && message ? message : JSON.stringify(error);
}

/**
 * null for comments, blank lines and anything that isn't JSON; "done" for the end marker. A server
 * that fails after it has started answering (a full context, say) says so in the stream, as
 * `data: {"error": ...}` or, from older llama.cpp builds, an `error:` line: that is thrown, or the
 * reply looked finished.
 */
function parseDataLine(line: string): any | "done" | null {
  const isError = line.startsWith("error:");
  if (!line.startsWith("data:") && !isError) return null;
  const data = line.slice(isError ? 6 : 5).trim();
  if (data === "[DONE]") return "done";
  let event: any;
  try {
    event = JSON.parse(data);
  } catch {
    if (isError && data) throw new EndpointError(`The server stopped with an error: ${data.slice(0, 500)}`);
    return null;
  }
  if (isError) throw new EndpointError(`The server stopped with an error: ${serverError(event?.error ?? event).slice(0, 500)}`);
  if (event?.error && !event?.choices?.length) throw new EndpointError(`The server stopped with an error: ${serverError(event.error).slice(0, 500)}`);
  return event;
}

/** One reply, not streamed: its text. */
export async function completeChat(settings: EndpointSettings, body: object, signal?: AbortSignal): Promise<string> {
  const response = await request(settings, "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ ...body, stream: false }),
    signal,
  });
  const result: any = await response.json().catch(() => null);
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: any) => part?.text ?? "").join("");
  return "";
}
