import type { Request, Response, RequestHandler } from 'express';
import { DjinnError } from '../core/errors.js';
import type { Interaction, InteractionResult } from '../core/types.js';

/** Structural types keep package consumers independent of @types/express. */
export interface MiddlewareResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): MiddlewareResponse;
  json(body: unknown): unknown;
  readonly writableEnded?: boolean;
}
export interface MiddlewareOptions {
  bodyLimitBytes?: number;
  maxInputLength?: number;
}
export type MiddlewareNext = (error?: unknown) => void;
export type DjinnMiddleware = (
  request: { body?: unknown; on?: (event: string, listener: () => void) => unknown; off?: (event: string, listener: () => void) => unknown },
  response: MiddlewareResponse,
  next?: MiddlewareNext,
) => Promise<void>;

function parserFailure(error: unknown): DjinnError {
  const type = error && typeof error === 'object' && 'type' in error ? error.type : null;
  if (type === 'entity.too.large') return new DjinnError('MESSAGE_TOO_LARGE', 'That message is too large.', 413);
  if (type === 'entity.parse.failed') return new DjinnError('INVALID_JSON', 'The request must contain valid JSON.', 400);
  if (type === 'encoding.unsupported' || type === 'charset.unsupported') return new DjinnError('UNSUPPORTED_ENCODING', 'Unsupported request encoding.', 415);
  if (type === 'request.aborted' || type === 'request.size.invalid') return new DjinnError('INVALID_REQUEST', 'The request body is incomplete.', 400);
  return new DjinnError('BODY_PARSE_FAILED', 'The request body could not be read.');
}

export function createMiddleware(interact: (request: Interaction) => Promise<InteractionResult>, options: MiddlewareOptions = {}): DjinnMiddleware {
  const bodyLimit = options.bodyLimitBytes ?? 32 * 1024;
  const maxInputLength = options.maxInputLength ?? 500;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0 || !Number.isSafeInteger(maxInputLength) || maxInputLength <= 0) {
    throw new DjinnError('INVALID_CONFIGURATION', 'Middleware limits must be positive integers', 400);
  }
  // Express remains optional for core consumers and is loaded only when parsing a request.
  let parser: Promise<RequestHandler> | undefined;
  const getParser = (): Promise<RequestHandler> => parser ??= import('express')
    .then(module => module.default.json({ limit: bodyLimit }))
    .catch(() => { throw new DjinnError('EXPRESS_REQUIRED', 'Install Express to use Djinn HTTP middleware.'); });

  return async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      // Existing application parsers remain supported; never read a consumed stream twice.
      if (req.body === undefined) {
        const parseJson = await getParser();
        await new Promise<void>((resolve, reject) => {
          parseJson(req as Request, res as Response, error => error ? reject(parserFailure(error)) : resolve());
        });
      }
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || !('input' in body) ||
        typeof body.input !== 'string' || !body.input.trim() || body.input.length > maxInputLength) {
        throw new DjinnError('INVALID_REQUEST', `Send a message between 1 and ${maxInputLength} characters.`, 400);
      }
      if ('token' in body && typeof body.token !== 'string') throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401);
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded && !controller.signal.aborted) {
          controller.abort(new DOMException('Client disconnected', 'AbortError'));
        }
      };
      req.on?.('close', onClose);
      let result: InteractionResult;
      try {
        result = await interact({ ...(body as Interaction), signal: controller.signal });
      } finally {
        req.off?.('close', onClose);
      }
      if (res.writableEnded) return;
      if (result.error?.retryAfterMs !== undefined) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.error.retryAfterMs / 1000))));
      res.status(result.error?.statusCode ?? 200).json(result);
    } catch (error) {
      const failure = error instanceof DjinnError ? error : new DjinnError('INTERNAL_ERROR', 'Interaction failed');
      if (next) { next(failure); return; }
      res.status(failure.statusCode).json({ error: { code: failure.code, message: failure.message,
        ...(failure.sessionId ? { sessionId: failure.sessionId } : {}) } });
    }
  };
}
