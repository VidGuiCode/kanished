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
import { showToast } from "../ui/toast";
import { renderBoard } from "./board";
import { renderBurned } from "./burned";
import type { LeaveGuard } from "./board";
import { renderJoin } from "./join";
import { watchPresence } from "./online";
import type { Presence } from "./online";
import { renderRoomProblem } from "./error-page";
import { renderNotFound } from "./not-found";
import { historyAddress, pageOfPath, roomPath } from "./page-address";
import type { HistoryAddress, RoomPage } from "./page-address";
import { renderRoomClosed } from "./room-closed";

// View is what root shows for one address, from the click that opens it until it is left.
type View = {
  // left ends an open that is still on its way: a room that finishes loading after the user left never
  // replaces the page, the device record or the address bar (P2-FIX-05).
  left: boolean;
  cleanup?: () => void; // takes the session and the board down
  guard?: LeaveGuard; // the question the board asks before it is left (views/board.ts)
  // room is the room whose board is on screen: its id, the part after # the address had then, and the
  // address its board follows. A step in the browser's history that stays in this room (the board and
  // its API tokens page, P3-FIX-03) changes the page and never opens the room again.
  room?: { roomId: string; fragment: string; address: HistoryAddress; page: RoomPage };
};

const BURNED = "kanishedBurned"; // on the entry in the history of a room that this person burned

const views = new WeakMap<HTMLElement, View>();

// showBoard renders the board of an open session into content and remembers how to take it down.
function showBoard(view: View, content: HTMLElement, session: RoomSession, presence?: Presence): void {
  const address = historyAddress(session.roomId);
  const room = { roomId: session.roomId, fragment: location.hash.slice(1), address, page: address.current() };
  address.onChange((page) => (room.page = page)); // for holdRoom, which finds the address changed already
  view.room = room;
  const cleanupBoard = renderBoard(content, session, {
    presence,
    address,
    // The room is no longer on screen, so its address opens it again ("Open the saved room").
    onClosed: () => (view.room = undefined),
    onGuard: (guard) => (view.guard = guard),
    // The address of the old room goes: Back cannot open it any more.
    onMoved: (created, page) => {
      const root = content.parentElement;
      if (!root) return showToast({ text: "The board moved to a fresh room. Open it to send the new links." }); // the person has left
      const open = (): void => showCreatedRoom(root, created);
      if (!page) return open();
      onPage(() => {
        leaveRoom(root);
        root.replaceChildren(page(open));
        document.documentElement.scrollTop = 0;
        history.replaceState(null, "", `/r/${created.roomId}`);
      });
    },
  });
  // A reload finds nothing about a room that this person burned: the entry in the history says it (openRoom).
  session.subscribe((e) => {
    if (e.kind === "fatal" && e.code === "burned-by-you") onPage(() => history.replaceState({ [BURNED]: true }, ""));
  });
  view.cleanup = () => {
    cleanupBoard();
    session.stop();
  };
}

// leaveRoom tears the current view down, whatever page it is, and returns the next one: a pending open
// gives up, the session stops, the board closes its panels and menus, and every dialog closes, because it
// asks about a page that is gone. The board and the API tokens of one room are one view: going from one
// to the other closes nothing.
export function leaveRoom(root: HTMLElement): View {
  const old = views.get(root);
  const view: View = { left: false };
  views.set(root, view);
  if (old) {
    old.left = true;
    old.cleanup?.();
  }
  closeAllDialogs();
  return view;
}

// holdRoom is asked when the browser moved in its history (Back, Forward) or the address changed
// by hand. When that leaves a room with something to lose, the room stays: its address comes back,
// the board asks, and after "Leave" the browser makes the step again. It returns true then, and
// the caller renders nothing.
export function holdRoom(root: HTMLElement): boolean {
  const view = views.get(root);
  const guard = view?.guard;
  const now = view?.room;
  if (!view || !guard || !now || !guard.needed()) return false;
  const m = roomHrefRe.exec(location.href);
  if (m && m[1] === now.roomId && (m[2] ?? "") === now.fragment) return false; // a page inside the room
  history.pushState(null, "", roomPath(now.roomId, now.page) + (now.fragment ? `#${now.fragment}` : ""));
  guard.leave(() => {
    view.guard = undefined;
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
  if (!m) {
    leaveRoom(root);
    renderNotFound(root, backToStart);
    return;
  }
  const roomId = m[1] ?? "";
  const fragment = m[2] ?? "";
  const now = views.get(root)?.room;
  if (now?.roomId === roomId && now.fragment === fragment) {
    now.address.changed();
    return;
  }
  openRoom(root, roomId, fragment);
}

// renderNoKey is the page of a room this device does not know. The list of a personal code can have it, so a
// browser that uses no code offers to enter one.
function renderNoKey(): HTMLElement {
  const enter = textButton("Enter my code", "secondary-button", () => navigateWithoutReload("/my-boards"));
  const [code, actions] = codeState().state === "on" ? [""] : [" Or enter your personal code, if this room is in your list.", [enter]];
  return renderRoomProblem("no_key", { more: `${code} If it was burned or moved, no link opens it any more.`, actions, onBack: backToStart });
}

// openRoom opens /r/<roomId> into root. With a fragment it parses the link; without one it uses
// the stored record of this device, or shows the "This link has no key" page when there is none.
export function openRoom(root: HTMLElement, roomId: string, fragment: string): void {
  const view = leaveRoom(root);
  clear(root);
  let link: Link;
  let rec: DeviceRoom | null = null;
  if (fragment) {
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
      link = parseLink(rec?.link ?? "");
    } catch {
      if ((history.state as Record<string, unknown> | null)?.[BURNED]) renderBurned(root, { reason: "burned-by-you", roomId, onBack: backToStart });
      else root.append(renderNoKey());
      return;
    }
  }
  const content = h("div", {});
  root.append(content);
  void openAndRender(view, content, link, rec);
}

// openAndRender opens a room. opened is the record of this device that the page was opened from; null: the
// person opened the room by a link, which was in the address.
async function openAndRender(
  view: View,
  content: HTMLElement,
  link: Link,
  opened: DeviceRoom | null,
  secondLink = false, // link is another one than the page began with, which was refused
): Promise<void> {
  // One page for every failure (views/room-closed.ts): "Try again" only where it can help — a
  // wrong key, a room that is gone and a link that is not valid stay as they are — and
  // always "Back to start". A link the owner reset is told as that (P2-18).
  const closed = (code: string, roomName?: string): void => {
    clear(content);
    renderRoomClosed(content, {
      code,
      link,
      roomName,
      navigate: navigateWithoutReload,
      onRetry: () => void openAndRender(view, content, link, opened),
    });
  };
  if (!secondLink) {
    clear(content);
    content.append(renderLoading("Opening the room…"));
  }
  let session: RoomSession;
  try {
    session = await RoomSession.open(link);
    view.cleanup = () => session.stop();
    if (view.left) return session.stop();
    await session.start(); // live stream (P2-02); events arrive while the board is open
  } catch (err) {
    if (view.left) return; // no error box, no retry, no address change
    view.cleanup?.(); // a stream that did not start (P2-REVIEW)
    if (!secondLink && errorCode(err) === "unauthorized") {
      // A sync can have given this device a link that works while the room was loading.
      const now = opened ? getRoom(link.roomId) : null;
      const other = now && now.link !== formatLink(link) ? parseLink(now.link) : await linkFromList(link);
      if (view.left) return;
      if (other) return openAndRender(view, content, other, opened, true);
    }
    closed(errorCode(err));
    return;
  }
  // The write and the end of the key in the address are one step: a tab that takes the key away before the
  // record is surely stored can lose the only way into the room (P3-REVIEW).
  const record = await inStorage(() => (view.left ? null : rememberRoom(view, link, session, opened)));
  if (!record || view.left) return;
  // The live stream runs already: the link can be reset, or the room can go, before the board is on
  // screen and while the name prompt is open. The page then says so instead of showing or joining a
  // board that saves nothing.
  if (session.fatalCode !== null) {
    session.stop();
    closed(session.fatalCode, session.state.name);
    return;
  }
  // P2-05 join gate (FR-LINK-04): a view link goes straight to the read-only board; an edit/owner
  // link asks once for a display name — until the record is joined and the member is in the state.
  if (canEdit(session) && !(record.joined && session.state.members[record.memberId])) {
    const unsubscribe = session.subscribe((e) => {
      if (e.kind === "fatal") closed(e.code, session.state.name);
    });
    // The people in the room answer this tab once, while the prompt is open.
    const presence = watchPresence(session, { now: () => Date.now() });
    view.cleanup = () => {
      unsubscribe();
      presence.destroy();
      session.stop();
    };
    const join = async (name: string): Promise<SendResult> => {
      const res = await session.send(T_MEMBER_JOINED, { memberId: record.memberId, name, kind: "human" });
      if (!res.ok || session.fatalCode !== null) return res; // a fatal page is on screen already
      record.joined = true;
      record.memberName = name;
      // Storage optional: when it fails the in-memory record still carries this page view.
      // The id too: a sync can have changed the stored one meanwhile.
      await updateRoom(session.roomId, { joined: true, memberId: record.memberId, memberName: name });
      // The user left meanwhile, or the storage was busy and the page of a fatal error is on screen.
      if (view.left || session.fatalCode !== null) return res;
      unsubscribe(); // the board follows the session from here
      showBoard(view, content, session, presence);
      return res;
    };
    renderJoin(content, {
      roomName: session.state.name,
      initialName: record.memberName || lastName(),
      onJoin: join,
    });
    return;
  }
  showBoard(view, content, session);
  checkStoredLink(view, link, session, opened === null);
}

// stripFragment takes the key and the secret out of the address bar; the page inside the room
// (/tokens) stays. The room that is on screen keeps its address in step, so the next step in the
// history does not open it again. A card that was opened meanwhile gets its entry in the history now.
function stripFragment(view: View, roomId: string): void {
  history.replaceState(null, "", roomPath(roomId, pageOfPath(location.pathname)));
  countLayers();
  if (view.room) view.room.fragment = "";
}

// checkStoredLink settles which link this device remembers when it opened a view link and its
// record holds the join link. The join link may be dead: resetting it and sending the view link is
// how an owner makes somebody a viewer. The server is asked once. A join link that still works
// stays, and the address loses its fragment. A dead one is replaced by the link that just worked.
// Without an answer both stay as they are: a reload then still has the link in the address. The
// same holds when the record changed meanwhile (a new join link was opened here or in another
// tab): the answer is about a link this device does not remember any more.
function checkStoredLink(view: View, link: Link, session: RoomSession, hadFragment: boolean): void {
  const record = getRoom(link.roomId);
  if (!hadFragment || !record || !mayBeDead(record, session.role)) return;
  const isCurrent = (): boolean => getRoom(link.roomId)?.link === record.link;
  const strip = (): void => {
    if (!view.left) stripFragment(view, link.roomId);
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
function rememberRoom(view: View, link: Link, session: RoomSession, opened: DeviceRoom | null): DeviceRoom {
  const roomId = link.roomId;
  const hadFragment = opened === null;
  const existing = getRoom(roomId);
  if (!existing && opened) {
    session.setMemberId(opened.memberId);
    return opened;
  }
  const legacy = existing ? null : adoptLegacyMemberId(roomId);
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
  if (!existing) {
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
    if (memberName) patch.memberName = memberName;
    saved = updateRoomNow(roomId, patch, hadFragment);
    if (saved) Object.assign(existing, patch);
  }
  if (hadFragment && saved) {
    const rec = getRoom(roomId);
    if (rec && roleRank(rec.role) >= roleRank(role) && !mayBeDead(rec, role)) stripFragment(view, roomId);
  }
  return record;
}

// showCreatedRoom shows a just-created room at once (OQ-07, no key card): saved → the address bar
// becomes /r/<roomId> with no fragment; not saved (storage blocked) → the full owner link stays in
// the address bar. The page before stays in the history: Back goes there. After a move (onMoved) the address is there already. The board renders the
// owner-key reminder (P2-04), which replaces the P2-03 warning line when storage is blocked.
export function showCreatedRoom(root: HTMLElement, created: CreatedRoom): void {
  onPage(() => {
    const view = leaveRoom(root);
    clear(root);
    const path = `/r/${created.roomId}`;
    if (location.pathname !== path) history.pushState(null, "", created.saved ? path : created.links.owner);
    const content = h("div", {});
    root.append(content);
    void created.session.start(); // live stream; the creator holds the session already (no second load)
    showBoard(view, content, created.session);
  });
}
