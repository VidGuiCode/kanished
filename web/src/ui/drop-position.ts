// Pure drop-position maths for drag and drop (P1-11) — no DOM, unit-tested directly.
import { afterForIndex } from "../model/order";

// dropIndex returns how many of the given midpoints (of the OTHER items, in order, the dragged
// item excluded) are < pointer: the insertion index into that list.
export function dropIndex(midpoints: number[], pointer: number): number {
  let i = 0;
  while (i < midpoints.length && (midpoints[i] ?? 0) < pointer) i += 1;
  return i;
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
  if (!targetSameList) return false;
  const i = sourceIds.indexOf(draggedId);
  if (i < 0) return false;
  const currentPredecessor = i === 0 ? null : (sourceIds[i - 1] ?? null);
  return after === currentPredecessor;
}

// columnUnderPointer returns the id of the column under x: the rect containing x, else the
// column with the nearest edge. Empty list → null.
export function columnUnderPointer(
  rects: { id: string; left: number; right: number }[],
  x: number,
): string | null {
  if (rects.length === 0) return null;
  let best: string | null = null;
  let bestDist = Infinity;
  for (const r of rects) {
    if (x >= r.left && x <= r.right) return r.id;
    const d = x < r.left ? r.left - x : x - r.right;
    if (d < bestDist) {
      bestDist = d;
      best = r.id;
    }
  }
  return best;
}
