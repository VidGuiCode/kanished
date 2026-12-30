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
- **AI-native via MCP.** Two ways: a **local token** (in any room under **AI connections**) for the small
  bridge that runs next to your agent (stays fully encrypted), or an **AI connection** for web AI apps:
  claude.ai signs in on a page of Kanished, other apps get one address and one token. You choose the
  boards (the server decrypts in memory while it answers; the room shows "AI connector active"). Agents
  can list boards, create/move/update cards, comment, and read a full card as one Markdown document.
- **Burns when done.** A room deletes itself after 30 days without activity — every visit or edit resets
  the timer — and a new one that nobody used after 24 hours. The board says when, and warns in the last
  week. The owner can choose 7 days to 6 months, burn the room at once, or move the board to a fresh room
  with a new key and new links, for example when a link got into the wrong hands. Everybody who can open the
  board can export it at any time (Markdown + JSON, made in the browser). Kanished cannot open an exported file again.
- **Lightweight self-host.** One static Go binary in a tiny container, one port, one data volume,
  one SQLite file per room. Put it behind your reverse proxy and you are done.

## Deploy on a VPS (about 10 minutes)

You need:

- a server with [Docker](https://docs.docker.com/engine/install/) and Docker Compose, installed the normal way, not in
  rootless mode. `docker ps` prints a table and `docker compose version` a version. When `docker ps` says
  `permission denied`, become root with `sudo -i`, also each time you come back, or add your user to the group
  [`docker`](https://docs.docker.com/engine/install/linux-postinstall/) and log in again;
- a domain name **only for Kanished**, for example `board.example.com`, with an `A` record that points to the server.
  Make no `AAAA` record (IPv6) when the proxy runs in Docker, which would hide the addresses of these visitors;
- ports 80 and 443 open to the internet.

Kanished itself speaks plain http to a reverse proxy, and the proxy gives people https. That is required: browsers offer
the encryption that Kanished uses only on `https://` pages and on `localhost`.

Everything is in one folder:

```bash
mkdir -p ~/kanished && cd ~/kanished
```

Then pick **one** of these. Not sure? Take Caddy.

| | Take this when |
|---|---|
| [Caddy](#with-caddy) | nothing uses ports 80 and 443 yet |
| [Traefik](#with-traefik) | the same, and you prefer Traefik |
| [Your own proxy](#with-the-proxy-you-have) | Caddy, nginx, Traefik or another proxy already runs on the server |

### With Caddy

Write your domain into the third line:

```bash
curl -fsSLO https://raw.githubusercontent.com/VidGuiCode/kanished/main/deploy/caddy/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/VidGuiCode/kanished/main/deploy/caddy/Caddyfile
echo 'KANISHED_SITE=board.example.com' > .env
docker compose up -d
```

Caddy gets the certificate by itself, usually within a minute. Go on with [Check it](#check-it).

### With Traefik

Write your domain and your e-mail address into the second and third line. Let's Encrypt gets the address with the request
for the certificate.

```bash
curl -fsSLO https://raw.githubusercontent.com/VidGuiCode/kanished/main/deploy/traefik/docker-compose.yml
echo 'KANISHED_HOST=board.example.com' > .env
echo 'KANISHED_ACME_EMAIL=you@example.com' >> .env
docker compose up -d
```

Go on with [Check it](#check-it).

### With the proxy you have

Start Kanished alone. It answers only on this server, at `127.0.0.1:8080`:

```bash
curl -fsSLO https://raw.githubusercontent.com/VidGuiCode/kanished/main/deploy/docker-compose.yml
docker compose up -d
curl http://127.0.0.1:8080/healthz
```

The last line prints `{"status":"ok"}`. It prints an error? Kanished needs a moment to start: run that line again.

Then point your proxy at it.

**Caddy on the server.** Add this to `/etc/caddy/Caddyfile`, then run `sudo systemctl reload caddy`:

```
board.example.com {
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
```

**nginx on the server.** Write your domain into the second and the last line. The last one gets the certificate and needs
[certbot](https://certbot.eff.org/) with its nginx plugin:

```bash
sudo curl -fsSL -o /etc/nginx/conf.d/kanished.conf https://raw.githubusercontent.com/VidGuiCode/kanished/main/deploy/nginx/kanished.conf
sudo sed -i 's/board\.example\.com/YOUR.DOMAIN/' /etc/nginx/conf.d/kanished.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d YOUR.DOMAIN
```

**A proxy in a container.** Let it join the network `kanished` and send to `http://kanished:8080`. In the compose file of
the proxy, add the network to its service, next to the networks that are there, and at the end of the file:

```yaml
services:
  your-proxy:
    networks: [default, kanished]
networks:
  kanished:
    external: true
```

The labels for Traefik are in [deploy/traefik](deploy/traefik/docker-compose.yml). An nginx in a container with your own
certificate is in [deploy/nginx](deploy/nginx).

**Another proxy** has to pass on every path (also `/mcp`, `/oauth/` and `/.well-known/`) and the `Host` header, set
`X-Forwarded-For` and `X-Forwarded-Proto`, take uploads of 9 MB, and neither hold back nor cut off the live updates
under `/api/v1/rooms/`: they are Server-Sent Events, stay open for hours and carry a line at least every 25 seconds.

### Check it

1. `docker compose ps` shows `healthy` for `kanished`. This takes up to half a minute.
2. Open `https://board.example.com` with your domain and create a room. You are on the board at once.
3. Now this prints **nothing**:

   ```bash
   docker compose logs kanished | grep "X-Forwarded-For ignored"
   ```

   It prints a line? Then go through the next section.

### Who is a visitor: `KANISHED_TRUSTED_PROXIES`

Kanished limits what one address may do. Behind a proxy, all requests come from the proxy, and only the proxy knows the real
address of a visitor. This setting names the proxies that Kanished believes. When it is wrong, all people share
one limit, and one busy person locks out everybody.

**The files above have the right value, `172.30.89.0/24`. Change nothing** when the proxy runs in one of the examples, on the
same server or in the network `kanished`: its requests always come from that range.

You need another value only here:

| Your setup | `KANISHED_TRUSTED_PROXIES` |
|---|---|
| The proxy runs on another machine | the private address of that machine. Put the private address of this server in place of `127.0.0.1` under `ports` |
| A CDN is in front of your proxy | `172.30.89.0/24` and the address ranges of the CDN, with commas between them. Caddy and Traefik also need these ranges in their own settings, or they do not pass the visitor on. **Kanished cannot warn you here.** It is simpler without the CDN |
| Docker says "Pool overlaps with other one on this address space" | choose another range, and write it in all three places of the file: `subnet`, `gateway` (the same range with `.1` at the end) and this setting |

When the check above printed a line, look at the address after `peer`:

- **It begins with `172.30.89.`** The setting was changed or removed. Put `172.30.89.0/24` back.
- **It is another address of your own proxy.** Write exactly this address there. A container that is not in the network
  `kanished` should join it instead.
- **You do not know it.** Do **not** write it there. Somebody reached Kanished without the proxy: when the service `kanished`
  in `docker-compose.yml` has `ports`, the line has to begin with `127.0.0.1:`.

Run `docker compose up -d` after a change, open the site again and repeat the check. Never write `0.0.0.0/0`: then every
visitor can pretend to be somebody else, and no limit stops them.

### Good to know

- **The domain is only for Kanished.** It tells browsers to use only https for its name, for a year and on every port, so
  another service on `http://` under the same name does not open in them any more. Other names, also
  `other.board.example.com`, are not affected.
- **Port 8080 is in use already?** Write another number between the two colons, for example `127.0.0.1:8090:8080`, and use it in
  your proxy too.
- **To try it on your own computer** you need no proxy: see [Development](#development).

## Configuration

Settings are environment variables. They all stand in `docker-compose.yml` under `environment`: take away the `#` in
front of the name, change the value and run `docker compose up -d`. Kanished does not start with a value that it does
not understand; `docker compose logs kanished` then says which one.

| Variable | Default | What it does |
|---|---|---|
| `KANISHED_TRUSTED_PROXIES` | empty, `172.30.89.0/24` in `deploy/` | Addresses of your reverse proxy, with commas between them. Only requests from these addresses may say who the real client is (`X-Forwarded-For`). Wrong or empty: every user shares one rate limit. [More](#who-is-a-visitor-kanished_trusted_proxies) |
| `KANISHED_PUBLIC_URL` | empty: from the request | The address people open, like `https://board.example.com`. Web AI apps such as claude.ai sign in there. The examples work without it; set it when your proxy changes the `Host` header |
| `KANISHED_CREATE_PASSWORD` | empty: everybody may create rooms | Asked for when somebody creates a room, not when they join one. At most 256 bytes. Write `$$` for a `$` |
| `KANISHED_METRICS_ADDR` | empty: off | Address for numbers in the Prometheus format at `/metrics`, for example `:9090`: rooms, storage, requests, never content or addresses. It has no password: never publish this port to the internet |
| `KANISHED_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `KANISHED_MAX_ROOMS` | `500` | Rooms on this server |
| `KANISHED_ROOMS_PER_IP_PER_DAY` | `10` | New rooms from one address in 24 hours |
| `KANISHED_MAX_ROOM_SIZE` | `50MB` | Size of one room, at least `128KB` |
| `KANISHED_MAX_TOTAL_STORAGE` | `5GB` | Size of all data, at least `8MB`. When it is reached, boards can be read but not changed, until there is space again: delete a room or set a higher limit |
| `KANISHED_MAX_CARDS_PER_ROOM` | `1000` | Cards on a board; the app and the AI tools keep to it |
| `KANISHED_MAX_COLUMNS_PER_BOARD` | `20` | Columns on a board, at least `3`; the same |
| `KANISHED_MAX_TOKENS_PER_ROOM` | `20` | API tokens of one room |
| `KANISHED_MAX_RECORDS` | `1000` | AI connections on this server, and as many personal lists of boards |
| `KANISHED_UNUSED_ROOM_TTL` | `24h` | A new room that nobody used is deleted this long after it was last opened |
| `KANISHED_RATE_LIMIT` | `60/min` | For each address: creating rooms, wrong links and tokens, the page where AI apps sign in |
| `KANISHED_RATE_LIMIT_LINK` | `600/min` | For each link and room: all work on the board. At least 5 requests, like `5/min` |
| `KANISHED_RATE_LIMIT_ADDRESS` | `600/min` | For each address: all use of links. At least 5 requests |
| `KANISHED_RATE_LIMIT_PRESENCE` | `120/min` | For each link and room: who is online |
| `KANISHED_RATE_LIMIT_TOKEN` | `300/min` | For each API token and each AI connection |
| `KANISHED_ADDR` | `:8080` | Where the server listens, in the container |
| `KANISHED_DATA_DIR` | `/data` | The data folder, in the container |

A rate is a number and `/sec`, `/min` or `/hour`. When a limit is reached, the app says so in plain words. How the
limits work together: [DESIGN.md](docs/DESIGN.md#limits--anti-spam).

## Backups

The volume `kanished-data` holds everything: encrypted room files, encrypted lists of boards and hashes of links and tokens.
A backup cannot be read without a link, a token or a personal code that opens its rooms.

This makes a backup in the folder `~/kanished`. Kanished has to stop for it, because a copy of a running server can be
damaged. Your backup is ready when the block prints `saved` and a name:

```bash
cd ~/kanished
docker compose stop kanished &&
docker run --rm -e FILE="kanished-$(date +%F-%H%M%S).tgz" -v kanished-data:/data:ro -v "$PWD":/backup busybox:1.38.0 sh -ec '
  trap "exit 1" HUP INT TERM
  trap "rm -f /backup/$FILE.part" EXIT
  cd /data
  if [ ! -d rooms ] || [ -e restore/unfinished ]; then echo "This volume has no complete data."; exit 1; fi
  tar czf "/backup/$FILE.part" $(ls | grep -vx restore)
  tar tzf "/backup/$FILE.part" >/dev/null
  mv "/backup/$FILE.part" "/backup/$FILE"
  echo "saved $FILE"' || echo "NOTHING was saved. The lines above say why."
docker compose start kanished
```

Keep a copy on another machine too.

### Restore a backup

**Everything on the server is replaced by the backup.** On a new server, do the steps of
[Deploy](#deploy-on-a-vps-about-10-minutes) first. The backup has to be in `~/kanished`; write its name into the third line:

```bash
cd ~/kanished
if docker compose stop kanished &&
docker run --rm --name kanished-restore -e FILE=kanished-2026-12-31-180000.tgz -v kanished-data:/data -v "$PWD":/backup:ro busybox:1.38.0 sh -ec '
  trap "" HUP INT TERM
  move() { for f in instance.db* rooms; do [ ! -e "$f" ] || mv "$f" "$1"; done; }
  cd /data
  if [ -d restore/unfinished/rooms ]; then rm -rf instance.db* rooms; mv restore/unfinished/rooms .; fi
  if [ -d restore/unfinished ]; then cd restore/unfinished; move /data; cd /data; rmdir restore/unfinished; fi
  if [ ! -d rooms ]; then echo "Start Kanished once before you restore."; exit 1; fi
  trap "exit 1" HUP INT TERM
  trap "rm -rf /data/restore/new" EXIT
  rm -rf restore/new
  mkdir -p restore/new
  tar xzf "/backup/$FILE" -C restore/new
  if [ ! -d restore/new/rooms ]; then echo "$FILE is not a backup of Kanished."; exit 1; fi
  sync
  trap "" HUP INT TERM
  mkdir restore/unfinished
  move restore/unfinished
  cd restore/new
  move /data
  cd /data
  sync
  OLD="restore/before-$(date +%F-%H%M%S)"
  while [ -e "$OLD" ]; do OLD="$OLD-2"; done
  mv restore/unfinished "$OLD"
  echo "restored. The data from before is in $OLD"'
then docker compose start kanished
else
  docker wait kanished-restore >/dev/null 2>&1
  echo "NOT restored. The lines above say why. To go on with the data from before: docker compose start kanished"
fi
```

- **It says `NOT restored`?** Nothing is lost: the data from before is put aside only after the whole backup is unpacked.
  Repair what the lines above it say, for example a wrong name, a damaged file or a full disk, and run the block again. It needs
  free space for a second copy of the data.
- **It says `restored`, but Kanished cannot be started?** The boards of the backup are in place. Run `docker compose up -d`.
- **Kanished does not start, and its log says `a restore did not finish`?** The machine went down in the middle. Run the block
  again: it first puts the data from before back, then restores the backup. If the backup is damaged, `docker compose start
  kanished` goes on with the data from before.
- **Look at your boards, then delete the data from before.** Until then it takes space in the volume:

  ```bash
  docker run --rm -v kanished-data:/data busybox:1.38.0 sh -c 'rm -rf /data/restore/before-*'
  ```

- **It was the wrong backup?** This makes a backup file of the data from before, with the name that the block printed. Restore it in the
  same way:

  ```bash
  cd ~/kanished
  docker run --rm -v kanished-data:/data:ro -v "$PWD":/backup busybox:1.38.0 tar czf /backup/kanished-before.tgz -C /data/restore/before-2026-12-31-181500 .
  ```

- **A restored backup also brings back what people ended since:** links, API tokens, personal codes and the
  sign-ins of AI apps that were replaced or removed, perhaps because somebody else had them, work again, and burned rooms
  are there again. Tell people to end them once more ([how](docs/DESIGN.md#timer--persistence)). What was
  changed on the boards since the backup is lost.
- **A burned room stays in older backups**, and in the data from before a restore, until you delete them. Whoever still has a
  link of that room and gets such a copy can read it.

### From an older installation

Did you install Kanished with `git clone` and `docker compose up -d --build`? Then your boards are in another volume,
normally `kanished_kanished-data` (`docker volume ls` shows it), and the files of today start with an empty one. Your boards
are not lost. Move them once, and do not remove them from a browser before that:

1. Make a [backup](#backups), with `kanished_kanished-data` in place of `kanished-data` in the block.
2. Put the old folder aside, then do the steps of [Deploy](#deploy-on-a-vps-about-10-minutes). Your old settings are in
   `~/kanished-old/docker-compose.yml`. Skip this step when Kanished runs with the files of today already.

   ```bash
   cd ~/kanished && docker compose down && cd ~ && mv kanished kanished-old
   ```

3. [Restore](#restore-a-backup) the backup. Did you do step 2? Then copy it from `~/kanished-old` to `~/kanished` first.

The old volume stays as it is. Delete it with `docker volume rm kanished_kanished-data` when your boards are there.

## Updating

Make a [backup](#backups) first: a newer version can change the files, and an older one cannot open them after that. Then:

```bash
cd ~/kanished
docker compose pull && docker compose up -d
```

Boards that are open connect again by themselves. The [changelog](CHANGELOG.md) says what is new.

To stay on one version until you decide, add it to the file `.env`:

```bash
echo 'KANISHED_IMAGE=ghcr.io/vidguicode/kanished:1.0.0' >> .env
```

To change your domain or a setting later, edit `.env` or `docker-compose.yml` and run `docker compose up -d`. Do not repeat
the commands of the first setup: they replace both files, and your version, your password and your limits are gone.

The versions of Caddy, Traefik and nginx are written in `docker-compose.yml`. Updating them is up to you.

## Running a public instance

Everybody who knows the address can create rooms. These limits protect the server from the start: 500 rooms, 10 new rooms a
day from one address, 50 MB for a room and 5 GB for all, and limits for the number of requests. Unused rooms delete themselves.
All of it can be changed: [Configuration](#configuration).

**You cannot see what people put on your instance — that is the point.** You can see how many rooms exist and how big they
are, and delete room files. Decide whether you want an open instance; if not, set `KANISHED_CREATE_PASSWORD`: then only
people with the password create rooms, and everybody with a link still joins.

This shows the rooms and their sizes:

```bash
docker run --rm -v kanished-data:/data:ro busybox:1.38.0 ls -l /data/rooms
```

This deletes one room. `ROOM_ID` is the part of its address between `/r/` and `#`:

```bash
cd ~/kanished
docker compose stop kanished &&
docker run --rm -v kanished-data:/data busybox:1.38.0 sh -c 'rm /data/rooms/ROOM_ID.db*'
docker compose start kanished
```

## Connect an AI agent

In the room, open **Room → AI connections** and answer which AI app you want to connect. The page then shows the steps for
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

An app that cannot sign in? `curl https://board.example.com/.well-known/oauth-protected-resource` shows the address that
apps are sent to, after `resource`. When it is not yours, set `KANISHED_PUBLIC_URL` ([Configuration](#configuration)).

**Private, over the bridge.** The [kanished program](#the-kanished-program) runs on your computer and opens the board
there, so the server never sees its key. Create a local token on the page, then run its line. For Claude Code it
counts for the folder in which you run it:

```bash
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- kanished mcp
```

For Codex it counts for all folders:

```bash
codex mcp add kanished --env KANISHED_TOKEN="kan_local_..." -- kanished mcp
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

The bridge is the `kanished` program itself (`kanished mcp`). Download it for Windows, macOS or Linux from the
[releases page](https://github.com/VidGuiCode/kanished/releases): `amd64` is for most computers, `arm64` for a Mac with an
Apple chip and other ARM computers. Rename the file to `kanished` (`kanished.exe` on Windows) and put it in a folder on
your `PATH`. On Linux and macOS, with the version you want and your system in the first line (`linux_amd64`, `linux_arm64`,
`darwin_arm64` or `darwin_amd64`; `darwin` is macOS):

```bash
VERSION=1.0.0 SYSTEM=linux_amd64
curl -fsSL -o kanished "https://github.com/VidGuiCode/kanished/releases/download/v${VERSION}/kanished_${VERSION}_${SYSTEM}"
chmod +x kanished && sudo mv kanished /usr/local/bin/
kanished version
```

`SHA256SUMS` on the same page has the checksums.

With Docker you need no download. Use this in place of `kanished mcp` above, for Claude Code for example:

```bash
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- docker run -i --rm -e KANISHED_TOKEN ghcr.io/vidguicode/kanished mcp
```

This does not reach a Kanished at `http://localhost`: in a container, `localhost` is the container itself. Use the program there.

To build it yourself you need Node.js 22 and Go:

```bash
git clone https://github.com/VidGuiCode/kanished.git && cd kanished
(cd web && npm ci && npm run build)
go build -o kanished ./cmd/kanished
```

## MCP tools

Agents can list boards, read a board or a whole card as one Markdown document, create, move,
rename and archive cards, set priority, dates, assignees and labels, manage checklists and
dependencies, and comment. An agent's `delete_card` archives the card (it can be restored).
The exact list is [PROTOCOL.md §11](docs/PROTOCOL.md#11-mcp-tools).

## Security

- The key of a room is in its link, after the `#`, and never reaches the server. The server stores ciphertext and hashes.
  While an AI app that signed in or has a `kan_ai_` token works on a board, the server can read that board.
- Everybody with a link has its rights. The page comes from the server, so people have to trust whoever runs it not to
  change the program.
- What the operator can and cannot see, and the known limits: [docs/SECURITY.md](docs/SECURITY.md). To report
  a vulnerability: [SECURITY.md](SECURITY.md).

## Development

```bash
git clone https://github.com/VidGuiCode/kanished.git && cd kanished
docker compose up -d --build
```

Then open `http://localhost:8080`. Do this on your own computer, not on a server where Kanished runs: both have the name
`kanished`, and this one would take the place of the other.

All checks, with Go and Node.js 22:

```bash
bash scripts/verify.sh
```

Without Docker, build the web app first, or the server has no pages:

```bash
(cd web && npm ci && npm run build)
KANISHED_DATA_DIR=./data go run ./cmd/kanished serve
```

[docs/](docs/) has the [design](docs/DESIGN.md), the [architecture](docs/ARCHITECTURE.md), the
[protocol](docs/PROTOCOL.md) and the [conventions](docs/CONVENTIONS.md).

## License

MIT — see [LICENSE](LICENSE). The licences of the parts of others in the program are in
[THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES); `kanished licenses` prints both.
