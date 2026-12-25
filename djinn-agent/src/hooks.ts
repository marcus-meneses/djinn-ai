import { assertJson, DjinnError, type Json } from '@djinn-ai/core';
import { Toolbox, type ToolCallResult } from '@djinn-ai/models';
import type { AgentHistoryEntry } from './agent.js';

export const DEFAULT_STREAM_WINDOW_CHARS = 120;
const MAX_STREAM_WINDOW_CHARS = 16384;

export interface AgentPreModelContext {
  readonly turn: number;
  readonly instructions: string;
  readonly input: Json;
  readonly toolbox: Toolbox;
  readonly history: readonly AgentHistoryEntry[];
  readonly sessionId?: string;
}

export type AgentPreModelResult =
  | void
  | undefined
  | { readonly allow: false; readonly reason: string }
  | {
      readonly allow?: true;
      readonly instructions?: string;
      readonly input?: Json;
      readonly toolbox?: Toolbox;
    };

export interface AgentPreToolUseContext {
  readonly turn: number;
  readonly tool: string;
  readonly args: Record<string, Json>;
  readonly callId?: string;
  readonly sessionId?: string;
}

export type AgentPreToolUseResult =
  | void
  | undefined
  | { readonly allow: false; readonly reason: string }
  | { readonly allow?: true; readonly args?: Record<string, Json> };

export interface AgentPostToolUseContext {
  readonly turn: number;
  readonly tool: string;
  readonly args: Record<string, Json>;
  readonly result: ToolCallResult;
  readonly callId?: string;
  readonly sessionId?: string;
}

export interface AgentPostModelContext {
  /** Text under review: the buffered window chunk when `done` is false, or the full answer when `done` is true. */
  readonly content: string;
  /** Current buffered window chunk when `streaming` is true. */
  readonly chunk?: string;
  /** Accumulated answer text up to and including the current chunk when `streaming` is true. */
  readonly contentSoFar?: string;
  /** True on the final output pass (and always true when not streaming); false for intermediate streaming windows. */
  readonly done: boolean;
  /** True when a `text.delta` listener is attached to the run; false otherwise. */
  readonly streaming: boolean;
  readonly turn: number;
  readonly sessionId?: string;
}

export type AgentPostModelResult =
  | void
  | undefined
  | { readonly allow: false; readonly reason: string }
  | { readonly allow?: true; readonly content?: string };

export interface AgentHooks {
  /** Invoked before each `model.act()` call to inspect, deny, redact input/instructions, or narrow the turn toolbox. */
  preModel?: (ctx: AgentPreModelContext) => AgentPreModelResult | Promise<AgentPreModelResult>;
  /** Invoked before each `toolbox.call()` to inspect, deny (`TOOL_BLOCKED`), or override execution args without leaking into history. */
  preToolUse?: (ctx: AgentPreToolUseContext) => AgentPreToolUseResult | Promise<AgentPreToolUseResult>;
  /** Invoked after each `toolbox.call()` to inspect, redact, or transform the `ToolCallResult` before it enters history or the next model turn. */
  postToolUse?: (ctx: AgentPostToolUseContext) => ToolCallResult | void | Promise<ToolCallResult | void>;
  /**
   * Unified output hook before returning/persisting assistant answers:
   * - Non-streaming: invoked once with `{ content, done: true, streaming: false }`.
   * - Streaming (`text.delta` listener attached): buffers tokens into a sliding window (sentence boundary or `streamWindowChars`)
   *   and invokes `postModel` before emitting each `text.delta`, followed by a final `done: true` check.
   */
  postModel?: (ctx: AgentPostModelContext) => AgentPostModelResult | Promise<AgentPostModelResult>;
  /** Character threshold for flushing a streaming `postModel` window when no sentence boundary is encountered (default 120). */
  streamWindowChars?: number;
}

export interface ResolvedAgentHooks {
  readonly preModel: AgentHooks['preModel'];
  readonly preToolUse: AgentHooks['preToolUse'];
  readonly postToolUse: AgentHooks['postToolUse'];
  readonly postModel: AgentHooks['postModel'];
  readonly streamWindowChars: number;
}

export function validateAgentHooks(hooks: Partial<AgentHooks>, errorCode: 'INVALID_AGENT' | 'INVALID_AGENT_RUN'): void {
  if (hooks.preModel !== undefined && typeof hooks.preModel !== 'function') {
    throw new DjinnError(errorCode, 'Agent preModel hook must be a function', 400);
  }
  if (hooks.preToolUse !== undefined && typeof hooks.preToolUse !== 'function') {
    throw new DjinnError(errorCode, 'Agent preToolUse hook must be a function', 400);
  }
  if (hooks.postToolUse !== undefined && typeof hooks.postToolUse !== 'function') {
    throw new DjinnError(errorCode, 'Agent postToolUse hook must be a function', 400);
  }
  if (hooks.postModel !== undefined && typeof hooks.postModel !== 'function') {
    throw new DjinnError(errorCode, 'Agent postModel hook must be a function', 400);
  }
  if (hooks.streamWindowChars !== undefined) {
    if (
      typeof hooks.streamWindowChars !== 'number' ||
      !Number.isInteger(hooks.streamWindowChars) ||
      hooks.streamWindowChars < 1 ||
      hooks.streamWindowChars > MAX_STREAM_WINDOW_CHARS
    ) {
      throw new DjinnError(errorCode, `Agent streamWindowChars must be an integer between 1 and ${MAX_STREAM_WINDOW_CHARS}`, 400);
    }
  }
}

export function resolveAgentHooks(base: Partial<AgentHooks>, override?: Partial<AgentHooks>): ResolvedAgentHooks {
  return {
    preModel: override?.preModel ?? base.preModel,
    preToolUse: override?.preToolUse ?? base.preToolUse,
    postToolUse: override?.postToolUse ?? base.postToolUse,
    postModel: override?.postModel ?? base.postModel,
    streamWindowChars: override?.streamWindowChars ?? base.streamWindowChars ?? DEFAULT_STREAM_WINDOW_CHARS,
  };
}

export function validateToolArgsOverride(args: unknown): Record<string, Json> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new DjinnError('INVALID_HOOK_RESULT', 'preToolUse args override must be a plain JSON object', 400);
  }
  assertJson(args);
  return structuredClone(args as Record<string, Json>);
}

export function validateToolResultOverride(result: unknown): ToolCallResult {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new DjinnError('INVALID_HOOK_RESULT', 'postToolUse must return a ToolCallResult object or void', 400);
  }
  const candidate = result as Record<string, unknown>;
  if (typeof candidate.ok !== 'boolean') {
    throw new DjinnError('INVALID_HOOK_RESULT', 'postToolUse ToolCallResult must include boolean ok', 400);
  }
  if (candidate.ok) {
    assertJson(candidate.value);
    return { ok: true, value: structuredClone(candidate.value as Json) };
  }
  if (!candidate.problem || typeof candidate.problem !== 'object' || Array.isArray(candidate.problem)) {
    throw new DjinnError('INVALID_HOOK_RESULT', 'postToolUse error ToolCallResult must include problem', 400);
  }
  return structuredClone(result as ToolCallResult);
}

/**
 * Finds the end index of the first flushable window in `buffer`:
 * either right after a sentence/line boundary (`[.!?]\s+` or `\n`) or at `windowChars`.
 * Returns `0` when the buffer should keep accumulating.
 */
function findWindowSplitIndex(buffer: string, windowChars: number): number {
  const match = /([.!?]\s+|\n)/.exec(buffer);
  if (match && match.index !== undefined) {
    const end = match.index + match[0].length;
    if (end <= windowChars) return end;
  }
  if (buffer.length >= windowChars) {
    return windowChars;
  }
  return 0;
}

/**
 * Serialized sliding-window stream gate for Mode 3 (streaming + `postModel`).
 * Buffers incoming synchronous `onDelta` chunks, flushes windows asynchronously through `postModel`
 * in strict FIFO order before emitting `text.delta`, and performs a final `done: true` pass.
 */
export class PostModelStreamGate {
  private readonly hook: NonNullable<AgentHooks['postModel']>;
  private readonly windowChars: number;
  private readonly turn: number;
  private readonly sessionId: string | undefined;
  private readonly emitDelta: (text: string) => void;

  private pending = '';
  private emittedSoFar = '';
  private emittedChunks = 0;
  private receivedAnyDelta = false;
  private blockedReason: string | null = null;
  private hookError: unknown = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: {
    hook: NonNullable<AgentHooks['postModel']>;
    windowChars: number;
    turn: number;
    sessionId?: string;
    emitDelta: (text: string) => void;
  }) {
    this.hook = options.hook;
    this.windowChars = options.windowChars;
    this.turn = options.turn;
    this.sessionId = options.sessionId;
    this.emitDelta = options.emitDelta;
  }

  push(text: string): void {
    this.receivedAnyDelta = true;
    if (!text) return;
    this.pending += text;
    let split = findWindowSplitIndex(this.pending, this.windowChars);
    while (split > 0) {
      const chunk = this.pending.slice(0, split);
      this.pending = this.pending.slice(split);
      this.enqueueChunk(chunk);
      split = findWindowSplitIndex(this.pending, this.windowChars);
    }
  }

  private enqueueChunk(chunk: string): void {
    this.queue = this.queue.then(async () => {
      if (this.blockedReason !== null || this.hookError !== null) return;
      try {
        const res = await this.hook({
          content: chunk,
          chunk,
          contentSoFar: this.emittedSoFar + chunk,
          done: false,
          streaming: true,
          turn: this.turn,
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        });
        if (res && res.allow === false) {
          this.blockedReason = res.reason;
          return;
        }
        const approved = res && typeof res.content === 'string' ? res.content : chunk;
        this.emittedSoFar += approved;
        this.emittedChunks += 1;
        if (approved) this.emitDelta(approved);
      } catch (error) {
        this.hookError = error;
      }
    });
  }

  async finalize(fullModelContent: string): Promise<{ allow: true; content: string } | { allow: false; reason: string }> {
    await this.queue;
    if (this.hookError !== null) throw this.hookError;
    if (this.blockedReason !== null) {
      return { allow: false, reason: this.blockedReason };
    }

    if (!this.receivedAnyDelta) {
      this.pending = fullModelContent;
    }

    // If nothing has been emitted yet, run a single final `done: true` pass and emit once approved.
    if (this.emittedChunks === 0) {
      const candidate = this.pending;
      this.pending = '';
      const res = await this.hook({
        content: candidate,
        chunk: candidate,
        contentSoFar: candidate,
        done: true,
        streaming: true,
        turn: this.turn,
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      });
      if (res && res.allow === false) {
        return { allow: false, reason: res.reason };
      }
      const approved = res && typeof res.content === 'string' ? res.content : candidate;
      this.emittedSoFar = approved;
      if (approved) this.emitDelta(approved);
      return { allow: true, content: approved };
    }

    // Flush any remaining trailing buffer through `postModel` before the final whole-output check.
    if (this.pending.length > 0) {
      const trailing = this.pending;
      this.pending = '';
      const res = await this.hook({
        content: trailing,
        chunk: trailing,
        contentSoFar: this.emittedSoFar + trailing,
        done: false,
        streaming: true,
        turn: this.turn,
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      });
      if (res && res.allow === false) {
        return { allow: false, reason: res.reason };
      }
      const approved = res && typeof res.content === 'string' ? res.content : trailing;
      this.emittedSoFar += approved;
      this.emittedChunks += 1;
      if (approved) this.emitDelta(approved);
    }

    // Final whole-output audit pass (`done: true`).
    const finalRes = await this.hook({
      content: this.emittedSoFar,
      contentSoFar: this.emittedSoFar,
      done: true,
      streaming: true,
      turn: this.turn,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    });
    if (finalRes && finalRes.allow === false) {
      return { allow: false, reason: finalRes.reason };
    }
    const finalContent = finalRes && typeof finalRes.content === 'string' ? finalRes.content : this.emittedSoFar;
    return { allow: true, content: finalContent };
  }
}
