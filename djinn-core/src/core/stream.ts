import { AsyncLocalStorage } from 'node:async_hooks';
import type { Json, StepResult } from './types.js';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  latencyMs: number;
}

export type StreamEvent =
  | { type: 'flow.selected'; flow: string | null; decision: 'flow' | 'continue' | 'no_match' | 'clarify' }
  | { type: 'step.start'; flow: string; step: string; executionId: string }
  | { type: 'step.end'; flow: string; step: string; executionId: string; transition: StepResult['type'] }
  | { type: 'delegate.start'; fromFlow: string; toFlow: string; toStep: string; nextStep: string }
  | { type: 'delegate.end'; flow: string; step: string | null; fromFlow: string }
  | { type: 'rollback.start'; flow: string; reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' | 'aborted' }
  | { type: 'rollback.end'; flow: string; reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' | 'aborted' }
  | { type: 'text.delta'; text: string }
  | {
      type: 'model.usage';
      model: string;
      operation: 'respond' | 'act' | 'select' | 'intent' | 'eval' | 'rate';
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      cachedTokens?: number;
      latencyMs: number;
    }
  | { type: 'agent.turn.start'; turn: number }
  | { type: 'agent.tool.start'; turn: number; tool: string; args: Record<string, Json>; callId?: string }
  | { type: 'agent.tool.end'; turn: number; tool: string; ok: boolean; durationMs: number; callId?: string }
  | { type: 'agent.turn.end'; turn: number }
  | { type: 'agent.handoff'; from: string; to: string; handoffs: number; sessionId?: string }
  | { type: 'agent.sortie.start'; sortieId: string; from: string; agent: string; detached: boolean }
  | { type: 'agent.sortie.end'; sortieId: string; from: string; agent: string; detached: boolean; ok: boolean; durationMs: number }
  | {
      type: 'agent.context.compacted';
      sessionId?: string;
      turn: number;
      previousEntries: number;
      compactedEntries: number;
    }
  | { type: 'custom'; name: string; data: Json };

export type StreamEventType = StreamEvent['type'];
export type StreamEventByType<K extends StreamEventType> = Extract<StreamEvent, { type: K }>;
export type StreamHandler = (event: StreamEvent) => void;

/** Out-of-band event registry and per-call sink; never alters execution, persistence, or token rotation. */
export class EventStream {
  private readonly listeners = new Map<StreamEventType | '*', Set<StreamHandler>>();
  private readonly scope = new AsyncLocalStorage<StreamHandler>();

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    const fn = handler as StreamHandler;
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(fn);
    return () => {
      bucket.delete(fn);
      if (bucket.size === 0) this.listeners.delete(type);
    };
  }

  run<T>(handler: StreamHandler | undefined, operation: () => Promise<T>): Promise<T> {
    if (!handler) return operation();
    return this.scope.run(handler, operation);
  }

  get active(): boolean {
    return this.listeners.size > 0 || this.scope.getStore() !== undefined;
  }

  get hasTextListener(): boolean {
    return (
      this.listeners.has('text.delta') ||
      this.listeners.has('*') ||
      this.scope.getStore() !== undefined
    );
  }

  emit(event: StreamEvent): void {
    const typed = this.listeners.get(event.type);
    if (typed) {
      for (const listener of [...typed]) {
        try {
          listener(event);
        } catch {
          /* Stream listeners must never alter execution, persistence, or token rotation. */
        }
      }
    }
    const wildcard = this.listeners.get('*');
    if (wildcard) {
      for (const listener of [...wildcard]) {
        try {
          listener(event);
        } catch {
          /* Stream listeners must never alter execution, persistence, or token rotation. */
        }
      }
    }
    const scoped = this.scope.getStore();
    if (scoped) {
      try {
        scoped(event);
      } catch {
        /* Stream listeners must never alter execution, persistence, or token rotation. */
      }
    }
  }
}
