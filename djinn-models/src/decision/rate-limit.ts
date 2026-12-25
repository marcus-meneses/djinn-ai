import { DjinnError } from '@djinn-ai/core';
import type { DecisionRateLimit } from '../types.js';

export type DecisionPermit = { release: () => void };
export type DecisionRateLimitResult =
  | DecisionPermit
  | { retryAfterMs: number; reason: 'concurrency' | 'rpm' | 'provider_cooldown' };

const positiveInt = (value: unknown, name: string, max: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new DjinnError('INVALID_MODEL', `Decision rateLimit.${name} must be a positive integer up to ${max}`, 400);
  }
  return value;
};

const nonNegativeInt = (value: unknown, name: string, max: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new DjinnError('INVALID_MODEL', `Decision rateLimit.${name} must be a non-negative integer up to ${max}`, 400);
  }
  return value;
};

export function parseRetryAfterMs(header: string | null, fallbackMs?: number): number | undefined {
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
    const at = Date.parse(trimmed);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  return fallbackMs;
}

/** Lightweight per-instance rate limiter and provider cooldown tracker for DecisionModel. */
export class DecisionRateLimiter {
  private readonly intervalMs: number;
  private readonly maxConcurrent: number;
  private readonly cooldownMs: number;
  readonly maxWaitMs: number;
  private inFlight = 0;
  private nextAllowedAt = 0;
  private cooldownUntil = 0;

  constructor(options: DecisionRateLimit) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_MODEL', 'Decision rateLimit must be an object or false', 400);
    }
    const rpm = options.requestsPerMinute === undefined ? 60 : positiveInt(options.requestsPerMinute, 'requestsPerMinute', 60_000);
    this.intervalMs = Math.ceil(60_000 / rpm);
    this.maxConcurrent = options.maxConcurrent === undefined ? 4 : positiveInt(options.maxConcurrent, 'maxConcurrent', 100);
    this.cooldownMs = options.cooldownMs === undefined ? 60_000 : positiveInt(options.cooldownMs, 'cooldownMs', 3_600_000);
    this.maxWaitMs = options.maxWaitMs === undefined ? 0 : nonNegativeInt(options.maxWaitMs, 'maxWaitMs', 300_000);
  }

  acquire(): DecisionRateLimitResult {
    const now = performance.now();
    if (now < this.cooldownUntil) {
      return { retryAfterMs: Math.max(1, Math.ceil(this.cooldownUntil - now)), reason: 'provider_cooldown' };
    }
    if (this.inFlight >= this.maxConcurrent) {
      return { retryAfterMs: Math.min(250, this.intervalMs), reason: 'concurrency' };
    }
    if (now < this.nextAllowedAt) {
      return { retryAfterMs: Math.max(1, Math.ceil(this.nextAllowedAt - now)), reason: 'rpm' };
    }
    this.inFlight += 1;
    this.nextAllowedAt = now + this.intervalMs;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
      },
    };
  }

  cooldown(retryAfterHeader: string | null): number {
    const ms = Math.max(1, parseRetryAfterMs(retryAfterHeader, this.cooldownMs) ?? this.cooldownMs);
    this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + ms);
    return ms;
  }
}
