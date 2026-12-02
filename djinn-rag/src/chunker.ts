import { assertJson, DjinnError, type Json } from '@djinn-ai/core';
import type { Chunker, RagChunk, RagDocument } from './types.js';

export interface TextChunkerOptions {
  /** Maximum characters per chunk (default 1000). */
  chunkSize?: number;
  /** Character overlap between consecutive chunks (default 200). */
  overlap?: number;
}

const SEPARATORS = ['\n\n', '\n', '. ', '! ', '? ', '; ', ', ', ' '];

function validateDocument(document: RagDocument): Record<string, Json> {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new DjinnError('INVALID_DOCUMENT', 'Document must be an object', 400);
  }
  if (typeof document.id !== 'string' || !document.id.trim()) {
    throw new DjinnError('INVALID_DOCUMENT', 'Document id must be a nonempty string', 400);
  }
  if (typeof document.text !== 'string') {
    throw new DjinnError('INVALID_DOCUMENT', 'Document text must be a string', 400);
  }
  const metadata = document.metadata ?? {};
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new DjinnError('INVALID_DOCUMENT', 'Document metadata must be a plain JSON object', 400);
  }
  assertJson(metadata);
  return structuredClone(metadata);
}

/** Boundary-aware character chunker with configurable chunk size and overlap. */
export class TextChunker implements Chunker {
  readonly chunkSize: number;
  readonly overlap: number;

  constructor(options: TextChunkerOptions = {}) {
    const chunkSize = options.chunkSize ?? 1000;
    const overlap = options.overlap ?? 200;
    if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
      throw new DjinnError('INVALID_CHUNKER', 'chunkSize must be a positive integer', 400);
    }
    if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
      throw new DjinnError('INVALID_CHUNKER', 'overlap must be a nonnegative integer smaller than chunkSize', 400);
    }
    this.chunkSize = chunkSize;
    this.overlap = overlap;
  }

  splitText(text: string): string[] {
    const normalized = text.replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    if (normalized.length <= this.chunkSize) return [normalized];

    const pieces: string[] = [];
    let start = 0;

    while (start < normalized.length) {
      let end = Math.min(normalized.length, start + this.chunkSize);
      if (end < normalized.length) {
        const minSplit = start + Math.floor(this.chunkSize * 0.5);
        for (const sep of SEPARATORS) {
          const idx = normalized.lastIndexOf(sep, end);
          if (idx >= minSplit) {
            end = idx + sep.length;
            break;
          }
        }
      }
      const slice = normalized.slice(start, end).trim();
      if (slice) pieces.push(slice);
      if (end >= normalized.length) break;
      const nextStart = end - this.overlap;
      start = nextStart > start ? nextStart : end;
    }

    return pieces;
  }

  chunk(document: RagDocument): RagChunk[] {
    const metadata = validateDocument(document);
    const pieces = this.splitText(document.text);
    return pieces.map((text, index) => ({
      id: `${document.id}#${index}`,
      documentId: document.id,
      index,
      text,
      metadata: structuredClone(metadata),
    }));
  }
}

/** Heading-aware Markdown chunker that preserves heading breadcrumbs in chunk metadata. */
export class MarkdownChunker implements Chunker {
  private readonly inner: TextChunker;

  constructor(options: TextChunkerOptions = {}) {
    this.inner = new TextChunker(options);
  }

  chunk(document: RagDocument): RagChunk[] {
    const baseMetadata = validateDocument(document);
    const lines = document.text.replace(/\r\n/g, '\n').split('\n');
    const sections: { heading: string | null; lines: string[] }[] = [];
    const stack: { level: number; title: string }[] = [];
    let currentLines: string[] = [];
    let currentHeading: string | null = null;
    let inFence = false;

    const flushSection = (): void => {
      const text = currentLines.join('\n').trim();
      if (text) sections.push({ heading: currentHeading, lines: [...currentLines] });
      currentLines = [];
    };

    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        currentLines.push(line);
        continue;
      }
      const match = !inFence ? /^(#{1,6})\s+(.+?)\s*#*$/.exec(line) : null;
      if (match) {
        flushSection();
        const level = match[1]!.length;
        const title = match[2]!.trim();
        while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
        stack.push({ level, title });
        currentHeading = stack.map(entry => entry.title).join(' > ');
        currentLines.push(line);
      } else {
        currentLines.push(line);
      }
    }
    flushSection();

    const chunks: RagChunk[] = [];
    let index = 0;
    for (const section of sections) {
      const sectionText = section.lines.join('\n').trim();
      const pieces = this.inner.splitText(sectionText);
      for (const text of pieces) {
        const metadata: Record<string, Json> = structuredClone(baseMetadata);
        if (section.heading !== null) metadata.heading = section.heading;
        chunks.push({
          id: `${document.id}#${index}`,
          documentId: document.id,
          index,
          text,
          metadata,
        });
        index++;
      }
    }
    return chunks;
  }
}
