// Checks of a value that comes from outside as JSON: from the server, from this browser's storage or
// out of a sealed record. A check is built from smaller ones, so a shape is written once, as a table.
import { isObject, isStr } from "./json";

// A Check reports whether a value may stand where it is.
export type Check = (v: unknown) => boolean;

export const isBool: Check = (v) => typeof v === "boolean";
export const isNum: Check = (v) => typeof v === "number" && Number.isFinite(v);

// int is an integer a double holds exactly (|v| <= 2^53 - 1), like Go's asInt.
export const int = (min: number, max = Infinity): Check => (v) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;

export const oneOf = (...values: unknown[]): Check => (v) => values.includes(v);
export const orNull = (isGood: Check): Check => (v) => v === null || isGood(v);

// maybe is the check of a field that can be missing.
export const maybe = (isGood: Check): Check => (v) => v === undefined || isGood(v);

// Fields names the check of every field of T.
export type Fields<T> = { readonly [K in keyof T]-?: Check };

// shape is the check of an object with these fields. Fields it does not name do not matter.
export function shape<T>(fields: Fields<T>): (v: unknown) => v is T {
  const checks = Object.entries<Check>(fields);
  return (v): v is T => isObject(v) && checks.every(([key, isGood]) => isGood(v[key]));
}

// pick returns the object with only these fields, or null when v has not the shape.
export function pick<T>(v: unknown, fields: Fields<T>): T | null {
  return shape<T>(fields)(v) ? (Object.fromEntries(Object.keys(fields).map((key) => [key, v[key as keyof T]])) as T) : null;
}

// exactly is a shape that has no other fields.
export function exactly(fields: Readonly<Record<string, Check>>): Check {
  const hasFields = shape(fields);
  return (v) => hasFields(v) && Object.keys(v).every((key) => Object.hasOwn(fields, key));
}

// list is the check of an array, record that of an object from ids to values.
export function list(isGood: Check, max = Infinity): Check {
  return (v) => Array.isArray(v) && v.length <= max && v.every((x) => isGood(x));
}

export function record(isId: Check, isGood: Check): Check {
  return (v) => isObject(v) && Object.entries(v).every(([id, x]) => isId(id) && isGood(x));
}

// texts is the check of a list of texts.
export const texts = list(isStr);

// noneTwice reports whether every id is there only once.
export function noneTwice(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length;
}

// entries is the check of a list of objects of which no two have the same id, the text in the field key.
export function entries(key: string, isGood: Check, max?: number): Check {
  const isList = list(isGood, max);
  return (v) => isList(v) && noneTwice((v as Record<string, string>[]).map((x) => x[key] ?? ""));
}
