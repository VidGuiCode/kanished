// Board-state record helpers (PROTOCOL.md §1): ids are opaque strings, so an id such as
// "constructor" must be an ordinary id and never reach Object.prototype. A record without a
// prototype makes that true for reads, writes and `in` alike.

import type { BoardState, Column } from "./types";

// emptyRecord returns a record without a prototype: no key such as "constructor" exists in it.
export function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

// copyRecord returns a shallow copy of r without a prototype. Never use {...r} for a board
// record: the spread result has Object.prototype again.
export function copyRecord<T>(r: Readonly<Record<string, T>>): Record<string, T> {
  return Object.assign(emptyRecord<T>(), r);
}

// getOwn returns r[id] only when id is an own key of r, else undefined.
export function getOwn<T>(r: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(r, id) ? r[id] : undefined;
}

// columnOf returns the column with the id, or undefined when the board has none.
export function columnOf(state: BoardState, columnId: unknown): Column | undefined {
  return state.columns.find((c) => c.columnId === columnId);
}
