import { afterEach, describe, expect, it, vi } from "vitest";
import { captureFocus, captureScroll, focusKeySelector, focusOr, isRebuilding, rebuilding, refocus, restoreFocus } from "./focus-keep";

function field(tag: "input" | "textarea", key?: string, value = "abcdef"): HTMLInputElement | HTMLTextAreaElement {
  const el = document.createElement(tag);
  if (key !== undefined) el.setAttribute("data-focus-key", key);
  el.value = value;
  return el;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("captureFocus", () => {
  it("returns null when nothing is focused", () => {
    const box = document.createElement("div");
    document.body.append(box);
    expect(captureFocus(box)).toBeNull();
  });

  it("returns null for a focused element without a data-focus-key", () => {
    const box = document.createElement("div");
    const button = document.createElement("button");
    box.append(button);
    document.body.append(box);
    button.focus();
    expect(captureFocus(box)).toBeNull();
  });

  it("returns null for a focused element outside the container", () => {
    const box = document.createElement("div");
    const other = document.createElement("div");
    const input = field("input", "panel:title");
    other.append(input);
    document.body.append(box, other);
    input.focus();
    expect(captureFocus(box)).toBeNull();
    expect(captureFocus(other)?.key).toBe("panel:title");
  });

  it("captures the key, the caret and the selection direction of a textarea", () => {
    const box = document.createElement("div");
    const ta = field("textarea", "panel:desc", "first line\nsecond line");
    box.append(ta);
    document.body.append(box);
    ta.focus();
    ta.setSelectionRange(3, 7, "backward");
    ta.scrollTop = 12;
    const snap = captureFocus(box);
    expect(snap).not.toBeNull();
    expect(snap?.key).toBe("panel:desc");
    expect(snap?.start).toBe(3);
    expect(snap?.end).toBe(7);
    expect(snap?.direction).toBe("backward");
    expect(snap?.scrollTop).toBe(12);
  });
});

describe("restoreFocus", () => {
  it("focuses the rebuilt element and sets the caret", () => {
    const box = document.createElement("div");
    const ta = field("textarea", "comments:add", "hello world");
    box.append(ta);
    document.body.append(box);
    restoreFocus(box, { key: "comments:add", start: 6, end: 6, direction: "none", scrollTop: 0 });
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(6);
    expect(ta.selectionEnd).toBe(6);
  });

  it("clamps a caret beyond the new value length", () => {
    const box = document.createElement("div");
    const input = field("input", "panel:title", "short");
    box.append(input);
    document.body.append(box);
    restoreFocus(box, { key: "panel:title", start: 40, end: 40, direction: "none", scrollTop: 0 });
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(5);
  });

  it("ignores a missing key and a null snapshot", () => {
    const box = document.createElement("div");
    const button = document.createElement("button");
    box.append(button);
    document.body.append(box);
    button.focus();
    restoreFocus(box, { key: "gone", start: 0, end: 0, direction: "none", scrollTop: 0 });
    expect(document.activeElement).toBe(button);
    restoreFocus(box, null);
    expect(document.activeElement).toBe(button);
  });
});

describe("captureScroll", () => {
  // jsdom keeps no scroll position, so the element gets one that can be cut, as a browser cuts
  // it when the content is gone.
  function scroller(top: number, left: number): { el: HTMLElement; pos: { top: number; left: number }; writes: string[] } {
    const el = document.createElement("div");
    const pos = { top, left };
    const writes: string[] = [];
    Object.defineProperty(el, "scrollTop", {
      get: () => pos.top,
      set: (v: number) => {
        writes.push(`top=${v}`);
        pos.top = v;
      },
    });
    Object.defineProperty(el, "scrollLeft", {
      get: () => pos.left,
      set: (v: number) => {
        writes.push(`left=${v}`);
        pos.left = v;
      },
    });
    return { el, pos, writes };
  }

  it("gives back the position a rebuild cut", () => {
    const { el, pos } = scroller(420, 12);
    const back = captureScroll(el);
    pos.top = 0; // the container was empty for a moment
    pos.left = 0;
    back();
    expect(pos).toEqual({ top: 420, left: 12 });
  });

  it("writes nothing when the position is still the same", () => {
    const { el, writes } = scroller(420, 0);
    captureScroll(el)();
    expect(writes).toEqual([]);
  });

  it("gives back only the direction that changed", () => {
    const { el, pos, writes } = scroller(100, 30);
    const back = captureScroll(el);
    pos.top = 40;
    back();
    expect(writes).toEqual(["top=100"]);
  });
});

describe("rebuilding", () => {
  it("is true inside, false after, and false after a throw", () => {
    expect(isRebuilding()).toBe(false);
    expect(rebuilding(() => isRebuilding())).toBe(true);
    expect(isRebuilding()).toBe(false);
    expect(() =>
      rebuilding(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(isRebuilding()).toBe(false);
  });
});

describe("focusKeySelector", () => {
  it("escapes a double quote and a backslash", () => {
    expect(focusKeySelector("plain")).toBe('[data-focus-key="plain"]');
    expect(focusKeySelector('a"b')).toBe('[data-focus-key="a\\"b"]');
    expect(focusKeySelector("a\\b")).toBe('[data-focus-key="a\\\\b"]');
    const box = document.createElement("div");
    const input = field("input", 'key"with\\odd');
    box.append(input);
    document.body.append(box);
    expect(box.querySelector(focusKeySelector('key"with\\odd'))).toBe(input);
  });
});

describe("refocus", () => {
  it("focuses a connected element", () => {
    const button = document.createElement("button");
    document.body.append(button);
    expect(refocus(button, "card:card1")).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("falls back to the element with the focus key when the kept one is detached", () => {
    const rebuilt = document.createElement("button");
    rebuilt.setAttribute("data-focus-key", "card:card1");
    document.body.append(rebuilt);
    const detached = document.createElement("button");
    expect(refocus(detached, "card:card1")).toBe(true);
    expect(document.activeElement).toBe(rebuilt);
  });

  it("returns false when neither exists", () => {
    expect(refocus(null, null)).toBe(false);
    expect(refocus(null, "card:none")).toBe(false);
    const detached = document.createElement("button");
    expect(refocus(detached, null)).toBe(false);
  });

  it("does not focus a detached element", () => {
    const detached = document.createElement("button");
    const spy = vi.spyOn(detached, "focus");
    expect(refocus(detached, null)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("focusOr", () => {
  it("focuses the element, or the fallback when the element is gone, hidden or cannot take the focus", () => {
    const el = document.createElement("button");
    const box = document.createElement("div");
    const other = document.createElement("button");
    box.append(el);
    document.body.append(box, other);
    focusOr(el, () => other);
    expect(document.activeElement).toBe(el);
    const cases: (() => void)[] = [
      () => void (box.hidden = true),
      () => void ((box.hidden = false), (el.disabled = true)),
      () => el.remove(),
    ];
    for (const make of cases) {
      (document.activeElement as HTMLElement).blur();
      make();
      focusOr(el, () => other);
      expect(document.activeElement).toBe(other);
    }
    other.blur();
    focusOr(null, () => other);
    expect(document.activeElement).toBe(other);
    box.remove();
    other.remove();
  });
});
