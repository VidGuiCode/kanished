# Decision log

Every lasting technical decision is recorded here with its reason. Add an entry **before** adding
a dependency or changing an approach described here. Never delete an entry; mark it
`superseded by D-NNN` instead. Product and security design: [DESIGN.md](DESIGN.md).

```
### D-NNN Short title
- **Date:** YYYY-MM-DD · **Task:** Px-yy (or "prep") · **Status:** accepted | superseded by D-MMM
- **Decision:** what was decided.
- **Reason:** why (constraints, alternatives rejected).
- **Consequences:** what changes for later work (optional).
```

---

## Approved dependencies and baseline versions

| Dependency | Version | Purpose | Decision |
|---|---|---|---|
| Go | installed stable (see `go.mod`) | language, toolchain | D-001 |
| `modernc.org/sqlite` | v1.63.0 | SQLite without CGO | D-002 |
| `github.com/modelcontextprotocol/go-sdk` | v1.9.1 | MCP server (stdio + HTTP) | D-003, D-015 |
| `github.com/google/jsonschema-go` | v0.4.3 (comes with the MCP SDK) | hand-tuned MCP tool input schemas | D-015 |
| staticcheck | v0.8.2 (pinned in `scripts/check.sh`) | dev tool, not in the binary | D-005 |
| govulncheck | v1.10.0 (pinned in `scripts/check.sh`) | dev tool, not in the binary | D-005 |
| typescript 6.0.3, esbuild 0.28.2, vitest 5.1.2, @vitest/coverage-v8 5.1.2, eslint 10.15.0, typescript-eslint 8.74.0, @eslint/js 10.0.1, jsdom 29.0.0 | pinned in `web/package.json` | web dev tools, not shipped | D-004, D-007 |
| actionlint | v1.7.12 (pinned in `scripts/check.sh`) | dev tool, not in the binary | D-005 |
| `qrcode-generator` | 2.0.4 (pinned in `web/package.json`) | dev tool: the tests compare our QR encoder with it; not shipped | D-035 |
| `@playwright/test` | 1.65.1 (pinned in `web/package.json`) | browser end-to-end tests (P1-13), dev tool, not shipped | D-014 |
| `@axe-core/playwright` | 4.14.1 (pinned in `web/package.json`, with `axe-core` 4.14.1) | accessibility checks in the browser tests, dev tool, not shipped | D-043 |

## Stack and build

### D-001 Go for server and bridge
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** one Go binary `kanished` with subcommands `serve` and `mcp`; standard library HTTP.
- **Reason:** small static image (target < 20 MB), low idle RAM, cheap concurrency for many AI
  requests, one binary for server and bridge, small attack surface. Node rejected: larger image and
  RAM, larger dependency tree.

### D-002 SQLite per room, pure Go driver
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** one SQLite file per room (WAL) via `modernc.org/sqlite`; `CGO_ENABLED=0`.
  Pinned to v1.63.0 in P1-05; one `*sql.DB` per room with a single connection, `synchronous=FULL`.
- **Reason:** burn = delete a file; no database server; static binary.

### D-003 Official MCP Go SDK
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** `github.com/modelcontextprotocol/go-sdk` for both the stdio bridge and `/mcp`.
- **Reason:** maintained with the spec; one tool definition serves both transports.

### D-004 Vanilla TypeScript web app, embedded
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** no framework, no runtime dependencies; esbuild bundle embedded with `go:embed`.
- **Reason:** small bundle (< 150 KB gzipped), strict CSP, no supply-chain surface in the browser
  where the room key lives.

### D-005 Quality checks run with `go run` at pinned versions
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** staticcheck, govulncheck and actionlint run as `go run <pkg>@<version>` inside
  `scripts/check.sh`; they are not added to `go.mod`.
- **Reason:** no global installs, same versions locally and in CI, nothing in the binary.

### D-006 Always-on end-to-end encryption
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** AES-256-GCM with a per-room key carried only in the link fragment; the server
  stores ciphertext. Exception: AI connections decrypt in memory (DESIGN.md, D-032).
- **Reason:** the operator must not be able to read boards.

### D-007 Web dev-tool versions pinned below their newest releases
- **Date:** 2026-11-27 · **Task:** P0-02 · **Status:** accepted
- **Decision:** `web/package.json` pins typescript 6.0.3 (not 7.x: typescript-eslint 8.74.0 peers
  `typescript >=4.8.4 <6.1.0`) and jsdom 29.0.0 (jsdom 30+ needs Node >= 22.22.2, the dev machines
  run Node 22.19); esbuild, vitest, eslint, typescript-eslint and @eslint/js are at their latest
  stable.
- **Reason:** the lockfile must install and run on the owner's machines without engine warnings;
  the pinned pair is the newest combination the installed Node and the lint toolchain both support.

### D-008 CI actions pinned to full commit SHAs; coverage gate at 80%
- **Date:** 2026-11-27 · **Task:** P0-04 · **Status:** accepted
- **Decision:** `.github/workflows/ci.yml` pins `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`,
  `actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0`,
  `actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0`,
  `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2` (fuzz crasher upload, P1-14); CI runs
  `bash scripts/check.sh` (which includes actionlint v1.7.12 and the coverage gate) plus
  `go test -race ./...`, then builds the image and fails when its files have ≥ 20 MB (`scripts/image-size.sh`; what Docker
  gives as the size can include the compressed copy, P5-FIX-05). The gate is Go total coverage
  ≥ 80% excluding `cmd/kanished`, web lines/functions/statements ≥ 80% and branches ≥ 75%.
- **Reason:** reproducible CI and a test floor, since nobody reviews the code before merge.


### D-013 QR codes with qrcode-generator
- **Date:** 2026-11-28 · **Task:** P1-09 · **Status:** superseded by D-035
- **Decision:** the key card draws QR codes with `qrcode-generator` 2.0.4 (MIT, no dependencies,
  pinned in `web/package.json`), using only the module matrix (`addData`, `make`,
  `getModuleCount`, `isDark`); the SVG is built with `createElementNS`. Its `createImgTag` /
  `createSvgTag` / `createTableTag` (HTML strings) are never used.
- **Reason:** a correct QR encoder is several hundred lines; this library is small, old and
  stable, with no transitive dependencies. Alternative rejected: hand-writing an encoder.

### D-014 Playwright for browser end-to-end tests
- **Date:** 2026-11-29 · **Task:** P1-13 · **Status:** accepted
- **Decision:** `@playwright/test` 1.65.1 (pinned in `web/package.json`) drives a real Chromium
  against a real `kanished serve` (random port, temp data dir) in `web/e2e/`; the specs live
  outside `web/src/` so Vitest, its coverage and the app bundle ignore them. Chromium only —
  Firefox/WebKit would slow the check down for no extra coverage in Phase 1.
- **Reason:** Phase 1 needs a proof that the whole flow works in a real browser (create room, key
  card, board, drag and drop, security properties) and that no plaintext reaches disk or logs;
  jsdom unit tests cannot show that. Dev dependency only — nothing ships to the browser or the
  Docker image.
- **Addition (P5-REVIEW, 2026-12-26):** the PRD promises Firefox and Safari too, and the first run there found faults that
  Chromium does not show. `npm run e2e:browsers` runs the suite in Firefox and WebKit, and `phone.spec.ts` in WebKit as an
  iPhone, before each release (TESTING.md §1). `verify.sh` and CI stay with Chromium: the three runs take about an hour.
  A test that uses the DevTools protocol has another way for the others (`largeText` in `e2e/helpers.ts`, `finger` in
  `phone.spec.ts`, `conversion` in `typing.spec.ts`), or leaves out what they cannot do.

### D-015 MCP Go SDK v1.9.1 and its modules
- **Date:** 2026-12-09 · **Task:** P3-04 · **Status:** accepted
- **Decision:** `github.com/modelcontextprotocol/go-sdk` v1.9.1 (the newest stable v1.x on
  2026-12-09), imported as `mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"` because our
  package is also `mcp`. `github.com/google/jsonschema-go` v0.4.3 is imported directly for
  hand-tuned tool input schemas (it comes with the SDK). New modules in `go.sum` and their
  licences (each `LICENSE` read): go-sdk v1.9.1 Apache-2.0 / MIT (the project moves from MIT to
  Apache-2.0; code not yet relicensed stays MIT); jsonschema-go v0.4.3 MIT; segmentio/encoding
  v0.5.4 MIT; segmentio/asm v1.1.3 MIT (Go assembly, no CGO); yosida95/uritemplate/v3 v3.0.2
  BSD-3-Clause; golang.org/x/oauth2 v0.35.0 BSD-3-Clause; golang.org/x/time v0.15.0 BSD-3-Clause;
  golang-jwt/jwt/v5 v5.3.1 MIT and google/go-cmp v0.7.0 BSD-3-Clause (in `go.sum` only, not
  built into Kanished's packages).
- **Reason:** D-003 chose the official SDK; one tool definition serves the stdio bridge and
  `/mcp`. v1.9.1 matches every signature P3-04 planned with (`NewServer`, `ServerOptions`
  `Instructions`/`Logger`/`SchemaCache`, `AddTool` + `ToolHandlerFor`, `NewInMemoryTransports`).
- **Consequences:** the binary does not grow until a command imports `internal/mcp` (P3-06
  bridge, P3-07 `/mcp`); those tasks measure the size against the 20 MB image gate (D-008).
  Since P3-18 `internal/mcp` has the one `SchemaCache` of the process itself and builds every schema
  once; `mcp.Options` has no `SchemaCache` any more.

### D-016 The server's own address: a setting first, then the request
- **Date:** 2026-12-23 · **Task:** P3-07 · **Status:** accepted
- **Decision:** `publicOrigin` gives the address that goes into the `WWW-Authenticate` header of `/mcp`
  and into the OAuth metadata. It is `KANISHED_PUBLIC_URL` when that is set. Else it is the request's
  `Host` with `https` when the connection has TLS, or when the peer is in `KANISHED_TRUSTED_PROXIES` and
  sends exactly one `X-Forwarded-Proto` header with the value `https`; in every other case `http`.
  `X-Forwarded-Host` and `Forwarded` are ignored. The setting takes only an origin and is stored as
  browsers write one: lower case, no default port, no slash at the end.
- **Reason:** a first test on `localhost` must work without a setting, but an AI app follows this address
  to sign in, so a header that any client can send must not choose the scheme. Clients compare the
  address as text, so `https://Board.example.com:443/` in the setting would fail for no visible reason.
- **Consequences:** `KANISHED_PUBLIC_URL` is recommended behind every reverse proxy, and needed when the
  proxy changes `Host` or does not send `X-Forwarded-Proto`. Without it the address depends on the
  request, so it goes only into the answer to that request and is never stored.

### D-017 OAuth: the client id contains the registration, and the server keeps no clients
- **Date:** 2026-12-24 · **Task:** P3-08a · **Status:** accepted
- **Decision:** `POST /oauth/register` stores nothing. The client id is `kc1_` and the return addresses and
  the name of the app as base64url JSON (PROTOCOL.md §12). Whoever reads one checks it like a registration.
  Metadata, registration and unknown addresses under `/oauth/` and `/.well-known/` have a budget per address
  of their own, as wide as `KANISHED_RATE_LIMIT_ADDRESS`. Errors of the OAuth endpoints have the format of
  RFC 6749, not that of `httpx.WriteError`. A client id metadata document (a client id that is a web address) is not
  supported.
- **Reason:** registration needs no credential, and claude.ai registers again for every new connection. A
  table of clients can be filled by anybody: with a limit, strangers push out the apps of others or block
  new ones, and any rule for what goes first only moves the problem. An app that keeps its client id for
  years would fail after its row is gone. An unsigned id is enough, because a made-up one says only what
  anybody may register. The people who use one web AI app share its few addresses: with 60 requests a
  minute, one person who connects again and again would stop the app for all of them. The budget that the use
  of links needs is no place for these requests either: they need no credential, so any web page could use it
  up from a person's browser and lock that person, and the whole network, out of the boards. OAuth clients read
  only the RFC format. For metadata documents the server would have to fetch addresses that strangers name.
- **Rejected:** a table in `instance.db` with a limit, whichever client leaves first; a signed id (a key to
  keep, and nothing that it protects).
- **Consequences:** a registration cannot be taken back, and there is no list of apps that registered. The
  format of the id and the rules for return addresses are a promise: a change that refuses an old id
  disconnects its app. An app with many long return addresses has a long id.

### D-018 Rooms-per-IP counters in memory

Accepted 2026-12-11 for P4-05. Each successful room creation uses one slot in a sliding
24-hour window. IPv6 addresses share a /64. The counter keeps at most 100,000 network keys
in memory and resets on restart so client addresses never need to be written to disk.

### D-019 Snapshots are not refused for room size

Accepted 2026-12-11 for P4-05. A full room still accepts snapshots because they allow
compaction to delete old events and reclaim space. New events must fit the room budget.

### D-020 Own token-bucket limiter, rightmost-untrusted X-Forwarded-For, decided by route
- **Date:** 2026-12-09 · **Task:** P3-12 · **Status:** accepted
- **Decision:** `internal/limits` has its own token bucket per key (about 40 lines, bounded key
  map, fail closed when full) instead of `golang.org/x/time/rate`. The client address is the peer,
  or, only when the peer is in `KANISHED_TRUSTED_PROXIES`, the rightmost `X-Forwarded-For` entry
  that is not a trusted proxy; IPv6 is keyed by /64. The server decides by route whether a request
  is charged (`POST /api/v1/rooms`, `/oauth/*`, `/.well-known/*`, and every failed
  authentication), never by a request header.
- **Reason:** no new dependency for a few lines of code; the rightmost-untrusted rule is the
  standard safe way to read a header that a client can forge; a header must not decide whether a
  request is limited (any client could send it to skip the limit).
- **Consequences:** counters live in memory and reset on restart. P4-05 and P4-06 add their
  budgets to `internal/limits`. Since P3-08a OAuth and metadata have a wide address budget of their own
  (D-017). Since P3-08b the requests of the consent page are charged to the strict one again, and
  `/oauth/token` is charged by what the request brings.

### D-021 Route-based rate-limit budgets
- **Date:** 2026-12-12 · **Task:** P4-06 · **Status:** accepted
- **Decision:** Charge creation, OAuth, metadata and failed authentication per address.
  After authentication charge the API token, or the link in its room plus a loose address
  budget. Link presence is separate. Static files and health checks are free.
- **Reason:** A shared network can support a classroom. A fabricated authorization header
  cannot change the route's budget.
- **Consequences:** Since P3-08a OAuth and metadata have a loose address budget of their own instead of
  the strict one (D-017). Since P3-08b the consent page and `/oauth/token` are exceptions (D-020).

### D-024 Examples for operators in `deploy/`
- **Date:** 2026-12-26 · **Task:** P5-04 · **Status:** accepted
- **Decision:**
  - images: `caddy:2.11.9`, `traefik:v3.8.3`, `nginx:1.30.9-alpine`, and `busybox:1.38.0` for backups. They are not part of
    Kanished; operators update them;
  - one network with a fixed range, `172.30.89.0/24`, and `KANISHED_TRUSTED_PROXIES` set to it in every file. A proxy in
    the network has an address of the range, and a proxy on the host comes from its gateway, `172.30.89.1`;
  - the examples with a proxy publish 80 and 443 on `0.0.0.0` only, and the README asks for no `AAAA` record;
  - the project, the network and the volume have fixed names (`kanished`, `kanished-data`);
  - a restore unpacks the backup into the folder `restore/new` of the volume and then changes the two sets of files by renaming. During
    that the old data lies in `restore/unfinished`, and the server does not start while this folder exists. The next run of the
    restore first puts it back, so a second try that fails leaves the old data in place. After a complete restore it stays in
    `restore/before-…` until the operator deletes it;
  - the nginx in a container looks the address of Kanished up again every 5 seconds, and nginx passes on `$http_host`.
- **Reason:** a damaged backup, a full disk or a crash must leave the old data or the restored data, never neither or a mixture. A
  second volume would do the same, but then the name of the volume in the compose file changes with each restore.
  With a wrong `KANISHED_TRUSTED_PROXIES` all visitors share one limit, so nobody should have to find the value.
  Docker forwards IPv6 to a network without IPv6 through a program of its own, and then every IPv6 visitor has the address of the
  gateway: they share one limit, and the server sees nothing wrong. Without a fixed name the volume is called after the
  folder, and the backup command of the README would look into a new, empty one. nginx otherwise keeps the address it
  found at its start, and an update can change it. `$host` has no port, so without `KANISHED_PUBLIC_URL` an AI app
  would be sent to the wrong address on another port than 443.
- **Consequences:** a restore needs free space for a second copy of the data, also after a crash. Visitors who have
  only IPv6 need a proxy on the host. `scripts/test-proxies.sh` runs the examples in Docker
  and checks them; `internal/config/deploy_test.go` keeps them, the README and the defaults in step.

### D-026 Event data decoded with encoding/json/v2
- **Date:** 2026-12-03 · **Task:** P2-FIX-01 · **Status:** accepted
- **Decision:** Go decodes event payload data with the standard library `encoding/json/v2`
  (exact key names, `AllowInvalidUTF8`) through `decodeData`, which first drops every occurrence of
  a duplicate key but the last, and the
  top-level payload through a map in `DecodePayload`; v1 `json.Unmarshal` into a struct is never
  used for payload text.
- **Reason:** v1 matches struct keys without case, TypeScript does not; the two reducers must read
  the same text the same way (FR-E2E-04). Standard library only: no new module in `go.mod`.

### D-027 Edit-safe full re-render for the card panel
- **Date:** 2026-12-04 · **Task:** P2-FIX-04a · **Status:** accepted
- **Decision:** views keep the full rebuild; a rebuild runs inside `rebuilding()` and the view
  restores the focused field, its caret and its scroll with `captureFocus`/`restoreFocus`
  (`ui/focus-keep.ts`). An editor is focused only on the render that opened it, and a draft is
  cleared only after `send` returned `ok`. The panel's own controls carry `data-focus-key`, and
  the sections register with one panel host (`views/card/panel-host.ts`) instead of one setter
  each. Views ask for the focus with a focus request (`requestFocus` / `consumeFocusRequest`); a
  render without a request never moves the focus (P2-FIX-04b).
- **Reason:** the rebuild is what keeps the renderer small (no diffing), but Chromium fires
  `blur` when a rebuild removes the focused node, so the title input saved half-typed text, an
  input was re-focused and re-selected after every remote change, and the caret jumped to the end.
  A diffing renderer would be far more code for the same result (P2-FIX-04b reuses the helper).

### D-030 The server's memory is bounded, not only its request rate
- **Date:** 2026-12-22 · **Task:** pre-v1 audit · **Status:** accepted
- **Decision:** everything a client can make the server hold has a fixed bound, chosen for the
  128 MB of `docker-compose.yml`:
  - a page of events ends at 1 MiB of blobs, at least one event. Pages and the stream's catch-up
    are read and sent in chunks of 64 KiB (at least one event), snapshots in pieces of 512 KiB, or
    64 KiB when 3 MiB of large pieces are being sent (1 MiB per client address), a person's list of
    boards in pieces of 64 KiB (P3-17);
  - request bodies take memory as their bytes arrive, three times their size: 24 MiB for snapshots
    (one of full size) and batches of events (two of full size, P4-09a), 4 MiB for calls of `/mcp` and 8 MiB for all other requests, of the last two 2 MiB
    per client address. `/mcp` has a share of its own because a call holds its body while it waits for a
    board (P3-REVIEW). The first 8 KiB of a body are free. When the memory is used up, an upload that needs more waits for it
    up to 5 s, then it gets `429`. Meanwhile uploads end with `429`, only as many as the missing
    bytes ask for: first those that are behind 256 KiB/s after their first second, which can be
    the one that asks. Of these the one goes that would still need the longest: as long as the last
    part of the same length took, plus the silence since then. So new slow uploads do not end one
    that is almost done, also not when it pauses for a moment. The rest counts as at least an eighth
    of the body, so one that sent all but a few bytes and then stalls or drips them goes once that
    takes longer than another upload still needs. When all are in time, a newer upload that waits too
    gives way to the older one: at once when nobody else is still arriving, otherwise after 2.5 s.
    So of uploads that arrive together at least one is always stored. When only the share of one
    address is used up, only uploads of that address end;
  - at most 350 open streams, 150 per client address and 200 per credential of a room; queued live
    messages of all streams together at most 8 MiB (the streams furthest behind are ended). A batch
    of events is not queued: each stream reads it from the log in the chunks above (P4-09a);
  - every write of every response has a deadline of 30 s per 32 KiB; request headers at most 16
    KiB; at most 450 connections, each with 32 KiB of socket buffer in either direction (4 KiB to
    receive while a stream is open). When all are taken, a new one replaces the one the server has
    waited for longest, if that is over a second: idle, or with an unfinished request or an answer
    nobody reads. Open streams and requests in progress keep theirs. At most 150 connections may
    stall in the middle of a request (a body that does not arrive, an answer nobody takes); one
    more ends the longest. A refused request waits one second for the rest of its body;
  - at most 50 room files open at once, each with a page cache of 128 KiB; the least recently used
    idle one is closed. Opening a room again takes about half a millisecond, and waits until the
    old connection is closed;
  - at most 2 boards decrypted at once for web AI apps, 1 per AI connection (P3-07). A tool call holds its
    place until the board is dropped and its answer has memory, at most about 20 s; one that finds none waits
    up to 5 s. At most 32 calls wait, 16 per AI connection; one more is told at once that the server is busy.
    Of the 32 places 11 are only for the first waiting call of a connection, so a few busy connections do not
    keep the single call of another one from waiting. A waiting call keeps its network connection, so their
    number stays well below the 100 connections that are left beside 350 streams (P3-REVIEW). Stored events
    are read in pages of 1 MiB, and a snapshot is read within the 8 MiB that all readers of snapshots share.
    Of one connection only one call at a time asks for a place. Two AI connections with a call after another
    can still occupy `/mcp` for the others, 11 that have a waiting call each can take all first places (one
    address makes at most 10 in a day), and there is no order among connections. The rest of the server keeps
    its connections and its memory for uploads;
  - the text of a tool on `/mcp` has at most 256 KiB. The answer is complete before its first byte is
    sent, and it holds nothing but its text while the client reads. Answers over 64 KiB share 4 MiB, 2 MiB
    of it per AI connection. When that is used up, the answer that has been sent for longest, and for over a
    second, ends; without any the request gets `429`;
  - a snapshot that a tool call makes takes its memory from the 24 MiB for snapshot uploads, three times
    its size, and waits for none. The size of a board is counted before its text is made;
  - `GOMEMLIMIT` in the compose file makes Go collect garbage before the container limit is near.
- **Reason:** rate limits count requests, not what a request holds, or for how long. Any holder of
  a room link could keep enough data in memory to have the container killed, for every room.
  A bound that waits for others would only replace that by a cheaper outage. So reading a room
  never needs memory or a connection that a slow or silent client can hold, whatever the number of
  its addresses; a limit per address alone would not give that. Uploads hold the part that has
  arrived, so without an order among them they would wait for each other until all are refused.
- **Consequences:** the bounds are constants, not settings. A client must follow `lastSeq` and never
  take a short page for the end of the log (all clients so far do). A new handler reads its body
  with `decodeJSON` and does not hold more than about 64 KiB while it writes, or takes a share. A flood that is fast
  enough can still take the server's time; that is left to the reverse proxy.

### D-031 Motion plays after the state change, never before it
- **Date:** 2026-12-23 · **Task:** P2-FIX-49 · **Status:** accepted
- **Decision:** the app keeps its full rebuild (D-027). `ui/motion.ts` reads where the cards and
  columns are before a rebuild and lets the new elements glide from there with the Web Animations
  API. A closed overlay is removed at once; an inert copy fades or slides out for 160 ms. Only
  `transform` and `opacity` move. With "reduce motion", in a hidden tab and in a browser without
  the API, nothing plays. No library is added.
- **Reason:** people asked where a card went after a drop, a sort or a change by someone else.
  Waiting for an exit animation before removing a drawer would put a delay and a new state into
  focus handling, `inert` and every test; a copy needs neither.
- **Consequences:** a rebuild that moves more than 80 cards shows without motion. New overlays
  leave through `leave()`; new enter animations are CSS keyframes in `app.css`.

### D-032 One AI connection for several boards, one code for all boards of a person
- **Date:** 2026-12-23 · **Task:** P3-16 · **Status:** accepted
- **Decision:** a web AI app gets one token (`kan_ai_…`) that opens a sealed list of boards on the
  server, instead of one token per room with the room key in it (`kan_web_…`, retired). A person can
  have one optional personal code that opens a sealed list of all their boards. Both lists use the
  existing blob format with new purposes; every key is derived with HKDF-SHA256 from a random secret.
  Formats, routes and rules: PROTOCOL.md §3.1, §6.4–6.6, §9 and §11.
- **Reason:** a web AI app keeps one address and one token per connector, so a token per room meant one
  connector per board, and every change of boards had to be made in the AI app. With the list on the
  server the person adds and removes boards in Kanished, and the server still stores nothing it can read:
  the AI app holds the only secret that opens the list for a call. A generated code instead of a chosen
  password: 128 random bits need no slow hash and cannot be guessed; 12 check bits find a typing mistake
  before a request is sent. It is an optional, anonymous
  account: no name, email or address is stored.
- **Merge:** two browsers can change the list at the same time, so every value has its own time and the
  merge must not depend on the order. Two rules follow from that alone (PROTOCOL.md §9.4): a removed board
  that was joined or renamed later stays in the list without a link, and the key and unknown fields of a
  board come from the side with the latest time. Dropping the entry, or taking "the larger text" for
  those two, gives another result when three lists are merged in another order.
- **Rejected:** new room tokens with every new AI token (helps only against a thief who has the token
  **and** an old copy of the database); turns between waiting connections (one place per connection is
  enough); deleting unused connections after 7 days (surprises people who connect later).
- **Consequences:** the format is fixed by `testdata/vectors/ai.json`. The routes came
  with P3-17 and `/mcp` with P3-07, the pages with P3-19 to P3-21 and P3-08c. A new secret type implements `LogValue`.

### D-033 `instance.db`: one file beside the rooms, and boards do not depend on it
- **Date:** 2026-12-23 · **Task:** P3-17 · **Status:** accepted
- **Decision:** what belongs to the server and not to one room is in `/data/instance.db`. When the server
  cannot open it (damaged, written by a newer version, or no space to make it), it leaves the file as it
  is, logs an error and starts all the same: only the routes of the sealed records answer `503`. Every
  sealed column stands after a column `pad` of 1 002 zero bytes, which costs about 1 KB per record.
  Expired records are refused at once, but deleted only from one hour after the start on. In that first hour
  the answer for one is `503`, not `404`, a new token of a room ends no web token for its age, and no new
  record takes the place of an expired one (P3-REVIEW).
- **Reason:** one broken file must not take every board offline, and a new empty file in its place would
  tell people that their lists were deleted. `secure_delete` alone does not overwrite every copy that
  SQLite leaves when it moves rows between pages; with `pad` sealed content lies only in pages that are
  zeroed when they are free (CONVENTIONS.md §Gotchas). A machine can start with a wrong clock; a clock
  that is ahead would delete every record for good before the time is set. A browser takes `404` as final: it
  stops using a personal code and takes away the access of an AI app that the server does not find.
- **Consequences:** the operator learns of a broken file from the log and from the `503`; `/healthz` stays
  `200`. A new column with sealed content goes after `pad`. A server that never runs for an hour keeps
  expired records in the file, but opens none of them.

### D-034 `/mcp` keeps nothing, and only the token counts
- **Date:** 2026-12-23 · **Task:** P3-07 · **Status:** accepted
- **Decision:** every request to `/mcp` stands alone: the SDK's handler runs stateless with JSON answers, and
  each request gets its own MCP server (the tool schemas are built once). The SDK gets no logger. Its
  check of the `Host` header for local addresses is off, and `Origin` is not checked. A call that waits for
  a board ends when its client is gone; a call that has opened one runs to its end, for at most 20 s, and for
  5 s when the server stops. A connection that carried a token is closed after its answer.
- **Reason:** a session would hold the list key between calls. The lines of the SDK can repeat what a client
  sent (the id of a message, the reason of a cancelled call) and, after a mistake in the SDK, a whole
  result. The two header checks protect servers that trust everyone who reaches them, or a cookie; here
  a request without the token gets nothing, a browser adds the token by itself for no page, and no answer
  has a CORS header. A refused `Host` would break every reverse proxy on the same machine, a refused
  `Origin` AI apps that send one. A tool that is cut off between two events would leave a card without its
  labels; the time limit is there because others wait for the place, and a call changes at most 50 things, so
  it is met only when something is wrong. `net/http` keeps the buffers of an open connection as they are, with
  the token in them. The reverse proxy keeps the connections of the AI apps, so they lose nothing.
- **Consequences:** the request log is the only trace of a message that the SDK refuses. The MCP
  specification asks servers to check `Origin`; whoever adds a credential that a browser sends by itself has
  to add that check first.

### D-035 Our own QR encoder; qrcode-generator only checks it
- **Date:** 2026-12-24 · **Task:** P3-21 · **Status:** accepted · supersedes D-013
- **Decision:** `web/src/ui/qr-code.ts` makes the QR codes: bytes only, error correction level M, versions 1 to
  20 (40 before P4-FIX-01). `ui/qr.ts` draws them with `createElementNS` as before. `qrcode-generator` 2.0.4 is a dev dependency; the
  tests compare every module with it, for the shortest and the longest text of every version and for 200 random
  texts.
- **Reason:** the library took 8 KB of the 150 KB the web app may have, most of it for things the app does not use:
  other levels and modes, GIF, HTML and ASCII pictures. Our part takes 1.5 KB, and the web app has no runtime
  dependency left. The risk that D-013 names, a wrong encoder, is what the comparison is for.
- **Consequences:** the picture of a link is the same as before. For that the encoder keeps two habits of the
  library: a character is one byte (Latin-1; links are ASCII), and the points that choose the mask differ a little
  from the standard, which changes the picture but not whether it can be read. A text of more than 666 characters
  throws an error; the longest link of a server with the longest possible name has less than 450.

### D-036 One sign-in per AI connection, and its tokens are kept by the app only
- **Date:** 2026-12-24 · **Task:** P3-08b · **Status:** accepted
- **Decision:** an AI connection has at most one sign-in. `instance.db` holds a random key and a step number for
  it, nothing else. The access and refresh tokens are sealed with that key and hold the wrap key `W`, their step
  and an expiry or the hash of the client id (PROTOCOL.md §3.1, §12). A refresh gives the next step, but the
  same one again when that was given out for the first time less than 10 minutes ago. A token of the step before
  the newest one works for 10 minutes after the newest was first used; an older one ends the sign-in.
  `invalid_grant` is only a definite answer, every problem of the server is `503`. When the disk has no space to
  upgrade `instance.db`, the server uses the old file as it is.
- **Reason:** apps refresh in several places at once and answers get lost, and the MCP documents do not say how
  a client copes. Pairs of one step are equal, so neither case needs a rule, nothing is ever pushed out by a
  limit, and an old copy is recognised however old it is. Three servers of one app that refresh within a second
  would be two steps apart if every refresh went a step further, and the slowest would end a healthy sign-in. A
  normal refresh writes nothing. What a person does to the connection ends the sign-in without code of its own,
  because `W` no longer opens the list. The call token itself in a token would go on working after the sign-in
  ended; `W` alone opens nothing. An app throws its sign-in away at `invalid_grant`, so a full disk or a clock
  that is wrong at the start must not give that answer. An upgrade that fails must not take the lists of all
  people offline.
- **Rejected:** a table of token hashes with parents and a limit (lost answers and parallel refreshes leave
  siblings that need rules, and a limit can delete the pair that is in use); the call token as the access token
  (it never expires, and it could be ended only together with the connection); counting the 10 minutes for the
  next step from the first use of a step (a pair that lay unused, or a restart, would leave a spent token as
  good as the newest one, and a thief who has it would not be found).
- **Consequences:** two copies of the file show how often a sign-in was renewed in between, and a restored
  backup can bring an ended one back. A stolen refresh token that is used within the 10 minutes is not noticed,
  nor one that the app spent in a quick row of refreshes, until the next step is used. An app whose parts do not
  share the newest pair can lose its sign-in, although nobody copied anything. Tokens are 132 and 164 characters
  long. A version of Kanished before this one refuses the upgraded `instance.db` and leaves it as it is.

### D-037 One short lock for everything a browser keeps
- **Date:** 2026-12-25 · **Task:** P3-REVIEW · **Status:** accepted
- **Decision:** a browser changes the rooms, the personal code and the AI apps in localStorage only under one short
  Web Lock, `kanished.storage` (`inStorage` in `web/src/device/run.ts`). It is always the innermost lock, and nothing
  waits inside it. When a browser does not give it within 5 seconds, the change is written without it.
- **Reason:** a tab reads localStorage from a copy that can be some milliseconds old. Several links that were opened
  at the same moment lost a board, and its key had left the address already. The two longer locks do not help: they are
  held during requests, and a sync and an operation on an AI app hold different ones.
- **Rejected:** one lock for each of the three (a change of a room writes its note for the list too, so the order of
  the locks would matter); IndexedDB (every read of a room would have to wait); writing without the lock and checking
  under it later (two tabs still lost a board).
- **Consequences:** saving a room answers with a promise. A function that changes one of the three and returns no
  promise is called only inside `inStorage`; the tests of `web/src/device/` fail when one is not.

### D-038 The browser's Back button closes what is on top
- **Date:** 2026-12-25 · **Task:** P3-FIX-12 · **Status:** accepted
- **Decision:** every open layer (drawer, dialog, menu) has an entry of its own in the history of the browser, on every
  page but the sign-in of an AI app, and in every layout. The entry is that of the page again with one number, how many
  layers are open. `web/src/ui/layers.ts` is the only file that makes these entries: `openDrawer`, `openDialog` and
  `watchMenu` tell it when a layer opens and closes, and it counts one task later. Back leaves the entry, and the layer
  closes with its own close, as with Escape. A layer that closes any other way leaves an entry behind, and the page steps
  back out of it at once. A new board gets an entry after the start page; before, it took the place of it.
- **Reason:** people press Back on a phone to close a card, and it left the board, or Kanished. One rule for the desktop
  too: a layer covers the board there as well, and a rule for one width would have to follow every turn of a phone.
- **Rejected:** one entry for all layers, made again after each Back (Chrome skips an entry that a page adds without a
  press, and then every entry of the app: the second Back left Kanished); to leave the entry of a closed layer and skip
  it at the next Back (on a board that was opened from a messenger, where nothing is before it, Back would do nothing
  once); `CloseWatcher` (Chrome only, and not for the Back button of the desktop).
- **Consequences:** a step back takes the browser a moment, so what changes the address goes through `onPage` or
  `leavePage`. Opening a layer ends the way Forward, as every new page does. While the address shows a key (this browser
  keeps no rooms, or it is not sure yet which link works) no entry is made, so that no second one holds the key, and Back
  leaves the board as before; the open layers get their entries when the key is gone. A question that Back itself brings
  up gets its entry with the next press, so a second Back without any press leaves the page. The sign-in
  page makes none: after "Connect" nothing of it may stay in the history.

### D-039 Nothing is deleted for its age while the clock is in doubt
- **Date:** 2026-12-26 · **Task:** P4-01 · **Status:** accepted
- **Decision:** what D-033 says for the first hour after the start holds for expired rooms too, and for an hour after
  every step of the clock while the server runs. The server compares the clock with the time that passed (Go's
  monotonic reading) every minute, right before each deletion of a room, and before a request that could end something
  for its age; a difference of more than a minute is a step (`internal/server/clock.go`). The look at a room's times and
  its deletion are one step (`Store.DeleteRoomIf`): no request can use the room in between, and one that is in use waits
  for the next sweep. A room that is not open is read with a read-only connection of its own (`Store.RoomTimer`), never
  through the open rooms. The last activity of a room never goes back, and what cannot be written of it, on a full disk,
  stays in memory until it can.
- **Reason:** a room is deleted for good. A clock that is far ahead for a minute would delete every board on the server.
  Opening a room the normal way can migrate its file and takes the place of a room that is in use; with 500 rooms every
  sweep would close all others. SQLite can read a closed room without making a file beside it only when it takes the file
  as unchangeable, so a room with a `-wal` file, which a killed server leaves, is read the normal way, read-only.
- **Rejected:** a list of the expiry times in one more file (it can differ from the rooms); a setting for the hour (nobody
  would know when to change it); to ask a time server (Kanished makes no outgoing connections).
- **Consequences:** a server that never runs for an hour without a restart or a sleep deletes nothing. A clock that is wrong
  for longer than an hour is believed. The server cannot tell a clock that was ahead before from one that is behind now,
  and to take the smaller time could delete a board in use, so a wrong clock has two effects. Use while it is far behind
  counts late or not at all: once it is set right, a room that was made or used only then counts as unused for that whole
  time, and is deleted an hour later when it is over its limit and nobody opens it before. And a room that was used while
  the clock was far ahead lives until its limit after that time, or until its owner burns it. Activity on a full disk is
  lost when the server ends before there is space again.

### D-040 Hardening limits
- **Date:** 2026-12-26 · **Task:** P5-02a · **Status:** accepted
- **Decision:**
  - request headers: at most 16 KiB (`maxHeaderBytes`; `net/http` adds 4 KiB before it answers `431`), and they have 5 s
    to arrive (`Server.httpServer`);
  - open streams: the numbers of D-030 stay, 350 on a server, 150 per client address, 200 per credential of a room. When a
    stream is refused, the log says which limit it was, at most once an hour for each, without an address or a room. For
    the limit per address it always names `KANISHED_TRUSTED_PROXIES`: also behind a known proxy the address can be that of
    another one in front of it;
  - `Strict-Transport-Security: max-age=31536000` only when a trusted proxy sends one `X-Forwarded-Proto: https`, without
    `includeSubDomains` and `preload`;
  - compressed request bodies are refused, not unpacked;
  - a path with `.` or `..` as a segment is `404`; the mux of Go would redirect to the cleaned path;
  - a known path with another method is `405` with `Allow`.
- **Reason:** a team behind one office address, and everybody behind a proxy that the server does not know, share one
  client address. With 50 streams per address the 51st open board would get no live changes, so 150. A page that is
  refused waits as long as `Retry-After` says and longer after every further refusal, up to 30 s, so it recovers by itself
  when a place gets free; the operator would never learn why without the line in the log. The header for https binds a
  browser for a year to what the operator set up, so it must not come from a header that anybody can send, and it must
  not speak for the names below this one.
- **Rejected:** a limit of streams per room (one per credential does the same and keeps a view link from taking the places
  of the owner).
- **Consequences:** an operator who goes back from https to http has to clear this in the browsers, or wait a year. The
  header has no port: a browser that opened Kanished once asks every port of this host name for https, and a service on
  plain http under the same name (`http://home.example:3000`) does not open in it any more. Kanished needs a host name of
  its own next to such services (README).

### D-041 Release workflow: pinned actions, nothing public before everything is built
- **Date:** 2026-12-26 · **Task:** P5-05 · **Status:** accepted
- **Decision:** `.github/workflows/release.yml` uses the actions of D-008 for checkout, Go, Node and uploads, and
  `actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2`,
  `docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1`,
  `docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0`,
  `docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0`. All are pinned to full commit SHAs.
  The GitHub release is made with `gh`, which the runner has. The only secret is `GITHUB_TOKEN`; the job that pushes
  the image can write packages, the job that makes the release can write contents, the last job can write both to move
  `latest`, and no other job can write anything. The image job waits for all six binaries. A release needs a commit of
  `main` and a version without a published release; this is checked at the start and again right before the push
  (`scripts/release-guard.sh`). `latest` moves in a job of its own after the GitHub release exists, to the highest full
  release published at that moment, whichever release the run is for (`scripts/release-latest.sh`).
  The Dockerfile compiles for other platforms on the build machine's own platform.
- **Reason:** a moved action tag must not be able to publish something else under our name. `check.sh` compiles for one
  platform only, so without the wait a version that does not build for Windows would have a public image and no release.
  "Run the failed jobs again" keeps the answers of the earlier jobs, so an answer from the start of a run could move
  `latest` back to an old version days later. Go without CGO compiles for every platform, and emulating arm64 takes
  many times longer.
- **Rejected:** a third-party release action (`gh` does the same); attestations (`provenance`), which add entries of the
  platform "unknown" to the list of platforms on ghcr.io.
- **Consequences:** a new version of an action is a change of this entry and of the workflow. Building the image needs
  BuildKit, the default of Docker since version 23.

### D-042 One generated file with the licences of others
- **Date:** 2026-12-26 · **Task:** P5-FIX-01 · **Status:** accepted
- **Decision:** `THIRD-PARTY-NOTICES` in the repository has the licence texts of everything in the program, for all
  platforms of the release together. `TestThirdPartyNotices` makes the text from the packages that `go list` names and
  from the sources on the disk, and compares it with the file; with `-update` it writes the file. It takes the licence
  files of each module, from the folders of the packages in use up to the root of the module, and the notices that stand
  only in a source file: for Go all of them, for a module each full licence text in a file that has functions. Equal
  texts are there once. The test also fails when the Dockerfile has another Go version than `go.mod`, and
  `web/build.mjs` fails when a file from outside `web/src` is in the web app. A module without a licence file is an
  error. The file and `LICENSE` are in the image and on the releases page, and `kanished licenses` prints both.
- **Reason:** MIT, BSD-3-Clause and Apache-2.0 ask that their text goes along with the program. One test that makes and
  checks the file cannot forget a module, a version or a platform, and runs with all other tests. The command costs
  about 150 KB, 1% of the program: people pass on the program alone, and then the texts are still there.
- **Rejected:** a tool such as go-licenses (a new dependency that knows neither the notices inside the sources of Go nor
  the certificate list); making the file during the build (nobody would see that a licence changed); leaving out the
  parts of the module files that speak of tests and tools (each would need a new decision with every new version).
- **Consequences:** a new version of Go or of a module changes the file. The sources of `modernc.org/libc` also have code
  of others that its own list does not name: 128-bit numbers (Luke Champine), `strtol` for Windows (University of
  California) and `crypt` for Linux (Poul-Henning Kamp). The linker leaves this code out today. Its notices are in the
  file all the same, because a later SQLite could use it. The sources of `modernc.org` also have comments of system
  headers from Apple, GNU and others. The file does not repeat them: only constants and types come from there, no code.

### D-043 axe-core for accessibility checks
- **Date:** 2026-12-26 · **Task:** P5-06 · **Status:** accepted
- **Decision:** `web/e2e/a11y.spec.ts` runs `axe-core` through `@axe-core/playwright` 4.14.1 (exact version, dev
  dependency) on the pages and on the panels, menus and dialogs of normal use: the rules for WCAG 2.2 A and AA, light
  and dark, 1280 x 800 and 360 x 740. No rule is switched off, and a finding of any impact fails the test. A contrast that
  axe does not decide fails too. axe cannot judge a control that lies partly under a bar which stays in view; the test
  checks such a control again in the middle of the panel. Text beside a decoration of CSS (the corner of a card) is
  measured against the ground of its element, without the decoration.
- **Reason:** the unit tests know the colour tokens and the names, but not what a real page makes of them: a colour with
  an opacity, a button of 20 px, a name that does not contain the words on the button. The package comes from the makers
  of axe-core and brings nothing but it. Both have the licence MPL-2.0, which asks for nothing here: we do not change them
  and ship nothing of them.
- **Rejected:** Lighthouse (much larger, and it uses axe-core for this too); own checks (a second list of rules to keep).
- **Consequences:** axe makes the Firefox of Playwright crash, so `npm run e2e:browsers` runs it in WebKit only. It finds
  only a part of the problems. The order of the focus, a focus that a bar covers and the keys
  are the matter of `keyboard.spec.ts`, a real screen reader that of a person. Rare questions are not checked, for example
  the one about a text that somebody else changed meanwhile; they come from the same `askDialog` as the others.

### D-044 A mark in IndexedDB says whether a tab sees the last change
- **Date:** 2026-12-26 · **Task:** P5-REVIEW · **Status:** accepted
- **Decision:** `inStorage` (D-037) keeps its lock, and before the change it asks a small IndexedDB database,
  `kanished.mark`, for the random id of the last change. It waits until localStorage, as this tab reads it, has the
  same id under the key `kanished.mark`. Then it stores a new id in the database, makes the change, and writes the new
  id into localStorage as the last thing. The wait for the id ends after 1 second. The database is opened before the
  lock is taken: when it does not answer, all tabs wait their 3 seconds at the same time, and each still gets the lock
  after it. A page that waited in vain does not ask the database again before the late answer comes.
- **Reason:** the lock alone did not keep the changes. A write to localStorage and the end of a lock reach the
  next tab in different ways, and the lock can be there first. Of five boards that were opened at the same moment
  Firefox kept one. Of 500 changes in five tabs, Firefox lost 31 and Safari's engine 43, for good. Chromium lost none,
  but no standard promises that. IndexedDB transactions have one order in all tabs, so they can say what is missing.
- **Rejected:** keeping the lock for one more task (enough in Firefox; Safari's engine still lost 82 of 300); a timer
  (guesses, and a tab in the background gets one only every second); the names of locks as the mark (they are gone
  when the tab that wrote is closed); BroadcastChannel (in no order with localStorage); one key for each board (two
  tabs still undo each other's change to the same board, and to the code and the AI apps); everything in IndexedDB
  (every read of a room would have to wait).
- **Consequences:** a change takes some 5 to 25 milliseconds more. The mark is new with every change and says nothing
  about it. When a tab is closed between its mark and its change, the next change waits 1 second, once. A browser
  whose IndexedDB is missing or does not answer, or whose localStorage has no space for the mark, saves as before, with
  the lock alone: enough in Chromium, while Firefox and Safari can then still lose a change that two tabs make at the
  same moment. The space for the mark is taken before its id is in the database, so that no change waits for a mark
  that cannot come.

## Workflow

### D-010 One worktree per task, autonomous merge
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** each task runs in its own worktree with one commit. The agent reviews its own diff,
  merges when `scripts/verify.sh` passes and all acceptance criteria are met, ticks PROGRESS, and
  continues with the next task until the phase's owner test.
- **Reason:** the owner wants the agent to work without hand-offs. `verify.sh`, the `pre-merge`
  hook and the owner's milestone test keep `main` safe.

### D-011 Planning and agent files are private
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** `planning/` is its own private git repo inside the main checkout; agent files
  (`AGENTS.md`, `CLAUDE.md`, `.agents/`, `.vibe/`) are gitignored copies of originals kept there.
- **Reason:** the public repo shows only the product: code, docs, README, changelog.

### D-012 No AI attribution
- **Date:** 2026-11-27 · **Task:** prep · **Status:** accepted
- **Decision:** the owner is the only author of every commit, tag and release; the `commit-msg`
  hook refuses attribution lines, and tools that add them by default are set not to.
- **Reason:** owner's rule.
