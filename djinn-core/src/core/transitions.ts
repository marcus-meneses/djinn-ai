import type { Json, StepResult } from './types.js';
import { DjinnError } from './errors.js';
import { validateSensitiveEscape, type SensitiveEscapeOptions } from './escape.js';

export interface NextOptions {
  /** Target step ID; omit to advance to the next step defined in `flow.steps`. */
  step?: string;
  result?: Json;
  output?: Json;
}

export type WaitOptions =
  | {
      resume: string;
      /** Natural-language guidance telling the router what user input is expected while waiting. */
      instructions: string;
      sensitive?: false;
      result?: Json;
      output?: Json;
    }
  | {
      resume: string;
      /** When true, bypasses the router on the next turn and redacts user input from conversation memory and persisted snapshots. */
      sensitive: true;
      instructions?: string;
      /** Optional declarative escape criteria that suspend sensitive shielding for a turn and route matching input normally. */
      escapeOn?: SensitiveEscapeOptions;
      result?: Json;
      output?: Json;
    };

export interface CompleteOptions {
  result?: Json;
  output?: Json;
}

export interface FailOptions {
  result?: Json;
  output?: Json;
}

export interface DelegateOptions {
  /** Target flow ID; omit to delegate to a step within the current flow. */
  flow?: string;
  /** Target step ID; omit to start at the target flow's `initial` step. */
  step?: string;
  /** Step in the current flow executed automatically once the delegated frame completes. */
  next: string;
  /** Optional input passed to the delegated frame. */
  input?: Json;
  result?: Json;
  output?: Json;
}

/** Transitions to another step in the current flow immediately (or the next step in `flow.steps` when `step` is omitted). */
export function next(options: NextOptions = {}): Extract<StepResult, { type: 'next' }> {
  return {
    type: 'next',
    ...(options.step !== undefined ? { step: options.step } : {}),
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Pauses the current flow and waits for the next user turn at `resume`. */
export function wait(options: WaitOptions): Extract<StepResult, { type: 'wait' }> {
  if (options.sensitive === true) {
    const escapeOn = options.escapeOn !== undefined ? validateSensitiveEscape(options.escapeOn) : undefined;
    return {
      type: 'wait',
      resume: options.resume,
      sensitive: true,
      ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
      ...(escapeOn !== undefined ? { escapeOn } : {}),
      ...(options.result !== undefined ? { result: options.result } : {}),
      ...(options.output !== undefined ? { output: options.output } : {}),
    };
  }
  if ('escapeOn' in options && (options as Record<string, unknown>).escapeOn !== undefined) {
    throw new DjinnError('INVALID_TRANSITION', 'escapeOn is only supported on sensitive wait transitions', 400);
  }
  return {
    type: 'wait',
    resume: options.resume,
    instructions: options.instructions,
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Completes the current flow (returning to any delegated parent frame or finishing the interaction). */
export function complete(options: CompleteOptions = {}): Extract<StepResult, { type: 'complete' }> {
  return {
    type: 'complete',
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Cleanly fails the current flow, compensating previously completed steps via onUndo without locking the session for recovery. */
export function fail(options: FailOptions = {}): Extract<StepResult, { type: 'fail' }> {
  return {
    type: 'fail',
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Suspends the current flow at `next`, runs the target flow/step, and resumes `next` automatically with its result. */
export function delegate(options: DelegateOptions): Extract<StepResult, { type: 'delegate' }> {
  return {
    type: 'delegate',
    next: options.next,
    ...(options.flow !== undefined ? { flow: options.flow } : {}),
    ...(options.step !== undefined ? { step: options.step } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Restarts the active flow from `onReselect` after compensating completed steps. */
export function restart(): { type: 'restart' } {
  return { type: 'restart' };
}
