// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isLinkUrl, linkHost } from "./links";

// The shared URL rule table of P2-11 (PROTOCOL.md §4.3 "Link URL rule"): the same entries as the
// Go TestIsLinkURL — every URL of vector cases 2 and 3 plus the trimming edges.
describe("isLinkUrl", () => {
  it("accepts the vector-2 URLs and the trimming edges", () => {
    const valid = [
      "https://example.com",
      "HTTP://EXAMPLE.COM/a?b#c",
      "https://ex.com:8080/x",
      "https://例え.jp/パス",
      "https://a.b/" + "x".repeat(2000 - 12),
      "  https://a.b  ",
      "https://a.b\n",
    ];
    for (const u of valid) expect(isLinkUrl(u)).toBe(true);
  });

  it("refuses the vector-3 URLs and the interior-control edges", () => {
    const invalid = [
      "ftp://x",
      "javascript:alert(1)",
      "https://",
      "https:///path",
      "https://ex ample.com",
      "https://ex.com/\x07",
      "//example.com",
      "example.com",
      "",
      "https://a.b/" + "x".repeat(2000 - 12 + 1),
      "https://a.b/\nx",
      "https://a.b\x7f",
    ];
    for (const u of invalid) expect(isLinkUrl(u)).toBe(false);
  });
});

describe("linkHost", () => {
  it("returns the host up to the first /, ? or #", () => {
    expect(linkHost("https://example.com/docs")).toBe("example.com");
    expect(linkHost("https://ex.com:8080/x")).toBe("ex.com:8080");
    expect(linkHost("http://a.b?q=1")).toBe("a.b");
    expect(linkHost("http://a.b#top")).toBe("a.b");
    expect(linkHost("https://a.b")).toBe("a.b");
    expect(linkHost("https://例え.jp/パス")).toBe("例え.jp");
  });

  it("returns an empty string without a scheme or without a host", () => {
    expect(linkHost("example.com")).toBe("");
    expect(linkHost("https://")).toBe("");
    expect(linkHost("https:///path")).toBe("");
  });
});
