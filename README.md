# Kanished

> The open-source, self-hosted kanban that **kanishes** when you're done.

Kanished is an ephemeral, end-to-end encrypted, AI-native kanban. Create a room in one click,
share a link, work together — with any AI agent able to drive the board over MCP — and when the
project ends, the room burns itself. The server stores only encrypted data. Whoever runs it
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
- **Burns when done.** The owner exports (Markdown + JSON, decrypted in the browser) and burns the
  room. Or it deletes itself after 30 days without activity — every visit or edit resets the
  timer. The owner can extend the limit up to 6 months.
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

**Behind the proxy, tell Kanished to trust it.** Until you do, the server sees every visitor at
the proxy's address, and all of them share one set of limits: ten new rooms use up the day for
everybody, and one busy person can lock out the rest. Set `KANISHED_TRUSTED_PROXIES` in
`docker-compose.yml` to the address the proxy's requests come from, then run
`docker compose up -d` again. For a proxy on the same host that is the gateway of the compose
network:

```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$(docker compose ps -q kanished)"
```

For a proxy in a container of its own, use the subnet of the network it shares with Kanished. The
proxy must set `X-Forwarded-For` (Caddy and Traefik do; in nginx add
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). To check, open the site through
the proxy: `docker compose logs kanished | grep "X-Forwarded-For ignored"` prints nothing. When it
prints a line, `peer` in it is the address to set. The gateway can change when the network is
created again; the compose file shows how to fix it.

Then open your domain, create a room, share the join link.

To run without Docker: `KANISHED_DATA_DIR=./data go run ./cmd/kanished serve`.

Behind a reverse proxy also set `KANISHED_PUBLIC_URL` to your address, for example
`https://board.example.com`. Web AI apps are told to sign in there.

### Connect an AI agent

**Local token** (fully encrypted, via the bridge) — in the room, open **Room → API tokens** and create
one:

```bash
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- kanished mcp
```

(Use the equivalent `mcp add` command for your client.) `kanished mcp --token "kan_local_..."` works
too, but other accounts on the same computer can read the arguments of a running program.

**AI connection with a token** (Claude Code and other apps, several boards with one token) — in the room, open **Room → API
tokens → Connect with a token**, choose for each of your boards what the app may do, and give the app the
address and the token that the page shows once:

```
URL:    https://board.example.com/mcp
Header: Authorization: Bearer kan_ai_...
```

For Claude Code the page has a line to copy. Boards and rights are changed on the same page later, on
any of your boards, without touching the AI app. Disconnect the app there too: removing it in the app
alone does not end its access. While an AI app works on a board, the server can read that board; it
keeps no readable copy. Older tokens that begin with `kan_web_` do not work any more.

**claude.ai** (and other web AI apps that sign in) needs no token. Use the browser that has your boards:

1. In claude.ai open **Settings → Connectors → Add custom connector** and enter `https://board.example.com/mcp`.
2. Connect it. A page of Kanished opens. Check that it names `claude.ai`, choose what it may do on each board, and
   press **Connect**.

Your server must be reachable from the internet over https. The connection then also works in the Claude app on your
phone. To end it, disconnect the app under **Room → API tokens** of any of these boards.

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
