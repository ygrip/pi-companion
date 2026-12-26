import type { ToolImage } from './protocol.js';

const MAX_IMAGES = 4;
/** Base64 characters: about 7.5 MB of image, and well under the daemon's frame limit together. */
const MAX_ENCODED = 10_000_000;
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function sourceName(args: unknown) {
  if (!args || typeof args !== 'object') return undefined;
  const input = args as Record<string, unknown>;
  const path = input.path ?? input.file_path ?? input.filePath;
  if (typeof path !== 'string') return undefined;
  return path.split(/[\\/]/).filter(Boolean).at(-1);
}

/** Pictures a tool returned to the model, such as a screenshot or an image file it read. */
export function toolImages(toolName: string, args: unknown, result: unknown): ToolImage[] {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const images: ToolImage[] = [];
  let encoded = 0;
  for (const part of content as Array<Record<string, unknown> | undefined>) {
    if (part?.type !== 'image' || typeof part.data !== 'string' || typeof part.mimeType !== 'string') continue;
    const extension = EXTENSIONS[part.mimeType];
    encoded += part.data.length;
    if (!extension || encoded > MAX_ENCODED || images.length === MAX_IMAGES) continue;
    // Pi can convert an image it read, so the name follows the bytes that were sent.
    const base = sourceName(args)?.replace(/\.[a-z0-9]{1,5}$/i, '') ?? `${toolName.split(/[._]/).at(-1)}-image`;
    const number = images.length ? `-${images.length + 1}` : '';
    images.push({ name: `${base}${number}.${extension}`, mime: part.mimeType, data: part.data });
  }
  return images;
}
