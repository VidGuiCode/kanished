// Dependency helpers (P2-12, PROTOCOL.md §4.5 rule 14): the cycle check shared with Go
// internal/events/dependencies.go, and the blocker lists for the card panel. Pure — no DOM.
import type { BoardState } from "./types";
import { columnOf, getOwn } from "./records";

// wouldCreateCycle reports whether making cardId blocked by blockedBy would create a cycle:
// true when cardId === blockedBy, or when cardId is reachable from blockedBy along blockedBy
// edges (blockedBy → its blockedBy list → …). Iterative depth-first search with an explicit
// stack and a visited set — a 1000-card chain must not overflow the call stack. Archived cards
// and edges through them count (they may be restored); unknown ids have no edges.
export function wouldCreateCycle(state: BoardState, cardId: string, blockedBy: string): boolean {
  if (cardId === blockedBy) return true;
  const visited = new Set<string>([blockedBy]);
  const stack: string[] = [blockedBy];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    const card = getOwn(state.cards, cur);
    if (card === undefined) continue;
    for (const id of card.blockedBy) {
      if (id === cardId) return true;
      if (!visited.has(id)) {
        visited.add(id);
        stack.push(id);
      }
    }
  }
  return false;
}

// blockers lists the cards blocking cardId, in blockedBy order; active = the card still blocks
// (exists, not archived, not in a done column — the same rule as isBlocked).
export function blockers(
  state: BoardState,
  cardId: string,
): Array<{ cardId: string; active: boolean }> {
  const card = getOwn(state.cards, cardId);
  if (card === undefined) return [];
  return card.blockedBy.map((id) => ({ cardId: id, active: blockerActive(state, id) }));
}

// blocking lists the ids of the cards whose blockedBy contains cardId, in board order.
export function blocking(state: BoardState, cardId: string): string[] {
  const out: string[] = [];
  for (const col of state.columns) {
    for (const id of col.cards) {
      const c = getOwn(state.cards, id);
      if (c !== undefined && c.blockedBy.includes(cardId)) out.push(id);
    }
  }
  return out;
}

// blockerActive reports whether the blocker card still blocks: it exists, is not archived, and
// is not in a done column.
function blockerActive(state: BoardState, id: string): boolean {
  const c = getOwn(state.cards, id);
  return c !== undefined && !c.archived && !columnDone(state, c.columnId);
}

// columnDone reports whether the column exists and is a done column. A card whose column no
// longer exists is not in a done column.
export function columnDone(state: BoardState, columnId: string): boolean {
  return columnOf(state, columnId)?.done === true;
}
