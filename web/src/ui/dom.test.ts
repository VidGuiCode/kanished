import { describe, expect, it, vi } from "vitest";
import { clear, h, nextId, textButton } from "./dom";

describe("h", () => {
  it("creates the element and appends string children as text nodes", () => {
    const el = h("p", null, "hello", 42);
    expect(el.tagName).toBe("P");
    expect(el.textContent).toBe("hello42");
    expect(el.childNodes.length).toBe(2);
    expect(el.childNodes[0]?.nodeType).toBe(Node.TEXT_NODE);
  });

  it("appends Node children and skips null, undefined and false", () => {
    const b = h("b", null, "x");
    const el = h("div", null, b, null, undefined, false, "tail");
    expect(el.children.length).toBe(1);
    expect(el.textContent).toBe("xtail");
  });

  it("sets string and number attributes, empty attribute for true, skips false/null/undefined", () => {
    const el = h("a", { href: "/x", tabindex: 0, hidden: true, title: null, "data-n": undefined, "data-b": false }, "go");
    expect(el.getAttribute("href")).toBe("/x");
    expect(el.getAttribute("tabindex")).toBe("0");
    expect(el.hasAttribute("hidden")).toBe(true);
    expect(el.getAttribute("hidden")).toBe("");
    expect(el.hasAttribute("title")).toBe(false);
    expect(el.hasAttribute("data-n")).toBe(false);
    expect(el.hasAttribute("data-b")).toBe(false);
  });

  it("maps class and text specially", () => {
    const el = h("div", { class: "box", text: "hi" });
    expect(el.getAttribute("class")).toBe("box");
    expect(el.textContent).toBe("hi");
  });

  it("takes plain text as the class", () => {
    const el = h("p", "hint small", "hi");
    expect(el.getAttribute("class")).toBe("hint small");
    expect(el.getAttributeNames()).toEqual(["class"]);
    expect(el.textContent).toBe("hi");
    expect(h("button", "x").getAttribute("type")).toBe("button");
  });

  it("wires on listeners", () => {
    const onClick = vi.fn();
    const el = h("button", { on: { click: onClick } }, "b");
    el.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("makes a button that submits no form, unless another type is given", () => {
    expect(h("button").getAttribute("type")).toBe("button");
    expect(h("button", { class: "x" }, "b").getAttribute("type")).toBe("button");
    expect(h("button", { type: "submit" }).getAttribute("type")).toBe("submit");
    expect(h("input", { class: "x" }).hasAttribute("type")).toBe(false);
  });

  it("throws a TypeError for string on* attributes", () => {
    expect(() => h("div", { onclick: "alert(1)" } as never)).toThrow(TypeError);
    expect(() => h("div", { onload: "x" } as never)).toThrow(TypeError);
  });

  it("throws a TypeError for innerHTML, outerHTML and srcdoc keys", () => {
    expect(() => h("div", { innerHTML: "<b>x</b>" } as never)).toThrow(TypeError);
    expect(() => h("div", { outerHTML: "<b>x</b>" } as never)).toThrow(TypeError);
    expect(() => h("iframe", { srcdoc: "<b>x</b>" } as never)).toThrow(TypeError);
  });

  it("never parses text as HTML", () => {
    const el = h("p", null, "<b>x</b>");
    expect(el.querySelector("b")).toBeNull();
    expect(el.textContent).toBe("<b>x</b>");
  });
});

describe("textButton", () => {
  it("is a button that submits no form, with its look and its focus key only where it has them", () => {
    const onClick = vi.fn();
    const el = textButton("<b>Go", "secondary-button", onClick, "a:go");
    const attrs = (b: HTMLElement): unknown => Object.fromEntries([...b.attributes].map((a) => [a.name, a.value]));
    expect([el.tagName, el.textContent, el.children.length]).toEqual(["BUTTON", "<b>Go", 0]);
    expect(attrs(el)).toEqual({ type: "button", class: "secondary-button", "data-focus-key": "a:go" });
    el.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(attrs(textButton("Go", "", onClick))).toEqual({ type: "button" });
  });
});

describe("clear", () => {
  it("removes all children", () => {
    const el = h("div", null, h("span", null, "a"), "b");
    clear(el);
    expect(el.childNodes.length).toBe(0);
  });
});

describe("nextId", () => {
  it("starts with the name and is never the same twice, also for another name", () => {
    const ids = [nextId("title"), nextId("title"), nextId("field")];
    expect(ids).toEqual([expect.stringMatching(/^title-\d+$/), expect.stringMatching(/^title-\d+$/), expect.stringMatching(/^field-\d+$/)]);
    expect(new Set(ids.map((id) => id.replace(/^\D+/, ""))).size).toBe(3);
  });
});
