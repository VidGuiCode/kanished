// Who is online (P2-17, FR-LINK-06). Presence arrives encrypted on the stream and is never stored:
// the session relays the blobs, watchPresence decodes them with the room key and keeps the list in
// memory only. Display names come from the state first (so a rename shows at once), then from the
// presence payload, and a viewer (empty name by design, OQ-02) reads as "Viewer".
//
// The board header shows the list as a stack of avatars (P2-FIX-39): the people who are online
// carry a dot, the stack names them under the pointer, under the keyboard focus and in its
// accessible name, and a click opens the People panel, which marks who is online.
import { getOwn } from "../model/records";
import type { RoomSession } from "../room/session";
import { OnlineList } from "../sync/presence";
import { renderAvatar } from "../ui/avatar";
import { h } from "../ui/dom";
import { countWords } from "../ui/text";
import { memberIdsSorted } from "./members";

export { countWords } from "../ui/text";

// VISITOR_ID marks the list entry of a view link. A member id has no colon, so the entry can never
// be taken for a member.
const VISITOR_ID = "view:";

// RENDER_MS re-computes the list so an entry disappears 60 s after its last message even when
// nothing else happens on the board.
const RENDER_MS = 10_000;

// OnlinePerson is one person who has the room open right now.
export interface OnlinePerson {
  memberId: string;
  name: string; // the display name; "Viewer" for a view link without a name
  self: boolean;
  member: boolean; // listed in the room's members (a viewer is not)
}

// Presence is the live list of who is online in one room.
export interface Presence {
  // people returns who is online now: you first, then people by name, then viewers. While the
  // stream is offline nobody's presence arrives, so the list is only you.
  people(): OnlinePerson[];
  isOnline(memberId: string): boolean;
  // offline says that the stream is down: who else is online is not known.
  offline(): boolean;
  // subscribe calls back when the list or the offline state may have changed.
  subscribe(listener: () => void): () => void;
  destroy(): void; // clears the interval and the session subscription (leaving the board)
}

// watchPresence follows who is online in the room of an open session.
export function watchPresence(session: RoomSession, o: { now: () => number }): Presence {
  const list = new OnlineList();
  const listeners = new Set<() => void>();

  // The member id can arrive after the board (a fresh room joins later), so it is re-read on every
  // read: your own entry is always listed and never expires.
  function setSelf(): void {
    const id = session.memberId;
    if (id !== null) list.setSelf(id, getOwn(session.state.members, id)?.name ?? "");
  }

  function people(): OnlinePerson[] {
    setSelf();
    const offline = session.status === "offline";
    const out: OnlinePerson[] = [];
    for (const e of list.online(o.now())) {
      if (offline && !e.self) continue;
      const member = getOwn(session.state.members, e.memberId);
      // The state's member name wins, then the encrypted presence name, then "Viewer" for a view
      // link that has no name (OQ-02).
      const name = member?.name || e.name || "Viewer";
      out.push({ memberId: e.memberId, name, self: e.self, member: member !== undefined });
    }
    return out;
  }

  const changed = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const unsub = session.subscribe((e) => {
    if (e.kind === "presence") {
      void (async () => {
        const payload = await session.readPresence(e.blob);
        if (!payload) return; // not for this room or malformed: ignored silently
        // The server says which link sent the message (PROTOCOL.md §7). Only a link that can edit
        // speaks for a member; from any other one the id and the name inside are a claim.
        const byMember = e.actor === "link:edit" || e.actor === "link:owner";
        if (!byMember && payload.memberId === session.memberId) return; // your own view link, or a copy of your id
        setSelf(); // your own message is no newcomer
        const isNew = list.seen(byMember ? payload : { ...payload, memberId: `${VISITOR_ID}${payload.memberId}`, name: "" }, o.now());
        // Somebody who just came does not know yet who is here.
        if (isNew) session.answerPresence(people().length);
        changed();
      })();
      return;
    }
    // A late member id or a renamed member; "offline" and back.
    if (e.kind === "state" || e.kind === "status") changed();
  });
  const timer = setInterval(changed, RENDER_MS);

  return {
    people,
    isOnline: (memberId) => people().some((p) => p.memberId === memberId),
    offline: () => session.status === "offline",
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy(): void {
      clearInterval(timer);
      unsub();
      listeners.clear();
    },
  };
}

// onlineLabel is how one online person is named in a list: "Ana (you)" for yourself.
export function onlineLabel(p: OnlinePerson): string {
  return p.self ? `${p.name} (you)` : p.name;
}

// STACK_MAX is how many avatars the stack shows. With more people the last place holds "+N".
const STACK_MAX = 4;

export interface AvatarStack {
  el: HTMLElement; // the button and the list of names it shows
  button: HTMLButtonElement;
  destroy(): void;
}

// renderAvatarStack renders the header's stack of avatars: the people who are online first, each
// with a dot, then the other members of the room. onOpen opens the People panel.
export function renderAvatarStack(session: RoomSession, presence: Presence, o: { onOpen: () => void }): AvatarStack {
  const el = h("span", "people-stack");
  const button = h("button", { class: "people-stack-button", "aria-haspopup": "dialog" });
  const avatars = h("span", { class: "avatar-stack", "aria-hidden": "true" });
  const name = h("span", "sr-only"); // not an aria-label: a name of its own would have to hold the initials too
  button.append(name, avatars);
  // The names of who is online, shown under the pointer and under the keyboard focus. The button's
  // accessible name says the same words, so a screen reader skips this box.
  const tip = h("span", { class: "people-tip", "aria-hidden": "true" });
  el.append(button, tip);
  button.addEventListener("click", () => o.onOpen());
  // Escape puts the names away while the focus stays on the button; they come back with the next
  // focus or the next pointer.
  button.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !el.classList.contains("is-dismissed")) el.classList.add("is-dismissed");
  });
  const undismiss = (): void => el.classList.remove("is-dismissed");
  button.addEventListener("blur", undismiss);
  el.addEventListener("pointerleave", undismiss);

  let shown = "";
  function render(): void {
    const online = presence.people();
    const offline = presence.offline();
    const onlineIds = new Set(online.map((p) => p.memberId));
    // The others: the members who are not online, without the agents whose token was revoked.
    const others = memberIdsSorted(session).filter((id) => !onlineIds.has(id) && !session.isRevoked(id));
    const memberCount = Object.keys(session.state.members).length;
    const names = online.map(onlineLabel);
    const members = countWords(memberCount, "member");
    const label = offline
      ? `People: ${members}. You are offline.`
      : online.length === 0
        ? `People: ${members}, no one online`
        : `People: ${members}, ${String(online.length)} online: ${names.join(", ")}`;
    // One key for everything the stack shows: a render that changes nothing writes nothing, so a
    // screen reader on the button hears a change once.
    const key = JSON.stringify([label, online.map((p) => p.memberId), others, offline]);
    if (key === shown) return;
    shown = key;
    name.textContent = label;

    // name gives the initials, label is what the tooltip says (“Ana (you)”), with the state in words.
    const faces = [
      ...online.map((p) => ({ id: p.memberId, name: p.name, label: onlineLabel(p), online: !offline })),
      ...others.map((id) => {
        const given = getOwn(session.state.members, id)?.name ?? "";
        return { id, name: given, label: given, online: false };
      }),
    ];
    const visible = faces.length > STACK_MAX ? faces.slice(0, STACK_MAX - 1) : faces;
    avatars.replaceChildren(
      ...visible.map((face) => {
        const avatar = renderAvatar(face.name, face.id);
        avatar.title = face.online ? `${face.label}, online` : face.label;
        avatar.classList.toggle("is-online", face.online);
        return avatar;
      }),
    );
    if (faces.length > visible.length) avatars.append(h("span", "avatar people-stack-more", `+${faces.length - visible.length}`));

    tip.replaceChildren(
      h("span", "people-tip-head", offline ? "You are offline" : online.length === 0 ? "No one online" : "Online now"),
      ...(offline ? [] : online).map((p) => h("span", "people-tip-entry", renderAvatar(p.name, p.memberId), h("span", "people-tip-name", onlineLabel(p)))),
      h("span", "people-tip-foot", `${members} in this room`),
    );
  }

  render();
  const unsub = presence.subscribe(render);
  return {
    el,
    button,
    destroy(): void {
      unsub();
    },
  };
}
