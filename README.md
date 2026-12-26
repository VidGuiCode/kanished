# Kanished

> The open-source, self-hosted kanban that **kanishes** when you're done.

Kanished is an ephemeral, end-to-end encrypted, AI-native kanban. Create a room in one click,
share a link, work together — with any AI agent able to drive the board over MCP — and the room
deletes itself when the project is over. The server stores only encrypted data. Whoever runs it
cannot read your boards — unless the owner opens a room to a web AI app, and then the room shows it.

## Why

- Trello's AI is locked to Atlassian's cloud connectors, requires accounts, and boards live forever.
- Existing open-source kanbans (AgentBoard, Corkboard, Kan.bn) are durable personal tools.
- Kanished owns the throwaway niche: **rooms, not accounts; links, not logins; burn, not archive.**

## How it works

- **Rooms, not accounts.** Create a room and start on the board at once — the room is remembered
  on this device. Share the join link from **Share** (it is derived from your owner key) — a
  teammate picks a display name and is on the board instantly. No signup, ever. Back up only the
  owner key, or save one code for all your boards.
- **One code for all your boards, if you want it.** Save one personal code, enter or scan it on your
  phone or in another browser, and the same boards are there. It needs no name and no email, and the
  server cannot read the list. Whoever has the code can open the boards, and nobody can restore a lost one.
- **End-to-end encrypted, always.** The room key lives only in the link (after the `#`), so it
  never reaches the server. The server stores and relays only encrypted data. Whoever runs it
  cannot read your boards — unless the owner opens a room to a web AI app, and then the room shows it.
- **AI-native via MCP.** Two ways: a **local token** (in any room under **API tokens**) for the small
  bridge that runs next to your agent (stays fully encrypted), or an **AI connection** for web AI apps:
  claude.ai signs in on a page of Kanished, other apps get one address and one token. You choose the
  boards (the server decrypts in memory while it answers; the room shows "AI connector active"). Agents
  can list boards, create/move/update cards, comment, and read a full card as one Markdown document.
- **Burns when done.** A room deletes itself after 30 days without activity — every visit or edit resets
  the timer — and a new one that nobody used after 24 hours. The board says when, and warns in the last
  week. The owner can choose 7 days to 6 months, burn the room at once, or move the board to a fresh room
  with a new key and new links. Everybody who can open the board can export it before (Markdown + JSON,
  made in the browser). Kanished cannot open an exported file again.
- **Lightweight self-host.** One static Go binary in a tiny container, one port, one data volume,
  one SQLite file per room. Put it behind your reverse proxy and you are done.

## Quickstart

```bash
git clone https://github.com/<you>/kanished.git
cd kanished
docker compose up -d --build
```

Then open http://localhost:8080.
Point your reverse proxy (Caddy, Traefik, nginx) at `127.0.0.1:8080` — the compose file binds
the port to localhost only.
HTTPS is required everywhere but on localhost: browsers offer the encryption Kanished uses only on
a secure page, so `http://` with a LAN name or address does not work.

**Give Kanished a host name of its own**, for example `board.example.com`. Behind the proxy it tells browsers to use
only HTTPS for its name, for a year and on every port, so another service on `http://` under the same name would not
open in them any more. Other names, also `other.board.example.com`, are not affected.

**Behind the proxy, set two values** in `docker-compose.yml`, then run `docker compose up -d` again:

1. `KANISHED_PUBLIC_URL`: the address people open, for example `https://board.example.com`. Web AI apps
   are told to sign in there.
2. `KANISHED_TRUSTED_PROXIES`: the address the proxy's requests come from. Until you set it, the server
   sees every visitor at the proxy's address, and all of them share one set of limits: ten new rooms use
   up the day for everybody, and one busy person can lock out the rest. With a CDN or a tunnel in front of your
   proxy, add the addresses it uses too, separated by commas.

For a proxy on the same host the second one is the gateway of the compose network:

```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$(docker compose ps -q kanished)"
```

For a proxy in a container of its own, use the subnet of the network it shares with Kanished. The
gateway can change when the network is created again; the compose file shows how to fix it.

The proxy forwards every path, also `/mcp`, `/oauth/` and `/.well-known/`. Caddy and Traefik send the
headers that Kanished needs by themselves. nginx needs these lines in the `server` block of your domain:

```nginx
client_max_body_size 9m;   # the default of 1 MB refuses the snapshots of large boards
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Live updates must not be buffered. Kanished tells nginx so itself; another proxy may need a setting for it.

To check, open the site through the proxy: `docker compose logs kanished | grep "X-Forwarded-For ignored"`
prints nothing. When it prints a line, `peer` in it is the address to set.

Then open your domain, create a room, share the join link.

To run without Docker you need Node.js 22 and Go. Build the web app first, or the server has no pages:

```bash
(cd web && npm ci && npm run build)
KANISHED_DATA_DIR=./data go run ./cmd/kanished serve
```

### Backups and updates

Everything is in the data folder: `/data` in the container, the volume `kanished-data` in the compose file.

- **Stop the server before you copy the folder** (`docker compose stop`, later `docker compose start`). A
  copy of a running server can be damaged.
- **Copy the folder before every update.** A newer version can change the files, and an older one cannot
  open them after that.
- **A restored backup also brings back what people ended since:** links, API tokens, AI apps and personal
  codes that were replaced or removed, perhaps because someone else had them, work again. Tell people to
  end them once more ([how](docs/DESIGN.md#timer--persistence)). What was changed on the boards since the
  backup is lost.

### Connect an AI agent

In the room, open **Room → API tokens** and answer which AI app you want to connect. The page then shows the steps for
that app, with your address in them. There are three ways:

| Way | For | Can the server read the board? |
|---|---|---|
| **Sign in, without a token** | claude.ai, ChatGPT, Claude Code, Codex and other apps that can sign in; several boards | while the app works |
| **Private**, over the bridge | programs on your computer that start a command; one board | never |
| **With a token** | programs that take an address and a token; several boards | while the app works |

The first and the last are for the owner of a board. While an AI app works on a board, the server can read that board;
it keeps no readable copy, but whoever runs the server could change that.

**Sign in.** Use the browser that has your boards.

- claude.ai: open **Settings → Connectors → Add custom connector** and enter `https://board.example.com/mcp`.
- ChatGPT: open **Settings**, turn on **Developer mode**, create an app and enter the same address.
- Claude Code, for all folders:
  ```bash
  claude mcp add --scope user --transport http kanished-web https://board.example.com/mcp
  claude mcp login kanished-web
  ```
- Codex, for all folders. It starts the sign-in by itself; if no page opens, run `codex mcp login kanished-web`:
  ```bash
  codex mcp add kanished-web --url https://board.example.com/mcp
  ```

A page of Kanished opens. Check who asks, choose what the app may do on each board, and press **Connect**. For claude.ai
and ChatGPT your server must be reachable from the internet over https; the connection then also works in their apps on
your phone.

**Private, over the bridge.** The [kanished program](#the-kanished-program) runs on your computer and opens the board
there, so the server never sees its key. Create a local token on the page, then run its line:

```bash
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- kanished mcp      # Claude Code: for this folder only
codex mcp add kanished --env KANISHED_TOKEN="kan_local_..." -- kanished mcp    # Codex: for all folders
```

Is a board connected this way already, or an old token? Claude Code refuses a second `kanished` in the same folder and
keeps the old one, so run `claude mcp remove kanished` first. Codex puts the new one in place of the old one. To have two
boards at the same time, give the second one another name. `kanished mcp --token "kan_local_..."` works too, but other
accounts on the same computer can read the arguments of a running program.

When the token was revoked or the server cannot be reached, the tools are still listed, and each of them
answers with the reason.

**With a token.** Press **Connect with a token**, choose for each of your boards what the app may do, and give the app
the address and the token that the page shows once:

```
URL:    https://board.example.com/mcp
Header: Authorization: Bearer kan_ai_...
```

The page has the line for Claude Code and the settings for Codex and other apps to copy. Older tokens that begin with
`kan_web_` do not work any more.

Boards and rights of a connected app are changed on the same page later, on any of your boards, without touching the
app. Disconnect it there too: removing Kanished in the app alone does not end its access.

### The kanished program

The bridge is the `kanished` program itself (`kanished mcp`). There is no download yet: build it
from this repository with Node.js and Go.

```bash
cd web && npm ci && npm run build && cd ..
go build -o kanished ./cmd/kanished
```

Put the `kanished` file (`kanished.exe` on Windows) in a folder on your `PATH`.

## MCP tools

Agents can list boards, read a board or a whole card as one Markdown document, create, move,
rename and archive cards, set priority, dates, assignees and labels, manage checklists and
dependencies, and comment. An agent's `delete_card` archives the card (it can be restored).
The exact list is [PROTOCOL.md §11](docs/PROTOCOL.md#11-mcp-tools).

## Roadmap

- [ ] v0.2 — Together: create and go, Share and owner key, several people live on one board
- [ ] v0.3 — AI agents: API tokens, the local bridge and web AI apps drive the board
- [ ] v0.4 — Ephemeral and safe: inactivity timer, export, burn, limits
- [ ] v1.0 — Release: hardened, documented, multi-arch image

## Design decisions

See [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT — see [LICENSE](LICENSE).
