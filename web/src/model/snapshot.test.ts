// @vitest-environment node
// Round-trips the final state of every event vector file through serializeState/parseSnapshotState
// and checks every reject case of the full shape check and of the §6.3 content rules.
import { describe, expect, it } from "vitest";
import { apply, initialState, limitsOf } from "./reducer";
import { getOwn } from "./records";
import { MAX_SNAPSHOT_TEXT, parseSnapshotState, serializeState } from "./snapshot";
import type { BoardState, Card, Envelope, Limits } from "./types";

const modules = import.meta.glob("../../../testdata/vectors/events/*.json", {
  eager: true,
  import: "default",
}) as Record<string, VectorFile>;

type VectorEvent = { seq: number; id: string; actor: string; ts: number; payload: unknown };
type VectorCase = {
  name: string;
  limits?: { maxCardsPerRoom?: number; maxColumnsPerBoard?: number };
  events: VectorEvent[];
  expectedState: Record<string, unknown>;
};
type VectorFile = { name: string; cases: VectorCase[] };

const LIMITS: Limits = { maxCardsPerRoom: 1000, maxColumnsPerBoard: 20 };

// The fixture ids are 11 base64url characters: the shape PROTOCOL.md §1 requires and the content
// rules of §6.3 check.
const ANA = "AAAAAAAAAAA";
const COL_A = "colA0000001";
const COL_B = "colB0000001";
const CARD_1 = "card1000001";
const CARD_2 = "card2000001";
const LAB = "lab00000001";
const ITEM_1 = "item0000001";
const COMMENT_1 = "comm0000001";
const LINK_1 = "link0000001";

// newCard returns a card in the given column with the given title.
function newCard(columnId: string, title: string): Card {
  return {
    title,
    description: "",
    columnId,
    archived: false,
    priority: "none",
    startDate: null,
    dueDate: null,
    assignees: [],
    labels: [],
    checklist: [],
    comments: [],
    links: [],
    blockedBy: [],
    createdBy: ANA,
    createdAt: 1,
    history: [],
  };
}

// validState returns a small but complete state with lastSeq >= 1 (a snapshot is only written for
// lastSeq >= 500, so parse rejects lastSeq 0).
function validState(): BoardState {
  const s = initialState();
  s.name = "Uni project";
  s.lastSeq = 3;
  s.ignored = 1;
  s.members = { [ANA]: { name: "Ana", kind: "human" } };
  s.labels = { [LAB]: { name: "bug", color: "red" } };
  s.columns = [
    { columnId: COL_A, title: "To do", done: false, limit: null, cards: [CARD_1, CARD_2] },
    { columnId: COL_B, title: "Done", done: true, limit: null, cards: [] },
  ];
  s.cards = {
    [CARD_1]: {
      ...newCard(COL_A, "First"),
      startDate: "2030-01-01",
      dueDate: "2030-01-31",
      assignees: [ANA],
      labels: [LAB],
      checklist: [{ itemId: ITEM_1, text: "Step", done: false }],
      comments: [{ commentId: COMMENT_1, by: ANA, at: 2, text: "Hello", edited: false }],
      links: [{ linkId: LINK_1, url: "https://example.com/a", title: "Docs" }],
      history: [{ seq: 2, type: "card.created", by: ANA, at: 2, cardId: CARD_1, columnId: COL_A }],
    },
    [CARD_2]: { ...newCard(COL_A, "Second"), blockedBy: [CARD_1] },
  };
  s.audit = [{ seq: 1, type: "room.created", by: ANA, actor: "link:owner", at: 1 }];
  return s;
}

// labelOf returns the label of a serialised state; throws when missing.
function labelOf(o: Record<string, unknown>, id: string): Record<string, unknown> {
  const l = (o.labels as Record<string, Record<string, unknown>>)[id];
  if (l === undefined) throw new Error(`no label ${id}`);
  return l;
}

// cardOf returns the card id of a serialised state; throws when missing (noUncheckedIndexedAccess).
function cardOf(o: Record<string, unknown>, id: string): Record<string, unknown> {
  const c = (o.cards as Record<string, Record<string, unknown>>)[id];
  if (c === undefined) throw new Error(`no card ${id}`);
  return c;
}

// firstCol returns the first column of a serialised state; throws when missing.
function firstCol(o: Record<string, unknown>): Record<string, unknown> {
  const c = (o.columns as Record<string, unknown>[])[0];
  if (c === undefined) throw new Error("no column");
  return c;
}

// secondCol returns the second column of a serialised state; throws when missing.
function secondCol(o: Record<string, unknown>): Record<string, unknown> {
  const c = (o.columns as Record<string, unknown>[])[1];
  if (c === undefined) throw new Error("no second column");
  return c;
}

// firstHistory returns the first history entry of a serialised card; throws when missing.
function firstHistory(o: Record<string, unknown>, id: string): Record<string, unknown> {
  const e = (cardOf(o, id).history as Record<string, unknown>[])[0];
  if (e === undefined) throw new Error(`no history entry on ${id}`);
  return e;
}

// firstAudit returns the first audit entry of a serialised state; throws when missing.
function firstAudit(o: Record<string, unknown>): Record<string, unknown> {
  const a = (o.audit as Record<string, unknown>[])[0];
  if (a === undefined) throw new Error("no audit entry");
  return a;
}

// mutateJSON serialises a valid state, applies mutate to the parsed object and re-serialises.
function mutateJSON(mutate: (o: Record<string, unknown>) => void): string {
  const o = JSON.parse(serializeState(validState())) as Record<string, unknown>;
  mutate(o);
  return JSON.stringify(o);
}

describe("serializeState / parseSnapshotState", () => {
  it("round-trips a valid state and keeps the limits", () => {
    const s = validState();
    const text = serializeState(s);
    expect(text).not.toContain("limits"); // the hidden symbol is not serialised
    const parsed = parseSnapshotState(text, LIMITS);
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(s);
    expect(limitsOf(parsed as BoardState)).toEqual(LIMITS);
  });

  it("snapshot accepts every vector final state", () => {
    const paths = Object.keys(modules).sort();
    expect(paths.length).toBeGreaterThanOrEqual(7);
    let count = 0;
    for (const path of paths) {
      for (const c of modules[path]?.cases ?? []) {
        let state: BoardState = initialState(c.limits);
        for (const e of c.events) {
          const env: Envelope = { seq: e.seq, id: e.id, actor: e.actor, ts: e.ts, blob: "" };
          state = apply(state, env, e.payload).state;
        }
        const parsed = parseSnapshotState(serializeState(state), limitsOf(state));
        expect(parsed, `${path} / ${c.name}`).not.toBeNull();
        expect(parsed, `${path} / ${c.name}`).toEqual(state);
        expect(limitsOf(parsed as BoardState), `${path} / ${c.name}`).toEqual(limitsOf(state));
        count += 1;
      }
    }
    expect(count).toBeGreaterThanOrEqual(10);
  });

  it("rejects invalid JSON", () => {
    expect(parseSnapshotState("{not json", LIMITS)).toBeNull();
  });

  it("rejects a non-object (array, string, null)", () => {
    expect(parseSnapshotState("[]", LIMITS)).toBeNull();
    expect(parseSnapshotState('"text"', LIMITS)).toBeNull();
    expect(parseSnapshotState("null", LIMITS)).toBeNull();
  });

  it("rejects a missing top-level key and an extra key", () => {
    expect(parseSnapshotState(mutateJSON((o) => delete o.audit), LIMITS)).toBeNull();
    expect(parseSnapshotState(mutateJSON((o) => (o.extra = 1)), LIMITS)).toBeNull();
  });

  it("rejects a wrong type in a card", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).title = 5;
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects an unknown priority", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).priority = "mega";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a bad date", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).dueDate = "31.01.2030";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a bad by and a bad cardId in a history entry and in an audit entry", () => {
    // PROTOCOL.md §6.3: by is a member id of §1 or "ai"; cardId and columnId are record ids.
    const historyBy = (by: string): string =>
      mutateJSON((o) => {
        firstHistory(o, CARD_1).by = by;
      });
    expect(parseSnapshotState(historyBy("AAAAAAAAAA"), LIMITS)).toBeNull(); // 10 characters
    expect(parseSnapshotState(historyBy("AAAAAAAAAAAA"), LIMITS)).toBeNull(); // 12 characters
    expect(parseSnapshotState(historyBy("AAAAAAAAAA!"), LIMITS)).toBeNull(); // not base64url
    expect(parseSnapshotState(historyBy("ai"), LIMITS)).not.toBeNull(); // the agent actor

    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          firstHistory(o, CARD_1).cardId = "card1"; // 5 characters
        }),
        LIMITS,
      ),
    ).toBeNull();

    const auditBy = (by: string): string =>
      mutateJSON((o) => {
        firstAudit(o).by = by;
      });
    expect(parseSnapshotState(auditBy("AAAAAAAAAA"), LIMITS)).toBeNull();
    expect(parseSnapshotState(auditBy("AAAAAAAAAA!"), LIMITS)).toBeNull();
    expect(parseSnapshotState(auditBy("ai"), LIMITS)).not.toBeNull();

    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          firstAudit(o).cardId = "card1";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a column card id missing in cards", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          firstCol(o).cards = [CARD_1, "missing"];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects an archived card listed in a column", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_2).archived = true;
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a card in two columns", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          secondCol(o).cards = [CARD_1];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a non-archived card listed in no column", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          firstCol(o).cards = [CARD_2];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a card whose columnId is not the listing column", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).columnId = COL_B;
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects lastSeq 0 and a non-integer lastSeq", () => {
    expect(parseSnapshotState(mutateJSON((o) => (o.lastSeq = 0)), LIMITS)).toBeNull();
    expect(parseSnapshotState(mutateJSON((o) => (o.lastSeq = 2.5)), LIMITS)).toBeNull();
  });

  it("rejects a negative ignored", () => {
    expect(parseSnapshotState(mutateJSON((o) => (o.ignored = -1)), LIMITS)).toBeNull();
  });

  it("rejects a wrong member kind and a bad audit entry", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          o.members = { [ANA]: { name: "x", kind: "robot" } };
        }),
        LIMITS,
      ),
    ).toBeNull();
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          const a = (o.audit as Record<string, unknown>[])[0];
          if (a === undefined) throw new Error("no audit entry");
          a.actor = 7;
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a text over 8 MiB even when the JSON is valid", () => {
    const text = mutateJSON((o) => (o.name = "x".repeat(MAX_SNAPSHOT_TEXT)));
    expect(text.length).toBeGreaterThan(MAX_SNAPSHOT_TEXT);
    expect(parseSnapshotState(text, LIMITS)).toBeNull();
    expect(parseSnapshotState(" ".repeat(MAX_SNAPSHOT_TEXT + 1), LIMITS)).toBeNull();
  });
});

// The §6.3 content rules: a snapshot is accepted only when the reducer could have produced it.
// Each test starts from a valid serialised state and changes one value.
describe("snapshot content rules (PROTOCOL.md §6.3)", () => {
  it("accepts the valid state and parsed records have no prototype", () => {
    const parsed = parseSnapshotState(serializeState(validState()), LIMITS);
    expect(parsed).not.toBeNull();
    const s = parsed as BoardState;
    expect(Object.getPrototypeOf(s.members)).toBeNull();
    expect(Object.getPrototypeOf(s.cards)).toBeNull();
    expect(Object.getPrototypeOf(s.labels)).toBeNull();
    expect("constructor" in s.cards).toBe(false);
  });

  it("rejects a label colour outside the palette", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          labelOf(o, LAB).color = "neon";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects two labels with the same labelKey", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          o.labels = { [LAB]: { name: "bug", color: "red" }, lab20000001: { name: "  BUG ", color: "blue" } };
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects an untrimmed card title", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).title = " First";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a card title of 201 code points", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).title = "x".repeat(201);
        }),
        LIMITS,
      ),
    ).toBeNull();
    // 200 code points is the limit itself and stays accepted.
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).title = "x".repeat(200);
        }),
        LIMITS,
      ),
    ).not.toBeNull();
  });

  it("rejects an unknown label on a card", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).labels = ["lab99999999"];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects an unknown assignee and accepts ai", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).assignees = [ANA, "memberZzz01"];
        }),
        LIMITS,
      ),
    ).toBeNull();
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).assignees = [ANA, "ai"];
        }),
        LIMITS,
      ),
    ).not.toBeNull();
  });

  it("rejects an unknown blockedBy and a card blocked by itself", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_2).blockedBy = [CARD_1, "miss0000001"];
        }),
        LIMITS,
      ),
    ).toBeNull();
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_2).blockedBy = [CARD_2];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a duplicate assignee", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).assignees = [ANA, ANA];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a startDate after the dueDate", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).startDate = "2030-02-01";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects the calendar date 2026-02-30", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).dueDate = "2026-02-30";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a link URL that is not http or https", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          (cardOf(o, CARD_1).links as Record<string, unknown>[])[0]!.url = "ftp://x";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a member key __proto__ and accepts the valid id constructor", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          o.members = JSON.parse('{"AAAAAAAAAAA":{"name":"Ana","kind":"human"},"__proto__":{"name":"Eve","kind":"human"}}') as Record<string, unknown>;
        }),
        LIMITS,
      ),
    ).toBeNull();
    const parsed = parseSnapshotState(
      mutateJSON((o) => {
        o.members = JSON.parse('{"AAAAAAAAAAA":{"name":"Ana","kind":"human"},"constructor":{"name":"Eve","kind":"human"}}') as Record<string, unknown>;
      }),
      LIMITS,
    );
    expect(parsed).not.toBeNull();
    expect(getOwn((parsed as BoardState).members, "constructor")).toEqual({ name: "Eve", kind: "human" });
  });

  it("rejects a duplicate checklist itemId", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          cardOf(o, CARD_1).checklist = [
            { itemId: ITEM_1, text: "Step", done: false },
            { itemId: ITEM_1, text: "Other", done: true },
          ];
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects a comment whose text is only spaces", () => {
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          (cardOf(o, CARD_1).comments as Record<string, unknown>[])[0]!.text = "   ";
        }),
        LIMITS,
      ),
    ).toBeNull();
  });

  it("rejects an audit of 2001 entries and accepts 2000", () => {
    const audit = (n: number): unknown[] =>
      Array.from({ length: n }, (_, i) => ({ seq: i + 1, type: "card.created", by: ANA, actor: "link:owner", at: 1 }));
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          o.audit = audit(2001);
        }),
        LIMITS,
      ),
    ).toBeNull();
    expect(
      parseSnapshotState(
        mutateJSON((o) => {
          o.audit = audit(2000);
        }),
        LIMITS,
      ),
    ).not.toBeNull();
  });
});

describe("parse cost", () => {
  // Every open of a room checks every stored text again (websec-02).
  it("20 cards with a long inner run of spaces parse in linear time", () => {
    const s = validState();
    for (let i = 0; i < 20; i++) {
      const id = `slow${String(i).padStart(7, "0")}`;
      s.cards[id] = { ...newCard(COL_A, "Slow"), description: `a${" ".repeat(19_998)}b` };
      s.columns[0]!.cards.push(id);
    }
    const text = serializeState(s);
    let elapsed = Infinity;
    for (let k = 0; k < 5; k++) {
      const start = performance.now();
      expect(parseSnapshotState(text, LIMITS)).not.toBeNull();
      elapsed = Math.min(elapsed, performance.now() - start);
      if (elapsed > 1000) break; // already failed: do not wait for the other runs
    }
    expect(elapsed).toBeLessThan(200);
  });
});

// The shared snapshot vectors (P3-11): Go events.LoadState runs the same file. Each case carries
// the snapshot plaintext and the hand-written answer of PROTOCOL.md §5/§6.3.
type ContentCase = { name: string; snapshot: string; valid: boolean };
const contentModules = import.meta.glob("../../../testdata/vectors/snapshots/content.json", {
  eager: true,
  import: "default",
}) as Record<string, { cases: ContentCase[] }>;

describe("shared snapshot vectors (testdata/vectors/snapshots/content.json)", () => {
  it("parseSnapshotState returns null exactly for the invalid cases", () => {
    const files = Object.values(contentModules);
    expect(files.length).toBe(1);
    const cases = files[0]?.cases ?? [];
    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(cases.some((c) => c.valid)).toBe(true);
    expect(cases.some((c) => !c.valid)).toBe(true);
    for (const c of cases) {
      const parsed = parseSnapshotState(c.snapshot, LIMITS);
      if (c.valid) {
        expect(parsed, c.name).not.toBeNull();
      } else {
        expect(parsed, c.name).toBeNull();
      }
    }
  });
});
