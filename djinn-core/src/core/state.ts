import { DjinnError } from './errors.js';
import type { Json } from './types.js';
import { assertJson } from './validation.js';

export type StateData = Record<string, Json>;
export type StateSchemaRecord<T> = { [K in keyof T]: Json };

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const own = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

function validateStateData(value: unknown): StateData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('INVALID_DATA', 'State must be a plain JSON object', 400);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new DjinnError('INVALID_DATA', 'State must be a plain JSON object', 400);
  }
  assertJson(value);
  const copy: StateData = {};
  for (const [key, entry] of Object.entries(value as StateData)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new DjinnError('INVALID_DATA', `Forbidden state key "${key}"`, 400);
    }
    copy[key] = structuredClone(entry);
  }
  return copy;
}

/** Dynamic, JSON-only session state container with optional compile-time schema typing, defensive cloning, and scope guards. */
export class State<Schema extends StateSchemaRecord<Schema> = StateData> {
  private data: StateData;
  private readonly assertActive: (() => void) | undefined;

  constructor(initial: NoInfer<Partial<Schema>> = {}, assertActive?: () => void) {
    this.data = validateStateData(initial);
    this.assertActive = assertActive;
  }

  get<T extends Json = never, K extends keyof Schema & string = keyof Schema & string>(
    key: K,
  ): ([T] extends [never] ? Schema[K] : T) | undefined {
    if (typeof key !== 'string' || !own(this.data, key)) return undefined;
    return structuredClone(this.data[key]) as ([T] extends [never] ? Schema[K] : T);
  }

  set<K extends keyof Schema & string>(key: K, value: Schema[K]): this {
    this.assertActive?.();
    if (typeof key !== 'string' || !key || FORBIDDEN_KEYS.has(key)) {
      throw new DjinnError('INVALID_DATA', 'State key must be a valid nonempty string', 400);
    }
    assertJson(value);
    this.data[key] = structuredClone(value);
    return this;
  }

  has<K extends keyof Schema & string>(key: K): boolean {
    return typeof key === 'string' && own(this.data, key);
  }

  keys(): (keyof Schema & string)[] {
    return Object.keys(this.data) as (keyof Schema & string)[];
  }

  delete<K extends keyof Schema & string>(key: K): boolean {
    this.assertActive?.();
    if (typeof key !== 'string' || !own(this.data, key)) return false;
    delete this.data[key];
    return true;
  }

  clear(): this {
    this.assertActive?.();
    this.data = {};
    return this;
  }

  replace(next: Partial<Schema>): this {
    this.assertActive?.();
    this.data = validateStateData(next);
    return this;
  }

  toJSON(): StateData {
    return structuredClone(this.data);
  }
}
