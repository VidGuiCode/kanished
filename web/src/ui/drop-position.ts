// Pure drop-position maths for drag and drop (P1-11) — no DOM, unit-tested directly.
import { afterForIndex } from "../model/order";

// dropIndex returns how many of the given midpoints (of the OTHER items, in order, the dragged
// item excluded) are < pointer: the insertion index into that list.
export function dropIndex(midpoints: number[], pointer: number): number {
  return midpoints.filter((middle) => middle < pointer).length;
}

// afterFor returns the id before the insertion index in ids (the target list WITHOUT the
// dragged id), or null when the index is 0 (drop at the top). Delegates to model/order.ts
// afterForIndex (P2-06); the dragged id is never in ids here, so the movingId argument is an id
// that cannot occur.
export function afterFor(ids: string[], index: number): string | null {
  return afterForIndex(ids, "", index);
}

// isNoop reports whether the drop would leave the item exactly where it is: only possible in the
// same list, when `after` equals the item's current predecessor (null while it is first).
export function isNoop(
  sourceIds: string[],
  draggedId: string,
  targetSameList: boolean,
  after: string | null,
): boolean {
  const i = sourceIds.indexOf(draggedId);
  return targetSameList && i >= 0 && after === (sourceIds[i - 1] ?? null);
}

// columnUnderPointer returns the id of the column under x: the rect containing x, else the
// column with the nearest edge. Empty list → null.
export function columnUnderPointer(
  rects: { id: string; left: number; right: number }[],
  x: number,
): string | null {
  const distance = (r: { left: number; right: number }): number => Math.max(r.left - x, x - r.right, 0);
  const nearest = rects.reduce<(typeof rects)[number] | null>((best, r) => (best !== null && distance(best) <= distance(r) ? best : r), null);
  return nearest?.id ?? null;
}
