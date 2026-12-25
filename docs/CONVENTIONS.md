# Conventions

Code style and working conventions for Kanished. Architecture lives in
[ARCHITECTURE.md](ARCHITECTURE.md); the wire format in [PROTOCOL.md](PROTOCOL.md); decisions in
[DECISIONS.md](DECISIONS.md).

---

## Verification commands

| Purpose | Command | When |
|---|---|---|
| All checks | `bash scripts/verify.sh` (runs `scripts/check.sh`, then records the tested tree for `pre-merge`) | every task |
| Release build | `docker build -t kanished:dev .` | last task of a phase; any build/Docker change |
| Run locally (Go) | `KANISHED_DATA_DIR=./data go run ./cmd/kanished serve` | development |
| Run locally (Docker) | `docker compose up -d --build` | owner, manual tests |

`scripts/check.sh` is created in P0-01 and extended in P0-02 and P0-04. Final order: web checks
(`npm ci`, typecheck, lint, test, build) → e2e (Playwright against a real server) → `gofmt` →
`go vet` → `staticcheck` → `go test` → `govulncheck` → `actionlint`. CI also runs `go test -race` on the same package list as
`scripts/check.sh` (`go list ./...` minus `web/node_modules`). If a tool upgrade renames a
command, fix this table.

## Code style

**Go**
- `gofmt` formatting; `go vet` and `staticcheck` clean. Standard library first.
- Packages under `internal/`, one responsibility each (ARCHITECTURE.md §2). No package named
  `util`, `common` or `helpers`.
- Errors: return them, wrap with `fmt.Errorf("open room %s: %w", id, err)`; no `panic` outside
  `main`; no ignored errors (`_ =` only with a comment why).
- `context.Context` is the first parameter of anything that does I/O.
- Exported names have doc comments. Functions stay under ~60 lines; split otherwise.
- Table-driven tests with `t.Run`; `httptest` for handlers; temp dirs via `t.TempDir()`.

**TypeScript**
- `strict` TypeScript, no `any` (use `unknown` and narrow). ESLint clean.
- DOM is built with `createElement` and `textContent`. **Never** `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, `eval`, `new Function` (ESLint enforces it).
- No runtime dependencies without a DECISIONS.md entry. No requests to other domains.
- CSS uses only the variables in `web/src/theme.css`. Colour tokens are 6-digit hex values in
  `theme.css`, each with a dark value; `theme.test.ts` checks contrast.
- Buttons (P2-FIX-23): a plain `<button>` is the filled accent button and is kept for the one
  action that submits a form (Add, Comment, Create, Save). A button that opens an editor, a picker
  or a dialog, or that cancels, carries `secondary-button`; one that removes something for good
  carries `danger-button`; `compact-button` is the small size inside a section or a list row. The
  hierarchy tests in `card-panel.test.ts`, `labels.test.ts` and `members.test.ts` list the filled
  buttons by hand: a new filled button must be added there on purpose. A retry ("Try again",
  "Retry now"), "Back to start" and "Restore" are secondary as well; a stacked form inside a panel
  carries `panel-form`, which puts the error line above the submit button and the button at the
  left; `archived.test.ts` and `activity.test.ts` hold the same hierarchy test (P2-FIX-28).
- Fields (P2-FIX-28): `input`, `select` and `textarea` take the app font from one rule at the top
  of `app.css`; a field's own rule only sets what differs (a size, the monospace font). A `<p>`
  inside a tinted box (a banner, an error box) takes the box's colour through the selector list
  under the `p` rule: a new tinted box joins that list.
- Layers: use only the `--layer-*` variables in `theme.css`; all panels share `--layer-panel` and
  live on `document.body`; the last one opened is on top (P2-FIX-05). Only one side panel is open
  at a time, so the two panels that can lie over each other are a card panel and a side panel
  (P2-FIX-29). Every panel is a modal drawer opened with `openDrawer` (`ui/drawer.ts`): its
  backdrop is the node before it and shares `--layer-panel`, so it covers the board, the header
  and a drawer under it, and stays below every menu and dialog (P2-FIX-30). A sticky bar of the page (the
  phone column tabs) uses `--layer-sticky`, never `--layer-menu`, so every panel, sheet and dialog
  covers it (P2-FIX-18).

## Error handling

- Server: every error response is JSON `{"error":{"code":"snake_case","message":"plain words"}}`
  via `internal/httpx.WriteError`. Messages never contain secrets, tokens, keys, content or
  display names.
- Web app: every request has loading, success, empty and error states; errors show the server's
  message and a retry action.
- MCP tools: errors are clear text an agent can act on.

## Logging

- `log/slog` JSON, created by `internal/logging.New`. Every string attribute passes through
  `logging.Redact`.
- Never log: room keys, access secrets, API tokens, link fragments, `Authorization` headers, query
  strings, request bodies, decrypted content, display names, `KANISHED_CREATE_PASSWORD`.
- Log a request path only through `logging.Path`: a room link whose `#` arrives as `%23` carries its
  secrets in the path, and of a path that begins with `/my-boards` only that is logged, because a
  personal code can follow it. Log a request method only through `logging.Method`: it can be any word.
- Log room ids only where needed; they are not secret, but keep them out of `info` noise.
- Byte arrays, byte slices, structs, and lists and maps that hold them or values of any type are
  replaced by `[redacted]`; `crypto.Key`, `Link`, `Token`, `AIToken`, `ManageSecret` and `Code` and the
  types of `internal/ailist` implement `LogValue`. Log ids and fixed texts, never values of those types (P2-FIX-07, P3-16).

## Testing conventions

- Go tests next to the code (`*_test.go`). Web tests in `web/src/**/*.test.ts` (Vitest + jsdom).
- Crypto and protocol: shared test vectors in `testdata/vectors/` (from Phase 1), used by both Go
  and TypeScript tests.
- Each task file lists the tests it requires; all must exist.

## Dependencies

- Go versions in `go.mod`; web versions pinned exactly in `web/package.json` + lockfile.
- A new dependency needs a DECISIONS.md entry first.

## Git and commits

- `main` is the only long-lived branch. Each task lands on `main` as exactly one commit.
- Conventional Commits: `<type>(<task-id>): <summary in imperative, lower case, ≤ 72 chars>`
  - types: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `build`, `perf`, `ci`
  - examples: `feat(P0-01): go module and serve with healthz`, `fix(P1-FIX-01): …`,
    `docs: gotchas from P1-04`, `chore(release): v0.1.0`
- **No attribution lines**: no `Co-Authored-By:`, no "Generated with …", no agent or model names.
  The `commit-msg` hook refuses them.
- Never commit: local config, `.env`, keys, build output, room data, planning or agent files. The
  `pre-commit` hook blocks the common cases.
- Hooks are active through `git config core.hooksPath scripts/hooks` (once per clone).

## Worktree workflow

Every task runs in its own git worktree and branch. With [Worktrunk](https://worktrunk.dev)
(`git-wt` on Windows; project config `.config/wt.toml`; gitignored files copied from
`.worktreeinclude`):

| Step | Command (run where) | Who |
|---|---|---|
| 1. Update `main` | `git pull --ff-only` if a remote exists (main checkout) | task session |
| 2. Create | `git-wt switch -c task/<id>-<short-name> --yes` (main checkout) | task session |
| 3. Work | implement, update CHANGELOG, `bash scripts/verify.sh`, one commit (inside the worktree) | task session |
| 4. Self-review | read your own diff against the acceptance criteria; amend the one commit if needed | task session |
| 5. Merge | `git-wt merge --yes` (inside the worktree): squash → rebase → `pre-merge` hook → fast-forward `main` → remove worktree | task session |
| 6. Publish | `git push origin main` (only once a remote exists and the owner allowed it) | task session |

Without Worktrunk: `git worktree add ../kanished-wt/<id> -b task/<id>-<short-name>` → work and
commit → rebase onto `main`, `bash scripts/pre-merge.sh` → in the main checkout
`git merge --ff-only task/<id>-<short-name>` → `git worktree remove` + `git branch -d`.

- **Branch names:** `task/<id>-<short-name>`, lowercase; releases use `release/vX.Y.Z`.
- **One commit per task:** amend follow-up changes (`git commit --amend`). Check
  `git log --oneline -3` and `git worktree list` after every merge.
- **Failure:** do not merge. Report and leave the worktree.
- **Rebase conflicts** in append-only files (CHANGELOG, PROGRESS): keep both sides, rerun verify.
- **Private files in worktrees:** `AGENTS.md`, `CLAUDE.md`, `AGENTS.local.md`, `.agents/`, `.vibe/`
  are copied by Worktrunk (`.worktreeinclude`). Without Worktrunk run
  `bash <planning dir>/agents/sync.sh <worktree path>`.
- **Planning repo:** `planning/` is a separate private repo in the main checkout (path in
  `AGENTS.local.md`). After the code merge the task session ticks PROGRESS there, files new open
  questions, and commits as `docs(planning): <ID> done`.
- **Allowed direct commits on `main`:** the owner's docs-only commits; `docs: gotchas from <ID>`;
  small post-merge fixes `fix(<ID>): …` after verify.

## Gotchas

Lessons from earlier tasks. When a session finds something that stays true for later tasks, it
adds one line here with the task ID, in the right group. Delete lines that are no longer true.

**Workflow speed**
- Run `scripts/verify.sh` once, as the last code check; finish CHANGELOG/doc edits before it.
- Batch independent reads and searches into one step.
- A task that changes what the app does on a gesture searches `web/e2e` for the old behaviour before verify (`grep -rn` for its words: "dropped", "discard", the button's class): an e2e step that still asserts the old behaviour fails only after the ten minutes of checks before it, and costs a second verify (P2-FIX-31).
- A test run in the background writes to a file (`… > run.log 2>&1`); read the file when it ends. Never pipe it through `tail` or `head`: they print nothing until the run ends, so a stuck or failing run looks like no progress (P2-FIX-12).
- A new source file that matches a broad `.gitignore` rule (`secrets.*` ate `web/src/crypto/secrets.ts`) is silently untracked and `verify.sh` still passes on the working copy — after adding files, check `git status --ignored` and `git ls-files <dir>` (fix P1-02).

**Go**
- Manual `curl` against a running `kanished serve` needs every secret to base64url-decode to **exactly 32
  bytes** (`authenticate` refuses any other length with `401`). Hashing a shorter test secret still
  gives a valid 64-hex hash, the room is created `201`, and then every call answers `401` — it looks
  like broken auth, not a bad fixture (P2-18).
- `modernc.org/sqlite` accepts the DSN `file:E:/…/room.db?mode=rw&_pragma=…` on Windows (drive letter, forward slashes, no triple slash) — verified in P1-05.
- `go list ./...` also walks `web/node_modules` (the go tool has no node_modules ignore); `scripts/check.sh` filters it out of the vet/staticcheck/test/vulncheck package list (P0-02), and `ci.yml` uses the same filter for `go test -race` (P0-REVIEW).
- `logging.Redact` runs over error/Stringer attributes too (slog KindAny), not only strings, and the panic middleware logs a fixed text plus the panic's type, never the panic value; the request-log `statusWriter` implements `Unwrap()` and `FlushError()` so `http.NewResponseController` works through it (P1-REVIEW, P2-01).
- Long-lived responses (SSE) must clear the read deadline with `http.NewResponseController(w).SetReadDeadline(time.Time{})`; the server's 30 s `ReadTimeout` stays armed while a handler runs and would cancel the request context, ending every stream after 30 s (P2-01).
- `statusWriter` sets a write deadline before every write and flush of every response; without it a client that stops reading holds the handler and its data forever — the hub drop does not end a handler that is blocked in `Write` (P2-FIX-07, D-030). Linux also grows a socket's buffers to several MB, which count against the container: `listener.go` fixes them at 32 KiB. Not smaller: with 16 KiB a 64 KiB request on loopback took half a second.
- A room file has one connection of ours at a time. A transaction that reads first and then writes fails at once with `SQLITE_BUSY` (5 or 517) when another connection wrote in between; `busy_timeout` does not help there. So a room taken out of the store's cache is marked with `takeOutLocked` until its file is closed, and whoever needs `st.rooms` for a room goes through `lockRoom` (D-030).
- `secure_delete` does not overwrite everything: when SQLite moves rows between pages it can leave a copy in the unused part of a page, and replacing the row later does not touch that copy. Only a row's first 1 002 bytes (4 096-byte pages, `WITHOUT ROWID`) are in such a page. A column of `instance.db` whose old content must go therefore stands after the column `pad`, and `TestReplacedContentIsGone` searches the raw bytes (P3-17).
- Requests that hold a part of a shared amount and wait for the rest can all wait for each other. `uploads` (`memory.go`) therefore decides who gives way and never ends the last one; its tests run on a fake clock (`testing/synctest`), many speeds and sizes in a second (D-030).
- A credential is checked twice for a stream: before, and again after `hub.Subscribe`. A revoke commits first and then ends the subscriptions it finds, so only the second check sees one that ran in between.
- `app.js`, `app.css` and `index.html` under `web/dist` have no hash in their names, so every asset is served `no-cache`; only then can a redeploy not leave browsers on a stale bundle (P1-REVIEW).
- `encoding/json` v1 matches struct keys without case (`CARDID` fills `CardID`, the last match wins); payload text is decoded with exact keys only — `DecodePayload` (map) and `decodeData` (json/v2) (P2-FIX-01).
- Agent-facing error sentences use `mcp.ToolError`, not `errors.New` — staticcheck ST1005 refuses capitalised error strings (P3-04).
- The bridge's stdout is the MCP channel; log to stderr only (P3-06).
- A client that nobody here wrote finds what our own tests take for granted. `oauth_sdk_test.go` runs the one of the MCP Go SDK, with its OAuth part, against `Server.Handler()`: an `http.RoundTripper` calls the handler without a network, and in a `testing/synctest` bubble with `s.now = time.Now` hours pass at once. The client refuses an origin that is neither `https` nor loopback, so the test sets `KANISHED_PUBLIC_URL` (P3-08b).
- The schema cache of the MCP SDK (v1.9.1) keeps one entry for every schema **pointer** it ever saw. A schema that is built again for each server leaks more than 100 KB per server, and without the cache every server resolves all schemas again. So tools and schemas are built once per process (`toolDefs`), and `TestServersLeaveNoMemory` measures the heap (P3-18).
- The SDK checks the arguments against the listed schema before a tool runs, and refuses an unknown input. An input that a server accepts but does not list has to be taken out in a receiving middleware (`Tools.boardArgument`) (P3-18).
- The SDK's stateless HTTP handler (v1.9.1) calls `getServer` once for a `POST` and never for another method; it answers those with 405 itself. It runs the tool in a goroutine whose context does **not** end with the HTTP request (unless `PropagateRequestCancellation` is set, and then only for protocol 2026-07-28), but `ServeHTTP` returns only when the tool is done. So what belongs to one request can be wiped after `ServeHTTP` (P3-07).
- `ServeHTTP` of the SDK writes the answer itself, and a write waits for the client. A handler that holds something secret or scarce gives the SDK a buffer (`answer`), drops what it holds, and then sends (P3-07).
- With the default capabilities a client of protocol 2026-07-28 can keep a request open for ever with `subscriptions/listen`. `NewBoardsServer` says that its tools do not change, so the SDK ends it at once (P3-07).
- Do not give the SDK a logger on a server that others reach: at debug level it writes ids and reasons that the client chose. `TestMCPNoSecretsInLogs` uses a log without redaction on purpose (P3-07).
- `internal/mcp/testdata/one_board_*.golden` is what the bridge writes, byte for byte. A difference reaches every connected agent, so change these files only when a task changes the bridge on purpose (P3-18).
- `encoding/json/v2` with `AllowDuplicateNames` **merges** two objects under the same key (`{"a":{"x":1},"a":{"y":2}}` → `{x,y}`), while JavaScript's `JSON.parse` keeps only the last one. `events.LoadState` therefore reads `jsontext` tokens itself (`snapshotReader`) and starts every value anew; a `jsontext.Token` is void after the next decoder call, so read `String()` first (P3-11). It never builds a generic tree (`map[string]any`): 8 MiB of `[[],[],…` would become some hundred MB, so what does not have the shape of a board is skipped as it is read (P3-07).
- `State.CanonicalJSON` and `JSONSize` write the struct fields in their order in the code. That order is the one of the JSON names, so put a new field of `State` or of a type in it at its place; `TestCanonicalJSONKeyOrder` guards it (P3-07).
- Never make a large thing to find out its size: a board that is over the snapshot limit was turned into text again after every 500th change. Count first (`JSONSize`), and take memory from a budget before you make it (P3-07).
- The vector files are indented JSON, so a payload read as `json.RawMessage` holds newlines: compact it (`json.Compact`) before joining payloads one per line. The fuzz seeds were split into fragments and held no whole event until P3-03; `TestFuzzSeedsCoverAllTypes` now guards it (P3-03).

**Web**
- A generic `dist/` line in `.gitignore` excludes the `web/dist` directory itself, which blocks `!/web/dist/.gitkeep` from re-including the file — scope it to `/dist/` (P0-02).
- `tsc --noEmit` only covers `src/**` (plus a `declare module "*.css"` shim); `vitest.config.ts` is transpiled by vitest, not by tsc, and pulling it into tsc drags in Node type errors (P0-02).
- In the jsdom environment, `Uint8Array` comes from jsdom's realm while `TextEncoder`/WebCrypto return Node-realm arrays, so `expect(a).toEqual(b)` on typed arrays fails with "no visual difference". Crypto tests therefore start with `// @vitest-environment node` (P1-02).
- Playwright's globalSetup embeds whatever `web/dist` holds: after editing `web/src`, run `npm run build` before `npx playwright test`, or the run silently tests the stale bundle (P2-06).
- A UI test that routes sends through the real reducer/`validatePayload` must use real 11-char base64url ids (`card0000001`), not fixture ids like `card1` — invalid ids make every payload "bad cardId" and the optimistic apply a silent no-op (P2-06).
- A form (add-card, add-column) that re-renders on every session `state` event must not unconditionally focus its field on render (`queueMicrotask(() => input.focus())`): it steals the focus from wherever the user works (the card panel) on every remote change. Focus only when nothing else is focused, or only on the render that opened the editor (a consumed focus request — the checklist and comment editors, P2-06, P2-REVIEW).
- Module-level UI state (the checklist section's open edit) leaks between tests in one vitest file: reset it where the app already has a hook — `setChecklistRerender(null)` on panel close — and call that hook in `afterEach` (P2-06).
- A document-level click listener added during a click handler fires for that same click while it keeps bubbling: after a re-render detaches the clicked element, `contains(target)` is false and the popover closes itself instantly. Ignore detached targets (`target.isConnected`) (P2-08).
- A panel-level Escape listener must sit in the bubble phase and respect `defaultPrevented`: a capture-phase listener fires before any section/dialog handler, so Escape closes the panel instead of cancelling the open edit or picker (P2-08).
- Vector fixtures: `tok_` member ids are `tok_` + 11 base64url characters — count them ("abcdefghij" is 10, the join event is silently rejected and everything after it is "ignored") (P2-08).
- Vector files generated by Go `-update` are rewritten with sorted keys: run `git diff --stat` after `-update` and revert every file you did not mean to change, or a task turns into a whole-directory reformat (P2-FIX-02).
- Two vector cases whose leading events are identical have identical `expectedState` text, so an `edit` anchored on that text lands on the first of them without any hint: after a hand edit in `testdata/vectors/events/`, read `git diff <file>` and check that the change sits in the case you meant (P2-FIX-08a).
- In a JavaScript vector generator, `obj["__proto__"] = x` sets the prototype and writes no key, so `JSON.stringify` drops it silently: write such a key into the JSON text directly (P3-11).
- Board-state records (`members`, `cards`, `labels`) have no prototype: copy them with `copyRecord`, read them with `getOwn`, never `{...record}` — the id `constructor` is valid and must not hit `Object.prototype` (P2-FIX-02).
- Never wait for WebCrypto work with `setTimeout(0)`: Node runs `subtle.encrypt`/`decrypt` off the main thread, and under load it takes longer than one tick. Let the fake resolve a promise and await it; fake timers cannot flush it either, so a test that decrypts polls with real timers (P2-FIX-03a).
- e2e: wait for `main.board[data-pending="0"]` (`waitForStoredChanges` in `e2e/helpers.ts`) before `page.reload()` or leaving a board after a change. The header's "Saved" lasts two seconds and can hide a newer queued change, so it is no signal — a spec that reads it still reloads too early; with a change unsent the board asks before unloading (P2-FIX-03b), a test with its own `page.on("dialog")` listener never answers, and the reload hangs (P2-FIX-14).
- e2e: a live assertion measures **one** change at a time and asserts the number with `deliveryMs(sender, accept, act, receivers)` in `e2e/helpers.ts`: it times inside the pages, from the moment the server's answer to the sender's request arrives (resource timing `responseEnd`) to the moment each receiving page shows the change (a `MutationObserver` on the page's clock). A check timed from Node (`act`, then `expect(...).toBeVisible({ timeout })`) also counts Playwright's round trips, its 100/250/500 ms polling steps and the sender's work before it sends; on a busy PC that alone broke the PRD's 1 s (OQ-33), while the delivery itself stayed at 28 ms or less under three CPU hogs (a value below zero means the page showed the change before the sender had the answer). Because the server publishes before it answers, a delay before `hub.Publish` (storage) is outside the measured span: prove a timing assertion with a temporary 1.2 s delay in the stream loop of `internal/server/stream.go` before trusting it. A burst is not one change: it times the queue's drain as well, so a spec that adds several changes in a row uses the 3 s `LIVE_MS` of `e2e/checklist.spec.ts` (P2-FIX-14, P2-20, P3-FIX-02).
- A unit test never waits a fixed time or a fixed number of `setTimeout(0)` ticks for work it does not control (WebCrypto, a fake fetch, rendering): Node runs WebCrypto on its own threads, and a busy machine outran `share.test.ts`'s five-tick `flush()` and pushed a 1000-event `session.test.ts` test past its 5 s timeout. Wait for the result the test then checks with `waitUntil(cond, what)` from `src/testutil/wait.ts` (it polls on the real clock and never moves a fake one; `vi.waitFor` does), and drive timers the code sets itself (backoff, long press, frame loop, revoke) with `vi.useFakeTimers()` + `advanceTimersByTimeAsync`. Only a check that something did NOT happen may settle for a short fixed wait, and a pure `Promise.resolve()` loop may stay where no real work is awaited. Keep tests from scaling with WebCrypto calls: seal a repeated payload once and store that blob under many seqs (`pushN`), and cache decryption per key and blob (`session.test.ts`). The same holds for e2e layout checks: the board and the card panel rebuild on every change the server confirms, so a box or hit test read once right after `toBeVisible` can meet a replaced element (`boundingBox()` gives null) or a layout that is not final. Poll a positive check (`expectOnTop`, `boxOf`, `expect.poll(...)` from `e2e/helpers.ts`), read box and hit test in one `evaluate`, and give a "not on top" check its final state first (P2-FIX-26).
- `RoomSession` applies events only inside its serial chain (`enqueue`); code inside the chain calls the `…Now` methods, never `load()`/`receive()`, or it waits for itself (P2-FIX-03a).
- The own changes in the queue depend on each other: a newer title replaces an older one, a description needs its card. After a restored backup some of them must be sent again, so a change of the queue that touches more than one item goes through `PendingQueue.batch`: `confirm` alone starts the next request at once, before an earlier item is put back. `settle` in `room/session.ts` is the only place that decides what is sent again (`renewOvertaken`).
- A `RoomSession` test that delivers an event with `receive` or `onEvent` puts the same envelope into the fake log (`fake.events`) first, as the server does. The session compares its last event with the log on a connect, on a catch-up and before a snapshot upload, and an event the log does not hold looks like a restored backup.
- A presence test payload with `at: 0` is ignored by `OnlineList` (a message more than 10 minutes old is a replay, P2-FIX-03b): build the fixture from the test's clock, or the member never shows as online.
- Chromium fires `blur` when a focused element is removed; jsdom does not. A view that rebuilds its DOM must ignore blur handlers while `isRebuilding()` and give the focus, caret and scroll back with `captureFocus`/`restoreFocus` — and it must carry `data-focus-key` on the control it wants back, or the focus falls to `body` and the board's add-card form takes it (P2-FIX-04a).
- Live edits in a rebuilt view can only be tested in Playwright: jsdom fires no blur on removal, so every unit test passes while the browser loses the user's typing (P2-FIX-04a).
- A view that rebuilds on every session change loses whatever a handler wrote only into an element: an inline error message vanished with the next rebuild (a remote change, or the view's own) while the typed draft stayed. Keep the message in a slot next to the draft and build the line with `fieldError(slot, field)` (`ui/field-error.ts`); reset the slot where the draft is reset. A unit test proves it by sending a `state` event and reading the error line of the rebuilt form (P2-FIX-21).
- Text a person typed into a card is never held only in a variable that the panel's close resets: every field of the card panel reads and writes its unsaved text through `views/card/drafts.ts` (`getDraft` / `setDraft` / `clearDraft`, keyed by card and field, kept on the session object in memory and never in storage — rule 10), clears it only after `send` returned `ok` or on Cancel / Discard, and an editor that opens with a draft shows `renderDraftNote`. Escape inside an editor is handled on the editor's wrapper (so it also works from Save and Cancel), only leaves the editor and keeps the draft; an editor that closes calls `focusAfterRender(<key of the button that opened it>)` and the panel's render gives that button the focus. A new field or editor in the card panel uses these three helpers and gets all of it; a field that saves when it loses the focus (the title) needs the note's `mousedown` `preventDefault` and the `relatedTarget` check, or a click on Discard saves the text first (P2-FIX-31).
- `send` returning `ok` means that a change is in the queue, not that it is on the board: the server can still refuse it, and a change that was stored first can make it impossible. Both arrive as a `rejected` session event with the `change` in it, and `views/unsaved-text.ts` (`placeBack`) puts the typed text back into its field, or the board shows it with a Copy button when the field is gone or in use. An open editor of that field shows the text only because its render asks `missesDraft` (`views/card/overwrite.ts`) before `followStored`; a new editor does the same. The person can have missed a change by someone else while their own one waited and covered it, so the `change` carries what they knew of the stored text (`seen`, `room/change.ts`), and the text comes back with that as its base. A new event type that carries typed text gets its line in `places()`, one that replaces a stored text also in `replacedTexts()`; a new type that two people can do at once gets its line in `isDone` (`room/change.ts`).
- An editor of a stored text (title, description, comment, checklist item, column name) can be open while someone else changes that text, and the room keeps only the last one it gets. Comparing the field with the stored text at save time then sends the old text back, although nothing was typed. Keep the text the editor started from (`base` in `views/card/overwrite.ts`): `followStored` in every render lets an untouched editor take the new text over, `renderChangedNote` shows it next to a typed one, a save by key or button asks with `askOverwrite` when `wouldOverwrite` says so, and a save on blur never replaces it. Handlers read the stored text from the session when they run, because a held-back rebuild leaves the card of the last render old.
- `captureFocus`/`restoreFocus` give a rebuilt field its text, focus and caret, but not what lives only in the old element: the conversion of an input method, the part of a date field that is being typed, a press whose click is still to come. Chrome can send no `pointerup` for a press that opens the list of a select, and a press can end in another window, so the hold of a press also ends when the pressed control changes, loses the focus or gets a key, when the window loses the focus, and when the pointer moves with no button down; `change` and `focusout` of any other control do not count, because the press itself takes the focus out of the last field. A view that rebuilds on every change therefore starts its render with `if (hold.skip()) return;` (`ui/render-hold.ts`). A list that follows a field while the person types (Find a card) is repainted alone; its field is never replaced. A new Enter or Escape handler needs no `isComposing` check: `installImeGuard` (`main.ts`) keeps those keys away from all of them. A date field sends `change` after the first digit of the year (year 0002), so a typed date is saved on blur or Enter only (`views/card/dates.ts`). The blur of a Tab comes before the focus reaches the next control, and a rebuild started from it takes that control away: release such a hold one task later. A browser test of "saved on leaving the field" leaves it with real Tab presses, because `.focus()` skips the controls in between. jsdom shows none of this: `e2e/typing.spec.ts` types with real keys and drives a conversion over the DevTools protocol.
- A `role="alert"` element that a rebuild creates again is read out again: every redraw after another person's change repeated a field error that was still showing. A field-error line is therefore plain text; `fieldError(...).show(message)` speaks it once through the page's one alert region (`announceAlert` in `ui/announce.ts`), and a rebuilt line says nothing. Never put `role="alert"` or `aria-live` on an element a view rebuilds (P2-FIX-24). The same holds for an element a rebuild only puts back (the side-panel frame's `.panel-error`) and for a message a view keeps in a variable of its own (the refused change that `sectionSender` in `views/card/send.ts` keeps for a card section, the card panel's send error): the line is plain text and the place that sets the message calls `announceAlert` once (P2-FIX-27). `role="status"` is a live region too: the board's status slot, its notes, the offline and sync banners and "No cards match these filters." are plain text, and the code that changes the state calls `announce`/`announceAlert` once; a live element that stays in the page (`.save-line`, `.filter-status`) is written only when its text changes (P2-FIX-28).
- `app.css` has its `@media (max-width: 640px)` phone block in the middle of the file. A phone rule placed there loses against a base rule of the same weight that comes later in the file (the Labels row rules did): put the phone override in a media block after the base rule, and measure the result at 360 px in the browser (P2-FIX-24). A side panel needs no phone rule of its own: `renderSidePanel` gives every aside `.side-panel`, whose rule holds the frame and the full phone width; a panel's own rule sets only its desktop width, and the loop in `e2e/phone.spec.ts` measures every panel (P2-FIX-28). Three phone rules hold for every screen without a rule of its own (P2-FIX-33): every field has 16 px text, by the one `font-size: 16px !important` rule of the phone block (a field that must be larger says so next to it, never a smaller size in a later rule); every button is 44 px at phone width and on a coarse pointer (the "Touch targets" block), and a tap target that is not a button (a row of a result list, a link in a list) joins the block at the end of the file; no field is wider than its dialog (`.dialog :is(input, select, textarea)`). A small control that must be a 44 px target is drawn inside its own 44 px box (the checklist tick box), never wrapped in a larger `<label>`: Chrome on Android gives a tap on such a label to the nearest control, which can be a button beside it. In an e2e spec, `locator.tap({ position })` measures from inside the element's border; tap such a box with `page.touchscreen.tap` at screen points, after scrolling it clear of the sheet's sticky title bar.
- A colour dot of the Labels panel is a sample of the label it gives: the chip's fill (`--label-<colour>-bg`) inside a ring of the chip's text colour (`--label-<colour>-fg`); it has no colour of its own. The ring is the part that reaches 3:1 against the panel and against its own fill (`theme.test.ts` computes both in both themes). Dots of different colours do not differ by lightness, as chips do not, so the name of the chosen colour stands after the dots and every dot has a title: the choice never rests on colour alone. A new label colour needs its two `--label-*` tokens in both themes and nothing else (P2-FIX-36, replaces the own dot colours of P2-FIX-24 and P2-FIX-27).
- A form that saves on `blur` (the column rename) cannot be tested by moving the focus somewhere else in a unit test: the blur commits, the form closes and the re-render detaches the element `focus()` was aiming at, so jsdom reports `activeElement` as null and the test proves nothing. Check "a render never takes the focus" on an editor without a blur handler (the add-card box) and check the focus request where the form is rendered directly (P2-FIX-04b).
- Vitest replaces every CSS import with an empty module, also with `?raw` or `?inline`, so a test that checks the stylesheets reads them from disk: `node:fs` with `import.meta.url`, which needs `// @vitest-environment node` (under jsdom the URL has the `http:` scheme) and the hand-declared `node:fs` types in `web/src/test-env.d.ts` (there is no `@types/node`) (P2-19a).
- jsdom answers `matchMedia(...).matches === false` for every query, so the phone-layout tests stub it with `stubMediaQuery` (`web/src/testutil/fakes.ts`); a view therefore asks `isPhoneLayout()` each time it lays out instead of caching the answer, or the stub could not flip it (P2-19b).
- A side panel uses `renderSidePanel` (`ui/side-panel.ts`): it owns the registry, Escape for the top panel, focus keeping, the one error line and the close; a view only builds its body. The body receives the frame object (`{ refresh, error }`), never a copy taken at first build: the frame builds the body before it returns, so a callback passed by value is the initial no-op and every handler built in that first render does nothing for ever (P2-FIX-13, P2-REVIEW).
- Only one side panel is open at a time, and `renderSidePanel` enforces it: it closes the open side panel before it builds the next one, so a new panel needs no code for it and a header button never closes another button's panel itself. Each button used to know only its own panel, so a second panel was laid over the first, and the panels have different widths. The old panel's `onClose` puts the focus on its own opener first; the new panel takes it one microtask later. The card panel is no side panel and stays open: a card opened from Archived sits on top of the Archived panel (P2-FIX-05), and "Manage labels" in a card puts the Labels panel on top of the card. `isTopPanel` finds side panels by `.side-panel`, not by a list of names. Since P2-FIX-30 an open side panel is a modal drawer and the header under it is inert, so a person can only reach this rule from inside a drawer ("Manage labels" in a card that was opened from Archived); `expectOneSidePanelPerPair` in `e2e/helpers.ts` checks for every pair that the second panel's button is out of reach while the first is open, and that one panel is open after the first was closed (P2-FIX-29).
- A panel over the board is a modal drawer, and `openDrawer(panel, close)` in `ui/drawer.ts` is the one place that makes it so: it puts the backdrop and the panel into `document.body`, makes every other child of the body `inert`, keeps Tab inside the panel, closes on a backdrop click with the panel's own `close`, and registers the panel. A new drawer calls it and gets all of that; `renderSidePanel` already does. The panel's `close` must call the function `openDrawer` returned **before** it gives the focus back: an opener on an inert page cannot take it, and `focus()` on it fails without an error. What may be open above a drawer or must keep speaking is listed in `NEVER_INERT` (dialogs, menus, the live regions of `ui/announce.ts`): a new floating layer that is added to the body before a drawer opens must join that list, or it is inert under the drawer. The backdrop closes on `click`, never on `pointerdown`: a press that starts in the drawer and ends outside (selected text, a drag) sends no click to the backdrop, and the second click of a double click (`detail > 1`) is ignored, because the first one opened the drawer under the pointer. The drawer fades in with `opacity` only: a `transform` would move its box for the length of the animation, and the e2e layout checks read boxes right after the panel shows. jsdom does not act on `inert` (an inert button still takes the focus and a click), so unit tests read the attribute and e2e proves the rest with a real click and real Tab presses (`e2e/drawers.spec.ts`). In e2e an open drawer covers the whole page: a test closes it (Escape, Close or a click on `.drawer-backdrop`) before it uses the header or the board, and `page.addStyleTag` does not work at all, because the app's CSP refuses a `<style>` element (P2-FIX-30).
- Every dialog goes through `openDialog` (`ui/dialog.ts`), and that function is the one place for the dialog rule: the dialog on top keeps the focus (a `focusin` on the document gives it back when code behind the dialog moved it, which a picker's outside-click handler does in the same click that opened the dialog), Escape and Tab are answered on the document in the capture phase (so Escape closes the dialog first, also while the focus is on the page), a dialog that rebuilds its body gets the focus on its first useful control (`initialFocus` may be a function, as in Share), and a dialog is cancelled when the drawer it was opened from closes (`closeDialogsOf`, called by `openDrawer`'s release). `confirmDialog` with `danger: true` starts on Cancel; a hand-built question about something that cannot be undone passes its Cancel button as `initialFocus` (Share's reset). A new dialog needs no code for any of this, and must not add an Escape listener of its own. In a unit test, jsdom keeps the focus on a removed element, so a rebuild test calls `blur()` first (P2-FIX-32).
- A short message that confirms an action and offers its way back ("Card archived" with "Undo") is a toast: `showToast` in `ui/toast.ts`, one at a time, spoken once through `announce`. `.toast` is in the drawer's `NEVER_INERT` list, because a toast under an open drawer must still take its click; a new layer that lives on `document.body` and must stay usable goes into that list too (P2-FIX-34).
- The tick of a chosen menu option is one CSS rule on `.menu-item[aria-checked="true"]::before` in `app.css`. A menu option that can be on or off sets `aria-checked` (`ui/menu.ts` `checked`, the filter menus) and draws no mark of its own (P2-FIX-34).
- The save status has its own slot in the header (`BoardHeader.saveSlot`, `.header-save`) with a reserved width, and the header's digits are tabular (`font-variant-numeric`, named for the buttons too: a button does not take it from its parent). A text that comes and goes, or a count that changes, must never share a flex row with items it can push; give it a fixed slot. `e2e/board-clarity.spec.ts` compares the items' positions (P2-FIX-34).
- No text in `app.css` is smaller than `0.75rem` (12 px); `theme.test.ts` fails on a smaller `font-size` (P2-FIX-34).
- A small remove action in a row ("Clear", "Remove", "Delete" of an assignee, a date, a link, a blocker, a checklist item, a comment, "Reset link" in Share, P2-FIX-54) has the class `remove-button` and no other look class; its own class keeps at most a margin (`theme.test.ts` checks it). The danger button is for the final actions of a whole thing ("Delete card", "Delete" in Archived, "Revoke") (P2-FIX-35).
- A view that empties a scrolling container and builds it again must give the scroll position back with `captureScroll` (`ui/focus-keep.ts`). Removing the focused element makes Chromium lay the page out at once, while the container is half empty, and the position is cut to what is left: a tick far down a checklist jumped the card to its top. jsdom has no layout, so only a Playwright test sees it (P2-FIX-35).
- A refused value stays in its field with the message directly under that field (the date fields keep it per field in `views/card/dates.ts`); it is never saved, and it leaves when the person changes the field or the other value it was checked against is saved. A message at the end of a section does not say which field it is about (P2-FIX-35).
- When several drawers are open only the top one's backdrop dims: `ui/drawer.ts` marks the others `is-covered`. Two dims on each other were near black in the dark theme (P2-FIX-35).
- No event says that an API token was revoked, so the board state cannot know it. The session asks the server for the token list (`RoomSession.checkTokens`) and keeps the agent members whose token is gone (`isRevoked`). A view that shows a member's name passes `session.isRevoked` to `memberLabel`, which adds "(revoked)"; a view that offers members for new work (Assign) leaves revoked agents out; a view that opens a list of members or of their actions calls `checkTokens` first. Only agents that were members when the request started are judged, because a token is registered before its member joins. A view link gets no token list and shows no mark (P2-FIX-36).
- A history or activity line can quote user text before the card's title (a checklist item, a label, a link title), so the place of the title is never searched for in the sentence: `roomActivity` gives it as `ActivityLine.cardAt`. A new line type that names a thing gets its name from `entryDetail` (the event plus the states before and after it), never from a new event field (P2-FIX-36).
- An inline button inside a sentence (a card's name in an Activity line) keeps its 44 px touch height with vertical padding that an equal negative margin takes back, so the line is as high as plain text. Giving it `min-height` alone makes every line with a name taller than the others (P2-FIX-36).
- A page that cannot open what was asked for is built with `renderErrorPage` (`views/error-page.ts`), a room that cannot be opened with `renderRoomProblem(code, …)`. Never put `renderError` or `renderEmpty` alone on a page: such a box has no name of the app and can be a dead end. `renderError` stays for a part of a page that failed (a list, a panel, a dialog). A new permanent failure gets its heading and sentence in `PERMANENT` there; every other code offers "Try again" (P2-FIX-37).
- Wording: "room" is the thing a person creates, names, shares, joins and burns ("Rename room", "Unnamed room", "joined the room", "a member of the room"); "board" is only the view with the columns and what is on it ("Back to board", "This board is read-only.", "read and change this board"). PRD.md uses the words this way (P2-FIX-37). Where a person sees their boards as a list for an AI app or behind a personal code, the word is "board" for the thing too: "Unnamed board", "Choose boards" (P3-21, P3-08c).
- A page inside a room has its address in the path (`/r/<roomId>/tokens`). The part after `#` is carried along unchanged and never moves into the path or a query. The board follows a `PageAddress` (`views/page-address.ts`) and never calls `history` itself: `views/room.ts` gives it `historyAddress`, a test gives `memoryAddress`. The router renders on every step in the history, so `renderRoomView` tells the address (`changed()`) when the same room with the same part after `#` is on screen, and opens the room only otherwise. A new page inside a room adds its name to `RoomPage`, `pageOfPath`/`roomPath` and the two path patterns (`router.ts`, `room.ts`) (P3-FIX-03).
- A view that shows something only once (a new API token) has one function for every way out (`TokensView.leave(then)`), and `holdsToken()` says when it must be asked: its own "Back to board", Escape, the browser's Back button (the board puts the address back and asks), "All rooms" and `beforeunload`. A new way out of such a view calls `leave`, never the close function (P3-FIX-03).
- An answer the person gave must not live only in the button that repeats it. Share's "Try again" once held the chosen "Reset and revoke these" in its click handler, so every rebuild of the row lost it. `LinkResets` (`views/share.ts`) now holds it per session, and the row is drawn from it. A request without a clear answer may have been stored: read the server's state before saying either, and never show it as done unless that state proves it. A failure may be forgotten only after an open dialog showed it: one that arrives while the dialog is closed is kept for the next opening. While a new question about the same thing is prepared or open, the button that repeats the old answer is disabled, so that two answers are never on their way at once.
- Leaving a room goes through the board's `LeaveGuard` (`views/board.ts`): it asks while a change waits for the server or typed text is not saved. "Rooms" calls `guard.leave`, the browser's Back and Forward buttons reach it through `holdRoom` (`views/room.ts`, called by the router), and `beforeunload` uses `guard.needed()`. A new way out of a room calls the guard; a new form of the board keeps its text in the board's `drafts`, so that the guard sees it, and a form that belongs to a column goes with it in `dropDeadForms`. A typed date lives only in its field and is reported by `unsavedDates` (`views/card/dates.ts`). A field that saves on blur must not save when its focus goes into a dialog (`inEditorNote`): the question would save the text it calls lost. When the room closes by itself (a reset link), nothing can be asked: the board shows the unsaved texts below the page that takes its place.
- A focus that runs before the caller appends the aside does nothing (a detached node cannot take the focus): focus in a microtask and only when `panel.isConnected` (P2-REVIEW).
- A board drop can replace its target before the browser fires a click. End click suppression on the next gesture and test opening a card before reloading the board (P2-FIX-47).
- A board with `scroll-snap-type: x mandatory` pulls a small programmatic `scrollLeft` step straight back to the snap point, so a drag's edge scroll never moves it: turn snapping off while the drag runs (`.board.drag-active`) and align the target column after the drop. A long-press touch drag can be driven in Playwright through CDP `Input.dispatchTouchEvent` (`e2e/phone.spec.ts`); a hold without movement sends no `pointermove`, so the edge scroll runs in its own frame loop (P2-FIX-19).
- An SSE read aborted mid-stream rejects the read race, so the loop ends in the `catch`, not in its `if (signal.aborted)` branch: the superseded-controller test must sit in the `catch` too, or a second `online` event starts a reconnect that aborts the next stream, once per second for ever (P2-REVIEW).
- The stream status leaves `offline` only for `online`: a reconnect attempt is no sign that the server is back, so `markConnecting` keeps `offline`. Before P3-FIX-01 every failed attempt set `connecting` again, which hid the offline banner for 2 s, and an e2e check "banner gone" passed while nothing was connected (12 of 20 measured restarts). In e2e, "no offline banner" means online only because of this rule; a unit test in `stream.test.ts` guards it (P3-FIX-01).
- The look has three materials (P2-FIX-38, calmer since P2-FIX-48): clay for what you press (buttons, list boxes; a card tile is a flat note with a folded corner), wells for what holds (columns, fields, tick boxes, pickers) and an almost opaque layer (the `--glass*` tokens) for what floats (the board header, menus, dialogs, drawers, toasts). A new part takes one of them from the tokens in `theme.css` (`--elev-*`, `--glass-*`, `--field`); it gets no shadow, border colour or fill of its own.
- A button's look is a set of custom properties on the base `button` rule in `app.css` (`--b-ink`, `--b-fill`, `--b-sheen`, `--b-shadow`, their `-hover` and `-down` forms, `--b-lift`, `--b-height`). The three state rules (hover, pressed or open, disabled) read them. A new kind of button sets the properties, or joins one of the lists (clay, ghost, plain, slot); it never writes its own `:hover` rule, which would lose the pressed and the open state. The height is `--b-height` and the least width `--b-width`, not `min-height` or `min-width`, so the phone rule `button { min-height: 44px; min-width: 44px }` still wins: a class that wrote `min-width` itself made the column menu button 30 px wide on a phone (P2-FIX-38).
- Every text field, select and textarea gets its look from one `:where(...)` rule, which has no weight. A field's own rule sets its width, its size or its font, never `border`, `background` or `color`: such a line switches the well, the hover line and the focus line off for that field. A field that has the focus has `--focus` as its border colour, so an e2e check of a field's resting border must take the focus away first (P2-FIX-38).
- A floating layer (menu, dialog, drawer, toast, the header) does not blur what is behind it. Its fill is solid, so a `backdrop-filter` cannot be seen but costs a frame on phones, most of all while the layer moved. Do not bring it back (P2-FIX-49).
- Motion has one home, `ui/motion.ts` (D-031). An overlay that closes is taken out of the document at once, and `leave(el, exit)` shows a dead copy on its way out: never wait for an animation before a state change. The copy has no ids, roles and focus keys, but it keeps its classes for 160 ms. The browser suite therefore runs with "reduce motion" (`playwright.config.ts`); a test of an animation goes into `e2e/motion.spec.ts`, which turns motion on and records the `animate()` calls. A board view that rebuilds calls `captureBoard` before `clear` and `playBoard` after the scroll positions are back; code that measures cards (a drag) calls `finishBoardMotion()` first (P2-FIX-49).
- The action that changes a section of the card is a `quiet-button` beside the section's heading (`withAction`, `views/card/context.ts`). A form that most cards do not need (links) stands behind a button and opens by itself when it holds a draft. What a section must not hide is a draft or an error (P2-FIX-50).
- A hover look that changes a surface or lifts it stands in `@media (hover: hover)`: a touch browser keeps `:hover` on the last thing that was tapped (P2-FIX-50).
- What a person chooses by its name (the actions or the target column of a menu or dialog) is compared by name again when they confirm, and an open column menu closes when its column changed: an id alone would act on a column they never saw. `closeStaleColumnMenu` (`views/column.ts`) and `saysOtherColumn` (`views/column-limit.ts`) do it (P2-FIX-50).
- The board page is a column as high as the window: the bars take what they need and `main.board` takes the rest, so no rule may count the height of a bar. `main.board` stands in a wrapper element inside `#app`: a rule for `#app > main.board` matches nothing (P2-FIX-50).
- The server takes 10 new AI connections a day from one address, and the whole browser suite is one address (it makes 9). An e2e test that needs an AI app joins a test that has one, or the last tests fail with "Too many new AI connections" (P3-19).
- `e2e/global-setup.ts` builds the Go binary but not the web app: it embeds the `web/dist` that is there. After a change in `web/src` run `npm run build` before `npx playwright test`, or the tests run against the page of an earlier build (P2-FIX-50).
- A registered return address is not always one that a browser opens: `new URL()` throws for some that the server accepts, and Chromium, Firefox and jsdom differ about broken `xn--` names. Read it only through `askerOf` (`views/ai-asker.ts`), also when it comes from the store (P3-08c).
- `theme.test.ts` allows a dark value only for a token that is a plain hex colour. A shadow, a glass fill or the canvas is therefore built once, in the first `:root` block, from ink tokens that have a light and a dark hex value (`--shadow-ink`, `--highlight`, `--edge`, `--glass`, `--glass-edge`, `--scrim`, `--bg-tint-a/b`). A new token that is no colour goes into `NON_COLOUR_TOKENS`; a new pair of ink and ground goes into `FIXED_PAIRS` (P2-FIX-38).
- The lift of a button or a card tile under the pointer is the `translate` property, never `transform`: the drag ghost, the toast and the skip link are placed with `transform`, and `translate` adds to it instead of replacing it. The reduce-motion block sets `translate: none !important`, so a new moving effect must use `translate` or name itself there. The tile's lift is set on `.card-item:hover`, so the tile and its actions button move together (P2-FIX-38).
- A box that scrolls cuts the shadows of what is in it. `.cards` therefore reaches to the column's edges with a negative margin and keeps the room for the tiles' shadows as its own padding (P2-FIX-38).
- An action of the room is an item of the Room menu (`views/header.ts`, `HeaderActions`), with a class `menu-<name>`; the bar itself holds only Rooms, Share, the avatar stack and the menu's button. A menu item has no open state, so a panel opened from the menu sets no `aria-expanded`, and it gives the focus back to `BoardHeader.menuButton()`: "Room" on the desktop layout, the three-line button on a phone. An e2e opens an item with `roomMenu(page, "<name>")` and reads the items with `roomMenuLabels(page)` (`e2e/helpers.ts`); both pick the right button for the layout (P2-FIX-39).
- Presence is decoded in one place, `watchPresence` (`views/online.ts`), and the board gives the same `Presence` to the avatar stack, the Room menu and the People panel. A view never reads presence events itself, or two parts of the page disagree about who is online. A page that just opened learns the others only at their next heartbeat, so an e2e that counts who is online waits up to 25 s for it (P2-FIX-39).
- On a phone a column has no header of its own: `app.css` hides `.column-header` (it comes back while the column is renamed), the name, the count and the done tick are on the column's tab, and the menu of the column in view is `.column-tabs-menu` at the end of the tab row. A phone e2e uses the tab and that button, never `.column-menu` or a visible `.column-title`. A column is as wide as the board there, so `.board` has `scroll-padding-left: 0`: with the desktop's padding every column snapped 12 px beside the screen's edge (P2-FIX-39).
- A sheet menu on a phone (`openMenu(..., { sheet: true })`) has a scrim that closes the menu on the click, not on the press. Closing on the press takes the scrim away before the click is made, and the click then lands on whatever is under it (P2-FIX-39).
- An element that is moved out of the window with `transform` until it has the focus (the skip link) still throws its shadow into the window: the skip link's shadow was a faint shape above the header at the top left of every board. Such an element gets its shadow only in the state that shows it (`.skip-link:focus`) (P2-FIX-39).
- A server started by hand for screenshots has the bundle of the moment it was built (`go:embed`): after a change in `web/src` run `npm run build` and build the Go binary again, or the pictures show the old page (P2-FIX-39).
- `stubMediaQuery` (`web/src/testutil/fakes.ts`) never calls a change listener, so a unit test cannot flip the layout through `matchMedia`: it sets the stub and calls the view's `relayout()` (P2-FIX-39).
- e2e: a value that is read once (`evaluate`, `boundingBox`, a computed style) right after a change races the rebuild that the server's answer starts. The element the locator found can be out of the page by then, and `getComputedStyle` of such an element gives empty strings (`""` instead of a colour). Wait with `waitForStoredChanges(page)` between the change and the read; an `expect(locator)` assertion needs no wait, because it asks again (P2-FIX-39).
- An action on a row of the card (a checklist item) is an entry of the row's `⋯` menu, not a button of its own: the row shows what it is, and the menu holds Edit, Move up, Move down and Delete (`views/card/checklist.ts`). The button has `aria-haspopup="menu"`, an `aria-label` that names the item and a `data-focus-key`, so the focus returns to it after the card is rebuilt. In e2e use `checklistMenu(page, item, action)` (P2-FIX-40).
- The card is rebuilt under an open menu (another person's change, the server's answer). A menu entry therefore reads the list from the session's state when it is pressed, never from the list that was on screen when the menu opened: a stale index moves or deletes the wrong item (P2-FIX-40).
- A menu over a drawer has the class `menu-solid`: the ground of a card, so that it stands out from the drawer (P2-FIX-40).
- The same holds for a dialog, a question and a held field: what a person chose is kept as an id (the card before the new place, the option of a list), never as a number, and the state is read again when they confirm. A field whose rebuild is held (a date) remembers the stored value it showed: unchanged means nothing is sent, and a changed one asks before it replaces a newer value (P2-FIX-52).
- `openMenu` puts a menu above its anchor when there is no room under it. An e2e check of a menu's place therefore accepts both sides, and checks that the menu is inside the window (P2-FIX-40).
- `position: sticky` stops at the inner edge of the scroll container's padding, not at its border. A footer that must reach the drawer's own edge has a negative `bottom` of the size of the padding and the same negative margin; the drawer gets `scroll-padding-bottom`, so that a field which takes the focus is not left under the footer (P2-FIX-40).
- A button that must be 44 px high for a finger inside a line that must stay low ("Clear" in a date's label line) keeps its height and gives it back with a negative vertical margin. Do not make it lower than 44 px on a phone (P2-FIX-40).
- A click outside a picker closes only the picker: the listener runs in the capture phase and takes the picker's own nodes out of the page. A full rebuild there replaces the control under the click, and a tick box that leaves the page during its click never sends `change` (P2-FIX-53).
- Whatever gives the focus back to an opener uses `focusOr(opener, fallback)` (`ui/focus-keep.ts`): the layout can have changed since, and `focus()` on a hidden control fails without an error. The header's own layout listener is registered before the others of the board, so `boardHeader.menuButton()` is already the button of the new layout when a menu or a sheet closes on the same change (P2-FIX-53).
- One change of the part after `#` sends `popstate` and then `hashchange`. The router takes a personal code out of the address at the first one, so the second one finds an address without a code and must not render the page again (P3-21).
- `history.replaceState` cleans the address and the entry of the tab, but Chromium's own list of visited pages keeps the full link that was opened. No text may say that a code in a link leaves no trace in the browser (P3-21).
- A router test starts a router of its own, and its `popstate` and `hashchange` listeners stay on `window` for the next test: `router.test.ts` takes them away after each test. Before that, the router of an earlier test could take the code out of the address first (P3-21).
- `watchMyBoards` calls back after every sync and every change of the stored rooms, also when nothing on the screen is different. A view that follows it compares what it shows with what it would show, and only then draws again or asks the server (`device-rooms.ts`, `ai-access.ts`); it draws through `renderHold`, or a sync takes the button away under a press (P3-21).
- Removing a board can now ask one of two questions: with a personal code in use it leaves the list on every device. A view that removes a board uses `askRemoveRoom` (`views/remove-room.ts`), never a question of its own (P3-21).
- The web app may weigh 150 KB gzipped, `app.js` and `app.css` together, and `node build.mjs` fails above that. Look for a helper before you write one: a form, a question, a picker, a QR code and a Copy button have theirs in `ui/` and `views/card/`. Merging two copies saves little, because gzip has merged them already; code and texts that nobody needs save most (P3-21).
- The server also takes 10 new personal lists a day from one address, and 5 with the same board, and the whole browser suite is one address. `e2e/my-boards.spec.ts` makes 4; a test that needs a code joins one of them (P3-21).

**Docker**
- Check the finished image with `docker image inspect kanished:dev --format '{{.Size}}'`.
  The product target is below 20,000,000 bytes. The CI threshold of 20 MiB and the size of
  the executable alone can both miss an oversized local image. Recheck after Go upgrades
  and test both `serve` and `mcp` in the image. Only the Docker build disables standard
  library inlining to save space, so normal Go tests use different compiler flags (P2-FIX-46).

## Changelog

[CHANGELOG.md](../CHANGELOG.md) follows Keep a Changelog. Each task adds lines under
`## [Unreleased]` (`### Added`, `### Changed`, `### Fixed`, `### Removed`), user-facing wording,
with the task ID at the end, e.g. `- Health check endpoint for Docker (P0-01)`.

## Versioning

- Semantic versioning. The version is the git tag; the binary gets it with
  `-ldflags "-X main.version=X.Y.Z"`.
- During a phase the version stays at the previous release (initially `0.0.1`). Phase 1 → 0.1.0 …
  Phase 5 → 1.0.0. Fixes between releases: patch bump.

## Releases

Done as its own session when PROGRESS.md shows the phase's OWNER box ticked and the Release box
unticked:

1. In CHANGELOG.md, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` and add a fresh empty
   `## [Unreleased]` above it.
2. `docker build --build-arg VERSION=X.Y.Z -t kanished:X.Y.Z .` must succeed.
3. In PROGRESS.md tick the Release box, set the phase to `done` and the next phase to `in progress`.
4. Commit as `chore(release): vX.Y.Z`, tag `git tag -a vX.Y.Z -m "Kanished X.Y.Z"`. Pushing the
   commit and the tag needs the owner's yes. Release notes contain no attribution.
5. Report where the release artifact is. Stop.
