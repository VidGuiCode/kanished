import { describe, expect, it } from "vitest";
import { formatAiToken } from "../crypto/ai";
import { formatToken } from "../crypto/token";
import { TEST_ROOM } from "../testutil/fakes";
import { PROGRAM_NOTE } from "./ai-ways";
import { aiAddress, aiSnippets, localSnippet, signInSnippet } from "./snippets";
import type { AiKind } from "./snippets";

const ORIGIN = "https://board.example.com";
const LOCAL = "kan_local_abc-DEF_123";
const AI = "kan_ai_abc-DEF_123";
const RUN = "Run the line below in a terminal.";
const KINDS: AiKind[] = ["web", "code", "codex", "other"];

describe("setup blocks", () => {
  // The lines were run with Claude Code 2.1 and codex-cli 0.180 (P3-FIX-10).
  it("local: one block for the program that the person chose", () => {
    const [code, codex, other] = (["code", "codex", "other"] as const).map((kind) => localSnippet(LOCAL, kind));
    expect([code?.title, codex?.title, other?.title]).toEqual(["Claude Code", "Codex", "Settings of the program"]);
    expect(code?.text).toBe(`claude mcp add kanished -e KANISHED_TOKEN="kan_local_abc-DEF_123" -- kanished mcp`);
    expect(codex?.text).toBe(`codex mcp add kanished --env KANISHED_TOKEN="kan_local_abc-DEF_123" -- kanished mcp`);
    expect(JSON.parse(other?.text ?? "")).toEqual({
      mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: LOCAL } } },
    });
  });

  it("local: each says what becomes of a board that was connected before, and for which folder it is (P3-FIX-10)", () => {
    // Claude Code refuses a second entry of the same name, so the old board would stay connected.
    expect(localSnippet(LOCAL, "code").steps).toEqual([
      "Open a terminal in the folder where you use Claude Code. The line works only there.",
      "Is a board connected there already, or an old token? First run: `claude mcp remove kanished`",
      RUN,
    ]);
    // Codex replaces it, for all folders.
    expect(localSnippet(LOCAL, "codex").steps).toEqual([`${RUN} It is for all folders, and takes the place of a board that was connected this way before.`]);
    expect(localSnippet(LOCAL, "other").steps?.join()).toContain("If “kanished” is there already, replace it");
  });

  it("local: the token is never an argument of the bridge, which every account on the computer can read", () => {
    for (const kind of ["code", "codex"] as const) expect(localSnippet(LOCAL, kind).text.split(" -- ")[1]).toBe("kanished mcp");
    const config = JSON.parse(localSnippet(LOCAL, "other").text) as { mcpServers: { kanished: { command: string; args: string[] } } };
    expect([config.mcpServers.kanished.command, ...config.mcpServers.kanished.args].join(" ")).not.toContain("kan_local_");
  });

  it("local: no Docker line while the image does not exist, and the page says where the program comes from (P3-FIX-03)", () => {
    for (const kind of KINDS) {
      expect(JSON.stringify(localSnippet(LOCAL, kind))).not.toMatch(/docker/i);
      // The local lines never name the server: the bridge reads it from the token.
      expect(localSnippet(LOCAL, kind).text).not.toContain(ORIGIN);
    }
    expect(PROGRAM_NOTE).toContain("see “The kanished program” in the README");
    expect(PROGRAM_NOTE).not.toMatch(/https?:/); // no download link before there is a download
  });

  it("signing in needs no token: the address for a web app, the lines for Claude Code and Codex (P3-FIX-10)", () => {
    expect(signInSnippet("web", ORIGIN).text).toBe("https://board.example.com/mcp");
    expect(signInSnippet("web", ORIGIN).steps?.[0]).toMatch(/^In claude\.ai open Settings, Connectors, Add custom connector\. In ChatGPT open /);
    expect(signInSnippet("web", ORIGIN).steps?.[0]).toContain("Your server must be reachable from the internet over https.");
    expect(signInSnippet("other", ORIGIN).text).toBe("https://board.example.com/mcp");
    expect(signInSnippet("code", ORIGIN).text).toBe(
      "claude mcp add --scope user --transport http kanished-web https://board.example.com/mcp\nclaude mcp login kanished-web",
    );
    expect(signInSnippet("code", ORIGIN).steps?.[0]).toBe("Connected before? First run: `claude mcp remove kanished-web`");
    // The first line signs in by itself, and the second one would connect Codex twice.
    expect(signInSnippet("codex", ORIGIN).text).toBe("codex mcp add kanished-web --url https://board.example.com/mcp");
    expect(signInSnippet("codex", ORIGIN).steps?.join()).toContain("If no page opens, run: `codex mcp login kanished-web`");
    for (const kind of KINDS) expect(JSON.stringify(signInSnippet(kind, ORIGIN))).not.toMatch(/kan_|Bearer/);
  });

  it("AI app: the lines for Claude Code and Codex and the settings for other apps, all with the one address", () => {
    expect(aiAddress(ORIGIN)).toBe("https://board.example.com/mcp");
    const s = aiSnippets(AI, ORIGIN);
    expect(s.map((x) => x.title)).toEqual(["Claude Code", "Codex", "Other apps"]);
    // Its name differs from the bridge's "kanished", so both entries can exist.
    expect(s[0]?.text).toBe(
      `claude mcp add --scope user --transport http kanished-web https://board.example.com/mcp --header "Authorization: Bearer kan_ai_abc-DEF_123"`,
    );
    // Claude Code refuses a second entry with the same name, for example after Disconnect.
    expect(s[0]?.steps).toEqual(["Connected before? First run: `claude mcp remove kanished-web`", RUN]);
    // codex mcp add has no option for a header with a token: the settings file has.
    expect(s[1]?.text).toBe(
      `[mcp_servers.kanished-web]\nurl = "https://board.example.com/mcp"\nhttp_headers = { Authorization = "Bearer kan_ai_abc-DEF_123" }`,
    );
    expect(JSON.parse(s[2]?.text ?? "")).toEqual({
      mcpServers: {
        "kanished-web": { type: "http", url: "https://board.example.com/mcp", headers: { Authorization: "Bearer kan_ai_abc-DEF_123" } },
      },
    });
    // The steps are read, never copied: no token in them, and none in the address.
    for (const x of s) expect((x.steps ?? []).join(" ")).not.toContain(AI);
    for (const x of s) expect(x.text).not.toContain(`${ORIGIN}/mcp/`);
    // Only the block of the program that the person chose, when it is known.
    for (const [i, kind] of (["code", "codex", "other"] as const).entries()) expect(aiSnippets(AI, ORIGIN, false, kind)).toEqual([s[i]]);
    expect(aiSnippets(AI, ORIGIN, false, "web")).toEqual(s);
  });

  it("AI app with a new token: the old entry goes first", () => {
    const [first] = aiSnippets(AI, ORIGIN, true);
    expect(first?.steps).toEqual(["Remove the old entry: `claude mcp remove kanished-web`", RUN]);
    expect(first?.text).toBe(aiSnippets(AI, ORIGIN)[0]?.text);
  });

  it("a token is never offered to claude.ai, which signs in instead, and nothing offers a retired token", () => {
    const all = JSON.stringify([...KINDS.map((kind) => localSnippet(LOCAL, kind)), aiSnippets(AI, ORIGIN), aiSnippets(AI, ORIGIN, true)]);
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
    expect(localSnippet(local, "code").text).toContain(` -e KANISHED_TOKEN="${local}" -- `);
    const ai = formatAiToken(new Uint8Array(32).fill(255));
    expect(ai).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    expect(aiSnippets(ai, ORIGIN)[0]?.text).toContain(`Bearer ${ai}"`);
  });
});
