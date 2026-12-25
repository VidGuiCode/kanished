// The setup lines shown with a new API token (P3-02, FR-TOKEN-02): pure text builders, no DOM.
// A token is "kan_local_" or "kan_ai_" plus base64url characters (PROTOCOL.md §9), so it needs no escaping
// inside the double quotes of a shell line; the JSON blocks are built with JSON.stringify.

// Snippet is one setup block: a title and the text to copy.
export interface Snippet {
  title: string;
  // text is what the block shows in its box and what its Copy button copies.
  text: string;
  // steps are numbered instructions above the box. They are read, never copied (P3-FIX-03). A part
  // between backticks is something to type and is shown as code.
  steps?: string[];
  // copyLabel names what Copy copies when the title does not say it.
  copyLabel?: string;
}

// AiKind is the answer to the question which AI app to connect (views/ai-ways.ts).
export type AiKind = "web" | "code" | "codex" | "other";

// localSnippet returns the setup block of a local token: how the program that the person chose starts the bridge.
// The bridge gets its token in the environment: every account on the computer can read the arguments of a running
// program. Claude Code adds the entry for the folder it runs in, and refuses a second one of that name: the old
// one would go on with its board. Codex has one list for all folders, and a new entry replaces the old one.
//
// TODO(P5-05): add the line for the bridge in Docker when the image is published (claude mcp add kanished -e
// KANISHED_TOKEN="<token>" -- docker run -i --rm -e KANISHED_TOKEN <image> mcp, with the note that a bridge in
// Docker cannot reach a server at localhost). Until then the line cannot work, so it is not offered (P3-FIX-03).
export function localSnippet(token: string, kind: AiKind): Snippet {
  if (kind === "code") {
    return {
      title: "Claude Code",
      steps: [
        "Open a terminal in the folder where you use Claude Code. The line works only there.",
        "Is a board connected there already, or an old token? First run: `claude mcp remove kanished`",
        RUN,
      ],
      text: `claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`,
    };
  }
  if (kind === "codex") {
    return {
      title: "Codex",
      steps: [`${RUN} It is for all folders, and takes the place of a board that was connected this way before.`],
      text: `codex mcp add kanished --env KANISHED_TOKEN="${token}" -- kanished mcp`,
    };
  }
  return {
    title: "Settings of the program",
    steps: ["Put this text into the settings file of the program. If “kanished” is there already, replace it: it opens another board or has an old token."],
    text: json({ kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: token } } }),
  };
}

const RUN = "Run the line below in a terminal.";
const json = (mcpServers: object): string => JSON.stringify({ mcpServers }, null, 2);

// aiAddress is where a web AI app connects to. origin is the page's origin, for example
// "https://board.example.com".
export function aiAddress(origin: string): string {
  return `${origin}/mcp`;
}

// signInSnippet returns how an app signs in, which needs no token. codex mcp add starts the sign-in by itself;
// a second one would connect the app twice. Claude Code has a command of its own for it.
export function signInSnippet(kind: AiKind, origin: string): Snippet {
  const url = aiAddress(origin);
  const opens = "A page of Kanished opens in your browser. Choose the boards there and press Connect.";
  if (kind === "code") {
    return {
      title: "Claude Code",
      steps: ["Connected before? First run: `claude mcp remove kanished-web`", "Run both lines below in a terminal. They are for all folders.", opens],
      text: `claude mcp add --scope user --transport http kanished-web ${url}\nclaude mcp login kanished-web`,
    };
  }
  if (kind === "codex") {
    return { title: "Codex", steps: [RUN, `${opens} If no page opens, run: \`codex mcp login kanished-web\``], text: `codex mcp add kanished-web --url ${url}` };
  }
  return {
    title: "",
    steps: [
      ...(kind === "web" ? ["In claude.ai open Settings, Connectors, Add custom connector. In ChatGPT open Settings, turn on Developer mode and create an app. Your server must be reachable from the internet over https."] : []),
      "Enter the address below in the app and connect.",
      opens,
    ],
    text: url,
    copyLabel: "Copy the address",
  };
}

// aiSnippets returns the setup blocks for the token of an AI app (PROTOCOL.md §9.2): the one of the app that the
// person chose, or all when nobody knows which it is ("web"). The entry is called kanished-web, so it can stand beside the
// "kanished" of the bridge, and is there in every folder (--scope user). Claude Code refuses a second entry of that
// name, so the old one goes first. again: the app surely has one, with the old token.
export function aiSnippets(token: string, origin: string, again = false, kind: AiKind = "web"): Snippet[] {
  const url = aiAddress(origin);
  const bearer = `Bearer ${token}`;
  const all: Partial<Record<AiKind, Snippet>> = {
    code: {
      title: "Claude Code",
      steps: [`${again ? "Remove the old entry" : "Connected before? First run"}: \`claude mcp remove kanished-web\``, RUN],
      text: `claude mcp add --scope user --transport http kanished-web ${url} --header "Authorization: ${bearer}"`,
      copyLabel: "Copy the line for Claude Code",
    },
    codex: {
      title: "Codex",
      steps: ["Put this text into the file `.codex/config.toml` in your home folder, in place of an older `kanished-web`."],
      text: `[mcp_servers.kanished-web]\nurl = "${url}"\nhttp_headers = { Authorization = "${bearer}" }`,
    },
    other: {
      title: "Other apps",
      steps: ["Enter the address and the token from above.", "If the app has a settings file, use the text below."],
      text: json({ "kanished-web": { type: "http", url, headers: { Authorization: bearer } } }),
      copyLabel: "Copy the settings for other apps",
    },
  };
  const one = all[kind];
  return one === undefined ? Object.values(all) : [one];
}
