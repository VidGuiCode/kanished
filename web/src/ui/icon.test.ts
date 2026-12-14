// P2-FIX-34: the small line icons of the tile badges.
import { describe, expect, it } from "vitest";
import { renderIcon } from "./icon";
import type { IconName } from "./icon";

describe("renderIcon", () => {
  it("builds a decorative SVG that takes the text colour", () => {
    const svg = renderIcon("comment");
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.getAttribute("class")).toBe("icon icon-comment");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("focusable")).toBe("false");
    expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.textContent).toBe(""); // no text of its own: the badge's text stays what it was
  });

  it("draws each icon with its own shapes", () => {
    const shapes = (name: IconName): string[] => Array.from(renderIcon(name).children).map((el) => el.tagName);
    expect(shapes("checklist")).toEqual(["rect", "path"]);
    expect(shapes("comment")).toEqual(["path"]);
    expect(shapes("link")).toEqual(["path", "path"]);
    expect(shapes("blocked")).toEqual(["circle", "path"]);
  });

  it("draws the icons of the header and the Room menu (P2-FIX-39)", () => {
    const shapes = (name: IconName): string[] => Array.from(renderIcon(name).children).map((el) => el.tagName);
    const names: IconName[] = [
      "chevron-left",
      "chevron-down",
      "share",
      "people",
      "label",
      "archive",
      "activity",
      "agent",
      "pencil",
      "key",
      "menu",
      "filters",
      "sort",
      "check",
    ];
    for (const name of names) {
      const svg = renderIcon(name);
      expect(svg.getAttribute("class"), name).toBe(`icon icon-${name}`);
      expect(svg.getAttribute("aria-hidden"), name).toBe("true");
      expect(svg.childElementCount, name).toBeGreaterThan(0);
      for (const path of svg.querySelectorAll("path")) expect(path.getAttribute("d"), name).toMatch(/^M/);
    }
    // Two heads: one drawn as a circle, the lines of the shoulders and of the second head.
    expect(shapes("people")).toEqual(["circle", "path"]);
    // A tag with its hole.
    expect(shapes("label")).toEqual(["path", "circle"]);
    expect(shapes("chevron-left")).toEqual(["path"]);
    expect(renderIcon("chevron-left").querySelector("path")?.getAttribute("d")).toBe("M10 3.5 5.5 8l4.5 4.5");
    expect(renderIcon("check").querySelector("path")?.getAttribute("d")).not.toBe(
      renderIcon("chevron-down").querySelector("path")?.getAttribute("d"),
    );
  });

  it("draws the icons of the card drawer (P2-FIX-40)", () => {
    const names: IconName[] = ["up", "down", "trash", "move"];
    for (const name of names) {
      const svg = renderIcon(name);
      expect(svg.getAttribute("class"), name).toBe(`icon icon-${name}`);
      expect(svg.getAttribute("aria-hidden"), name).toBe("true");
      expect(svg.querySelectorAll("path").length, name).toBe(1);
      expect(svg.querySelector("path")?.getAttribute("d"), name).toMatch(/^M/);
    }
    // The two arrows of a checklist item point in different directions.
    expect(renderIcon("up").querySelector("path")?.getAttribute("d")).toBe("M8 13V3M4 7l4-4 4 4");
    expect(renderIcon("down").querySelector("path")?.getAttribute("d")).toBe("M8 3v10M4 9l4 4 4-4");
  });

  it("gives every shape its numbers", () => {
    const rect = renderIcon("checklist").querySelector("rect")!;
    expect(["x", "y", "width", "height", "rx"].map((a) => rect.getAttribute(a))).toEqual(["2.5", "2.5", "11", "11", "2.5"]);
    const circle = renderIcon("blocked").querySelector("circle")!;
    expect(["cx", "cy", "r"].map((a) => circle.getAttribute(a))).toEqual(["8", "8", "5.5"]);
    for (const path of renderIcon("link").querySelectorAll("path")) {
      expect(path.getAttribute("d")).toMatch(/^M/);
    }
  });
});
