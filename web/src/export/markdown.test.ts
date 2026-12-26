import { describe, expect, it } from "vitest";
import { initialState } from "../model/reducer";
import type { BoardState, Card } from "../model/types";
import { boardToMarkdown, fmtTime } from "./markdown";

const ANA = "constructor"; // a valid id that is also a name in Object.prototype
const BOT = "tok_AAAAAAAAAAA";
const T = Date.UTC(2026, 10, 27, 14, 5, 59);
const MIN = 60_000;

function card(columnId: string, title: string, fields: Partial<Card> = {}): Card {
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
    createdAt: T,
    history: [{ seq: 2, type: "card.created", by: ANA, at: T }],
    ...fields,
  };
}

// one returns a board with one column and this card.
function one(fields: Partial<Card>, title = "Card"): BoardState {
  const state = initialState();
  state.name = "Plan";
  state.members[ANA] = { name: "Ana", kind: "human" };
  state.columns = [{ columnId: "colA0000001", title: "To do", done: false, limit: null, cards: ["card0000001"] }];
  state.cards.card0000001 = card("colA0000001", title, fields);
  return state;
}

function full(): BoardState {
  const state = one({
    description: "First *line*\n\n- a list",
    priority: "high",
    startDate: "2026-11-01",
    dueDate: "2026-11-30",
    assignees: [ANA, "ai", BOT],
    labels: ["label000001", "label000002"],
    blockedBy: ["card0000002", "card0000009"],
    checklist: [{ itemId: "item0000001", text: "wash", done: true }, { itemId: "item0000002", text: "dry", done: false }],
    links: [
      { linkId: "link0000001", url: "https://example.com/a_b?x=1", title: "Docs" },
      { linkId: "link0000002", url: "http://example.com", title: "" },
    ],
    comments: [
      { commentId: "comm0000001", by: BOT, at: T + MIN, text: "one\n\ntwo", edited: true },
      { commentId: "comm0000002", by: "gone0000001", at: T + 2 * MIN, text: "hi", edited: false },
    ],
    history: [
      { seq: 2, type: "card.created", by: ANA, at: T },
      { seq: 9, type: "card.assigned", by: BOT, at: T + 3 * MIN },
    ],
  }, "Fix\r\nlogin");
  state.members[BOT] = { name: "Claude backend", kind: "agent" };
  state.labels.label000001 = { name: "ui", color: "blue" };
  state.labels.label000002 = { name: "Bug", color: "red" };
  state.columns[0]?.cards.push("card0000002");
  state.columns.push({ columnId: "colB0000001", title: "Done", done: true, limit: 5, cards: ["card0000003"] });
  state.columns.push({ columnId: "colC0000001", title: "Later", done: false, limit: null, cards: [] });
  state.cards.card0000002 = card("colA0000001", "Second");
  state.cards.card0000003 = card("colB0000001", "Third", { createdBy: "gone0000001" });
  state.cards.card0000009 = card("colZ0000001", "Old", {
    archived: true,
    history: [{ seq: 3, type: "column.deleted", by: ANA, at: T + MIN }],
  });
  state.lastSeq = 42;
  return state;
}

const EXPECTED = `# Plan

Exported from Kanished on 2026-11-27 14:05 UTC. Board state up to change #42.

## Members

- Ana (person)
- Claude backend (agent)

## Labels

- Bug (red)
- ui (blue)

## To do

### Fix login

- Id: card0000001
- Priority: High
- Start: 2026-11-01
- Due: 2026-11-30
- Assignees: Ana, Any agent, Claude backend
- Labels: ui, Bug
- Blocked by: Second (card0000002), Old (card0000009)
- Created by Ana on 2026-11-27 14:05 UTC

First *line*

- a list

#### Checklist

- [x] wash
- [ ] dry

#### Links

- Docs — https://example.com/a_b?x=1
- http://example.com

#### Comments

- Claude backend, 2026-11-27 14:06 UTC (edited): one
  
  two
- Unknown member, 2026-11-27 14:07 UTC: hi

#### History

2 changes. First: card.created by Ana on 2026-11-27 14:05 UTC. Last: card.assigned by Claude backend on 2026-11-27 14:08 UTC.

### Second

- Id: card0000002
- Created by Ana on 2026-11-27 14:05 UTC

#### History

1 change. First: card.created by Ana on 2026-11-27 14:05 UTC. Last: card.created by Ana on 2026-11-27 14:05 UTC.

## Done

Done column. Card limit: 5.

### Third

- Id: card0000003
- Created by Unknown member on 2026-11-27 14:05 UTC

#### History

1 change. First: card.created by Ana on 2026-11-27 14:05 UTC. Last: card.created by Ana on 2026-11-27 14:05 UTC.

## Later

No cards.

## Archived cards

### Old

- Id: card0000009
- Column: (deleted)
- Created by Ana on 2026-11-27 14:05 UTC

#### History

Last 1 change. First: column.deleted by Ana on 2026-11-27 14:06 UTC. Last: column.deleted by Ana on 2026-11-27 14:06 UTC.
`;

const md = (state: BoardState, includeArchived = true): string => boardToMarkdown(state, { exportedAt: T, includeArchived });

describe("boardToMarkdown", () => {
  it("writes the whole board", () => {
    expect(md(full())).toBe(EXPECTED);
  });

  it("leaves the archived cards out when they are not wanted, and the section when there are none", () => {
    const upTo = EXPECTED.indexOf("\n## Archived cards");
    expect(md(full(), false)).toBe(EXPECTED.slice(0, upTo));
    expect(md(one({}))).not.toContain("Archived");
  });

  it("names the column of an archived card and puts the newest first", () => {
    const state = one({});
    const at = (n: number) => [{ seq: n, type: "card.archived", by: ANA, at: T + n }];
    state.cards.card0000002 = card("colA0000001", "Old one", { archived: true, history: at(5) });
    state.cards.card0000003 = card("colA0000001", "New one", { archived: true, history: at(9) });
    const text = md(state);
    expect(text).toContain("### New one\n\n- Id: card0000003\n- Column: To do\n");
    expect(text.indexOf("### New one")).toBeLessThan(text.indexOf("### Old one"));
  });

  it("writes an empty board without lists of nothing", () => {
    const state = initialState();
    state.columns = [
      { columnId: "colA0000001", title: "To do", done: false, limit: null, cards: [] },
      { columnId: "colB0000001", title: "Done", done: true, limit: null, cards: [] },
    ];
    expect(md(state)).toBe(`# Unnamed room

Exported from Kanished on 2026-11-27 14:05 UTC. Board state up to change #0.

## To do

No cards.

## Done

Done column.

No cards.
`);
  });

  it("marks revoked agents, and names an agent and a person that left no name", () => {
    const state = full();
    delete state.members[BOT];
    const text = boardToMarkdown(state, { exportedAt: T, includeArchived: true, revoked: (id) => id === BOT });
    expect(text).toContain("- Assignees: Ana, Any agent, Agent (revoked)\n");
    expect(text).toContain("- Agent (revoked), 2026-11-27 14:06 UTC (edited): one");
    expect(text).toContain("Last: card.assigned by Agent (revoked) on ");
  });

  it("says that the first changes are missing when the board kept only the newest 100", () => {
    const history = Array.from({ length: 100 }, (_, i) => ({ seq: i + 9, type: "card.updated", by: ANA, at: T }));
    expect(md(one({ history }))).toContain("\nLast 100 changes. First: card.updated by Ana on ");
  });

  it("writes no history for a card that has none", () => {
    expect(md(one({ history: [] }))).not.toContain("History");
  });

  it("keeps every name on one line and shows HTML in it as text", () => {
    const state = one({
      labels: ["label000001"],
      assignees: [ANA],
      blockedBy: ["card0000002"],
      checklist: [{ itemId: "item0000001", text: "a\u2028b\u0085c\u2029d", done: false }],
      links: [{ linkId: "link0000001", url: "https://x.y/<script>\u00a0\u0001", title: "t\n<!-- t" }],
    }, "Use <template>, `<b>` and a < b\n\n## Not a column");
    state.name = "A\nB";
    state.members[ANA] = { name: "Ana\n# X", kind: "human" };
    state.labels.label000001 = { name: "l\rm", color: "red" };
    if (state.columns[0]) state.columns[0].title = "To\n\ndo";
    state.cards.card0000002 = card("colA0000001", "Old\n`one", { archived: true });
    const text = md(state);
    expect(text).toMatch(/^# A B\n/);
    expect(text).toContain("\n## To do\n");
    expect(text).toContain("\n- Ana # X (person)\n");
    expect(text).toContain("\n### Use \\<template>, `<b>` and a < b ## Not a column\n");
    expect(text).toContain("\n- [ ] a b c d\n");
    expect(text).toContain("\n- l m (red)\n");
    expect(text).toContain("\n- Labels: l m\n");
    expect(text).toContain("\n- t \\<!-- t — https://x.y/%3Cscript>%C2%A0%01\n");
    expect(text).toContain("\n- Assignees: Ana # X\n");
    expect(text).toContain("\n- Blocked by: Old \\`one (card0000002)\n"); // the backtick cannot pair with one of another name
    expect(text).toContain("\n### Old \\`one\n\n- Id: card0000002\n- Column: To do\n");
  });

  it("opens no code block with a name at the start of a list entry", () => {
    const state = one({});
    state.members[ANA] = { name: "> ~~~", kind: "human" };
    state.members[BOT] = { name: "```", kind: "agent" };
    expect(md(state)).toContain("\n- > \\~~~ (person)\n- \\`\\`\\` (agent)\n");
  });

  // description returns what the file has between the facts of the card and its history.
  const description = (text: string): string =>
    /- Created by .*\n\n([^]*)\n\n#### History/.exec(md(one({ description: text })))?.[1] ?? "";

  it("leaves a description as it is", () => {
    const text = "# Head\n\n*a* [b](https://c.d) <https://e.f> 1 < 2\n\n```html\n<b>x</b>\n```\n\n    end";
    expect(description(text)).toBe(text);
  });

  const quoted = (text: string): string => text.split("\n").map((line) => `> ${line}`).join("\n");

  it("quotes a description with an open code block, so that the next card is not code", () => {
    for (const text of ["a\n```js\nlet x;", "```\n~~~\nx", "~~~~\n```\n~~~", "```\nx\n``` y", "```\nx\n```\u00a0", "```\nx\n```\u2028"]) {
      expect(description(text)).toBe(quoted(text));
    }
    for (const text of ["```\nx\n``` y\n````", "```\nx\n``` \t", "```a``` b\nc", "~~~ `\nx\n~~~", "- ```a\u2028`\nx"]) {
      expect(description(text)).toBe(text);
    }
  });

  it("quotes a description with a fence that is indented, in a list or in a quotation", () => {
    for (const text of [
      "Steps:\n\n- ```sh\n  make\n  ```\n\nThen done.", "1. ```\n   make\n   ```\n\nThen done.", "* ~~~\n  x\n  ~~~\nend",
      "- ```\nx", "* ```\nx", "+ ```\nx", "1. ```\nx", "2) ```\nx",
      "  ```\nlet x;\n  ```", "    ```\nx", "\t~~~\nx\n~~~", "> ```\n> x", "```\nx\n\t```\ny", "```a|b\n-|-\n```",
    ]) expect(description(text)).toBe(quoted(text));
  });

  it("shows HTML around such a fence as text, and leaves the fence", () => {
    expect(description("```\n<a>\n```\n- ~~~ <b>\n  <c>\n  ~~~\n```\n<d>\n```\n`<e>`"))
      .toBe("> ```\n> <a>\n> ```\n> - ~~~ \\<b>\n>   \\<c>\n>   ~~~\n> ```\n> \\<d>\n> ```\n> `<e>`");
    expect(description("```\n\t```\n<b>")).toBe("> ```\n> \t```\n> \\<b>"); // behind "> " the tab is two spaces
  });

  it("trusts inline code only where every reader sees it", () => {
    for (const [text, want] of [
      ["<B>", "\\<B>"],
      ["`<img>``", "\\`\\<img>\\`\\`"],
      ["[a https://b](c '`') <i> `", "[a https://b](c '\\`') \\<i> \\`"],
      ["https://a](b)`c <i> `", "https://a](b)\\`c \\<i> \\`"],
      ["a `b\nc` <i> `", "a \\`b\nc` <i> `"], // now the last two are a pair
      ["\\`<i>`", "\\`\\<i>\\`"],
      ["` | <i> `", "\\` | \\<i> \\`"],
      ["[a](x`y) <i> `", "[a](x\\`y) \\<i> \\`"],
      ["[a](x\\)`y) <i> `", "[a](x\\)\\`y) \\<i> \\`"],
      ["[a][x`y] <i> `", "[a][x\\`y] \\<i> \\`"],
      ["https://a.b/`c <i> `", "https://a.b/\\`c \\<i> \\`"],
      ["WWW.a.b/`c <i> `", "WWW.a.b/\\`c \\<i> \\`"],
      ["[a](b) [c][d] http://e.f `<i>` | `http://g.h/`", "[a](b) [c][d] http://e.f `<i>` | `http://g.h/`"],
      ["``a` b``\n`c", "``a` b``\n`c"], // no HTML, nothing to do
    ] as const) expect(description(text)).toBe(want);
  });

  it("shows HTML of a description as text, but leaves code alone", () => {
    expect(description("<!-- a\n<?php\n<details>\r\n`<b>` \\<i> </p>\n```\n<b>\n```\n<U>"))
      .toBe("\\<!-- a\n\\<?php\n\\<details>\n`<b>` \\<i> \\</p>\n```\n<b>\n```\n\\<U>");
  });

  it("keeps a comment inside its entry, whatever line breaks and code it has", () => {
    const comment = (id: string, text: string) => ({ commentId: id, by: ANA, at: T, text, edited: false });
    const text = md(one({
      comments: [comment("comm0000001", "a\r\nb\rc <b>"), comment("comm0000002", "```js\n<x>"), comment("comm0000003", "z"),
        comment("comm0000004", "~~~\ny\n~~~"), comment("comm0000005", "  ```\nx\n```"),
        comment("comm0000006", "```\n<y>\n```")],
    }));
    expect(text).toContain(`#### Comments

- Ana, 2026-11-27 14:05 UTC: a
  b
  c \\<b>
- Ana, 2026-11-27 14:05 UTC:
  > \`\`\`js
  > <x>
- Ana, 2026-11-27 14:05 UTC: z
- Ana, 2026-11-27 14:05 UTC:
  ~~~
  y
  ~~~
- Ana, 2026-11-27 14:05 UTC:
  >   \`\`\`
  > x
  > \`\`\`
- Ana, 2026-11-27 14:05 UTC:
  \`\`\`
  <y>
  \`\`\`

`);
  });

  it("skips a card id without a card and names a blocker and a label that are gone", () => {
    const state = one({ blockedBy: ["card0000007", "constructor"], labels: ["label000009", "constructor"] });
    state.labels = {};
    state.cards = Object.fromEntries(Object.entries(state.cards)); // a plain object, which has a "constructor"
    state.columns[0]?.cards.push("constructor");
    const text = md(state);
    expect(text).toContain("- Blocked by: (deleted) (card0000007), (deleted) (constructor)\n");
    expect(text).toContain("- Labels: label000009, constructor\n");
    expect(text.match(/^### /gm)).toHaveLength(1);
  });
});

describe("fmtTime", () => {
  it("writes the time in UTC to the minute", () => {
    expect(fmtTime(0)).toBe("1970-01-01 00:00 UTC");
    expect(fmtTime(T)).toBe("2026-11-27 14:05 UTC");
    expect(fmtTime(Date.UTC(12026, 0, 2, 3, 4))).toBe("+012026-01-02 03:04 UTC");
  });

  it("does not throw for a time that no date holds", () => {
    expect(fmtTime(9e15)).toBe("");
  });
});
