import { afterEach, describe, expect, it, vi } from "vitest";
import { renderLinkReplaced } from "./link-replaced";

describe("renderLinkReplaced", () => {
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it("names the room and offers Remove from this device and Back to start", () => {
    const root = document.createElement("div");
    renderLinkReplaced(root, { roomName: "Uni project", onBack: vi.fn(), onRemove: vi.fn() });

    expect(root.querySelector(".link-replaced h2")?.textContent).toBe("This link was replaced");
    expect(root.querySelector(".link-replaced p")?.textContent).toBe(
      "The owner of “Uni project” reset this link, so it no longer opens the room. Ask the owner for the new link.",
    );
    // The one error-page layout (P2-FIX-37): the Kanished name above the heading.
    expect(root.querySelector(".link-replaced")?.classList.contains("problem-page")).toBe(true);
    expect(root.querySelector(".link-replaced h1")?.textContent).toBe("Kanished");
    const buttons = Array.from(root.querySelectorAll(".link-replaced .problem-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Remove from this device", "Back to start"]);
    // Nothing here offers to retry the old link: it cannot work again.
    expect(root.textContent).not.toContain("Try again");
  });

  it("an empty room name says “this room”", () => {
    const root = document.createElement("div");
    renderLinkReplaced(root, { roomName: "", onBack: vi.fn(), onRemove: vi.fn() });
    expect(root.querySelector(".link-replaced p")?.textContent).toContain("The owner of this room reset this link");
  });

  it("tells its page which button was pressed", () => {
    const root = document.createElement("div");
    const onBack = vi.fn();
    const onRemove = vi.fn();
    renderLinkReplaced(root, { roomName: "Küche", onBack, onRemove, removeLabel: "Remove from my boards" });
    const button = root.querySelector<HTMLElement>(".link-replaced-remove");
    expect(button?.textContent).toBe("Remove from my boards");
    button?.click();
    expect([onRemove.mock.calls.length, onBack.mock.calls.length]).toEqual([1, 0]);
    root.querySelector<HTMLElement>(".problem-back")?.click();
    expect([onRemove.mock.calls.length, onBack.mock.calls.length]).toEqual([1, 1]);
  });
});
