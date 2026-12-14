import { describe, expect, it } from "vitest";
import { toTree } from "./tree";

describe("toTree", () => {
  it("merges adjacent text nodes into one string", () => {
    const div = document.createElement("div");
    div.append(document.createTextNode("a"), document.createTextNode("b"), document.createElement("br"));
    expect(toTree(div)).toEqual(["ab", { tag: "br" }]);
  });

  it("omits attrs when empty and children when empty", () => {
    const div = document.createElement("div");
    const span = document.createElement("span");
    div.append(span);
    expect(toTree(div)).toEqual([{ tag: "span" }]);
  });

  it("includes attrs and children when present, tag lowercased", () => {
    const div = document.createElement("div");
    const a = document.createElement("a");
    a.setAttribute("href", "https://x.y");
    a.setAttribute("target", "_blank");
    a.append(document.createTextNode("x"));
    div.append(a);
    expect(toTree(div)).toEqual([{ tag: "a", attrs: { href: "https://x.y", target: "_blank" }, children: ["x"] }]);
  });

  it("reads a fragment's children", () => {
    const frag = new DocumentFragment();
    const p = document.createElement("p");
    p.append(document.createTextNode("hi"));
    frag.append(p);
    expect(toTree(frag)).toEqual([{ tag: "p", children: ["hi"] }]);
  });
});
