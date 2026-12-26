import type { Request, Response, RequestHandler } from 'express';
import { isContentPartArray } from '../core/content.js';
import { DjinnError } from '../core/errors.js';
import type { StreamEvent, StreamHandler } from '../core/stream.js';
import type { Interaction, InteractionResult, Json } from '../core/types.js';

/** Structural types keep package consumers independent of @types/express. */
export interface MiddlewareResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): MiddlewareResponse;
  json(body: unknown): unknown;
  write?(chunk: string): unknown;
  end?(chunk?: string): unknown;
  flushHeaders?(): unknown;
  readonly headersSent?: boolean;
  readonly writableEnded?: boolean;
}
export interface MiddlewareOptions {
  bodyLimitBytes?: number;
  maxInputLength?: number;
}
export type MiddlewareNext = (error?: unknown) => void;
export type MiddlewareRequest = {
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
};
export type DjinnMiddleware = (
  request: MiddlewareRequest,
  response: MiddlewareResponse,
  next?: MiddlewareNext,
) => Promise<void>;

export function wantsSse(headers?: Record<string, string | string[] | undefined>): boolean {
  if (!headers) return false;
  const raw = headers.accept ?? headers.Accept;
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  return typeof value === 'string' && value.toLowerCase().includes('text/event-stream');
}

export function beginSseResponse(res: MiddlewareResponse): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
}

export function writeSseFrame(res: MiddlewareResponse, event: string, data: unknown): void {
  if (res.writableEnded || typeof res.write !== 'function') return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parserFailure(error: unknown): DjinnError {
  const type = error && typeof error === 'object' && 'type' in error ? error.type : null;
  if (type === 'entity.too.large') return new DjinnError('MESSAGE_TOO_LARGE', 'That message is too large.', 413);
  if (type === 'entity.parse.failed') return new DjinnError('INVALID_JSON', 'The request must contain valid JSON.', 400);
  if (type === 'encoding.unsupported' || type === 'charset.unsupported') return new DjinnError('UNSUPPORTED_ENCODING', 'Unsupported request encoding.', 415);
  if (type === 'request.aborted' || type === 'request.size.invalid') return new DjinnError('INVALID_REQUEST', 'The request body is incomplete.', 400);
  return new DjinnError('BODY_PARSE_FAILED', 'The request body could not be read.');
}

async function readNodeJsonBody(req: MiddlewareRequest, limitBytes: number): Promise<unknown> {
  if (req.body !== undefined) return req.body;
  const expressMod = await import('express').catch(() => null);
  if (expressMod) {
    const parseJson = expressMod.default.json({ limit: limitBytes }) as RequestHandler;
    await new Promise<void>((resolve, reject) => {
      parseJson(req as Request, {} as Response, error => (error ? reject(parserFailure(error)) : resolve()));
    });
    return req.body;
  }
  throw new DjinnError('EXPRESS_REQUIRED', 'Install Express or parse req.body before calling Djinn HTTP middleware.');
}

export function createMiddleware(interact: (request: Interaction) => Promise<InteractionResult>, options: MiddlewareOptions = {}): DjinnMiddleware {
  const bodyLimit = options.bodyLimitBytes ?? 32 * 1024;
  const maxInputLength = options.maxInputLength ?? 500;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0 || !Number.isSafeInteger(maxInputLength) || maxInputLength <= 0) {
    throw new DjinnError('INVALID_CONFIGURATION', 'Middleware limits must be positive integers', 400);
  }

  return async (req, res, next) => {
    const sse = wantsSse(req.headers) && typeof res.write === 'function' && typeof res.end === 'function';
    if (!sse) res.setHeader('Cache-Control', 'no-store');
    try {
      const body = await readNodeJsonBody(req, bodyLimit);
      if (!body || typeof body !== 'object' || Array.isArray(body) || !('input' in body)) {
        throw new DjinnError('INVALID_REQUEST', `Send a message between 1 and ${maxInputLength} characters.`, 400);
      }
      const rawInput = (body as Record<string, unknown>).input;
      if (typeof rawInput === 'string') {
        if (!rawInput.trim() || rawInput.length > maxInputLength) {
          throw new DjinnError('INVALID_REQUEST', `Send a message between 1 and ${maxInputLength} characters.`, 400);
        }
      } else if (!isContentPartArray(rawInput)) {
        throw new DjinnError('INVALID_REQUEST', `Send a message between 1 and ${maxInputLength} characters.`, 400);
      }
      if ('token' in body && typeof (body as Record<string, unknown>).token !== 'string') {
        throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401);
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded && !controller.signal.aborted) {
          controller.abort(new DOMException('Client disconnected', 'AbortError'));
        }
      };
      req.on?.('close', onClose);
      if (sse) beginSseResponse(res);
      const onEvent: StreamHandler | undefined = sse
        ? (event: StreamEvent) => writeSseFrame(res, event.type, event)
        : undefined;
      let result: InteractionResult;
      try {
        result = await interact({
          ...(body as Interaction),
          signal: controller.signal,
          ...(onEvent ? { onEvent } : {}),
        });
      } finally {
        req.off?.('close', onClose);
      }
      if (res.writableEnded) return;
      if (sse) {
        writeSseFrame(res, 'result', result);
        res.end?.();
        return;
      }
      if (result.error?.retryAfterMs !== undefined) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.error.retryAfterMs / 1000))));
      res.status(result.error?.statusCode ?? 200).json(result);
    } catch (error) {
      const failure = error instanceof DjinnError ? error : new DjinnError('INTERNAL_ERROR', 'Interaction failed');
      const errBody = {
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.sessionId ? { sessionId: failure.sessionId } : {}),
        },
      };
      if (sse && res.headersSent && !res.writableEnded) {
        writeSseFrame(res, 'error', errBody);
        res.end?.();
        return;
      }
      if (next) { next(failure); return; }
      res.status(failure.statusCode).json(errBody);
    }
  };
}

export interface AgentMiddlewareRunInput {
  input: Json;
  sessionId?: string;
  signal: AbortSignal;
  onEvent?: StreamHandler;
}

/**
 * Shared HTTP JSON + SSE middleware factory for `StatefulAgent.middleware()` and `AgentManager.middleware()`.
 * Streams `EventStream` frames + a final `result` frame when `Accept: text/event-stream` is sent.
 */
export function createAgentMiddleware<TResult>(
  run: (request: AgentMiddlewareRunInput) => Promise<TResult>,
  options: MiddlewareOptions = {},
): DjinnMiddleware {
  const bodyLimit = options.bodyLimitBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0) {
    throw new DjinnError('INVALID_CONFIGURATION', 'Middleware limits must be positive integers', 400);
  }

  return async (req, res, next) => {
    const sse = wantsSse(req.headers) && typeof res.write === 'function' && typeof res.end === 'function';
    if (!sse) res.setHeader('Cache-Control', 'no-store');
    try {
      const body = await readNodeJsonBody(req, bodyLimit);
      if (!body || typeof body !== 'object' || Array.isArray(body) || !('input' in body)) {
        throw new DjinnError('INVALID_REQUEST', 'Request body must include an input field.', 400);
      }
      const rec = body as Record<string, unknown>;
      if (rec.sessionId !== undefined && typeof rec.sessionId !== 'string') {
        throw new DjinnError('INVALID_SESSION_ID', 'Invalid sessionId', 400);
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded && !controller.signal.aborted) {
          controller.abort(new DOMException('Client disconnected', 'AbortError'));
        }
      };
      req.on?.('close', onClose);
      if (sse) beginSseResponse(res);
      const onEvent: StreamHandler | undefined = sse
        ? (event: StreamEvent) => writeSseFrame(res, event.type, event)
        : undefined;
      let result: TResult;
      try {
        result = await run({
          input: rec.input as Json,
          ...(typeof rec.sessionId === 'string' ? { sessionId: rec.sessionId } : {}),
          signal: controller.signal,
          ...(onEvent ? { onEvent } : {}),
        });
      } finally {
        req.off?.('close', onClose);
      }
      if (res.writableEnded) return;
      if (sse) {
        writeSseFrame(res, 'result', result);
        res.end?.();
        return;
      }
      res.status(200).json(result);
    } catch (error) {
      const failure = error instanceof DjinnError ? error : new DjinnError('INTERNAL_ERROR', 'Agent request failed');
      const errBody = { error: { code: failure.code, message: failure.message } };
      if (sse && res.headersSent && !res.writableEnded) {
        writeSseFrame(res, 'error', errBody);
        res.end?.();
        return;
      }
      if (next) { next(failure); return; }
      res.status(failure.statusCode).json(errBody);
    }
  };
}
