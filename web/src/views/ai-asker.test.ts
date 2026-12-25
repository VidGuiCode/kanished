import { describe, expect, it } from "vitest";
import { askerOf, plainName } from "./ai-asker";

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

  it("an app with an address scheme of its own is named by it, and nobody knows it", () => {
    expect(askerOf("com.example.app:/cb")).toEqual({ at: "an app on this device (com.example.app)", short: "com.example.app", isLocal: false, isKnown: false });
    expect(askerOf("com.example.app://localhost/cb")).toMatchObject({ isLocal: false, isKnown: false });
  });

  // The server lets the first three through (PROTOCOL.md §12); the others never come from it.
  it.each(["https://xn--a/cb", "com.example.app://[x/cb", "https://a..xn--\u0000/", "", "/cb", "javascript:alert(1)", "data:text/html,x", "blob:https://claude.ai/x"])(
    "%j is no address to go to", (address) => {
      expect(askerOf(address)).toBeNull();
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
