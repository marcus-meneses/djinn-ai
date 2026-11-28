import { AsyncLocalStorage } from 'node:async_hooks';

interface DeadlineScope {
  readonly expiresAt: number;
  readonly controller: AbortController;
}

/** A cooperative interaction budget; never races or abandons application side effects. */
export class InteractionDeadline {
  private readonly scope = new AsyncLocalStorage<DeadlineScope>();

  run<T>(timeoutMs: number | undefined, operation: () => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const expiresAt = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        controller.abort(new DOMException('Interaction deadline expired', 'TimeoutError'));
      }, timeoutMs);
      timer.unref?.();
    }
    return this.scope.run({ expiresAt, controller }, async () => {
      try {
        return await operation();
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
  }

  get remaining(): number {
    const store = this.scope.getStore();
    return Math.max(0, (store?.expiresAt ?? Infinity) - performance.now());
  }

  get expired(): boolean {
    return this.remaining === 0;
  }

  /** Cooperative AbortSignal bound to the active interaction deadline (never aborts when unbounded). */
  get signal(): AbortSignal {
    return this.scope.getStore()?.controller.signal ?? new AbortController().signal;
  }
}
