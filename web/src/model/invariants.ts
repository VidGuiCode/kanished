// Board invariants (PROTOCOL.md §4.5/§5), checked by the fuzz/property tests after every apply.
// Exported for tests only — production code never calls this.
import { MAX_AUDIT, MAX_HISTORY_PER_CARD } from "./reducer";
import { PRIORITIES, MEMBER_KINDS } from "./types";
import type { BoardState } from "./types";
import { codePoints } from "./validate";
import { getOwn } from "./records";

// checkInvariants returns the list of violated invariants; empty when the state is consistent.
// Mirrors internal/events checkInvariants (P1-14).
export function checkInvariants(s: BoardState): string[] {
  const problems: string[] = [];
  const fail = (msg: string) => problems.push(msg);

  if (codePoints(s.name) > 100) fail(`room name ${codePoints(s.name)} code points > 100`);
  for (const [id, m] of Object.entries(s.members)) {
    if (codePoints(m.name) > 40) fail(`member ${id} name too long`);
    if (!MEMBER_KINDS.has(m.kind)) fail(`member ${id} kind ${m.kind}`);
  }

  const seenCol = new Set<string>();
  for (const c of s.columns) {
    if (seenCol.has(c.columnId)) fail(`duplicate column id ${c.columnId}`);
    seenCol.add(c.columnId);
    if (codePoints(c.title) > 60) fail(`column ${c.columnId} title too long`);
    if (c.limit !== null && (c.limit < 1 || c.limit > 999)) fail(`column ${c.columnId} limit ${c.limit}`);
  }
  if (s.name !== "" && s.columns.length === 0) fail("room exists but has no columns");

  for (const [cardId, c] of Object.entries(s.cards)) {
    if (codePoints(c.title) > 200) fail(`card ${cardId} title too long`);
    if (codePoints(c.description) > 20000) fail(`card ${cardId} description too long`);
    if (!PRIORITIES.has(c.priority)) fail(`card ${cardId} priority ${c.priority}`);
    if (c.history.length > MAX_HISTORY_PER_CARD) fail(`card ${cardId} history too long`);
  }

  const listed = new Map<string, string>();
  for (const col of s.columns) {
    for (const cardId of col.cards) {
      const c = getOwn(s.cards, cardId);
      if (c === undefined) {
        fail(`column ${col.columnId} lists unknown card ${cardId}`);
        continue;
      }
      if (c.archived) fail(`column ${col.columnId} lists archived card ${cardId}`);
      if (c.columnId !== col.columnId) fail(`card ${cardId} columnId ${c.columnId} but listed in ${col.columnId}`);
      const prev = listed.get(cardId);
      if (prev !== undefined) fail(`card ${cardId} listed in two columns ${prev} and ${col.columnId}`);
      listed.set(cardId, col.columnId);
    }
  }
  for (const [cardId, c] of Object.entries(s.cards)) {
    if (c.archived && listed.has(cardId)) fail(`archived card ${cardId} is listed`);
    if (!c.archived && !listed.has(cardId)) fail(`non-archived card ${cardId} is listed in no column`);
  }
  if (s.audit.length > MAX_AUDIT) fail("audit too long");
  return problems;
}
