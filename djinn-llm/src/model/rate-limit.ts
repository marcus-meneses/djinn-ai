import type { ModelRateLimit } from '../types.js';
import { DjinnError } from '@djinn-ai/core';

type Budget = {
  intervalMs: number;
  maxConcurrent: number;
  cooldownMs: number;
  active: number;
  lastStart: number | null;
  nextStart: number;
  cooldownUntil: number;
};

/** Per-instance rate limiter: reserve synchronously, or report the next opportunity. */
export class ModelRateLimiter {
  private readonly budget: Budget;

  constructor(options: ModelRateLimit = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_MODEL', 'Invalid model rate-limit settings', 400);
    }
    const requests = options.requestsPerMinute ?? 10;
    const concurrent = options.maxConcurrent ?? 1;
    const cooldown = options.cooldownMs ?? 60_000;
    if (![requests, concurrent, cooldown].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new DjinnError('INVALID_MODEL', 'Model rate limits must be positive integers', 400);
    }
    this.budget = {
      intervalMs: Math.ceil(60_000 / requests),
      maxConcurrent: concurrent,
      cooldownMs: cooldown,
      active: 0,
      lastStart: null,
      nextStart: 0,
      cooldownUntil: 0,
    };
  }

  acquire(): { release: () => void } | { reason: 'provider_cooldown' | 'concurrency_limit' | 'request_rate'; retryAfterMs: number } {
    const now = performance.now();
    if (this.budget.cooldownUntil > now) {
      return { reason: 'provider_cooldown', retryAfterMs: Math.ceil(this.budget.cooldownUntil - now) };
    }
    if (this.budget.active >= this.budget.maxConcurrent) {
      return { reason: 'concurrency_limit', retryAfterMs: Math.max(25, Math.ceil(this.budget.nextStart - now)) };
    }
    if (this.budget.nextStart > now) {
      return { reason: 'request_rate', retryAfterMs: Math.ceil(this.budget.nextStart - now) };
    }
    this.budget.active += 1;
    this.budget.lastStart = now;
    this.budget.nextStart = now + this.budget.intervalMs;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.budget.active = Math.max(0, this.budget.active - 1);
      },
    };
  }

  cooldown(retryAfterHeader: string | null): number {
    const parsed = parseRetryAfter(retryAfterHeader);
    const waitMs = Math.max(1_000, Math.min(parsed ?? this.budget.cooldownMs, 3_600_000));
    this.budget.cooldownUntil = Math.max(this.budget.cooldownUntil, performance.now() + waitMs);
    return waitMs;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}
