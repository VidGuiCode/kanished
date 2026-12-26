# Testing

How Kanished is verified: automated checks run by agents and CI, a full review by a fresh agent
session at the end of each phase, and a milestone checklist per phase that the owner runs. The
owner tests behaviour only and does not review code. Commands:
[CONVENTIONS.md §Verification commands](CONVENTIONS.md#verification-commands).

---

## 1. Test levels

| Level | Who | Where | Required |
|---|---|---|---|
| Unit tests | agents | Go `*_test.go`, web `web/src/**/*.test.ts` | for all logic a task adds (the task lists the cases) |
| Shared test vectors | agents | `testdata/vectors/` (from Phase 1) | crypto and protocol: Go and TypeScript both pass. `snapshots/content.json`: snapshot texts with a hand-written `valid`, run by Go `TestLoadStateVectors` and `snapshot.test.ts`. `snapshots/go-canonical.json`: Go canonical states that `snapshot-go.test.ts` loads in the browser; rewrite it only with `go test ./internal/events -run TestGoCanonicalFixture -update` (P3-11) |
| Quality checks | agents, CI | `bash scripts/verify.sh`; CI also `go test -race` | every task |
| End-to-end (browser) | agents, CI | `web/e2e/*.spec.ts` via `npm run e2e` inside `scripts/check.sh` (Playwright, real Chromium against a real `kanished serve`); teardown scans data dir + log for plaintext | from P1-13 |
| MCP end-to-end | agents, CI | `internal/e2e` via `go test ./...`: the built program as server and as bridge, an AI app with a token and one that signs in; the board is read back over the HTTP API, and the data folder, all logs and everything the bridge sends are searched for content and secrets | every task touching MCP |
| Fuzz tests | agents (seeds), CI (30 s per target) | Go `Fuzz*` in `internal/crypto` and `internal/events` (seeds run in `scripts/check.sh`, `-fuzz` in the CI `fuzz` job); seeded property tests in `web/src/**/fuzz.test.ts` | from P1-14 |
| Coverage gate | agents, CI | part of `scripts/check.sh` (from P0-04): Go total ≥ 80%, web lines ≥ 80% | every task; never lowered |
| Phase review | fresh agent session | `planning/tasks/_REVIEW.md` (private): reads all phase code, runs every manual step, fixes findings | end of every phase, before the owner test |
| Release build | agents | `docker build -t kanished:dev .` | last task of every phase |
| Manual task tests | owner | local Docker or `go run` | steps in each task file and report |
| Milestone test | owner | VPS behind the reverse proxy (from Phase 1), Docker image built from `main` | the checklist in §5 |

**Firefox and Safari.** `npm run e2e` runs in Chromium only. Before each release, and after a change that depends on the
browser (dates, focus, scrolling, touch, the clipboard), run the same tests in the two others: once
`cd web && npx playwright install firefox webkit` (on Linux also `sudo npx playwright install-deps firefox webkit`), then
`npm run build && npm run e2e:browsers`. It runs Firefox, then WebKit, the engine of Safari, then
`phone.spec.ts` in WebKit as an iPhone (`web/playwright.browsers.config.ts`), stops after the first of the three that has
a failure, and takes about an hour. One alone: `npx playwright test -c playwright.browsers.config.ts --project=webkit`. It is not
part of `verify.sh` or CI. WebKit on Linux or Windows is not Safari on an Apple device: the finger is one that the test makes
up, so a drag with a real finger and the keyboard on the screen stay with the owner's phone.

### Must-have unit tests (by area)

- Config: defaults, every format, every invalid value.
- Logging: redaction of fragments, tokens, auth headers.
- Crypto (Phase 1): encrypt/decrypt round trip, wrong key fails cleanly, damaged ciphertext fails
  cleanly, test vectors match in Go and TypeScript.
- Store (Phase 1): append order, concurrent appends, a room file contains no plaintext.
- Accessibility (P5-06): `web/src/theme.test.ts` measures the contrast of the colours in both themes;
  `web/e2e/a11y.spec.ts` checks the pages and the panels, menus and dialogs of normal use with axe-core;
  `web/e2e/keyboard.spec.ts` goes from the start page to an export without a mouse, and looks whether a bar covers the
  control that has the focus.

## 2. Test targets (owner)

- Local: `docker compose up -d --build`, http://localhost:8080.
- VPS (from Phase 1): the image built from `main`, behind the owner's reverse proxy and domain.
- Reverse-proxy examples (`deploy/`): `docker build -t kanished:dev .`, then `bash scripts/test-proxies.sh`. It
  prints `ok` for Caddy, Traefik and nginx, and `warning found, ok` for nginx without the trusted address. Not part of `verify.sh`.
- Browsers: a desktop browser and a phone browser. AI clients (Phase 3): Claude Code, claude.ai Connectors.

## 3. Prerequisites (owner)

- Go, Node 22, Docker on the development PC.
- VPS with Docker and a reverse proxy (from Phase 1).

## 4. How milestone results are recorded

1. When the last task of a phase is done, PROGRESS.md shows the phase as `awaiting owner test`.
2. The owner builds from `main` in the main checkout and works through the phase checklist (§5).
3. Every failing item becomes a fix line in PROGRESS.md above the OWNER box:
   `- [ ] P1-FIX-01 <what fails> (TESTING §5 P1 item 4)`. Fix lines are tasks (commit
   `fix(P1-FIX-01): …`, with a regression test).
4. When everything passes, the owner ticks the OWNER box. The next session performs the release.

## 5. Milestone checklists

Each item: do the steps, compare with the expected result. "✓" only if it fully matches.

### Phase 0 — Scaffold (checkpoint, no version)

- [ ] `bash scripts/verify.sh` passes on the owner's PC (web checks, gofmt, vet, staticcheck, tests,
      govulncheck, actionlint).
- [ ] `docker compose up -d --build` → `docker compose ps` shows `healthy`.
- [ ] http://localhost:8080 shows the start page with the "Create room" form and "Rooms on this
      device" (with "No rooms on this device yet." until this browser remembers one); dark mode
      follows the system.
- [ ] `docker image ls kanished` shows under 20 MB.
- [ ] `git ls-files` shows no `planning/`, `AGENTS.md`, `CLAUDE.md`, `.agents/`, `.vibe/` or `AGENTS.local.md`.
- [ ] `git log` shows no attribution line in any commit.

### Phase 1 — v0.1 "Encrypted board"

Run together with the Phase 0 list and Phase 2 items 1–11 (combined test, OQ-15).

**Setup:** build the image from `main` and run it on the VPS behind the reverse proxy and your
domain (`docker compose up -d --build`). Use a desktop browser and a phone browser. Below,
`https://<domain>` is your instance.

Each item: do the steps, compare with the expected result. "✓" only if it fully matches.

- [ ] `docker compose ps` on the VPS → the service is `healthy`. `https://<domain>` → the start page
      with "Kanished", a short explanation, the form "Room name" and "Your name" and the button
      "Create room"; "Rooms on this device" lists what this browser remembers, or says
      "No rooms on this device yet.".
- [ ] Desktop: click "Create room" with both fields empty → "Please enter a room name." and "Please
      enter your name." appear under the fields; nothing is created.
- [ ] Desktop: create a room "<unique word> project" with your name → the board opens at once with
      the columns To do, Doing, Done; the address bar shows no `#…`.
- [ ] Add a column, rename it, move it with "Move left" and "Move right", then delete it (it is
      empty, so no question is asked) → each change shows at once and "Saved" appears.
- [ ] Add several cards to two columns → each card shows only its title, in the order you added them.
- [ ] Open a card → a panel opens at the side. Change the title; in "Description" type `**bold**`, a
      bullet list, a `code` word and a link `[test](https://example.com)` → shown formatted; the link
      opens in a new tab.
- [ ] In a description, type `<script>alert(1)</script>` and `[click](javascript:alert(1))` → both
      appear as plain text; no popup; "click" is not a link.
- [ ] In the card panel click "Delete card" → "“<title>” will be deleted for everyone. This cannot be
      undone."; confirm → the card is gone.
- [ ] Delete a column that has cards → the question names the column and says how many of its cards
      are archived and that they can be restored from Archived; "Cancel" keeps everything.
- [ ] Drag cards with the mouse within a column and to another column, and drag a column to a new
      place → the order changes and every column keeps its colour, also when another one is deleted or
      ticked as Done; a plain click still opens the card panel.
- [ ] Reload the page (F5) → the board is exactly as you left it. Run `docker compose restart` on the
      VPS and reload again → still the same.
- [ ] Phone: open the owner link → the board works at phone width: the columns scroll sideways one
      at a time with the column tabs above them, a card opens full screen, a long press on a card
      lets you drag it to another column. The first change asks "Your name on this board" once.
- [ ] Change one letter after `k=` in the owner link and open it → "This link's key does not match
      this room."; open `https://<domain>/r/AAAAAAAAAAAAAAAAAAAAAA` (no part after `#`) → "Open
      this room with its link."; cut the part after `#` short (`…#k=abc`) → "This link is
      incomplete. Copy the whole link, including the part after #." No blank page, no crash.
- [ ] Turn the network off on the phone (or DevTools → Offline on desktop) → "Offline —
      reconnecting…" appears at the top; turn it on again → the banner disappears and the missed
      changes arrive without a reload.
- [ ] On the VPS: find the volume path (`docker volume inspect <project>_kanished-data`, field
      `Mountpoint`) and run `sudo grep -rl "<unique word>" <Mountpoint>`, then the same with your
      display name and a card title → no file is listed.
- [ ] `docker compose logs kanished` and the reverse proxy's access log contain no `#k=`, no `k=`
      value, no card title and no display name.

### Phase 2 — v0.2 "Together"

The owner's checklist for the v0.2 milestone. Behaviour only, no code. Run it on the VPS behind the
reverse proxy with the image built from `main`. Use three browsers:

- **A** — desktop browser, creates the room (owner).
- **B** — phone browser, joins with the join link.
- **C** — a third browser (or a private window on the desktop), opens the view link.

Each item: do the action, compare with the expected result. Tick only if it fully matches. A
failing item becomes a `P2-FIX-NN` line in PROGRESS.md above the OWNER box (docs/TESTING.md §4).

#### Checklist

- [ ] 1. **A** creates a room "Milestone 2" with the name "Ana" → the board opens at once with To do,
      Doing, Done; no key card; the address bar shows no `#…`. Reload → the same board.
- [ ] 2. **A** sees the chip "Key not saved" beside the room name (on a phone: a dot on the menu
      button, on its side a dot beside the name, and "Save owner key — Not saved" in the menu) → click it → "Download room-key.json"
      → the chip is gone, also after a reload. The file holds one owner link and your domain.
- [ ] 3. **A** opens Share → a join link and a view link, each with Copy and a QR code. Send the join
      link to **B** by scanning its QR code with the phone.
- [ ] 4. **B** opens the join link → asks once for a name; enter "Bo" → the board opens in under 30
      seconds from opening the link. Reload **B** → no name prompt again. **B**'s Share shows only
      the join link.
- [ ] 5. **C** opens the view link → the board shows "View only"; there is no way to add, edit, move
      or delete anything, also not in an opened card.
- [ ] 6. Open the owner link from `room-key.json` in another browser (or a private window) → it
      opens "Milestone 2" as Owner; its Share shows the same two links as **A**.
- [ ] 7. **A** adds a card "Live" → it appears on **B** and **C** within about 1 second. **B** drags
      it to Doing → **A** and **C** show it there within about 1 second.
- [ ] 8. **A** and **B** rename the same card at the same moment → after a second all three
      browsers show the same title.
- [ ] 9. Close the second owner browser of item 6 at least one minute before this item. All three
      headers show three avatars with a dot; pointing at them (or Tab to them) lists Ana, Bo and
      Viewer under "Online now", and People marks the same three "Online". Close **C** → after
      about a minute **A** shows two. Open **C** again → it shows the others within about two seconds.
- [ ] 10. Turn on flight mode on **B** → "Offline — reconnecting…" appears and editing is paused.
      **A** adds two cards. Turn flight mode off → the banner goes away by itself and **B** shows
      both cards, without reloading.
- [ ] 11. Stop the container on the VPS for 20 seconds, start it again → **A** and **B** show the
      offline banner, then recover by themselves; all boards are identical afterwards.
- [ ] 12. Open a card on **B** → add a checklist with three items (one with `**bold**` text), tick
      one, move one up and delete one from the item's `⋯` menu → **A** sees every step live; the tile shows
      the progress.
- [ ] 13. **A** writes a comment with Markdown and a link → **B** sees it with "Ana" and the time;
      **B** cannot edit Ana's comment; **A** (owner) can delete **B**'s comment. Do that while **B** edits
      it → **B** reads "The comment is no longer on the board. Your text is above the columns, ready to
      copy."; "Show text" goes to the text, and "Copy" copies it.
- [ ] 14. **A** assigns a card to Bo and to "Any agent" → the tile shows both on **B**. On **B** (phone)
      tick two people one after the other → the list does not move under the finger. **B**
      changes their name to "Bob" in People → **A** shows "Bob".
- [ ] 15. **A** creates labels "bug" (red) and "ui" (blue) and puts "bug" on a card → **B** sees the
      red chip; creating a second "BUG" is refused. A label that is created from an open card ("Edit
      labels" → "Create a label" or "Manage labels") is on that card at once.
- [ ] 16. **B** sets priority Urgent and a due date of yesterday on a card in To do → it shows
      "Urgent" and "Overdue" everywhere; moving it to Done removes "Overdue". A card that is due
      today has a yellow "Due today". A start date after the
      due date is refused with a message.
- [ ] 17. **A** adds a link `https://example.com` titled "Example" → it opens in a new tab on **B**;
      `example.com` without `https://` is refused.
- [ ] 18. **A** makes card X "blocked by" card Y → X shows "Blocked" everywhere; trying to make Y
      blocked by X is refused as a cycle; moving Y to Done removes "Blocked" from X.
- [ ] 19. **A** archives a card → it disappears from all boards and is listed under "Archived";
      **B** restores it → back at the bottom of its column. Deleting a column with cards says the
      cards are archived, and they appear in "Archived".
- [ ] 20. **A** sets a card limit of 2 on Doing with 2 cards → header shows "2 / 2" in the warning
      colour; adding a third card asks first; "Add anyway" shows "3 / 2".
- [ ] 21. On **A**, filter by text, label, priority, due "This week" and "Blocked" → only matching
      cards show, with "Showing N of M cards" or one "No cards match", and nothing in the bar moves; sort by priority puts Urgent first; the address bar
      never shows the filter; reloading the tab keeps the filter. Add a card that the filter does not
      show → "Card added. The filter hides it."; "Clear filters" shows the card.
- [ ] 22. Open a card that was created, moved and commented on → its History lists those changes
      with names and times (no "via …" there). **A** opens "Activity" → every change in the room,
      newest first, each with "via owner link" or "via edit link"; after "API tokens" → "Create token" for
      "Helper" a line says "added the AI agent “Helper”"; **B** and **C** have no "Activity" in the Room menu.
- [ ] 23. Keyboard only on **A**: Tab to a card, Space, arrow right, Space → the card moves to the
      next column and **B** sees it; "Move to…" moves a card to a chosen position.
- [ ] 24. **A** renames the room → all headers show the new name. On **B**, the start page lists the
      room under "Rooms on this device"; opening it works without the link; "Remove" asks first and
      removes it. In a fresh browser create a room "Lost", do not save the owner key, open the start page in a
      second tab and press "Remove" → the question begins with "You have not saved the owner key." and offers
      "Save owner key". Press "Remove" → the open board says "This browser does not keep this room. Save the
      owner key now, or you can lose the room.", and "Rooms" asks before it leaves.
- [ ] 25. Open Share on the second owner browser (item 6) too. **A** resets the view link in Share → **C** shows
      "This link was replaced" within a few seconds; Share on **A** and the open Share of the second owner
      browser both show the new view link with "New link — the old one no longer works.";
      it works in a fresh browser; **B** is not affected.
- [ ] 26. On **B** (phone, 360 px or more): one column per screen with swipe and a column switcher;
      the card opens full screen; buttons are easy to tap; no sideways page scroll; long-press drag
      moves a card to the next column. **B** looks at Done and **A** deletes a column before it → **B** still
      sees Done.
- [ ] 27. Switch **A** and **B** to dark mode → every screen, panel, dialog, date picker and label
      is readable; the QR codes stay black on white.
- [ ] 28. On the VPS, search the room file for "Milestone 2", "Bo", the comment text and a label
      name (for example `grep -c` on the file in the data volume) → no match; `docker compose logs`
      contains no `#k=` and no `t=` value.
- [ ] 29. On **B** (phone), with the Back button or gesture of the phone: open a card, in it "Edit labels", then "Create a
      label" or "Manage labels" → Back closes the labels, the next Back closes the card, and you are still on the board. The
      same closes Share, People, Filters, the menu and a question (as "Cancel"). Type a description, do not save it, and
      press Back → the card closes; open it again → the text is there. Save it, close the card with × and press Back once →
      you leave the board. Create a new room on the phone and press Back → the start page shows, with the new room in the
      list.

### Phase 3 — v0.3 "AI agents"

The owner runs this list after P3-REVIEW, on the VPS behind the reverse proxy, with the image built
from `main`. Each item: do the steps, compare with the expected result, tick only on a full match.
A failing item becomes a fix line in PROGRESS.md above the OWNER box
(`- [ ] P3-FIX-NN <what fails> (TESTING §5 P3 item N)`).

**Before you start**
- Deploy the image from `main` on the VPS. Set `KANISHED_PUBLIC_URL=https://<your host>` in
  docker-compose. The reverse proxy forwards `/mcp`, `/oauth/*` and `/.well-known/oauth-*` like
  every other path.
- On the PC: the `kanished` binary built from `main` (`go build -o kanished.exe ./cmd/kanished`),
  on `PATH`. Claude Code installed, and Codex if you have it. A claude.ai account that can add custom connectors.
- Create a fresh room on the VPS called "Milestone 3" and keep its owner link open in a desktop
  browser. Open its edit link on the phone.

#### Tokens page

- [ ] 1. Board header (owner link) → "Room" → "API tokens" ("For AI agents") → the page "Connect an AI app". It says,
      **before** you connect anything, that the server can read a board while an AI app works on it, and asks "Which AI
      app do you want to connect?" with four answers, none of them chosen. Below stand "No AI app is connected in this
      browser." and "No API tokens yet." The view link's Room menu has no "API tokens".
- [ ] 2. Choose each answer in turn; only the steps for that one show, beginning with "Sign in, without a token":
      "claude.ai, ChatGPT or another web app" has the address of your server to copy and nothing about tokens. "Claude
      Code" and "Codex" have their own command with your address, then "Private: the server never reads the board" and
      "With a token". "Another program" has the address, and the same two other ways.
- [ ] 3. Choose "Claude Code". Under "Private: the server never reads the board" create the local token "Claude local",
      Read and edit → the token is shown once with the steps for Claude Code: the folder the line is for, and
      `claude mcp remove kanished` if a board is connected there already. The "Copy" button copies exactly the line
      shown. After "Done — I copied it" the token is gone from the page; the list "Active tokens" shows
      "Claude local · Local · Read and edit · Never".
- [ ] 4. Open the members list on the board → "Claude local" is there as an agent and can be
      assigned to a card.

#### Claude Code with the bridge (local token)

- [ ] 5. Paste the copied line `claude mcp add kanished -e KANISHED_TOKEN="kan_local_…" -- kanished mcp` in a
      terminal, start `claude`, type `/mcp` → "kanished" is connected and lists 17 tools.
- [ ] 6. Ask Claude: "Show me the Kanished board." → it lists the three columns and their cards
      exactly as the browser shows them.
- [ ] 7. Ask: "Create a card 'Agent test' in To do with high priority, due next Friday, assigned to
      you, and add a checklist with two items." → within a second the card appears in the desktop
      browser **and** on the phone, with priority, due date, assignee "Claude local" and the
      checklist. The card history says it was created by "Claude local".
- [ ] 8. In the browser, assign a second card to "any agent (@ai)" with priority Urgent. Ask Claude:
      "What is my next task?" → it names the Urgent @ai card (urgent beats high). Mark that card as
      blocked by another open card in the browser, ask again → it now names "Agent test". When no card is
      left, Claude says that it looked for cards of the agent "Claude local", not for yours.
- [ ] 9. Ask Claude to move "Agent test" to Doing and comment "Started" → both show in the browser
      within a second; the comment's author is "Claude local".

#### An AI connection with its token (Claude Code over HTTP)

- [ ] 10. Create a second room "Milestone 3b" in the same browser and add a card "Only here". On the API
      tokens page choose "Claude Code", open "With a token" and press "Connect with a token" → the name "Claude Code"
      is proposed and every board says "No access". Name it "Claude HTTP", set "This board" and "Milestone 3" (under
      "Other boards") both to Read and edit → a warning about text on one board shows; after "Connect" the token
      (`kan_ai_…`) is shown once; the header of both boards shows "AI connector active" on the desktop and on the phone.
      After "Done — I copied it" the app stands once on the page, under "Connected apps", with the day and time of
      connecting, and "Active tokens" does not list it again.
- [ ] 11. Run the copied line `claude mcp add --scope user --transport http kanished-web https://<host>/mcp --header "Authorization: Bearer kan_ai_…"`
      (its name lets it stand beside the `kanished` of the bridge), restart `claude`, `/mcp` →
      "kanished-web" connected; "Which Kanished boards can you see?" names both boards; "Archive the
      card 'Agent test' on Milestone 3" → the card disappears from that board and is in its Archived
      list; "Milestone 3b" is unchanged.
- [ ] 12. Change "Milestone 3b" to **Read** on the API tokens page → "Saved". Without any change in Claude Code, ask it to
      create a card there → Claude reports "This token is read-only." and that the owner
      can change it under Room > API tokens; no card appears. Set it to
      **No access** and ask for the board → `No board "Milestone 3b" is open to this AI app.`, and
      "Milestone 3" is offered instead; "Milestone 3" still works. Set "Milestone 3b" to **Read** again → the page says
      "Saved. An app that gets a board back is a new member there: assign its cards again."
- [ ] 12a. Choose "Claude Code" again. Run the two lines under "Sign in, without a token", with the name
      `kanished-signed` instead of `kanished-web`, so that the app of item 10 stays → a page of Kanished opens and says
      "It is a program on this device." Choose "Milestone 3" → `/mcp` in Claude Code shows "kanished-signed" as
      connected. Run `claude mcp remove kanished-signed` and both lines once more → the page says that an app of this name is on your list of connected apps already, since when, and where to disconnect it; it offers
      no "Use these boards". Press "Cancel". The API tokens page then has one app that signed in from this computer.
- [ ] 12b. If you have Codex: choose "Codex" and run the line under "Sign in, without a token" → the page of Kanished
      opens by itself. Then make a local token for Codex and run its line → `codex mcp list` names both.
- [ ] 12c. Rename "Milestone 3b" to "Milestone 3" and open the API tokens page → wherever the two boards are listed, each
      has the time you last opened it and its id beside its name; the id is the one that `list_boards` names to the AI
      app. Rename it back → times and ids are gone.

#### claude.ai with OAuth

- [ ] 13. In claude.ai: Settings → Connectors → Add custom connector → name "Kanished", URL
      `https://<host>/mcp` → Connect → a Kanished page opens: "Connect this AI app?", below it
      `claude.ai` in large letters and what the app calls itself. No warning about the address. Every
      board of this browser says "No access". Choose "Read and edit" for "Milestone 3" and press
      "Connect" → you return to claude.ai and the connector is connected. Press Back in the browser → the
      Kanished page does not come back. On the API tokens page the app says "Signed in from claude.ai. To
      sign in again, start in the AI app." and has no "New token". (If the page was
      open in another tab all the time, it says so there too, without a reload. An app that never finished signing in says
      "Nobody is signed in now. If you just connected it, wait a minute. Otherwise start again in the AI app, or
      disconnect it here.")
- [ ] 14. In a claude.ai chat with the connector on: "Show my Kanished board, then add a comment
      'Hello from claude.ai' to any card in Doing." → the comment shows in the browser within a
      second.
- [ ] 15. Disconnect the connector in claude.ai (not in Kanished) and click Connect again → the Kanished
      page shows the name of the app, "Milestone 3 Read and edit", when it was connected and the button "Use these boards". Press "Cancel" →
      claude.ai shows that the connection was refused; nothing changes on the board. Connect once more
      and press "Use these boards" → claude.ai is connected again, and the API tokens page still has one
      app from claude.ai.
- [ ] 15a. Copy the address of the Kanished page while it is open (Connect again in claude.ai) and open
      it in a private window → "This browser does not know your boards", with "Open my boards here" and
      "Cancel". Open `https://<host>/oauth/authorize` → "This sign-in link does not work", with "Back to
      start".

#### Disconnect, burn, privacy

- [ ] 16. Disconnect "Claude HTTP" in Kanished → the next request from `kanished-web` fails with "This
      token is not valid any more."; claude.ai still works. In Share (owner) of "Milestone 3" press "Reset
      link" at the join link → the question says that the AI app from claude.ai stays connected and that you can
      disconnect it on the API tokens page. Press "Cancel". Now disconnect claude.ai too → its next request
      fails; the header shows `AI connector was used since <today's date>` on desktop and phone, and it
      stays.
- [ ] 17. Open the tokens page with the **join** link in a browser that owns no board. The answer "claude.ai, ChatGPT or
      another web app" is not there, and the page says that only the owner can connect these. "Claude Code" shows only
      the private way; a local token works. In Share (owner), reset the join link. The
      dialog lists the local token created with the old join link. Choose `Reset and revoke these`. That token
      stops working at once.
- [ ] 17a. On "Milestone 3" assign a card to "Claude local". Create a second local token "Claude two" and paste its
      line with the name `kanished-two` instead of `kanished`. Revoke "Claude local", start `claude` and ask for the
      board of kanished-two → "Claude local (revoked)" stands after the living members and beside the card. Ask it
      to assign another card to "Claude local" → it says that this is a revoked agent. `/mcp` still lists
      "kanished" as connected, and a question to it gives the reason "This token is not valid anymore: …".
- [ ] 18. On the VPS: `docker compose logs kanished | grep -c -e kan_local_ -e kan_ai_ -e "Agent test" -e "Hello from claude.ai"`
      → `0`.
- [ ] 19. `docker image ls` on the VPS → the kanished image is under 20 MB; `docker run --rm -i <image> mcp`
      → exits with "no token; pass --token or set KANISHED_TOKEN".

#### One code for all your boards

**L** is a browser on the laptop, **P** the phone. Use a private window or a fresh browser profile where an
item says "fresh browser". The server takes 10 new lists a day from one address: when you repeat these items
often on one day, it says so.

- [ ] 20. **L**: create two rooms with the same name, "Team". The start page shows "Save one code for all your
      boards" and under it "One code opens your boards on your phone and in any other browser. No sign-up."
      Press it → a code of 7 groups with 4 characters each. "Copy code" is the green button. Press it → now
      "Done" is the green one. Press that → the heading is now "My boards", with "Your code" beside it.
- [ ] 21. **L**: open one "Team" → the chip "Key not saved" is not there. Room → "Save owner key" says that your
      personal code keeps this key too.
- [ ] 22. **L**: "Your code" → "Show my code" → "Show QR code". Scan it with the camera of **P** (once with an
      iPhone, once with an Android phone if you have both) → "This code opens 2 boards." with both names, and
      the address bar shows no code. A red box asks whether someone else sent you this link. Press "This is my
      code" → "My boards" lists both.
- [ ] 23. **P**: create a room "From the phone" → within 5 minutes, or within 10 seconds after you switch to another
      tab on **L** and back, **L** lists it. **L**: rename one "Team" → **P** shows the new name the same way.
- [ ] 24. **L**: "Remove" at "From the phone" → the question says "Remove from all your devices?". Press "Cancel" →
      nothing changes. Do it again with "Remove" → the board also leaves the list on **P**.
- [ ] 25. **L**: copy the address of a board, then clear the site data of Kanished in the browser settings.
      Open the address → "This link has no key" with "Enter my code". Type the code with one wrong character →
      under the field "28 of 28 characters. At least one is wrong." Type it in small letters without dashes →
      "It looks right."; "Show my boards" → "This is my code" → the boards are back.
- [ ] 26. **P**: open the start page, turn the network off, use another app for a minute and come back (do not reload)
      → the start page and "Your code" say that the server cannot be reached and that your boards are still in
      this browser. The list on the start page is complete. Turn the network on again → the message goes away,
      at the latest after "Try again".
- [ ] 27. **L**: "Your code" → "Make a new code" → "Copy code" → "Use the new code". **P** says "Your list is
      not on this server any more" after a reload and still lists and opens every board. "Enter my new code"
      with the old code → "No saved list matches this code." With the new code → "My boards" is back.
- [ ] 28. In a fresh browser create a room "Mine only". Then open the link behind the QR code of **L** there
      (scan it, or type the code) → the page asks before anything changes. "Cancel" → only "Mine only" is
      listed. Open it again, "This is my code" → a second question about "Mine only", without the red box. "Do
      not add it" → its row says "Not in your list", and **L** never lists it.
- [ ] 29. **P**: "Your code" → "Stop using it here" → a question without a red button → **P** keeps its
      boards, **L** still says "My boards". **L**: "Your code" → "Delete my list" → **L** keeps its boards,
      and the code opens nothing in a fresh browser. "Go on without a code" in a browser that still had the
      code → the message about the list is gone.
- [ ] 30. Password manager, in Chrome, Firefox and Safari: save a code there (Chrome has "Save in password
      manager"; in the others copy it into a new entry). In Chrome also "Make a new code" → "Save in
      password manager" → the last button says "I saved it", and "Use the new code" only after you pressed that;
      leave with "Cancel" → "Keep the old code". Then "Enter my code" in the same browser → the
      browser can fill it in. If your server asks for a password to create a room: in that browser, create a
      room → the code is not filled into the password field.
- [ ] 31. With a screen reader (VoiceOver on the iPhone, or NVDA on the PC): the dialog with the code reads
      the code character by character; at 28 typed characters it says whether the code looks right; an error
      under the field is read at once; the questions of item 28 are read with their choices.
- [ ] 32. On the VPS, with the first two groups of your code, once with the dash and once without:
      `docker compose logs kanished | grep -c -i -e "ABCD-EFGH" -e "ABCDEFGH" -e "#c="` → `0`.

### Phase 4 — v0.4 "Ephemeral and safe"

Run on the VPS behind the reverse proxy, with the image built from `main`, a desktop browser, a
phone browser and Claude Code. Each item: do the action, compare with the expected result. Tick
only if it fully matches. A failing item becomes a `P4-FIX-NN` line in PROGRESS.md above the
OWNER box (docs/TESTING.md §4).

- **Room menu:** the button "Room" at the top right of the board; on the phone the button with three lines.
- **To change a setting** (items 4 and 9–14): open `docker-compose.yml`, find the line with its name under
  `environment:`, take the `#` away and write the value of the item in quotes. Then run `docker compose up -d`. Set
  only the one of the item. At the end put the `#` back before each line and run `docker compose up -d` again.
- Each such restart begins with an empty log, so do item 16 for what you did so far **before** it.

- [ ] 1. In a browser window at least 1300 px wide, create a room with a short name and add a card. → The header
      of the board says "Deleted in 30 days if unused". In a narrower window and on the phone the header does not show
      it: there it stands at the top of the Room menu.
- [ ] 2. Open the join link of this room on the phone. As owner on the desktop: Room menu → "Keep this room…" →
      "6 months" → "Save". → The header says "Deleted in 180 days if unused". Open the Room menu on the phone, without a
      reload → its top says the same.
- [ ] 3. Open the Room menu with the join link, and in a private window with the view link. → Neither has
      "Keep this room…", "Move to a fresh room…" or "Burn room…".
- [ ] 4. With `KANISHED_UNUSED_ROOM_TTL: "5m"` (it also deletes the other rooms to which nobody added anything):
      create a room, copy its join link, add nothing and close its tabs. Wait 75 minutes without a restart (the
      server deletes nothing in its first hour), then open the link. → "This room no longer exists".
      `docker compose logs kanished | grep sweep` prints a line with the numbers `checked`, `expired` and `failed`, and
      no name or id of a room.
- [ ] 5. With the view link: Room menu → "Export…" → "Download Markdown", then "Download JSON". → Each press saves one
      file. The `.md` file shows every column, and every card with its description, checklist, links,
      comments and a summary of its history. The second line of the `.json` file is `"kanished": 1,`.
- [ ] 6. Connect Claude Code to the room of item 1 with a local token (Room menu → "API tokens"), and leave the room open
      on the phone. As owner: Room menu → "Burn room…" → "Save an export first" → "Download JSON" → "Close" → type the
      name of the room with a wrong capital letter. → The button "Burn room" stays off, and the dialog says "This is not
      the name of the room."
- [ ] 7. Type the exact name and press "Burn room". → The page says "This room no longer exists" and "You burned
      this room." The phone changes to "This room no longer exists" within a few seconds, without a reload.
- [ ] 8. Open the join, view and owner links of the burned room. → Each one says "This room no longer exists". Ask
      Claude Code for the board. → It reports that the room "was burned or has expired". If the room was open to a
      web AI app, ask that app too. → It reports that the board "is not open to this AI app any more". Nothing of the
      board shows anywhere.
- [ ] 9. With `KANISHED_MAX_ROOMS: "1"` and at least one room on the server, create a room. → The page says "This server
      has reached its limit of 1 rooms. Try again later or ask the server's operator." The rooms that are there still
      open.
- [ ] 10. With `KANISHED_ROOMS_PER_IP_PER_DAY: "2"`, create three rooms. → The third is refused with "Too many rooms
      were created from your network today. Try again in 24 hours."
- [ ] 11. Before the restart make two rooms: one with 3 cards, to which Claude Code is connected, and one with 5
      cards. With `KANISHED_MAX_CARDS_PER_ROOM: "3"`:
      add a 4th card to the first room → "This board has reached its limit of 3 cards (archived cards count too)."
      Ask Claude Code to create a card there → it reports "Card limit reached (3/3)". No card is added.
      In the room with 5 cards: Room menu → "Move to a fresh room…" → "Move to a fresh room" → "This board has 5 cards;
      this server allows 3 in a new room." Press "Cancel move" → the room is as it was.
- [ ] 12. With `KANISHED_MAX_TOKENS_PER_ROOM: "1"`, create two API tokens in a new room. → The second is refused with "This
      room already has 1 API tokens. Revoke one to create another."
- [ ] 13. With `KANISHED_RATE_LIMIT: "5/min"`: take a join link, change the first character after `t=` and open this wrong
      link 8 times within a minute, each time in a new tab of a private window. → First "This link is not valid", from
      about the 6th time on "Too many requests. Please wait a moment and try again." Open the right link at that moment →
      it works. Wait a minute and open the wrong link again → "This link is not valid".
- [ ] 14. With `KANISHED_CREATE_PASSWORD: "word"`, create a room. → A dialog asks for the room creation password. Type a
      wrong one → "The room creation password is not correct." Type `word` → the new board opens. Open a join link →
      it asks for no password.
- [ ] 15. With the default settings again. Make a room with a column limit, an archived card, and a card with a
      description, a checklist, a label, a comment and a blocker ("Blocked by"). Set "Keep this room…" to "90 days" and
      open the join link on the phone. As owner: Room menu → "Move to a fresh room…", read the text → "Save an export
      first" → a JSON file is saved → "Move to a fresh room". → The page "Moved to a fresh room" shows a new join link,
      view link and owner link. The phone changes to "This room no longer exists", and the old links say the same.
      "Open the new board" → the same columns, cards, fields and archived cards; each comment begins with the name
      of its author and the time; "Deleted in 90 days if unused". On the start page the board stands once, and it opens.
- [ ] 15a. As owner, connect a web AI app to a room (Room menu → "API tokens") and disconnect it there again. → The header
      says "AI connector was used since <date>". In a window at least 1300 px wide, and on the phone held upright, the
      button "Move to a fresh room…" stands beside it (in between only the Room menu has it). Press it → the same question
      as from the Room menu; press "Cancel". Open the join link → the note is there, the button is not.
- [ ] 16. Before each restart with another setting and at the end, read the log: `docker compose logs kanished`. →
      No room key, link, token, password, name or card text in any line.
- [ ] 17. With the proxy configured as in `KANISHED_TRUSTED_PROXIES`:
      `docker compose logs kanished | grep "X-Forwarded-For ignored"` prints nothing. (If it prints a line, the trusted
      proxy setting is wrong.)

### Phase 5 — v1.0 "Release"

Results of the measurements: [§6](#6-v10-results).

Run after P5-REVIEW. The image must come from ghcr.io for items 1–3: approve the release push of
a release candidate first (for example tag `v1.0.0-rc.1`, which publishes
`ghcr.io/vidguicode/kanished:1.0.0-rc.1` without moving `latest`), or, if you prefer not to
publish before the test, build on the VPS from `main` and set `KANISHED_IMAGE` to that local image
— then note it next to item 1.

For a release candidate:

- it needs a CHANGELOG section of its own, `## [1.0.0-rc.1] - YYYY-MM-DD`, or the workflow stops, and `main` has to be pushed
  before the tag ([CONVENTIONS.md §Releases](CONVENTIONS.md#releases));
- after the workflow has run the first time, make the ghcr.io package public: GitHub → Packages → kanished → Package
  settings → Change visibility;
- the README starts `latest`, which does not exist before the first full release. So in item 1, right before
  `docker compose up -d`, run `echo 'KANISHED_IMAGE=ghcr.io/vidguicode/kanished:1.0.0-rc.1' >> .env`;
- in item 8 use `VERSION=1.0.0-rc.1` in the download command.

Each item: do the action, compare with the expected result. Tick
only if it fully matches. A failing item becomes a `P5-FIX-NN` line in PROGRESS.md above the
OWNER box.

- [ ] 1. On a **fresh** VPS (only Docker installed, a domain pointing to it), start a stopwatch and
      follow only the README section "Deploy on a VPS" with the Caddy example. → The site opens
      over HTTPS and you create a room in **under 10 minutes**. Write down the time.
- [ ] 2. On that VPS: `docker compose logs kanished | grep "X-Forwarded-For ignored"`. → Prints
      nothing.
- [ ] 3. `docker compose ps` → `healthy`. `docker image ls` → the Kanished image is under 20 MB.
      `docker stats --no-stream` after 1 minute idle → under 30 MB memory.
- [ ] 4. Send the join link to a person who has never seen Kanished; time from opening the link to
      their first card edit. → Under 30 seconds, no signup.
- [ ] 5. Chrome or Edge on the desktop, Firefox on the desktop and Safari on an iPhone, all on one board: open the join
      link, add a card, move it, reload. → The others show each change within a second, and the board is the same after
      the reload.
- [ ] 6. Use only the keyboard (Tab, Enter, Space, arrows, Escape) to create a room, add and move a
      card, open and close it. → Everything works; you can always see where the focus is.
- [ ] 7. Switch the phone and the desktop to dark mode. → Every screen is readable; nothing needs
      sideways scrolling on the phone except the columns.
- [ ] 8. Claude Code with a local token through the downloaded bridge binary for your OS (from the
      release page, not built yourself): ask it for the next task and to move a card. → It works;
      the board updates live.
- [ ] 9. claude.ai Connectors (OAuth consent page): read the board and add a
      comment. → It works; the room shows "AI connector active".
- [ ] 10. Burn a room with the owner link. → All its links and tokens say the room no longer
      exists; open tabs switch to that page.
- [ ] 11. On the VPS, search the data volume for a card title you just typed in a room that is
      not open to a web AI app:
      `docker run --rm -v kanished-data:/data:ro busybox:1.38.0 sh -c 'ls /data/rooms; grep -r "<title>" /data || echo "no match"'`
      → First the file of your room, `<the part of its address between /r/ and #>.db`, then `no match`. Is the file of the room
      not there? Then this is the wrong volume, and "no match" says nothing: `docker volume ls` shows the others.
- [ ] 11a. On a PC with Docker run `bash scripts/measure.sh` and the load test in the container of
      [§6.1](#61-load-test). → Every check of `measure.sh` passes, or misses only the image size with the reason of §6.2 (2a).
      Give both tables and the times of items 1, 3 and 4 to be written into §6.
- [ ] 12. Open docs/TESTING.md §6 on GitHub. → Every PRD success criterion has a measured value
      and ✓; any ✗ has a reason you accept. No row says "not checked" any more; row 2a needs your answer to OQ-52 and row 3
      the one to OQ-50.
- [ ] 13. Open the GitHub release page of the tested version. → Six `kanished` binaries (Windows,
      macOS, Linux × amd64/arm64), `SHA256SUMS`, `LICENSE`, `THIRD-PARTY-NOTICES`, and notes that
      match the CHANGELOG section; no attribution text anywhere.
- [ ] 14. `docker pull ghcr.io/vidguicode/kanished:<version>` on an amd64 machine and on an arm64
      machine (for example a Raspberry Pi or an ARM VPS). → Both pull and `docker run --rm
      ghcr.io/vidguicode/kanished:<version> version` prints the version.
- [ ] 15. Read `SECURITY.md` and `docs/SECURITY.md` on GitHub. → They say plainly what the
      operator can and cannot see, and how to report a problem. Private vulnerability reporting is
      enabled in the repository settings.
- [ ] 16. Read the README as a stranger. → Deploy, configuration, backups, updating, public
      instance note and AI agent setup are all there and match what you did in items 1–9.
- [ ] 16a. On the VPS run the block of README "Backups", change a card, then run the block of "Restore a backup" with a wrong
      name, and after that with the right one. → `saved kanished-….tgz`; with the wrong name `NOT restored`, and `docker compose
      start kanished` brings the board back with your change; with the right one `restored`, and the board is as it was at
      the backup. Then delete the data from before, as the README says.
- [ ] 17. In `docker-compose.yml`, in the service `kanished`, set `KANISHED_METRICS_ADDR: ":9090"` and add
      `ports: ["127.0.0.1:9090:9090"]`. The Caddy example has no `ports` there yet; this address answers only on the
      server itself. Run `docker compose up -d`, then `curl -s 127.0.0.1:9090/metrics` on the
      VPS. → Room count and request counters; no room ids, tokens or IP addresses. From another
      machine port 9090 does not answer, and `https://<your host>/metrics` is 404. Without the
      setting nothing answers on 9090. Undo both changes at the end.

---

## 6. v1.0 results

### 6.1 Load test

PRD §5 criteria 3 and 5. `cmd/kanished-load` makes ten rooms on a running server, each with 300 cards that
have a description of 200 characters. Nine have a snapshot; the tenth has none, like a room that only agents
use, and the server has to write it. Every room has its own AI connection and its own local token. Then it
measures:

- **The room without a snapshot**, first and alone: 20 `get_board`, one after another, each of which reads all of its
  events, and then one `move_card`, after which the server writes the snapshot. From then on the room is like the
  others.
- **`/mcp`**: a fixed number of tool calls per second, whether the server answers in time or not: 70 %
  `get_board`, 20 % `get_card`, 10 % `move_card`, round-robin over the rooms. A call that finds 64 calls open
  is late and is not sent.
- **SSE delivery**, at the same time: in five of the rooms one change per second and four open streams. The time
  runs from sending the change until a stream shows it. A change whose answer is an error or gets lost counts as an
  error, also when the streams showed it.
- **Bridge**, after that: one `kanished mcp` for each room with four callers, each as fast as the answers come.

Only errors, late calls, the snapshot and the delivery are judged. The exit code is 0 when all of them pass, 1 when one
does not and 2 when the test could not run; when only the bridge could not, the table of the rest is still there. A small
run, with one room or with fewer than about 250 cards in each, cannot check the snapshot: a line under the table says so, and
the exit code does not count it. The speed of `/mcp` and
of the bridge has no fixed target yet: it is set by the owner (OQ-50). Nothing of a room is kept in memory between
two calls (FR-TOKEN-04), so every call reads, decrypts and checks the whole board again.

Run it against a server that was started with an empty data folder, because a server takes ten new AI connections a
day from one address, and with high rate limits:

```bash
docker build -t kanished:dev .
docker run -d --rm --name kanished-load --cpus=1 --memory=1g -p 127.0.0.1:8090:8080 \
  -e KANISHED_RATE_LIMIT=1000000/min -e KANISHED_RATE_LIMIT_TOKEN=1000000/min \
  -e KANISHED_RATE_LIMIT_LINK=1000000/min -e KANISHED_RATE_LIMIT_ADDRESS=1000000/min \
  -e KANISHED_RATE_LIMIT_PRESENCE=1000000/min -e KANISHED_MAX_ROOMS=1000 \
  -e KANISHED_ROOMS_PER_IP_PER_DAY=1000 kanished:dev
go build -o build/kanished-load ./cmd/kanished-load   # "go run" would turn exit code 2 into 1
./build/kanished-load -url http://127.0.0.1:8090 -out build/load-result.md; echo "exit $?"
docker stop kanished-load
```

It offers 60 calls per second; `-rate 100` offers more, `-bridge=false` leaves the bridge out, `-h` shows the rest. A server on
another machine needs `https://`, as it does for everybody.

**Not in a container yet.** Docker was not available for this measurement. The server ran as a normal process in a
control group with the limits that `docker run --cpus=1 --memory=1g` sets, and no swap:
`systemd-run --user --scope -p CPUQuota=100% -p MemoryMax=1G -p MemorySwapMax=0 ./kanished serve`
(`cpu.max` was `100000 100000`, `memory.max` 1073741824). `AllowedCPUs` had no effect for a normal user there, so the
server could change between processors and use one of them in total. The load generator and the bridges ran on three
other processors (`taskset -c 12-14`). **The run in the container above is still to be done on the owner's
machine.**

The server was built with the options of the Dockerfile (`-gcflags=std=-l`), because they make it slower (below).

Host: the development PC, Linux (Ubuntu 24.04), a virtual machine with 16 processors at 2.0 GHz and 15 GB, Go 1.27.5.
Date: 2026-12-26. Commit: the one of P5-07; the server is the same as in P5-01. Other work ran on the machine: its
load average (1 minute) was below 3 when runs 1 and 4 began, and between 3 and 23 later, also because of the
bridges.

| Check | Target | Run 1 | Run 2 | Run 3 | Run 4 | Pass |
|---|---|---|---|---|---|---|
| `/mcp` requests/s (offered: 60) | set by the owner | 60.0 | 60.0 | 60.0 | 60.0 | |
| `/mcp` p50 | set by the owner | 12.2 ms | 11.6 ms | 12.0 ms | 15.0 ms | |
| `/mcp` p95 | set by the owner | 35.5 ms | 15.8 ms | 18.4 ms | 170.3 ms | |
| `/mcp` p99 | set by the owner | 62.7 ms | 22.8 ms | 40.2 ms | 661.0 ms | |
| `/mcp` errors | 0 | 0 | 0 | 0 | 1 of 3,600 | **Fail** (run 4) |
| `/mcp` late ticks | 0 | 0 | 0 | 0 | 0 | Pass |
| room without a snapshot, before the load: `get_board` p95 | set by the owner | 45.5 ms | 43.4 ms | 42.9 ms | 45.0 ms | |
| the `move_card` after which the server writes it | set by the owner | 42.8 ms | 50.7 ms | 62.9 ms | 59.9 ms | |
| errors in that room | 0 | 0 | 0 | 0 | 0 | Pass |
| snapshot written there by the server | yes | written | written | written | written | Pass |
| bridge calls/s | set by the owner | 760.2 | 742.7 | 797.0 | not run | |
| bridge p50 | set by the owner | 52.1 ms | 52.5 ms | 49.8 ms | not run | |
| bridge p95 | set by the owner | 91.6 ms | 92.6 ms | 86.6 ms | not run | |
| bridge p99 | set by the owner | 108.1 ms | 127.2 ms | 101.2 ms | not run | |
| bridge errors | 0 | 0 | 0 | 0 | not run | Pass |
| SSE delivery p95 | < 1000 ms | 42.3 ms | 13.0 ms | 13.8 ms | 47.0 ms | Pass |
| SSE delivery max | < 1000 ms | 79.4 ms | 89.1 ms | 24.8 ms | 118.3 ms | Pass |
| SSE errors | 0 | 0 | 0 | 0 | 0 | Pass |

A `get_board` of the room without a snapshot takes two to three times as long as another, because it reads 604 events
instead of a snapshot; the first change of an agent ends that. The server used at most 91 MB, with the files that the
system keeps in memory for it.

**60 calls per second are close to the most that this build can do.** With 200 calls per second offered it answered
64.9, 65.0 and 65.7 per second (one run of 30 seconds and two of 20) and refused the rest with "The server is busy".
The one error of run 4 was the same answer, and its slow p95 has the same reason: other work took some of the machine
for a moment, and there is nothing left over at 60. One run with 50
calls per second had no error (p95 19.8 ms, p99 238.3 ms, slowest change 356 ms).

**The option `-gcflags=std=-l` of the Dockerfile costs a third of the speed.** The same source without it, as
`scripts/build-binary.sh` builds the programs of a release, answered 101.0 and 95.2 of 200 offered calls per second, in
turn with the runs above, and 60 per second with a p95 of 15.2 ms and no error. The option makes the program 0.9 MB
smaller. The runs of P5-01 on the same day were made without it, on a busier machine: 72.1 to 108.0 per second at most,
and in ten runs with 60 per second a p95 between 11 and 81 ms, no error, and 839 ms for the slowest change. These
numbers say what this machine does while it is busy with other work, not more.

**Where the time goes** (profile of `/mcp` calls at 60 per second, without the garbage collector): 35 % reading
and checking the saved board, 12 % decrypting it, 12 % reading and applying the events after it. P5-01 made one
`get_board` of 300 cards about twice as fast (13.5 ms before, 7.1 ms after, with its client on one processor); before,
the server answered 41 of 200 offered calls per second, and 60 offered calls already gave errors.

### 6.2 v1.0 success criteria (PRD §5)

Measured on the development PC (Linux, 16 processors, see §6.1), 2026-12-26, commit: the one of P5-07. **Without Docker**:
it was not available there. ✓ means measured and met, ✗ measured and missed. "Not checked" means that only Docker, a
server on the internet or a person can show it; the number beside it is what could be measured without. The owner's
results on the VPS come with the v1.0 milestone (§5).

| # | Criterion | Target | Method (command / test) | Measured | Pass |
|---|---|---|---|---|---|
| 1 | Join → edit | < 30 s | `web/e2e/success-criteria.spec.ts` C1 | 0.4 to 0.6 s by a program (3 runs): name typed, card added and stored | ✓; the time of a person: not checked |
| 2a | Image size | < 20 MB | `scripts/measure.sh` | the program 15.22 MB, with the certificates and the licence texts about 15.6 MB; a Docker that counts the compressed copy too: about 21.7 MB, calculated | not checked; **✗ expected** with such a Docker (below) |
| 2b | Idle RAM | < 30 MB | `scripts/measure.sh` | as Docker counts it (limit 28.6 MiB): 21 to 24 MiB on the first start after a reboot, 7.5 to 9.5 MiB when the program file is in memory already; 21 MiB RSS and PSS | not checked in Docker |
| 2c | Container start | < 1 s | `scripts/measure.sh` (median of 5) | 129 ms (127 to 164) until the first `/healthz`, without the work of Docker | not checked in Docker |
| 3 | MCP throughput / p95 | the owner's (OQ-50) | `kanished-load`, 1 processor / 1 GB, §6.1 | 60/s offered: p95 15.8 to 170.3 ms, 1 error in 14,400 calls; at most 65/s | not checked: waits for the owner's target (OQ-50) |
| 4 | No plaintext on disk | no match | C4, the search after every browser run, `TestNoPlaintextOnDisk`, `TestNoPlaintextAndNoSecrets` | no match | ✓ |
| 5 | Change visible to others | < 1 s | C5 + `kanished-load` (SSE) | C5 (3 runs): at most 30 ms from the key press, 12 ms from the server's answer; under the load of §6.1 at most 118 ms in its four runs, and at most 839 ms in all runs of that day | ✓ |
| 6 | Burn / expiry → room not found | file gone, 404 | C6 + `TestSweepOnce`, `TestRunSweeps`, `TestDeleteRoomThenEveryEndpoint404` | 3 files before, 0 after; three links and a token: `404 room_not_found`, after a burn and after 31 days without use | ✓ |
| 7 | No crash on bad input, full disk, limits | clear errors | a data folder of 2 MB + fuzz, limit and full-disk tests | `507 storage_full` after 23 changes, all 23 still readable, no panic; 111 Go tests pass | ✓; in a container: not checked |
| 8 | Deploy in < 10 min | < 10 min | README "Deploy on a VPS", `scripts/test-proxies.sh` | — | not checked: needs Docker, a server and a person |

**`bash scripts/measure.sh`** needs Docker and gives rows 2a, 2b, 2c and the full disk of row 7 in about one minute after the build.
It is still to be run on the owner's machine. For the numbers above the same script ran against a stand-in for the `docker`
command that starts the program, built with the options of the Dockerfile, in a control group and a file system of its
own. The stand-in cannot show what Docker itself adds to the size and to the start.

**2a, the size.** A Docker that keeps its images in containerd, as new installations do, counts the compressed copy of an
image together with its files. The calculation was tried on the image of P2-FIX-46, which such a Docker gave as 19,592,721
bytes: its program, built again from source of the same days, has 13,963,424 bytes, 5,515,033 compressed, together 19,478,457.
Today these are 15,224,992 and 5,958,497. The certificate list (P5-04) and the licence texts (P5-FIX-01) make it about
21.7 MB. That is over the 20 MB of the PRD, and over the 20,971,520 bytes at which the CI and the release workflow stop,
if the Docker there counts in this way too. A Docker with the older way to keep images counts the files only,
about 15.6 MB. `measure.sh` prints both numbers.

**2b, the memory.** The server itself needs 7 to 9 MiB. The rest is the program file, which the system can drop at any time.
Docker counts it for the container that reads it first, about 14 MiB, and that is the normal case after a reboot. For the
higher number the file was taken out of memory before the start, and in most runs the health check of the image ran too:
21.0 to 24.1 MiB in eight starts, with one room or after three page loads. `measure.sh` cannot read it from Docker: it has
read the file before, so Docker shows the lower number. It adds the size of all files of the image to that number, prints
both, and judges the sum, which is a little more than the real one. `docker stats` on a server can show either.

**4, the search.** C4 puts one random word into the name of a room, a person, a card, a description and a comment, and
searches every file of the data folder while the server runs. After every browser run `web/e2e/global-teardown.ts` searches
the data folder and the server's log for the word of all the other tests, and for all keys and secrets.

**5, the time.** Ten changes, two receivers. The criterion is about the time from the key press; other work on the machine can
make a single change slow, so the test allows this for one of the ten and fails when a second one needs 1 s or more to reach
both. From the moment the server has answered the person who made the change, every one of the 20 values has to be below 1 s.

**6, the expiry.** With the real program: the last use of a room was set back by 31 days in its file. The two waits of the
server were shortened for this from 1 hour and 10 minutes to seconds: a server deletes nothing for its age in its first
hour, and then it looks every 10 minutes. Until then an expired room still opens.

**7, the full disk.** In the browser, on a server with a data folder of 2 MB that was full: a new card gives "The
server's storage is full. Your change was not saved. Your text is back in its field.", the board still opens in the same
and in another browser, and a new room gives "This server's storage is full. Try again later or ask the server's
operator." `/healthz` answered 200 while a little space was left and `503 storage_unavailable` when there was none. Go tests:
`go test ./... -run 'Fuzz|Limit|Security|FullDisk|DiskFull|Sweep|Burn|DeleteRoom|NoPlaintext'`.
