// The People panel (P2-08, FR-CARD-04/FR-TOKEN-07 members side): every member, people and agents,
// with your own row first and a pencil to rename yourself. Escape or the close button closes it
// and returns the focus to the opener. Live: member renames appear at once. The panel marks who is
// online (FR-LINK-06, P2-FIX-39): a member who has the room open carries "Online", and a person
// who looks at the room with a view link, who is no member, has a row of their own at the end.
import { updateRoom } from "../device/rooms";
import { memberLabel } from "../model/derived";
import { T_MEMBER_RENAMED } from "../model/types";
import type { Member } from "../model/types";
import { codePoints, trimAscii } from "../model/validate";
import type { RoomSession } from "../room/session";
import { renderAvatar } from "../ui/avatar";
import { h } from "../ui/dom";
import { promptDialog } from "../ui/dialog";
import { renderIcon } from "../ui/icon";
import { renderSidePanel } from "../ui/side-panel";
import type { Presence } from "./online";

const MAX_MEMBER_NAME = 40; // code points (PROTOCOL.md §4.3)

// memberIdsSorted returns the room's member ids: you first, then people by name, then agents, and
// last the agents whose API token was revoked (the People order — the assignee picker reuses it,
// P2-08).
export function memberIdsSorted(session: RoomSession): string[] {
  const you = session.memberId;
  const byName = (a: string, b: string): number => {
    const an = session.state.members[a]?.name ?? "";
    const bn = session.state.members[b]?.name ?? "";
    return an < bn ? -1 : an > bn ? 1 : 0;
  };
  const ids = Object.keys(session.state.members);
  const people: string[] = [];
  const agents: string[] = [];
  const revoked: string[] = [];
  for (const id of ids) {
    if (id === you) continue;
    if (session.isRevoked(id)) revoked.push(id);
    else ((session.state.members[id] as Member).kind === "agent" ? agents : people).push(id);
  }
  people.sort(byName);
  agents.sort(byName);
  revoked.sort(byName);
  return [...(you !== null && session.state.members[you] !== undefined ? [you] : []), ...people, ...agents, ...revoked];
}

// renderMembersPanel opens the People side panel and returns its element. The caller keeps it in
// the DOM and calls onClose when it should be gone. The frame is ui/side-panel.ts; this file builds
// only the member rows.
export function renderMembersPanel(session: RoomSession, o: { onClose: () => void; presence?: Presence }): HTMLElement {
  void session.checkTokens(); // the list says which agents were revoked (P2-FIX-36)
  // onlineMark is the "Online" mark of a row: a dot and the word, so colour is not the only sign.
  const onlineMark = (): HTMLElement =>
    h("span", { class: "member-online" }, h("span", { class: "dot-live", "aria-hidden": "true" }), "Online");
  // words are the two lines of a row (P2-FIX-54): the name, and under it "Online · Person".
  const words = (name: string, online: boolean, kind: string): HTMLElement =>
    h(
      "div",
      { class: "member-words" },
      h("span", { class: "member-name" }, name),
      h("span", { class: "member-meta" }, online ? onlineMark() : null, online ? " · " : null, h("span", { class: "member-kind" }, kind)),
    );
  let stopPresence = (): void => {};
  const sp = renderSidePanel({
    name: "members",
    label: "People",
    title: "People",
    session,
    body: ({ refresh, error }) => {
      const list = h("ul", { class: "members-list" });
      const ids = memberIdsSorted(session);
      for (const id of ids) {
        const m = session.state.members[id];
        if (m === undefined) continue;
        // An agent whose API token was revoked stays in the list — its name is on cards, comments
        // and in the history — with "(revoked)" after its name and in muted text (P2-FIX-36).
        const gone = session.isRevoked(id);
        const online = o.presence?.isOnline(id) === true;
        const row = h("li", { class: gone ? "member-row is-revoked" : "member-row" });
        const avatar = renderAvatar(m.name, id);
        if (online) avatar.classList.add("is-online");
        row.append(avatar);
        row.append(words(id === session.memberId ? `${m.name} (you)` : memberLabel(session.state, id, session.isRevoked), online, m.kind === "agent" ? "Agent" : "Person"));
        if (id === session.memberId && session.role !== "view") {
          const change = h(
            "button",
            { type: "button", class: "member-rename icon-button", "aria-label": "Rename yourself", title: "Rename yourself", "data-focus-key": "members:rename" },
            renderIcon("pencil"),
          );
          change.addEventListener("click", () => {
            void changeName(session, refresh, error);
          });
          row.append(change);
        }
        list.append(row);
      }
      // Who looks at the room without being a member: a view link has no name and reads as
      // "Viewer" (OQ-02). They are online by definition, or they would not be listed.
      const viewers = (o.presence?.people() ?? []).filter((p) => !p.member);
      for (const p of viewers) {
        const avatar = renderAvatar(p.name, p.memberId);
        avatar.classList.add("is-online");
        list.append(
          h(
            "li",
            { class: "member-row is-viewer" },
            avatar,
            words(p.self ? `${p.name} (you)` : p.name, true, "View only"),
          ),
        );
      }
      if (ids.length === 0 && viewers.length === 0) list.append(h("li", { class: "hint" }, "No members yet."));
      return [list, h("p", { class: "hint" }, "Assign a card to “Any agent” (@ai) to let any AI agent pick it up.")];
    },
    onClose: () => {
      stopPresence();
      o.onClose();
    },
  });
  // Someone came or went: the marks follow. The frame keeps the focus and the scroll position.
  let shown = onlineKey(o.presence);
  if (o.presence !== undefined) {
    const presence = o.presence;
    stopPresence = presence.subscribe(() => {
      const next = onlineKey(presence);
      if (next === shown) return;
      shown = next;
      sp.refresh();
    });
  }
  return sp.panel;
}

// onlineKey names who is online in one string, so the panel is built again only when that changed.
function onlineKey(presence: Presence | undefined): string {
  return presence === undefined ? "" : presence.people().map((p) => p.memberId).join(" ");
}

// changeName asks for the new name and sends member.renamed; on success the device record's
// memberName follows, so the header's "You:" line shows it too.
async function changeName(session: RoomSession, refresh: () => void, report: (message: string) => void): Promise<void> {
  const current = session.memberId !== null ? session.state.members[session.memberId]?.name ?? "" : "";
  const name = await promptDialog({
    title: "Change your name",
    label: "Your name",
    initial: current,
    maxCodePoints: MAX_MEMBER_NAME,
    confirmLabel: "Save",
    messages: { empty: "Enter your name.", tooLong: "Use at most 40 characters." },
  });
  if (name === null) return;
  const t = trimAscii(name);
  if (t === "" || codePoints(t) > MAX_MEMBER_NAME || t === current) return;
  const res = await session.send(T_MEMBER_RENAMED, { memberId: session.memberId, name: t });
  if (!res.ok) {
    report(res.message); // offline or refused: one line, the panel stays usable
    return;
  }
  report("");
  updateRoom(session.roomId, { memberName: t }); // storage optional: failure ignored
  refresh();
}
