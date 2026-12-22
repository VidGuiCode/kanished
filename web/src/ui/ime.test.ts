import { afterEach, describe, expect, it, vi } from "vitest";
import { installImeGuard, isImeKey } from "./ime";

function key(name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
}

describe("the input-method guard", () => {
  afterEach(() => document.body.replaceChildren());

  it("knows a key of a conversion by isComposing and by the key code 229", () => {
    expect(isImeKey(key("Enter", { isComposing: true }))).toBe(true);
    expect(isImeKey(key("Enter", { keyCode: 229 }))).toBe(true); // Safari: after the composition
    expect(isImeKey(key("Enter"))).toBe(false);
  });

  it("no handler of the page sees Enter or Escape of a conversion, and the browser keeps its default", () => {
    const input = document.createElement("input");
    document.body.append(input);
    const seen: string[] = [];
    const onField = (ev: KeyboardEvent): void => void seen.push(`field ${ev.key}`);
    const onDocument = (ev: KeyboardEvent): void => void seen.push(`document ${ev.key}`);
    const remove = installImeGuard(window);
    input.addEventListener("keydown", onField);
    document.addEventListener("keydown", onDocument, true);
    try {
      const enter = key("Enter", { isComposing: true });
      input.dispatchEvent(enter);
      input.dispatchEvent(key("Escape", { keyCode: 229 }));
      expect(seen).toEqual([]);
      expect(enter.defaultPrevented).toBe(false);
      input.dispatchEvent(key("Enter"));
      expect(seen).toEqual(["document Enter", "field Enter"]);
      remove();
      input.dispatchEvent(key("Escape", { isComposing: true }));
      expect(seen).toHaveLength(4);
    } finally {
      remove();
      document.removeEventListener("keydown", onDocument, true);
      vi.restoreAllMocks();
    }
  });
});
