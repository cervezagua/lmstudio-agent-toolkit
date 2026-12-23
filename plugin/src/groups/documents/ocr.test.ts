import { createCanvas, loadImage } from "@napi-rs/canvas";
import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordAttachments, setUserFilesDirectory } from "../../shared/attachments";
import { listCheckpoints, startTurn } from "../../shared/checkpoints";
import { writeMode } from "../../shared/mode";
import { callTool, fakeController } from "../../shared/testing/fake-controller";
import { extractPdfText, parsePageRange, renderPdfPages, workerCandidates } from "./lib/pdf";
import { DEFAULT_OCR_PROMPT, ocrImageFile, pickVisionModel } from "./lib/vision";
import { ToolError } from "../../shared/errors";
import { toolsProvider } from "./toolsProvider";

/** A small multi-page PDF with real text, built here so the tests need no fixtures. */
function makePdf(pageTexts: string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const contentIds: number[] = [];
  // 1 = catalog, 2 = pages, then per page: page object + content stream, then the font.
  let nextId = 3;
  for (let i = 0; i < pageTexts.length; i++) {
    pageIds.push(nextId++);
    contentIds.push(nextId++);
  }
  const fontId = nextId;

  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageTexts.length} >>`;
  pageTexts.forEach((pageText, index) => {
    const stream = `BT /F1 14 Tf 40 150 Td (${pageText}) Tj ET`;
    objects[pageIds[index] - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contentIds[index]} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`;
    objects[contentIds[index] - 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontId - 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/**
 * A one-page scan: a 16x16 fax-compressed (CCITT Group 4) image, white with a black bar down
 * columns 4-11, filling a 160x160 page.
 */
function makeFaxPdf(): Buffer {
  // Row 1: horizontal mode, 4 white, 8 black, then white to the edge. Each later row repeats the
  // one above ("111"), and two end-of-line codes close the image.
  const bits = `${"001" + "1011" + "000101" + "1"}${"111".repeat(15)}${"000000000001".repeat(2)}`;
  const image = Buffer.from((bits.match(/.{1,8}/g) ?? []).map(byte => parseInt(byte.padEnd(8, "0"), 2)));
  const draw = "160 0 0 160 0 0 cm /Im0 Do";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 160] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 16 /Rows 16 >> /Length ${image.length} >>\nstream\n${image.toString("latin1")}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

let root: string;
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ocr-root-"));
  work = await mkdtemp(join(tmpdir(), "ocr-work-"));
  await writeFile(join(root, "doc.pdf"), makePdf(["Invoice number 42", "Total due 99 EUR", "Thank you"]));
});

afterEach(async () => {
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
  await rm(root, options).catch(() => {});
  await rm(work, options).catch(() => {});
});

describe("page ranges", () => {
  it("parses ranges, lists and single pages", () => {
    expect(parsePageRange(undefined, 3)).toEqual([1, 2, 3]);
    expect(parsePageRange("1-2,3", 5)).toEqual([1, 2, 3]);
    expect(parsePageRange("2", 5)).toEqual([2]);
    expect(parsePageRange("1-99", 3)).toEqual([1, 2, 3]); // clamped to the document
  });

  it("rejects nonsense", () => {
    expect(() => parsePageRange("abc", 3)).toThrow(ToolError);
    expect(() => parsePageRange("5-2", 9)).toThrow(/not valid/);
    expect(() => parsePageRange("9", 3)).toThrow(/No pages selected/);
  });
});

describe("PDF reading", () => {
  it("extracts the text layer per page and flags scanned documents", async () => {
    const result = await extractPdfText(join(root, "doc.pdf"));
    expect(result.totalPages).toBe(3);
    expect(result.pages[0].text).toContain("Invoice number 42");
    expect(result.pages[2].text).toContain("Thank you");
    expect(result.looksScanned).toBe(true); // very little text per page in this tiny fixture

    const onlyPage2 = await extractPdfText(join(root, "doc.pdf"), "2");
    expect(onlyPage2.pages.map(p => p.page)).toEqual([2]);
    expect(onlyPage2.pages[0].text).toContain("Total due");
  });

  it("renders pages to PNG files and enforces the page limit", async () => {
    const { totalPages, rendered } = await renderPdfPages(join(root, "doc.pdf"), join(work, "pages"), { range: "1-2", scale: 1, maxPages: 5 });
    expect(totalPages).toBe(3);
    expect(rendered.map(r => r.page)).toEqual([1, 2]);
    for (const page of rendered) {
      const png = await readFile(page.file);
      expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); // PNG magic
      expect(png.length).toBeGreaterThan(500);
    }
    await expect(renderPdfPages(join(root, "doc.pdf"), join(work, "x"), { maxPages: 2 })).rejects.toThrow(/at most 2/);
  }, 60000);

  it("renders a scanned page's fax-compressed image, not a blank page", async () => {
    const file = join(root, "scan.pdf");
    await writeFile(file, makeFaxPdf());
    const { rendered } = await renderPdfPages(file, work, { scale: 1, maxPages: 1 });
    const page = await loadImage(await readFile(rendered[0].file));
    const context = createCanvas(page.width, page.height).getContext("2d");
    context.drawImage(page, 0, 0);
    const redAt = (x: number) => context.getImageData(x, 80, 1, 1).data[0];
    expect(redAt(80)).toBeLessThan(50); // the black bar
    expect(redAt(10)).toBeGreaterThan(200); // the paper beside it

    // Exiting while the decoder was still compiling crashed Node on Windows, after the page was written.
    const worker = workerCandidates(join(__dirname, "lib"))[0];
    const run = spawnSync(process.execPath, [worker, "render", file, work, "", "1", "1"], { encoding: "utf-8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  }, 60000);

  it("returns all of a long document's text, not just what fits in a pipe's buffer", async () => {
    // About 150 KB of text: the worker used to exit before a pipe had taken it all (macOS, Linux).
    // Ten short lines a page, because text that runs off this small page is not part of its text.
    const pages = Array.from({ length: 400 }, (_, page) =>
      Array.from({ length: 10 }, (_, line) => `p${page + 1} l${line} lorem ipsum dolor sit amet`).join(") Tj 0 -14 Td ("),
    );
    await writeFile(join(root, "long.pdf"), makePdf(pages));
    const result = await extractPdfText(join(root, "long.pdf"));
    expect(result.totalPages).toBe(400);
    expect(result.pages).toHaveLength(400);
    expect(result.pages[399].text).toContain("p400 l9 lorem ipsum");
    expect(result.pages.reduce((sum, page) => sum + page.text.length, 0)).toBeGreaterThan(100_000);
  }, 60000);
});

describe("finding the PDF worker", () => {
  // Tests run from source, where the worker sits next to pdf.ts. LM Studio runs a bundle from
  // <plugin>/.lmstudio/, and from there the worker was looked for in a folder that no longer exists.
  const pluginFolder = join(__dirname, "..", "..", "..");

  it("is found from the folder LM Studio runs the bundle in", () => {
    expect(existsSync(join(pluginFolder, "manifest.json"))).toBe(true);
    expect(workerCandidates(join(pluginFolder, ".lmstudio")).some(existsSync)).toBe(true);
  });

  it("is found when running from source", () => {
    expect(workerCandidates(join(__dirname, "lib")).some(existsSync)).toBe(true);
  });
});

describe("vision helpers", () => {
  const fakeClient = (loaded: any[], downloaded: any[] = []) =>
    ({
      llm: {
        listLoaded: async () => loaded,
        model: async (key: string) => {
          if (key === "broken") throw new Error("could not load");
          return { key };
        },
      },
      system: { listDownloadedModels: async () => downloaded },
      files: { prepareImage: async (path: string) => ({ path }) },
    }) as any;

  it("prefers the configured model and otherwise the first loaded vision model", async () => {
    const client = fakeClient([
      { getModelInfo: async () => ({ vision: false }), key: "text-only" },
      { getModelInfo: async () => ({ vision: true }), key: "sees" },
    ]);
    expect(await pickVisionModel(client, "chosen")).toMatchObject({ key: "chosen" });
    expect(await pickVisionModel(client, "")).toMatchObject({ key: "sees" });
    await expect(pickVisionModel(client, "broken")).rejects.toThrow(/Could not load the vision model/);
  });

  it("names downloadable vision models when none is loaded", async () => {
    const client = fakeClient([{ getModelInfo: async () => ({ vision: false }) }], [{ vision: true, modelKey: "qwen/qwen3.8-27b" }]);
    await expect(pickVisionModel(client, "")).rejects.toThrow(/No vision model is loaded.*qwen\/qwen3.8-27b/s);

    const none = fakeClient([], []);
    await expect(pickVisionModel(none, "")).rejects.toThrow(/No vision-capable model is available/);
  });

  it("sends the image with the OCR prompt and returns the transcription", async () => {
    const seen: any = {};
    const model = {
      respond: async (messages: any[], opts: any) => {
        seen.messages = messages;
        seen.opts = opts;
        return { content: "<think>hm</think>Invoice 42", nonReasoningContent: "Invoice 42" };
      },
    } as any;
    const result = await ocrImageFile(fakeClient([]), model, "page.png", DEFAULT_OCR_PROMPT);
    expect(result).toBe("Invoice 42"); // reasoning stripped
    expect(seen.messages[0].images).toEqual([{ path: "page.png" }]);
    expect(seen.messages[0].content).toContain("Transcribe everything");
    expect(seen.opts.maxTokens).toBe(4096); // a vision model that loops still stops
  });
});

describe("ocr-tools toolsProvider", () => {
  const config = (overrides: Record<string, unknown> = {}) => ({
    projectFolder: root,
    visionModel: "",
    renderScale: 1,
    maxPages: 10,
    maxOutputChars: 20000,
    enableFiles: false,
    enableCheckpoints: false,
    ...overrides,
  });

  const provider = (overrides: Record<string, unknown> = {}) =>
    toolsProvider(fakeController({ config: config(overrides), workingDirectory: work }));

  it("registers its tools", async () => {
    expect((await provider()).map(t => t.name)).toEqual(["read_document_text", "ocr_document", "view_image", "pdf_to_images", "write_document"]);
  });

  it("reads a PDF's text layer and warns that it looks scanned", async () => {
    const tools = await provider();
    const output = await callTool(tools, "read_document_text", { path: "doc.pdf" });
    expect(output).toContain("doc.pdf (3 pages)");
    expect(output).toContain("Invoice number 42");
    expect(output).toContain("it is probably scanned");
  });

  describe("a file the user attached in this chat", () => {
    // Attachments live in LM Studio's own folder, outside the project. The preprocessor lists the
    // chat's attachments; only those can be opened, by the name they were attached under.
    let store: string;
    beforeEach(async () => {
      store = await mkdtemp(join(tmpdir(), "ocr-user-files-"));
      await writeFile(join(store, "1792647278075 - 72.pdf"), makePdf(["Attached invoice 77"]));
      await writeFile(join(store, "1792647278075 - 73.pdf"), makePdf(["Someone else's file"]));
      await recordAttachments(work, [{ name: "main.pdf", path: join(store, "1792647278075 - 72.pdf"), image: false }]);
      setUserFilesDirectory(store); // stands in for LM Studio's own folder
    });
    afterEach(async () => {
      setUserFilesDirectory(null);
      await rm(store, { recursive: true, force: true }).catch(() => {});
    });

    it("is read by the name it was attached under, or the name LM Studio stored it as", async () => {
      const tools = await provider();
      const output = await callTool(tools, "read_document_text", { path: "main.pdf" });
      expect(output).toMatch(/^main\.pdf \(1 pages\)/); // shown by its name, not by where it is kept
      expect(output).toContain("Attached invoice 77");
      expect(await callTool(tools, "read_document_text", { path: "1792647278075 - 72.pdf" })).toContain("Attached invoice 77");
    });

    it("prefers a file in the project folder with the same name", async () => {
      await writeFile(join(root, "main.pdf"), makePdf(["Project copy of main.pdf"]));
      expect(await callTool(await provider(), "read_document_text", { path: "main.pdf" })).toContain("Project copy of main.pdf");
    });

    it("is the only thing outside the project that can be reached", async () => {
      const tools = await provider();
      expect(await callTool(tools, "read_document_text", { path: "1792647278075 - 73.pdf" })).toMatch(
        /^Error: "1792647278075 - 73\.pdf" is not a file in the project folder, nor a file attached in this chat\./,
      );
      expect(await callTool(tools, "read_document_text", { path: join(store, "1792647278075 - 73.pdf") })).toMatch(/^Error: .*outside the allowed root/);
    });
  });

  it("renders pages to files inside the root", async () => {
    const tools = await provider();
    const output = await callTool(tools, "pdf_to_images", { path: "doc.pdf", pages: "1" });
    expect(output).toMatch(/Rendered 1 of 3 pages/);
    expect(output).toContain("page 1: ocr-pages/page-001.png");
    expect((await readFile(join(root, "ocr-pages", "page-001.png"))).length).toBeGreaterThan(500);
  }, 60000);

  it("renders pages only where a tool may write, and is withheld while planning", async () => {
    // With no Project Folder of its own the chat's folder is the root, and the toolkit's state is in it.
    await writeFile(join(work, "doc.pdf"), makePdf(["Page one"]));
    const tools = await toolsProvider(fakeController({ config: config({ projectFolder: work }), workingDirectory: work }));
    expect(await callTool(tools, "pdf_to_images", { path: "doc.pdf", output_directory: ".agent-toolkit" })).toMatch(
      /^Error: .* is managed by the toolkit and cannot be changed by a tool/,
    );
    expect(existsSync(join(work, ".agent-toolkit", "page-001.png"))).toBe(false);

    // Planning counts only while Plan Mode, and the Memory group that offers it, are on.
    await writeMode(work, { planning: true });
    expect((await provider({ enableMemory: true, enablePlanMode: true })).map(tool => tool.name)).not.toContain("pdf_to_images");
  });

  it("records the pages it writes for /rewind: a new one can be removed, a replaced one is not kept", async () => {
    const tools = await provider({ enableFiles: true, enableCheckpoints: true });
    await startTurn(work, "render it");
    await callTool(tools, "pdf_to_images", { path: "doc.pdf", pages: "1" });
    await startTurn(work, "again");
    await callTool(tools, "pdf_to_images", { path: "doc.pdf", pages: "1-2" });
    const [first, second] = await listCheckpoints(work);
    // By name: the root may be spelled differently once resolved (an 8.3 short name on Windows).
    const names = (paths: string[]) => paths.map(path => basename(path));
    expect(names(first.files.map(f => f.path))).toEqual(["page-001.png"]);
    expect(first.files[0].previous).toBeNull();
    expect(names(second.files.map(f => f.path))).toEqual(["page-002.png"]);
    expect(names(second.skipped)).toEqual(["page-001.png"]);
  }, 60000);

  it("refuses files outside the root and unsupported types", async () => {
    const tools = await provider();
    expect(await callTool(tools, "read_document_text", { path: "../outside.pdf" })).toMatch(/^Error: .*outside the allowed root/);
    await writeFile(join(root, "notes.txt"), "hello");
    expect(await callTool(tools, "ocr_document", { path: "notes.txt" })).toMatch(/^Error: .*neither a PDF nor a supported image/);
  });
});
