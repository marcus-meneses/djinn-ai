import { AsyncLocalStorage } from 'node:async_hooks';
import { DjinnError } from './errors.js';

const MAX_TIMEOUT_MS = 2_147_483_647;
const EMPTY_LOCALS: RunLocals = Object.freeze({});
const NEVER_ABORT = new AbortController().signal;

export type RunLocals = Readonly<Record<string, unknown>>;

export interface RunScopeState {
  readonly signal: AbortSignal;
  readonly expiresAt: number;
  readonly locals: RunLocals;
  readonly maxInputBytes?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
}

export interface RunScopeOptions {
  /** Optional caller-supplied AbortSignal. */
  signal?: AbortSignal | undefined;
  /** Optional timeout in milliseconds (1..2_147_483_647). */
  timeoutMs?: number | undefined;
  /** Optional transient per-call caller locals (shallow-frozen; never serialized, logged, or sent to models). */
  locals?: Record<string, unknown> | undefined;
  /** Optional pre-flight max UTF-8 request body size in bytes for LlmModel calls (1..2_147_483_647). */
  maxInputBytes?: number | undefined;
  /** Optional native provider output token cap for LlmModel calls (1..2_147_483_647). */
  maxOutputTokens?: number | undefined;
  /** Whether to inherit the enclosing scope's AbortSignal and expiresAt (default true; pass false during compensation). */
  inheritSignal?: boolean | undefined;
  /** Whether to inherit the enclosing scope's locals via shallow merge (default true). */
  inheritLocals?: boolean | undefined;
}

export interface ActiveScopeMeta {
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal | undefined;
  readonly expiresAt: number;
  readonly locals: RunLocals;
}

const scopeStorage = new AsyncLocalStorage<RunScopeState>();

export function validatePositiveInt(value: unknown, errorCode = 'INVALID_CONFIGURATION', label = 'value'): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new DjinnError(errorCode, `${label} must be a positive integer between 1 and ${MAX_TIMEOUT_MS}`, 400);
  }
  return value;
}

export function validateTimeoutMs(value: unknown, errorCode = 'INVALID_CONFIGURATION', label = 'timeoutMs'): number | undefined {
  return validatePositiveInt(value, errorCode, label);
}

export function validateLocals(value: unknown, errorCode = 'INVALID_REQUEST'): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError(errorCode, 'locals must be a plain object', 400);
  }
  return value as Record<string, unknown>;
}

export function runWithScope<T>(
  options: RunScopeOptions,
  operation: (meta: ActiveScopeMeta) => T,
): T {
  const parent = scopeStorage.getStore();
  const inheritSignal = options.inheritSignal ?? true;
  const inheritLocals = options.inheritLocals ?? true;

  const timeoutMs = validateTimeoutMs(options.timeoutMs, 'INVALID_REQUEST');
  const incomingLocals = validateLocals(options.locals, 'INVALID_REQUEST');
  const incomingMaxInputBytes = validatePositiveInt(options.maxInputBytes, 'INVALID_REQUEST', 'maxInputBytes');
  const incomingMaxOutputTokens = validatePositiveInt(options.maxOutputTokens, 'INVALID_REQUEST', 'maxOutputTokens');

  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new DjinnError('INVALID_REQUEST', 'signal must be an AbortSignal', 400);
  }

  let expiresAt = inheritSignal && parent ? parent.expiresAt : Infinity;
  let timeoutController: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (timeoutMs !== undefined) {
    expiresAt = Math.min(expiresAt, performance.now() + timeoutMs);
    timeoutController = new AbortController();
    timer = setTimeout(() => {
      timeoutController!.abort(new DOMException('Operation deadline expired', 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
  }

  const signals: AbortSignal[] = [];
  if (inheritSignal && parent && parent.signal !== NEVER_ABORT) {
    signals.push(parent.signal);
  }
  if (options.signal) {
    signals.push(options.signal);
  }
  if (timeoutController) {
    signals.push(timeoutController.signal);
  }

  const signal =
    signals.length === 0
      ? NEVER_ABORT
      : signals.length === 1
        ? signals[0]!
        : AbortSignal.any(signals);

  const baseLocals = inheritLocals && parent ? parent.locals : EMPTY_LOCALS;
  const locals = incomingLocals
    ? Object.freeze({ ...baseLocals, ...incomingLocals })
    : baseLocals;

  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const meta: ActiveScopeMeta = {
    signal,
    timeoutSignal: timeoutController?.signal,
    expiresAt,
    locals,
  };

  const maxInputBytes = incomingMaxInputBytes ?? parent?.maxInputBytes;
  const maxOutputTokens = incomingMaxOutputTokens ?? parent?.maxOutputTokens;

  return scopeStorage.run({ signal, expiresAt, locals, maxInputBytes, maxOutputTokens }, () => {
    try {
      const result = operation(meta);
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
        return (result as unknown as Promise<unknown>).finally(cleanup) as T;
      }
      cleanup();
      return result;
    } catch (error) {
      cleanup();
      throw error;
    }
  });
}

/** Returns the active shared RunScope state, or undefined when outside any scope. */
export function getRunScope(): RunScopeState | undefined {
  return scopeStorage.getStore();
}

/** Returns the active cooperative AbortSignal from the enclosing RunScope (or a never-aborting signal). */
export function getSignal(): AbortSignal {
  return scopeStorage.getStore()?.signal ?? NEVER_ABORT;
}

/** Returns the active frozen transient caller locals (or frozen `{}` outside any RunScope). */
export function getLocals(): RunLocals {
  return scopeStorage.getStore()?.locals ?? EMPTY_LOCALS;
}

/** Returns remaining milliseconds before the active RunScope expires (Infinity when unbounded). */
export function getRemainingMs(): number {
  const store = scopeStorage.getStore();
  return Math.max(0, (store?.expiresAt ?? Infinity) - performance.now());
}

/** Returns the active RunScope maxInputBytes override, or undefined when unset. */
export function getMaxInputBytes(): number | undefined {
  return scopeStorage.getStore()?.maxInputBytes;
}

/** Returns the active RunScope maxOutputTokens override, or undefined when unset. */
export function getMaxOutputTokens(): number | undefined {
  return scopeStorage.getStore()?.maxOutputTokens;
}

/** Combines the active RunScope signal with any explicit caller signal and optional timeoutMs. */
export function combineSignals(
  explicitSignal?: AbortSignal,
  timeoutMs?: number,
): { signal: AbortSignal; timeoutSignal: AbortSignal | undefined; cleanup: () => void } {
  const scopeSignal = getSignal();
  const signals: AbortSignal[] = [];
  if (scopeSignal !== NEVER_ABORT) signals.push(scopeSignal);
  if (explicitSignal && explicitSignal !== scopeSignal) signals.push(explicitSignal);

  let timeoutController: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined) {
    timeoutController = new AbortController();
    timer = setTimeout(() => {
      timeoutController!.abort(new DOMException('Operation timed out', 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
    signals.push(timeoutController.signal);
  }

  const signal =
    signals.length === 0
      ? NEVER_ABORT
      : signals.length === 1
        ? signals[0]!
        : AbortSignal.any(signals);

  return {
    signal,
    timeoutSignal: timeoutController?.signal,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
