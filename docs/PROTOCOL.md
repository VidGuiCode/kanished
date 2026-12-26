# Protocol

The wire format shared by the web app (TypeScript), the bridge and `/mcp` (Go) and the server:
encodings, secrets, encryption, events, board state, snapshots, HTTP API, Server-Sent Events, API
tokens, AI connections, personal codes, MCP and OAuth. **Browser and Go implement exactly this
document.** Shared test vectors in `testdata/vectors/` prove both sides match. A
change here changes the vectors, the Go code and the TypeScript code in the same commit. "Added by
P3-xx" names the task that brought a part. Everything in this document is in the code.

Protocol version: **1**. Format version: **1** (§4.6). All JSON is UTF-8. Field names are
camelCase.

---

## 1. Encodings and identifiers

| Thing | Format |
|---|---|
| `b64u(x)` | base64url **without padding** (RFC 4648 §5) |
| Room id | 16 random bytes → `b64u` (22 chars). Created by the **server**. |
| Member id | 8 random bytes → `b64u` (11 chars), created by the client. Special ids: `ai` (= "any agent"), `tok_<tokenId>` (an API token's member). |
| Column / card / label / checklist item / comment / link id | 8 random bytes → `b64u`, created by the client. |
| Token id | 8 random bytes → `b64u`, created by the **server**. |
| Event id | 16 random bytes → `b64u`, created by the client (idempotency key). |
| Connection id | 16 random bytes → `b64u` (22 chars), created by the browser: one AI connection (§9.2). Not secret. |
| Record id | `b64u(first 16 bytes of SHA-256(auth))` (22 chars), `auth` = the 32 bytes that authenticate a sealed record (§3.1). |
| Time | integer milliseconds since Unix epoch (UTC). |
| Date | string `YYYY-MM-DD` (calendar date, no time zone). |

Random bytes come from `crypto.getRandomValues` (browser) or `crypto/rand` (Go). Never `Math.random`.

Ids are opaque strings. Implementations look them up as **own keys only** (TypeScript: records
without a prototype; `constructor` is a valid id, `__proto__` is not).

## 2. Secrets and links

- **Room key** `K`: 32 random bytes, created in the browser at room creation. Never sent to the
  server in readable form. Exception: an AI connection (§9.2) carries it sealed, and the server opens
  it in memory while it answers a call of that AI app.
- **Access secret** `S`: 32 random bytes, one per credential (view link, edit link, owner link, each
  API token). Created by the client.
- The server stores only `hash(S) = hex(SHA-256(S))` (lowercase, 64 chars) and compares in
  constant time. Secrets have 256 bits of entropy, so a fast hash is enough.
- **Link:** `https://<host>/r/<roomId>#k=<b64u(K)>&t=<b64u(S)>`. Three links per room, one per role
  (`view`, `edit`, `owner`), same `K`, different `S`. The scheme is `http` or `https`. `<host>` is a
  name of the characters `A-Z a-z 0-9 . _ -` that neither starts nor ends with `.` or `-`, or an
  IPv6 address in square brackets, with an optional port 1–65535; it is lowercased (ASCII). The
  `u` of an API token (§9.1) follows the same rule. (Underscores and IPv6 addresses were added
  later: a web app or bridge from before refuses such a link or token.)
- Requests authenticate with `Authorization: Bearer <b64u(S)>`. The server finds the credential by
  hash; the credential's role decides what is allowed (§6.2).
- **Derived link secrets** (link version 1, since P2-03): the `edit` and `view` secrets of a new
  room are not random but derived from the owner secret, so the owner link alone can rebuild every
  link:
  `S_role,v = HKDF-SHA256(IKM = S_owner, salt = UTF-8 "kanished link secret v1", info = UTF-8 "<role>/<v>", L = 32)`
  with `role` ∈ {`edit`, `view`} and `v` an integer 1 … 1 000 000 written in decimal without leading
  zeros. The owner secret itself stays 32 random bytes. **Version 0** means "random secret, not
  derivable" (Phase 1 rooms): such rooms keep working, they just cannot be rebuilt from the owner
  secret. The server never sees a secret, derived or not — only its hash — but it stores the link
  version of each link credential (`link_version`, schema v2) and tells it to the owner
  (`linkVersions`, §6.1), so the client knows whether a link can be re-derived. A **reset** (P2-18) stores `v+1` for that link, so the old secret stops authenticating at once and only the owner key can rebuild the link.
- `room-key.json` (v2, downloaded from the board's **Owner key** dialog, P2-04) holds only the
  owner link — the join and view links are re-derived from it (§2 above):
  ```json
  {"kanished":2,"host":"https://board.example.com","roomId":"…","owner":"https://…#k=…&t=…"}
  ```
  v1 files (Phase 1 key card, `{"kanished":1,…,"links":{view,edit,owner}}`) are history only:
  nothing reads them.

## 3. Encryption

- **Cipher:** AES-256-GCM, key `K`, 12-byte random nonce per message, 16-byte tag.
- **Additional data (AAD):** the ASCII string `kanished/1/<roomId>/<purpose>`, where `purpose` is
  one of `event`, `snapshot`, `token-name`, `presence`; sealed records and the tokens of OAuth (§3.1) use
  six more purposes and another id in place of the room id. A blob from one room, record or purpose never decrypts in
  another.
- **Blob:** `b64u( 0x01 || nonce(12) || ciphertext+tag )`. The first byte is the format version.
  Any other version byte → error `unsupported_blob_version`.
- Plaintext inside a blob is UTF-8 JSON (exception: the two key purposes and the two
  token purposes of §3.1 hold raw bytes).
- Decryption failure (wrong key, damaged data, wrong AAD) is an error value, never a crash
  (FR-E2E-05). The client shows "This link's key does not match this room" or "Some data could not
  be read" and keeps everything else working.

### 3.1 Sealed records

A sealed record is a list of boards that the server stores and cannot read: the list of an AI
connection (§9.2) or a person's own list (§9.3). `HKDF(ikm, salt, info)` below and in §9 is
HKDF-SHA256 with UTF-8 `salt` and `info` and 32 bytes of output.

| Purpose | Id in the AAD | Plaintext | Longest plaintext |
|---|---|---|---|
| `ai-key` | connection id | the 32 bytes of the list key | 32 bytes |
| `ai-owner-key` | connection id | the 32 bytes of the list key | 32 bytes |
| `ai-list` | connection id | padded JSON (§9.2) | 16 384 bytes |
| `my-boards` | record id | padded JSON (§9.3) | 184 320 bytes |

- The connection id takes the place of the record id because the `auth` of an AI connection can be
  replaced while its blobs stay. The record id of a list is the start of the hash the server stores.
- **Padding:** the JSON text is followed by spaces (0x20) up to the next multiple of 4 096 bytes;
  nothing is added when it already is one. A reader refuses a plaintext that is empty, longer than the
  table allows or of another length, and then reads the JSON by the rules of §4.2 "Decoding the
  payload" (exact names, the last of a duplicate name, broken text as U+FFFD, no byte order mark).
- An `ai-key` or `ai-owner-key` plaintext of another length than 32 bytes is `bad_key`. Every other
  refused content is `bad_blob`.

**Tokens of OAuth (§12).** Two more purposes seal the tokens of an AI app that signed in, with the sign-in
key of its AI connection. Only the server makes and opens them, so they are not in the shared vectors.

| Purpose | Id in the AAD | Plaintext, integers big-endian | Length |
|---|---|---|---|
| `oauth-access` | connection id | `W` (32 bytes), step (8 bytes), expiry in ms (8 bytes) | 48 bytes |
| `oauth-refresh` | connection id | `W` (32 bytes), step (8 bytes), SHA-256 of the client id (32 bytes) | 72 bytes |

## 4. Events

### 4.1 Envelope (what the server sees and stores)

```json
{"seq": 42, "id": "<eventId>", "actor": "<credentialId>", "ts": 1795770000000, "blob": "<b64u>"}
```

- `seq`: assigned by the server, starts at 1, strictly increasing per room, no gaps.
- `id`: client-chosen; posting the same `id` twice returns the existing `seq` (idempotent retry).
- `actor`: assigned by the server: `link:view` / `link:edit` / `link:owner` or `token:<tokenId>`.
- `ts`: server time when stored.
- `blob`: encrypted payload (§4.2), max **64 KiB** encoded. The sender checks this before it sends:
  a text within the character limits of §4.3 can still be too large. The limit is on bytes: a
  description fits up to about 16,000 characters of 3 bytes in UTF-8 (Chinese, Japanese, Korean) or
  12,000 of 4 bytes (emoji); all 20,000 fit in Latin, Cyrillic or Greek script (1 or 2 bytes).

### 4.2 Payload (inside the blob)

```json
{"v": 1, "type": "card.created", "by": "<memberId>", "at": 1795770000000, "data": { … }}
```

`by` = the member who did it; `at` = client time (informational only; ordering is always `seq`).

**Decoding the payload** (Go and TypeScript identical, P2-FIX-01). The plaintext is one JSON
value and must be an object; anything else makes the event invalid.
- Key names are compared exactly, with case. A key that differs only in case (`Type`,
  `CARDID`) is an unknown key and is ignored. This holds at every level.
- A key that occurs twice in one object: the **last** occurrence counts (as `JSON.parse`), and the
  earlier ones count for nothing, also when their value has the wrong type. This holds at every
  level.
- Unknown keys are ignored at every level.
- The text is UTF-8 without a byte order mark; a byte order mark in front makes the event invalid.
  Every byte that is not part of a valid UTF-8 sequence reads as one U+FFFD.
- A `\u` escape of a surrogate that forms no pair reads as U+FFFD, so no stored text holds a lone
  surrogate. Limits and label names are checked on the text after this.
- A client does not write such text: it puts U+FFFD in place of a lone surrogate or an invalid byte
  before it checks, shows and encrypts an own change. The two rules above are for other clients.
- Objects and arrays are nested at most 10 000 levels deep, the payload object included and also
  under unknown keys. Deeper nesting makes the event invalid.
- `v`: a JSON number equal to 1 (`1`, `1.0`, `1e0` are the same). Anything else, also a
  missing `v`, makes the event invalid.
- `at`: required; a JSON number with an integer value 0 … 2^53 − 1 (`1000`, `1000.0`, `1e3`
  are the same). Missing, `null`, a string, a fraction or a value out of range makes the
  event invalid.
- `type` and `by`: JSON strings (`null` is invalid). `data`: a JSON object.

The three text rules (bytes, surrogates, depth) describe what Go always did; older web apps read
such text differently. They do not raise the format version (§4.6): the Go reducer did not change,
and Kanished clients do not write such payloads in normal use. A snapshot plaintext is read by the
same rules (§6.3).

An invalid event is counted in `ignored` (§4.5 rule 2). `testdata/vectors/decode.json` (§13)
proves the rule on raw text.

**Times in the board state** (`createdAt`, history and audit `at`, comment `at`) are always the
envelope's server `ts`, never the payload `at` (a client clock may be wrong or forged).

### 4.3 Event types

Text limits (Unicode code points, after trimming; empty is refused where marked *):
room name* 100 · member name* 40 · column title* 60 · card title* 200 · description 20 000 ·
checklist item* 500 · comment* 5 000 · label name* 40 · link URL* 2 000 (rule below) ·
link title 200. The encoded blob limit of §4.1 (64 KiB) applies as well and can be reached first: a
description of 20 000 characters fits when most of them are ASCII, not when most are CJK or emoji.
A client that posts several events for one action checks the size before it posts the first.

**Null:** a typed field never accepts JSON `null` — `null` is not a value, and an absent field is
not the same as one set to `null`. The only exception is a field this document marks as nullable
(`after`, `limit`, `priority`-free dates). Both reducers refuse an event that carries a `null`
where a string, a bool or a number is typed; the refusal is `ignored`, like any other invalid
payload.

**Trimming:** only ASCII whitespace (space, `\t`, `\n`, `\v`, `\f`, `\r`) is removed, on both
sides. Go uses `strings.Trim(s, " \t\n\v\f\r")` (not `strings.TrimSpace`); TypeScript scans
from both ends (not `String.prototype.trim`, which also removes U+0085, U+00A0, U+FEFF and
others). Length limits are checked after trimming. Titles, names (room, member, label), label
names, checklist items, link URLs and link titles are **stored trimmed**; card descriptions and
comments are **stored unchanged** (limits and the non-empty check of comments still use the
trimmed length).

**Label names** are unique per room, compared after trimming with ASCII-only case folding
(`A–Z` → `a–z`, every other character compared exactly; Go `LabelKey(name)`, TS equivalent). A
`label.created` or `label.updated` that would duplicate a name is ignored.

**Link URL rule** (no URL parser, so Go and TypeScript agree): after trimming, the URL (a) is
1–2 000 code points, (b) starts with `http://` or `https://` compared with ASCII-only case folding,
(c) contains no character with code point ≤ U+0020 or U+007F, (d) has a non-empty host part: at
least one character between `://` and the first `/`, `?`, `#` or the end. Nothing else is checked.
(Go `IsLinkURL`, TS equivalent.)

| Type | `data` | Notes |
|---|---|---|
| `room.created` | `{name, columns:[{columnId,title,done}]}` | Must be `seq` 1. Default columns: To do, Doing, Done (`done:true`). |
| `room.renamed` | `{name}` | Applied only if the envelope `actor` is `link:owner`. |
| `member.joined` | `{memberId, name, kind}` | `kind`: `human` or `agent`. Re-join with same id = rename. |
| `member.renamed` | `{memberId, name}` | |
| `column.created` | `{columnId, title, after}` | `after`: columnId or `null` (= first). |
| `column.renamed` | `{columnId, title}` | |
| `column.moved` | `{columnId, after}` | |
| `column.updated` | `{columnId, done?, limit?}` | `done`: bool. `limit`: int 1–999 or `null` (no limit). At least one of the two fields is required. |
| `column.deleted` | `{columnId}` | Its cards become archived (keep their column id for restore → restored to first column if gone). |
| `card.created` | `{cardId, columnId, title, after}` | `after`: cardId in that column or `null` (= top). |
| `card.moved` | `{cardId, columnId, after}` | |
| `card.updated` | `{cardId, title?, description?, priority?, startDate?, dueDate?}` | At least one of the five fields is required. Only present fields change. `priority`: `none`·`low`·`medium`·`high`·`urgent`. Dates: Date or `null`. Refused if resulting start > due. An invalid present field makes the whole event invalid. |
| `card.archived` / `card.restored` / `card.deleted` | `{cardId}` | `deleted` removes the card and everything attached; dependencies on it disappear. |
| `card.assigned` / `card.unassigned` | `{cardId, memberId}` | `memberId` may be `ai`. |
| `label.created` | `{labelId, name, color}` | `color`: `gray`·`red`·`orange`·`yellow`·`green`·`teal`·`blue`·`purple`·`pink`. |
| `label.updated` | `{labelId, name?, color?}` | At least one of the two fields is required. |
| `label.deleted` | `{labelId}` | Removed from all cards. |
| `card.labeled` / `card.unlabeled` | `{cardId, labelId}` | |
| `checklist.added` | `{cardId, itemId, text, after}` | |
| `checklist.updated` | `{cardId, itemId, text?, done?}` | At least one of `text`, `done` is required. |
| `checklist.moved` | `{cardId, itemId, after}` | |
| `checklist.deleted` | `{cardId, itemId}` | |
| `comment.added` | `{cardId, commentId, text}` | |
| `comment.edited` | `{cardId, commentId, text}` | Only by the comment's author (`by` equal); otherwise ignored. |
| `comment.deleted` | `{cardId, commentId}` | Author or owner-role actor. |
| `link.added` | `{cardId, linkId, url, title}` | |
| `link.deleted` | `{cardId, linkId}` | |
| `dependency.added` | `{cardId, blockedBy}` | Refused if it creates a cycle, or `cardId == blockedBy`. |
| `dependency.removed` | `{cardId, blockedBy}` | |

### 4.4 Applying events (the reducer)

- Events are applied **in `seq` order** to the board state (§5). The reducer is a pure function
  `apply(state, envelope, payload) → state`, identical in Go and TypeScript.
- An event that is invalid at its position (unknown card, text too long, cycle, wrong author for
  `comment.edited`) is **ignored** and counted in `state.ignored`; it never throws.
- Ordering by `after`: insert directly after the referenced item; if the reference is missing,
  insert at the end. Concurrent inserts after the same item: later `seq` goes directly after it
  (so it appears first).
- Every applied event also adds an entry to the audit list (§5) and, if it concerns a card, to that
  card's `history` (keep the last 100 per card, the last 2 000 in the room). Details in §4.5.
- Client limits (FR-LIMIT-03): the **sending** client refuses to create more than
  `maxCardsPerRoom` cards (archived count) or `maxColumnsPerBoard` columns. Limits come from
  `GET /api/v1/rooms/{id}` (§6.1). The reducer never ignores an event because of these two limits
  (OQ-21): a lowered limit never removes cards or columns. Only the sending app refuses to
  create a new one. The room size limit (§10 `room_full`) is the hard stop. A **column card
  limit** (`column.limit`) never makes the reducer ignore an event: it is a
  UI rule (the client asks for confirmation, FR-BOARD-08).

### 4.5 Reducer rules

Binding for both reducers (Go `internal/events`, TypeScript `web/src/model`). The vectors in
`testdata/vectors/events/` prove them.

1. **Duplicates:** an envelope with `seq ≤ state.lastSeq` is skipped: nothing changes, not even
   `ignored` (catch-up overlaps are safe).
2. Otherwise `lastSeq = seq` first. If the payload fails validation (§4.3 — an `*.updated`
   payload without a single field is such a failure) or a state rule below fails, `ignored += 1`
   and nothing else changes. Gaps in `seq` are allowed.
3. **Times:** every time stored in the state is the envelope `ts` (§4.2).
4. **Stored text:** trimmed or unchanged as stated in §4.3 "Trimming".
5. **Ordering** (`after`): `null` → insert at index 0; reference found → insert directly after it;
   reference missing (or in another column) → append at the end. A move whose `after` equals the
   moved id is invalid. Moving: remove from the old position first, then insert. The same rule
   applies to columns, cards in a column and checklist items.
6. **Audit and history:** every applied event appends an audit entry (§5), newest `2000` kept.
   Every applied event whose `data` has a `cardId` (`card.*`, `checklist.*`, `comment.*`,
   `link.*`, `dependency.*` — for dependencies the card in `cardId` only) appends a history entry
   to that card, newest `100` kept; `card.deleted` removes the card, so it has no history entry.
   `label.created` / `label.updated` / `label.deleted` add an audit entry but no card history.
   `column.deleted` appends a `column.deleted` history entry to **each card it archives**.
   Entry fields: see §5 (`cardId` and `columnId` are optional and set as stated there).
7. **Rooms and members:** `room.created` only at `seq` 1 on a state with no columns, with ≥ 1
   columns with unique ids; columns get `limit: null`, `cards: []`.
   `room.renamed` only if the envelope `actor` is `link:owner`. `member.joined` upserts
   `{name, kind}` (re-join = rename and kind update). `member.renamed`: the member must exist.
8. **Columns:** `column.created` needs an unused id
   (`done: false`, `limit: null`). `column.renamed` / `column.updated`: the column exists; only
   present keys change. `column.moved`: the column exists. `column.deleted`: the column exists and
   is **not the last remaining column** (deleting the last column is ignored); its cards (in list
   order) become `archived: true`, keep their `columnId`, and the column is removed.
9. **Cards:** `card.created` needs an existing column and an unused card id (archived cards count);
   new card: description `""`, priority
   `none`, dates `null`, all lists empty, `createdBy = by`, `createdAt = ts`. `card.moved`: card
   exists and is not archived (restore first); target column exists. `card.updated`: card exists
   (archived allowed); if the resulting start and due are both non-null and start > due, the whole
   event is ignored. `card.archived`: card exists and is not archived. `card.deleted`: card exists;
   removed from its column list, from `cards`, and from every other card's `blockedBy`.
   `card.assigned`: card exists, `memberId` is `ai` or a known member, and it is not an assignee
   already. `card.unassigned`: card exists and `memberId` is an assignee of the card (only `ai` or
   a known member can be one).
10. **Archive and restore:** an archived card is in **no** `column.cards` list and keeps
    `columnId`. `card.restored` (card exists and is archived) puts it at the **end** of its column;
    if that column is gone, at the end of the first column (`columns[0]`) and `columnId` changes;
    with no column at all the event is ignored. Edits to an archived card (title, fields,
    checklist, comments, labels, links, assignees, dependencies) are applied.
11. **Checklist:** events on an archived card are applied; `checklist.added` needs a card and an
    `itemId` that is unused in it; `checklist.moved` with `after` equal to the item itself is
    ignored; `checklist.updated` needs at least one of `text`, `done`.
12. **Comments:** `comment.added` needs a card and a `commentId` that is unused in it;
    `comment.edited` only when the payload `by` equals the comment's `by` (sets `edited: true`, `at`
    unchanged); `comment.deleted` when the payload `by` equals the comment's `by` or the envelope
    actor is `link:owner`. The author check relies on the client-set `by`: every edit credential is
    trusted not to forge it (SECURITY.md "Editors are trusted").
13. **Labels:** names unique per room (§4.3); `label.deleted` removes the label from all cards.
14. **Dependencies:** `dependency.added` is ignored when `cardId == blockedBy`, either card is
    missing, the pair exists already, or `cardId` is reachable from `blockedBy` along `blockedBy`
    edges (cycle check; archived cards included). `dependency.removed`: the pair must exist.
15. **Column card limit:** never a reason to ignore an event (§4.4).
16. Never throw or panic: every lookup is checked; a failed check means "ignored".
17. **Links:** `link.added` needs an existing card and a `linkId` that is unused on it (the same
    URL may appear twice, with different ids); `link.deleted` needs a `linkId` that is on the card.
    Both are applied on an archived card too.
18. **Token authorship** (OQ-20, checked right after validation, before any other rule). Let
    `tokenOfBy` be the 11 characters after `tok_` when `by` is a token member id (§1), else empty,
    and `tokenOfActor` the 11 characters after `token:` when the envelope actor is `token:` + 11
    base64url characters, else empty.
    - **B1:** `tokenOfBy` is not empty and differs from `tokenOfActor` → ignored, **except** when
      all of these hold: the type is `member.joined`, its `data.memberId` equals `by`, and the
      actor is `link:edit` or `link:owner` (the creator's browser announcing the new token).
    - **B2:** `tokenOfActor` is not empty and `by` is not `tok_` + `tokenOfActor` → ignored.
    - A person's member id (11 characters) never counts as a token id, also when it starts with
      `tok_`. Names and member ids of people stay self-declared (rule 12).

### 4.6 Format version

The **format version** (now `1`) names one package of rules that only make sense together:

- the set of event types and their `data` (§4.3),
- the validation and reducer rules (§4.2, §4.4, §4.5),
- the board state shape (§5).

Any change to one of them raises the format version by one, in the same commit as the vectors that
describe it (`testdata/vectors/format.json` lists the version and every type sorted). A raise that
changes the state shape also adds, in Go and TypeScript, the reading of snapshots of every older
format: a reader that knows the older shape can still load the old snapshot and replay the events
behind it.

The server is the only part that always runs the newest code, so it is the one place that can
refuse an older writer:

- The room info (§6.1) and `GET snapshot` show the server's format version.
- `PUT snapshot` with an older format version is refused with `409 outdated_client` (§6.1, §10).
  A client whose format version is older than the server's writes no snapshot and asks the user to
  reload.
- A client writes no snapshot after it skipped an event whose blob decrypted but whose payload has
  an unknown `type` or a `v` other than 1, until a fresh room info shows that the server has the
  same format version as the client (then the event is junk, not a newer format).
- An event that does not decrypt does not stop snapshots: every client fails on it in the same
  way.

## 5. Board state

The canonical JSON shape (vectors compare it exactly; arrays keep board order; object keys sorted
when serialised for comparison):

```json
{
  "name": "My project",
  "members": {"<memberId>": {"name": "Ana", "kind": "human"}},
  "columns": [{"columnId": "…", "title": "To do", "done": false, "limit": null, "cards": ["<cardId>", "…"]}],
  "cards": {"<cardId>": {
     "title": "…", "description": "", "columnId": "…", "archived": false,
     "priority": "none", "startDate": null, "dueDate": null,
     "assignees": ["<memberId>"], "labels": ["<labelId>"],
     "checklist": [{"itemId": "…", "text": "…", "done": false}],
     "comments": [{"commentId": "…", "by": "<memberId>", "at": 0, "text": "…", "edited": false}],
     "links": [{"linkId": "…", "url": "…", "title": ""}],
     "blockedBy": ["<cardId>"],
     "createdBy": "<memberId>", "createdAt": 0,
     "history": [{"seq": 1, "type": "card.created", "by": "<memberId>", "at": 0, "cardId": "<cardId>", "columnId": "<columnId>"}]
  }},
  "labels": {"<labelId>": {"name": "bug", "color": "red"}},
  "audit": [{"seq": 1, "type": "room.created", "by": "<memberId>", "actor": "link:owner", "at": 0}],
  "lastSeq": 1,
  "ignored": 0
}
```

Times (`createdAt`, comment `at`, history and audit `at`) are the envelope `ts` (§4.2).

**History and audit entries** have the fields `seq`, `type`, `by`, `at` (audit also `actor`) and
two **optional** context fields, omitted from the JSON when not set (never `null`):

| Field | Set on |
|---|---|
| `cardId` | every entry whose event concerns a card (`data.cardId` of `card.*`, `checklist.*`, `comment.*`, `link.*`, `dependency.*`); the archived card for the `column.deleted` history entries |
| `columnId` | `card.created` and `card.moved`: the target column; `column.*` events: that column; `column.deleted` history entries on archived cards: the deleted column |

So a client can write "Ana moved 'Fix login' to Doing" from an entry alone (the column title is
looked up in the current state; a column that is gone is shown as "a deleted column").

Derived (computed, not stored): a card is **blocked** if any `blockedBy` card exists, is not
archived and is not in a `done` column. A card is **overdue** if `dueDate` < today (client local
date; on `/mcp` the date in UTC, §11), it is not archived and it is not in a `done` column. A card
whose column no longer exists is not in a `done` column; an unknown card is neither blocked nor overdue.

## 6. HTTP API

Base path `/api/v1`. JSON in and out. Every `/api/v1` request with a body must send
`Content-Type: application/json`: parameters such as `; charset=utf-8` are allowed, any other type
and a missing header are `400 bad_request` "Content-Type must be application/json". Errors:
`{"error":{"code","message"}}` (§10). Request body limit 128 KiB unless stated. An unknown field, or
anything after the one JSON value, is `400 bad_request`. The server never unpacks a body: where it reads one, a
`Content-Encoding` other than `identity` is `400 bad_request` "Compressed request bodies are not supported.",
also on `/mcp`; the endpoints of §12 say it in their own form. That comes after the check of the credential, and a request
that has no use for a body (`GET`, `DELETE`) ignores it with its encoding. A path of the API with a method it does not take is
`405 method_not_allowed` with `Allow`, also for `OPTIONS`: no answer has a CORS header. A path with `.` or `..` as a
segment is `404 not_found`.

**Room activity (inactivity timer, §8).** Only these reset a room's last-activity time:
`POST /rooms/{id}/events`, `POST /rooms/{id}/events/batch`, `PUT /rooms/{id}/snapshot`,
`GET /rooms/{id}` (the web app calls it when a person opens the board, and once more when they come back to a tab
that was hidden for an hour or longer; never on a timer), a change of the timer
(`PATCH /rooms/{id}`), token create, change and revoke
(`POST`/`PATCH`/`DELETE /rooms/{id}/tokens…`), and every MCP tool call that opens the board (bridge
or `/mcp`, §11.2). **Not** the stream, presence, `GET events`, `GET snapshot`, a link reset
(`POST /rooms/{id}/links/{role}`) or the proof of a new
sealed record (§6.6) — so an idle open tab does
not keep a room alive, and a reset changes a hash, not the board.
The server writes the activity time to disk at most once per minute per room (newer activity is
kept in memory in between).

### 6.1 Endpoints

| Method + path | Role | Body → Response |
|---|---|---|
| `POST /rooms` | none (open) | `{secretHashes:{view,edit,owner}, linkVersion?, createPassword?}` → `201 {roomId}`; `linkVersion` omitted → 0, `1` → 1, anything else → `400 bad_request` "linkVersion must be 0 or 1". `linkVersion` is stored on the `view` and `edit` credentials (the owner row keeps 0). `createPassword`: any string, compared byte for byte (no normalization), at most 256 bytes; required when the server has a create password, else ignored. Missing or wrong → `403 create_password_required` ("This server needs a password to create rooms. Ask the server's operator for it." / "The room creation password is not correct."), checked before every other field |
| `GET /rooms/{id}` | view | → `{roomId, role, createdAt, lastActivityAt, expiresAt, inactivityDays, webConnectorActive, webConnectorSince, limits:{maxCardsPerRoom,maxColumnsPerBoard,maxRoomSize}, sizeBytes, formatVersion}` (`formatVersion` is the server's format version, §4.6, for every role; `webConnectorSince` is ms or `null`: the time of the room's first `web` token, never cleared; the request itself is room activity, so `lastActivityAt` and `expiresAt` already count it); **only when the caller's role is owner** the response additionally has `linkVersions:{view, edit}` (the stored link versions; other roles never see the field); `rights` (`read` or `edit`) and `activeTokens` (the ids of the active API tokens of the room, the same tokens as in `GET …/tokens`; an older server leaves it out) are present only when the caller is an API token |
| `PATCH /rooms/{id}` | owner | `{inactivityDays}` (7, 30, 90, 180; anything else → `400 bad_request` "inactivityDays must be 7, 30, 90 or 180") → `200` room info. Every open stream gets a `room` message. It is room activity, so the new time counts from now |
| `DELETE /rooms/{id}` | owner link only (a token never) | → `204`: the room is burned (§8). A body is not read. Any other link or token of the room → `403 forbidden`; a second call → `404 room_not_found`. `500 files_remain` when a file of the room could not be deleted yet: the room is burned for everybody all the same, and the server tries again every minute. With `?ifLastSeq=<seq>` (a whole number ≥ 0, else `400`) the room is burned only when it has no event newer than `seq`: otherwise `409 conflict`, and nothing is deleted. A write that is in progress ends first and counts, and no other one gets between the look and the deletion |
| `POST /rooms/{id}/events` | edit | `{id, blob}` → `201 {seq, ts}` (or `200` same if `id` exists) |
| `POST /rooms/{id}/events/batch` | edit | `{events:[{id, blob}]}` (1–500 events, body limit 4 MiB) → `201 {results:[{seq, ts}]}` (one result per event, in order) |
| `GET /rooms/{id}/events?after=<seq>&limit=<n>` | view | → `{events:[envelope…], lastSeq}` (`limit` 1–1000, default 500). A page ends at `limit` events or at 1 MiB of blobs, whichever comes first, but holds at least one event when there is one: a short page is **not** the end of the log. The client reads on with `after` = the last `seq` it got until that reaches `lastSeq` |
| `GET /rooms/{id}/snapshot?before=<seq>` | view | optional `before` (integer ≥ 1, else `400 bad_request` "before must be a positive integer") → `200 {upToSeq, blob, formatVersion}`: without `before` the newest snapshot, with `before` the newest one whose `upToSeq` is below it; when none exists `200 {"upToSeq":0,"blob":null,"formatVersion":0}` |
| `PUT /rooms/{id}/snapshot` | edit | `{upToSeq, blob, formatVersion?}` (body limit 8 MiB; `formatVersion` missing = 1, below 1 → `400`, newer than the server → `400`, older than the server → `409 outdated_client`) → `204`; an `upToSeq` that is stored already keeps the stored snapshot and answers `204`; below the newest stored one or above `lastSeq` → `409 conflict` |
| `GET /rooms/{id}/stream?after=<seq>` | view | Server-Sent Events (§7) |
| `POST /rooms/{id}/presence` | view | `{blob}` (purpose `presence`, ≤ 1 KiB) → `204`; relayed, never stored |
| `POST /rooms/{id}/links/{role}` | owner | `{secretHash, version}` → `204`: a reset. `{role}` is `view` or `edit` (anything else, `owner` included, → `400 bad_request` "only the view or join link can be reset"); `secretHash` 64 lowercase hex chars, `version` 1 … 1 000 000 (`400` otherwise). `version` must be the stored version + 1 → else `409 conflict` "This link was reset on another device. Reload and try again."; the same reset sent again (the stored version with the stored hash) is `409` as well, because every owner device derives the same secret for a version and the server cannot tell a repeat from a reset by a device that missed one. A client whose answer got lost repeats the request and, on `409`, reads the room: when it had read the version before it asked and the stored version is the one it sent, the reset is done; a hash another credential already uses → `409`. On success the stored hash and version are replaced in one transaction and every stream of that link role is closed (§7) |
| `GET /rooms/{id}/tokens` | edit link or owner link (never a token) | → `{tokens:[{tokenId, kind, rights, nameBlob, createdAt, lastUsedAt}]}`, active tokens only, ordered by `createdAt`; `lastUsedAt` ms or `null` (never used; written at most once a minute). **Only for the owner link** each item also has `createdBy:{role:"edit"\|"owner", linkVersion}`: the link that created the token (OQ-19) |
| `POST /rooms/{id}/tokens` | edit link or owner link (never a token) | `{secretHash, kind, rights, nameBlob}` (body ≤ 8 KiB; `nameBlob` 1–1 024 base64url characters; any other field, `burn` included, → `400`) → `201 {tokenId}` (11 base64url characters). `kind: web` needs the owner link → else `403 forbidden` "Only the owner can create a web connector token."; `403 token_limit_reached` at `KANISHED_MAX_TOKENS_PER_ROOM` active tokens; a `secretHash` any credential already uses (also one of the 200 tokens revoked last, which the server keeps for this) → `409 conflict`; `507 room_full` or `storage_full` at the room size or total storage limit |
| `DELETE /rooms/{id}/tokens/{tokenId}` | edit link or owner link (never a token) | → `204`; any kind. The token stops working at once (`401`), its open streams end and the server deletes its `nameBlob`; unknown or malformed → `404 not_found` |
| `PATCH /rooms/{id}/tokens/{tokenId}` | owner link only | `{rights}` (`read` or `edit`) → `204`. `web` tokens only, else `400 bad_request`. Rights and role of the token change in one transaction and count from its next call; unknown, revoked or malformed → `404 not_found`. No `room` message is sent (§7): it says nothing about rights |
| `GET /healthz` | none | → `{status:"ok"}`, or `503 storage_unavailable` when the data folder is not writable; the folder is tested at most once a second |

`kind`: `local` or `web`. `rights`: `read` or `edit`. `nameBlob` is encrypted (purpose
`token-name`); its plaintext is the UTF-8 JSON `{"name":"<1–40 code points, trimmed>"}` (§9.1).

**`web` tokens stay out of this API**: a token of kind `web` is refused on every
`/api/v1/rooms/…` route with `403 forbidden` "This token works only through an AI connection." Such a
request is charged to the token's budget and does not count as a use of the token. The secret of the
token is stored only in the sealed list of an AI connection and used only behind `/mcp` (§11.2).

**Batch events** (`POST /rooms/{id}/events/batch`, used to move a board): the events are applied
**atomically in order** (all stored or none), each one idempotent by its `id` exactly like the
single endpoint (an `id` that exists already returns its existing `seq` and `ts` in `results`;
the response is still `201`). Each blob follows the single-event rules (max 64 KiB). The whole
batch counts as **one** request for rate limits and one activity. Errors: `400 bad_request`
(0 or more than 500 events, a malformed entry or one with a blob over 64 KiB — the message names its
index, or a duplicate `id` inside the batch), `413 payload_too_large` (the body is over 4 MiB),
`507 room_full` / `storage_full` (nothing stored).

### 6.2 Roles

| Credential | May |
|---|---|
| view link, `read` token (kind `local`) | all `GET` except the token list; plus the stream and presence of §7 |
| `edit` token (kind `local`) | + post events (single and batch), put snapshot |
| edit link | + list, create (local only) and revoke tokens |
| owner link | + create `web` tokens and change their rights, change inactivity, rotate links, burn; only `room.renamed` events from `link:owner` are applied |

API tokens never manage tokens (`GET`/`POST`/`PATCH`/`DELETE …/tokens` with a token → `403 forbidden`):
an agent cannot create or revoke tokens.

**A credential is checked twice.** Every request is authenticated when its headers arrive. A request
that stores something (event, snapshot, token create or revoke, link reset) is checked again in the
transaction that stores it: when the link was reset or the token was revoked in between, for example
while the body was still on its way, the answer is `401 unauthorized` and nothing is stored. The
stored role must still allow the write as well (the rights of a `web` token can change in between), else
`403 forbidden`.

### 6.3 Snapshots

- A client with edit role writes a snapshot when `lastSeq - upToSeq ≥ 500`: the full board state
  (§5) encrypted with purpose `snapshot`, `upToSeq` = the last applied `seq`.
- A board whose encrypted state is over the 8 MiB body limit, or whose snapshot is answered with
  `413` (a proxy can have a lower limit), cannot be stored as a snapshot: the writer waits for
  500 more events before it tries again, and the web app tells the people on the board. Nothing
  is compacted until content was deleted.
- The server keeps the **3 newest** snapshots (by `upToSeq`), so one wrong snapshot cannot
  destroy the one behind it. It then deletes an event only when **both** hold: its `seq` is at or
  below `oldestKept - 1000` (the oldest kept snapshot minus the 1 000-event overlap for clients
  that are catching up) **and** it is older than 7 days. A new snapshot at an `upToSeq` that is
  stored already is not written: the stored snapshot stays.
- A `lastSeq` below the client's own position means that the operator restored an older backup of
  the room. The client drops its state and loads the room again (§7, `reset`). The log can also have
  grown to that position or past it since: then another event stands there (§7, "Restored backup").
- Loading a room: `GET snapshot` (`blob: null` = none) → `GET events?after=upToSeq` until
  `lastSeq` → apply. The web app and the bridge ask for the events after `upToSeq - 1`: the snapshot
  does not name its last event, and the client learns there which one it is.
- Everybody loads the board from a snapshot, so the web app reads the event at `upToSeq` once more
  right before it uploads one. When that is not the last event it applied, it writes nothing.
- A snapshot that fails to decrypt or parse is ignored; the client then loads
  `GET snapshot?before=<its upToSeq>` once (the snapshot behind it) and falls back to the oldest
  available event, reporting "history before #<seq> is not available". The MCP tools then answer
  with that error instead of an incomplete board.
- A client that is already loaded and finds that the first stored event is beyond its
  `lastSeq + 1` (the events between were deleted while it was idle) drops its state and loads the
  room again. A state with missing history is never written as a snapshot.
- The bridge also loads the room again when the log is not the one it applied (a restored backup):
  the room's `lastSeq` is below its own, or another event stands at its `lastSeq` (§7). A loaded
  bridge therefore asks for the events after `lastSeq - 1`. After a snapshot it asks for the events
  after `upToSeq - 1`: the snapshot does not name its last event, and the bridge learns
  there which one it is. When that request fails, the next one starts again with the snapshot. A first load does the
  same: a backup that was restored between two of its requests is noticed when the room's `lastSeq`
  is below what the bridge has read already. One call loads the room again once; when the log was
  replaced once more by then, the tool answers "The board was replaced on the server while it was
  read. Try again." and the next call starts over.
- `GET events` may count an event in `lastSeq` that its page does not hold yet, because another
  client stored it at that moment. A page without a new event is a gap only when the next request
  has none either.
- The bridge gives a snapshot upload 15 seconds, because it runs inside a write tool. After an upload
  that took longer it lets 50 events pass before it tries again.
- A snapshot is accepted only when its content follows the reducer rules (§4.3, §4.5). Any edit
  credential may store one, so a reader refuses a snapshot it could not have produced:
  - every record key is an id of §1 (`validMemberId` for members, `validShortId` for labels, cards
    and column ids); `createdBy`, `by` and `assignees` follow the same rule, `ai` included;
  - text the reducer stores trimmed is trimmed, non-empty where it is required, and within its
    §4.3 limit: room, member, label, column and card names, checklist items, card links (URL and
    title); a comment has 1 … 5 000 code points after trimming, a card description at most 20 000;
  - a label colour is one of the nine, and no two labels share a `labelKey`, except names that
    hold U+FFFD: older browsers stored names that differ only in a lone surrogate, which now read
    as the same text (§4.2), and their rooms must still open;
  - a card's `columnId`, every label on it, every `blockedBy` (never the card itself) and every
    assignee point at an entry of this state; no list repeats an id; checklist item ids, comment
    ids and link ids are unique in their card; a link URL passes the link rule;
  - every time (`createdAt`, comment, history and audit `at`) is an integer 0 … 8.64 · 10^15, the
    range of a JavaScript `Date`; every other number is an integer of at most 2^53 − 1;
  - `startDate` and `dueDate` are calendar dates, and `startDate <= dueDate` when both are set;
  - a card has at most 100 history entries, the room at most 2 000 audit entries.
  Card and column counts are **not** checked: the limits may be lowered later and existing cards
  always stay (OQ-21). Go `LoadState` must apply the same rules before it uses a snapshot (P3-11).

### 6.4 AI connection — `/api/v1/ai-connection`

The sealed record of one AI connection; the names of the values are those of §9.2. The rules of §6.6
hold for every request.

| Request | Body → Response |
|---|---|
| `POST /ai-connection` | `{room, roomSecret, connectionId, tokenHash, wrapped, mine, list}` → `201 {"version":1}` |
| `GET /ai-connection` | → `{connectionId, version, mine, list, lastUsedDay, signedIn}` (`YYYY-MM-DD`, or `null` when no AI app used it yet; `signedIn`: the connection has a sign-in, §12, which an app gets with its first tokens) |
| `PUT /ai-connection` | `{ifVersion, list}` → `200 {version}` |
| `POST /ai-connection/token` | `{ifVersion, tokenHash, wrapped, mine, list}` → `200 {version}`; the old token stops at once, and a sign-in with it: its key is deleted |
| `POST /ai-connection/secret` | `{ifVersion, newAuthHash, mine}` → `200 {version}`; the old `auth` stops at once |
| `DELETE /ai-connection`, optional `?ifVersion=<version>` | → `204`; with `ifVersion` only that version (§6.6) |

### 6.5 A person's list — `/api/v1/my-boards`

The sealed record behind a personal code (§9.3). The rules of §6.6 hold for every request.

| Request | Body → Response |
|---|---|
| `POST /my-boards` | `{room, roomSecret, list}` → `201 {"version":1}` |
| `GET /my-boards` | → `{version, list}` |
| `PUT /my-boards` | `{ifVersion, list}` → `200 {version}` |
| `POST /my-boards/code` | `{ifVersion, newAuthHash, list}` → `200 {version}`: replaces the hash of `auth` and the list in one transaction; no creation or storage limit applies, only the one for new codes (§6.6) |
| `DELETE /my-boards`, optional `?ifVersion=<version>` | → `204`; with `ifVersion` only that version (§6.6) |

**Retired codes.** `DELETE` and `POST …/code` keep the old hash and the day for 365 days (at most
10 000, the oldest leave first). Every request with a retired `auth`, `POST` included, →
`410 gone` "This code was replaced or deleted."

**A long list is sent in pieces**, with `Content-Length`. When it is replaced or deleted in the
meantime, the answer ends before that length; the client then reads it again.

### 6.6 Rules of both sealed records

- **Bearer:** `Authorization: Bearer <b64u(auth)>` on every request, and no id in a URL. The server
  stores `hash(auth)`. A missing or malformed bearer → `401 unauthorized`. An unknown `auth` →
  `404 not_found`, charged to the strict address budget (not for the `POST` of a new record), like a
  missing bearer and a retired code. A request that succeeds is charged to the link budget (key: the
  record; an AI connection keeps its budget when `auth` is replaced) and the address budget.
  Every response has `Cache-Control: no-store`.
- **Versions:** a record starts at version 1 and every write raises it by one. `ifVersion` that is not
  the stored version → `409 conflict`, and nothing changes. Only a `DELETE` may leave it out. A hash or a
  connection id that is in use already → `409 conflict` too, with a message that says so.
- **Proof for a new record:** `room` and `roomSecret` name a link of a room that exists on this server:
  the owner link for an AI connection, any link for a person's list, never an API token. The `POST` is
  charged to the strict address budget before its body is read. A proof that fails →
  `403 forbidden` "This needs a board that exists on this server.", the same for an unknown room and a
  wrong secret. The proof is no room activity and is never stored or logged.
- **Limits:** new records of a kind within 24 hours: 10 per address and 5 per proof room, counted in
  memory → `429 rate_limited` with `Retry-After`. Proofs with a view link have a count of their own, also 5 per
  room: who has only that link cannot use up the one for the edit and owner links. New codes (`POST /my-boards/code`): 20 per address
  within 24 hours, because the server remembers a limited number of old ones for everybody → the same
  `429`. Records of a kind: `KANISHED_MAX_RECORDS`, default 1 000, expired ones not counted →
  `403 record_limit_reached`; the log warns at 80 %. A new record at the total storage limit →
  `507 storage_full`.
- **Bodies:** at most 256 KiB for `/my-boards` and 64 KiB for `/ai-connection`, within the server's
  memory share for uploads. A blob is base64url with the version byte 0x01 and at most as long as the
  longest plaintext of its purpose (§3.1) gives, else `413 payload_too_large`; the server cannot check
  more.
- **Storage:** tables `ai_connections` and `my_boards` in `/data/instance.db` (primary key
  `hash(auth)`, without a row id) and `retired_codes`. They hold no room id, name, address or exact
  time. `ai_connections` also has the sign-in key and the step number of an AI app that signed in (§12). The
  key opens nothing without a token that the AI app has. The first step is random, so one file says nothing;
  two copies of it show how often a sign-in was renewed in between.
  Sealed content and sign-in keys that were replaced or deleted are overwritten, and the WAL is emptied
  after each such change. At most an old hash or connection id can stay in an unused part of the file until
  SQLite writes there again.
- **Expiry:** an AI connection has the day of its last `/mcp` call (`lastUsedDay`) and of its creation
  or last write; it is deleted 90 days after the later one, and a `GET` changes neither. A person's list
  has the day of its last authenticated request and is deleted after 365 days without one. A day is
  written at most once a day; a write that fails is logged and does not fail the request. Expiry runs one
  hour after the start, so that a clock that is wrong at the start can be set right first, and then once
  a day, but never while the clock is in doubt (§8). An expired record is refused before that too:
  `404 not_found`, but while the clock is in doubt
  `503 storage_unavailable` on every route of §6.4 and §6.5, because a browser takes `404` as final. Such a `503`
  also answers the `POST` that would replace the record, and it is charged like a request that succeeds. A new AI
  connection with the connection id or the token hash of an expired one is `409 conflict` in that time.
  `/mcp` answers `401` for such a connection as always.
- When the server cannot use `instance.db` (damaged, or written by a newer version), it leaves the file as
  it is and logs why. Every request of §6.4 and §6.5 with a well-formed
  bearer is then `503 storage_unavailable`; rooms work as usual.
- A file from before sign-ins (version 1) is upgraded at the start. When the disk has no space for that, the
  server uses it as it is until the next start: everything works but the sign-in of §12, which gets `503`: a consent
  with `allow` and every token.
- Restoring a backup of the server brings back links, tokens, codes and sign-ins that were replaced or ended
  since. What to do then is in [DESIGN.md](DESIGN.md#timer--persistence).

## 7. Server-Sent Events

`GET /rooms/{id}/stream?after=<seq>`, header `Authorization` (the web app uses `fetch` with a
streaming body, not `EventSource`, so it can send the header).

```
event: event
data: {"seq":43,"id":"…","actor":"link:edit","ts":…,"blob":"…"}

event: presence
data: {"actor":"link:edit","blob":"…"}

event: room
data: {"expiresAt":…,"inactivityDays":30,"webConnectorActive":false,"webConnectorSince":null}

event: reset
data: {"lastSeq":500}

event: burned
data: {}

: keep-alive
```

- The stream starts with the comment `: ok`, right after the headers: a browser may hand the
  response to the page only when the first body byte arrives. Clients ignore comments.
- First the server sends every stored event with `seq > after`, then one `room` message, then live ones.
- `after` missing = 0; an invalid `after` returns `400 bad_request`.
- **Reset** (`event: reset`): sent first when `after` is above the room's `lastSeq`. The room was
  restored from an older backup, so what the client has after `lastSeq` is gone and those numbers
  are given out again. The client loads the room again like the first time; the stream goes on
  with the events after `lastSeq`. A client that does not know the message ignores it.
- A change the server had answered can be missing from such a backup before its sender saw it on the
  stream. The web app takes the log for a restored one also when it ends below the `seq` of an
  answered change, when an event with another `id` stands at that `seq`, or when an own change stands
  below one that was sent before it. It loads the room again and sends every own change that is not
  among the loaded events once more, with the same `id` and blob; the server stores no `id` twice.
  - Own changes keep their order. When the connection is back and an answered change was not seen on
    the stream yet, the client reads the log before it sends the changes that wait.
  - A later own change can still be in the log before a missing earlier one. When both name the same
    thing (card, column, label or member), or when the later one was ignored, it is sent once more
    after the earlier one, with the same blob and a **new** `id`, unless it would change nothing then.
    A snapshot can cover the later one, so that the loaded events do not show it. Then the `seq` in the
    answer to sending it again tells, compared with where the earlier one was stored. That place counts
    only when the loaded log still holds the earlier one: when the snapshot covers it, the web app reads
    the log there once.
  - An answer can come late, from the time before the backup. When the client has read the log past its
    `seq` since it sent the change, and did not see the change, it sends the change once more.
- **Restored backup, and the log has grown since.** When others stored as many events as were lost,
  or more, before a client is back, its `after` is not above `lastSeq` and no `reset` comes. So a
  client remembers the event at its `lastSeq`:
  - Each time its stream opens, the web app reads that event again (`GET events?after=<lastSeq - 1>&limit=1`)
    and applies no event of the stream before the answer. A request that fails is repeated with
    backoff. Live events cost no request. `lastSeq` 0 has no event to compare. When this check has
    loaded the restored backup, the `reset` of the same stream does not load it a second time.
    When the board was loaded again after the stream was asked for, `lastSeq` can be below that
    `after`, and the stream leaves out the events between. The check then reads all events after
    `lastSeq` instead of the one. So it does while an answered change was not seen in the log.
  - Every page of a load or a catch-up of the web app also starts with the event it has last.
  - When another event stands there, the client loads the room again as after a `reset`, own changes
    included. The web app and the bridge (§6.3) compare `id` and `ts`: a change that its sender sent
    again after the restore keeps its `id`, can get its old `seq` and has a new `ts`.
  - When the event is not there any more (deleted, §6.3), nothing shows whether the log is the same.
    The web app loads the room again, but sends no answered change once more.
- A client that cannot keep up (more than 256 queued messages, or the furthest behind when all
  streams together hold too much) is disconnected; it reconnects with `after=lastSeq` and loses
  nothing.
- **Presence** (`event: presence`): the blob is encrypted with purpose `presence` and holds
  `{"v":1,"memberId","name","at"}` (`memberId` 11 b64u characters; `name` 0–40 code points after
  trimming, empty for viewers, who are shown as "Viewer"; `at` a number; extra keys ignored).
  Clients send it on open, every 20 s while the page is visible, and when it becomes visible
  again. A visible page that hears from somebody who was not in its list answers once, so that
  whoever joins, or comes back after their entry was forgotten, sees at once who is there; after a
  reload they are still in the lists and wait for the next message of the others. With n people online
  the page waits a random moment and at least n × 0.7 s since its last message, answers everybody who
  came meanwhile with one message and starts its 20 s again: all pages together stay under the limit
  of a link. Receivers list a member as online until 60 s after the last message (receipt time, not
  `at`), and forget the entry then. `actor` is set by the server and decides who is meant: only a
  message from `link:edit` or `link:owner` speaks for the member in `memberId`; any other sender is
  shown as "Viewer", whatever id and name the blob holds. Receivers ignore a message whose `at` is more than 10 minutes
  before their own clock (a replay, or a clock far behind). Browser only; the server relays and
  never stores it. `POST presence` body ≤ 2 KiB, blob ≤ 1 024 characters.
- Presence posts count against their own budget per link and room. Token requests count
  against the token budget. Each stream connection counts once when opened.
- The number of open streams is limited: 150 per client address, 200 per credential of a room, 350
  for the whole server. Above it `429 rate_limited` with `Retry-After`. Only `GET` opens a stream;
  `HEAD` is `405 method_not_allowed`.
- Keep-alive comment every 25 s. Headers: `Content-Type: text/event-stream`, `Cache-Control:
  no-cache`, `X-Accel-Buffering: no`; flush after each message.
- **Burned** (`event: burned`): the room was deleted (§8). It is the last message; the stream ends after it.
  Messages that waited for a slow client are dropped for it. A stream that is still sending stored events
  can end without it.
- On `burned`, or on `404 room_not_found` from any request about the room, the client stops all requests for
  it and shows that the room no longer exists. The answer is the same for burned, expired and unknown rooms, so
  the page names both ways. `401`, `403` and `404` are final only with the server's own error code (`unauthorized`,
  `forbidden`, `room_not_found`, §10). Any other body with that status comes from a proxy in front
  of the server, and the client reconnects with backoff.
- A link reset or a token revoke ends the credential's streams at once, also one that is just being
  opened (`401`) or still sends stored events: nothing stored afterwards reaches it.
- A link reset (§6.1) closes every stream of that link role; its client reconnects, gets `401`,
  stops and shows "This link was replaced". Every other role's streams stay open and get a `room` message.
- **Room** (`event: room`): what the room info (§6.1) says about the timer and the web apps, sent once when a stream
  opens, right after the stored events, and when a `web`
  token is created or revoked, after a link reset and after a change of the timer. So a client that had no stream
  while something changed learns of it when it is back. The message itself does not name the reset: a page of the
  owner that shows the links reads their versions again.
- Reconnect: exponential backoff 1 s → 30 s with jitter, resume with `after=lastSeq`.

## 8. Timer and burn

The server deletes expired rooms by itself, and the owner link can burn a room (`DELETE /rooms/{id}`, §6.1).

- `expiresAt = lastActivityAt + inactivityDays` (default 30; allowed 7, 30, 90, 180).
  `lastActivityAt` changes only on the activities listed in §6 ("Room activity"), written at most
  once per minute per room.
- **Unused room:** a room counts as unused while `lastSeq ≤ SetupEventCount` — the number of
  events the web app posts when it creates a room (`room.created` and the creator's
  `member.joined`; Go constant `room.SetupEventCount`, 2). An unused room expires
  `KANISHED_UNUSED_ROOM_TTL` (24 hours) after its last activity instead of after `inactivityDays`. The
  server cannot read events, so every further one makes the room a used one, whoever stored it: also the
  join of a second person or of an agent.
- **What the web app shows:** it works the time out by itself, because asking would be room activity and an idle
  tab would keep its room for ever. `expiresAt` of the room info or of the newest `room` message (§7) counts, or
  the `ts` of the newest event in the log + `inactivityDays` when that is later. While `lastSeq ≤ 2` only
  `expiresAt` counts: the time of an unused room is a setting of the server.
  - It counts on the server's clock, not on the one of the device: the answer to `GET` and `PATCH /rooms/{id}` is
    room activity itself, so its `lastActivityAt` is the time on the server at that moment. The time left is
    never shown as more than `inactivityDays`.
  - A visit of somebody else who changes nothing, and a call of an AI agent that only reads, are not known to an
    open page. The room then lives longer than the page says, never shorter. A change of the timer that the
    page misses while its stream is away shows when the stream opens again (§7).
  - An answer to `GET` or `PATCH` can arrive after a `room` message that is newer. A change of the timer is room
    activity, so the one that counts from the later activity is the newer one: `expiresAt - inactivityDays`, or
    `expiresAt` in an unused room.
  - Around 24 hours it says "24 hours", never "1 day": a page knows the server's clock only roughly.
  - With fewer than 7 whole days left the board shows a warning, except in an unused room.
- **Sweep:** every 10 minutes the server looks at all rooms and deletes those with `expiresAt` at or
  before now. Right before it deletes one it reads the room's times again, and requests for the room wait
  from that look on until the room is gone (`404 room_not_found`) or stays. So a room is never deleted after
  the server answered a room activity (§6) in it with success, and one that a request uses at that moment
  waits for the next sweep. A file that it cannot read, or that a newer version wrote, is never deleted.
  Looking at a room changes nothing in its file.
- **Clock in doubt:** the clock of a machine can be wrong after its start, and it can be set while the
  server runs. In the first hour after the start, and for one hour after the clock moved by more than a
  minute against the time that passed, the server deletes nothing for its age: no room, no sealed record
  (§6.6) and no old `web` token (§9.1). A machine that slept looks the same. So a room lives up to about
  an hour longer than `expiresAt` says after a start, and else up to about 10 minutes. `lastActivityAt` never
  goes back: use while the clock is behind it does not count, and one visit while the clock is far ahead keeps
  the room for that much longer.
- Burn and expiry use one path: close the room, delete its file (and `-wal`, `-shm`), drop all
  credentials, send `burned` to open streams. Afterwards every request for the room returns
  `404 room_not_found`. A request that is using the room at that moment finishes, and the files go when it ends.
- **Files that stay:** when a file cannot be deleted, the room is gone for everybody at once and the server tries
  again every minute and when it stops. If that never works, the room is there again after the next start.

## 9. API tokens, AI connections and personal codes

### 9.1 API tokens

An API token is a credential of **one** room for one AI agent. There are two kinds:

- **`local`** → bridge. The person copies this string, which is shown once:

  ```
  kan_local_<b64u(JSON)>      JSON = {"u":"https://host","r":"<roomId>","t":"<tokenId>","s":"<b64u(S)>","k":"<b64u(K)>"}
  ```

  `kanished mcp` takes it in the environment variable `KANISHED_TOKEN`, or as
  `--token kan_local_…` (which wins when both are set). The bridge calls the HTTP API with
  `Authorization: Bearer <b64u(S)>` and decrypts with `K` locally.
- **`web`** → a board of an AI connection (§9.2). It has no string of its own: its id, its secret and the
  room key are an entry of the connection's sealed list, and it works only behind `/mcp`: every room
  route refuses it (§6.1).

The older string `kan_web_<b64u(JSON)>` with the same JSON is **retired**: no server accepts it. Parsers
still know it, only to say what to do instead. Nothing makes one any more.

- The token's member id is `tok_<tokenId>`; creating a token also posts `member.joined`
  `{memberId:"tok_<tokenId>", name:<token name>, kind:"agent"}`.
- A change with `by = tok_<tokenId>` counts only when the server-assigned actor is
  `token:<tokenId>` (§4.5 rule 18), except the creator's `member.joined` for the token.
- A board that moves to a fresh room takes the names of its agents with it, not their tokens. Each agent is
  a member with a new `tok_` id that belongs to no token, so it is shown as an agent whose token was revoked.
- Only the owner link creates `web` tokens (OQ-08) and changes their rights (§6.1); every edit link can
  revoke them. Tokens have no burn right (OQ-10).
- **A `web` token ends 90 days after its last use**, or after its creation when it was never used.
  From then on it counts as revoked everywhere: authentication, token list, token limit and
  `webConnectorActive`. Nothing brings it back; its name is deleted when the next token is created. While
  the clock is in doubt (§8), as in the first hour after the start, a new token ends no other one for its age,
  and the old token works again when it is right.
- `webConnectorActive` is `true` while the room has at least one active `web` token.
- `webConnectorSince` stays set after the last `web` token ended (OQ-09). Creating or revoking a
  `web` token sends a `room` message (§7) to the room's open streams.
- **Token name:** `nameBlob` is encrypted with purpose `token-name`; plaintext
  `{"name":"<1–40 code points, trimmed>"}`. The web app limits the name to 40 code points,
  because the same name is posted as the token's member name (member name limit, §4.3).

### 9.2 AI connections

One AI connection lets one web AI app (claude.ai, for example) work on the boards a person chose. The
person gives the app one token, or the app signs in (§12); boards are added and removed later without touching
the app. The formats, the routes (§6.4), `/mcp` (§11.2), the page (§9.6) and OAuth (§12) are in the code.

| Value | Made from | Held by |
|---|---|---|
| `c` connection id | 16 random bytes, `b64u` (22 characters) | browser, server; not secret |
| `X` manage secret | 32 random bytes | browser, the person's list (§9.3) |
| `auth` | `HKDF(X, "kanished ai v1", "manage")` | browser; the bearer of `/api/v1/ai-connection`; the server stores its hash |
| `M` owner key | `HKDF(X, "kanished ai v1", "owner")` | browser |
| `T` call token | 32 random bytes | the AI app; the server stores `hash(T)` |
| `W` wrap key | `HKDF(T, "kanished ai v1", "wrap")` | derived during a call; for an app that signed in: sealed in its tokens, and at most 60 s in the server's memory for a code (§12) |
| `L` list key | 32 random bytes, new with every token | browser; the server in memory during a call |

- **Token string:** `kan_ai_` + `b64u(T)`, exactly 50 characters. It names no server, room or key.
- `wrapped` = seal(`W`, `c`, `ai-key`, the 32 bytes of `L`) and `mine` = seal(`M`, `c`, `ai-owner-key`, the
  32 bytes of `L`): two copies of the list key, one for a call and one for the person's browser.
- `list` = seal(`L`, `c`, `ai-list`, the padded JSON of §3.1):

  ```json
  {"v":1,"boards":[{"r":"<roomId>","t":"<tokenId>","s":"<b64u(S)>","k":"<b64u(K)>","n":"<board name>"}]}
  ```

  `s` is the secret of the room's `web` token `t`, `k` the room key. `n` is the name the board had when the
  entry was written: trimmed (§4.3 "Trimming"), 0 to 100 code points.
- 0 to 20 boards, no room twice, plaintext at most 16 384 bytes. All five fields of an entry are required.
  A `v` other than 1, an invalid entry or a room twice: the **whole** list is refused.
- Unknown fields are ignored by the server and kept by a browser that rewrites the list.
- A new token makes a new `T` and a new `L`. A new `X` (after a new personal code) keeps `T` and `L` and
  replaces `auth` and `mine`.
- **What the server can read:** nothing while no call runs. When an AI app is connected with OAuth (§12), `T`
  is in memory only while the consent request runs. `W`, which opens the list only together with the server's
  file, is kept in memory for at most 60 s for the code, and after that only sealed inside the tokens that
  the AI app holds. During a call the server holds `T` or an access token, `W`, `L`, the list and
  the board that the call opens, in memory only. Never log, store or put into an error: `T`, `W`, `X`, `auth`,
  a token, a code, a key, an entry of the list. Of all
  these only the sign-in key of §12 is in the file as it is.

### 9.3 Personal code and the person's list

A person can save one code that opens the list of their boards on every browser. The formats are in the
code since P3-16; the browser keeps the list in step since P3-20, and the screens are there since P3-21.

- `P` = 16 random bytes. **Code** = Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`, 5 bits per
  character, highest bit first) of 140 bits: the 128 bits of `P`, then the first 12 bits of
  `SHA-256("kanished code v1" || P)`. 28 characters, shown as 7 groups of 4 joined by `-`.
- **Reading a code:** upper and lower case ASCII letters are the same; `O` reads as `0`, `I` and `L` as `1`;
  spaces (0x20) and `-` are ignored anywhere. Any other character, another length or wrong check bits:
  refused (`bad_code`) before a request is sent. The 12 check bits let 1 mistake in 4 096 pass.
- `auth` = `HKDF(P, "kanished code v1", "auth")` (the bearer of `/api/v1/my-boards`) and `key` =
  `HKDF(P, "kanished code v1", "key")`. The browser never sends `P` or `key`.
- QR code and link: `https://<host>/my-boards#c=<28 characters>`.
- `list` = seal(`key`, record id, `my-boards`, the padded JSON of §3.1):

  ```json
  {"v":1,
   "boards":[{"r":"<roomId>","k":"<b64u(K)>",
              "l":{"view":[at,"<secret>"],"edit":[at,"<secret>"],"owner":[at,"<secret>"]},
              "m":[at,"<memberId>","<member name>"],"n":[at,"<board name>"]}],
   "gone":[{"r":"<roomId>","at":0}],
   "ai":[{"c":"<connection id>","x":[at,"<b64u(X)>"],"n":"<name of the AI app>","u":"<return address>","at":0,"off":true}]}
  ```

| Field | Rule |
|---|---|
| `at` | integer milliseconds 0 … 2^53 − 1, set only when that one value is set (below) |
| `l` | only the roles the person has a link for, and no other name. The secret is `b64u` of 32 bytes, or `""` for a link the server refused. It is empty only when `m` or `n` is there (§9.4 rule 3) |
| `m` | missing until the person joined; a person's own member id (11 characters, §1; never `ai` or `tok_…`), name trimmed, 1 to 40 code points |
| `n` of a board | may be missing; trimmed, 0 to 100 code points |
| `gone` | rooms the person removed, with the time |
| `n` of an AI app | trimmed, 0 to 100 code points |
| `u` | the exact return address of the AI app (§12), at most 2 000 code points, or `""` |
| `off` | `true` when the connection was disconnected, else missing |

- **The link in use** is the one of the highest role (owner, edit, view) whose secret is not empty. A
  board without one opens nothing, and a browser does not add it to its rooms.
- **A new `at`** is `max(own clock, 1 + the largest at known for this room or connection, gone included)`,
  at most 2^53 − 1. Opening a board changes no `at`; only opening it by a link does (§9.5).
- **Reading:** a `v` other than 1, a missing field, another shape, an invalid entry, or a room twice in
  `boards`, twice in `gone` or a connection twice: the whole list is refused and nothing is written ("Your
  list was saved by a newer version of Kanished. Reload this page."). Unknown fields of the list and of an
  entry are kept and written back.
- **Limits** are checked before a write, never while reading or merging. First these are left out, the
  oldest first (same time: the smaller id first): every `gone` above 200; boards with an empty `l` while
  there are more than 200 boards (their time is the larger `at` of `m` and `n`); `off` entries while
  there are more than 20 `ai` entries. Then: at most 200 boards, 20 `ai` entries and 184 320 bytes. Over
  a limit nothing is written and no board with a link is dropped: "Your list is full. Remove a board from
  it to save again."

### 9.4 Merging two lists

`merge(a, b)` of two person's lists is a pure function without a clock. It is commutative, associative and
idempotent: browsers that merge the same lists in any order end with the same one. "Text" is the
`JSON.stringify` text of a value, compared by UTF-16 code units (JavaScript `<`).

1. Per room, `gone` is the larger `at` of both sides. The merge never drops a `gone`.
2. `l.view`, `l.edit`, `l.owner`, `m` and `n` are merged each alone: the value with the larger `at`; at the
   same `at` the larger text.
3. Then every one of these values with an `at` ≤ the `at` in `gone` is removed. A board with nothing left
   in `l`, `m` and `n` is left out. One that has only `m` or `n` left stays in the list without a link: the
   person removed the board on one device while another one joined or renamed it. It counts as removed
   everywhere, but its later values must not get lost, or the result would depend on the order.
   Only the limits of §9.3 take it out of the list.
4. `k` and the unknown fields of a board come from the side whose largest `at` in `l`, `m` and `n` (before
   rule 3) is larger, also when that side does not have the field. At the same `at` each is merged alone:
   the larger text, and a field that one side does not have comes from the other. (The room key of a room
   never changes, so `k` differs only when a list is damaged.)
5. `ai` entries are merged by `c`: `off` wins; `x` as in rule 2; `at` the larger; `n` and `u` the larger
   text.
6. Unknown fields of the list, of a `gone` and of an `ai` entry: each alone, the larger text; a field that
   one side does not have comes from the other.
7. The output is sorted by `r` or `c` (code units). Merging a list with itself sorts it and applies rule 3,
   and changes nothing after that.

### 9.5 What a browser does with the person's list (added by P3-20)

- **What the browser keeps:** `kanished.code.v1` in localStorage holds the code in use; `next`, a new code that
  the server has not confirmed; `nextAt`, when the last `POST` for a first code was sent (while it is missing
  the server cannot have the list, so no `GET` is sent before the `POST`); `saved`, whether the person has the
  code; `ended`, the server does not have the list any more; `refused`, the error code when the server refused
  the last new code; `list`, its own copy of the list as it was at the last sync; `todo`, the changes that are
  not in the list yet; `sending`, what of `todo` went out with the last write, with the times it got, until the
  answer is here; `only`, the ids of the rooms and AI connections that stay on this device; and `id`, a
  random name for the list, which never leaves the browser: it stays when the same list gets a new code, and
  another list gets another one; and `unsaved`, the code of a list that has ended, when the person had not saved
  it. It is shown until another code is in use or the person goes on without one, and it is never sent by
  itself. Only `list` is merged with the server's list, never `kanished.rooms.v1`. What a
  newer version stored is never written over.
- **One write at a time:** a browser changes `kanished.rooms.v1`, `kanished.code.v1` and `kanished.ai.v1` (§9.6)
  only under the short Web Lock `kanished.storage`: read, change and write are one step for all its tabs. Before the
  read it waits, for at most a second, until this tab sees the last change of the others: a random id of it is in the
  IndexedDB database and in the localStorage key `kanished.mark` (DECISIONS.md D-044). It is the
  innermost lock (the order is `kanished.ai`, `kanished.code`, `kanished.storage`) and is never held during a
  request. When the browser gives no such lock, or not within 5 seconds, it writes without it: a board has to open
  then too. A key leaves the address of the page only after its board is stored.
- **When it syncs:** when the page opens, when it comes back into view or the connection comes back, a
  second after a change on this device, and every 5 minutes while the page is in view. A page that comes back
  into view less than 10 seconds after the last sync waits until these 10 seconds are over. It never waits for
  a sync before it opens a board, and a sync that fails takes nothing away. One sync runs at a time in a
  browser, across its tabs (Web Locks, `kanished.code`).
- **Every write is `GET`, merge, `PUT` with the version of that `GET`.** On `409`, or when the answer got
  lost, again from the `GET`, at most 5 times, then at the next sync. The limits of §9.3 are applied to the
  merge first: that reduced list is compared with the server's list, written, and kept as the browser's own
  copy. Nothing is written when it equals the server's list.
- **A change on this device** (a board is created, opened by a link, renamed, joined or removed) is noted in
  `todo` before the room is written. When the note cannot be saved, the room is not written either, except a
  new board and a link of a higher role that the next sync finds without a note. When the list has a link of
  a lower role for the board, the sync asks `GET /rooms/{id}` with such a link before it goes into the list. It is
  refused: this device takes the link of the list. No answer: it waits. A board that is opened
  from this device, not by a link, and was removed while it was loading is not saved again. A noted value
  carries no `at` of its own but the largest `at` that this browser knew for that value. The sync adds it to
  the merged list with a new `at` (§9.3). When the list has a later value that this browser did not know, the
  change gives way:
  - A removal gives way to a link that is later than all this browser knew: the board stays.
  - A link is not decided by time: the browser asks `GET /rooms/{id}` with its own link. It works: it goes into
    the list. It is refused: the link of the list stays. No answer: the whole board waits for the next sync.
  - A name and a member name give way. A new name never brings back a removed board: when the list says that
    the board was removed, the change is dropped, also one that was noted while the list was on its way.

  A later change of the same value on this device knows the time of the earlier one, so it does not give way to
  it. When the answer to the write got lost, the next `GET` shows it: a value that is in the list with just the
  time in `sending` is from this browser, and its copy of the list gets that value. One case is not decided: a
  board that is new to the list, whose write arrived without an answer, and that another device removed before the
  next `GET`. It comes back into the list, because the note of a person who opened it by its link again after
  that looks the same. The person can remove it once more. And a write that reaches the server only
  after that next `GET` can bring back a board that was removed in between, or an older name, once.

  Opening a listed board by its link gives that link a new `at` too, so that an older removal on another
  device, which did not know that, does not win. A noted link brings the name and the member of the room with
  the time 0: they count only in a list that has none, because a removal took them out with the board.
- A board that comes from the list becomes a room of this device: `host` = this origin; link and role = the
  link in use; `name` = `n`; member = `m`, else a new member id, an empty name and `joined: false` (with a view
  link only the id is taken); `addedAt` = the `at` of the link in use; `lastOpenedAt` = 0, until the board is
  opened here: the start page says "Not opened here yet" and orders it by `addedAt`; `ownerKeySaved: false`,
  `ownerKeyReminderOff: true`.
- A room the device already has: the room key never changes, so an entry with another `k` is ignored on this
  device. Link and role are replaced only by a link of the list with a role that is not lower, after
  `GET /rooms/{id}` with its secret worked and named just that role, unless the present link was refused. An owner
  link is never replaced. With such a link the room also takes the member and name of the list when nobody joined on
  this device yet, so nobody is asked for a name twice. That request counts as a use of the board, so it is sent only for a link that differs,
  and once per page for one that was refused. A device that knows from the same sync that its present link is
  refused, and the list has another one with a role that is not higher, takes the link in use of the list at once,
  also a view link: its own one must not get into the list as the link of a higher role. When the join link of
  the list was refused and the view link of this device works, the list gets that one and `[at, ""]` for the
  refused one, like a change on this device; an owner link in the list is never emptied. The name follows. A device that
  joined keeps its own member id and name; an open board never changes them.
- A room in `only` is never uploaded, changed or removed by a merge, and removing it writes no `gone`. It leaves
  `only` when the arriving list opens the same room at least as well, because another device added it: nothing
  of this device was uploaded for that, and from then on it is a board of the list like every other. A `gone`
  that arrives removes the room from this device, unless the list has a link in use for it, or the list never
  had a link as good as the one of this device: then the room stays and goes into `only`. When the list has, or
  had before the `gone`, another link in use of the same or a lower role, the browser asks `GET /rooms/{id}` with
  its own link, unless that is an owner link: a refused one is no better than that of the list. No answer: the room
  stays in `only`. One that works is asked for once per page and link of the list.
- **AI connections** go both ways by §9.4, with one exception. A disconnected one leaves a list only when that
  has 20 `ai` entries, and a connected one never does (§9.3). So one that the browser's own copy has and the
  server's list with 20 entries does not have was disconnected, unless `GET /ai-connection` with its `X` still
  finds it (then that list is an older one, and the connection counts as a new one of this browser): it is not
  added again, and it ends in this browser too. When the server's list has fewer entries, the server was set back:
  the connection is added again, while there are fewer than 20 active ones. An `off` that arrives counts in this
  browser before the limits of §9.3 are applied, and one that is not in the list yet stays in `kanished.ai.v1` in
  addition to the 20 entries. When this browser cannot save the end of a connection that the full list does not
  have, the connection goes into `only`, so that it does not get into the list again.
- A connection in `only` is never uploaded or taken from the list. It leaves `only` when the arriving list has
  it, because another device added it, except one that the person removed here (§9.6). The boards that it opens by
  then stay open to it, also one in `only`: whoever has the code can open them. A new one that opens a board in
  `only` goes into `only` before it is stored itself, and such a board is not opened to a connection of the list,
  because the `X` in the list opens every board of the connection. Before a board in `only` is opened to a
  connection in `only`, the browser reads the list, to see whether that has the connection by now; when it cannot be
  read, the board is not opened. One case is left: "Only copy the boards" (§9.6) can put a board into `only` that
  a connection of the list still opens, because the board was removed from the list and not closed for the app;
  whoever has the code can then open it through that connection. With more than 20 active
  ones together the newest stay on their device and the boards go on.
- `401` for a view or join link: read the list once and try its other links, the highest role first. One
  counts as working only when the server names the role it has in the list. When a link of a lower role
  works, set the refused one to `[at, ""]`. An owner link is never emptied. For a room in `only` this holds
  when the sync just before took it out of there. A link that this sync gave to the room is asked for too, and
  when it is refused the others follow. When the board was open, or the page asked for the name, the page of the
  refused link comes at once, the browser looks in the background, and the page then offers to open the board.
- **"Remove from this device" on the page of a refused link** is about that link. When this device has got another
  one since, nothing is removed and the board opens. When the list has any other link of the board, also one of a
  lower role, only the record on this device goes, without a `gone`; a link that the server refused in this page
  too does not count. The board leaves `only`, the list gets `[at, ""]`
  for the refused link when that is of the higher role, and the next sync brings the board back with the other link.
  Otherwise, and when the refused link is the owner link of the list, it is a removal like any other.
- **The browser asks before a board leaves the list** (P3-21): "Remove from all your devices?" when the removal
  goes to the list, "Remove from this device?" when it changes this browser only (no code in use, a room in `only`,
  a room of another server). When another tab changes which of the two is true while the question is open, it asks
  again. The page of a refused link asks only in the first case.

### 9.6 Order of steps in the browser (added by P3-19 to P3-21)

**AI connection (P3-19)**

- **Connect:** keep `X` locally, create the room tokens (`POST …/tokens`, then `member.joined`), then
  `POST /ai-connection`. When a step fails: revoke the tokens that were made, remove `X`, say what
  happened and name a token that could not be revoked.
- **Change the list:** one operation at a time (set or remove the entry of one room) on a fresh `GET`, then
  `PUT`; on `409` again, at most 5 times. *Add:* the room token first; when the list cannot be written,
  revoke it again. *Remove:* revoke the room token first, then remove the entry; when only the list fails,
  say that access has ended and try again at the next visit. When the list has the board with another token
  by then, another browser opened it again: say so, not that access has ended. When the list does not have
  the board, it is written once more as it is: an addition that is still on its way, from any browser, then
  gets a `409` and cannot open the board later. *Change rights:* only
  `PATCH …/tokens/{tokenId}`. When the token is not there any more, the board stays closed until the person
  opens it again. Entries of other boards whose token or room is surely gone leave the list with the same
  `PUT` and never count against the 20.
- **New token:** `POST /ai-connection/token`.
- **Disconnect:** revoke every room token, `DELETE /ai-connection` with the version that was read, set `off`
  in the person's list. On `409` read again, at most 5 times, and revoke what is new. A token that could not
  be revoked is named.
- **`404` for the browser's own secret:** the browser first looks for a newer `X`: the one of its own
  `new-secret` step (below), then, with a personal code that the server confirmed, the one in the person's list
  after a sync. When that sync fails, or the code has ended, that is the error, and nothing is said about the app. When the list
  says `off`, the app is disconnected here too. Otherwise the `404` says only that this browser cannot
  manage the connection: it was deleted, or another browser replaced `X` and the app works on. The page says
  both, nothing is revoked without a click, and a token that the list may have is named. A disconnect that meets this `404`, also as
  the answer to its `DELETE`, is no success: the app stays on the page. When the person removes it there, the
  tokens in `known` are revoked and the browser forgets the connection; it does not set `off`, and with a
  personal code the connection goes into `only`, so that the list does not bring it back here.
- **A disconnect whose last answer got lost:** the step keeps the `X` with which the `DELETE` was sent. The
  disconnect is done, and `off` is set, when the server does not know that `X` any more and the person's
  list, read just before, has no other one. With a personal code every sync goes on with an unfinished
  disconnect, also while a new code waits, and so does disconnecting again. Until then other browsers get the `404`
  above and do not show the app as working.
  Without a code that the server confirmed there is no such list to ask: then the
  browser says that it cannot manage the app, and the person removes it from the page.
- **What the browser keeps:** `kanished.ai.v1` in localStorage holds `ai`, the connections in the form of
  the `ai` entries of §9.3, so that the person's list takes them over as they are; `known`, the rooms and
  token ids each list had when it was last read, used only when the server does not have the list any more;
  and `steps`, what is not finished. `T` is never stored. One operation runs at a time in a browser, across
  its tabs (Web Locks, `kanished.ai`).
- **A closed tab or a lost answer:** a step is stored before its request. A room token whose id the answer
  did not bring is found by its `nameBlob` in the token list. The next visit finishes a removal and a
  disconnect; it takes back a connection whose creation was not finished and a room token that no list
  has. A token that the list has after all stays, unless it was to be closed. Something counts as never made
  only when a look that worked did not find it 2 minutes or more after the request; the time alone never ends
  a step. A write to the list or the token without an answer is handled like a `409`: read again, and write
  only when the change is missing.
  Opening a board again ends the steps that would close its token. A step for a token `T` stays until the
  page has shown it, so the next visit can say that nobody saw it.
- **Ending access never waits for a note:** when the browser cannot store a step, a removal and a disconnect
  go on without it. Everything that opens a board needs its step first.
- **A board that this browser cannot close:** "End access" is offered only when this browser has a join or owner
  link of one of the boards that are named. For the others the page says that it needs one of these links. Of a board
  without such a link the browser first asks `GET /rooms/{id}` with the secret of the app's token, or with a random one
  when it does not know that secret. `404 room_not_found` says that the board was burned or expired, so nothing of it is
  open and it is not named; every other answer changes nothing.
- **Removing a board from the browser** ends no access. So the question before it names the connected AI apps that
  have the board in `known`, and says to end that first. Reading an app takes the boards whose token has ended out
  of `known`.
- **Apps and boards with the same name:** the page and the sign-in page show when each app was connected (`at`). A name
  that another connection in this browser has already is proposed with ` 2`, ` 3` and so on. Boards with the same name have
  the time this browser last opened them and their id beside the name, also in a sentence that names them; `list_boards`
  (§11) names the same id. A member whose name another agent of the board has too is shown with the kind of its token and
  the time it was made, as in "Active tokens", and with the first 4 characters of its token id when that is the same too.
- **An app without a sign-in:** `signedIn` is false when the app never fetched its tokens and also when its sign-in has
  ended. It is false for a moment after every consent too: the app fetches its tokens only then. The page says one
  sentence that is true for all three. While nobody is signed in it reads the app again after 2, 5, 10, 20, 40 and 62 s,
  because a code lives 60 s, and whenever the person comes back to the page.
- **What the page says:** a board counts as closed only when its token is not in the room's token list. When
  the answer to a change got lost, the page says that it does not know what the app may do, and it reads the
  rights again after 2 minutes, because the lost request can arrive after a newer one. After a failure the
  person's newest choice counts.

**Sign-in page (P3-08c)**, `/oauth/authorize` (§12)

- **Read first:** the page reads the request with `info`. Nothing is made before the person decided. With a personal
  code it syncs the list at the same time, and waits for that at most 3 s: a board or an app that only the list
  knows is then there. A sync that fails does not stop the sign-in.
- **Who asks:** what counts is the host of the return address as `new URL().host` gives it, never shortened. The
  name is only what the app says: it is shown without control and direction characters, cut to 40 code points, and
  as such. **Known** are exactly `https://claude.ai/api/mcp/auth_callback`,
  `https://chatgpt.com/connector_platform_oauth_redirect`, `https://chatgpt.com/connector/oauth/<id>` (one part of
  `[A-Za-z0-9_-]`), and `localhost`, `127.0.0.1` and `[::1]`. Every other address gets a warning and a second
  question before anything is made. On `claude.ai` and `chatgpt.com` with another path the page shows the whole address and
  says that the path is what it does not know. An address with a scheme of its own is shown as "an app on this device
  (`com.example.app:`)" and named by the scheme with its colon, so that `claude.ai:` does not look like the
  website. An address that this browser cannot open is a link that does not work.
- **Leaving:** the page goes to the return address by itself in three cases: after a **Connect**, which the person
  confirmed when the address is not known; after **Cancel**, when the address is known and there is nothing left to
  say; and with an error for the app before the person pressed anything, only when it is a known website. A program
  on this device gets a button then too: a link alone must not make the browser send a request to it. In every other
  case there is a button "Back to `<host>`": anybody can register an app, and a link to Kanished must not become a way
  to any website. It leaves with `location.replace`, so that Back does not show the page again.
- **Connect:** make the AI connection (above) with the return address as `u`. A known app is saved under the name it
  gives itself, every other one under its host, because all members of the boards see that name; on the two known
  websites with an unknown path the name is "Unknown app on `<host>`". A host of more than
  40 characters is saved as `…` and its last 39 characters, because its domain stands at the end. The scheme of an app
  with an address scheme of its own keeps its beginning: over 40 characters it is its first 38 and `…:`. Then sync once
  more, at most 3 s, so that the person's other browsers can manage the app, and then send the consent. `T` stays in
  a variable of the page until the answer is there. The step for `T` (above) ends only then: when the tab closes
  before, the API tokens page says that nobody is signed in.
- **A consent that fails** (no answer, `429`, `5xx`) is tried again alone, with the same connection and the same
  `T`. Every other refusal stays, so the connection is taken back. **Cancel** after a failed consent disconnects the
  app too, syncs once more (at most 3 s, so that the person's other browsers do not keep the app), sends `deny`, and
  names what it could not end. That is only what this page opened: a board that another app left open is not named
  here. A `deny` without an answer, or with `429` or `5xx`, is offered again alone.
- **The same boards again:** when connections with this return address have open boards, the page offers each of
  them with its name and its boards, the newest first, and one press gives that connection a new token (above) and sends the
  consent. "Choose boards" is always there too. It is never offered for a program on this device or an address with a
  scheme of its own, because such an address does not say which program it is. When a program on this device asks with the name of an
  app that is on the list of connected apps already, the page says so, with the time of connecting and where to disconnect
  it. That is true too when that sign-in was never finished. When the new token is made and the consent is given up, the earlier sign-in has
  ended, and the page says so. When the answer about the new token got lost, the page says that it may have ended.

**Personal code (P3-20, P3-21)**

- **A page acts only on the list it shows.** Another tab can have entered another code since. Saying that the
  code was saved, adding the boards of this device, deleting the list and stopping compare the `id` that the page
  showed, the last three while they hold the lock. A new code belongs to one `id` and to the code that it is to
  replace. When it is another one by now, nothing changes: "This browser uses another code now. Look at this page again."
- **First code:** the browser stores the code as `next`, makes the list with `POST /my-boards`, and only then
  shows the code, so that a second device finds the boards at once. The proof is a link of one of its boards in
  the list, the person's own boards first, at most 5. When the server refuses one with `403` or `429`, the next one
  is tried; a `429` is reported only when none works. After a lost answer, a `409` or a closed tab a `GET` with
  the same code shows whether the list is there. A clear refusal drops the code: nobody has seen it. When that
  happens in a later sync, the page says why; when it was the sync of another tab, it says only that the code was
  not saved. Until the person copied, downloaded or confirmed the code, the app
  reminds them. A first code that is given up before that, for example in another tab, can leave a list on the
  server whose code nobody has; it expires after 365 days.
- **New code in place of one in use:** show it; after it was copied, downloaded or confirmed (the password manager and
  copying by hand are no proof: the person says then that it is saved): store it as `next`, sync, then
  `POST /my-boards/code` with the list sealed for the new code (its key and its record id). Until the server confirmed it
  the old code is the one in use. No answer or `429`: every later sync tries again. After a `429`, which can last a
  day, the same sync writes the list under the old code, so the other devices go on. Another refusal: the new code is
  dropped, and the app says that it does not work. Trying again goes on with the same code. A refused one is forgotten
  when the person closes the dialog; one that waits is not: the page and every sync go on with it. When a sync has put
  it into use meanwhile, that is a success. A new code takes the place only of the code that was in use when it was
  made: when another new one waits or works meanwhile, the page gives this one up and says that it will not work.
  A known limit: when the first request gets no answer, the second one is refused, and the first one still
  arrives after that, the new code works although the app has said that it does not. The next sync then says that
  the list is not on the server any more. The boards stay in this browser, and the new code, when the person still
  has it, opens the list.
- **New `X` after a new code:** before that request the browser stores a step `new-secret` with a new `X`
  for every active AI connection of the list, except one that the person removed here (it is in `only`); when it
  cannot, the code is not changed. Once the new code is
  in use, each step seals the same list key for the new `X`, sends `POST /ai-connection/secret`, stores `X`
  with a new `at`, and the list is written once more. The AI apps go on working. A step that fails is tried
  after every sync under the new code, and until it is done the app counts as a change that is not in the list.
  From its request on the step also holds the `mine` that is replaced, because a token that nobody has seen yet is
  known by it. When the server refuses the new code, or the list ends or the browser leaves it while the new code
  still waits, the steps without a request go. The others stay, because the server may have that `X`, and so do
  those of an earlier new code that is in use (`due`): whoever has the replaced one can know the `X` before.
- **Enter a code:** at most one code per browser. "This code opens N boards." with three choices, none
  chosen in advance: **This is my code** (kept; boards added later join the list), **Only copy the boards**
  (the code is not kept), **Cancel**. When the code came by a link the page also says "Did
  someone else send you this link? Then do not choose “This is my code”: they could open every board you add to
  it." When another code is there already: it is no longer used here; two lists are never merged. The page says so,
  and when another tab took a code into use since, it asks again before anything changes. When the code that it
  named is not in use any more, there is nothing to ask again.
- **Only copying** adds the boards that are missing here. For a board that is here with another link it asks
  `GET /rooms/{id}` and takes the link of the list when that one is better, as a sync does. The page says how many
  boards were added or got a better link. Without a code in use the reminder to save the owner key is on for these
  boards when they have an owner link: nothing but this browser keeps it. With a code in use the added boards go into
  `only`, and a better link is a change for the list of that code.
- The choice goes by the list as it is at that moment, not as the page showed it: the browser reads it again while
  it holds both locks (below). When it cannot, nothing changes. The same when another tab took a third code into
  use after the changes of the old list were sent, or when the first code of this browser came into use meanwhile: the
  person can have saved it in another tab.
- After **This is my code**, all rooms and AI connections of this device that are not in the list go into
  `only`, also a room for which this device has a higher role than the list. When the list has another link in use
  of the same or a lower role, the browser asks whether its own still works, unless that is an owner link; if not,
  the room follows the list. A `gone` in
  that list removes nothing here. Nor does a removal that another device made before and sends later: for each
  room of this device that the list opens, the first sync gives the list's link in use a new `at`. An AI
  connection of the list that opens a room which would go into `only`, and which the list does not open, is a
  reason to refuse the code (`ai_board_here`): the person closes the room for the AI app first, on a browser
  that manages the app or on the board itself. For this the browser reads the lists of these connections with
  the `X` in the person's list; for one that it cannot read, `known` counts. An entry whose token is surely
  closed is no reason. All this waits for an AI operation that runs in another tab (`kanished.ai`, then
  `kanished.code`), because that one can open a room for such a connection. A refused code changes nothing,
  except that a connection this browser has too takes over a newer `X` that worked, so that the room can be
  closed here. A second question names them and asks whether they join the list; "no" leaves them on this device.
  "Yes" is for just the rooms and connections that it named: what went into `only` since stays there. It also
  wins over a `gone` and over a removal of this browser that is not sent yet. After "yes" the browser syncs and then
  looks whether the boards and the AI connections have a place in the list together; when one of both fails,
  nothing changes. After that they are changes like any other: an upload that fails is tried again by every sync.
  When the list has 20 `ai` entries, the end of a connection can be missing in it (§9.5), so the browser asks
  `GET /ai-connection` for each that the list does not have, and one that the server does not know stays in `only`.
- Once the new code is stored, it is the one in use, also when the browser cannot save the rooms or the sync after
  it fails: every later sync tries again, and the page says why.
- **Entering the code that is in use** is only a sync, also when another tab entered it after this page asked.
- **Leaving a code** (another code, or stop using it here): what is not in the list yet is sent first. When that
  fails, the browser asks before it goes on, also when another tab changed something at the last moment. When a new
  code was waiting, the message at the end begins with which of the two codes works, because this browser forgets
  both; when nobody knows it, or the list has ended, the message does not mention them. The boards stay in this
  browser. What is true for the AI connections of the old list after that:
  - After a change to a second code they are in `only` here, but the first list still has them: whoever has the
    first code can open a room that is opened to one of them later.
  - One that is disconnected just while the code is left may not be marked `off` in the old list: other browsers
    with that code say that they cannot manage it, although it has ended.
  - When the person goes on while a new code of the old list is not finished, one can keep an `X` that the
    replaced code knew, until it is disconnected.
- **Delete my list:** the browser syncs first, so that a board or a better link that only the list has comes into
  this browser. When that fails, nothing is deleted. Then `DELETE /my-boards`; the boards stay in this browser. A
  list that the server does not have for the code is only forgotten, and the page does not say that it was deleted but
  the text for a list that is gone (below): another device can have given it a new code. The same when the answer to
  the first `DELETE` got lost and the second one finds no list, because nobody knows which of the two ended it.
- **The reminder to save an owner key comes back** when a browser leaves a code, deletes the list or learns that it
  ended: `ownerKeyReminderOff` becomes `false` once for each room of this device whose owner link the list had, with
  `ownerKeySaved: false`. Until then the code opened that room as well; now the browser relies on its own copy. A
  room in `only` keeps its setting.
- **`404` or `410` for the code in use:** stop syncing, keep all boards, never `POST` by itself. A code that the
  person has not saved is not deleted because of such an answer: it goes into `unsaved`, and the start page
  and `/my-boards` show it, in case the server has the list again later. "Your list is
  not on this server any more. It was deleted, replaced by a new code, or not used for a year." with "Enter my
  new code", "Save my boards with a new code" and "Go on without a code", which forgets the old
  list and the code that was not saved. An old code is never used again. What is in `only` does not go
  into that new list. When nothing else is left, the browser says so ("Add them to your list first."); adding
  them sends nothing then, and the next new code takes them along. The new list starts from what is on this
  device: nothing that only the old list had goes into it. A removal or a new name that was not sent before the
  code ended is given up without a question when the person enters the new code: a board removed here comes back,
  and can be removed once more.

## 10. Error codes

| HTTP | `code` | When |
|---|---|---|
| 400 | `bad_request` | malformed JSON, missing or invalid field (message names the field) |
| 401 | `unauthorized` | no or unknown credential |
| 403 | `forbidden` | credential's role is not allowed; a `web` token on a room route (§6.1); a proof that fails (§6.6); a consent sent by another website (§12) |
| 403 | `create_password_required` | room creation needs the password |
| 403 | `room_limit_reached` | `KANISHED_MAX_ROOMS` reached |
| 403 | `token_limit_reached` | `KANISHED_MAX_TOKENS_PER_ROOM` reached |
| 403 | `record_limit_reached` | `KANISHED_MAX_RECORDS` sealed records of this kind exist (§6.6) |
| 404 | `room_not_found` | unknown, burned or expired room, or a room id that is none (§1) |
| 404 | `not_found` | other resources, also a sealed record that is unknown, deleted or expired (§6.6) (`no_snapshot` is not used: a missing snapshot is `200` with `blob: null`, §6.1) |
| 405 | `method_not_allowed` | a method that a path of the API or a file of the web app does not take, with `Allow` (§6); `HEAD` on the stream (§7); any method but `POST` on `/mcp`, with a valid token (§11.2); the wrong method for an address of §12 |
| 409 | `conflict` | e.g. snapshot `upToSeq` greater than `lastSeq` or below the newest stored snapshot; a burn with `ifLastSeq` of a room with a newer event (§6.1); a link reset whose `version` is not the stored one + 1; a sealed record whose `ifVersion` is not the stored version, or a hash or connection id in use (§6.6; the message tells the two apart) |
| 409 | `outdated_client` | a snapshot from an older format version (§4.6); message "This page is out of date. Reload to continue." |
| 410 | `gone` | a personal code that was replaced or deleted (§6.5) |
| 413 | `payload_too_large` | body or blob over its limit |
| 415 | `unsupported_media_type` | `POST /oauth/consent` without `Content-Type: application/json` (§12) |
| 429 | `rate_limited` | any rate or daily creation limit in DESIGN.md §Limits, new sealed records and new codes (§6.6), too many open streams (§7), or an upload over 8 KiB that finds no free memory, arrives too slowly while others need it, or gives way to an older one. `Retry-After` gives the seconds to wait. `POST /oauth/register` and `POST /oauth/token` have a form of their own (§12) |
| 507 | `room_full` / `storage_full` | room size or total storage limit |
| 500 | `files_remain` | the room is burned and opens for nobody, but the server could not delete its files yet and keeps trying (§6.1, §8) |
| 500 | `internal` | anything else (message never contains details) |
| 503 | `storage_unavailable` / `web_not_built` | the data folder, or `instance.db` (§6.6), cannot be used, or a sealed record is over its time while the clock is in doubt (§6.6, §8) (`POST /oauth/token` has a form of its own, §12) / the web app is missing in this build |

## 11. MCP tools

Same tools on both transports: the bridge (stdio) serves the one board of its token, `/mcp`
(streamable HTTP) the boards of an AI connection. Inputs use ids or exact
titles where stated; outputs are short text or Markdown. Every tool that changes something posts
events with `by = tok_<tokenId>`. Other `by` values from a token are ignored (§4.5 rule 18).

| Tool | Input | Output / effect | Rights |
|---|---|---|---|
| `list_boards` | — | bridge: the one board: name, columns with card counts. `/mcp`: every board of the connection (§11.1) | read |
| `get_board` | `includeArchived?` | Markdown: columns → cards (id, title, priority, due, assignees, labels, blocked) | read |
| `get_card` | `cardId` | Markdown document (FR-MCP-02) | read |
| `next_task` | — | `get_card` of the card chosen by FR-MCP-09, or "No unblocked task for you." and which agent it looked for | read |
| `create_card` | `title, column (id or title), description?, priority?, assignees?, labels?, startDate?, dueDate?` | `cardId` | edit |
| `move_card` | `cardId, column, position? (top|bottom|after:<cardId>)` | ok | edit |
| `update_card` | `cardId, title?, description?` | ok | edit |
| `set_priority` | `cardId, priority` | ok | edit |
| `set_dates` | `cardId, startDate?, dueDate?` (`null` clears) | ok | edit |
| `assign_card` | `cardId, add?:[memberId|"ai"|"me"], remove?:[…]` | ok | edit |
| `set_labels` | `cardId, labels:[name]` (creates missing labels in `gray`) | ok | edit |
| `update_checklist` | `cardId, add?:[text], check?:[itemId], uncheck?:[itemId], remove?:[itemId]` | ok | edit |
| `add_comment` | `cardId, text` | `commentId` | edit |
| `add_dependency` / `remove_dependency` | `cardId, blockedBy` | ok or "would create a cycle" | edit |
| `archive_card` | `cardId, restore?` | ok | edit |
| `delete_card` | `cardId` | archives the card (`card.archived`); restorable | edit |

On `/mcp` every tool but `list_boards` also takes `board?` (§11.1). `me` = the calling token's member
on the board of the call. Tool errors are plain sentences: "Card abc not found.",
"Column limit reached (5/5) in Doing. …", "This token is read-only. …": the first sentence says what is
wrong, the next one what helps and who can do it. A tool reports success only when
the reducer applied its events, or the board already is as wanted. When the board cannot be read after
a change, the tool tries once more. When it then still is open whether the server stored the change or
whether it had an effect, the tool says that the change is not confirmed and that the agent should check
first. Archived cards count towards the card limit, so `delete_card` makes no room.

`create_card`, `move_card` to another column and `archive_card` with `restore` refuse a card that would
exceed the column limit, because an agent cannot be asked. For a restored card whose column is gone, the
limit of the first column counts.

A change of an archived card works, and the answer says that the card is archived. `add_dependency` with a
card that is archived or in a done column says that it does not block now. `get_board` says once
that a card line without a priority, date, assignee, label or checklist means that the card has none, and
without a blocker, that nothing blocks it now. A card line never names a description, a link, a comment or a
blocker that no longer blocks: `get_card` shows them.

**Revoked agents.** No event says that a token was revoked, so the tools compare the agent members with the
active tokens of the room: the bridge with `activeTokens` of the room info that it reads at every call
(§6.1), `/mcp` with the room file. A token is made before its member joins, so the bridge reads the room info
once more before it takes an agent for revoked that it did not know as such.

- The name of a revoked agent has "(revoked)" behind it wherever the tools show it: members, assignees,
  comments, history. In the list of members it stands after the others. When the server does not send
  `activeTokens`, no name has the mark.
- `assign_card` and `create_card` refuse to assign a revoked agent and list who can be assigned. A name means
  the living members that have it; the errors "Member … not found" and "More than one member is named …" for a
  new assignee name no revoked agent.
- `assign_card` can always take a revoked agent off a card by its id. Its name with the mark does it too when no
  other revoked agent of that name is on the card. Its name alone does it when at most one living member has the
  name and no other member of that name is on the card. A name that can mean several members is refused with
  their ids.
- An app whose access to a board is closed and opened again is a new member. So `next_task` names the open
  cards that are still assigned to a revoked agent with the name of the caller, and tells the agent to offer
  the person to take them over. It never does that by itself: another agent can have had the same name.

**Start of the bridge.** Without a token, or with one that is malformed or of another kind, the program ends
with a message on stderr. When the board cannot be opened at the start (the token was revoked, the server does
not answer within 10 s, its certificate is not trusted), the reason goes to stderr and the MCP server runs all
the same: it answers `initialize`, with the reason in `instructions`, and `tools/list`, and every tool call
tries again and gives the reason as its error. The first one that gets through opens the board. When none did,
the program ends with exit code 1.

**Today:** the bridge uses the local date of its computer; in a container that is usually the one in UTC. On
`/mcp` today is the date in UTC, because the server does not know the time zone of the person, and
`get_board` shows it as `Today: 2026-12-26 (UTC)`. So a card can be marked overdue there some hours
earlier or later than in the browser.

Titles, names and checklist items stand on one line in the output. Every character that some program shows
as the end of a line (LF, VT, FF, CR, U+001C to U+001E, U+0085, U+2028, U+2029) and every other control
character becomes a space. In the address of a link these characters, Unicode spaces, `(`, `)`, `*` and
`` ` `` are percent-encoded (UTF-8). A text that holds a mark of these
lines (`**`, a separate `·`, an id in backticks, a backslash at the end), or that would itself read as
an escaped one, is shown with a backslash before every `\`, `*`, `` ` `` and `·`; every other text is
shown as it is. In a list of names a comma is escaped as well, also in an error that lists columns or members
and in the answers of `assign_card` and `set_labels`; the ids in such an error stand in backticks. The inputs
take both forms: a title, a label name or a checklist item sent back as shown means the text without the
escapes, and the length limits count that text. The tools save a title, a label name and a checklist item on
one line, as the output shows it. A label, a column or a member whose stored name holds a line break is found
by the name that is shown. Columns or members that look the same need an id.

### 11.1 Which board

- `board` is the id or the name of a board. An exact id is tried first, then the names of the
  connection's list, ignoring case and spaces at the ends. A name is also taken as the tools show it, with
  its escapes, or `(no name)` for an empty one; a text that is the name of one board and the shown name of another fits both. A text in the
  form of a room id (§1) that is not in the list is unknown and never a name: its board may have left the
  list. An empty `board` and `null` count as missing.

| `board` | What happens |
|---|---|
| missing or any text, no board in the list | tool error that says no board is open to this AI app and that boards are added in Kanished |
| missing, one board in the list | that board |
| missing, several boards | tool error "Which board? …" with the names and ids |
| unknown | tool error with the same names and ids |
| a name that fits several boards | tool error that asks for the id and lists those boards |
| a board that is closed for this AI app | tool error "The board X is not open to this AI app any more." |

- Every text that leaves the choice open tells the agent to ask the person instead of guessing. So do the
  instructions of the server and the description of the input.
- The list holds the name a board had when its entry was written. So the new name of a renamed board can be
  unknown here: the errors that list all boards, and `list_boards`, say that a board can stand there under its
  older name. When a board that was found by its
  name has another name now, nothing is changed and the tool says "The board X is now called Y. Use its
  id: …". A name that differs only in case or in spaces at the ends is the same name.
- Every result and every error of an opened board starts with a line that gives its present name and its
  id, then an empty line: ``Board: **<name>** (`<roomId>`)``. When the board cannot be read, the line has
  the name of the list. An error before a board is opened has no such line.
- **Only the first line counts.** A line of the text below it that could pass for a board line (first word
  "board", with a room id in backticks) is shown with a backslash before every `\`, `*`, `` ` `` and `·`,
  also inside a description or a comment. A list number, a ticked box or characters that nobody sees do not
  hide such a line. A title, a label name or a checklist item in this form is read back without the escapes,
  as in §11. The name in the board line is escaped like a title (§11) and also
  when it holds any backtick; every kind of line break in it becomes a space.
- `list_boards` on `/mcp` shows name (as in the list), id and rights of every board without decrypting
  one, and marks the boards that are closed for this AI app. A board that the server could not check stays
  in the answer and is marked as such. An empty list is an answer, not an error.
- **Bridge:** `board` is not in its tool list. When an agent sends it all the same, it is accepted when it
  is the id or the name of its one board, else "This token opens only the board X." Its results stay as they
  are, without the board line.
- The tools get the board from a resolver: `board` text → the room and the identity of the call, or a
  tool error. Rights and member are those of the board that was opened for this call. The board is closed
  after the call, also after an error. The calls of one server run one after another; one that was cancelled
  while it waited opens no board.

### 11.2 `/mcp`

1. Only `Authorization: Bearer` with a call token `kan_ai_…` (§9.2) or the access token `kan_oa_…` of an app
   that signed in (§12). No header → `401` with `WWW-Authenticate` (§12), not
   charged. Anything else → charged to a strict budget of its own for `/mcp` (the size of the strict
   address budget), then `401`. `kan_web_…`, `kan_local_…` and `kan_or_…` get a sentence that says what to do.
   An access token that is only expired is a real one: `401`, charged to the budget of its connection (rule 4).
2. `hash(T)` finds the connection and `T` gives `W`; an access token names the connection and holds `W`. `W`
   opens `L`, `L` opens the list. A call token whose `W` does not open `L`, or a list that does not
   open → `500 internal`, logged without content; an access token whose `W` does not open `L` is from before a
   new call token → `401`. The connection is read twice: before the body, and again
   when the whole body has arrived. The second one counts, so a request that holds back its body cannot use
   a token, a sign-in or a list that was replaced, ended or expired meanwhile. The second read is not charged.
3. The room is checked on **every** call: `hash(s)` of the entry must be a token of the room with the same
   token id, of kind `web` and not revoked. The rights come from the room file, never from the list or the
   connection. Else the tool says "The board X is not open to this AI app any more."
4. **Budgets:** one per connection, charged once per HTTP request (`429` with `Retry-After`), and the
   token budget of the room, charged once per tool call that opens a board (tool error "Rate limit
   reached. Try again in N seconds."). Both have the size of the budget of an API token. `list_boards` has
   its own: 10 calls a minute per connection. A tool call is charged once, whatever it changes, so one
   call changes at most 50 things: "Send at most 50 labels at once.", the same for the members of
   `assign_card`, the `assignees` of `create_card` and all inputs of `update_checklist` together.
   `set_labels` takes at most 200 labels off a card. A call with more saves nothing.
5. **Bodies:** at most 256 KiB. They take their memory from a share of their own, apart from the changes of
   people. A JSON array (a batch) is refused with `400 bad_request` before a tool
   sees it.
6. **Memory:** at most 2 boards are decrypted at once on a server, 1 per connection. Events are read in
   pages of at most 1 MiB, a snapshot within the server's memory share for snapshots. After 5 s of
   waiting: tool error "The server is busy. Try again in a moment." At most 32 calls wait on a server, 16 per
   connection; one more gets the same tool error at once. 11 of the 32 places are only for the first waiting
   call of a connection. Only one call of a connection at a time
   waits for a place of the server; its other calls wait behind it. A call that has its board may work for
   20 s; then it ends with "The call took too long and was stopped." and says what it saved.
   **Answers:** the text of a tool has at most 256 KiB, cut at the end of a line where that is possible, with
   a sentence that says how many cards, comments or items are missing. `get_card` keeps the newest
   comments. The answer is sent when the call is over: by then the board, the list and the token are gone. An
   answer over 64 KiB takes its memory from a share for answers; without any → `429 rate_limited` "The
   server is busy. …". An answer that is sent too slowly can end when others need its memory.
   A snapshot that is due after a change (§6.3) is made only while the share for snapshot uploads has memory
   for it; without any, the change is saved and a later change makes the snapshot. A board over the limit of
   §6.3 is not turned into text to find that out. As nothing stays in memory between two calls (rule 7),
   its size is counted again after every change, not only after 500 more events.
7. Nothing stays in memory between two calls: no key, token, list or content. The tool schemas, which hold
   nothing of a room, are built once per process. Every answer to a request with an `Authorization` header
   has `Connection: close`: the buffers of a connection that is kept would still hold the token and the
   content of its last request.
8. A tool call that opens a board is activity (§6) and use of that board only. `initialize`, `tools/list`
   and `list_boards` are neither.
9. **Transport:** only `POST`, one message per request, no sessions (`Mcp-Session-Id` is ignored). Any
   other method → `405 method_not_allowed`. The answer is `application/json`; a notification gets `202`
   without a body. The tools never change, so `subscriptions/listen` is answered and ended at once; only that
   answer is `text/event-stream`. Errors
   of rules 1 to 5 have the form of §10; what the MCP library refuses before a tool runs (wrong `Accept` or
   `Content-Type`, an unknown protocol version, malformed JSON-RPC) has its own text or a JSON-RPC error.
10. **Other websites:** only the token counts, and no browser sends it by itself. There are no cookies, and
    no answer has a CORS header, so a page on another site can neither send a token nor read an answer.
    `Origin`, `Sec-Fetch-Site` and `Host` are not checked: programs send them too, and a reverse proxy on the
    same machine connects to `127.0.0.1` with the public host.
11. While `instance.db` cannot be used, a well-formed token gets `503 storage_unavailable`, not charged. The same
    for an access token while the file could not be upgraded for sign-ins (§6.6).
    A call that waits for a place ends when the AI app hangs up or the server stops. One that has opened its
    board runs to its end within its 20 s, so that a change is not left half done; when the server stops, it
    has 5 s more. The tool then says "The Kanished server is being restarted. Try again in a moment."

## 12. OAuth for `/mcp` (FR-MCP-10)

Minimal OAuth 2.1 so claude.ai can connect without request headers. Added by P3-08a (metadata,
registration), P3-08b (consent endpoints, codes, tokens) and P3-08c (consent page). `<origin>` is
`KANISHED_PUBLIC_URL` when set, else derived from the request (scheme + host). All clients are
public (PKCE, no client secret). OAuth endpoints answer errors in the RFC 6749 format
`{"error":"<code>","error_description":"<sentence>"}` with `400` unless another status is named; the two
consent endpoints (our own) use §10. Every answer under `/oauth/` except the page has
`Cache-Control: no-store`, and every answer to `POST /oauth/token` also `Pragma: no-cache` (RFC 6749 §5.1).

- **Other addresses:** every other request under `/.well-known/` and `/oauth/` → `404 not_found`, and a
  known address with another method → `405 method_not_allowed` with `Allow`, both as JSON in the form of
  §10. Only `GET /oauth/authorize` is a page. An AI app tries several addresses, for example
  `/.well-known/openid-configuration`, and must not take the web app for an answer. No answer has a CORS
  header.
- **Budgets:** the metadata, `/oauth/register` and the addresses that do not exist have a budget
  per address of their own with the size of `KANISHED_RATE_LIMIT_ADDRESS`: all people with the same web AI app
  share its addresses, and requests without a credential must not use up what links need. The page is free.
  The two consent endpoints come from the person's browser and count for the strict address budget.
  `/oauth/token` is not charged by its address: a real code or refresh token is charged to a budget of its AI
  connection with the size of `KANISHED_RATE_LIMIT_TOKEN`, apart from that of its calls, and everything that is
  refused before one is found to the budget for wrong tokens at `/mcp` (§11.2 rule 1). Its `503` is never charged
  to the address; its connection has paid when the server could still find out that the code or token is a real
  one, which it cannot without a usable `instance.db`. So a stranger with the
  same address cannot keep an app from renewing its tokens.
  `429` of `/oauth/register` and `/oauth/token` is
  `{"error":"temporarily_unavailable","error_description":"…"}` with `Retry-After`; the others have the form
  of §10.
- **Metadata** (`Cache-Control: max-age=300`):
  - `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` →
    `{"resource":"<origin>/mcp","authorization_servers":["<origin>"],"bearer_methods_supported":["header"],"resource_name":"Kanished"}`
  - `GET /.well-known/oauth-authorization-server` →
    `{"issuer":"<origin>","authorization_endpoint":"<origin>/oauth/authorize","token_endpoint":"<origin>/oauth/token","registration_endpoint":"<origin>/oauth/register","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none"],"authorization_response_iss_parameter_supported":true}`
  - There is no `scopes_supported`, and client id metadata documents are not announced: the server would have
    to fetch addresses that strangers name.
- **`POST /oauth/register`** (RFC 7591, JSON, body ≤ 16 KiB): `redirect_uris` required, 1–5 return
  addresses that follow the rules below, else `400 invalid_redirect_uri`. Bad JSON, a missing or wrong
  field or a larger body → `400 invalid_client_metadata`. `client_name` optional (trimmed, cut to 100 code
  points); all other fields are ignored. → `201 {"client_id","client_id_issued_at"
  (seconds),"client_name","redirect_uris","token_endpoint_auth_method":"none",
  "grant_types":["authorization_code","refresh_token"],"response_types":["code"]}` with
  `Cache-Control: no-store`.
- **Return addresses:** all of one client together have at most 2 000 characters. Each has only printable
  ASCII without spaces, no fragment (also no empty one), no user info, and no `code`, `state`, `iss` or
  `error` in its query, which must be readable (no bad `%` escape, no `;`). It is one of:
  - `https` with a host, or `http` with the host `localhost`, `127.0.0.1` or `[::1]`. Both schemes and these
    three hosts are written exactly so, in small letters: addresses are compared as they are written.
    The host is a name of `[A-Za-z0-9._-]` or an IP address, never with `%` escapes. A host whose last part is
    a number, decimal or `0x…`, must be an IPv4 address in the usual form `a.b.c.d`, because a browser reads
    `2130706433` and `0x7f.1` as `127.0.0.1`. The port, when there is a `:`, is from 1 to 65535;
  - a private-use scheme with a `.` in it (RFC 8252 §7.1), for example `com.example.app:/cb`.

  A browser can still refuse an accepted address: broken `xn--` names and what follows a private-use scheme are
  not checked. The consent page must handle that.
- **Client id:** `kc1_` + `b64u` of the compact JSON `{"r":[<return addresses>],"n":"<client_name or ''>"}`,
  the fields in this order, no character escaped that JSON does not require to be. **It contains the
  registration, and the server stores nothing**: no limit of clients can be used up, none is ever forgotten,
  and `instance.db` holds no client, name or return address. Whoever reads a client id decodes it, checks it
  like a registration and makes it again; anything that does not give the same text is an unknown client. It is
  no secret and not signed: a made-up one gives nothing that an open registration would not give.

- **An authorization request** is the query of `/oauth/authorize` as the app wrote it, **without** the `?`: for the
  page that is `location.search` without its first character. A parameter without a value counts as not sent
  (RFC 6749 §3.1), for example `state=`, `resource=` or `redirect_uri=`; the same at `/oauth/token`. The two
  consent endpoints read the request in this order:
  1. A query that cannot be read, or with two `client_id` or `redirect_uri`; a `client_id` that is no
     registration; a `redirect_uri` that is not a registered one: **fatal**, nobody is sent anywhere.
     `redirect_uri` may be missing when the client has exactly one return address. Else it equals a
     registered one byte for byte, or, when that is `http` on `localhost`, `127.0.0.1` or `[::1]`, in
     everything but the port: a program on the person's device takes another free port every time. The host
     stays the registered one: `localhost` is not `127.0.0.1`.
  2. Everything else is told to the app **at its return address**, with `error` and `error_description`:
     `response_type`, `code_challenge`, `code_challenge_method` or `state` given twice → `invalid_request`;
     `response_type` not `code` → `unsupported_response_type`; `code_challenge` not 43 characters of
     `[A-Za-z0-9_-]`, or `code_challenge_method` not `S256` → `invalid_request`; a `resource` that is not
     `<origin>/mcp`, with or without a `/` at the end → `invalid_target`; a `state` over 2 000 bytes →
     `invalid_request`. Other parameters, `scope` too, are ignored.
- **The answer to the app** is its return address with `code`, or `error` and `error_description`, then
  `state` when the request had one, then `iss=<origin>` (RFC 9207). They are added to the query as encoded
  text, after `&` when it is not empty. What the app registered stays as it is, byte for byte.
- **The page `GET /oauth/authorize`** has `Cross-Origin-Opener-Policy: unsafe-none`. An app can open it in a
  pop-up, which would lose the window that opened it with the `same-origin` of all other pages. No page of
  Kanished can be put into a frame. The page is a part of the web app. It shows where the answer goes and what
  the app calls itself, the person chooses boards, and the page makes the AI connection and sends the consent. The
  order of its steps, and when it leaves by itself, stands in §9.6.
- **`GET /oauth/authorize/info?<authorization request>`** is for the page:
  - fatal → `400 bad_request` with a sentence for the person;
  - an error for the app → `200 {"redirectUri","redirectTo"}`: the return address, and the same with the
    error;
  - a good request → `200 {"clientName","redirectUri"}`. The name can be empty, and it is what the app says
    about itself: control and direction characters are not removed.
- **`POST /oauth/consent`** (JSON, body ≤ 16 KiB) is for the page:
  `{"query":"<authorization request>","decision":"allow" or "deny","token":"kan_ai_…"}`, no other field.
  - A request from a page of another website → `403 forbidden` (`Sec-Fetch-Site`, else `Origin`; `<origin>`
    counts as this site). Another `Content-Type` than `application/json` → `415 unsupported_media_type`.
  - The request is read again: fatal and an error for the app are answered as by `info`.
  - `deny` → `200 {"redirectTo"}` with `error=access_denied`, without `error_description`. `token` is ignored
    and may be missing.
  - `allow`: `token` is the call token `T` (§9.2) of an AI connection that is on this server and whose `W`
    opens `wrapped`. Else `400 bad_request` with a sentence. → `200 {"redirectTo"}` with `code`. This is no
    use of the connection. When `instance.db` cannot be used or could not be upgraded for sign-ins (§6.6) →
    `503 storage_unavailable`: there is no code that the app could not exchange.
- **Code:** 32 random bytes, `b64u`. It works once and for 60 s, and an AI connection has at most one: the next
  consent ends the one before. The server keeps for it, in memory only: the hashes of the code and of the
  client id, the return address, the `code_challenge`, the connection id, the time and `W`, which is wiped
  when the code is used or its time is over. `T` is in memory only while the consent request runs. A second use
  of a code is refused and, other than RFC 6749 §4.1.2 advises, does not end the tokens of the first: the server
  keeps nothing of a used code, and a stolen one is useless without the `code_verifier`.
- **One sign-in per AI connection.** The server keeps two values for it in `instance.db`: the sign-in key
  `Ks`, 32 random bytes, and the step `g`. It keeps no token, no hash of one, no expiry and no client id.
  A pair of tokens has a step `n`, and is sealed for the app (§3.1):
  - access token: `kan_oa_` + `c` + seal(`Ks`, `c`, `oauth-access`, `W` ‖ `n` ‖ expiry), 132 characters;
  - refresh token: `kan_or_` + `c` + seal(`Ks`, `c`, `oauth-refresh`, `W` ‖ `n` ‖ SHA-256(client id)), 164
    characters.

  A token is valid only when the connection `c` exists, `Ks` opens the token, and its `W` opens `wrapped`. So
  a new call token (§6.4) and the end of the connection end the sign-in at once, without a rule of their own.
  `Ks` opens nothing without a token that the app has, and a token opens nothing without the server's file.
- **`POST /oauth/token`** (`application/x-www-form-urlencoded`, body ≤ 16 KiB; parameters in the address do not
  count). `grant_type`, `client_id` and the parameters named below at most once each, else `invalid_request`.
  Another `grant_type` than these two → `unsupported_grant_type`. No `client_id`, `code` or `refresh_token` →
  `invalid_request`. `resource` may be there several times, each as above, else `invalid_target`. Others, `scope`
  too, are ignored. → `200 {"access_token","token_type":"Bearer","expires_in":3600,"refresh_token"}`.
  - **`grant_type=authorization_code`** with `code` and `code_verifier`. The code is used up by the first
    request that names it, also when that is refused, but not when it is refused for a reason of the
    paragraph above or because `instance.db` cannot be used. Unknown, used or older than 60 s, or another
    `client_id` → `invalid_grant`. `redirect_uri` may be missing (OAuth 2.1); when it is there it equals the return
    address of the authorization request byte for byte, else `invalid_grant`. `code_verifier` has 43 to 128
    characters of `[A-Za-z0-9._~-]`, else `invalid_request`, and `b64u(SHA-256(code_verifier)) = code_challenge`,
    else `invalid_grant`. The connection must still exist with the same call token, else `invalid_grant`. The
    sign-in gets a new `Ks` and a random `g` below 2^40, which ends the one before, and the pair has the step `g`.
  - **`grant_type=refresh_token`** with `refresh_token`. Not valid, or another `client_id` →
    `invalid_grant`, and nothing changes. Else its step `n` decides:
    - `n > g`: the pair is used for the first time. `g` becomes `n`.
    - `n = g`: nothing changes.
    - `n = g − 1`: accepted for 10 minutes after the pair with the step `g` was first used, because the
      parts of an app do not all learn of a new pair at once. The time is in memory: one that is missing
      counts from the start of the server. While a newer step cannot be written (a full disk), `g` stays as it
      is, and so the refresh token of the step `g` is accepted for that long. When the newer step is written at
      last, its 10 minutes count from its real first use, so they can be over already.
    - every other `n`: an old copy, which somebody else may have. The sign-in ends (`Ks` is deleted) →
      `invalid_grant`. The connection and its boards stay, and the person signs in again.

    An accepted refresh gives a pair with the step
    - `g`, when `n = g − 1`, or when the server gave out the step `g` for the first time less than 10 minutes ago;
    - `g + 1` in every other case, also when the server does not know the time. So the first refresh after an
      exchange always gives `g + 1`: only a pair that a refresh gave out has a time. The time is in memory, and the
      server forgets it at a restart. When the step `g + 1` was given out before, but 10 minutes or more ago, its
      time starts again.

    All pairs of one step are worth the same: parallel refreshes and an answer that got lost change nothing.
    A step stays the newest for 10 minutes, because several servers of one app can refresh within a second:
    the first with `n`, the second already with the answer to that, and then a slow one with `n` again. If each
    answer went a step further, the slow one would be two steps back and look like a copy. The time counts from
    giving out the step, not from its first use: a pair can lie unused for hours, and if the refresh token that
    is then spent gave its own step again, a copy of it would stay as good as the newest one.
  - **Reuse of an old refresh token ends the sign-in. It is not noticed when it happens within 10 minutes
    after the newer pair was first used**, nor while the newest pair still has the step of the old one, because
    the app refreshed twice within 10 minutes.
  - **All parts of an app must share the newest pair.** A part that keeps a pair of its own ends the sign-in when
    it is more than 10 minutes behind the others. So does a part that writes an older pair back over a newer one.
    Two cases are rare enough to accept: two refreshes at the same moment exactly 10 minutes after the pair was
    given out, when the answer with the lower step is stored last; and several servers that refresh within the
    same second in which Kanished restarts.
  - A refresh is no use of the AI connection (§6.6 "Expiry"); only a call to `/mcp` is.
- **`invalid_grant` is only a definite answer**, because an app throws its sign-in away. When `instance.db`
  cannot be used or written, and when the connection is over its 90 days but still in the file (the clock
  can be wrong) → `503 temporarily_unavailable`, and a refresh has used up nothing. The total storage limit
  does not count here.
- **An access token at `/mcp`** (§11.2) works until its expiry, also after a newer pair was used. An expiry
  more than 65 minutes ahead comes from a wrong clock and counts as expired. The 5 minutes over the hour are for a
  clock that is set back a little after the token was made; the end of the hour is exact. The first use of a token with
  `n > g` sets `g = n`, like a refresh; when that cannot be written, the call goes on.
- **`401` of `/mcp`** has
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`. For an access
  token that is expired or not valid, and for a refresh token, `, error="invalid_token"` follows: the app
  refreshes, or asks the person to sign in again.
- **What stays in memory:** every answer of `/oauth/consent` and `/oauth/token`, errors too, has
  `Connection: close`, for the reason of §11.2 rule 7. The bytes of a body and of keys are wiped. The texts
  that are read from a form or from JSON, and the copies inside Go's crypto library, cannot be wiped, only
  dropped.

## 13. Test vectors (`testdata/vectors/`)

| File | Contains | Used by |
|---|---|---|
| `crypto.json` | fixed key, nonce, AAD, plaintext → blob; hash(S); link and token encode/parse cases; derived link secrets (§2); bad blobs that must fail | Go `internal/crypto`, TS `web/src/crypto` |
| `ai.json` | AI tokens, derived secrets, record ids, sealed records, personal codes and merges of two or three lists (§3.1, §9.2–9.4), good and bad | Go `internal/crypto`, `internal/ailist`; TS `web/src/crypto`, `web/src/device` |
| `events/*.json` | one file per area (room, columns, cards, ordering, archive, limits, invalid, checklist, comments, assignees, labels, priority-dates, links, dependencies, actors, …), each with one or more cases (format below) | Go `internal/events`, TS `web/src/model` |
| `format.json` | the format version and the sorted list of every event type of it (§4.6) | Go `internal/events`, TS `web/src/model` |
| `decode.json` | raw payload **text** (not parsed JSON): case-variant keys, duplicate keys, number forms of `v` and `at`, missing fields, non-objects, a byte order mark, broken UTF-8 (an event given as `{"b64u": "…"}`), lone surrogates, nesting depth; expected results written by hand (§4.2 "Decoding the payload") | Go `internal/events`, TS `web/src/model` |
| `markdown.json` | Markdown input → expected HTML-equivalent tree, including XSS cases | TS `web/src/markdown` (and Go `get_card` text cases) |

**`crypto.json` layout** (camelCase; every byte value base64url unless the field is named `hex`;
`plaintext` is a UTF-8 string; `error` is one of `bad_b64u`, `bad_key`, `bad_purpose`,
`bad_room_id`, `bad_blob`, `unsupported_blob_version`, `decrypt`, `bad_link`, `bad_token`; `ai.json` adds
`bad_code`):

```json
{
  "version": 1,
  "b64u":       [{"name": "", "hex": "", "b64u": ""}],
  "b64uErrors": [{"name": "", "input": ""}],
  "hash":       [{"name": "", "secret": "", "hash": ""}],
  "seal":       [{"name": "", "key": "", "nonce": "", "roomId": "", "purpose": "", "aad": "", "plaintext": "", "blob": ""}],
  "openErrors": [{"name": "", "key": "", "roomId": "", "purpose": "", "blob": "", "error": ""}],
  "links":      [{"name": "", "input": "", "host": "", "roomId": "", "key": "", "secret": "", "formatted": ""}],
  "linkErrors": [{"name": "", "input": ""}],
  "tokens":     [{"name": "", "input": "", "kind": "", "url": "", "roomId": "", "tokenId": "", "secret": "", "key": "", "formatted": ""}],
  "tokenErrors":[{"name": "", "input": ""}],
  "linkSecrets":     [{"name": "", "owner": "", "role": "edit|view", "version": 1, "secret": "", "hash": ""}],
  "linkSecretErrors":[{"name": "", "owner": "", "role": "", "version": 0}]
}
```

`linkSecrets` are the derived link secrets of §2 (HKDF-SHA256, fixed owner secret; `hash` is
`hex(SHA-256(secret))`); `linkSecretErrors` are derivation inputs that must fail (version 0,
version 1 000 001, role `owner`, owner secret of 31 bytes). The `note` field records the
independent tool that cross-checked the values.

**`ai.json` layout** (byte values as in `crypto.json`; `hash` is lowercase hex; `text` is the JSON
text of a list without its spaces):

| Section | One case | Checked by |
|---|---|---|
| `aiTokens` | `{name, input, secret, hash}`: `input` is also the formatted token | Go, TS |
| `aiTokenErrors` | `{name, input}` → `bad_token` | Go, TS |
| `derive` | `{name, secret, salt, info, value, hash}`: `HKDF(secret, salt, info)` and the hash of the value | Go, TS |
| `recordIds` | `{name, auth, hash, id}` | Go, TS |
| `keyBlobs` | `{name, key, nonce, id, purpose, plaintext, blob}`: a sealed list key | Go, TS |
| `listBlobs` | `{name, key, nonce, id, purpose, text, length, blob}`: `length` is the plaintext with its spaces | Go, TS |
| `openErrors` | `{name, key, id, purpose, blob, error}`: opening and reading must fail with `error` | Go (`my-boards`: without reading), TS |
| `aiLists` | `{name, text, boards}`: `boards` is what a reader gets, `{r,t,s,k,n}` each | Go, TS |
| `aiListErrors` | `{name, text}` → `bad_blob` | Go, TS |
| `myBoards` | `{name, text}`: accepted; written back it has the same values, unknown fields included | TS |
| `myBoardsErrors` | `{name, text}` → `bad_blob` | TS |
| `codes` | `{name, input, secret, formatted}`: read `input` → `secret`; shown as `formatted` | Go, TS |
| `codeErrors` | `{name, input}` → `bad_code` | Go, TS |
| `codeTypos` | one object: `code`, and how many of its `wrongCharacters` (every other character in every place) and `swaps` (of two neighbours that differ) are caught | Go, TS |
| `merges` | `{name, lists, merged}`: `lists` merged in **every** order and grouping give `merged`; compared as values, without the order of field names | TS |

No value of `ai.json` comes from Kanished code; its `note` says which independent tools made them and
which were written by hand. There is no `-update` for it.

**Event vector file format** (`events/<area>.json`):

```json
{
  "name": "columns",
  "cases": [
    {
      "name": "column created after null",
      "limits": {"maxCardsPerRoom": 1000, "maxColumnsPerBoard": 20},
      "events": [
        {"seq": 1, "id": "evt0000000000000000001", "actor": "link:owner", "ts": 1795770001000,
         "payload": {"v": 1, "type": "room.created", "by": "memberAna01", "at": 1795770000900, "data": {}}}
      ],
      "expectedState": {},
      "expectedDerived": {"today": "2026-12-01", "overdue": ["card0000001"], "blocked": []}
    }
  ]
}
```

- Each case starts from an empty state with its `limits` (optional; missing = the defaults
  1000 / 20), applies its `events` in order (the payload is given as plain JSON; there is no
  blob) and compares the result with `expectedState` (parsed values, keys sorted). Room limits of
  the case: since OQ-21 they never change the reducer's result; the field stays so cases can show
  that.
- `expectedDerived` is optional. When present, the runner computes the derived flag for **every**
  card of the final state and compares the sorted list of ids where it is true: `overdue` (needs
  `today`, a case with `overdue` but no `today` is a malformed vector and fails), `blocked`.
- Both runners read **every** `*.json` file in `events/` (glob, no file list), one sub-test per
  `<file>/<case name>`. A file with no case, a case with no event, or an event `type` not in
  §4.3 fails the run — except in `invalid.json`, whose purpose is unknown types.
- Every event type is applied by both reducers from the task that introduces it (Phase 1: core
  types; each Phase 2 event task: its types in Go **and** TypeScript), so every vector file
  passes in both languages at every point in time.

`decode.json` has its own format (see the file's `note`); `-update` never writes it.

`go test ./internal/events -run TestVectors` checks the vectors. With `-update` it only fills
`expectedState` of a case that is not yet on disk; it never changes an existing case. The fact table
in `internal/events/vector_facts_test.go` checks `expectedState` against these rules. The vectors are
read by Vitest. A vector is never edited to make a failing implementation pass; fix the
implementation.
