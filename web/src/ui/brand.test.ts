import { describe, expect, it } from "vitest";
import { renderBrandMark } from "./brand";

describe("renderBrandMark", () => {
  it("builds a decorative three-column SVG with theme-styled shapes and no text", () => {
    const svg = renderBrandMark(32);
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.getAttribute("class")).toBe("brand-mark");
    expect(svg.getAttribute("width")).toBe("32");
    expect(svg.getAttribute("height")).toBe("32");
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.textContent).toBe("");

    const rects = Array.from(svg.querySelectorAll("rect"));
    expect(rects).toHaveLength(5);
    expect(rects.map((r) => r.getAttribute("class"))).toEqual([
      "brand-mark-solid",
      "brand-mark-solid",
      "brand-mark-mid",
      "brand-mark-fade",
      "brand-mark-spark",
    ]);
    // No inline fill/stroke colours: theme.css owns every colour token.
    for (const r of rects) {
      expect(r.getAttribute("fill")).toBeNull();
      expect(r.getAttribute("stroke")).toBeNull();
    }
  });

  it("defaults to 24px when no size is passed", () => {
    const svg = renderBrandMark();
    expect(svg.getAttribute("width")).toBe("24");
    expect(svg.getAttribute("height")).toBe("24");
  });
});
