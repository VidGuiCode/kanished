// The room view (P2-03): openRoom resolves the link — the fragment when there is one, else the
// record on this device ("Rooms on this device") — then opens the session, starts its live
// stream, renders the board and saves/updates the device record, stripping the fragment from the
// address bar only when the record was saved. showCreatedRoom renders a just-created room with
// the session the creator already holds (no second load, no key card — OQ-07).
import { errorCode } from "../api/messages";
import { formatLink, parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { T_MEMBER_JOINED } from "../model/types";
import { canEdit, RoomSession } from "../room/session";
import type { CreatedRoom } from "../room/create";
import { adoptLegacyMemberId, getRoom, newMemberId, removeRoom, roleRank, saveRoom, updateRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { clear, h } from "../ui/dom";
import { renderLoading } from "../ui/states";
import { renderBoard } from "./board";
import { renderJoin } from "./join";
import { renderRoomProblem } from "./error-page";
import { renderLinkReplaced } from "./link-replaced";
import { renderNotFound } from "./not-found";
import { historyAddress, pageOfPath, roomPath } from "./page-address";
import type { HistoryAddress } from "./page-address";

// cleanups remembers the cleanup of the currently rendered room view.
const cleanups = new WeakMap<HTMLElement, () => void>();

// openTokens counts how often root was left. An open that started earlier compares its token and
// stops itself: a room that finishes loading after the user left never replaces the view, the
// device record or the address bar (P2-FIX-05).
const openTokens = new WeakMap<HTMLElement, number>();

// shown remembers the room whose board is on screen in root: its id, the part after # the address
// had then, and the address its board follows. A step in the browser's history that stays in this
// room (the board and its API tokens page, P3-FIX-03) changes the page and never opens the room
// again.
const shown = new WeakMap<HTMLElement, { roomId: string; fragment: string; address: HistoryAddress }>();

// boardAddress makes the address the board of roomId follows and remembers the room as shown.
function boardAddress(root: HTMLElement, roomId: string): HistoryAddress {
  const address = historyAddress(roomId);
  shown.set(root, { roomId, fragment: location.hash.replace(/^#/, ""), address });
  return address;
}

// leaveRoom tears the current room view down: it bumps the open token (so a pending open gives up)
// and runs the cleanup (which stops the session and closes the board's panels, menus and dialogs).
export function leaveRoom(root: HTMLElement): void {
  shown.delete(root);
  openTokens.set(root, (openTokens.get(root) ?? 0) + 1);
  const cleanup = cleanups.get(root);
  cleanups.delete(root);
  cleanup?.();
}

// A query is skipped: messengers and social sites add one to the links they show ("?fbclid=…").
const roomHrefRe = /^[A-Za-z]+:\/\/[^/?#]+\/r\/([A-Za-z0-9_-]{22})(?:\/tokens)?\/?(?:\?[^#]*)?(?:#(.*))?$/;

// backToStart navigates to the start page without a reload (the router listens to popstate).
function backToStart(): void {
  navigateWithoutReload("/");
}

// navigateWithoutReload changes the address bar and lets the router render the new view.
function navigateWithoutReload(path: string): void {
  history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// renderRoomView is the router entry: it splits href into room id and fragment and opens the room.
// When that room is on screen already, with the same part after #, only the page inside the room
// can have changed (Back or Forward between the board and its API tokens page): the board is told
// and the room stays open.
export function renderRoomView(root: HTMLElement, href: string): void {
  const m = roomHrefRe.exec(href);
  if (m === null) {
    leaveRoom(root);
    renderNotFound(root, backToStart);
    return;
  }
  const roomId = m[1] ?? "";
  const fragment = m[2] ?? "";
  const now = shown.get(root);
  if (now !== undefined && now.roomId === roomId && now.fragment === fragment) {
    now.address.changed();
    return;
  }
  openRoom(root, roomId, fragment);
}

// openRoom opens /r/<roomId> into root. With a fragment it parses the link; without one it uses
// the stored record of this device, or shows the "This link has no key" page when there is none.
export function openRoom(root: HTMLElement, roomId: string, fragment: string): void {
  leaveRoom(root);
  const token = openTokens.get(root) ?? 0;
  clear(root);
  let link: Link;
  if (fragment !== "") {
    try {
      link = parseLink(`${location.origin}/r/${roomId}#${fragment}`);
    } catch {
      root.append(renderRoomProblem("bad_link", { onBack: backToStart }));
      return;
    }
  } else {
    // An address without the part after #, on a device that does not know the room (or whose
    // record of it cannot be read): the key is missing, and no retry brings it.
    const rec = getRoom(roomId);
    if (rec === null) {
      root.append(renderRoomProblem("no_key", { onBack: backToStart }));
      return;
    }
    try {
      link = parseLink(rec.link);
    } catch {
      root.append(renderRoomProblem("no_key", { onBack: backToStart }));
      return;
    }
  }
  const content = h("div", {});
  root.append(content);
  content.append(renderLoading("Opening the room…"));
  void openAndRender(root, content, link, fragment !== "", token);
}

// retryOpen is "Try again" of the error page: the loading state, then the same open once more.
function retryOpen(root: HTMLElement, content: HTMLElement, link: Link, hadFragment: boolean, token: number): void {
  clear(content);
  content.append(renderLoading("Opening the room…"));
  void openAndRender(root, content, link, hadFragment, token);
}

async function openAndRender(
  root: HTMLElement,
  content: HTMLElement,
  link: Link,
  hadFragment: boolean,
  token: number,
): Promise<void> {
  // cancelled is true once the user left this room (or opened another) while it was loading.
  const cancelled = (): boolean => (openTokens.get(root) ?? 0) !== token;
  let session: RoomSession;
  try {
    session = await RoomSession.open(link);
  } catch (err) {
    if (cancelled()) return; // the view is gone: no error box, no retry, no address change
    const code = errorCode(err);
    // A link the owner reset: the record of this device still names the room, so its reader is told
    // the truth instead of "this link is not valid" (P2-18). The owner's own link is not resettable,
    // so an owner record with a 401 means a wrong key, not a reset.
    const record = getRoom(link.roomId);
    if (code === "unauthorized" && record !== null && record.role !== "owner") {
      clear(content);
      renderLinkReplaced(content, {
        roomName: record.name,
        navigate: (path) => navigateWithoutReload(path),
        remove: () => {
          removeRoom(link.roomId);
        },
      });
      return;
    }
    // One page for every failure (views/error-page.ts): "Try again" only where it can help — a
    // wrong key, a room that does not exist and a link that is not valid stay as they are — and
    // always "Back to start".
    clear(content);
    content.append(renderRoomProblem(code, { onRetry: () => retryOpen(root, content, link, hadFragment, token), onBack: backToStart }));
    return;
  }
  if (cancelled()) {
    session.stop();
    return;
  }
  try {
    await session.start(); // live stream (P2-02); events arrive while the board is open
  } catch (err) {
    // A failed start must not leave "Opening the room…" on screen (P2-REVIEW).
    session.stop();
    if (cancelled()) return;
    clear(content);
    content.append(
      renderRoomProblem(errorCode(err), { onRetry: () => retryOpen(root, content, link, hadFragment, token), onBack: backToStart }),
    );
    return;
  }
  if (cancelled()) {
    session.stop(); // no stream request outlives a room the user left
    return;
  }
  const record = rememberRoom(link, session, hadFragment);
  // P2-05 join gate (FR-LINK-04): a view link goes straight to the read-only board; an edit/owner
  // link asks once for a display name — until the record is joined and the member is in the state.
  if (canEdit(session) && !(record.joined && session.state.members[record.memberId] !== undefined)) {
    cleanups.set(root, () => session.stop());
    renderJoin(content, {
      roomName: session.state.name,
      initialName: record.memberName === "" ? undefined : record.memberName,
      onJoin: async (name) => {
        const res = await session.send(T_MEMBER_JOINED, { memberId: record.memberId, name, kind: "human" });
        if (res.ok) {
          record.joined = true;
          record.memberName = name;
          // Storage optional: when it fails the in-memory record still carries this page view.
          updateRoom(session.roomId, { joined: true, memberName: name });
          if (cancelled()) {
            session.stop(); // the user left while the join was on its way
            return res;
          }
          const cleanupBoard = renderBoard(content, session, { address: boardAddress(root, session.roomId) });
          cleanups.set(root, () => {
            cleanupBoard();
            session.stop();
          });
        }
        return res;
      },
    });
    return;
  }
  const cleanupBoard = renderBoard(content, session, { address: boardAddress(root, session.roomId) });
  cleanups.set(root, () => {
    cleanupBoard();
    session.stop();
  });
}

// rememberRoom saves or updates the device record after a successful open (P2-03) and returns the
// effective record: an existing memberId is kept (else the legacy Phase 1 id, else a fresh one);
// the opened link/role replace the stored ones only when their role is not lower; the fragment is
// stripped from the address bar only when the record was saved and now holds this link's role or
// higher (the page inside the room, /tokens, stays). When storage fails, the new record still
// lives in memory for this page view (P2-05).
function rememberRoom(link: Link, session: RoomSession, hadFragment: boolean): DeviceRoom {
  const roomId = link.roomId;
  const existing = getRoom(roomId);
  const legacy = existing === null ? adoptLegacyMemberId(roomId) : null;
  const memberId = existing?.memberId ?? legacy ?? newMemberId();
  session.setMemberId(memberId);
  const role = session.role;
  const now = Date.now();
  const member = session.state.members[memberId];
  const memberName = member?.name ?? existing?.memberName ?? "";
  const joined = role !== "view" && member !== undefined;
  const name = session.state.name;
  let saved: boolean;
  let record: DeviceRoom;
  if (existing === null) {
    record = {
      roomId,
      host: link.host,
      link: formatLink(link),
      role,
      name,
      memberId,
      memberName,
      joined,
      ownerKeySaved: false,
      ownerKeyReminderOff: false,
      addedAt: now,
      lastOpenedAt: now,
    };
    saved = saveRoom(record);
  } else {
    record = existing;
    const patch: Partial<Omit<DeviceRoom, "roomId">> = { lastOpenedAt: now, name, joined: joined || existing.joined };
    if (roleRank(role) >= roleRank(existing.role)) {
      patch.link = formatLink(link);
      patch.role = role;
    }
    if (memberName !== "") patch.memberName = memberName;
    saved = updateRoom(roomId, patch);
    if (saved) Object.assign(existing, patch);
  }
  if (hadFragment && saved) {
    const rec = getRoom(roomId);
    if (rec !== null && roleRank(rec.role) >= roleRank(role)) {
      history.replaceState(null, "", roomPath(roomId, pageOfPath(location.pathname)));
    }
  }
  return record;
}

// showCreatedRoom shows a just-created room at once (OQ-07, no key card): saved → the address bar
// becomes /r/<roomId> with no fragment; not saved (storage blocked) → the full owner link stays in
// the address bar. The board renders the owner-key reminder (P2-04), which replaces the P2-03
// warning line when storage is blocked.
export function showCreatedRoom(root: HTMLElement, created: CreatedRoom): void {
  leaveRoom(root);
  clear(root);
  history.replaceState(null, "", created.saved ? `/r/${created.roomId}` : created.links.owner);
  const content = h("div", {});
  root.append(content);
  void created.session.start(); // live stream; the creator holds the session already (no second load)
  const cleanupBoard = renderBoard(content, created.session, { address: boardAddress(root, created.roomId) });
  cleanups.set(root, () => {
    cleanupBoard();
    created.session.stop();
  });
}
