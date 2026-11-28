import { Ajv, type ValidateFunction } from 'ajv';
import { assertJson, DjinnError as SybilError, type Json } from '@djinn-ai/core';
import type { ResponseSchema } from '../types.js';

// Contract validation is synchronous and never coerces or repairs model data.
const ajv = new Ajv({ strict: true, addUsedSchema: false });
type Contract<T> = { validate: ValidateFunction<T>; json: string };
const validators = new WeakMap<object, Contract<unknown>>();

/** Compile trusted application contracts before any model operation starts. */
export function responseContract<T extends Json>(schema: ResponseSchema<T> | Record<string, Json>): Contract<T> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new SybilError('INVALID_RESPONSE_SCHEMA', 'Provide a JSON response schema', 400);
  }
  const cached = validators.get(schema);
  if (cached) return cached as Contract<T>;
  try {
    assertJson(schema);
    const snapshot = structuredClone(schema);
    const validate = ajv.compile<T>(snapshot);
    if ('$async' in validate && validate.$async) throw new Error('Async contracts are unsupported');
    const contract = { validate, json: JSON.stringify(snapshot) };
    validators.set(schema, contract);
    return contract;
  } catch {
    throw new SybilError('INVALID_RESPONSE_SCHEMA', 'Provide a valid synchronous response schema', 400);
  }
}
