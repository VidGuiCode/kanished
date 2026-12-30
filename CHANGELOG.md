# Changelog

All notable changes to Kanished are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Fixed
- Clarified board privacy, AI connections, sharing permissions and export limits. Mobile owners see the key reminder and expiry, and short windows leave more room for cards (P5-FIX-07).
### Added
- The licence texts of Go, SQLite and all other parts of the program: in the image, next to the programs on the releases page, and with `kanished licenses` (P5-FIX-01)
- Restoring a backup can no longer lose data: the README's commands unpack the backup first, keep the data from before until you delete it, and Kanished does not start on a half restored folder. A backup has the time in its name, gets that name only when it is complete, and fails when there is nothing to save (P5-04)
- **If you installed Kanished with `git clone` and `docker compose up -d --build`:** the files in `deploy/` use another volume and start empty. The README says under "From an older installation" how to move your boards (P5-04)
- Operator guide in the README and tested reverse-proxy examples for Caddy, Traefik and nginx (P5-04)
- Security model and vulnerability reporting policy: what the server and its operator can and cannot see, the limits, the hardening results and the dependencies with their licences (P5-02b)
- Release workflow: multi-arch image on ghcr.io, `kanished` binaries for Windows, macOS and Linux with checksums, release notes from the changelog (P5-05)
- Load test tool `kanished-load`: it measures the speed of `/mcp` and of the local bridge, and how fast a change reaches the open boards of others (docs/TESTING.md §6.1) (P5-01).
- Optional metrics for Prometheus on an address of their own (`KANISHED_METRICS_ADDR`, off by default): rooms, storage, open streams, requests, refusals and events, never content, ids or addresses. The public address answers 404 for `/metrics` (P5-03).
- The pages and the panels, menus and dialogs of normal use are checked against WCAG 2.2 AA in the light and the dark theme, on a desktop and on a phone, and a test goes from the start page to an export without a mouse (P5-06)
- Move to a fresh room: the owner copies the board into a new room with a new key and new links, then the old room is burned (P4-09c).
- The note “AI connector was used since …” has “Move to a fresh room…” beside it for the owner, where the top bar has room for it (P4-09c).
- The owner can burn a room with “Burn room…” in the Room menu, after an export offer and typing the room name; open tabs and every link and token then show that the room no longer exists (P4-04).
- The server burns a room on request of its owner link (`DELETE /api/v1/rooms/{id}`): everything of it is deleted and all its links and tokens stop working. Everybody who has a deleted room open sees that it no longer exists, at once and without a reload, and can still copy what was not saved. With `?ifLastSeq=<n>` the room is only deleted when it has no newer change (P4-04).
- Export a room as a Markdown file for people and a JSON file with everything: “Export…” in the Room menu, for every role. The browser makes the files, also without a connection (P4-03)
- The board says when its room is deleted (“Deleted in 30 days if unused”), the owner can keep a room for 7 days to 6 months with “Keep this room…” in the Room menu, and a banner warns when fewer than 7 days are left (P4-02)
- Batch event endpoint, used to move a board to a fresh room (P4-09a)
- Rooms delete themselves: a room without activity for 30 days, and a new room that nobody used for 24 hours (`KANISHED_UNUSED_ROOM_TTL`). The owner link can set 7, 30, 90 or 180 days with `PATCH /api/v1/rooms/{id}`. All links and tokens of a deleted room stop working and open boards are told. Nothing is deleted in the first hour after the server starts, nor for an hour after its clock was set. **After this update** rooms whose time is already over are deleted about an hour after the start, unless somebody opens them before (P4-01).
- Codex has its own steps on the API tokens page: for signing in, for the local bridge and for a token (P3-FIX-10).
- End-to-end tests of the MCP bridge, the `/mcp` endpoint and the sign-in of AI apps, with a search of all files, all logs and everything the bridge sends for content and secrets (P3-09)
- claude.ai can connect: add `https://<your server>/mcp` there as a custom connector, and a page of Kanished asks which boards it may use and what it may do on each. The page shows the address the access goes to, warns about every address that Kanished does not know and asks a second time there. When the same app signs in again, one press gives it the boards it had. The app stands on the API tokens page like the others, with where it signed in from; a sign-in that was not finished is named there. The button for apps with a token is now called "Connect with a token", with the steps for claude.ai beside it (P3-08c).
- Second part of the sign-in for claude.ai and other web AI apps: with the consent of a person an app gets an access token for one hour and a refresh token, and `/mcp` takes the access token. The server stores neither, nor a hash of them. Each AI connection has one sign-in, which ends at once when you disconnect the app, give the connection a new token or sign in again, and also when an old refresh token comes back that someone may have copied. The server upgrades `instance.db` at its first start; an older version of Kanished cannot open the file after that (P3-08b).
- First part of the sign-in for claude.ai and other web AI apps: an app finds out where to sign in and registers itself. The server stores nothing about it. These requests have a budget of their own with the size of `KANISHED_RATE_LIMIT_ADDRESS` and no longer count against `KANISHED_RATE_LIMIT`, and an unknown address under `/oauth/` or `/.well-known/` now answers 404 instead of the start page (P3-08a).
- One personal code for all your boards, without a sign-up: "Save one code for all your boards" on the start page or in the owner key dialog shows a code to copy, download, scan or keep in a password manager. Enter or scan it on a phone or in another browser and your boards are there; "My boards" then stays the same on all of them. The page of the code makes a new code when someone else may know the old one, stops using it here or deletes the list, and none of that deletes a board. A code that comes by a link asks before anything changes, and boards of this browser join a list only after a yes. "Remove" says whether a board leaves this browser or all your devices. The "Key not saved" reminder is gone for boards your code keeps, and a page without its key offers "Enter my code". The app now makes its QR codes with its own small encoder instead of a library, and they look the same as before (D-035, P3-21).
- A browser with a personal code keeps its boards and AI apps in step with the encrypted list on the server: boards you create, open, rename or remove on one device follow on the others, also after a time offline. A board you keep on one device is never sent, and a problem with the list never keeps a board from opening. When a join or view link was replaced, the app looks for one that works in your list, also while the board is open. A new code also gives every connected AI app a new secret, and the app goes on working (P3-20).
- "Claude and other web apps" on the API tokens page: connect an AI app to the boards you choose, each with Read or Read and edit, and give it one address and one token that is shown once. Later you change the boards and rights, make a new token or disconnect the app, on any of your boards and without touching the app. Only the owner of a board can allow it, nothing is chosen in advance, and the page says before that the server can read a board while an AI app works on it. It replaces the kind "Web connector". Works with Claude Code and apps that take an address and a token (P3-19).
- The question before a join or view link is reset names the AI apps that stay connected (P3-19).
- `/mcp`: a web AI app (claude.ai, for example) can work on the boards of its AI connection over HTTP, with one address and one token. The server decrypts one board in memory for each call and keeps nothing. A board that is closed for the app stops at once, and rights changed on the board count in the next call. A very long answer is cut and says what is missing, and one call changes at most 50 things (P3-07).
- `KANISHED_PUBLIC_URL`: the address people open, for a server behind a reverse proxy (P3-07).
- The tools for AI agents can work on several boards: `list_boards` lists them, every other tool takes `board` (id or name), and every answer begins with the name and id of its board. When it is not clear which board is meant, the agent is told to ask you. The local bridge with its one board answers as before (P3-18).
- The server keeps the encrypted lists of AI connections and personal codes in `instance.db` (`/api/v1/ai-connection`, `/api/v1/my-boards`), at most `KANISHED_MAX_RECORDS` (1000) of each kind. A new one needs a link of a board on the server, and what is replaced or deleted is overwritten in the file (P3-17).
- The owner link can change the rights of a token for a web AI app: `PATCH /api/v1/rooms/{id}/tokens/{tokenId}` (P3-17).
- Formats for connecting a web AI app to several boards and for one personal code that opens all your boards: PROTOCOL.md §3.1, §6.4–6.6, §9 and §11, the Go and web code that reads and writes them, and shared test vectors in `testdata/vectors/ai.json`. The log hides the new tokens and codes (P3-16).
- The app and AI agents refuse to create more cards or columns than the server allows, with a clear message (P4-07).
- Rate limits per link and room, per address, for presence and per API token (P4-06).
- Sliding 24-hour room creation quotas per network and per-room storage limits. Full rooms remain readable and accept snapshots (P4-05).
- Live updates over Server-Sent Events with catch-up and keep-alive, and an encrypted presence relay (P2-01)
- Boards update live for everyone; your changes show at once, are retried until stored, and an offline banner appears while reconnecting (P2-02)
- "Rooms on this device" on the start page: rooms this browser remembers open with one click and can be removed after a confirm (P2-03)
- Share button with join/view links and QR codes at any time, owner key backup with a reminder, board header and room rename (P2-04)
- Join a board with a link and a display name; view links open the board read-only (P2-05)
- Card checklists with Markdown items: add, tick, edit, reorder, delete (P2-06)
- Comments on cards with Markdown, author and time; edit and delete your own (P2-07)
- People panel, change your own name, and card assignees including “Any agent” (@ai) (P2-08)
- Room labels with nine colours, applied to cards (P2-09)
- Card priority, start and due dates, and an overdue marker (P2-10)
- Links on cards (http and https only) (P2-11)
- Card dependencies ("blocked by") with cycle check and a Blocked marker; any column can be a Done column (P2-12)
- Archive and restore cards, an Archived list, and column card limits with a full warning (P2-13)
- Filter bar (text, assignee, label, priority, due date, blocked) and sorting by priority or due date (P2-14)
- Card history and a room activity log for the owner (P2-15)
- Move cards with the keyboard (Space, arrows, Space) or the “Move to…” dialog; move columns from their menu (P2-16)
- See who is online on a board; presence is encrypted and never stored (P2-17)
- The owner can reset the join or view link in Share; the old link stops at once (P2-18)
- Derived link secrets: the join and view secrets are HKDF-derived from the owner secret (link version 1, shared Go/TS vectors); the server stores the link version per link credential (schema v2 with migration) and reports `linkVersions` to the owner (P2-03)
- Multi-user browser tests for realtime, offline, view-only, presence and link replacement (P2-20)
- Design decisions: Go stack, always-on end-to-end encryption, API tokens for AI agents,
  inactivity timer, limits and anti-spam.
- Go module and the `kanished` binary with `serve` (HTTP server with a `/healthz` endpoint that
  checks the data volume), `healthcheck` and `version` subcommands; all settings from environment
  variables with the documented defaults; JSON logs with automatic redaction of tokens, secrets
  and link fragments (P0-01)
- Quality checks in `scripts/check.sh` (gofmt, `go vet`, staticcheck, `go test`, govulncheck at
  pinned versions), now run by `scripts/verify.sh` and the `pre-merge` hook (P0-01)
- Web app shell: a vanilla TypeScript placeholder start page (light/dark theme) bundled with
  esbuild and embedded in the binary with `go:embed`, served at `/` with strict security headers;
  `scripts/verify.sh` now also type-checks, lints, tests and builds the web app (P0-02)
- Docker image (multi-stage, final stage `scratch`, non-root, read-only root filesystem, no shell)
  with a `kanished healthcheck`-based health check, plus `docker-compose.yml` with one service, one
  port bound to localhost and one data volume; `.dockerignore` keeps private files out of the build
  context (P0-03)
- GitHub Actions workflow `ci` (same checks as `scripts/verify.sh` plus `go test -race` and a Docker
  build with a 20 MB size limit), all actions pinned to commit SHAs; `scripts/check.sh` now also
  enforces a coverage gate (Go ≥ 80% excluding `cmd/kanished`, web ≥ 80% lines) and runs actionlint
  (P0-04)
- Go crypto package `internal/crypto`: base64url without padding, random keys/secrets/ids,
  SHA-256 secret hashes, AES-256-GCM blobs with the per-room/per-purpose AAD, room link and API
  token string parsing/formatting; shared test vectors in `testdata/vectors/crypto.json`,
  generated and verified by a Go test (P1-01)
- Web app crypto module `web/src/crypto/` (WebCrypto, no runtime dependencies) implementing the
  same PROTOCOL.md §1–3 and §9 formats; a Vitest suite runs every case of
  `testdata/vectors/crypto.json` against it, so browser and Go provably produce the same blobs,
  links and tokens (P1-02)
- Go event model `internal/events`: envelope and payload, payload validation with the PROTOCOL.md
  §4.3 text limits, AES-256-GCM payload encryption, the board state of §5 and the pure reducer
  for the 15 Phase 1 event types; shared event vectors in `testdata/vectors/events/` (7 files),
  generated and verified by a Go test (P1-03)
- Web app board model `web/src/model/`: the §4/§5 types, payload validation, the pure
  copy-on-write reducer for the 15 Phase 1 event types, derived flags and payload
  encryption; a Vitest runner applies every case of all 7 `testdata/vectors/events/` files with
  deep-frozen inputs, so the TypeScript reducer provably matches the Go one (P1-04)
- Room store `internal/store`: one SQLite file per room (`modernc.org/sqlite`, pure Go, WAL,
  `synchronous=FULL`) with the room row, the append-only encrypted event log with
  server-assigned `seq` and idempotent event ids, the newest snapshot and the access-secret
  hashes; rooms are opened on demand, closed when idle, and deleted by removing the file (P1-05)
- HTTP API under `/api/v1` (`internal/server`): `POST /rooms`, `GET /rooms/{id}`,
  `POST|GET /rooms/{id}/events` and `GET|PUT /rooms/{id}/snapshot`, bearer authentication with
  the role of the access secret (view/edit/owner), strict JSON decoding (content type, size
  limit, unknown fields, trailing data), JSON errors for every failure including unknown API
  paths, and activity tracking on the mutating endpoints; secrets, hashes and blobs never
  reach a log line or an error message (P1-06)
- Web app skeleton (P1-07): client-side router (`/` and `/r/<roomId>#k=…&t=…`, fragment never
  sent to the server), typed `ApiClient` for the Phase 1 endpoints with `ApiError` codes,
  plain-words `messageFor` texts, the safe `h()` DOM builder, loading/error/empty/offline states,
  accessible confirm/prompt dialogs with a focus trap, and `RoomSession` which opens a room from
  a link, decrypts and applies its event log and sends serialised, idempotent events
- Safe Markdown renderer `web/src/markdown/render.ts` (P1-08): DOM-only subset (paragraphs,
  h1–h3, fenced code, blockquotes, lists, rules; inline escapes, code spans, autolinks, links,
  bare URLs, emphasis) with an element/attribute allowlist, text nodes only, and http/https/
  mailto links only; the spec is `testdata/vectors/markdown.json` with 71 cases including XSS
  vectors, plus an allowlist walker over 500 random hostile inputs and performance tests
- Create-room flow (P1-09): start page with room-name/display-name form and inline validation,
  resumable `RoomCreator` (key + three secrets + ids generated once, idempotent event sends), the
  key card with owner/join/view links, copy buttons, QR codes (`qrcode-generator` 2.0.4, D-013,
  SVG built with createElementNS only) and the `room-key.json` download, plus per-device member
  ids in `device/identity.ts` (localStorage with memory fallback, member id only)
- Board view (P1-10): columns side by side with add / rename / move / delete (menu), cards with
  add form, the card panel (title, Markdown description with live-safe rendering, delete), save
  status with retry on the same event id, the "your name" prompt when the device has no member
  id, role-based read-only view, focus restore across re-renders, phone layout, and the
  accessible `ui/menu.ts` / `ui/text.ts` helpers
- Drag and drop for cards and columns (P1-11) with Pointer Events (mouse, pen, touch via a
  300 ms long press so scrolling keeps working): ghost + placeholder, auto-scroll, one
  `card.moved` / `column.moved` event per drop, no event on a no-op drop, click suppressed after
  a drag; pure position maths in `ui/drop-position.ts`
- Fuzz and property tests (P1-14): Go native fuzz targets `FuzzOpen`, `FuzzParseLink`,
  `FuzzParseToken` (internal/crypto) and `FuzzDecodePayload`, `FuzzApply` (internal/events), seeded
  from the shared vectors, asserting no panic, exact error sentinels, round-trip stability and the
  board invariants after every `Apply` (`checkInvariants`, also unit-tested on broken states); CI
  fuzzes each target for 30 s and uploads crashers. TypeScript side: seeded property tests
  (`mulberry32`, 2 000 inputs) for `parseLink`/`parseToken`/`fromB64u` and 2 000 random payloads
  through the reducer with the ported invariants (`web/src/model/invariants.ts`)
- Browser end-to-end tests (P1-13): Playwright (`@playwright/test` 1.65.1, dev dependency, D-014)
  drives a real Chromium against a real `kanished serve` on a random port with a temp data dir —
  `web/e2e/`: create-room (key card, links, QR, room-key.json), board (columns, cards, safe Markdown
  panel, confirms, reload), drag and drop, security (no key/secret/plaintext in any request URL or
  body, plain-words errors, no page errors) and a phone-viewport spec; the teardown stops the server
  and fails the run if the unique marker or any key/secret value appears in the data dir or the
  server log. `scripts/check.sh` runs the e2e step (Chromium install is a no-op once present), CI
  installs the browser with `--with-deps`, and `internal/server/noplaintext_test.go` proves in Go
  that no plaintext reaches disk or logs
- Snapshots (P1-12): a client with edit rights writes an encrypted snapshot of the board state
  every 500 events; opening a room loads the newest snapshot plus only the events after it; the
  server keeps the newest snapshot and compacts events older than `upToSeq - 1000` in the same
  transaction, then frees the pages with `PRAGMA incremental_vacuum` (new room files get
  `auto_vacuum=INCREMENTAL` — set before the WAL switch because the pragma is a no-op in WAL
  mode); a broken snapshot is ignored and the board falls back to the events with a "History
  before #N is not available." note when events were compacted; `web/src/model/snapshot.ts`
  validates the full state shape on load
- Optional room creation password: with `KANISHED_CREATE_PASSWORD` set, the start page asks for it
  (any letters, sent as `createPassword` in the request body); joining stays link-only and the
  password is never logged or stored (P3-14)
- Server-wide caps: no new room beyond `KANISHED_MAX_ROOMS` (403 `room_limit_reached`), no new
  room or change once the data folder holds `KANISHED_MAX_TOTAL_STORAGE` (507 `storage_full`;
  snapshots and retries of stored changes still go through), and a full disk answers 507 instead of
  500; the start page and the board say so in plain words (P3-15)
- API tokens: create, list and revoke tokens with read or edit rights; only the owner opens a board to a web AI app (P3-01)
- API tokens page: create local tokens with setup lines for Claude Code and other MCP clients; revoke tokens; "AI connector active" badge and the lasting "AI connector was used" note; the reset dialog lists the tokens of the old link (P3-02)
- Go event model parity check and helpers for the AI tools (P3-03)
- MCP tools core with list_boards, get_board and get_card (P3-04)
- MCP write tools (create, move, update, priority, dates, assign, labels, checklist, comments, dependencies, archive; delete archives) and next_task (P3-05)
- AI agents write encrypted snapshots like the browser, so agent-only rooms load fast (P3-11)
- MCP bridge: kanished mcp --token runs the board tools locally over stdio; the server never sees the room key (P3-06)

### Changed
- The Docker image is built like the downloaded programs, no longer with an option that made it 0.9 MB smaller and slower: `/mcp` answers 85 to 101 calls per second on one processor in the measurement of docs/TESTING.md §6.1, before at most 65. "Under 20 MB" now means the files of the image, about 16.5 MB (P5-FIX-05)
- The API tokens page links to the downloads of the `kanished` program; it no longer says that you must build it (P5-06)
- `/mcp` answers a call on a board of 300 cards in about half the processor time: encrypted text is decoded faster, a request gets only the tool that it calls, and the ids of a saved board are checked faster. Nothing is kept between two calls (P5-01).
- The web app is about 11 KB smaller, and works as before. Menus and dialogs have a solid background (P4-FIX-01, P4-FIX-01b).
- The API tokens page is easier to follow: it asks which AI app you want to connect and then shows only the steps for that one, the simplest way first. claude.ai and ChatGPT need an address, Claude Code and Codex can sign in without a token too, and the private way over the bridge, where the server never reads the board, stands beside them. The page still says before anything is connected what the server can read (P3-FIX-10).
- A connected AI app stands once on the API tokens page, with the day and time of connecting, and ends with "Disconnect" everywhere. A second connection of the same app gets a name of its own, and the sign-in page of a program on your computer says when an app of that name is on your list already (P3-FIX-10).
- Clearer answers of the MCP tools: who can change a read-only token, what helps when a column is full, that a changed card or a blocker is archived, and what it means when `get_board` names no date, assignee or blocker for a card (P3-FIX-07).
- The web app is about 5 KB smaller to load and works as before: rules that stood in several places have one, and code and styles that nothing needed are gone (P3-FIX-08)
- Before you connect an AI app the page also says that whoever runs the server could change what it keeps (P3-FIX-06)
- The README names the two settings a server behind a reverse proxy needs, an example for nginx, and how to back up, restore and update a server
- `/healthz` writes its test file at most once a second, however often it is asked
- Removing a board says when an AI app can still open it
- `get_board` on `/mcp` says that its date is in UTC
- A new token of a board shows its setup texts behind their titles, the first one open, as the token of an AI app already did (P3-08c).
- A token for a web AI app no longer opens a room by itself: every room request with one is refused. It stops 90 days after its last use (P3-17).
- The card: its column is a button at the top that moves the card, and that bar stays in view while the title
  scrolls away. Edit, Assign, Edit labels and Add blocker stand beside their headings, "Add link" opens the
  link fields, and the history opens with its heading (P2-FIX-50)
- On a phone a drawer or a menu sheet can be pulled down to close it, the `⋯` of a card opens a sheet with
  "Move to" for each column, each date has a line of its own, and Move, Archive and Delete make room for the
  keyboard while you type (P2-FIX-50)
- On a phone Share is an icon, so the name of the room has more room, and the name no longer jumps when a
  change is saved (P2-FIX-50)
- The small Remove, Clear and Delete buttons have no outline until they are pointed at or focused (P2-FIX-50)
- After a card is added, the form's second button says "Done" and the list scrolls to the new card (P2-FIX-50)
- Cards and columns glide to their new place after a drop, a sort, a filter or a change by someone else;
  drawers, sheets, dialogs and messages slide in and out. "Reduce motion" turns all of it off (P2-FIX-49)
- “Move to…” lists every position once, and a line says “Moved to …” after the move; on a phone its “Show” button goes to that column (P2-FIX-52)
- The start page on a phone opens without the keyboard. Rooms on this device stand above the form, one tap
  away, and the picture is a small strip that gives way to them (P2-FIX-54)
- Share on a phone has a "Share link" button that opens the phone's own share sheet. Copy says "Copied" for
  two seconds, and "Reset link" is a quiet button that turns red only when it is pointed at (P2-FIX-54)
- Labels: every label is one line with one `⋯` button for Rename, Colour and Delete. On a phone the panel
  opens without the keyboard, its heading and Close stay in sight, and the colour dots are easier to tell
  apart (P2-FIX-54)
- People shows the name over "Online · Person", with a pencil on your own row to rename yourself (P2-FIX-54)
- Archived cards are separate rows of paper, and on a desktop the panel opens ready to search (P2-FIX-54)
- The Room menu calls the API tokens page by its name, "API tokens", and says next to it that it is for AI agents
  or how many are connected (P2-FIX-56)
- A calmer board: cards are flat notes with one folded corner, without tape, pins or tilt; headings use the
  system's sans-serif font; the filter buttons, column titles and the top bar are quieter (P2-FIX-48)
- On a phone the Filters sheet has a title, "Clear all" and a close button; every choice is a chip to tap instead
  of a menu over the sheet, the keyboard stays down until the search is tapped, and the last button says how many
  cards show (P2-FIX-53)
- On a phone the board shows one line with "Edit" and "Clear" while a filter is on (P2-FIX-53)
- The line that says the cards are sorted has a "Reset" button, and on a phone it is one short line (P2-FIX-53)
- The Sort sheet on a phone has a visible title (P2-FIX-53)
- On a phone the arrow in the top bar leads from the API tokens page back to the board, and the second back button
  is gone (P2-FIX-53)
- The setup lines for a local token pass it in KANISHED_TOKEN instead of the program's arguments; --token
  still works
- The web app is sent compressed and is not downloaded again while it is unchanged
- Docker-compose.yml sets GOMEMLIMIT and limits the container's logs to 30 MB; the README explains
  KANISHED_TRUSTED_PROXIES. Operators with their own compose file should copy these settings
- Rooms with thousands of cards open much faster, because the board is no longer copied for every event
- Without HTTPS (or localhost) the app explains what is needed instead of showing a form that fails
- Reduced the local Docker image below 20 MB while keeping the server and MCP bridge in one static binary (P2-FIX-46).
- Cards keep a randomly chosen decoration across redraws. Completed notes get a gold seal and a local move into Done gives a short burst unless reduced motion is enabled (P2-FIX-45).
- Guard repeated submissions, resume interrupted room creation, show rejected writes and avoid tight retries or repeated full rate-limit scans (P2-FIX-45).
- Board pinboard styling with dot paper, marker headings, patterned tape and pushpins. Note text and drag targets stay straight (P2-FIX-44).
- Board cards look like sticky notes with coloured paper by column, a glued edge and a folded corner in both themes (P2-FIX-43).
- P2-FIX-42: Warm paper surfaces, serif headings and forest green actions across the start page, boards, menus and drawers, with a matching dark theme.
- Consistent Kanished visual identity across the start page, board and mobile layouts: three-column brand mark, local SVG favicon, Warm Stone & Verdigris light and warm obsidian dark palettes, framed start form, clear surface and action hierarchy, phone Menu properly hiding inline actions, and unclipped non-overlapping card titles and badges (P2-FIX-17)
- The board fills the desktop screen: the three default columns are fully visible at 1280 px without scrolling, Share is the one primary header action, and the owner-key notice and the filter row sit closer above the columns; the phone layout is unchanged (P2-FIX-16)
- People, Labels, Archived and Activity share one side-panel frame; nothing visible changes (P2-FIX-13)
- Docs: README, DESIGN and the milestone checklists match the product as built (P2-FIX-10)
- Docs: the Phase 2 checklist expects "via …" in the room Activity list, not in a card's history (P2-FIX-10)
- The start page and design guide describe the features available in Phase 2 (P2-FIX-15)
- Phone layout with a column switcher and full-screen card view, larger touch targets (P2-19b)
- Out-of-date tabs no longer write snapshots and ask the user to reload (P2-FIX-09b)
- The server keeps the 3 newest snapshots and 7 days of events, and refuses snapshots from out-of-date pages (P2-FIX-09a)
- A lowered card or column limit no longer hides existing cards or columns; only new ones are refused (P2-FIX-11)
- Accessibility fixes on the board, panels and dialogs (P2-16)
- Creating a room opens the board at once; the room is remembered on this device; join and view links are derived from the owner key (P2-03)
- Deleting a column archives its cards and says so in its dialog (P2-13)
- KANISHED_RATE_LIMIT (default 60/min) is now a strict per-address budget for room creation, AI connections, personal lists, the page where AI apps sign in, and failed authentication only; page files are not counted (P3-12)
- People, Labels, Archived, Activity and the card panel are modal drawers: while one is open, the rest of the app (the header too) is dimmed and blurred behind it and cannot be clicked, reached with Tab or read by a screen reader, and a click or tap outside the drawer closes it, like Escape and Close do (unsaved text is treated the same, and the focus returns to what opened the drawer). Tab stays inside the drawer. A card opened from Archived lies on Archived with a dim step of its own, and a click outside closes only the card. Dialogs still open on top of a drawer. A browser without backdrop blur gets a stronger dim, and "reduce motion" turns the fade off (P2-FIX-30)
- A new look, "soft clay and glass", in light and dark: buttons, card tiles and list boxes are raised clay that lifts under the pointer and sinks when pressed; columns, fields and tick boxes are recessed wells; the board header, menus, dialogs, the card and side panels and toasts are frosted glass that floats over the board, on a canvas with a soft teal and ember glow. Status badges, label chips, counts and avatars have one shape each (an agent's avatar is a rounded square), a priority shows three bars next to its name, and the checklist bar is a thin teal line. The page behind an open panel is dimmed but no longer blurred. With "reduce motion" nothing moves, and a browser without background blur shows every glass layer solid. No layout or wording changes (P2-FIX-38)
- A new top bar on the board, in one bar of glass that stays at the top of the window: Rooms, the room name, your role, a "Key not saved" chip, the save status, the AI connector state, the people of the room as stacked avatars, Share and a "Room" menu. The chip replaces the full-width owner-key reminder: a click opens the owner key, its × hides it on this device, and "Save owner key" in the menu says "Not saved" until the key is saved. The avatars carry a dot for who is online and name everyone who is online under the pointer, under the keyboard focus and to a screen reader; a click opens People, which now marks who is online and lists a visitor with a view-only link. The Room menu says who you are and holds People, Labels, Archived, Activity, AI agents (the API tokens page; the board's "Connect an AI agent" button moved here), Rename room and Save owner key; the arrow keys, Home, End and Escape work it. On a phone the bar is one row (back, the room name with the save status under it, Share and the menu) with the column tabs as its second row and the menu of the column in view at their end; the menu also holds Filters and Sort, and the first card starts near the top of the screen. The faint mark at the top left above the bar (the shadow of the hidden skip link) is gone (P2-FIX-39)
- The card drawer: a checklist item is its tick box, its text and one `⋯` button; Edit, Move up, Move down and Delete are in that button's menu (Move up is off on the first item, Move down on the last), by mouse, touch and keyboard, and the focus is back on the button when the menu closes. A done item is struck through, and "Checklist" has its count and its bar on its own line. Priority, Start date and Due date share one row with the label above each field (two fields a row on a phone). Move to…, Archive and Delete card stay at the lower edge of the drawer while the card scrolls. A menu that has no room under its button opens above it (P2-FIX-40).
- The colour of a column belongs to the column and stays, also when columns are moved, deleted or ticked as Done; green is for finished cards. In dark mode the colours are easier to tell apart (P3-FIX-11).
- Wide windows: a board with five or more columns uses the window before it scrolls sideways (P3-FIX-11).
- Filter: one message when no card matches, column counts that say what is shown, and a bar that stays where it is while you type (P3-FIX-11).
- Somebody who joins a board, or comes back after more than a minute, sees at once who is online; after a reload it can still take up to 20 seconds. The menu on a phone counts everybody who is online, as People does (P3-FIX-11).
- A label that you create from an open card is put on that card. "Add link" has a Cancel button, and Escape in "Add card" keeps the title for the next time (P3-FIX-11).
- On a phone the page for a new column has a tab "+" after the last column (P3-FIX-11).
- A card that is due today stands out. A card picked up with the keyboard is lifted, a line shows the keys, and the card goes back when you go on with something else (P3-FIX-11).
- The join page is one calm column that says what Kanished is, your last name in this browser is filled in there and on the start page, and a board that opens slowly says so in the middle of the window (P3-FIX-11).

### Fixed
- On a phone the board stops exactly at the column that was tapped, also when a change is saved while the board arrives there. It could stay up to 24 pixels beside it (P5-FIX-06)
- A card that is dropped stays at its new place. On a slow or busy device it could jump back for a moment before it moved (P5-FIX-06)
- An API token that is revoked in the Share dialog leaves the API tokens page behind the dialog at once. It stayed in the list there until the page was opened again (P5-FIX-06)
- The browser tests wait until a closed dialog has left the history and a change is saved before they open the next page or measure the board, so they no longer fail now and then on another machine (P5-FIX-06)
- The check on GitHub no longer stops at a harmless line of its own workflow file, and it measures the files of the image, not a size that depends on the version of Docker (P5-FIX-05)
- The browser tests press Back only when the open card, menu or question has its step in the history, so they no longer fail now and then on a busy machine (P5-FIX-04)
- The random test of the board rules no longer fails for a board without any change, or for a name that comes before the board, and checks that a board never loses its last column (P5-FIX-04)
- `KANISHED_MAX_TOTAL_STORAGE` holds at once: the server counts the files of a room as they are after every change, not only when it reads the data folder again, and changes to several rooms at the same time can pass the limit by one change at most. The space of a burned or expired room is free at once (P5-FIX-03)
- Kanished does not start with a `KANISHED_MAX_ROOM_SIZE` below 128KB or a `KANISHED_MAX_TOTAL_STORAGE` below 8MB, and says why. A new board did not fit into less, and the failed try used up one of the rooms (P5-FIX-03)
- Boards with little content no longer fill a server with a small `KANISHED_MAX_TOTAL_STORAGE` by the working files beside them: the server takes that space back before it refuses a change (P5-FIX-03)
- Kanished does not start with a `KANISHED_RATE_LIMIT_LINK` or `KANISHED_RATE_LIMIT_ADDRESS` of fewer than 5 requests, which a new board needs. With fewer than 3 it could never be opened, and it used up one of the rooms (P5-FIX-03)
- Kanished does not start with a `KANISHED_MAX_COLUMNS_PER_BOARD` below 3, the number of columns of a new board (P5-FIX-03)
- The message of a full room names its exact size limit, such as 128 KB or 1.5 MB, instead of whole megabytes (P5-FIX-03)
- On a full disk Docker goes on calling the server healthy, so Traefik no longer answers 404 for every board: people can read, export and burn their boards (P5-04)
- A wrong `KANISHED_ADDR` or `KANISHED_DATA_DIR` is named in the message that the server ends with (P5-04)
- In Firefox and Safari, boards that were opened at the same moment in several tabs could be lost with their keys, and so could a name, the personal code or an AI app that changed in two tabs at once
- A press on a button does its work also when a typed date still has to be asked about: the question waits until the button is let go
- In Safari a typed date is sent once and asked about once, and "Clear" shows while the date is typed
- In Safari a page keeps its place when a menu closes over it, a text box of a card that takes the focus is not half under the row at the lower edge, a drag on an iPhone keeps the page still, and the message "Choose at least one board." is in view
- With the keyboard, a card and a side panel no longer jump when the focus comes to a button of their own bar. Nothing that has the focus is hidden behind a bar on a very narrow phone, on a tablet with very large text or in a side panel
- The browser tests can also run in Firefox and in WebKit, the engine of Safari
- After a change of what an AI app may do, "Saved" stays for its two seconds, also when the list is read again at that moment (P5-FIX-02)
- The cards of a board that is offline are easier to read, the people in the Assign list have larger rows, and a long card name in "Blocked by" no longer squeezes the words beside it on a phone (P5-06)
- With the keyboard, the bar at the top no longer covers the control that has the focus on the API tokens page, on the board and in an open card (P5-06)
- With large text in the browser, the fields on a phone grow too, and the dates and assignees of a card and the Archived list wrap instead of being cut (P5-06)
- A filter that is typed moves nothing in the filter bar and on the board, also with narrower system fonts (P5-06)
- Screen readers: a card says that Space moves it when it does, the number of cards in a column and your role in the room are read, and the names of "Remove", "Reset link" and the people in the header contain the words that you see (P5-06)
- The bridge in the Docker image (`docker run … kanished mcp`) reaches a server on https: the image now has the list of certificate authorities (P5-04)
- The move to a fresh room never deletes a new room in which somebody works already. When the old room or the new one is burned by somebody else meanwhile, it never ends without the newest changes: the page finishes the copy or makes another one, also after a lost connection (P4-09c).
- “Cancel” and “Done” of the forms for a new card and a new column give the keyboard focus back to the button that opened them (P2-FIX-04b).
- The move takes over a timer that changes meanwhile, keeps the colours of the columns, copies comments that begin with very many spaces, and says how it ended also when you left the board (P4-09c).
- A date, a text or an error message of a closed card no longer shows in the next card you open (P4-FIX-01b).
- A card title that was refused while you opened the description is kept as a draft (P3-FIX-08).
- Escape in the box of a new card that was refused no longer hides the reason (P4-FIX-01).
- The question before a burn no longer says that an exported file can become a board again: Kanished cannot open one (P4-04).
- The message after "Keep this room…" names the time that was saved, and a Room menu that is open on a phone shows a new time at once (P4-02).
- On a small phone the Room menu shows at its lower edge that more follows (P4-04).
- Open boards learn of a changed timer, a connected or removed AI app and a reset link also when the page that made the change is closed at that moment (P4-02).
- “Show more” in Activity can be pressed again: it stood under the note at the end of the list (P4-FIX-01b).
- A board that is being deleted is gone for every request at once and cannot be opened again; changes that were already on their way finish without an error before its files are removed (P4-10)
- When a link is reset while somebody writes, the page "This link was replaced" puts the cursor into the text to copy and no longer on "Back to start", where the next space or Enter lost it. As long as such a text is there, "Back to start", "Remove from this device", the Back button and closing the tab ask first (P3-FIX-13)
- "You are offline" goes away in an open card, in Labels and the other panels, in "Rename room", in the top bar and in a message at the bottom when the connection is back, and a screen reader no longer finds it there either (P3-FIX-13)
- The × of the red bar asks before it deletes the texts that stand above the columns, and takes the message "Show text" with it (P3-FIX-13)
- A large board no longer stands still while an AI app adds many cards at once: changes that arrive together are drawn once (P3-FIX-13)
- A press on a card becomes a drag also when somebody else changes the board in that moment. The change shows when the finger or the button is up (P3-FIX-13)
- On a phone the tab "+" stays in sight after a column was added, and a half-typed label is there again when you open Labels again (P3-FIX-13)
- "Undo" after "Card archived" puts the card back where it was, and no longer at the bottom of the column (P3-FIX-13)
- The name that is proposed for a new AI app no longer gets a number because of an app whose access was revoked (P3-FIX-13)
- The question before a link is reset names the API tokens last, right above "Reset and revoke these", so "these" no longer seems to mean the AI apps that stay (P3-FIX-13)
- The question before a board is removed says what really happens without the owner key: without a link too, the board is lost for you (P3-FIX-13)
- When a card is dropped, the card below it stays where it is. Until now it jumped up and slid down again (P3-FIX-13).
- Escape while a column is dragged no longer leaves a frame round the whole board (P3-FIX-13).
- On a phone the names of the column tabs can be read while a dragged card is over them (P3-FIX-13).
- The note "AI connector was used since …" stands in short lines inside the top bar. It no longer makes a second row in a window 1024 px wide or on a wide phone on its side (844 px or more) while few people are in the room, and with large text it no longer makes the page wider than the phone (P3-FIX-13).
- The Room menu is wide enough for "2 agents connected" (P3-FIX-13).
- The green dot of a person who is online is no longer half hidden by the next person (P3-FIX-13).
- A long label name is shown whole in the open card, in its list of labels, in Labels and in the filters. On the cards of the board it stays short (P3-FIX-13).
- "Manage labels" no longer touches the labels under it, and Archived is as wide as the other panels (P3-FIX-13).
- A phone on its side shows the dot for an owner key that is not saved, and a tap on it opens the owner key (P3-FIX-13).
- The focus ring is no longer cut at the edge of the board: at "Column title" and, on a phone, at a card, at "+ Add card" and at "Add" for a new column (P3-FIX-13).
- The Back button of the browser closes what is on top: a card, a panel, Share, a menu or a question, one after the other, as Escape does. What you typed into a card or a new card stays. Until now it left the board. From a board that you just created it goes to the start page, and no longer out of Kanished (P3-FIX-12)
- Long words and links wrap everywhere in an open card, and a long room name wraps in the list on a tablet. Very large text no longer cuts the heading of the start page (P3-FIX-11).
- The first cards of all columns stand on one line, and the title "Done" is no longer cut by its own mark (P3-FIX-11).
- When somebody deletes a comment or a checklist item that you are editing, your text is given back above the columns with a Copy button, and a message says so. Until now it was gone without a word. For a deleted card the one message now names the card (P3-FIX-09)
- When two people save the same text at the same moment, the person whose change replaced a text they had not seen hears about it and gets that text to copy (P3-FIX-09)
- A board that this browser does not keep, because its storage is full or closed, or because the room was removed or the site data cleared meanwhile, says so, offers "Save owner key", and "Rooms" asks before it leaves. A room that you removed is not written back (P3-FIX-09)
- An open Share dialog shows the new link when a link is reset on another device. Copy, the QR code and "Share link" ask the server first and give out the current link; without an answer the dialog says that the links could not be checked. The focus stays on the button it was on, so Enter never copies the other link. A link that is being reset cannot be copied until the new one is there (P3-FIX-09)
- The board stays where it was when somebody adds, moves or deletes a column before the one you look at, also while you type the name of a new column. On a phone the page could be empty until now (P3-FIX-09)
- A new card that the filter hides is no longer added without a word: "Card added. The filter hides it." with "Clear filters" (P3-FIX-09)
- The list under "Assign" stands above the assigned people, so it no longer moves under the finger with every tick, and it opens in full view above the buttons of a phone. The same for the labels (P3-FIX-09)
- The question before a room is removed from a device begins with the owner key that is not saved, and offers "Save owner key" (P3-FIX-09)
- Activity says "added the AI agent" with the name of the agent. Until now it said that the person had joined the room (P3-FIX-09)
- A new room whose server cannot be reached says that, and no longer that something is wrong with the data (P3-FIX-09)
- A name or a title of only invisible characters is refused like an empty one (P3-FIX-09)
- A screen reader hears once that the connection is back, also when another message follows at once, and an old message no longer stays behind for it (P3-FIX-09)
- The setup lines for the bridge say for which folder they work and what to do when a board is connected there already. Claude Code keeps the old board then, and the page did not say so (P3-FIX-10).
- Boards with the same name are told apart, by the time you last opened them and their id, wherever you give an AI app access or look at it. Two agents of the same name on a board show their kind and since when they are there, in People and in the Assign list (P3-FIX-10).
- An AI app that never finished signing in is no longer shown as signed in, and the page shows by itself when the sign-in is done (P3-FIX-10).
- The sign-in page shows the whole address when it knows the website but not the address on it, and such an app is not saved under the plain name of the real one (P3-FIX-10).
- When you give a board back to an AI app, the page says that the app is a new member there and that its cards must be assigned again (P3-FIX-10).
- AI agents see which other agents were revoked: the tools write "(revoked)" behind the name, list these agents last and refuse to assign a card to one. A name that a living and a revoked agent share means the living one. An older server does not say who was revoked, then nobody is marked (P3-FIX-07).
- An AI app whose access to a board was closed and opened again hears from `next_task` about the open cards of its earlier self and can offer to take them over. Without a task the answer says which agent it looked for and that cards of people are not included (P3-FIX-07).
- `kanished mcp` starts also when its token was revoked, the server cannot be reached or its certificate is not trusted, and every tool answers with the reason. Until now AI programs showed only "Connection closed". A server that was away is tried again at the next call (P3-FIX-07).
- A text with Windows line ends, which an AI client can store, no longer comes back as unsaved text when its editor is closed with nothing changed (P3-FIX-08)
- Resetting a link on a full disk says that the server's storage is full, instead of "internal server error". The old link stays valid
- A server that is killed while it creates a room no longer leaves a file that counts against `KANISHED_MAX_ROOMS`
- Many AI calls that wait for a board no longer keep other people out: at most 32 may wait, 16 per AI connection. An AI app that sends more at once is told to try again
- AI calls with large texts no longer delay or block people's changes
- A server that starts with a wrong clock no longer makes browsers forget personal codes and AI connections
- Somebody with only the view link of a board can no longer stop its members from saving a personal code
- An AI tool no longer reports success when the board could not be read after its change; it says that the change is not confirmed
- `archive_card` with `restore` respects the column limit
- Titles, names and link addresses can no longer start a new line in the output of the AI tools
- In errors and answers of the AI tools a name can no longer look like two names or carry a false id
- A label name with a line break from an AI agent no longer creates a second label that looks the same, and the AI tools find a column or a member whose name holds a line break by the name they show
- When an AI app does not find a board, the answer says that a renamed board can be listed under its older name
- Opening several links at the same moment in different tabs could lose a board, and its key with it
- A sync and a change to an AI app in two tabs at the same moment could undo one of the two
- Coming back to a tab shortly after a sync did not sync until up to 5 minutes later
- A personal code that was not saved yet was deleted when the server did not have its list any more. It stays now, and the start page shows it
- One board with too many new lists stopped a first personal code, although other boards could have made it
- Copying the boards from a code takes better links, counts what really changed and reminds you to save owner keys
- After a sync brought a join link, the board asked for your name again although you had joined on another device
- When revoking a token failed while the list was being read again, the API tokens page did not show it
- An unknown AI app with a long address could hide its real domain from the members of a board
- The long address of an AI app made the API tokens page wider than a phone
- The API tokens page lost the keyboard focus after a failed Revoke and when its list was read again
- "Skip to board" was offered on the API tokens page, where it did nothing
- A screen reader says what the QR codes of the links are
- People who own no board no longer read how to add Kanished in claude.ai
- "End access" was offered where this browser could not end it
- An AI app that works on several boards asks for the id when the name of a board was changed to something that looks alike, or when a board is called "(no name)". An AI connection used around midnight could end one day early (P3-FIX-05)
- A long card title covered half of the screen on a phone while the card scrolled (P2-FIX-50)
- A phone that was turned with a card open kept the wrong layout and could leave the page without scrolling
  (P2-FIX-50)
- The full stop, comma or bracket after a web address in a description, a comment or a checklist item was not
  shown (P2-FIX-50)
- The keyboard focus went to the top of the page after a column was deleted, a label was created, a room was
  removed from the device or a token could not be created (P2-FIX-50)
- A dragged card drifted away from the pointer on its way across the board (P2-FIX-50)
- After a card was moved from its menu on a phone, the keyboard focus stayed on the card out of sight, and
  "Show" did not scroll to a card at the end of a long list (P2-FIX-50)
- The menu of a card that someone else deleted stayed open over the board (P2-FIX-50)
- The question about a changed date swallowed the click on the next button (P2-FIX-50)
- Escape on the question about a changed date also closed the menu under it (P2-FIX-50)
- A very long column name ran out of the menus, and a link with a very short title was hard to tap on a
  phone (P2-FIX-50)
- With very large text the actions at the foot of a card ran out of the drawer; they wrap now (P2-FIX-50)
- A tapped button or card no longer stays lifted on a touch screen (P2-FIX-50)
- A menu near the edge of the window could run out of it; it now opens where it fits and scrolls when it is long (P2-FIX-50)
- "Add card" and the end of a list could lie under the edge of the window; the board now takes exactly the room the
  bars leave (P2-FIX-50)
- On a phone turned on its side the bars took most of the screen (P2-FIX-50)
- The room name jumped when the board was scrolled on a phone (P2-FIX-50)
- A card or a panel that was moving jumped to its end when the server's answer arrived (P2-FIX-50)
- A closing panel showed the wrong choice in its lists for a moment (P2-FIX-50)
- With very large text the menus and the checklist of a card cut words off (P2-FIX-50)
- The message about a wrong link address stands under the address, not at the end of the form (P2-FIX-50)
- The column actions on a phone could open for a column the board was only sliding past, and an open menu kept the old
  name of a column that someone renamed or deleted; it closes now and says why (P2-FIX-50)
- A card could move to a column that got another name while "Column is full" or "Move to…" was open (P2-FIX-50)
- On a turned phone a dragged card could not reach the end of a long column, and the filter buttons ran into each
  other (P2-FIX-50)
- With very large text the room name lay over "Saved", the bar made the page wider than the window, and in a low
  window it covered the board (P2-FIX-50)
- A dragged card no longer jumps under the pointer when the drag starts (P2-FIX-49)
- Leaving a date field you did not change no longer removes or resets the date someone else set meanwhile; a date you typed asks before it replaces theirs (P2-FIX-52)
- Deleting a column always asks about the cards in it now, also when someone added them while its menu or the question was open (P2-FIX-52)
- “Move to…” puts a card after the card you chose, also when others changed the column meanwhile; if that card or column is gone it says so, a full column always asks first, and a refused move says why (P2-FIX-52)
- “Add blocker” keeps the card you chose with the arrow keys when the list changes, chooses no other one when that card is gone, and scrolls the chosen one into view (P2-FIX-52)
- A new checklist item over 500 characters says why it is not added (P2-FIX-52)
- Reordering cards inside a column that is over its card limit no longer asks (P2-FIX-52)
- When a phone's browser refuses to copy a link, the app no longer asks for Ctrl+C; it says to touch and hold
  the selected link (P2-FIX-54)
- History and Activity show a checklist item's words without its Markdown marks (P2-FIX-54)
- "Card archived" no longer lies over the Archived panel that shows the card (P2-FIX-54)
- Your own avatar in the top bar showed “A(” instead of your initial (P2-FIX-48)
- A click beside the open Labels or Assign picker of a card now does what it was meant for; before, it only
  closed the picker and took the cursor away (P2-FIX-53)
- The label picker of a card stays open while a label is created in the Labels panel (P2-FIX-53)
- Leaving the API tokens page while a token is being created asks first; before, the token was created and never
  shown (P2-FIX-53)
- The Filters sheet no longer comes back without the keyboard focus after the browser's Back and Forward, and Tab
  stays inside it (P2-FIX-53)
- Tab closes an open filter menu instead of leaving it open behind the focus (P2-FIX-53)
- An open menu closes when the window changes between the phone and the desktop layout; after that, and after
  closing a side panel, the focus is on the menu button that is in view (P2-FIX-53)
- An open page also notices a restored backup when others have added as many changes since as were lost.
  Before, it kept the old board and could store it as the room's snapshot for everybody
- When a link reset is refused after Share was closed, the next opening of Share says so and offers Try again,
  which also revokes the chosen API tokens
- When several people's browsers saved a large board's snapshot at the same moment, the server could refuse
  all of them. Now at least one is always stored
- While many slow uploads of large boards kept coming, each new one could end one that was almost done, so
  hardly any was stored. Now the one that still needs the longest ends
- One address with many unfinished uploads could make the server refuse slow uploads of other people. Now only
  its own uploads end, as long as the server has memory left
- On a server with more than 50 rooms in use, a change could rarely fail with an internal error when its room
  had just been closed in the background
- When the answer to a link reset got lost, Share keeps what was chosen. Reset link again, closing and
  reopening Share, or a reset of the other link now finish a stored reset and revoke the chosen API tokens,
  and a reset that was not stored is not shown as done
- API tokens that could not be revoked after a link reset are revoked when Share is opened again on the same
  page
- In Share, Try again and Reload wait while Reset link asks its question, so an earlier answer can no longer
  replace a newer one and leave API tokens working that were chosen to be revoked
- Share shows the last known links after a quarter of a second when the server does not answer, says that it
  is still checking them, and replaces them when a late answer names newer ones
- The MCP bridge notices a restored backup also when its board ended exactly at a snapshot, or when the backup
  is restored while the bridge loads the board for the first time, so it no longer mixes two boards or stores
  the mix as a snapshot
- Set_labels and create_card accept a label name as get_card shows it, also close to 40 characters, and store
  a new name with a comma without the backslash
- A text the server refused is no longer lost when its editor (card title, description, comment, checklist
  item) was opened again while the change was waiting; the open editor shows it
- A refused text that is saved again no longer replaces, without a question, what someone else saved in the
  same field while it was waiting
- When someone deletes a column, text typed into its name or its new-card form is shown above the columns with
  a Copy button, and leaving the room no longer asks about text that is not on the page
- The question "Leave this room?" no longer saves a half-typed card title or column name for everyone
- A date that is typed but not saved yet asks before a reload or a step back, like any other typed text
- The message "Your text is back in its field" goes away once that text was discarded; when another refused
  text is still listed above the columns, the message says that instead
- After the server was restored from an older backup, a change that is missing from the backup and was still
  being saved is sent again instead of showing "Saving…" for ever or being taken for saved. Changes made after
  it keep their place, so an older title does not come back over its correction
- An open card keeps following changes by others when the browser does not report the end of a mouse press,
  for example after the list of a select was opened
- The MCP bridge loads the board again when the server compacted events it had not seen, or was restored from
  a backup, also when the restored board has grown since, and never stores a snapshot over missing history
- The MCP bridge uses the snapshot behind an unreadable one and answers with an error instead of an empty
  board when history is missing
- One unreadable event no longer stops the bridge from writing snapshots
- A change whose answer is late or cut off is sent again with the same id, so it is not stored twice; when the
  outcome is unknown the tool says so
- The bridge does not follow redirects and says that the token's server address has changed
- Rooms with many large events open in the bridge
- Agent tools report success only when the change took effect, and an error inside one tool no longer ends the
  session
- A description that is too large for one change is refused before the card is created
- The card limit message for agents says that archived cards count and that a person must delete cards for
  good
- Set_labels and create_card pick the label with exactly the given name
- Titles, names and checklist items stay on one line in the text an agent reads, and marks that separate its
  facts are escaped; a text sent back as shown is stored without the escapes
- Kanished no longer repeats misplaced arguments, which could hold a token, on stderr
- Kanished healthcheck works when KANISHED_ADDR names one address other than 127.0.0.1
- A room with many large events, stalled connections or many large uploads can no longer push the server over
  its 128 MB. Pages, uploads, open streams, connections and open room files have fixed limits
- Slow or unfinished uploads and silent connections no longer keep other people from opening or changing their
  boards. A late upload ends when others need its memory, and a full server closes the connection it has
  waited for longest
- Resetting a link or revoking a token now also ends a live connection that is just opening or still loading
  older changes
- A reconnect no longer leaves the board offline for up to 25 seconds in browsers that wait for the first
  byte, such as Firefox
- A HEAD request to the live stream no longer stays open
- IPv4-mapped addresses in KANISHED_TRUSTED_PROXIES now work; the warning about an untrusted proxy repeats
  every hour and explains the effect
- Creating and revoking API tokens again and again can no longer grow a room or the server past its storage
  limits. A revoked token's encrypted name is deleted from the server
- When the answer to a link reset got lost, 'Try again' now works and still revokes the API tokens you chose.
  After a reset on another device, Reload revokes them too
- With a small KANISHED_MAX_ROOM_SIZE (about 4 MB or less) a room is no longer full after a few dozen changes
- Boards that were not open stay readable when the server's disk is full; changes answer 'storage full'
  instead of an internal error
- A data directory whose name contains #, ? or % works. If you already used such a name, your first room is in
  a file beside the data directory (the part of the path before the character); move it to rooms/<roomId>.db
- Sending the same snapshot again no longer makes the server look full for a few seconds
- The room info shows the new expiry on the visit that resets the timer
- A long run of spaces in a card text, a name, a Markdown heading or a list item no longer freezes or slows
  the page
- The browser and AI agents now read unusual event texts the same way (duplicate keys, a byte order mark,
  broken UTF-8, lone surrogates, very deep nesting), so their boards no longer differ
- Text you typed into a card that someone else deletes, or that a restored backup does not have, is shown above
  the columns, so you can copy it (P2-FIX-58)
- On a phone the row of column names stays where you scrolled it when the board changes, and it shows the name
  of the column in view (P2-FIX-58)
- When someone renames or deletes a column while you drop, add or restore a card there or set its limit, nothing
  goes into a column you did not choose, and the page says so (P2-FIX-58)
- After a restored backup an AI agent whose token works again is no longer shown as revoked (P2-FIX-58)
- A click on a filter option on a desktop is no longer lost when someone else changes the board at that moment
  (P2-FIX-57)
- Half an emoji, as some keyboards and clipboards leave it, is replaced before a change is shown and sent, so
  you see at once the text that everybody else reads (P2-FIX-55)
- A snapshot with a time outside the range of a browser date is refused, and a card, its history or the
  activity list no longer fails to open because of such a time
- A change the server refuses (for example because the room is full) gives its text back to its field, and the
  message also shows over an open card
- A change that could not be applied because someone else changed the board first is no longer shown as
  "Saved"; its text is given back
- Leaving a room with "Rooms" or the browser's Back button asks first while changes are not saved yet, typed
  text is still in its field, or the server refuses the last change; closing or reloading the tab asks for
  typed text too
- When a link is reset while someone is writing, the unsaved text stays on the page with a Copy button
- Opening an old or wrong link no longer removes or hides a different link to the same room that this device
  remembers; a member who gets the view link after a reset keeps the room after a reload
- A link that is reset while the name prompt is open shows its page instead of a board that saves nothing
- An error page from a proxy no longer closes the board or drops a change; the app retries
- Waiting changes are sent as soon as the connection is back
- Large rooms load on slow connections
- A board that is too large for a snapshot, or for a proxy's body limit, is no longer uploaded again with
  every change, by the web app or the MCP bridge, and the board says so
- Rooms can be created and opened at IPv6 addresses and at host names with an underscore
- Room links to which a messenger added a query open normally
- Dragging a card follows the pointer after the board or a column scrolls, a quick drop lands where the
  pointer is, and releasing outside the board ends the drag
- A date typed or changed with the keyboard is saved once, when you leave the field (also with Tab) or press
  Enter, and a half-typed date is refused with a message
- Text typed with an input method (for example Japanese or Chinese) is no longer interrupted by changes of
  other people, and Enter during a conversion does not submit
- When the browser refuses the clipboard, the owner link is shown and selected so you can copy it by hand
- Someone with a view link is always shown as a viewer in the online list
- A change that is too large to store is refused at once and your text stays in the editor
- Leaving a card title or column name you did not edit no longer brings back the old name after someone else
  renamed it
- When someone changes a title, description, comment, checklist item or column name while you edit it, the app
  shows the new text and asks before yours replaces it
- Share always shows the current links after a reset, also on another device of the owner, and a reset from a
  page that missed an earlier one resets the current link instead of failing
- After the operator restores an older backup, open tabs load the board again instead of missing new changes
- The message about a refused change stays until you dismiss it, or, when no typed text depends on it, until a
  newer change is saved
- The labels list, the row that shows the owner key on a phone and the last line of a card fit on the screen
  with a wide system font
- The first click or keyboard activation after dragging a card or column now works even if the browser skipped the drop click (P2-FIX-47).
- The web unit tests no longer fail on a busy machine: they wait for the result they check or drive the code's timers with a fake clock instead of waiting a fixed time, the room session tests seal and decrypt hundreds of identical events once, and the browser tests wait until a layer or layout check holds instead of reading it once (P2-FIX-26)
- Phone: the column tabs bar no longer shows through or takes taps from the card sheet, the side panels or dialogs (P2-FIX-18)
- Phone: a long-pressed card reaches another column — hold it near the left or right screen edge to scroll one column at a time, or drop it on a column tab to put it at the end of that column (P2-FIX-19)
- No dialog is taller than the screen: a long dialog (Share with both QR codes open) scrolls inside, so its title and Close button stay reachable on desktop and phone (P2-FIX-20)
- An error message under a field ("A label with this name already exists.", "Links must start with http:// or https://.", the checklist, comment, date, title and column forms) stays until you edit that field or the action succeeds; a change by another person no longer removes it (P2-FIX-21)
- The Owner key dialog names only what the owner can do today; a full column asks "Move this card anyway?" when you move a card; the reset-link question says in plain words what people keep (P2-FIX-22)
- Calmer buttons in the card panel, Labels and People: only the button that submits a form (Add, Add link, Comment, Create, Save) is filled; buttons that open something are plain, label Delete is marked as a danger, "Move to…", "Archive" and "Delete card" have room between them, and the comment box looks like the other fields (P2-FIX-23)
- Layout polish: Labels rows stay on one line on a wide screen and wrap as chip and count, then Rename, colour and Delete on a phone; your name with "(you)" no longer breaks mid-name in People; on a phone every text field and select is at least 44 px high and the header fits in two rows with the role badge next to the room name; the skip link is fully hidden until it has the focus; a column with one card is announced as "1 card"; the label colour dots are clearly different from each other in the dark theme; the header says "Offline" instead of a count while the connection is down; a phone column tab shows "n / limit" when the column has a card limit; the checklist item editor keeps its text box full width with Save and Cancel below; an error message that is still showing is not read out again when someone else changes the board (P2-FIX-24)
- Card History and the Activity panel say who and what changed: an assignment names the person or agent ("Ana assigned Bo"), an edit names the fields ("Bo changed the title and the due date"), a name change of a person, the board, a column or a label shows the old and the new name, and a column change says whether it became a done column or which card limit it got. Changes older than the board's last saved snapshot keep the shorter line (P2-FIX-25)
- Consistency leftovers: the "Label name" field in Labels looks like every other field; the colour dots of the new-label form are clearly different from each other in the light theme too; field labels in dialogs (Rename, Move to…) look like the field labels in the panels; "Restore" on an archived card is a plain button; the People panel covers the whole screen on a phone; an error line in a card section or at the top of a panel is read out once by a screen reader, not again each time the board changes (P2-FIX-27)
- The same rules in every place: every side panel (People, Labels, Archived, Activity) covers the whole screen on a phone; only a button that submits a form is filled — "Restore" and "Delete" in Archived, "Owner key…" in Share, "Retry now", "Try again" and "Back to start" are plain or red buttons now; "Create" in Labels sits at the left like "Add link" and "Comment", and the error line of the link form is above its button; every text field and select uses the app's font ("Move to…", dates, priority, links, the card and archive search); the sentence in the archived-card banner has the warning colour; the message bar, save errors, the offline and sync banners, the notes in the header and "No cards match these filters." are read out once by a screen reader, not again each time the board changes (P2-FIX-28)
- Dark theme: readable buttons, offline banner and danger buttons; every colour has a dark value (P2-19a)
- Small fixes: no nested links in Markdown labels, blocker errors are shown, panels opened from Archived, Activity or a blocker report a deleted card, a second finger no longer disturbs a drag, keyboard pick-up is paused while a filter is active (P2-FIX-06)
- Dialogs and panels always show on top of what opened them, also on phones; leaving a room stops its connection and closes its panels (P2-FIX-05)
- Renaming a column or typing a new card is no longer committed early or lost when others change the board; dialogs and menus return the focus to their button (P2-FIX-04b)
- Typing in the card panel is no longer lost, committed early or moved when others change the board (P2-FIX-04a)
- The session test "detects a history gap from compacted events" has the 60 s time limit of the other 500-event tests, so a busy full test run no longer times it out (P2-FIX-14)
- The board end-to-end test waits for "Saved" before it reloads, so the leave-page warning for unsent changes can no longer hang the reload (P2-FIX-14)
- Event vectors: checklist, comments, assignees, labels and priority-dates vectors checked against the rules (P2-FIX-08b)
- Event vectors: `-update` no longer rewrites existing cases; Go checks that its events equal the file; links, dependencies and archive vectors checked against the rules; new dependency and archive cases (P2-FIX-08a)
- The board shows a retry banner when loading fails, room creation can be retried, closing a tab with unsent changes asks first, and old presence is ignored (P2-FIX-03b)
- Live sync applies events strictly in order, clears your own changes after a reload, and keeps the board and retries when loading fails (P2-FIX-03a)
- The id "constructor" works like any other id, an unreadable event keeps the room limits, and a snapshot with invalid content is refused (P2-FIX-02)
- The drag end-to-end test waits for its elements and for the board's save status before measuring, so a redraw can no longer fail it at random (P2-FIX-12)
- A live-update connection that stops reading is closed; recent room activity is kept when a room is closed; presence and config checks are stricter; logs can never show keys or byte data (P2-FIX-07)
- `scripts/verify.sh` keeps the committed file modes when it records the tested tree, so the pre-merge check no longer rebuilds every merge on Windows checkouts
- The Go reducer reads event payloads exactly like the browser (key case, duplicate keys, number forms); new raw-text decode vectors (P2-FIX-01)
- Escape no longer closes the whole card panel when a section (an open checklist or comment edit,
  the assignee picker) or a dialog handled it first — found by the P2-08 keyboard tests
- An open add-card or add-column form no longer pulls the focus back into its field when the board
  re-renders while you work elsewhere (typing in the card panel, moving a checklist item with the
  keyboard) — found by the P2-06 e2e tests
- Web API client: the default `fetchFn` was captured unbound and then called as `this.fetchFn(...)`,
  so the browser's fetch threw "Illegal invocation" and every request failed with "Cannot reach the
  server" in a real browser (jsdom/Node tests never hit it because they inject `fetchFn`); it is now
  bound through `globalThis.fetch` — found by the P1-13 e2e tests
- Web build: `web/src/crypto/secrets.ts` and its test were silently ignored by the `secrets.*`
  gitignore rule and missing from the commit; the rule now excludes them and the files are
  committed (P1-02)
- Config: size values that overflow `int64` (e.g. `21474836480GB`) are now rejected with an error
  naming the variable instead of wrapping to a wrong value
- CI: `go test -race` runs on the same package list as `scripts/check.sh`, so it no longer picks
  up Go packages inside `web/node_modules` after `npm ci`
- Logging: error and Stringer attributes now pass through the redaction helper too (only string
  attributes were redacted before), and a recovered panic is logged as a fixed text plus its type,
  never the panic value; the request-log `ResponseWriter` wrapper now implements `Unwrap()` and
  `Flush()` so SSE can work through it
- Store: room activity inside the one-minute write throttle is now kept in memory and reported by
  `GET /rooms/{id}` instead of being dropped
- Web: `validDate` accepts years 0000–9999 like Go's `time.Parse` (browser/bridge parity); the
  event-vector runner also checks `expectedDerived` (overdue/blocked) like the Go runner; a
  decryptable snapshot with corrupt events now shows "Some data could not be read" instead of the
  key-mismatch page; `createRoom` validates the 64-hex hash shape before sending; plain-words texts
  exist for `no_member` and `invalid_event`; ESLint `no-console` now covers all of `web/src`
- Static assets are served `Cache-Control: no-cache` because their filenames are not
  content-hashed, so a redeploy cannot leave browsers on a stale bundle
- End-to-end tests wait for the server to confirm a change before they reload, and their live checks
  use a window a busy machine can meet, so the board, keyboard, drag, Share, security, start-page and
  checklist specs no longer fail on a slow machine (P2-FIX-14)
- The "Offline — reconnecting…" banner stays until the board is connected again: it no longer
  disappears for two seconds at every reconnect attempt while the server is still away, so the page
  never looks online when it is not, and the server-restart browser test no longer fails on a busy
  machine (P3-FIX-01)
- The browser tests that check "a change appears for the others within 1 s" now time the app's own
  delivery inside the pages, from the server's answer to the sender until the other page shows the
  change, against the same 1 s limit; they no longer fail on a busy machine because of test-tool
  delays (P3-FIX-02)
- Only one side panel is open at a time: opening People, Labels, Archived or Activity closes the side panel that is already open, on the board and on the API tokens page, on desktop and phone. Before, a second panel opened over the first and the wider one showed beside it. A card opened from Archived still sits on top of the Archived panel (P2-FIX-29)
- Text typed into a card and not saved is never thrown away: closing the card (Escape, ×, a click beside it) keeps the description, the comment, the new checklist item, the link fields, the title and an item or comment being edited, and the text is back in its field when the card opens again, with the line "Your unsaved text is back." and a Discard button where an editor reopened. The text is kept in memory only, for this visit to the room: it is never written to the browser's storage or sent anywhere. Escape inside an open editor (title, description, checklist item, comment) only leaves that editor and keeps the card open; before, Escape in the description closed the whole card. After Escape, Cancel or Save the focus is on the button that opened the editor, not on the page. Cancel still drops the text (P2-FIX-31)
- Dialogs take the focus and start safe. A question opened from a card ("Delete card?" while the Assign or Labels picker is open) now has the focus, and Escape closes the question before the card; before, Escape closed the card and left "Delete card?" standing alone over the board. A question also closes when its card or side panel closes. Share opens with the focus on its first Copy button, and Escape closes any dialog at once, wherever the focus is. Every question about something that cannot be undone (delete column, delete card, delete label, delete comment, delete an archived card for good, remove a room from this device, reset a link, revoke a token) starts with the focus on Cancel, so Enter right after it opened changes nothing (P2-FIX-32)
- On a phone the card sheet and the fields fit: a checklist item's text has the whole width and its buttons are a row below it (at every width), so a text no longer breaks inside its words; a tick box, a result of "Find a card" and a link of the Links section are 44 px tap targets, like the buttons; every field uses 16 px text (the filter search, the add-card box, the label colour, the share links, Sort, the start page), and the filter search is one line high. No field of the "Move to…" dialog, or of any dialog, is wider than the dialog, at any width; a long card title is cut in the position list. A long column name no longer makes its phone tab wider than the screen: the name is cut with "…" and the count stays in view (P2-FIX-33).
- The board is clearer: a chosen option in a filter menu and "Done column" in the column menu show a tick; a tile's checklist, comment, link and blocked counts have a small icon each, and no text on the board is smaller than 12 px; after Archive a line "Card archived" with "Undo" shows for a few seconds (from the tile menu and from the card); "Saved" has its own place in the header, so nothing next to it moves, and a number that changes in the header moves nothing either; on a phone the owner-key reminder is one line ("Key not saved" with its two buttons) and the "AI connector active" badge shares the row of the online count, so the first card sits higher; a field left empty says what is missing ("Enter a card title.", "Enter a column title."); a filter without a match shows one "Clear filters"; and "No cards yet" hides while the add-card box is open (P2-FIX-34)
- The card panel is consistent: a card opened from Archived shows "This card is archived." with Restore first and says "Was in …"; a click on the card title or on a column name starts the edit (the buttons stay for the keyboard); every small remove action (Clear, Remove, Delete in a row) has one quiet look; every section heading has one size and a Markdown heading is smaller; lists look the same in a description and in a comment; "Edit labels" in a room without labels says "No labels yet." and offers "Create a label"; a refused date stays in its field with the message under that field, Clear shows only for a field with a date, and relative dates are lower case ("due yesterday"); a link without a title shows its address once; the words Priority, Start date and Due date focus their fields; a card over Archived has one dim, also in the dark theme; a tick in a long checklist no longer jumps the card to its top; and the error of a column rename has its own line (P2-FIX-35)
- Panels and lists: an agent whose API token was revoked is shown as "(revoked)" in People, on cards, in the history and in the filter menu, and Assign no longer offers it (edit and owner links; a view link cannot see the token list); every Archived row has the same two lines (the title, then where it was with Restore and Delete) and a line between rows; a label's colour is chosen with the same dots when it is made and when it is changed, each dot has the two colours of its label and the chosen colour's name stands after the dots; Activity entries have even spacing with the time and "via …" together on their own line; History and Activity name the checklist item, the link and the label ("added the checklist item “Check PR”", "added the link example.com", "created the label “bug”") (P2-FIX-36).
- Share, owner key, start and error pages: every page that cannot open what was asked for (a link without its key, an incomplete link, a key that does not fit, a room that does not exist, a link that is not valid, an address that is no page) has the layout of "This link was replaced" — the Kanished name, a heading, one plain sentence and "Back to start", with "Try again" only where a retry can help; the start page puts the cursor in "Room name"; "Scan to open this room…" shows only while the owner key's QR code shows; "Reset link" has the danger style and a gap from Copy; the Share link fields are named "Join link" and "View link" for screen readers; what acts on the whole room says "room" ("Rename room", "Unnamed room", "created the room") (P2-FIX-37)
- Connecting an AI agent: the board has a "Connect an AI agent" button for the owner and join links (also on an empty board) that opens the API tokens page; the page names one recommended way first (Claude Code with the local bridge) and says where the `kanished` program comes from; it has its own address in the room (`/r/<roomId>/tokens`; the key stays after `#`), so the browser's Back button returns to the board and a reload stays on the page; leaving while a new token is on screen ("Back to board", Esc, the browser's Back button, "All rooms") asks "Did you copy the token? It is not shown again."; the Docker setup block is hidden until the image exists; a wrapped line of the JSON config keeps its indent; "Create token" says "Creating…" while it works; the revoke question names the token once; the claude.ai block lists its steps and its Copy button takes only the connector address (P3-FIX-03)
### Security
- A browser that reached the server over HTTPS through a trusted proxy stays on HTTPS for a year (`Strict-Transport-Security`). This counts for every port of the host name, so give Kanished a name of its own when another service uses the same one without HTTPS (P5-02a)
- Other websites cannot embed anything from a Kanished server (`Cross-Origin-Resource-Policy`) (P5-02a)
- A list after the end of a JSON request could make the server use 50 times the memory of its text, 400 MB for one request. It is refused without being read into memory (P5-02a)
- Compressed request bodies are refused with a clear message (P5-02a)
- A path with `..` gets a plain 404 instead of a redirect, an API address with the wrong method a 405 that names the right ones, and a malformed API token id a 404 (P5-02a)
- Answers of `/mcp` and refused requests under `/.well-known/` are never stored by a cache (P5-02a)
- The log says, at most once an hour, when pages get no live updates because too many are open, and names `KANISHED_TRUSTED_PROXIES` when it is the limit of one address (P5-02a)
- A link to the sign-in page can no longer send the browser to a program on your device without a press
- An app on your device can no longer look like claude.ai, or take over the boards of another app with the same address
- The request log no longer contains the secrets of a room link whose # arrived escaped. Logged paths are cut
  to 200 characters and unknown request methods are logged as "other"
- A change whose request was still on its way when its link was reset or its API token was revoked is now
  refused. Before, it could still be saved, and a removed member could create a new API token that way
- 'Reset and revoke these' in Share also revokes API tokens the old link created while the question was open.
  After 'Reset' or 'Reset only', Share names such tokens and offers to revoke them
- Exclude duplicate room key downloads, SQLite side files, local properties and secret files from Git and Docker builds (P3-FIX-04).
- A change that claims to come from an API token counts only when that token sent it (P3-13)
- Kanished is built with Go 1.27.5 (was 1.27.4): it fixes four known flaws of the Go standard library in `net/http`, its HTTP/2 code and `encoding/json` (GO-2026-7052, GO-2026-7051, GO-2026-7049, GO-2026-7038). The Docker image builds with `golang:1.27.5-alpine3.24` (P2-FIX-41)
