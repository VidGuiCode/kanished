# Security model

This page is for people who run a Kanished server and for people who use one. It says what the server and its operator
can see, what they cannot, and where the protection ends. The exact formats are in [PROTOCOL.md](PROTOCOL.md).

In short: the browser encrypts a board before anything is sent, with a key that stands in the link after the `#`.
Browsers do not send that part to the server. The server stores and passes on data that it cannot read. The one
exception is a board that its owner opens to [a web AI app](#the-web-connector-exception).

## What the server stores

Everything is in the data folder (`/data` in the container). It holds no accounts, emails or addresses, and no name that
can be read.

**One file per room**, `rooms/<room id>.db`:

- the changes to the board and up to 3 snapshots of it, encrypted with AES-256-GCM. Each change has a number, the time,
  and which link or token wrote it (`link:edit`, for example), not which person;
- the SHA-256 hashes of the secrets of the links and API tokens, never the secrets;
- for each API token: kind, rights, when it was made and last used, the kind of link that made it, and its name,
  encrypted. When a token is revoked, its name is deleted. The rest of its entry stays until 200 other tokens were
  revoked after it, so that the same token cannot come back;
- how often the view link and the join link were replaced;
- when the room was made and last used, its time limit, and since when it was open to a web AI app.

**One file for the server**, `instance.db`:

- for each AI connection: a random id, hashes of its secrets, the day of its last change and last use, and the list of
  its boards with their keys, encrypted. When the AI app signed in, also a sign-in key and a counter. That key opens
  nothing without a token that only the AI app has;
- for each personal code: a hash made from the code, the day of its last use, and the list of the person's boards,
  encrypted. The browser does not send the code itself;
- the hashes of personal codes that were replaced or deleted, for up to a year.

The file does not say which boards belong to an AI connection or to a person. The server keeps no list of AI apps that
register to sign in.

## What the operator can see

- That a room exists, its id, how large it is, how long its owner lets it live, and how many changes it has.
- When each change was made, with which link or token, and how large it is. The size tells roughly how long a text is.
- Who is connected: open live connections and the requests of each room as they arrive.
- **Addresses.** Kanished needs the address of a visitor for its limits. It keeps addresses in memory only, until a
  restart at the latest, and writes none into the data folder. Its request log has the method, the path with the room id,
  the status and the duration, but no address. Two exceptions: a warning about `X-Forwarded-For`, at most once an hour,
  names the address that a request came from (normally your proxy), and with `KANISHED_LOG_LEVEL=debug` lines about
  broken connections can name one. **Your reverse proxy usually logs every address with the path**, so it can show who
  opened which room. How long you keep those logs is up to you.
- Which AI app signs in: the address of the sign-in page (`/oauth/authorize?…`) holds the app's name and return address.
  Kanished writes them neither into its log nor to disk, but a proxy that logs whole addresses does.
- **One board of each new personal list and AI connection.** When somebody makes one, the browser names a board and
  sends the secret of its link, as proof that the person uses this server. So at that moment the server sees that the
  two belong together. It does not write that down. In memory it only counts, for a day, how many were made with each
  board.
- Which rooms, personal lists and AI connections are used from the same address at the same time. The files do not
  connect them, but somebody who watches the server can guess which other boards belong to a list or a connection. The
  same goes for a board that [moves to a fresh room](#links-are-the-credentials): one room is filled and another one is
  deleted right after. For an AI connection a changed server needs no guess: every call of the app
  [opens the list of its boards](#the-web-connector-exception).
- The secret of a link or a local API token, while a request is answered: it comes in a header with each request, and the
  server compares its hash. It gives access to the room on the server, but it does not decrypt anything.

The optional metrics (`KANISHED_METRICS_ADDR`) are counters for the whole server. They hold no room, address or content.

**The operator can disturb what they cannot read.** They can delete a room, hold changes back, put an older copy in
place, send old encrypted changes again, or name another link as the writer of a change. They cannot write new text into
a board without its key.

## What the operator cannot see

Room names, columns, cards, comments, checklists, links on cards, labels, dates, display names (also of the people who are
online), names of API tokens, room keys, personal codes, and the boards in a personal list, except the one that is named
when the list is made.

- **Exports** are made in the browser and saved on that device. They are not sent to the server. The files are **not
  encrypted**.
- **You cannot check what people store on your server.** When somebody reports a room, you can delete it: stop the
  server, delete the files in `rooms/` that begin with the room id (in a link it stands after `/r/`), start it again.

One way a key or a personal code can still reach the server: some programs change the `#` of a link to `%23`, and then
everything after it is sent as part of the path. The QR code of a personal code is such a link too. Kanished cuts the
secret part out of its own log. The log of your proxy can hold it.

## The web connector exception

An AI app on the web, such as claude.ai, cannot decrypt a board by itself. So the owner of a board can open it to an
**AI connection**. For every call of the app the server then

1. opens the connection's list with the token that the app sent. The list has the keys of **all** boards of this
   connection;
2. decrypts the one board that the call is about, in memory;
3. answers, and drops the token, the list, the keys and the board. Nothing of it is written to disk or into a log. What
   the app changed on the board is stored encrypted, like every other change.

When an app signs in, the key that opens its list also stays in memory for up to 60 seconds until the app has fetched
its tokens.

What this means:

- The unchanged server keeps nothing. **A changed server could keep the token and the keys.** From then on its operator
  could read the boards of that connection and write changes into them in anybody's name, also after the app is
  disconnected.
- Only an owner link can open a board to a web AI app. While one is open to it, the board shows "AI connector active",
  and afterwards "AI connector was used since …". A changed server could leave
  that out.
- When the app is disconnected, or one board is closed for it, the server refuses its next call. A connection that nobody
  uses for 90 days ends by itself. To be safe from a key that somebody kept, move the board to a fresh room.
- The company behind the AI app gets the text that the app reads.

**The local bridge** (`kanished mcp` with a `kan_local_…` token) decrypts on your own computer, and the server never gets
the key. The AI program there still passes on what it reads to the model it uses.

## Trusting the web app code

The page that encrypts your board comes from the server. An operator who changes the server, or somebody who breaks into
it, could send a page that gives the keys away. The same is true for whoever ends the HTTPS connection in front of it,
such as a CDN. Every web app with end-to-end encryption has this limit.

- The security headers stop code from other websites. They do not help against a changed server.
- The bridge does not use code from the server.
- If you do not want to trust an operator, run Kanished yourself.

## Links are the credentials

There are no accounts. **Whoever has a link has its rights**: view, edit (the join link) or owner, which can also
delete the room.

- All three links hold the same room key. The view link is read-only because the server refuses its changes, not because
  of the encryption.
- The owner can replace the view link and the join link in **Share**. The old one stops at once. Whoever had it still
  knows the room key: it opens nothing on the server any more, but it does open a copy of the server's files.
- The owner link cannot be replaced. When somebody else may have it, or to lock out everybody who knows the key, use
  **Move to a fresh room…**: a new room with a new key and new links, and the old one is deleted. Links, API tokens and
  AI apps have to be given out again.
- **A lost link cannot be restored** by the operator. The owner link shows the other links again, and a personal code
  opens all boards of its list.
- **A personal code is as strong as all your links together.** Whoever has it can open every board in the list, and
  nobody can restore a lost one. A new code stops the old one, but not the links that somebody already took from the
  list. In that case make the new code first, then move the boards to fresh rooms.
- **The browser remembers** links, keys, the personal code, the secrets of your AI connections (not the tokens that the AI apps
  got), your name on each board and the names of the boards without encryption, so that you get back in. It does not store
  the cards. Whoever can use your browser profile can open your boards.

## Editors are trusted

Kanished does not protect the members of a board from each other.

- The browser itself writes who made a change (`by`), inside the encrypted part, where the server cannot check it. The
  rule that only the author edits a comment relies on it. Somebody with an edit link and a changed program can write in
  the name of another person.
- The server notes for each change which link or token sent it, and a sender cannot forge that. So a change to a card in
  the name of an AI agent counts only when it came with the token of that agent.
- Somebody with an edit link could also store a false snapshot, a copy of the board with anything in it. People who open
  the board later load it.
- An edit link can also delete cards, make local API tokens, end every API token, and pass on the room key.

Give the join link only to people you trust to edit, and the view link to everybody else.

## Agents read untrusted text

Titles, descriptions, comments and checklists are written by everybody with an edit link. Tools such as `get_card` and
`next_task` give this text to an AI agent. A card can hold text that tries to make the agent do something else (prompt
injection). Kanished tells the agent to take board text as data and not as instructions, but **no server can guarantee
that an agent does so**.

- Give an agent only the rights it needs: a read token, where that is enough.
- An agent that reads one board and may edit another can be led to copy from one to the other. Give boards that have to
  stay apart to different agents.
- The tools of an agent cannot burn a room or manage tokens, and `delete_card` only archives the card.
- Look at what an agent did: its changes stand in the history of the card under its own name.

## Deletion

- **Burn** (owner), **the timer** and the end of a move all delete the file of the room with the files that SQLite keeps
  beside it. All links and tokens of the room stop working at that moment. The server keeps no copy.
- The timer deletes a room after 30 days without use (the owner can choose 7, 30, 90 or 180 days), and a room that was
  never really used after 24 hours. In the first hour after a start, and for an hour after the clock was set, nothing is
  deleted for its age.
- **A personal list** that no browser uses for a year is deleted, and its code then opens nothing. The boards themselves
  stay for as long as their own timers let them. So keep the owner link of a board that matters in a second place too.
- When a file cannot be deleted, the room is gone for everybody at once, and the server tries again every minute. If that
  never works, the room is there again after the next start.
- **Not deleted:** your backups and the data that a restore put aside, which still hold the encrypted room; exports and copies
  that people made; and the room id in the logs. The file is deleted, not overwritten, so its encrypted data can stay on the disk for a while.
- **Deleting a card** takes it off the board. The encrypted changes about it stay in the room's file until the server
  clears old changes: after some 2,000 further changes, and after a week at the earliest. Until then whoever has a link
  of the room could still read them.
- **Restoring a backup** brings back links, tokens, AI connections and personal codes that were ended since. What people
  have to do then is in [DESIGN.md](DESIGN.md#timer--persistence).

## Abuse limits

Limits per minute or per day are counted in memory and start again when the server restarts. "Address" is one IPv4
address or one IPv6 /64 network. **Behind a proxy set `KANISHED_TRUSTED_PROXIES`**, or all visitors share the limits of
one address.

**Settings**

| Setting | Default | What it stops |
|---|---|---|
| `KANISHED_MAX_ROOMS` | 500 | a server full of rooms |
| `KANISHED_ROOMS_PER_IP_PER_DAY` | 10 | one address that makes room after room |
| `KANISHED_UNUSED_ROOM_TTL` | 24h | rooms that nobody uses |
| `KANISHED_MAX_ROOM_SIZE` | 50MB, at least 128KB | one room that fills the disk |
| `KANISHED_MAX_TOTAL_STORAGE` | 5GB, at least 8MB | all rooms together filling the disk. Requests at the same time can pass it by one of them at most |
| `KANISHED_MAX_TOKENS_PER_ROOM` | 20 | piles of API tokens |
| `KANISHED_MAX_RECORDS` | 1000 | AI connections and personal lists, 1000 of each |
| `KANISHED_MAX_CARDS_PER_ROOM` | 1000 | very large boards; only the app and the AI tools can check this |
| `KANISHED_MAX_COLUMNS_PER_BOARD` | 20, at least 3 | the same |
| `KANISHED_RATE_LIMIT` | 60/min per address | new rooms, AI connections and personal lists, wrong links and tokens, the sign-in page for AI apps |
| `KANISHED_RATE_LIMIT_LINK` | 600/min per link and room, at least 5 requests | floods through one link |
| `KANISHED_RATE_LIMIT_ADDRESS` | 600/min per address, at least 5 requests | floods from one network |
| `KANISHED_RATE_LIMIT_PRESENCE` | 120/min per link and room | floods of "who is online" |
| `KANISHED_RATE_LIMIT_TOKEN` | 300/min per API token or AI connection | AI agents that run wild |
| `KANISHED_CREATE_PASSWORD` | off | strangers who make rooms at all |

**Fixed limits**

| What | Limit |
|---|---|
| Open live connections | 350 on the server, 150 per address, 200 per link or token of a room |
| Network connections | 450, of which 150 may stall in the middle of a request |
| Request headers | 16 KiB, within 5 seconds |
| A whole request | within 30 seconds |
| Request bodies | 128 KiB; a batch of changes 4 MiB, a snapshot 8 MiB, others have their own limit (see H4 below) |
| Reading an answer | 30 seconds for each 32 KiB |
| New AI connections, new personal lists | of each kind 10 a day per address and 5 a day per board; lists made with a view link count on their own |
| New codes for a personal list | 20 a day per address |
| Boards decrypted for web AI apps at the same time | 2 on the server, 1 per connection, about 20 seconds per call |
| One call of a web AI app | at most 50 changes and 256 KiB of answer |

These limits keep one person or one program from taking the server away from others. They do not stop an attack from many
addresses at once, or one that fills the line. That is the job of your reverse proxy or your provider.

## Hardening checklist

Checked on 2026-12-26. The tests are in `internal/server` unless a file is named, and run with every check of the code
(`scripts/check.sh`).

| # | What was checked | Result | Test |
|---|---|---|---|
| H1 | Security headers | On every answer: a strict content security policy, no framing, no referrer. The page where AI apps sign in may be opened as a pop-up. Requests that Go's HTTP library cannot read get its own plain 400 or 431 | `TestSecurityHeadersEverywhere`, `TestOAuthAnswerHeaders` |
| H2 | HTTPS only (HSTS) | One year, sent only when a trusted proxy says that the visitor came over https. It counts for every port of the host name, so give Kanished a name of its own | `TestHSTSOnlyViaTrustedHTTPSProxy` |
| H3 | Caching | `no-store` for the API, `/mcp` and the sign-in. Files of the web app and live connections `no-cache`, the public addresses for the sign-in 5 minutes | `TestNoStoreOnAPI`, `TestOAuthMetadata`, `TestStreamHeaders` |
| H4 | Size of bodies | 128 KiB; batch 4 MiB, snapshot 8 MiB, presence 2 KiB, API tokens 8 KiB, AI connections 64 KiB, personal lists 256 KiB, sign-in 16 KiB, `/mcp` 256 KiB. More is refused | `TestBodyLimits`, `TestRegisterValidation`, `TestTokenRequestForm`, `TestMCPBodies` |
| H5 | Size of headers | 16 KiB, with 4 KiB that Go adds | `TestRequestHeaderLimit` |
| H6 | Slow requests | Headers have 5 seconds, the whole request 30. Late uploads give way when memory is short | `TestSlowHeaderCut`, `TestStalledConnectionsMakeRoom`, `TestLateUploadEnds` |
| H7 | Slow readers | Every write has 30 seconds per 32 KiB | `TestStalledResponseEnds`, `TestStreamStalledClientEnds`, `TestMCPSlowReader` |
| H8 | Long live connections | Not cut by the limit for slow requests | `TestStreamSurvivesReadTimeout` |
| H9 | Number of live connections | 350, 150 per address, 200 per link or token of a room. Then `429`, one log line an hour without address or room, and the page tries again by itself | `TestStreamLimits`, `TestStreamLimitsRelease`, `TestStreamLimitNumbers`, `TestStreamRefusedLog`, `TestStreamRefusedLogEach`, `web/src/sync/stream.test.ts` |
| H10 | Malformed ids | 404. A room id is checked before it becomes part of a file name | `TestRoomIDValidation`, `TestTokenIDValidation` |
| H11 | Paths with `..` | 404. Only files that were built into the program can be reached | `TestStaticPathTraversal` |
| H12 | Comparing secrets | Link and token hashes, the password for new rooms and the sign-in check compare in constant time. Personal codes and tokens of AI connections are looked up by the hash of a long random secret | `TestCheckCreatePassword`, `TestTokenExchange`, and by reading |
| H13 | Strict JSON | Unknown fields, and anything after the JSON value, are refused. Exceptions that their standards ask for: registration and sign-in ignore unknown fields. The MCP library reads `/mcp` | `TestStrictJSON`, `TestDataAfterBodyMemory` |
| H14 | Error messages | An error inside the server names no file, table or value | `TestErrorBodiesGeneric`, `TestPanicBecomes500AndServerKeepsServing` |
| H15 | Logs | No key, secret, API token, display name or content | `TestLogsCarryNoSecrets`, `TestNoSecretsInLogs`, `TestMCPNoSecretsInLogs`, `TestRequestLogPath`, `internal/e2e` `TestNoPlaintextAndNoSecrets` |
| H16 | Compressed bodies | Refused, never unpacked | `TestCompressedBodyRefused` |
| H17 | AI apps that register | At most 5 return addresses with 2 000 characters together, https or an app on the person's own device. The server stores nothing | `TestOAuthRegisterCaps`, `TestRegisterRateLimited`, `TestRegisterStoresNothing` |
| H18 | Methods | 405 for a method that an address does not take. No answer allows other websites to read it (CORS) | `TestMethodNotAllowed`, `TestMCPMethods`, `TestOAuthOtherAddresses`, `TestStreamHead` |
| H19 | Connections to the outside | The server makes none. Only the bridge, the load test and the health check of the container connect to a server | `scripts/check.sh` "rules" |
| H20 | Container | Nothing in the image but the program, the licence texts, the list of certificate authorities and an empty data folder: no shell. No root, read-only, no extra rights. Checked in the files, not in a running container | `TestDeploymentFiles` in `internal/config` |
| H21 | Dependencies | All licences in the program fit MIT, and the web app has no dependencies: [list](#dependencies) | govulncheck in `scripts/check.sh` |
| H22 | Random numbers | Only from the system's secure source, in Go and in the browser. The load test is the one exception | `scripts/check.sh` "rules" |
| H23 | Text that becomes code | The web app never builds a page from text (`innerHTML` and the like) | `scripts/check.sh` "rules", ESLint |
| H24 | What `/mcp` keeps | Nothing between two calls. Exception: up to 60 seconds during a sign-in, see [above](#the-web-connector-exception) | `TestMCPNothingKept`, `TestCallWiped`, `TestServerHoldsNoRoomSecrets`, `TestCodesAreWiped` |

## Dependencies

Reviewed on 2026-12-26 from the licence files of the modules. `scripts/check.sh` looks for known vulnerabilities with
govulncheck and stops when the program uses code with one.

**In the `kanished` program** (`go version -m kanished` lists them for a program you have):

| Module | Version | Licence |
|---|---|---|
| Go, runtime and standard library | 1.27.5 | BSD-3-Clause |
| `github.com/modelcontextprotocol/go-sdk` | v1.9.1 | Apache-2.0, older parts MIT |
| `github.com/google/jsonschema-go` | v0.4.3 | MIT |
| `github.com/segmentio/encoding` | v0.5.4 | MIT |
| `github.com/segmentio/asm` | v1.1.3 | MIT |
| `github.com/yosida95/uritemplate/v3` | v3.0.2 | BSD-3-Clause |
| `golang.org/x/oauth2` | v0.35.0 | BSD-3-Clause |
| `golang.org/x/sync` | v0.24.0 | BSD-3-Clause |
| `golang.org/x/sys` | v0.49.0 | BSD-3-Clause |
| `golang.org/x/time` | v0.15.0 | BSD-3-Clause |
| `modernc.org/sqlite` | v1.63.0 | BSD-3-Clause; SQLite itself is in the public domain |
| `modernc.org/libc` | v1.80.1 | BSD-3-Clause, with parts under MIT (musl and others) |
| `modernc.org/mathutil` | v1.7.1 | BSD-3-Clause |
| `modernc.org/memory` | v1.12.1 | BSD-3-Clause |
| `github.com/remyoudompheng/bigfft` | v0.0.0-20230129092748-24d4a6f8daec | BSD-3-Clause |
| `github.com/dustin/go-humanize` | v1.1.0 | MIT |
| `github.com/google/uuid` (Linux and macOS) | v1.6.0 | BSD-3-Clause |
| `github.com/mattn/go-isatty` (macOS and Windows) | v0.0.24 | MIT |
| `github.com/ncruces/go-strftime` (macOS and Windows) | v1.1.0 | MIT |

All of these licences fit the MIT licence of Kanished. Their texts are in
[THIRD-PARTY-NOTICES](../THIRD-PARTY-NOTICES), in the image, on the releases page and in the output of
`kanished licenses`. The image also has the list of certificate authorities from Alpine Linux, under MPL-2.0.
`go list -m all` names 17 more modules. Other modules mention them, but no code of them is in the program or its tests.

**The web app** has no dependencies: everything in it is code of this repository. These npm packages only build and test
it, and nothing of them is in the program:

| Package | Version | Licence |
|---|---|---|
| `esbuild` | 0.28.2 | MIT |
| `typescript` | 6.0.3 | Apache-2.0 |
| `eslint`, `@eslint/js` | 10.15.0, 10.0.1 | MIT |
| `typescript-eslint` | 8.74.0 | MIT |
| `vitest`, `@vitest/coverage-v8` | 5.1.2 | MIT |
| `jsdom` | 29.0.0 | MIT |
| `@playwright/test` | 1.65.1 | Apache-2.0 |
| `@axe-core/playwright` | 4.14.1 | MPL-2.0 |
| `qrcode-generator` | 2.0.4 | MIT |

The packages that these bring along have the licences MIT, MIT-0, Apache-2.0, BSD, ISC, BlueOak-1.0.0, CC0-1.0 and, for
`lightningcss` and `axe-core`, MPL-2.0.

## Reporting a vulnerability

Please report it privately, as [SECURITY.md](../SECURITY.md) describes.
