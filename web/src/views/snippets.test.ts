import { describe, expect, it } from "vitest";
import { formatToken } from "../crypto/token";
import { TEST_ROOM } from "../testutil/fakes";
import { PROGRAM_NOTE, snippetsFor } from "./snippets";

const ORIGIN = "https://board.example.com";
const LOCAL = "kan_local_abc-DEF_123";
const WEB = "kan_web_abc-DEF_123";

describe("snippetsFor", () => {
  it("local: the bridge line first, then a JSON config", () => {
    const s = snippetsFor("local", LOCAL, ORIGIN);
    expect(s.map((x) => x.title)).toEqual(["Claude Code (bridge)", "Other MCP clients (JSON config)"]);
    expect(s[0]?.text).toBe(`claude mcp add kanished -e KANISHED_TOKEN="kan_local_abc-DEF_123" -- kanished mcp`);
    expect(JSON.parse(s[1]?.text ?? "")).toEqual({
      mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: LOCAL } } },
    });
  });

  it("local: the token is never an argument of the bridge, which every account on the computer can read", () => {
    const s = snippetsFor("local", LOCAL, ORIGIN);
    expect(s[0]?.text.split(" -- ")[1]).toBe("kanished mcp");
    const config = JSON.parse(s[1]?.text ?? "") as { mcpServers: { kanished: { command: string; args: string[] } } };
    expect([config.mcpServers.kanished.command, ...config.mcpServers.kanished.args].join(" ")).not.toContain("kan_local_");
  });

  it("local: no Docker line while the image does not exist, and the bridge line says where the program comes from (P3-FIX-03)", () => {
    const s = snippetsFor("local", LOCAL, ORIGIN);
    for (const x of s) {
      expect(x.title).not.toMatch(/docker/i);
      expect(x.text).not.toMatch(/docker/i);
      expect(x.note ?? "").not.toMatch(/docker/i);
    }
    expect(s[0]?.note).toBe("Needs the kanished program on this computer: see “The kanished program” in the README.");
    expect(PROGRAM_NOTE).toBe(s[0]?.note);
    expect(PROGRAM_NOTE).not.toMatch(/https?:/); // no download link before there is a download
    // The local lines never name the server: the bridge reads it from the token.
    for (const x of s) expect(x.text).not.toContain(ORIGIN);
  });

  it("web: the Claude Code HTTP line, the claude.ai steps and a JSON config with the header", () => {
    const s = snippetsFor("web", WEB, ORIGIN);
    expect(s.map((x) => x.title)).toEqual(["Claude Code (HTTP)", "claude.ai (custom connector)", "Other MCP clients (JSON config)"]);
    expect(s[0]?.text).toBe(
      `claude mcp add --transport http kanished https://board.example.com/mcp --header "Authorization: Bearer kan_web_abc-DEF_123"`,
    );
    // The claude.ai block: three steps to read, and the address alone to copy (P3-FIX-03).
    expect(s[1]?.text).toBe("https://board.example.com/mcp");
    expect(s[1]?.steps).toEqual([
      "In claude.ai, open Settings → Connectors → Add custom connector.",
      "Name: Kanished. URL: the address below.",
      "Click Connect. If the Kanished page that opens asks for a token, paste the token from above.",
    ]);
    expect(s[1]?.copyLabel).toBe("Copy the connector address");
    expect((s[1]?.steps ?? []).join(" ")).not.toContain(WEB);
    // The other blocks are one text to copy: no steps, the usual label.
    for (const i of [0, 2]) {
      expect(s[i]?.steps).toBeUndefined();
      expect(s[i]?.copyLabel).toBeUndefined();
    }
    expect(JSON.parse(s[2]?.text ?? "")).toEqual({
      mcpServers: {
        kanished: { type: "http", url: "https://board.example.com/mcp", headers: { Authorization: "Bearer kan_web_abc-DEF_123" } },
      },
    });
  });

  it("web: the claude.ai steps never put the token into the URL", () => {
    const steps = snippetsFor("web", WEB, ORIGIN)[1]?.text ?? "";
    expect(steps).not.toContain(WEB);
  });

  it("a real token string has only characters that are safe inside the quoted shell lines", () => {
    for (const kind of ["local", "web"] as const) {
      const token = formatToken({
        kind,
        url: ORIGIN,
        roomId: TEST_ROOM,
        tokenId: "tokenid0001",
        secret: new Uint8Array(32).fill(7),
        key: new Uint8Array(32).fill(9),
      });
      expect(token).toMatch(/^kan_(local|web)_[A-Za-z0-9_-]+$/);
      const first = snippetsFor(kind, token, ORIGIN)[0]?.text ?? "";
      expect(first).toContain(kind === "local" ? ` -e KANISHED_TOKEN="${token}" -- ` : `Bearer ${token}"`);
    }
  });
});
