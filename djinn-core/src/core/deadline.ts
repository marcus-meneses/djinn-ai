import { getRemainingMs, getSignal, runWithScope } from './scope.js';

/** A cooperative interaction budget backed by the shared RunScope; never races or abandons application side effects. */
export class InteractionDeadline {
  run<T>(timeoutMs: number | undefined, operation: () => Promise<T>): Promise<T> {
    return runWithScope({ timeoutMs }, () => operation());
  }

  get remaining(): number {
    return getRemainingMs();
  }

  get expired(): boolean {
    return getRemainingMs() === 0;
  }

  /** Cooperative AbortSignal bound to the active interaction scope (never aborts when unbounded). */
  get signal(): AbortSignal {
    return getSignal();
  }
}
