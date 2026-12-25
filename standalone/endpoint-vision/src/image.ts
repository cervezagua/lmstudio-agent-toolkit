import { readFile, stat } from "fs/promises";
import { basename, extname } from "path";
import { ToolError } from "./shared/errors";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export const IMAGE_EXTENSIONS = Object.keys(MIME_BY_EXTENSION);

export function imageMimeType(file: string): string | null {
  return MIME_BY_EXTENSION[extname(file).toLowerCase()] ?? null;
}

/** An image file as a data: URL, the form OpenAI-compatible servers take inline. */
export async function imageDataUrl(file: string): Promise<string> {
  const mime = imageMimeType(file);
  // ToolError, so look_at_image hands these back to the model as "Error: ..." to act on.
  if (!mime) throw new ToolError(`${basename(file)} is not a supported image (${IMAGE_EXTENSIONS.join(", ")}).`);
  const { size } = await stat(file);
  if (size > MAX_IMAGE_BYTES) throw new ToolError(`${basename(file)} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
  if (size === 0) throw new ToolError(`${basename(file)} is empty.`);
  return `data:${mime};base64,${(await readFile(file)).toString("base64")}`;
}
