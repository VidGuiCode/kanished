# Kanished — design decisions

Recorded from the founding brainstorm (2026-11-27). Change this file when a decision changes.

## Name

**Kanished** = kanban + vanished ("the board kanished"). Chosen over EmberBoard, Burn After Use,
HearthBoard, DispoBoard, Throwaway Kanban. Rejected: Kanaway (kanaway.com is a JLPT kana-learning
site; Kanaway Seafoods Inc; "kanaway" is a Tagalog bird word), Campfire (37signals), Slate and
LibreBoard (taken), OpenEmber (robotics framework), Kan.bn / Kanzo / AgentBoard / Corkboard (exist).

## Goals

- **Self-hosted from day one.** Target: one VPS, one domain, one reverse proxy, one container.
- **Lightweight.** Small image, low idle RAM, low CPU per request — many AI requests on a small box.
- **The operator cannot read the boards.** End-to-end encryption is always on. There is no
  plaintext mode. Only exception: a room that its owner opened to a web AI app (see below) — the
  server then decrypts in memory while it answers that AI app, and the room shows it.
- **Easy to put behind a proxy, small attack surface.**

## Core model

- **Rooms are the unit.** One room = one project board. No sign-up. No email,
  password or personal data.
- **Create and go (like draw.io).** Creating a room opens its board at once; the creator is the
  owner on this browser. There is no key card to read first (v0.1 had one; replaced in v0.2).
- **Capability links instead of credentials.** Each room has three links: join link (edit), view
  link (read-only), owner link (timer, reset links, move, burn; every link can export). A **Share**
  button shows, at any time, the links you may give out, with Copy and a QR code: the owner sees
  the join and view links, a member the join link, a viewer the view link.
- **Only the owner key needs a backup.** The owner link is the owner key. The board reminds the
  owner to save it (copy, QR code to open it on a phone, or `room-key.json`) until it is saved, or until
  the person's own code (below) keeps it.
  The join and view secrets are derived from the owner secret with a link version, so the owner key
  alone shows every link again on any device; resetting a link moves it to the next version. They
  are not stored inside the room: viewers hold the room key and could read them.
- **Link format:** `https://<host>/r/<roomId>#k=<roomKey>&t=<accessToken>`. Everything after `#`
  stays in the browser. The browser sends only the access token (in a header); the server stores
  only its hash. The room key is never sent to the server.
- **Losing all links = unrecoverable by design.** The room then expires at its timer, so "lost"
  means "unreachable, then deleted", never "leaked forever".
- **This device remembers.** Browsers store created/joined rooms in localStorage ("rooms on this
  device"; "My boards" with a personal code), so the same browser gets back in without the link.
- **One code for all boards (optional, P3-20 and P3-21).** A person can save one personal code: 28
  generated characters, never chosen. It opens the list of their boards on any other browser or phone,
  and boards added or removed later follow. The browser encrypts the list; the server stores it with a
  hash and the day of its last use, and no name, email, address or exact time. It is an optional,
  anonymous account:
  nobody needs it to create or join a board, nobody can restore a lost one, and whoever has the code can
  open every board in the list. Each browser keeps its own copy, so a lost, old or deleted list never
  takes a board away. A list that is not used for 365 days deletes itself.
  A code can also arrive by a link or a QR code, perhaps from somebody else. So the page first says how many
  boards it opens, and nothing changes before an answer. Boards that are already in the browser join the list only
  after a second question. Removing a board asks first, and says whether it leaves this browser or every device.

## End-to-end encryption (always on, in the MVP)

- **Key:** one random 256-bit room key per room, created in the browser, carried only in the link
  fragment. Cipher: AES-256-GCM (WebCrypto in the browser, Go standard library in the agent bridge).
  The same format on both sides.
- **What the server stores:** an append-only log of encrypted events per room (card created,
  moved, edited, commented, ...), plus encrypted snapshots that clients write to keep the log short.
  The server orders and relays events. It cannot read, search or merge them — clients do that.
- **Permissions without reading:** the server checks the access token's role (view / edit / owner)
  before it accepts a read, a write or a burn. A view link holds the key but no write right.
- **Names are encrypted too:** board, column and card titles, member display names, comments,
  checklists, links.
- **What the server can still see (metadata):** that a room exists, its size, the number and
  timing of events, which token id made each event, IP addresses. Not the content.
- **Known limit:** the web page code comes from the server. An operator who changes the server
  could serve changed page code. This is true for every web-based E2E app. The agent bridge does
  not depend on the served page code.

## AI agents (MCP) — API tokens

There are two ways to let an AI agent work on a board. Both are on the room's **API tokens** page, and
each one can be ended there at any time. The page first asks which AI app the person wants to connect, and shows only the
steps for that one: signing in first, because it needs no token, then the private way over the bridge, then a token. No
answer is chosen in advance, and the sentence that the server can read a board while an AI app works on it stands above all
of them. The private way says in its title that the server never reads the board.

**1. Local token — fully encrypted.** For one room (edit or owner link). A user clicks "Create API
token", gives it a name (for example "Claude — backend tasks") and picks read or edit rights. The token
is shown once. It contains the room id, an access secret and the room key; the server stores only a hash
of the access secret. Used with the Kanished binary in **bridge mode**, which runs
on the agent's machine and decrypts locally. The server never sees the key.

```bash
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- kanished mcp
# or, without installing the binary:
claude mcp add kanished -e KANISHED_TOKEN="kan_local_..." -- docker run -i --rm -e KANISHED_TOKEN ghcr.io/vidguicode/kanished mcp
```

The token goes into the environment, not into the arguments: every account on a computer can read the
arguments of a running program. `--token` still works.

Transport: stdio (Claude Code, Cursor and other MCP clients that run local commands).

**2. AI connection — for claude.ai and other web AI apps, no helper needed.** One connection covers
**several boards**. The owner of the boards ticks them, each with read or edit rights, and gives the AI
app one address and one token:

```
URL:    https://board.example.com/mcp
Header: Authorization: Bearer kan_ai_...
```

Transport: streamable HTTP. Boards are added, changed and removed later in Kanished, without touching
the AI app. The list of ticked boards, with their keys, is stored encrypted. Only the token and the
browsers of the person who made the connection open it (with a personal code: every browser that has the
code), and the server keeps no more than a hash of the token. For a call the server opens the list,
decrypts the one board that the call names **in memory for that request only**, answers, and drops
everything. It never writes a readable key or plaintext to disk or logs. Trade-off, accepted:
while the request runs, the server could read that room. So a room that is open to a web AI app shows a
visible badge **"AI connector active"**, and the page states this in one line. After the last AI app
lost access, the room keeps the note `AI connector was used since <date>`: a changed server could have
kept the room key. A connection that is not used for 90 days deletes itself.

An app that cannot send a header, claude.ai for example, **signs in** instead (OAuth, PROTOCOL.md §12). It
registers itself, the person says yes in the browser, and the app gets an access token for one hour and a
refresh token for the next one. The token of the connection is in the server's memory only while the request
with that yes runs. The wrap key made from it, which opens the list only together with the server's file, is
kept in memory for at most 60 seconds for the code, and after that only sealed inside the tokens that the
AI app holds. There is one sign-in per connection. The server stores one key and one number for it, which
open nothing without the app's token, and no token and no hash of one. A new token for the connection, a new
sign-in or disconnecting ends the old sign-in at once. An old refresh token that comes back is a copy that
someone else may have, and it ends the sign-in too. This is not noticed when it comes within 10 minutes after
the newer one was first used: parts of an app refresh at the same time, and that must not disconnect it. For the
same reason refreshes in the 10 minutes after a renewal give tokens that are worth the same. An app whose parts do not share
the newest tokens can still lose its sign-in, and the person signs in again.
Restoring a backup of the server can bring an ended sign-in back (see [Timer & persistence](#timer--persistence)).

To connect claude.ai: open Settings, Connectors, Add custom connector there, and enter
`https://board.example.com/mcp`. The server must be reachable from the internet over https. claude.ai then opens a
page of Kanished, in the browser that knows the boards. Anybody can register an app with any name, so the page shows
the address the answer goes to in large letters, and the name only as what the app calls itself. It warns about
every address except those of claude.ai, ChatGPT and programs on the person's own device, asks a second time there,
and sends nobody to such an address unasked. The person chooses the boards; nothing is chosen in advance. When the
same app asks again, one press gives it the boards it had. The page also says to go on only when the person started
this in the AI app a moment ago: a link that somebody sent could connect that person's AI app to the boards.

The part "Connected apps" of the API tokens page keeps what is connected: the boards and rights of each app, when it
was connected, a new token, and the end. An app stands only there, not a second time under "Active tokens".
A board that is closed for an app and opened again gives the app a new token, so it comes back as a new member; the page
says that its cards must be assigned again. Only the owner of a board can open it to an app,
and no board is chosen in advance. The page warns when an app may edit one board and reach others,
because text on one board can lead it to copy from another. The web connector
token of one room (`kan_web_...`) is gone: no server accepts it.

**Tools (both ways):** PROTOCOL.md §11 is the list. An agent's `delete_card` archives the card, and
  agents get no burn tool in v1.
- Agents appear as board members with their own token id, name and `@ai` assignee.
- **Audit log:** every event records the actor (token id + encrypted display name). When an AI
  moves a card at 2am, you can see it.

## Timer & persistence

Rooms are deleted by themselves from v0.4 on. The board says when: in its header, or in the Room menu where the
header has no room for it. The owner changes the time with **Keep this room…** in the Room menu.

- **Sliding inactivity timer.** Default: a room is deleted after **30 days without activity**.
  Activity = opening the board, a change, a token change, or an agent's tool call (exact list:
  PROTOCOL.md §6 "Room activity"). An idle open tab does not count.
- **Extend:** the owner can set the inactivity limit to 7 days, 30 days, 90 days or **6 months
  (maximum)**.
- **Unused rooms:** a room to which nobody added anything after it was created is deleted 24 hours after it
  was last opened (`KANISHED_UNUSED_ROOM_TTL`).
- **Wrong clock:** nothing is deleted in the first hour after the server started, and for an hour after its
  clock was set (PROTOCOL.md §8). When the clock was weeks behind, open the boards you want to keep within that
  hour: what people did while it was behind does not count.
- **Warning:** when fewer than 7 days are left, the board shows a banner with "Export now" and, for the owner,
  "Extend". A new room that nobody used yet shows none.
- **Storage:** one SQLite file per room (WAL mode) on a mounted volume. Survives restarts and
  container rebuilds. Not replicated / not HA — it's a self-host. A backup of the volume contains
  only ciphertext.
- **Restoring a backup** also brings back everything that people replaced or ended since: links, API tokens,
  AI connections, their sign-ins and personal codes work again. So people must end them once more: reset the
  link in **Share**, revoke the token under **API tokens** on each board (also the token of an AI app that was
  disconnected, because the app is not in the list of the page any more), give an AI app whose token was
  replaced a new one or sign it in again, and enter an old personal code once more to replace it or to delete
  its list. The timers are those of the backup too: a room whose time is over by now is deleted about an hour
  after the server starts, unless somebody opens it before. So keep the backup until you looked at the boards.
- **A restore that fails** (a damaged file, a full disk, a crash) leaves the old data or the restored data, never a mixture:
  the server does not start while a restore is half done, and the same commands, run again, first put the old data
  back. After a complete restore it stays in the folder `restore` of the volume until the operator deletes it
  ([README](../README.md#restore-a-backup)).

## Burn & export

All of it is in the Room menu: **Export…** for every role, **Move to a fresh room…** and **Burn room…** for the owner.

- **Export runs in the browser**, because the server cannot decrypt: a Markdown file for people and a JSON file
  with everything, saved on the user's device. Kanished cannot open them again.
- **Owner burn:** the dialog offers the export and asks for the name of the room → the server deletes the room file →
  all links and tokens stop working, and every open board says that the room no longer exists. When the answer to
  the burn is lost, the page looks whether the room is still there and says only what it knows.
- **Move to a fresh room:** the owner's way to lock out somebody who has the key. The browser copies the board into
  a new room with a new key and new links. The old room is burned only after the new room is complete and saved on
  this device, and only when nobody changed the old board meanwhile. Until then the move can be cancelled, which
  deletes the new room and leaves the old one as it was. A new room in which somebody worked already is never
  deleted: it stays on this device, and the page says so. When the old room is gone and the new one does not have the
  whole board, because somebody burned one of them meanwhile, the page still has it: it can finish the copy, or make
  another one, or save an export. The new room gets the time of the old one, also when that changes during the move.
- **Files that the server cannot delete yet:** the owner is told, and the room stays in the owner's list of rooms, so
  that it can be burned again if it comes back.
- **Timer expiry:** the server deletes the room file. It cannot export (it has no key), so whoever wants to keep
  something exports it before that; the warning banner reminds of it.
- **What a burn deletes:** the server's copy of the room. Backups that the operator made, the old
  data that a restore put aside and exports that members saved are not affected; a person who still has a link of the room and
  such a copy can read it.

## Limits & anti-spam

Room creation is open: no account, no password by default. Limits in the config protect the
server. All are environment variables in `docker-compose.yml`.

| Variable | Default | What it stops |
|---|---|---|
| `KANISHED_MAX_ROOMS` | 500 | Rooms created until the server is full |
| `KANISHED_ROOMS_PER_IP_PER_DAY` | 10 | One person or bot spamming new rooms |
| `KANISHED_MAX_ROOM_SIZE` | 50MB, at least 128KB | One room filling the disk |
| `KANISHED_MAX_TOTAL_STORAGE` | 5GB, at least 8MB | All rooms together filling the VPS |
| `KANISHED_MAX_CARDS_PER_ROOM` | 1000 | Very large boards (enforced by the app) |
| `KANISHED_MAX_COLUMNS_PER_BOARD` | 20, at least 3 | Same (enforced by the app) |
| `KANISHED_MAX_TOKENS_PER_ROOM` | 20 | API token spam |
| `KANISHED_MAX_RECORDS` | 1000 of each kind | AI connections and personal lists filling the server. New ones are also limited to 10 a day per address and 5 a day per board (lists made with a view link are counted on their own, also 5 a day), and new codes for a list to 20 a day per address |
| `KANISHED_UNUSED_ROOM_TTL` | 24h | Rooms created and never used: they are deleted this long after they were last opened |
| `KANISHED_RATE_LIMIT` | 60/min per address | Strict budget for creating rooms, AI connections and personal lists, the page where AI apps sign in, and failed authentication (wrong links, wrong tokens) |
| `KANISHED_RATE_LIMIT_LINK` | 600/min per link and room, at least 5 requests | Edits from people sharing a link |
| `KANISHED_RATE_LIMIT_ADDRESS` | 600/min per address, at least 5 requests | Floods from one network. AI apps that register or ask where to sign in have a second budget of this size |
| `KANISHED_RATE_LIMIT_PRESENCE` | 120/min per link and room | Presence floods |
| `KANISHED_RATE_LIMIT_TOKEN` | 300/min per API token, the same per AI connection, and again for renewing the tokens of its sign-in | AI agent floods |
| `KANISHED_CREATE_PASSWORD` | empty (off) | Optional lock if the server is ever spammed |

Creating a room, an AI connection or a personal list and failed authentications count against
`KANISHED_RATE_LIMIT` per client address (IPv6 by /64). An AI connection or
a personal list that is opened has the budget of a link. People sharing a link count together in each room,
with a separate, loose limit per address. An AI app that registers or asks where to sign in counts only against
a second budget of that size: its provider sends the requests of all its people from a few addresses, and the
server stores nothing for them. These requests need no link, so they never use up the limit of the boards.
The page to sign in on asks from the person's own browser and counts against `KANISHED_RATE_LIMIT`. An app that
gets or renews its tokens with a real code or refresh token counts only for its AI connection, so nobody at the
same address can keep it from doing so; every other request for tokens counts like a wrong token at `/mcp`.
Page files are free. Presence posts have their own budget for links. All token requests use only the token
budget. Wrong tokens at `/mcp` count against a
budget of their own with the size of `KANISHED_RATE_LIMIT`: the web AI apps of one provider share its
addresses, and one person's wrong token must not lock the others out of anything else. A request to `/mcp`
counts for its AI connection, and a call that opens a board also for the token of that board. The route determines which
limits apply, regardless of request headers. These counters reset on restart.

**Behind a reverse proxy** set `KANISHED_TRUSTED_PROXIES` (comma-separated IPs or CIDRs) to the
address the server sees the proxy at. Without it all visitors share the proxy's address, so one
person's 10 new rooms or failed logins lock out everybody.

**Fixed limits** (not settings) keep the server inside its 128 MB: the size of a page of events,
the memory uploads hold together, the number of open streams (150 per address, 350 in all)
and connections, the number of room files open at once, and the boards that are decrypted for web AI
apps at the same time (2 on a server, 1 per AI connection), the calls that wait for one (32 and 16) and the
size of their answers (DECISIONS.md D-030).

**Other settings**

| Variable | Default | What it does |
|---|---|---|
| `KANISHED_PUBLIC_URL` | empty (derived from the request: scheme and host, DECISIONS.md D-016) | The address people open, e.g. `https://board.example.com`, without a path. Web AI apps are told to sign in there. Set it behind a reverse proxy |
| `KANISHED_METRICS_ADDR` | empty (off) | Prometheus metrics (`GET /metrics`) on a separate address (e.g. `127.0.0.1:9090`), with another port than `KANISHED_ADDR`; it has no password, so never expose it publicly. In a container `127.0.0.1` is the container itself: use `:9090` there and do not publish the port to other machines. It shows how many rooms, bytes, open streams, requests, refusals and events there are, never content, ids, addresses or paths |

- **Why some limits are "enforced by the app":** boards are encrypted, so the server cannot tell
  a card from a column. The app (browser and bridge) enforces card and column limits. The server
  enforces what it can see: room count, room size, total storage, token count, request rates.
  Room size is the hard stop behind the app limits.
- **Smallest values:** a new board has to fit. The server does not start with a room size, a total storage, a number of
  columns or a rate for links or addresses that is too small for one, and its message names the smallest value.
- **Total storage** is what the data files take on the disk, including the working files that SQLite keeps beside an
  open room (up to about 4 MB each until a few minutes after the last use). New rooms, changes, API tokens, AI
  connections and personal lists stop at the limit, and together they can pass it by one request at most. Still
  allowed: snapshots, which let the server drop old changes, and what takes access away or moves it (new links,
  revoked tokens, new codes). The space of a deleted room is free at once. Working files alone do not fill a server:
  before it refuses something, it moves what they hold into the rooms and takes their space back.
- **Unused room:** a room with no event after creation besides the initial setup.
- When a limit is hit, the server answers with a clear error (HTTP 429 for rates, 507 for
  storage, 403 for room count), and the app shows it in plain words.

## Security & deployment

- **One static Go binary** in a `scratch`/distroless image (target: files under 20 MB), with the list of
  certificate authorities for the bridge. No shell, no package manager, no runtime dependencies.
- Runs as a non-root user, read-only root filesystem, one port (`8080`), one data volume
  (`/data`), a `/healthz` endpoint.
- **TLS at the reverse proxy** (Caddy, Traefik, nginx). The app speaks plain HTTP inside the
  Docker network. A setting lists trusted proxies, so client IPs (for rate limits) are read from
  `X-Forwarded-For` only when the request comes from the proxy.
- Realtime via Server-Sent Events (plain HTTP, works behind any proxy; turn off proxy buffering
  for `/api/v1/rooms/*/stream`).
- Requests are limited per address, per link, per API token and per AI connection (see
  [Limits & anti-spam](#limits--anti-spam)).
- The server sends strict security headers. The content security policy blocks third-party scripts.

## Stack

- **Go** (current stable), standard library `net/http`, `modernc.org/sqlite` (pure Go, no CGO, so
  the binary stays static), the official MCP Go SDK (`github.com/modelcontextprotocol/go-sdk`) for
  bridge mode.
- **Frontend:** small vanilla TypeScript app (no framework), bundled with esbuild, embedded in the
  binary with `go:embed`.
- **Why Go over Node:** about 10× smaller image, about 3–5× less idle RAM, cheap concurrency for
  many simultaneous AI requests, one binary for both server and bridge, smaller attack surface.
  Cost: the server is not TypeScript like the owner's other repos.

## MVP scope

Rooms + capability links + Share and owner key, E2E encryption, columns/cards with drag-drop, realtime sync,
API tokens page (local tokens and AI connections), one optional personal code for all boards, MCP bridge and HTTP MCP endpoint with the tools above, sliding inactivity timer with extend and warning, burn with
browser export, the limits above. One container behind a reverse proxy.

## Open questions

- Hosted "burner" tier as a later product surface?
