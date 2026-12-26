// @vitest-environment node
import { describe, expect, it } from "vitest";
import { newId, validShortId } from "../crypto/secrets";
import { boardToJson } from "../export/json";
import { archivedCards } from "../model/derived";
import { paperOf } from "../model/paper";
import { apply, applyToDraft, initialState } from "../model/reducer";
import type { BoardState, Card } from "../model/types";
import { codePoints, trimAscii, validatePayload } from "../model/validate";
import { dryRun, planImport, type ImportPlan } from "./plan";

const files = import.meta.glob("../../../testdata/vectors/events/*.json", { eager: true, import: "default" }) as Record<
  string,
  { cases: { name: string; events: { seq: number; id: string; actor: string; ts: number; payload: unknown }[] }[] }
>;

const ANA: string = "constructor"; // a valid id that is also a name in Object.prototype
const BOT = "tok_AAAAAAAAAAA";
const T = Date.UTC(2026, 10, 27, 14, 5);

// counter returns a newId that counts: new00000001, new00000002, …
function counter(): () => string {
  let n = 0;
  return () => `new${String(++n).padStart(8, "0")}`;
}
const id = (n: number): string => `new${String(n).padStart(8, "0")}`;

function card(columnId: string, title: string, fields: Partial<Card> = {}): Card {
  return {
    title, description: "", columnId, archived: false, priority: "none", startDate: null, dueDate: null, assignees: [], labels: [],
    checklist: [], comments: [], links: [], blockedBy: [], createdBy: ANA, createdAt: T,
    history: [{ seq: 2, type: "card.created", by: ANA, at: T }],
    ...fields,
  };
}

function full(): BoardState {
  const state = initialState();
  state.name = "Plan";
  state.members[ANA] = { name: "Ana", kind: "human" };
  state.members[BOT] = { name: "Claude", kind: "agent" };
  state.labels.label000001 = { name: "Bug", color: "red" };
  state.columns = [
    { columnId: "colA0000001", title: "To do", done: false, limit: 1, cards: ["card0000002", "card0000001"] },
    { columnId: "colB0000001", title: "Done", done: true, limit: null, cards: ["card0000003"] },
  ];
  state.cards.card0000001 = card("colA0000001", "First", {
    description: "none", // a text, not the word for no priority
    priority: "urgent",
    dueDate: "2026-11-30",
    labels: ["label000001"],
    assignees: ["ai", BOT],
    checklist: [
      { itemId: "item0000001", text: "wash", done: true },
      { itemId: "item0000002", text: "dry", done: false },
    ],
    links: [{ linkId: "link0000001", url: "https://a.b", title: "Docs" }],
    comments: [
      { commentId: "comm0000001", by: BOT, at: T, text: "hi", edited: false },
      { commentId: "comm0000002", by: "gone0000001", at: T, text: "ho", edited: true },
    ],
    blockedBy: ["card0000004", "card0000003"],
  });
  state.cards.card0000002 = card("colA0000001", "Second");
  state.cards.card0000003 = card("colB0000001", "Third", { startDate: "2026-11-01" });
  // Archived with a deleted column, and blocked.
  state.cards.card0000004 = card("colZ0000001", "Fourth", { archived: true, blockedBy: ["card0000003"] });
  return state;
}

// rebuild applies a plan to an empty room, as the new room will.
function rebuild({ roomName, columns, events }: ImportPlan, at = (i: number) => i): BoardState {
  const state = initialState();
  [{ type: "room.created", data: { name: roomName, columns } }, ...events].forEach(({ type, data }, i) => {
    const payload = { v: 1, type, by: "mover000001", at: 0, data };
    expect(validatePayload(payload)).toMatchObject({ ok: true });
    applyToDraft(state, { seq: i + 1, id: "", actor: "link:owner", ts: at(i), blob: "" }, payload);
  });
  return state;
}

// shape describes a board without its ids: the ids become names, the comments their texts.
function shape(state: BoardState, comment: (c: Card["comments"][number]) => string) {
  const title = (cardId: string) => state.cards[cardId]?.title;
  const show = (cardId: string) => {
    const c = state.cards[cardId] as Card;
    return {
      title: c.title, description: c.description, archived: c.archived, priority: c.priority, startDate: c.startDate, dueDate: c.dueDate,
      assignees: c.assignees.map((m) => (m === "ai" ? "ai" : state.members[m])),
      labels: c.labels.map((l) => state.labels[l]),
      checklist: c.checklist.map(({ text, done }) => ({ text, done })),
      links: c.links.map(({ url, title: name }) => ({ url, name })),
      comments: c.comments.map(comment),
      blockedBy: c.blockedBy.map(title),
    };
  };
  return {
    name: state.name,
    columns: state.columns.map((c) => ({ title: c.title, done: c.done, limit: c.limit, cards: c.cards.map(show) })),
    archived: archivedCards(state).map(show).sort((a, b) => (a.title < b.title ? -1 : 1)),
    labels: Object.values(state.labels),
    members: Object.values(state.members),
  };
}

describe("planImport", () => {
  it("plans every part of the board in order, with new ids", () => {
    const [ana, bot, bug, colA, colB, second, first] = [id(1), `tok_${id(2)}`, id(3), "cew00000004", "cew00000005", id(6), id(7)];
    const [wash, dry, link, hi, ho, third, fourth] = [id(8), id(9), id(10), id(11), id(12), id(13), id(14)];
    expect(planImport(full(), counter())).toEqual({
      roomName: "Plan",
      columns: [
        { columnId: colA, title: "To do", done: false },
        { columnId: colB, title: "Done", done: true },
      ],
      cardCount: 4,
      columnCount: 2,
      events: [
        { type: "member.joined", data: { memberId: ana, name: "Ana", kind: "human" } },
        { type: "member.joined", data: { memberId: bot, name: "Claude", kind: "agent" } },
        { type: "label.created", data: { labelId: bug, name: "Bug", color: "red" } },
        { type: "card.created", data: { cardId: second, columnId: colA, title: "Second", after: null } },
        { type: "card.created", data: { cardId: first, columnId: colA, title: "First", after: second } },
        { type: "card.updated", data: { cardId: first, description: "none" } },
        { type: "card.updated", data: { cardId: first, priority: "urgent", dueDate: "2026-11-30" } },
        { type: "card.labeled", data: { cardId: first, labelId: bug } },
        { type: "card.assigned", data: { cardId: first, memberId: "ai" } },
        { type: "card.assigned", data: { cardId: first, memberId: bot } },
        { type: "checklist.added", data: { cardId: first, itemId: wash, text: "wash", after: null } },
        { type: "checklist.updated", data: { cardId: first, itemId: wash, done: true } },
        { type: "checklist.added", data: { cardId: first, itemId: dry, text: "dry", after: wash } },
        { type: "link.added", data: { cardId: first, linkId: link, url: "https://a.b", title: "Docs" } },
        { type: "comment.added", data: { cardId: first, commentId: hi, text: "**Claude** · 2026-11-27 14:05 UTC\n\nhi" } },
        { type: "comment.added", data: { cardId: first, commentId: ho, text: "**Unknown member** · 2026-11-27 14:05 UTC (edited)\n\nho" } },
        { type: "card.created", data: { cardId: third, columnId: colB, title: "Third", after: null } },
        { type: "card.updated", data: { cardId: third, startDate: "2026-11-01" } },
        { type: "card.created", data: { cardId: fourth, columnId: colA, title: "Fourth", after: null } },
        { type: "card.archived", data: { cardId: fourth } },
        { type: "dependency.added", data: { cardId: first, blockedBy: fourth } },
        { type: "dependency.added", data: { cardId: first, blockedBy: third } },
        { type: "dependency.added", data: { cardId: fourth, blockedBy: third } },
        { type: "column.updated", data: { columnId: colA, limit: 1 } },
      ],
    });
  });

  it("does not let a member come again who is in the new room already", () => {
    const state = full();
    (state.cards.card0000002 as Card).assignees = [ANA, BOT];
    const plan = planImport(state, counter(), { [ANA]: "mover000001" });
    expect(plan.events.filter((e) => e.type === "member.joined").map((e) => e.data)).toEqual([{ memberId: `tok_${id(1)}`, name: "Claude", kind: "agent" }]);
    expect(plan.events.filter((e) => e.type === "card.assigned").map((e) => e.data.memberId)).toEqual(["mover000001", `tok_${id(1)}`, "ai", `tok_${id(1)}`]);
    expect(dryRun(plan, "Ana", "mover000001")).toBe(0);
    expect(dryRun(plan, "Ana")).toBe(1); // nobody with that id is in the room
  });

  it("gives every column the colour that it has", () => {
    const state = full();
    state.columns = ["-", "_", "0", "9", "A", "Z", "a", "z"].map((c) => ({ columnId: `${c}olumn00001`, title: c, done: false, limit: null, cards: [] }));
    const papers = (columns: { columnId: string }[]): number[] => columns.map((c) => paperOf(c.columnId));
    const { columns } = planImport(state, () => newId(8));
    expect(papers(columns)).toEqual(papers(state.columns));
    expect(columns.every((c) => validShortId(c.columnId))).toBe(true);
    expect(new Set([...columns, ...state.columns].map((c) => c.columnId)).size).toBe(16);
  });

  it("builds the same board again", () => {
    const text = (c: { text: string }) => c.text.replace(/^\*\*[^]*?\n\n/, "");
    const plan = planImport(full(), counter());
    expect(dryRun(plan, "Ana")).toBe(0);
    expect(shape(rebuild(plan), text)).toEqual(shape(full(), text));
  });

  it("builds every board of the event vectors again, without one of its ids", () => {
    let boards = 0;
    for (const [file, { cases }] of Object.entries(files)) {
      for (const c of cases) {
        let state = initialState();
        for (const { payload, ...env } of c.events) state = apply(state, { ...env, blob: "" }, payload).state;
        if (state.columns.length === 0) continue; // no room at all
        const plan = planImport((JSON.parse(boardToJson(state, 1)) as { state: BoardState }).state, counter());
        const where = `${file} ${c.name}`;
        expect(dryRun(plan, "Ana"), where).toBe(0);
        const old = Object.keys({ ...state.members, ...state.cards, ...state.labels }).concat(state.columns.map((col) => col.columnId));
        const ids = plan.events.flatMap(({ data }) => Object.entries(data).filter(([key]) => /Id$|^after$|^blockedBy$/.test(key)).map(([, v]) => v));
        expect(ids.filter((v) => old.includes(v as string)), where).toEqual([]);
        // The author stands on top of a comment, and the end of a very long one is in a second comment.
        const built = JSON.stringify(shape(rebuild(plan), (x) => trimAscii(x.text.replace(/^\*\*[^]*?\n\n/, "")))).replaceAll('…","…', "");
        expect(JSON.parse(built), where).toEqual({ ...shape(state, (x) => trimAscii(x.text)), name: state.name || "Unnamed room" });
        boards++;
      }
    }
    expect(boards).toBeGreaterThan(50);
  });

  it("does not trip over an id that is a name in Object.prototype", () => {
    const state = full();
    state.cards[ANA] = card("colA0000001", "Odd", { assignees: [ANA] });
    state.labels[ANA] = { name: "Odd", color: "pink" };
    state.columns[0]?.cards.push(ANA);
    const plan = planImport(state, counter());
    expect(plan.cardCount).toBe(5);
    expect(dryRun(plan, "Ana")).toBe(0);
    expect(plan.events).toContainEqual({ type: "card.assigned", data: { cardId: expect.stringMatching(/^new/) as string, memberId: id(1) } });
  });

  it("skips the id of a card that does not exist", () => {
    const state = full();
    state.cards = Object.fromEntries(Object.entries(state.cards)); // a plain object, which has a "constructor"
    state.columns[0]?.cards.splice(1, 0, ANA); // the card behind it still stands after the one before it
    expect(planImport(state, counter())).toEqual(planImport(full(), counter()));
  });

  it("puts an archived card into its own column when that is still there, the oldest first", () => {
    const state = full();
    const at = (n: number) => [{ seq: n, type: "card.archived", by: ANA, at: n }];
    state.cards = {
      card0000001: card("colB0000001", "New", { archived: true, history: at(9) }),
      card0000002: card("colB0000001", "Old", { archived: true, history: at(3) }),
    };
    for (const c of state.columns) c.cards = [];
    const plan = planImport(state, counter());
    expect(plan.events.filter((e) => e.type.startsWith("card."))).toEqual([
      { type: "card.created", data: { cardId: id(6), columnId: "cew00000005", title: "Old", after: null } },
      { type: "card.archived", data: { cardId: id(6) } },
      { type: "card.created", data: { cardId: id(7), columnId: "cew00000005", title: "New", after: null } },
      { type: "card.archived", data: { cardId: id(7) } },
    ]);
    const built = rebuild(plan);
    expect(archivedCards(built).map((c) => built.cards[c]?.title)).toEqual(["New", "Old"]);
  });

  it("keeps the order of the archived cards when all events get one time, whatever the new ids are", () => {
    const state = full();
    for (const c of state.columns) c.cards = [];
    state.cards = Object.fromEntries([5, 1, 4, 2, 3].map((n) => [`card000000${n}`, card("colA0000001", `Card ${n}`, {
      archived: true, history: [{ seq: n, type: "card.archived", by: ANA, at: n }],
    })]));
    let n = 50;
    const plan = planImport(state, () => `new000000${String(n--)}`); // each new id is smaller than the last
    const built = rebuild(plan, () => 7);
    expect(archivedCards(built).map((c) => built.cards[c]?.title)).toEqual(["Card 5", "Card 4", "Card 3", "Card 2", "Card 1"]);
  });

  it("loses no card that the columns forgot and none that is archived in a column", () => {
    const state = full();
    (state.cards.card0000002 as Card).archived = true;
    state.cards.card0000005 = card("colB0000001", "Forgotten");
    const plan = planImport(state, counter());
    expect(plan.cardCount).toBe(5);
    expect(dryRun(plan, "Ana")).toBe(0);
    const built = Object.values(rebuild(plan).cards).map((c) => [c.title, c.archived]);
    expect(built).toEqual([["Second", true], ["First", false], ["Third", false], ["Fourth", true], ["Forgotten", false]]);
  });

  it("leaves out an assignee, a label and a blocker that the board does not have", () => {
    const state = full();
    Object.assign(state.cards.card0000002 as Card, { assignees: ["gone0000001"], labels: ["gone0000002"], blockedBy: ["gone0000003"] });
    const plan = planImport(state, counter());
    expect(plan.events).toHaveLength(planImport(full(), counter()).events.length);
    expect(dryRun(plan, "Ana")).toBe(0);
  });

  it("gives the second of two labels with one name a number", () => {
    const state = full();
    const long = "x".repeat(39);
    state.labels.label000002 = { name: `${long}\ufffd`, color: "blue" };
    state.labels.label000003 = { name: `${long}\ufffd`, color: "pink" };
    state.labels.label000004 = { name: "bug", color: "gray" };
    state.labels.label000005 = { name: "Bug 2", color: "teal" };
    (state.cards.card0000002 as Card).labels = ["label000002", "label000003"];
    const plan = planImport(state, counter());
    expect(plan.events.filter((e) => e.type === "label.created").map((e) => e.data.name))
      .toEqual(["Bug", `${long}\ufffd`, `${"x".repeat(36)} 2`, "bug 2", "Bug 2 2"]);
    expect(dryRun(plan, "Ana")).toBe(0);
  });

  it("gives a room without a name the name that the app shows for it", () => {
    const state = full();
    state.name = "";
    expect(planImport(state, counter()).roomName).toBe("Unnamed room");
  });
});

describe("the author on top of a comment", () => {
  const PREFIX = "**Ana** · 2026-11-27 14:05 UTC\n\n";
  const planned = (text: string, name = "Ana"): string[] => {
    const state = full();
    state.members[ANA] = { name, kind: "human" };
    (state.cards.card0000001 as Card).comments = [{ commentId: "comm0000001", by: ANA, at: T, text, edited: false }];
    const plan = planImport(state, counter());
    expect(dryRun(plan, "Ana")).toBe(0);
    return plan.events.filter((e) => e.type === "comment.added").map((e) => e.data.text as string);
  };

  it("keeps a text that just fits, counted in characters and not in UTF-16 units", () => {
    const text = "🚀".repeat(5000 - PREFIX.length);
    expect(planned(text)).toEqual([PREFIX + text]);
  });

  it("puts the end of a longer one into a second comment, with … at the cut", () => {
    const [first = "", second, ...more] = planned(`${"🚀".repeat(5000 - PREFIX.length)}end`);
    expect(first).toBe(`${PREFIX}${"🚀".repeat(5000 - PREFIX.length - 1)}…`);
    expect(codePoints(first)).toBe(5000);
    expect(second).toBe("…🚀end");
    expect(more).toEqual([]);
  });

  it("drops spaces at the end, which the limit does not count and which can make an event too large", () => {
    const text = "a".repeat(5000 - PREFIX.length);
    expect(planned(`${text}\n ${" ".repeat(40_000)}`)).toEqual([PREFIX + text]);
  });

  it("drops spaces and line breaks at the start, too: the text can still have its full length", () => {
    const text = "a".repeat(5000 - PREFIX.length);
    expect(planned(`${" ".repeat(12_000)}\n${"\n".repeat(12_000)}${text}`)).toEqual([PREFIX + text]);
  });

  it("keeps the name on one line", () => {
    expect(planned("hi", "Ana\n\n# <b>B")).toEqual(["**Ana # \\<b>B** · 2026-11-27 14:05 UTC\n\nhi"]);
  });
});

describe("dryRun", () => {
  const ignored = (change: (state: BoardState) => void, name = "Ana"): number => {
    const state = full();
    change(state);
    return dryRun(planImport(state, counter()), name);
  };

  it("counts a card whose start is after its due date", () => {
    expect(ignored((s) => Object.assign(s.cards.card0000003 as Card, { startDate: "2026-12-02", dueDate: "2026-12-01" }))).toBe(1);
  });

  it("counts one dependency of a cycle, which the new room refuses", () => {
    expect(ignored((s) => Object.assign(s.cards.card0000003 as Card, { blockedBy: ["card0000001"] }))).toBe(1);
  });

  it("counts texts that are too long or empty", () => {
    expect(ignored((s) => Object.assign(s.cards.card0000002 as Card, { description: "x".repeat(20_001) }))).toBe(1);
    expect(ignored((s) => ((s.cards.card0000001 as Card).links = [{ linkId: "link0000001", url: "ftp://a.b", title: "" }]))).toBe(1);
  });

  it("counts the person who moves the board when the name does not fit", () => {
    expect(ignored(() => {}, "")).toBe(1);
  });

  it("takes a board of 1000 cards in one go", () => {
    const state = full();
    for (let i = 0; i < 996; i++) {
      const cardId = `big${String(i).padStart(8, "0")}`;
      state.cards[cardId] = card("colB0000001", `Card ${i}`, { description: "x" });
      state.columns[1]?.cards.push(cardId);
    }
    const plan = planImport(state, counter());
    expect(dryRun(plan, "Ana")).toBe(0);
    expect(rebuild(plan).columns[1]?.cards).toHaveLength(997);
  });
});
