import type { Json } from './types.js';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'image_url'; url: string }
  | { type: 'file'; mimeType: string; data: string; name?: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isContentPart(value: unknown): value is ContentPart {
  if (!isPlainObject(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'text':
      return typeof value.text === 'string';
    case 'image':
      return typeof value.mimeType === 'string' && value.mimeType.trim().length > 0 && typeof value.data === 'string' && value.data.length > 0;
    case 'image_url':
      return typeof value.url === 'string' && value.url.trim().length > 0;
    case 'file':
      return (
        typeof value.mimeType === 'string' &&
        value.mimeType.trim().length > 0 &&
        typeof value.data === 'string' &&
        value.data.length > 0 &&
        (value.name === undefined || typeof value.name === 'string')
      );
    default:
      return false;
  }
}

export function isContentPartArray(value: unknown): value is ContentPart[] {
  return Array.isArray(value) && value.length > 0 && value.every(isContentPart);
}

export function formatMediaPlaceholder(mimeType: string, base64Data: string, name?: string): string {
  const approxBytes = Math.floor((base64Data.length * 3) / 4);
  const size =
    approxBytes >= 1024 * 1024
      ? `${(approxBytes / (1024 * 1024)).toFixed(1)}MB`
      : approxBytes >= 1024
        ? `${Math.round(approxBytes / 1024)}KB`
        : `${approxBytes}B`;
  return name ? `[${mimeType} ${name} ${size}]` : `[${mimeType} ${size}]`;
}

/**
 * Replaces raw base64 `data` in multimodal `ContentPart` objects (`image` / `file`) with compact placeholders
 * (e.g. `[image/png 142KB]`) for safe storage in `InteractionStore` and text-only routing/intent prompts.
 */
export function sanitizeMediaValue(value: Json): Json {
  if (isContentPartArray(value)) {
    return value.map(part => {
      if (part.type === 'image') {
        return { type: 'text', text: formatMediaPlaceholder(part.mimeType, part.data) };
      }
      if (part.type === 'file') {
        return { type: 'text', text: formatMediaPlaceholder(part.mimeType, part.data, part.name) };
      }
      return part;
    }) as unknown as Json;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeMediaValue);
  }
  if (isPlainObject(value)) {
    if (isContentPart(value)) {
      if (value.type === 'image') {
        return { type: 'text', text: formatMediaPlaceholder(value.mimeType, value.data) };
      }
      if (value.type === 'file') {
        return { type: 'text', text: formatMediaPlaceholder(value.mimeType, value.data, value.name) };
      }
      return value;
    }
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeMediaValue(v as Json);
    }
    return out;
  }
  return value;
}

/** Extracts any `{ type: 'image', mimeType, data }` blocks from a tool result (MCP `content` array or `ContentPart[]`). */
export function extractImageParts(value: unknown): {
  images: Array<{ mimeType: string; data: string }>;
  sanitized: Json;
} {
  const images: Array<{ mimeType: string; data: string }> = [];
  const walk = (node: unknown): Json => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (isPlainObject(node)) {
      if (
        node.type === 'image' &&
        typeof node.mimeType === 'string' &&
        node.mimeType.trim().length > 0 &&
        typeof node.data === 'string' &&
        node.data.length > 0
      ) {
        images.push({ mimeType: node.mimeType, data: node.data });
        return { type: 'text', text: formatMediaPlaceholder(node.mimeType, node.data) };
      }
      const out: Record<string, Json> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v);
      }
      return out;
    }
    return (node ?? null) as Json;
  };
  const sanitized = walk(value);
  return { images, sanitized };
}
