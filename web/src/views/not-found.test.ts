import { describe, expect, it, vi } from "vitest";
import { renderNotFound } from "./not-found";

describe("renderNotFound", () => {
  it("renders the error page with the heading and the way back to the start page", () => {
    const root = document.createElement("div");
    root.append(document.createElement("span")); // what was there before is replaced
    const onBack = vi.fn();
    renderNotFound(root, onBack);
    expect(root.children.length).toBe(1);
    expect(root.querySelector(".problem-page h1")?.textContent).toBe("Kanished");
    expect(root.querySelector(".problem-page h2")?.textContent).toBe("Page not found");
    expect(root.querySelector(".problem-page p")?.textContent).toBe("This address does not belong to a room or to a page of Kanished.");
    const buttons = Array.from(root.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Back to start"]);
    buttons[0]?.click();
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
