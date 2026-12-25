// Label helpers (P2-09, PROTOCOL.md §4.3 "Label names"): names are unique per room, compared after
// trimming with ASCII-only case folding — never String.prototype.toLowerCase, which also folds
// non-ASCII letters and would disagree with Go's LabelKey.
import type { BoardState, LabelColor } from "./types";
import { trimAscii } from "./validate";

// labelKey is the comparison key of a label name: ASCII-trimmed, then A–Z folded to a–z; every
// other character is compared exactly.
export function labelKey(name: string): string {
  return trimAscii(name).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

// isLabelNameTaken reports whether a label, another one than labelId, has the name.
export function isLabelNameTaken(state: BoardState, name: string, labelId = ""): boolean {
  const key = labelKey(name);
  return Object.entries(state.labels).some(([id, l]) => id !== labelId && labelKey(l.name) === key);
}

// Label is one entry of the room's label set as the UI shows it (sortedLabels).
export type SortedLabel = { labelId: string; name: string; color: LabelColor };

// sortedLabels returns the room's labels sorted by labelKey, ties by labelId — the one order used
// everywhere (the manager, the card picker).
export function sortedLabels(state: BoardState): SortedLabel[] {
  const out: SortedLabel[] = Object.entries(state.labels).map(([labelId, l]) => ({
    labelId,
    name: l.name,
    color: l.color,
  }));
  out.sort((a, b) => {
    const ka = labelKey(a.name);
    const kb = labelKey(b.name);
    return ka < kb ? -1 : ka > kb ? 1 : a.labelId < b.labelId ? -1 : a.labelId > b.labelId ? 1 : 0;
  });
  return out;
}
