import type { Json, StepResult } from './types.js';

export interface NextOptions {
  step: string;
  result?: Json;
  output?: Json;
}

export interface WaitOptions {
  resume: string;
  /** Natural-language guidance telling the router what user input is expected while waiting. */
  instructions: string;
  result?: Json;
  output?: Json;
}

export interface CompleteOptions {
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

/** Transitions to another step in the current flow immediately. */
export function next(options: NextOptions): Extract<StepResult, { type: 'next' }> {
  return {
    type: 'next',
    step: options.step,
    ...(options.result !== undefined ? { result: options.result } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
  };
}

/** Pauses the current flow and waits for the next user turn at `resume`. */
export function wait(options: WaitOptions): Extract<StepResult, { type: 'wait' }> {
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
