import { DjinnError } from './errors.js';
import type { Json } from './types.js';
import { assertJson } from './validation.js';

export type StateData = Record<string, Json>;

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

/** Dynamic, JSON-only session state container with defensive cloning and optional scope guards. */
export class State {
  private data: StateData;
  private readonly assertActive: (() => void) | undefined;

  constructor(initial: StateData = {}, assertActive?: () => void) {
    this.data = validateStateData(initial);
    this.assertActive = assertActive;
  }

  get(key: string): Json | undefined {
    if (typeof key !== 'string' || !own(this.data, key)) return undefined;
    return structuredClone(this.data[key]);
  }

  set(key: string, value: Json): this {
    this.assertActive?.();
    if (typeof key !== 'string' || !key || FORBIDDEN_KEYS.has(key)) {
      throw new DjinnError('INVALID_DATA', 'State key must be a valid nonempty string', 400);
    }
    assertJson(value);
    this.data[key] = structuredClone(value);
    return this;
  }

  has(key: string): boolean {
    return typeof key === 'string' && own(this.data, key);
  }

  keys(): string[] {
    return Object.keys(this.data);
  }

  delete(key: string): boolean {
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

  replace(next: StateData): this {
    this.assertActive?.();
    this.data = validateStateData(next);
    return this;
  }

  toJSON(): StateData {
    return structuredClone(this.data);
  }
}
