// The setup lines shown with a new API token (P3-02, FR-TOKEN-02): pure text builders, no DOM.
// A token is "kan_local_" or "kan_ai_" plus base64url characters (PROTOCOL.md §9), so it needs no escaping
// inside the double quotes of a shell line; the JSON blocks are built with JSON.stringify.

// Snippet is one setup block: a title, the text to copy and an optional note below it.
export interface Snippet {
  title: string;
  // text is what the block shows in its box and what its Copy button copies.
  text: string;
  note?: string;
  // steps are numbered instructions above the box. They are read, never copied (P3-FIX-03). A part
  // between backticks is something to type and is shown as code.
  steps?: string[];
  // copyLabel names what Copy copies when the title does not say it.
  copyLabel?: string;
}

// PROGRAM_NOTE says what the bridge line needs and where it comes from. There is no download yet
// (FR-MCP-08), so the note names the README section and gives no link.
export const PROGRAM_NOTE = "Needs the kanished program on this computer: see “The kanished program” in the README.";

// CLAUDE_AI_LATER is what the app says about claude.ai as long as it cannot connect.
// TODO(P3-08c): replace it by the steps for claude.ai when the sign-in page is there.
export const CLAUDE_AI_LATER = "claude.ai cannot connect yet.";

// localSnippets returns the setup blocks of a local token: the bridge lines. The bridge gets its
// token in the environment: every account on the computer can read the arguments of a running program.
export function localSnippets(token: string): Snippet[] {
  return [
    {
      title: "Claude Code (bridge)",
      text: `claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`,
      note: PROGRAM_NOTE,
    },
    // TODO(P5-05): add the "Claude Code (bridge in Docker)" block when the image is published
    // (claude mcp add kanished -e KANISHED_TOKEN="<token>" -- docker run -i --rm -e KANISHED_TOKEN
    // <image> mcp, with the note that a bridge in Docker cannot reach a server at localhost). Until then the line cannot
    // work, so it is not offered (P3-FIX-03).
    {
      title: "Other MCP clients (JSON config)",
      text: JSON.stringify(
        { mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: token } } } },
        null,
        2,
      ),
    },
  ];
}

// aiAddress is where a web AI app connects to. origin is the page's origin, for example
// "https://board.example.com".
export function aiAddress(origin: string): string {
  return `${origin}/mcp`;
}

// aiSnippets returns the setup blocks for the token of an AI app (PROTOCOL.md §9.2). The entry is
// called kanished-web, so it can stand beside the "kanished" of the bridge, and is there in every folder
// (--scope user). Claude Code refuses a second entry of that name, so the old one goes first. again: the
// app surely has one, with the old token.
export function aiSnippets(token: string, origin: string, again = false): Snippet[] {
  const url = aiAddress(origin);
  const run = "Run the line below in a terminal.";
  return [
    {
      title: "Claude Code",
      steps: [`${again ? "Remove the old entry" : "Connected before? First run"}: \`claude mcp remove kanished-web\``, run],
      text: `claude mcp add --scope user --transport http kanished-web ${url} --header "Authorization: Bearer ${token}"`,
      copyLabel: "Copy the line for Claude Code",
    },
    {
      title: "Other apps",
      steps: ["Enter the address and the token from above.", "If the app has a settings file, use the text below."],
      text: JSON.stringify(
        { mcpServers: { "kanished-web": { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } },
        null,
        2,
      ),
      copyLabel: "Copy the settings for other apps",
    },
  ];
}
