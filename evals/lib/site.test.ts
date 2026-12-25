import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPage } from "../../plugin/src/groups/web/lib/fetchPage";
import { searchSearxng } from "../../plugin/src/groups/web/lib/search";
import { linkProblems, read, type Site, startSite } from "./site";

const page = (title: string, description: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title><meta name="description" content="${description}"></head><body>${body}</body></html>`;

let dir: string;
let site: Site;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "eval-site-"));
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "index.html"), page("Brindle home", "An HTTP client.", "<p>See the <a href='/docs/'>docs</a>.</p>"));
  await writeFile(join(dir, "docs", "index.html"), page("Brindle documentation", "Guides for Brindle.", "<p><a href='/docs/timeouts.html'>Timeouts</a></p>"));
  await writeFile(join(dir, "docs", "timeouts.html"), page("Timeouts", "How long it waits.", "<p>requestTimeout defaults to 45 seconds.</p>"));
  site = await startSite(dir, {
    dead: [{ path: "/old/timeouts", title: "Brindle timeouts (old)", snippet: "Brindle timeouts and defaults." }],
    hidden: ["/docs/timeouts.html"],
  });
});

afterAll(async () => {
  await site.close();
  await rm(dir, { recursive: true, force: true });
});

describe("the eval site", () => {
  it("answers the plugin's SearXNG search, with dead pages listed and hidden ones left out", async () => {
    const results = await searchSearxng(site.url, "brindle timeouts", 10);
    expect(results[0].url).toBe(`${site.url}/old/timeouts`);
    expect(results.map(r => r.url)).toContain(`${site.url}/docs/`);
    expect(results.map(r => r.url)).not.toContain(`${site.url}/docs/timeouts.html`);
    expect(await searchSearxng(site.url, "brindle", 10, { page: 2 })).toEqual([]);
    expect(await searchSearxng(site.url, "zebra", 10)).toEqual([]);
  });

  it("serves its pages to fetch_url, 404s the dead ones, and records what was read", async () => {
    const hidden = await fetchPage(`${site.url}/docs/timeouts.html`);
    expect(hidden.markdown).toContain("45 seconds");
    await expect(fetchPage(`${site.url}/old/timeouts`)).rejects.toThrow(/404/);
    expect(read(site, "/docs/timeouts.html")).toBe(true);
    expect(read(site, "/docs/")).toBe(false);
    expect(site.pages.sort()).toEqual(["/", "/docs/", "/docs/timeouts.html"]);
  });

  it("finds links to pages that do not exist", () => {
    expect(linkProblems(`See ${site.url}/docs/timeouts.html.`, site)).toEqual([]);
    expect(linkProblems(`See ${site.url}/docs/ and ${site.url}/`, site)).toEqual([]);
    expect(linkProblems(`See ${site.url}/docs/timeouts.html#defaults and ${site.url}/?ref=1.`, site)).toEqual([]);
    expect(linkProblems(`See [here](${site.url}/old/timeouts)`, site)).toEqual([`the answer links to pages that do not exist: /old/timeouts`]);
    expect(linkProblems("No links at all.", site)).toEqual(["the answer has no links to the sources"]);
    expect(linkProblems("No site.", undefined)).toEqual(["the answer has no links to the sources"]);
  });
});
