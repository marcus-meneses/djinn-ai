import type { Json, SubStepContext } from './types.js';

/** Parent-owned work: no flow transitions, independent checkpoint, or compensation. */
export abstract class SubStep<
  Input extends Json = Json,
  Result extends Json = Json,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
> {
  abstract readonly instructions: string;
  abstract run(context: SubStepContext<Input, SubStepExtras>): Result | Promise<Result>;
}
