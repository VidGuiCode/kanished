import { describe, expect, it } from "vitest";
import { formatAiToken } from "../crypto/ai";
import { formatToken } from "../crypto/token";
import { TEST_ROOM } from "../testutil/fakes";
import { aiAddress, aiSnippets, CLAUDE_AI_LATER, localSnippets, PROGRAM_NOTE } from "./snippets";

const ORIGIN = "https://board.example.com";
const LOCAL = "kan_local_abc-DEF_123";
const AI = "kan_ai_abc-DEF_123";

describe("setup blocks", () => {
  it("local: the bridge line first, then a JSON config", () => {
    const s = localSnippets(LOCAL);
    expect(s.map((x) => x.title)).toEqual(["Claude Code (bridge)", "Other MCP clients (JSON config)"]);
    expect(s[0]?.text).toBe(`claude mcp add kanished -e KANISHED_TOKEN="kan_local_abc-DEF_123" -- kanished mcp`);
    expect(JSON.parse(s[1]?.text ?? "")).toEqual({
      mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: LOCAL } } },
    });
  });

  it("local: the token is never an argument of the bridge, which every account on the computer can read", () => {
    const s = localSnippets(LOCAL);
    expect(s[0]?.text.split(" -- ")[1]).toBe("kanished mcp");
    const config = JSON.parse(s[1]?.text ?? "") as { mcpServers: { kanished: { command: string; args: string[] } } };
    expect([config.mcpServers.kanished.command, ...config.mcpServers.kanished.args].join(" ")).not.toContain("kan_local_");
  });

  it("local: no Docker line while the image does not exist, and the bridge line says where the program comes from (P3-FIX-03)", () => {
    const s = localSnippets(LOCAL);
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

  it("AI app: the line for Claude Code and the settings for other apps, both with the one address", () => {
    expect(aiAddress(ORIGIN)).toBe("https://board.example.com/mcp");
    const s = aiSnippets(AI, ORIGIN);
    expect(s.map((x) => x.title)).toEqual(["Claude Code", "Other apps"]);
    // Its name differs from the bridge's "kanished", so both entries can exist.
    expect(s[0]?.text).toBe(
      `claude mcp add --scope user --transport http kanished-web https://board.example.com/mcp --header "Authorization: Bearer kan_ai_abc-DEF_123"`,
    );
    // Claude Code refuses a second entry with the same name, for example after Disconnect.
    expect(s[0]?.steps).toEqual(["Connected before? First run: `claude mcp remove kanished-web`", "Run the line below in a terminal."]);
    expect(JSON.parse(s[1]?.text ?? "")).toEqual({
      mcpServers: {
        "kanished-web": { type: "http", url: "https://board.example.com/mcp", headers: { Authorization: "Bearer kan_ai_abc-DEF_123" } },
      },
    });
    // The steps are read, never copied: no token in them, and none in the address.
    for (const x of s) expect((x.steps ?? []).join(" ")).not.toContain(AI);
    for (const x of s) expect(x.text).not.toContain(`${ORIGIN}/mcp/`);
  });

  it("AI app with a new token: the old entry goes first", () => {
    const [first] = aiSnippets(AI, ORIGIN, true);
    expect(first?.steps).toEqual(["Remove the old entry: `claude mcp remove kanished-web`", "Run the line below in a terminal."]);
    expect(first?.text).toBe(aiSnippets(AI, ORIGIN)[0]?.text);
  });

  it("claude.ai is said not to work yet, and nothing offers a retired token", () => {
    expect(CLAUDE_AI_LATER).toBe("claude.ai cannot connect yet.");
    const all = JSON.stringify([localSnippets(LOCAL), aiSnippets(AI, ORIGIN), aiSnippets(AI, ORIGIN, true)]);
    expect(all).not.toContain("kan_web_");
    expect(all).not.toContain("claude.ai");
  });

  it("a real token string has only characters that are safe inside the quoted shell lines", () => {
    const local = formatToken({
      kind: "local",
      url: ORIGIN,
      roomId: TEST_ROOM,
      tokenId: "tokenid0001",
      secret: new Uint8Array(32).fill(7),
      key: new Uint8Array(32).fill(9),
    });
    expect(local).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);
    expect(localSnippets(local)[0]?.text).toContain(` -e KANISHED_TOKEN="${local}" -- `);
    const ai = formatAiToken(new Uint8Array(32).fill(255));
    expect(ai).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    expect(aiSnippets(ai, ORIGIN)[0]?.text).toContain(`Bearer ${ai}"`);
  });
});
