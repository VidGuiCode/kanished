// P2-FIX-54: a checklist item is Markdown on the card; History and Activity say its words without
// the marks. The expected words are written by hand; the second check holds them against what the
// card itself shows (markdown/render.ts).
import { describe, expect, it } from "vitest";
import { renderInline } from "../markdown/render";
import { describeEntry } from "./activity";
import { initialState } from "./reducer";

const line = (type: string, d: { name: string; from?: string; ticked?: boolean }): string => describeEntry(initialState(), { type }, "card", d);

describe("checklist items in History and Activity have no raw Markdown (P2-FIX-54)", () => {
  it.each([
    ["Ask **Marta** for the generator price", "Ask Marta for the generator price"],
    ["*one* _two_ __three__ ***four***", "one two three four"],
    ["**bold with *nested* words**", "bold with nested words"],
    ["**bold *both***", "bold both"],
    ["run `make **all**` now", "run make **all** now"],
    ["``a ` b``", "a ` b"],
    ["see [the *docs*](https://example.com/a_b_c)", "see the docs"],
    ["see <https://example.com/a_b_c>", "see https://example.com/a_b_c"],
    ["**https://example.com/a_b_c**", "https://example.com/a_b_c"],
    ["https://example.com/_a_ and _b_", "https://example.com/_a_ and b"],
    // Not Markdown: it stays as it was typed.
    ["2 * 3 * 4", "2 * 3 * 4"],
    ["the area x*y**2", "the area x*y**2"],
    ["rename snake_case_name", "rename snake_case_name"],
    ["an open **mark", "an open **mark"],
    ["an open `mark", "an open `mark"],
    ["\\*not emphasis\\*", "*not emphasis*"],
    ["<b>x</b> [a] (b)", "<b>x</b> [a] (b)"],
    ["***", "***"],
  ])("%s", (src, plain) => {
    expect(line("checklist.added", { name: src })).toBe(`added the checklist item “${plain}”`);
    expect(renderInline(src).textContent).toBe(plain);
  });

  it("a rename has both texts plain; a change of the marks alone names the item once", () => {
    expect(line("checklist.updated", { from: "Ask **Bo**", name: "Ask **Marta**" })).toBe("renamed the checklist item “Ask Bo” to “Ask Marta”");
    expect(line("checklist.updated", { from: "Ask Marta", name: "Ask **Marta**" })).toBe("updated the checklist item “Ask Marta”");
  });

  it("an item of several lines is one line, and one of nothing but marks stays as it was typed", () => {
    expect(line("checklist.added", { name: "Ask **Marta**\nand _Bo_" })).toBe("added the checklist item “Ask Marta and Bo”");
    expect(line("checklist.added", { name: "` `" })).toBe("added the checklist item “` `”");
  });

  it("the 60 characters are counted after the marks are gone", () => {
    expect(line("checklist.added", { name: `**${"x".repeat(60)}**` })).toBe(`added the checklist item “${"x".repeat(60)}”`);
  });

  it("only a checklist item is Markdown: a label keeps its characters", () => {
    expect(line("card.labeled", { name: "**bug**" })).toBe("added the label “**bug**”");
  });

  it("hostile text is read in linear time", () => {
    const start = performance.now();
    for (const src of ["*a ".repeat(166), "`".repeat(500), "[".repeat(500), "_*".repeat(250), "a* ".repeat(166)]) line("checklist.added", { name: src });
    expect(performance.now() - start).toBeLessThan(500);
  });
});
