// @vitest-environment node
import { describe, expect, it } from "vitest";
import { codePoints, trimAscii, trimName, validatePayload, validDate, validMemberId, validShortId } from "./validate";

const ana = "memberAna01";

function pl(type: string, by: string, data: unknown, v = 1, at = 1795770000000): unknown {
  return { v, type, by, at, data };
}

describe("validatePayload", () => {
  const valid: Array<[string, unknown]> = [
    ["room.created", pl("room.created", ana, { name: "R", columns: [{ columnId: "colTodo0001", title: "To do", done: false }] })],
    ["room.renamed", pl("room.renamed", ana, { name: "R2" })],
    ["member.joined", pl("member.joined", ana, { memberId: "memberAna01", name: "Ana", kind: "human" })],
    ["member.joined token", pl("member.joined", "tok_" + "A".repeat(11), { memberId: "tok_" + "A".repeat(11), name: "Bot", kind: "agent" })],
    ["member.renamed", pl("member.renamed", ana, { memberId: "memberAna01", name: "Ana B" })],
    ["column.created", pl("column.created", ana, { columnId: "colExtra001", title: "X", after: null })],
    ["column.renamed", pl("column.renamed", ana, { columnId: "colExtra001", title: "Y" })],
    ["column.moved", pl("column.moved", ana, { columnId: "colExtra001", after: "colTodo0001" })],
    ["column.updated done", pl("column.updated", ana, { columnId: "colExtra001", done: true })],
    ["column.updated limit 5.0", pl("column.updated", ana, { columnId: "colExtra001", limit: 5.0 })],
    ["column.updated limit null", pl("column.updated", ana, { columnId: "colExtra001", limit: null })],
    ["column.deleted", pl("column.deleted", ana, { columnId: "colExtra001" })],
    ["card.created", pl("card.created", ana, { cardId: "card0000001", columnId: "colTodo0001", title: "T", after: null })],
    ["card.moved", pl("card.moved", ana, { cardId: "card0000001", columnId: "colTodo0001", after: null })],
    ["card.updated", pl("card.updated", ana, { cardId: "card0000001", title: "T2", description: "d", priority: "urgent", startDate: "2026-01-01", dueDate: "2026-01-02" })],
    ["card.updated due null", pl("card.updated", ana, { cardId: "card0000001", dueDate: null })],
    ["card.archived", pl("card.archived", ana, { cardId: "card0000001" })],
    ["card.restored", pl("card.restored", ana, { cardId: "card0000001" })],
    ["card.deleted", pl("card.deleted", ana, { cardId: "card0000001" })],
    ["checklist.added after null", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "Alpha", after: null })],
    ["checklist.added after id", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "Alpha", after: "item0000002" })],
    ["checklist.updated text", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", text: "Beta" })],
    ["checklist.updated done", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", done: true })],
    ["checklist.updated both", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", text: "Beta", done: false })],
    ["checklist.moved", pl("checklist.moved", ana, { cardId: "card0000001", itemId: "item0000001", after: null })],
    ["checklist.deleted", pl("checklist.deleted", ana, { cardId: "card0000001", itemId: "item0000001" })],
    ["comment.added", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "Hello **team**" })],
    ["comment.added padded text", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "  Padded  " })],
    ["comment.added 5000 text", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "x".repeat(5000) })],
    ["comment.edited", pl("comment.edited", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "Edited" })],
    ["comment.deleted", pl("comment.deleted", ana, { cardId: "card0000001", commentId: "cmt00000001" })],
    ["card.assigned ai", pl("card.assigned", ana, { cardId: "card0000001", memberId: "ai" })],
    ["card.assigned member", pl("card.assigned", ana, { cardId: "card0000001", memberId: "memberBo001" })],
    ["card.assigned tok_", pl("card.assigned", ana, { cardId: "card0000001", memberId: "tok_abcdefghijk" })],
    ["card.unassigned", pl("card.unassigned", ana, { cardId: "card0000001", memberId: "ai" })],
    ["label.created", pl("label.created", ana, { labelId: "label000001", name: "Bug", color: "red" })],
    ["label.created padded name", pl("label.created", ana, { labelId: "label000001", name: "  Padded  ", color: "gray" })],
    ["label.updated name", pl("label.updated", ana, { labelId: "label000001", name: "Bug report" })],
    ["label.updated color", pl("label.updated", ana, { labelId: "label000001", color: "teal" })],
    ["label.updated both", pl("label.updated", ana, { labelId: "label000001", name: "Bug report", color: "teal" })],
    ["label.deleted", pl("label.deleted", ana, { labelId: "label000001" })],
    ["card.labeled", pl("card.labeled", ana, { cardId: "card0000001", labelId: "label000001" })],
    ["card.unlabeled", pl("card.unlabeled", ana, { cardId: "card0000001", labelId: "label000001" })],
    ["link.added", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "https://example.com/docs", title: "Docs" })],
    ["link.added empty title", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "https://a.b", title: "" })],
    ["link.added padded", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "  https://a.b  ", title: "  Padded  " })],
    ["link.deleted", pl("link.deleted", ana, { cardId: "card0000001", linkId: "link0000001" })],
    ["dependency.added", pl("dependency.added", ana, { cardId: "card0000001", blockedBy: "card0000002" })],
    ["dependency.removed", pl("dependency.removed", ana, { cardId: "card0000001", blockedBy: "card0000002" })],
  ];
  for (const [name, payload] of valid) {
    it(`accepts ${name}`, () => {
      expect(validatePayload(payload).ok).toBe(true);
    });
  }

  const invalid: Array<[string, unknown]> = [
    ["v 2", pl("room.renamed", ana, { name: "x" }, 2)],
    ["unknown type", pl("card.exploded", ana, { cardId: "card0000001" })],
    ["by ai", pl("card.deleted", "ai", { cardId: "card0000001" })],
    ["by short", pl("card.deleted", "abc", { cardId: "card0000001" })],
    ["at negative", pl("card.deleted", ana, { cardId: "card0000001" }, 1, -1)],
    ["at float", pl("card.deleted", ana, { cardId: "card0000001" }, 1, 1.5)],
    ["data not object", pl("card.updated", ana, [1])],
    ["data missing", { v: 1, type: "card.updated", by: ana, at: 1 }],
    ["not an object", "nope"],
    ["room.created no columns", pl("room.created", ana, { name: "R", columns: [] })],
    ["room.created dup column id", pl("room.created", ana, { name: "R", columns: [
      { columnId: "colTodo0001", title: "A", done: false },
      { columnId: "colTodo0001", title: "B", done: false },
    ] })],
    ["room name 101", pl("room.renamed", ana, { name: "x".repeat(101) })],
    ["member name 41", pl("member.joined", ana, { memberId: "memberAna01", name: "x".repeat(41), kind: "human" })],
    ["bad kind", pl("member.joined", ana, { memberId: "memberAna01", name: "A", kind: "robot" })],
    ["column title 61", pl("column.created", ana, { columnId: "colExtra001", title: "x".repeat(61), after: null })],
    ["card title 201", pl("card.created", ana, { cardId: "card0000001", columnId: "colTodo0001", title: "x".repeat(201), after: null })],
    ["card title empty after trim", pl("card.created", ana, { cardId: "card0000001", columnId: "colTodo0001", title: "  ", after: null })],
    ["description 20001", pl("card.updated", ana, { cardId: "card0000001", description: "x".repeat(20001) })],
    ["bad card id", pl("card.created", ana, { cardId: "card00001", columnId: "colTodo0001", title: "T", after: null })],
    ["after missing key", pl("card.created", ana, { cardId: "card0000001", columnId: "colTodo0001", title: "T" })],
    ["after bad id", pl("card.created", ana, { cardId: "card0000001", columnId: "colTodo0001", title: "T", after: "x" })],
    ["column.updated no optional", pl("column.updated", ana, { columnId: "colTodo0001" })],
    ["limit 0", pl("column.updated", ana, { columnId: "colTodo0001", limit: 0 })],
    ["limit 1000", pl("column.updated", ana, { columnId: "colTodo0001", limit: 1000 })],
    ["limit 1.5", pl("column.updated", ana, { columnId: "colTodo0001", limit: 1.5 })],
    ["limit string", pl("column.updated", ana, { columnId: "colTodo0001", limit: "5" })],
    ["limit true", pl("column.updated", ana, { columnId: "colTodo0001", limit: true })],
    ["dependency.added bad cardId", pl("dependency.added", ana, { cardId: "x", blockedBy: "card0000001" })],
    ["card.archived bad cardId", pl("card.archived", ana, { cardId: "x" })],
    ["card.archived missing cardId", pl("card.archived", ana, {})],
    ["card.restored bad cardId", pl("card.restored", ana, { cardId: 5 })],
    ["card.restored missing cardId", pl("card.restored", ana, {})],
    ["dependency.added missing blockedBy", pl("dependency.added", ana, { cardId: "card0000001" })],
    ["dependency.removed bad blockedBy", pl("dependency.removed", ana, { cardId: "card0000001", blockedBy: "nope" })],
    ["done not bool", pl("column.updated", ana, { columnId: "colTodo0001", done: "yes" })],
    ["card.updated no field", pl("card.updated", ana, { cardId: "card0000001" })],
    ["bad priority", pl("card.updated", ana, { cardId: "card0000001", priority: "critical" })],
    ["date 2026-02-30", pl("card.updated", ana, { cardId: "card0000001", dueDate: "2026-02-30" })],
    ["date wrong shape", pl("card.updated", ana, { cardId: "card0000001", dueDate: "2026-1-1" })],
    ["start after due in one update", pl("card.updated", ana, { cardId: "card0000001", startDate: "2026-02-02", dueDate: "2026-02-01" })],
    ["checklist.added missing cardId", pl("checklist.added", ana, { itemId: "item0000001", text: "A", after: null })],
    ["checklist.added bad cardId", pl("checklist.added", ana, { cardId: "nope", itemId: "item0000001", text: "A", after: null })],
    ["checklist.added missing itemId", pl("checklist.added", ana, { cardId: "card0000001", text: "A", after: null })],
    ["checklist.added bad itemId", pl("checklist.added", ana, { cardId: "card0000001", itemId: "short", text: "A", after: null })],
    ["checklist.added missing text", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", after: null })],
    ["checklist.added empty text", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "  ", after: null })],
    ["checklist.added text 501", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "x".repeat(501), after: null })],
    ["checklist.added after missing key", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "A" })],
    ["checklist.added after bad id", pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "A", after: "x" })],
    ["checklist.updated no field", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001" })],
    ["checklist.updated text empty", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", text: " " })],
    ["checklist.updated text 501", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", text: "x".repeat(501) })],
    ["checklist.updated done not bool", pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", done: "yes" })],
    ["checklist.moved after missing key", pl("checklist.moved", ana, { cardId: "card0000001", itemId: "item0000001" })],
    ["checklist.moved after bad id", pl("checklist.moved", ana, { cardId: "card0000001", itemId: "item0000001", after: 5 })],
    ["checklist.moved bad itemId", pl("checklist.moved", ana, { cardId: "card0000001", itemId: "x", after: null })],
    ["checklist.deleted missing itemId", pl("checklist.deleted", ana, { cardId: "card0000001" })],
    ["comment.added missing cardId", pl("comment.added", ana, { commentId: "cmt00000001", text: "Hi" })],
    ["comment.added bad cardId", pl("comment.added", ana, { cardId: "nope", commentId: "cmt00000001", text: "Hi" })],
    ["comment.added missing commentId", pl("comment.added", ana, { cardId: "card0000001", text: "Hi" })],
    ["comment.added bad commentId", pl("comment.added", ana, { cardId: "card0000001", commentId: "short", text: "Hi" })],
    ["comment.added missing text", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001" })],
    ["comment.added text not a string", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: 7 })],
    ["comment.added empty text", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "   " })],
    ["comment.added text 5001", pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "x".repeat(5001) })],
    ["comment.edited missing text", pl("comment.edited", ana, { cardId: "card0000001", commentId: "cmt00000001" })],
    ["comment.edited text empty", pl("comment.edited", ana, { cardId: "card0000001", commentId: "cmt00000001", text: " " })],
    ["comment.edited bad commentId", pl("comment.edited", ana, { cardId: "card0000001", commentId: "x", text: "Hi" })],
    ["comment.deleted bad cardId", pl("comment.deleted", ana, { cardId: "x", commentId: "cmt00000001" })],
    ["comment.deleted missing commentId", pl("comment.deleted", ana, { cardId: "card0000001" })],
    ["card.assigned missing cardId", pl("card.assigned", ana, { memberId: "ai" })],
    ["card.assigned missing memberId", pl("card.assigned", ana, { cardId: "card0000001" })],
    ["card.assigned empty memberId", pl("card.assigned", ana, { cardId: "card0000001", memberId: "" })],
    ["card.assigned short memberId", pl("card.assigned", ana, { cardId: "card0000001", memberId: "x" })],
    ["card.assigned bare tok_", pl("card.assigned", ana, { cardId: "card0000001", memberId: "tok_" })],
    ["card.assigned short tok_", pl("card.assigned", ana, { cardId: "card0000001", memberId: "tok_abcdefghij" })],
    ["card.assigned memberId not a string", pl("card.assigned", ana, { cardId: "card0000001", memberId: 9 })],
    ["card.assigned AI case", pl("card.assigned", ana, { cardId: "card0000001", memberId: "AI" })],
    ["card.unassigned bad cardId", pl("card.unassigned", ana, { cardId: "x", memberId: "ai" })],
    ["label.created bad labelId", pl("label.created", ana, { labelId: "x", name: "Bug", color: "red" })],
    ["label.created missing name", pl("label.created", ana, { labelId: "label000001", color: "red" })],
    ["label.created empty name", pl("label.created", ana, { labelId: "label000001", name: "  ", color: "red" })],
    ["label.created name 41", pl("label.created", ana, { labelId: "label000001", name: "x".repeat(41), color: "red" })],
    ["label.created bad color", pl("label.created", ana, { labelId: "label000001", name: "Bug", color: "mauve" })],
    ["label.created missing color", pl("label.created", ana, { labelId: "label000001", name: "Bug" })],
    ["label.updated no field", pl("label.updated", ana, { labelId: "label000001" })],
    ["label.updated empty name", pl("label.updated", ana, { labelId: "label000001", name: " " })],
    ["label.updated bad color", pl("label.updated", ana, { labelId: "label000001", color: "chartreuse" })],
    ["label.deleted bad labelId", pl("label.deleted", ana, { labelId: "nope" })],
    ["card.labeled missing labelId", pl("card.labeled", ana, { cardId: "card0000001" })],
    ["card.labeled bad cardId", pl("card.labeled", ana, { cardId: "x", labelId: "label000001" })],
    ["card.unlabeled missing cardId", pl("card.unlabeled", ana, { labelId: "label000001" })],
    ["link.added bad cardId", pl("link.added", ana, { cardId: "x", linkId: "link0000001", url: "https://a.b", title: "" })],
    ["link.added missing url", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", title: "" })],
    ["link.added bad url", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "javascript:alert(1)", title: "" })],
    ["link.added missing title", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "https://a.b" })],
    ["link.added title 201", pl("link.added", ana, { cardId: "card0000001", linkId: "link0000001", url: "https://a.b", title: "x".repeat(201) })],
    ["link.deleted missing linkId", pl("link.deleted", ana, { cardId: "card0000001" })],
  ];
  for (const [name, payload] of invalid) {
    it(`rejects ${name}`, () => {
      const r = validatePayload(payload);
      expect(r.ok).toBe(false);
    });
  }

  it("checklist rejection reasons name the offending field (P2-06)", () => {
    const cases: Array<[unknown, string]> = [
      [pl("checklist.added", ana, { cardId: "nope", itemId: "item0000001", text: "A", after: null }), "cardId"],
      [pl("checklist.added", ana, { cardId: "card0000001", itemId: "short", text: "A", after: null }), "itemId"],
      [pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "  ", after: null }), "text"],
      [pl("checklist.added", ana, { cardId: "card0000001", itemId: "item0000001", text: "A", after: "x" }), "after"],
      [pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001" }), "text or done"],
      [pl("checklist.updated", ana, { cardId: "card0000001", itemId: "item0000001", done: "yes" }), "done"],
      [pl("comment.added", ana, { commentId: "cmt00000001", text: "Hi" }), "cardId"],
      [pl("comment.added", ana, { cardId: "card0000001", commentId: "short", text: "Hi" }), "commentId"],
      [pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: "  " }), "text"],
      [pl("comment.added", ana, { cardId: "card0000001", commentId: "cmt00000001", text: 5 }), "text"],
    ];
    for (const [payload, field] of cases) {
      const r = validatePayload(payload);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(field);
    }
  });

  it("reasons never contain user text", () => {
    const secret = "SECRET-TITLE-";
    const r = validatePayload(pl("card.created", ana, {
      cardId: "card0000001",
      columnId: "colTodo0001",
      title: secret + "x".repeat(300),
      after: null,
    }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toContain(secret);
  });
});

describe("field helpers", () => {
  it("trimAscii trims only ASCII whitespace", () => {
    expect(trimAscii(" x ")).toBe(" x "); // no-break spaces kept
    expect(trimAscii(" \t x \n\r\v\f")).toBe("x");
    expect(trimAscii("　x　")).toBe("　x　"); // U+3000 kept
  });

  it("trimAscii of only whitespace is empty", () => {
    expect(trimAscii("")).toBe("");
    expect(trimAscii(" \t\n\v\f\r ")).toBe("");
  });

  it("trimName gives a name that shows nothing as an empty one; every other name stays as it is", () => {
    // Zero-width space, no-break space, word joiner and soft hyphen, Hangul filler, empty Braille cell, a tag character.
    for (const s of ["", " \t", "\u200b", "\u00a0\u3000", "\u2060\u00ad", "\u3164", "\u2800", "\u{e0041}", "\u0007"]) expect(trimName(s)).toBe("");
    for (const s of ["Ana", "李", "🚀", "-", "\u200bA", "👩\u200d💻", "عمر", "٣"]) expect(trimName(` ${s}\n`)).toBe(s);
    // Only the forms ask for it: an event of another client with such a name is valid.
    expect(validatePayload(pl("room.renamed", ana, { name: "\u200b" })).ok).toBe(true);
  });

  // The trim runs before the length check, so its cost must not grow with the square of an inner
  // run of whitespace (reducer-3, websec-02). The minimum of 5 runs measures the code, not the
  // machine; the regex this replaced took seconds.
  it("a long inner run of whitespace costs linear time", () => {
    const inner = `a${" ".repeat(48_900)}b`;
    const big = pl("room.renamed", ana, { name: inner });
    const description = pl("card.updated", ana, { cardId: "card0000001", description: `a${" ".repeat(19_998)}b` });
    let elapsed = Infinity;
    for (let k = 0; k < 5; k++) {
      const start = performance.now();
      expect(trimAscii(inner)).toBe(inner);
      expect(validatePayload(big)).toEqual({ ok: false, reason: "name too long" });
      expect(validatePayload(description).ok).toBe(true);
      elapsed = Math.min(elapsed, performance.now() - start);
      if (elapsed > 1000) break; // already failed: do not wait for the other runs
    }
    expect(elapsed).toBeLessThan(50);
  });

  it("codePoints counts code points, not UTF-16 units", () => {
    expect(codePoints("🚀")).toBe(1);
    expect(codePoints("a🚀b")).toBe(3);
  });

  it("validDate checks the real calendar", () => {
    expect(validDate("2026-02-28")).toBe(true);
    expect(validDate("2026-02-30")).toBe(false);
    expect(validDate("2024-02-29")).toBe(true);
    expect(validDate("2023-02-29")).toBe(false);
    expect(validDate("2026-1-1")).toBe(false);
    expect(validDate("2026-13-01")).toBe(false);
  });

  it("validDate accepts years 0001-9999 (P2-10: year 0000 refused like Go IsCalendarDate)", () => {
    expect(validDate("0000-01-01")).toBe(false);
    expect(validDate("0001-01-01")).toBe(true);
    expect(validDate("0099-12-31")).toBe(true);
    expect(validDate("0100-01-01")).toBe(true);
    expect(validDate("2026-00-10")).toBe(false);
    expect(validDate("20260101")).toBe(false);
  });

  it("id validators", () => {
    expect(validMemberId("memberAna01")).toBe(true);
    expect(validMemberId("tok_" + "A".repeat(11))).toBe(true);
    expect(validMemberId("ai")).toBe(false);
    expect(validShortId("colTodo0001")).toBe(true);
    expect(validShortId("colTodo001")).toBe(false);
  });
});
