// The room view (P2-03): openRoom resolves the link — the fragment when there is one, else the
// record on this device ("Rooms on this device") — then opens the session, starts its live
// stream, saves/updates the device record, strips the fragment from the address bar only when the
// record was saved, and renders the board. showCreatedRoom renders a just-created room with
// the session the creator already holds (no second load, no key card — OQ-07).
import { ApiClient, permanentCode } from "../api/client";
import { errorCode } from "../api/messages";
import { formatLink, parseLink } from "../crypto/link";
import type { Link } from "../crypto/link";
import { T_MEMBER_JOINED } from "../model/types";
import { canEdit, RoomSession } from "../room/session";
import type { SendResult } from "../room/session";
import type { CreatedRoom } from "../room/create";
import { linkFromList } from "../device/code-sync";
import { codeState } from "../device/my-boards";
import { adoptLegacyMemberId, getRoom, lastName, newMemberId, roleRank, saveRoomNow, updateRoom, updateRoomNow } from "../device/rooms";
import type { DeviceRoom, RoomPatch } from "../device/rooms";
import { inStorage } from "../device/run";
import { closeAllDialogs } from "../ui/dialog";
import { clear, h, textButton } from "../ui/dom";
import { countLayers, leavePage, onPage } from "../ui/layers";
import { renderLoading } from "../ui/states";
import { renderBoard } from "./board";
import type { LeaveGuard } from "./board";
import { renderJoin } from "./join";
import { watchPresence } from "./online";
import type { Presence } from "./online";
import { renderRoomProblem } from "./error-page";
import { renderNotFound } from "./not-found";
import { historyAddress, pageOfPath, roomPath } from "./page-address";
import type { HistoryAddress, RoomPage } from "./page-address";
import { renderRoomClosed } from "./room-closed";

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
const shown = new WeakMap<HTMLElement, { roomId: string; fragment: string; address: HistoryAddress; page: RoomPage }>();

// guards holds the question the board on screen asks before it is left (views/board.ts).
const guards = new WeakMap<HTMLElement, LeaveGuard>();

// boardAddress makes the address the board of roomId follows and remembers the room as shown.
function boardAddress(root: HTMLElement, roomId: string): HistoryAddress {
  const address = historyAddress(roomId);
  const entry = { roomId, fragment: location.hash.replace(/^#/, ""), address, page: address.current() };
  address.onChange((page) => (entry.page = page)); // for holdRoom, which finds the address changed already
  shown.set(root, entry);
  return address;
}

// showBoard renders the board of an open session into content and remembers how to take it down.
function showBoard(root: HTMLElement, content: HTMLElement, session: RoomSession, presence?: Presence): void {
  const cleanupBoard = renderBoard(content, session, {
    presence,
    address: boardAddress(root, session.roomId),
    // The room is no longer on screen, so its address opens it again ("Open the saved room").
    onClosed: () => shown.delete(root),
    onGuard: (guard) => guards.set(root, guard),
  });
  cleanups.set(root, () => {
    cleanupBoard();
    session.stop();
  });
}

// leaveRoom tears the current view down, whatever page it is: it bumps the open token (so a pending
// open gives up), runs the cleanup of a room (which stops the session and closes the board's panels and
// menus) and closes every dialog, because it asks about a page that is gone. The board and the API
// tokens of one room are one view: going from one to the other closes nothing.
export function leaveRoom(root: HTMLElement): void {
  shown.delete(root);
  guards.delete(root);
  openTokens.set(root, (openTokens.get(root) ?? 0) + 1);
  const cleanup = cleanups.get(root);
  cleanups.delete(root);
  cleanup?.();
  closeAllDialogs();
}

// holdRoom is asked when the browser moved in its history (Back, Forward) or the address changed
// by hand. When that leaves a room with something to lose, the room stays: its address comes back,
// the board asks, and after "Leave" the browser makes the step again. It returns true then, and
// the caller renders nothing.
export function holdRoom(root: HTMLElement): boolean {
  const guard = guards.get(root);
  const now = shown.get(root);
  if (guard === undefined || now === undefined || !guard.needed()) return false;
  const m = roomHrefRe.exec(location.href);
  if (m !== null && m[1] === now.roomId && (m[2] ?? "") === now.fragment) return false; // a page inside the room
  history.pushState(null, "", roomPath(now.roomId, now.page) + (now.fragment === "" ? "" : `#${now.fragment}`));
  guard.leave(() => {
    guards.delete(root);
    leavePage();
  });
  return true;
}

// A query is skipped: messengers and social sites add one to the links they show ("?fbclid=…").
const roomHrefRe = /^[A-Za-z]+:\/\/[^/?#]+\/r\/([A-Za-z0-9_-]{22})(?:\/tokens)?\/?(?:\?[^#]*)?(?:#(.*))?$/;

// backToStart navigates to the start page without a reload (the router listens to popstate).
function backToStart(): void {
  navigateWithoutReload("/");
}

// navigateWithoutReload changes the address bar and lets the router render the new view.
function navigateWithoutReload(path: string): void {
  onPage(() => {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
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

// renderNoKey is the page of a room this device does not know. The list of a personal code can have it, so a
// browser that uses no code offers to enter one.
function renderNoKey(): HTMLElement {
  const enter = textButton("Enter my code", "secondary-button", () => navigateWithoutReload("/my-boards"));
  const ways = codeState().state === "on" ? {} : { more: " Or enter your personal code, if this room is in your list.", actions: [enter] };
  return renderRoomProblem("no_key", { ...ways, onBack: backToStart });
}

// openRoom opens /r/<roomId> into root. With a fragment it parses the link; without one it uses
// the stored record of this device, or shows the "This link has no key" page when there is none.
export function openRoom(root: HTMLElement, roomId: string, fragment: string): void {
  leaveRoom(root);
  const token = openTokens.get(root) ?? 0;
  clear(root);
  let link: Link;
  let rec: DeviceRoom | null = null;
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
    rec = getRoom(roomId);
    try {
      if (rec === null) throw new Error("no record");
      link = parseLink(rec.link);
    } catch {
      root.append(renderNoKey());
      return;
    }
  }
  const content = h("div", {});
  root.append(content);
  content.append(renderLoading("Opening the room…"));
  void openAndRender(root, content, link, rec, token);
}

// retryOpen is "Try again" of the error page: the loading state, then the same open once more.
function retryOpen(root: HTMLElement, content: HTMLElement, link: Link, opened: DeviceRoom | null, token: number): void {
  clear(content);
  content.append(renderLoading("Opening the room…"));
  void openAndRender(root, content, link, opened, token);
}

// openAndRender opens a room. opened is the record of this device that the page was opened from; null: the
// person opened the room by a link, which was in the address.
async function openAndRender(
  root: HTMLElement,
  content: HTMLElement,
  link: Link,
  opened: DeviceRoom | null,
  token: number,
  secondLink = false, // link is another one than the page began with, which was refused
): Promise<void> {
  // cancelled is true once the user left this room (or opened another) while it was loading.
  const cancelled = (): boolean => (openTokens.get(root) ?? 0) !== token;
  let session: RoomSession;
  try {
    session = await RoomSession.open(link);
  } catch (err) {
    if (cancelled()) return; // the view is gone: no error box, no retry, no address change
    if (!secondLink && errorCode(err) === "unauthorized") {
      // A sync can have given this device a link that works while the room was loading.
      const now = opened === null ? null : getRoom(link.roomId);
      const other = now !== null && now.link !== formatLink(link) ? parseLink(now.link) : await linkFromList(link);
      if (cancelled()) return;
      if (other !== null) return openAndRender(root, content, other, opened, token, true);
    }
    // One page for every failure (views/room-closed.ts): "Try again" only where it can help — a
    // wrong key, a room that does not exist and a link that is not valid stay as they are — and
    // always "Back to start". A link the owner reset is told as that (P2-18).
    clear(content);
    renderRoomClosed(content, {
      code: errorCode(err),
      link,
      navigate: navigateWithoutReload,
      onRetry: () => retryOpen(root, content, link, opened, token),
    });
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
      renderRoomProblem(errorCode(err), { onRetry: () => retryOpen(root, content, link, opened, token), onBack: backToStart }),
    );
    return;
  }
  if (cancelled()) {
    session.stop(); // no stream request outlives a room the user left
    return;
  }
  // The write and the end of the key in the address are one step: a tab that takes the key away before the
  // record is surely stored can lose the only way into the room (P3-REVIEW).
  const record = await inStorage(() => (cancelled() ? null : rememberRoom(root, link, session, opened)));
  if (record === null || cancelled()) {
    session.stop();
    return;
  }
  // The live stream runs already: the link can be reset, or the room can go, before the board is on
  // screen and while the name prompt is open. The page then says so instead of showing or joining a
  // board that saves nothing.
  const closed = (code: string): void => {
    clear(content);
    renderRoomClosed(content, {
      code,
      link,
      roomName: session.state.name,
      navigate: navigateWithoutReload,
      onRetry: () => retryOpen(root, content, link, opened, token),
    });
  };
  if (session.fatalCode !== null) {
    session.stop();
    closed(session.fatalCode);
    return;
  }
  // P2-05 join gate (FR-LINK-04): a view link goes straight to the read-only board; an edit/owner
  // link asks once for a display name — until the record is joined and the member is in the state.
  if (canEdit(session) && !(record.joined && session.state.members[record.memberId] !== undefined)) {
    const unsubscribe = session.subscribe((e) => {
      if (e.kind === "fatal") closed(e.code);
    });
    // The people in the room answer this tab once, while the prompt is open.
    const presence = watchPresence(session, { now: () => Date.now() });
    cleanups.set(root, () => {
      unsubscribe();
      presence.destroy();
      session.stop();
    });
    const join = async (name: string): Promise<SendResult> => {
      const res = await session.send(T_MEMBER_JOINED, { memberId: record.memberId, name, kind: "human" });
      if (!res.ok || session.fatalCode !== null) return res; // a fatal page is on screen already
      record.joined = true;
      record.memberName = name;
      // Storage optional: when it fails the in-memory record still carries this page view.
      // The id too: a sync can have changed the stored one meanwhile.
      await updateRoom(session.roomId, { joined: true, memberId: record.memberId, memberName: name });
      if (cancelled()) {
        session.stop(); // the user left while the join was on its way
        return res;
      }
      if (session.fatalCode !== null) return res; // while the storage was busy: its page is on screen
      unsubscribe(); // the board follows the session from here
      showBoard(root, content, session, presence);
      return res;
    };
    renderJoin(content, {
      roomName: session.state.name,
      initialName: record.memberName || lastName(),
      onJoin: join,
    });
    return;
  }
  showBoard(root, content, session);
  checkStoredLink(root, link, session, opened === null, cancelled);
}

// stripFragment takes the key and the secret out of the address bar; the page inside the room
// (/tokens) stays. The room that is on screen keeps its address in step, so the next step in the
// history does not open it again. A card that was opened meanwhile gets its entry in the history now.
function stripFragment(root: HTMLElement, roomId: string): void {
  history.replaceState(null, "", roomPath(roomId, pageOfPath(location.pathname)));
  countLayers();
  const now = shown.get(root);
  if (now !== undefined && now.roomId === roomId) now.fragment = "";
}

// checkStoredLink settles which link this device remembers when it opened a view link and its
// record holds the join link. The join link may be dead: resetting it and sending the view link is
// how an owner makes somebody a viewer. The server is asked once. A join link that still works
// stays, and the address loses its fragment. A dead one is replaced by the link that just worked.
// Without an answer both stay as they are: a reload then still has the link in the address. The
// same holds when the record changed meanwhile (a new join link was opened here or in another
// tab): the answer is about a link this device does not remember any more.
function checkStoredLink(root: HTMLElement, link: Link, session: RoomSession, hadFragment: boolean, cancelled: () => boolean): void {
  const record = getRoom(link.roomId);
  if (!hadFragment || record === null || !mayBeDead(record, session.role)) return;
  const isCurrent = (): boolean => getRoom(link.roomId)?.link === record.link;
  const strip = (): void => {
    if (!cancelled()) stripFragment(root, link.roomId);
  };
  Promise.resolve()
    .then(() => new ApiClient({ secret: parseLink(record.link).secret }).getRoom(link.roomId))
    .then(
      () => {
        if (isCurrent()) strip();
      },
      (err: unknown) => {
        if (permanentCode(err) !== "unauthorized") return;
        return inStorage(() => {
          if (isCurrent() && updateRoomNow(link.roomId, { link: formatLink(link), role: session.role })) strip();
        });
      },
    );
}

// mayBeDead says whether the record's link outranks the opened one but can have been reset. The
// owner's own link never can.
function mayBeDead(record: DeviceRoom, openedAs: RoomSession["role"]): boolean {
  return record.role !== "owner" && roleRank(record.role) > roleRank(openedAs);
}

// rememberRoom saves or updates the device record after a successful open (P2-03) and returns the
// effective record: an existing memberId is kept (else the legacy Phase 1 id, else a fresh one);
// the opened link/role replace the stored ones only when their role is not lower; the fragment is
// stripped from the address bar only when the record was saved and holds a link of this role or
// higher that opens the room (checkStoredLink asks where that is not sure). When storage fails,
// the new record still lives in memory for this page view (P2-05). A room that was opened from its record
// (opened) and has none any more was removed meanwhile, here or on another device: it stays open for this
// page view and does not come back. Only inside inStorage.
function rememberRoom(root: HTMLElement, link: Link, session: RoomSession, opened: DeviceRoom | null): DeviceRoom {
  const roomId = link.roomId;
  const hadFragment = opened === null;
  const existing = getRoom(roomId);
  if (existing === null && opened !== null) {
    session.setMemberId(opened.memberId);
    return opened;
  }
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
    saved = saveRoomNow(record);
  } else {
    record = existing;
    const patch: RoomPatch = { lastOpenedAt: now, name, joined: joined || existing.joined };
    if (roleRank(role) >= roleRank(existing.role)) {
      patch.link = formatLink(link);
      patch.role = role;
    }
    if (memberName !== "") patch.memberName = memberName;
    saved = updateRoomNow(roomId, patch, hadFragment);
    if (saved) Object.assign(existing, patch);
  }
  if (hadFragment && saved) {
    const rec = getRoom(roomId);
    if (rec !== null && roleRank(rec.role) >= roleRank(role) && !mayBeDead(rec, role)) stripFragment(root, roomId);
  }
  return record;
}

// showCreatedRoom shows a just-created room at once (OQ-07, no key card): saved → the address bar
// becomes /r/<roomId> with no fragment; not saved (storage blocked) → the full owner link stays in
// the address bar. The start page stays in the history: Back goes there. The board renders the
// owner-key reminder (P2-04), which replaces the P2-03 warning line when storage is blocked.
export function showCreatedRoom(root: HTMLElement, created: CreatedRoom): void {
  onPage(() => {
    leaveRoom(root);
    clear(root);
    history.pushState(null, "", created.saved ? `/r/${created.roomId}` : created.links.owner);
    const content = h("div", {});
    root.append(content);
    void created.session.start(); // live stream; the creator holds the session already (no second load)
    showBoard(root, content, created.session);
  });
}
