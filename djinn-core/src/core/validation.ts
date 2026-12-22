import type { FlowSession } from './types.js';
import { DjinnError } from './errors.js';
import { isValidSensitiveEscape } from './escape.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function validateId(id: string): void {
  if (!uuid.test(id)) throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
}

/** Reject lossy JSON coercions (undefined, Dates, NaN, functions, cycles). */
export function assertJson(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) throw new DjinnError('INVALID_DATA', 'Expected acyclic JSON data', 400);
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new DjinnError('INVALID_DATA', 'Expected plain JSON objects', 400);
  seen.add(value);
  for (const item of Object.values(value)) assertJson(item, seen);
  seen.delete(value);
}

export function validateFlowSession(value: unknown, id: string): asserts value is FlowSession {
  const s = value as FlowSession;
  if (!s || s.version !== 1) throw new DjinnError('SCHEMA_VERSION', 'Unsupported session schema; migrate before resuming', 409, id);
  const validFrame = (frame: FlowSession['active']): boolean => !!frame && typeof frame === 'object' &&
    typeof frame.id === 'string' && typeof frame.flow === 'string' &&
    (frame.position === null || typeof frame.position === 'string') &&
    ['active', 'suspended', 'completed', 'terminated'].includes(frame.status) &&
    (frame.interruptedBy === undefined || (Array.isArray(frame.interruptedBy) && frame.interruptedBy.every(item => typeof item === 'string'))) &&
    (frame.delegated === undefined || typeof frame.delegated === 'boolean') &&
    Array.isArray(frame.history) && frame.history.every(r =>
      r && typeof r === 'object' && typeof r.id === 'string' && typeof r.step === 'string' && 'input' in r && 'result' in r &&
      ['running', 'completed', 'failed', 'retry', 'aborted'].includes(r.status) &&
      ['pending', 'running', 'completed', 'failed'].includes(r.undo) &&
      (r.transition === null || validOutcome(r.transition)));
  if (s.id !== id || !s.state || Array.isArray(s.state) || typeof s.state !== 'object' ||
    !['idle', 'processing', 'waiting', 'completed', 'failed', 'compensation_failed', 'recovery_required'].includes(s.status) ||
    ![null, 'selection', 'execution', 'compensation'].includes(s.phase) ||
    !(s.active === null || validFrame(s.active)) || !Array.isArray(s.suspended) || !s.suspended.every(validFrame) ||
    !Array.isArray(s.archive) || !s.archive.every(validFrame) ||
    !('input' in s) || !('output' in s) || !(s.error === null || typeof s.error === 'string') ||
    !Number.isSafeInteger(s.generation) || s.generation < 0 ||
    !(s.conversation === undefined || (Array.isArray(s.conversation) && s.conversation.every(message =>
      message && typeof message === 'object' && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string'))) ||
    !(s.lastInteraction === undefined || (s.lastInteraction &&
      ['executed', 'no_match', 'clarification_required', 'selection_failed', 'aborted'].includes(s.lastInteraction.outcome) &&
      (s.lastInteraction.outcome === 'selection_failed'
        ? s.lastInteraction.error && typeof s.lastInteraction.error.code === 'string' &&
          typeof s.lastInteraction.error.message === 'string' && typeof s.lastInteraction.error.retryable === 'boolean' &&
          (s.lastInteraction.error.retryAfterMs === undefined || (Number.isSafeInteger(s.lastInteraction.error.retryAfterMs) && s.lastInteraction.error.retryAfterMs >= 0)) &&
          Number.isInteger(s.lastInteraction.error.statusCode) && s.lastInteraction.error.statusCode >= 400 && s.lastInteraction.error.statusCode <= 599
        : s.lastInteraction.error === null))) ||
    !(s.pending === null || (typeof s.pending?.flow === 'string' && ['suspend', 'compensate'].includes(s.pending.mode))) ||
    !(s.token === null || (typeof s.token?.hash === 'string' && /^[a-f0-9]{64}$/.test(s.token.hash) &&
      Number.isFinite(s.token.expiresAt) && s.token.generation === s.generation))) {
    throw new DjinnError('CORRUPT_SESSION', 'Malformed session snapshot', 409, id);
  }
  assertJson(s);
}

export function validOutcome(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return r.type === 'complete' ||
    r.type === 'fail' ||
    (r.type === 'next' && (r.step === undefined || typeof r.step === 'string')) ||
    (r.type === 'wait' &&
      typeof r.resume === 'string' &&
      (r.instructions === undefined || typeof r.instructions === 'string') &&
      (r.sensitive === undefined || typeof r.sensitive === 'boolean') &&
      (r.escapeOn === undefined || (r.sensitive === true && isValidSensitiveEscape(r.escapeOn)))) ||
    (r.type === 'delegate' &&
      typeof r.next === 'string' &&
      (r.flow === undefined || typeof r.flow === 'string') &&
      (r.step === undefined || typeof r.step === 'string'));
}
