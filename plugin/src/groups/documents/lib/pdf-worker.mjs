// Renders PDF pages to PNG files. Run as its own Node process on purpose: PDF.js only renders
// correctly when unpdf is loaded as real ESM, and a plugin bundle (or tsx) loads it as CommonJS,
// where the buffer transfer fails with "Cannot transfer object of unsupported type".
//
// Usage: node pdf-worker.mjs render <pdf file> <output dir> <range|""> <scale> <maxPages>
//        node pdf-worker.mjs extract <pdf file> <range|"">
// Prints one line of JSON: {ok, ...result} or {ok:false, error}.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, file, ...rest] = process.argv.slice(2);

// Node exits by itself once the line is written and PDF.js is idle. Calling process.exit here cut off
// long output on macOS and Linux, where a pipe is written asynchronously, and on Windows it crashed
// Node while the image decoders' WebAssembly was still being compiled. The timer is a fallback for
// something left open; unref'd, it does not itself keep the process alive.
const finish = result => process.stdout.write(`${JSON.stringify(result)}\n`, () => setTimeout(() => process.exit(0), 5000).unref());

function parsePageRange(text, totalPages) {
  if (!text || !text.trim()) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const pages = new Set();
  for (const part of text.split(",").map(p => p.trim()).filter(Boolean)) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
    if (!match) throw new Error(`"${part}" is not a page or page range (use e.g. "1-3,7").`);
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end < start) throw new Error(`Page range "${part}" is not valid.`);
    for (let page = start; page <= Math.min(end, totalPages); page++) pages.add(page);
  }
  if (pages.size === 0) throw new Error(`No pages selected: the document has ${totalPages} pages.`);
  return [...pages].sort((a, b) => a - b);
}

async function readBytes() {
  const buffer = await readFile(file);
  const bytes = new Uint8Array(buffer.byteLength);
  bytes.set(buffer);
  return bytes;
}

/**
 * unpdf's own PDF.js build leaves out the WebAssembly decoders for fax (CCITT), JBIG2 and JPEG 2000
 * images, so scanned pages came out blank. The full pdfjs-dist has them. PDF.js reads these folders
 * with fs.readFile in Node, so they are plain paths, not file: URLs, and must end in "/".
 */
const pdfjsFolder = name => fileURLToPath(new URL(`./${name}/`, import.meta.resolve("pdfjs-dist/package.json"))).replaceAll("\\", "/");

try {
  const unpdf = await import("unpdf");
  finish(mode === "extract" ? await extract(unpdf) : await render(unpdf));
} catch (error) {
  finish({ ok: false, error: String(error?.message ?? error) });
}

// Text needs no image decoders, so this keeps to unpdf's own build, which loads much faster.
async function extract({ getDocumentProxy, extractText }) {
  const [range] = rest;
  const document = await getDocumentProxy(await readBytes());
  const { text, totalPages } = await extractText(document, { mergePages: false });
  const selected = parsePageRange(range, totalPages);
  const pages = selected.map(page => ({ page, text: (text[page - 1] ?? "").trim() }));
  const characters = pages.reduce((sum, p) => sum + p.text.length, 0);
  return { ok: true, totalPages, pages, looksScanned: characters < 50 * pages.length };
}

async function render(unpdf) {
  const [outputDirectory, range, scaleText, maxPagesText] = rest;
  const canvasImport = () => import("@napi-rs/canvas");
  await unpdf.definePDFJSModule(() => import("pdfjs-dist/legacy/build/pdf.mjs"));
  const document = await unpdf.getDocumentProxy(await readBytes(), {
    CanvasFactory: await unpdf.createIsomorphicCanvasFactory(canvasImport),
    wasmUrl: pdfjsFolder("wasm"),
    iccUrl: pdfjsFolder("iccs"),
    standardFontDataUrl: pdfjsFolder("standard_fonts"),
    cMapUrl: pdfjsFolder("cmaps"),
  });
  const totalPages = document.numPages;
  const selected = parsePageRange(range, totalPages);
  const maxPages = Number(maxPagesText);
  if (selected.length > maxPages) {
    throw new Error(`That is ${selected.length} pages; at most ${maxPages} can be rendered at a time. Use pages to select fewer.`);
  }

  await mkdir(outputDirectory, { recursive: true });
  const rendered = [];
  for (const page of selected) {
    // The open document, not the bytes: unpdf would open the bytes again without the options above.
    const image = await unpdf.renderPageAsImage(document, page, { scale: Number(scaleText) || 2, canvasImport });
    const target = join(outputDirectory, `page-${String(page).padStart(3, "0")}.png`);
    await writeFile(target, Buffer.from(image));
    rendered.push({ page, file: target });
  }
  return { ok: true, totalPages, rendered };
}
