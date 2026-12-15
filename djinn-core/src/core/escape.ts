import { DjinnError } from './errors.js';
import type { Json } from './types.js';

/**
 * Declarative, JSON-serializable escape criteria for `Step.wait({ sensitive: true })`.
 * When user input matches any keyword (case-insensitive exact trimmed match) or regex
 * pattern (case-insensitive `RegExp`), sensitive shielding is suspended for that turn
 * and the input is routed normally through `RuntimeAdapter.select`.
 */
export interface SensitiveEscapeOptions {
  readonly keywords?: readonly string[];
  readonly patterns?: readonly string[];
}

export function isValidSensitiveEscape(value: unknown): value is SensitiveEscapeOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.keywords !== undefined) {
    if (!Array.isArray(candidate.keywords)) return false;
    for (const kw of candidate.keywords) {
      if (typeof kw !== 'string' || !kw.trim()) return false;
    }
  }
  if (candidate.patterns !== undefined) {
    if (!Array.isArray(candidate.patterns)) return false;
    for (const pattern of candidate.patterns) {
      if (typeof pattern !== 'string' || !pattern.trim()) return false;
      try {
        new RegExp(pattern, 'i');
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function validateSensitiveEscape(value: unknown): SensitiveEscapeOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('INVALID_TRANSITION', 'escapeOn must be a plain object', 400);
  }
  const candidate = value as Record<string, unknown>;
  let keywords: string[] | undefined;
  let patterns: string[] | undefined;

  if (candidate.keywords !== undefined) {
    if (!Array.isArray(candidate.keywords)) {
      throw new DjinnError('INVALID_TRANSITION', 'escapeOn.keywords must be an array of non-empty strings', 400);
    }
    keywords = [];
    for (const kw of candidate.keywords) {
      if (typeof kw !== 'string' || !kw.trim()) {
        throw new DjinnError('INVALID_TRANSITION', 'escapeOn.keywords entries must be non-empty strings', 400);
      }
      keywords.push(kw);
    }
  }

  if (candidate.patterns !== undefined) {
    if (!Array.isArray(candidate.patterns)) {
      throw new DjinnError('INVALID_TRANSITION', 'escapeOn.patterns must be an array of non-empty regex strings', 400);
    }
    patterns = [];
    for (const pattern of candidate.patterns) {
      if (typeof pattern !== 'string' || !pattern.trim()) {
        throw new DjinnError('INVALID_TRANSITION', 'escapeOn.patterns entries must be non-empty strings', 400);
      }
      try {
        new RegExp(pattern, 'i');
      } catch (error) {
        const message = error instanceof Error ? error.message : 'invalid regex';
        throw new DjinnError('INVALID_TRANSITION', `Invalid escapeOn.patterns regex "${pattern}": ${message}`, 400);
      }
      patterns.push(pattern);
    }
  }

  return {
    ...(keywords !== undefined ? { keywords } : {}),
    ...(patterns !== undefined ? { patterns } : {}),
  };
}

export function matchesSensitiveEscape(input: Json, escapeOn?: SensitiveEscapeOptions): boolean {
  if (!escapeOn || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (!trimmed) return false;

  if (escapeOn.keywords) {
    const lower = trimmed.toLowerCase();
    for (const kw of escapeOn.keywords) {
      if (kw.trim().toLowerCase() === lower) return true;
    }
  }

  if (escapeOn.patterns) {
    for (const pattern of escapeOn.patterns) {
      try {
        if (new RegExp(pattern, 'i').test(trimmed)) return true;
      } catch {
        // Invalid patterns are rejected up front; ignore defensively here.
      }
    }
  }

  return false;
}
