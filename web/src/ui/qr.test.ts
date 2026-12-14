import { describe, expect, it } from "vitest";
import { qrSvg, qrSvgFile } from "./qr";

describe("qrSvg", () => {
  it("is deterministic for the same text and differs for different text", () => {
    const a1 = qrSvg("https://x.y/r/AAAAAAAAAAAAAAAAAAAAAA#k=a&t=b");
    const a2 = qrSvg("https://x.y/r/AAAAAAAAAAAAAAAAAAAAAA#k=a&t=b");
    const b = qrSvg("https://x.y/r/BBBBBBBBBBBBBBBBBBBB#k=a&t=b");
    expect(a1.querySelector("path")?.getAttribute("d")).toBe(a2.querySelector("path")?.getAttribute("d"));
    expect(a1.querySelector("path")?.getAttribute("d")).not.toBe(b.querySelector("path")?.getAttribute("d"));
  });

  it("has a viewBox of moduleCount + 8 and a white background rect", () => {
    const svg = qrSvg("hello");
    const vb = svg.getAttribute("viewBox") ?? "";
    const m = /^0 0 (\d+) \1$/.exec(vb);
    expect(m).not.toBeNull();
    const size = Number(m?.[1]);
    expect(size).toBeGreaterThanOrEqual(8 + 21); // smallest QR is 21 modules + quiet zone
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("#ffffff");
    expect(svg.querySelector("path")?.getAttribute("fill")).toBe("#000000");
  });

  it("contains only svg/rect/path — no script, no foreignObject, no image", () => {
    const svg = qrSvg("https://x.y");
    for (const el of Array.from(svg.querySelectorAll("*"))) {
      expect(["rect", "path"]).toContain(el.tagName);
    }
    expect(svg.querySelector("script")).toBeNull();
    expect(svg.querySelector("foreignObject")).toBeNull();
  });

  it("qrSvgFile returns an image/svg+xml blob containing the svg", async () => {
    const blob = qrSvgFile("hello");
    expect(blob.type).toBe("image/svg+xml");
    const text = await blob.text();
    expect(text).toContain("<svg");
    expect(text).toContain("<path");
  });
});
