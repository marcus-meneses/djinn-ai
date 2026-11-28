import { AsyncLocalStorage } from 'node:async_hooks';
import type { Json, LogLevel } from './types.js';
import { toLogHandler, type LogHandler, type LoggerInput } from './logger.js';

/** Context follows asynchronous calls without mixing concurrent sessions. */
export class Diagnostics {
  private readonly context = new AsyncLocalStorage<Record<string, Json>>();
  private readonly sink: LogHandler | undefined;

  constructor(logger?: LoggerInput, private readonly secrets: readonly string[] = []) {
    this.sink = toLogHandler(logger);
  }

  run<T>(context: Record<string, Json>, operation: () => T): T {
    return this.context.run({ ...this.context.getStore(), ...context }, operation);
  }

  emit(level: LogLevel, event: string, data: Record<string, Json> = {}): void {
    if (!this.sink) return;
    try {
      let safe = JSON.stringify({ ...this.context.getStore(), ...data });
      for (const secret of this.secrets) {
        if (secret) safe = safe.replaceAll(JSON.stringify(secret).slice(1, -1), '[redacted]');
      }
      const result = this.sink({ timestamp: new Date().toISOString(), level, event, data: JSON.parse(safe) as Record<string, Json> });
      if (result) void Promise.resolve(result).catch(() => {});
    } catch { /* Diagnostics must never alter execution, persistence, or token rotation. */ }
  }
}
