import { readdir, readFile } from "fs/promises";
import { createServer } from "http";
import { join, relative, sep } from "path";

/**
 * A small website on 127.0.0.1 for the web tasks, with a SearXNG-style search over it, so a task
 * never depends on a live site staying the same, being up, or letting a bot in. Pages are the HTML
 * files in the task's site/ folder, served at their path (site/docs/index.html at /docs/).
 */
export interface SiteOptions {
  /** Listed in search results but answering 404: a link that went stale. */
  dead?: { path: string; title: string; snippet: string }[];
  /** Served, but never in search results: only reachable by following links. */
  hidden?: string[];
}

export interface Site {
  url: string;
  /** Every path asked for, searches left out, in order. */
  requests: string[];
  /** The paths of pages that exist. */
  pages: string[];
  close: () => Promise<void>;
}

interface Page {
  path: string;
  html: string;
  title: string;
  snippet: string;
  text: string;
}

const STOP = new Set(["the", "and", "for", "what", "which", "when", "where", "how", "does", "did", "with", "from", "that", "this", "are", "was", "its", "into", "about"]);

const words = (text: string) => (text.toLowerCase().match(/[a-z0-9]+(?:\.[0-9]+)*/g) ?? []).filter(w => w.length >= 3 && !STOP.has(w));

const textOf = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function htmlFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await htmlFiles(full)));
    else if (entry.name.endsWith(".html")) found.push(full);
  }
  return found;
}

function servedPath(dir: string, file: string): string {
  const rel = relative(dir, file).split(sep).join("/");
  return "/" + rel.replace(/(^|\/)index\.html$/, "$1");
}

/** How well a query matches a page: title words count most, then the snippet, then the text. */
function score(query: string[], page: { title: string; snippet: string; text: string }): number {
  const title = words(page.title);
  const snippet = words(page.snippet);
  const text = words(page.text);
  let total = 0;
  for (const word of query) {
    total += 3 * title.filter(w => w === word).length + 2 * snippet.filter(w => w === word).length + Math.min(3, text.filter(w => w === word).length);
  }
  return total;
}

export async function startSite(dir: string, options: SiteOptions = {}): Promise<Site> {
  const pages: Page[] = [];
  for (const file of await htmlFiles(dir)) {
    const html = await readFile(file, "utf8");
    pages.push({
      path: servedPath(dir, file),
      html,
      title: textOf(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? ""),
      snippet: /<meta\s+name="description"\s+content="([^"]*)"/i.exec(html)?.[1] ?? "",
      text: textOf(/<body[\s\S]*<\/body>/i.exec(html)?.[0] ?? html),
    });
  }
  const hidden = new Set(options.hidden ?? []);
  const requests: string[] = [];
  let origin = "";

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/search") {
      const query = words(url.searchParams.get("q") ?? "");
      const listed = [
        ...pages.filter(p => !hidden.has(p.path)),
        ...(options.dead ?? []).map(d => ({ ...d, text: "" })),
      ];
      const results = listed
        .map(p => ({ p, s: score(query, p) }))
        .filter(r => r.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 10)
        .map(({ p }) => ({ title: p.title, url: origin + p.path, content: p.snippet }));
      // One page of results, as SearXNG gives for a small index.
      const body = url.searchParams.get("pageno") === "1" || !url.searchParams.get("pageno") ? results : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ query: url.searchParams.get("q"), results: body }));
      return;
    }
    requests.push(url.pathname);
    const page = pages.find(p => p.path === url.pathname || p.path === url.pathname + "/");
    if (!page) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>The page you asked for does not exist.</p></body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page.html);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  return {
    url: origin,
    requests,
    pages: pages.map(p => p.path),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/**
 * What is wrong with an answer's links: none to the site, or some to pages that do not exist
 * (made up, or a dead link passed on). Without a site (the self-test) the answer has no links.
 */
export function linkProblems(answer: string, site: { url: string; pages: string[] } | undefined): string[] {
  if (!site) return ["the answer has no links to the sources"];
  const links = siteLinks(answer, site.url);
  if (links.length === 0) return ["the answer has no links to the sources"];
  const exists = (path: string) => site.pages.some(p => p === path || p === path + "/" || p + "index.html" === path);
  const made = [...new Set(links.filter(l => !exists(l)))];
  return made.length ? [`the answer links to pages that do not exist: ${made.join(", ")}`] : [];
}

/** Whether the model read this page (fetched it itself, or through research). */
export function read(site: { requests: string[] } | undefined, path: string): boolean {
  return !!site?.requests.some(r => r === path || r + "index.html" === path);
}

/** The links in an answer that point at the site, as paths. */
export function siteLinks(answer: string, site: string): string[] {
  const escaped = site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A #section or ?query still points at the page.
  return [...answer.matchAll(new RegExp(`${escaped}(/[^\\s)\\]>"'<]*)?`, "g"))].map(m => (m[1] ?? "/").replace(/[?#].*$/, "").replace(/[.,;:]+$/, "") || "/");
}
