// The `after` value for a move (PROTOCOL.md §4.5 rule 5): the id the moved item goes directly
// after, or null for the top. One helper for checklist buttons (P2-06) and drag and drop (P1-11).

// afterForIndex returns the `after` value that puts movingId at position targetIndex of ids
// (indices of the list without movingId's old place): null for the top, the id before the
// position otherwise. targetIndex is clamped to [0, rest.length].
export function afterForIndex(ids: readonly string[], movingId: string, targetIndex: number): string | null {
  const rest = ids.filter((v) => v !== movingId);
  const idx = Math.max(0, Math.min(targetIndex, rest.length));
  return idx === 0 ? null : (rest[idx - 1] ?? null);
}
