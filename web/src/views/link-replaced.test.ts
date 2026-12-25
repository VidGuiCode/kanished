import { afterEach, describe, expect, it, vi } from "vitest";
import { waitUntil } from "../testutil/wait";
import { renderLinkReplaced } from "./link-replaced";

describe("renderLinkReplaced", () => {
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it("names the room and offers Remove from this device and Back to start", () => {
    const root = document.createElement("div");
    const navigate = vi.fn();
    const remove = vi.fn();
    renderLinkReplaced(root, { roomName: "Uni project", navigate, remove });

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
    renderLinkReplaced(root, { roomName: "", navigate: vi.fn(), remove: vi.fn() });
    expect(root.querySelector(".link-replaced p")?.textContent).toContain("The owner of this room reset this link");
  });

  it("Remove from this device removes the record and goes to the start page after that", async () => {
    const root = document.createElement("div");
    const navigate = vi.fn();
    let removed = (): void => {};
    const remove = vi.fn(() => new Promise<void>((resolve) => (removed = resolve)));
    renderLinkReplaced(root, { roomName: "Uni project", navigate, remove });
    (root.querySelector(".link-replaced-remove") as HTMLElement).click();
    expect(remove).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled(); // the start page would still show the room
    removed();
    await waitUntil(() => navigate.mock.calls.length === 1, "the start page");
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("Back to start navigates without removing anything", () => {
    const root = document.createElement("div");
    const navigate = vi.fn();
    const remove = vi.fn();
    renderLinkReplaced(root, { roomName: "Uni project", navigate, remove });
    (root.querySelector(".link-replaced-back") as HTMLElement).click();
    expect(navigate).toHaveBeenCalledWith("/");
    expect(remove).not.toHaveBeenCalled();
  });

  it("asks first when there is something to ask, and removes nothing after a no (P3-21)", async () => {
    const root = document.createElement("div");
    const navigate = vi.fn();
    const remove = vi.fn();
    const ask = vi.fn(() => Promise.resolve(false));
    renderLinkReplaced(root, { roomName: "Küche", navigate, remove, removeLabel: "Remove from my boards", ask });
    const button = root.querySelector(".link-replaced-remove") as HTMLElement;
    expect(button.textContent).toBe("Remove from my boards");
    button.click();
    await Promise.resolve();
    expect([ask.mock.calls.length, remove.mock.calls.length, navigate.mock.calls.length]).toEqual([1, 0, 0]);
    ask.mockResolvedValue(true);
    button.click();
    await waitUntil(() => navigate.mock.calls.length === 1, "the start page");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/");
  });
});
