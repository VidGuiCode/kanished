import { describe, expect, it } from "vitest";
import { addressName, askerOf, isOdd, plainName } from "./ai-asker";
import type { Asker } from "./ai-asker";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

describe("askerOf", () => {
  it.each([
    [CLAUDE, "claude.ai"],
    ["https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt.com"],
    ["https://chatgpt.com/connector/oauth/aB3_-x", "chatgpt.com"],
  ])("knows %s", (address, host) => {
    expect(askerOf(address)).toEqual({ at: host, short: host, isLocal: false, isKnown: true });
  });

  // Whole addresses count: another page of the same website can pass a visitor on with the code.
  it.each([
    "https://claude.ai/",
    `${CLAUDE}/`,
    `${CLAUDE}?next=https://evil.example`,
    "https://claude.ai/api/mcp/auth_callbackx",
    "http://claude.ai/api/mcp/auth_callback",
    "https://claude.ai:8443/api/mcp/auth_callback",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "https://evil.example/https://claude.ai/api/mcp/auth_callback",
    "https://www.claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/",
    "https://chatgpt.com/connector/oauth/a/../../../redirect",
    "https://chatgpt.com/connector/oauth/a?next=x",
    "https://CLAUDE.ai/api/mcp/auth_callback",
  ])("does not know %s", (address) => {
    expect(askerOf(address)).toMatchObject({ isKnown: false, isLocal: false });
  });

  // The host alone would look like the real app (P3-FIX-10).
  it("of an unknown address on a known website it shows the whole address, and calls the app unknown", () => {
    for (const [address, name] of [
      ["https://claude.ai/some/page?next=https://evil.example", "Unknown app on claude.ai"],
      ["http://claude.ai/api/mcp/auth_callback", "Unknown app on claude.ai"],
      ["https://claude.ai:8443/api/mcp/auth_callback", "Unknown app on claude.ai:8443"],
      ["https://claude.ai./api/mcp/auth_callback", "Unknown app on claude.ai."],
      ["https://chatgpt.com/connector/oauth/a?next=x", "Unknown app on chatgpt.com"],
    ] as const) {
      const asker = askerOf(address) as Asker;
      expect(asker).toMatchObject({ at: address, isKnown: false });
      expect([isOdd(asker), addressName(asker)]).toEqual([true, name]);
    }
    for (const address of [CLAUDE, "https://evil.example/cb", "http://127.0.0.1:5/", "com.example.app://x/cb"]) expect(isOdd(askerOf(address) as Asker)).toBe(false);
  });

  it("shows the host as the browser reads it, with the port and never shortened", () => {
    const long = `${"sub.".repeat(40)}claude.ai.evil.example`;
    expect(askerOf(`https://${long}:444/cb`)?.at).toBe(`${long}:444`);
    expect(askerOf("https://EXAMPLE.com/cb")?.at).toBe("example.com");
    // A letter that only looks like another one stands there in its plain form.
    expect(askerOf("https://xn--clude-3ve.ai/api/mcp/auth_callback")).toMatchObject({ at: "xn--clude-3ve.ai", isKnown: false });
  });

  it.each(["http://localhost:33418/cb", "http://127.0.0.1:5/", "http://[::1]:7/cb", "https://localhost/cb"])("%s is a program on this device", (address) => {
    expect(askerOf(address)).toEqual({ at: new URL(address).host, short: new URL(address).host, isLocal: true, isKnown: true });
  });

  // Any program can take such a scheme, also "claude.ai:". The colon says that it is no website.
  it("an app with an address scheme of its own is a program on this device, named by the scheme with its colon, and nobody knows it", () => {
    expect(askerOf("com.example.app:/cb")).toEqual({ at: "an app on this device (com.example.app:)", short: "com.example.app:", isLocal: true, isKnown: false });
    expect(askerOf("claude.ai:/api/mcp/auth_callback")).toEqual({ at: "an app on this device (claude.ai:)", short: "claude.ai:", isLocal: true, isKnown: false });
    expect(askerOf("com.example.app://localhost/cb")).toMatchObject({ isLocal: true, isKnown: false });
  });

  // The server lets the first three through (PROTOCOL.md §12); the others never come from it.
  it.each(["https://xn--a/cb", "com.example.app://[x/cb", "https://a..xn--\u0000/", "", "/cb", "javascript:alert(1)", "data:text/html,x", "blob:https://claude.ai/x"])(
    "%j is no address to go to", (address) => {
      expect(askerOf(address)).toBeNull();
    });
});

describe("addressName (P3-REVIEW)", () => {
  // Each name has at most 40 characters, written out by hand.
  it.each([
    ["https://claude.ai.evil.example/cb", "claude.ai.evil.example"],
    ["https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.example/cb", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.example"], // 40
    // The end of a host is its domain. The beginning can say anything.
    ["https://chatgpt-connector-by-openai-official-app.evil.example/cb", "…tor-by-openai-official-app.evil.example"],
    ["https://platform.agentstudio.productivitytools.example:8443/cb", "…ntstudio.productivitytools.example:8443"],
    // With a scheme it is the beginning.
    ["com.example.app:/cb", "com.example.app:"],
    ["com.example.the-official-connector-for-claude:/cb", "com.example.the-official-connector-for…:"],
  ])("%s is called %s", (address, name) => {
    expect(addressName(askerOf(address) as Asker)).toBe(name);
    expect(name.length).toBeLessThanOrEqual(40);
  });
});

describe("plainName", () => {
  it("takes out what changes how the text around it reads", () => {
    expect(plainName("Claude\u202e ia\u2066x\u2069\n\t\u0000\u200f", 40)).toBe("Claude ia x");
    expect(plainName("\u202e\u200b \u3000", 40)).toBe("");
    expect(plainName("a\ud800b", 40)).toBe("a b");
    expect(plainName("Küche 日本 👩", 40)).toBe("Küche 日本 👩");
  });

  it("is cut between whole characters", () => {
    expect(plainName("👍".repeat(60), 40)).toBe("👍".repeat(40));
  });
});
