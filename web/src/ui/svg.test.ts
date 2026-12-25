import { describe, expect, it } from "vitest";
import { svg } from "./svg";

describe("svg", () => {
  it("makes an element of the picture language with its attributes and children", () => {
    const line = svg("path", { d: "M0 0" });
    const el = svg("svg", { viewBox: "0 0 24 24", "stroke-width": "2" }, line);
    expect(el.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(el.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(el.getAttribute("stroke-width")).toBe("2");
    expect([...el.children]).toEqual([line]);
  });
});
