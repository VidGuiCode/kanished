// The setup lines shown with a new API token (P3-02, FR-TOKEN-02): pure text builders, no DOM.
// A token is "kan_<kind>_" plus base64url characters (PROTOCOL.md §9), so it needs no escaping
// inside the double quotes of a shell line; the JSON blocks are built with JSON.stringify.

// Snippet is one setup block: a title, the text to copy and an optional note below it.
export interface Snippet {
  title: string;
  // text is what the block shows in its box and what its Copy button copies.
  text: string;
  note?: string;
  // steps are numbered instructions above the box. They are read, never copied (P3-FIX-03).
  steps?: string[];
  // copyLabel names what Copy copies when the title does not say it.
  copyLabel?: string;
}

// PROGRAM_NOTE says what the bridge line needs and where it comes from. There is no download yet
// (FR-MCP-08), so the note names the README section and gives no link.
export const PROGRAM_NOTE = "Needs the kanished program on this computer: see “The kanished program” in the README.";

// snippetsFor returns the setup blocks of a token: for a local token the bridge lines, for a web
// connector token the lines for apps that connect by URL. The bridge gets its token in the
// environment: every account on the computer can read the arguments of a running program.
// origin is the page's origin, for example "https://board.example.com".
export function snippetsFor(kind: "local" | "web", token: string, origin: string): Snippet[] {
  if (kind === "local") {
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
  const url = `${origin}/mcp`;
  return [
    {
      title: "Claude Code (HTTP)",
      text: `claude mcp add --transport http kanished ${url} --header "Authorization: Bearer ${token}"`,
    },
    {
      // The steps are read; only the address is something to paste, so only it is copied.
      title: "claude.ai (custom connector)",
      steps: [
        "In claude.ai, open Settings → Connectors → Add custom connector.",
        "Name: Kanished. URL: the address below.",
        "Click Connect. If the Kanished page that opens asks for a token, paste the token from above.",
      ],
      text: url,
      copyLabel: "Copy the connector address",
    },
    {
      title: "Other MCP clients (JSON config)",
      text: JSON.stringify(
        { mcpServers: { kanished: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } },
        null,
        2,
      ),
    },
  ];
}
