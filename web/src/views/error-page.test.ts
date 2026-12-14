import { afterEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../api/messages";
import { h } from "../ui/dom";
import { renderErrorPage, renderRoomProblem, roomProblem } from "./error-page";

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("renderErrorPage", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("has the Kanished name, the heading, one sentence and Back to start", () => {
    const onBack = vi.fn();
    const box = renderErrorPage({ title: "Page not found", text: "Nothing is here.", onBack });
    expect(box.className).toBe("problem-page");
    expect(box.getAttribute("role")).toBe("alert");
    // In this order: brand, heading, sentence, actions.
    expect(Array.from(box.children).map((c) => c.className || c.tagName)).toEqual(["problem-brand", "H2", "P", "problem-actions"]);
    expect(box.querySelector(".problem-brand svg.brand-mark")).not.toBeNull();
    expect(box.querySelector(".problem-brand h1")?.textContent).toBe("Kanished");
    expect(box.querySelector("h2")?.textContent).toBe("Page not found");
    expect(box.querySelectorAll("p").length).toBe(1);
    expect(box.querySelector("p")?.textContent).toBe("Nothing is here.");
    const buttons = Array.from(box.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
    expect(buttons[0]?.className).toBe("problem-back secondary-button");
    expect(buttons[0]?.getAttribute("type")).toBe("button");
    buttons[0]?.click();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("with onRetry: Try again comes first and calls it; Back to start stays", () => {
    const onBack = vi.fn();
    const onRetry = vi.fn();
    const box = renderErrorPage({ title: "T", text: "S", onRetry, onBack });
    const buttons = Array.from(box.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Try again", "Back to start"]);
    expect(buttons[0]?.className).toBe("problem-retry secondary-button");
    (buttons[0] as HTMLElement).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
  });

  it("own actions stand between Try again and Back to start; the class names are added", () => {
    const own = h("button", { type: "button", class: "own" }, "Remove from this device");
    const box = renderErrorPage({
      title: "T",
      text: "S",
      onRetry: () => {},
      actions: [own],
      onBack: () => {},
      className: "link-replaced",
      backClassName: "link-replaced-back",
    });
    expect(box.className).toBe("problem-page link-replaced");
    const buttons = Array.from(box.querySelectorAll(".problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Try again", "Remove from this device", "Back to start"]);
    expect(buttons[2]?.className).toBe("problem-back secondary-button link-replaced-back");
  });

  it("the first action takes the focus once the page is in the document", async () => {
    const withRetry = renderErrorPage({ title: "T", text: "S", onRetry: () => {}, onBack: () => {} });
    document.body.append(withRetry);
    await flush();
    expect(document.activeElement).toBe(withRetry.querySelector(".problem-retry"));

    document.body.replaceChildren();
    const plain = renderErrorPage({ title: "T", text: "S", onBack: () => {} });
    document.body.append(plain);
    await flush();
    expect(document.activeElement).toBe(plain.querySelector(".problem-back"));
  });

  it("a page that never reached the document takes no focus", async () => {
    const input = h("input", { type: "text" });
    document.body.append(input);
    input.focus();
    renderErrorPage({ title: "T", text: "S", onBack: () => {} });
    await flush();
    expect(document.activeElement).toBe(input);
  });
});

describe("roomProblem", () => {
  it("the failures that stay: an own heading and sentence, no retry", () => {
    expect(roomProblem("bad_link")).toEqual({
      title: "This link is incomplete",
      text: "Copy the whole link, including the part after #, and open it again.",
      retry: false,
    });
    expect(roomProblem("no_key")).toEqual({
      title: "This link has no key",
      text: "Open this room with its whole link, including the part after #.",
      retry: false,
    });
    expect(roomProblem("key_mismatch")).toEqual({
      title: "This link's key does not match this room",
      text: "Ask for the link again and open all of it, including the part after #.",
      retry: false,
    });
    expect(roomProblem("room_not_found")).toEqual({
      title: "This room does not exist",
      text: "It may have been burned, or it expired after a time without activity.",
      retry: false,
    });
    expect(roomProblem("unauthorized")).toEqual({
      title: "This link is not valid",
      text: "It does not open this room — ask the owner for a new link.",
      retry: false,
    });
  });

  it("every other code can pass: the code's own sentence and a retry", () => {
    expect(roomProblem("network")).toEqual({
      title: "The room could not be opened",
      text: "Cannot reach the server. Check your connection.",
      retry: true,
    });
    expect(roomProblem("rate_limited").retry).toBe(true);
    expect(roomProblem("rate_limited").text).toBe(messageFor("rate_limited"));
    // A code nobody knows, and a name every object has, are no permanent failure.
    expect(roomProblem("something_new")).toEqual({ title: "The room could not be opened", text: messageFor("something_new"), retry: true });
    expect(roomProblem("toString").title).toBe("The room could not be opened");
    expect(roomProblem("toString").retry).toBe(true);
  });
});

describe("renderRoomProblem", () => {
  it("a failure that stays shows only Back to start, even when a retry is given", () => {
    const onRetry = vi.fn();
    const onBack = vi.fn();
    const box = renderRoomProblem("key_mismatch", { onRetry, onBack });
    expect(box.querySelector("h2")?.textContent).toBe("This link's key does not match this room");
    const buttons = Array.from(box.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
    buttons[0]?.click();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("a failure that can pass shows Try again; without a retry it shows only the way back", () => {
    const onRetry = vi.fn();
    const box = renderRoomProblem("timeout", { onRetry, onBack: () => {} });
    expect(box.querySelector("p")?.textContent).toBe("The server took too long to answer.");
    (box.querySelector(".problem-retry") as HTMLElement).click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    const noRetry = renderRoomProblem("timeout", { onBack: () => {} });
    expect(Array.from(noRetry.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Back to start"]);
  });
});
