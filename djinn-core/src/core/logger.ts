import type { LogEntry } from './types.js';

export type LogHandler = (entry: LogEntry) => void | Promise<void>;

/** Base logger contract for Djinn runtimes. Subclass to route structured logs to any sink. */
export abstract class Logger {
  abstract write(entry: LogEntry): void | Promise<void>;
}

/** Silent logger that discards all entries. */
export class NoopLogger extends Logger {
  write(): void {}
}

/** Writes structured JSON log entries to stdout/stderr. */
export class ConsoleLogger extends Logger {
  write(entry: LogEntry): void {
    const line = JSON.stringify(entry);
    if (entry.level === 'error') console.error(line);
    else if (entry.level === 'warn') console.warn(line);
    else console.log(line);
  }
}

export type LoggerInput = Logger | LogHandler;

export function toLogHandler(logger?: LoggerInput): LogHandler | undefined {
  if (!logger) return undefined;
  if (typeof logger === 'function') return logger;
  return entry => logger.write(entry);
}
