// The People panel (P2-08, FR-CARD-04/FR-TOKEN-07 members side): every member, people and agents,
// with your own row first and a pencil to rename yourself. Escape or the close button closes it
// and returns the focus to the opener. Live: member renames appear at once. The panel marks who is
// online (FR-LINK-06, P2-FIX-39): a member who has the room open carries "Online", and a person
// who looks at the room with a view link, who is no member, has a row of their own at the end.
import type { TokenInfo } from "../api/client";
import { updateRoom } from "../device/rooms";
import { memberLabel } from "../model/derived";
import { T_MEMBER_RENAMED } from "../model/types";
import type { Member } from "../model/types";
import type { RoomSession } from "../room/session";
import { renderAvatar } from "../ui/avatar";
import { h, textButton } from "../ui/dom";
import { promptDialog } from "../ui/dialog";
import { renderDot, renderIcon } from "../ui/icon";
import { renderSidePanel } from "../ui/side-panel";
import { formatDateTime } from "../ui/time";
import type { Presence } from "./online";

const MAX_MEMBER_NAME = 40; // code points (PROTOCOL.md §4.3)

// memberIdsSorted returns the room's member ids: you first, then people by name, then agents, and
// last the agents whose API token was revoked (the People order — the assignee picker reuses it,
// P2-08).
export function memberIdsSorted(session: RoomSession): string[] {
  const { state, memberId } = session;
  const nameOf = (id: string): string => (state.members[id] as Member).name;
  const group = (id: string): number => (id === memberId ? 0 : session.isRevoked(id) ? 3 : (state.members[id] as Member).kind === "agent" ? 2 : 1);
  return Object.keys(state.members).sort((a, b) => group(a) - group(b) || (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
}

// KIND_TEXT is what the kind of a token is called.
export const KIND_TEXT: Record<TokenInfo["kind"], string> = { local: "Local", web: "Web app" };

// agentLabel is memberLabel for a list to choose from. Two agents of the same name also say what "Active tokens" says
// about their tokens, the kind and since when, and the beginning of their id when even that is the same. The card
// of an app says when the app was connected, which can be earlier.
export function agentLabel(session: RoomSession, id: string): string {
  const label = memberLabel(session.state, id, session.isRevoked);
  const about = (member: string): string => {
    const token = session.tokenOf.get(member);
    return token === undefined ? "" : `${KIND_TEXT[token.kind]}, since ${formatDateTime(token.createdAt)}`;
  };
  const mine = about(id);
  const twins = Object.keys(session.state.members).filter((other) => memberLabel(session.state, other, session.isRevoked) === label).map(about);
  if (mine === "" || session.isRevoked(id) || twins.length < 2) return label;
  return `${label} (${mine}${twins.indexOf(mine) === twins.lastIndexOf(mine) ? "" : `, id ${id.slice(4, 8)}`})`;
}

// renderMembersPanel opens the People side panel and returns its element. The caller keeps it in
// the DOM and calls onClose when it should be gone. The frame is ui/side-panel.ts; this file builds
// only the member rows.
export function renderMembersPanel(session: RoomSession, o: { onClose: () => void; presence?: Presence }): HTMLElement {
  void session.checkTokens(); // the list says which agents were revoked (P2-FIX-36)
  // onlineMark is the "Online" mark of a row: a dot and the word, so colour is not the only sign.
  const onlineMark = (): HTMLElement =>
    h("span", "member-online", renderDot("live"), "Online");
  // words are the two lines of a row (P2-FIX-54): the name, and under it "Online · Person".
  const words = (name: string, online: boolean, kind: string): HTMLElement =>
    h(
      "div",
      "member-words",
      h("span", "member-name", name),
      h("span", "member-meta", online ? onlineMark() : null, online ? " · " : null, h("span", "member-kind", kind)),
    );
  let stopPresence = (): void => {};
  const sp = renderSidePanel({
    name: "members",
    label: "People",
    title: "People",
    session,
    body: ({ refresh, error }) => {
      const list = h("ul", "members-list");
      const ids = memberIdsSorted(session);
      for (const id of ids) {
        const m = session.state.members[id];
        if (m === undefined) continue;
        // An agent whose API token was revoked stays in the list — its name is on cards, comments
        // and in the history — with "(revoked)" after its name and in muted text (P2-FIX-36).
        const gone = session.isRevoked(id);
        const online = o.presence?.isOnline(id) === true;
        const row = h("li", gone ? "member-row is-revoked" : "member-row");
        const avatar = renderAvatar(m.name, id);
        if (online) avatar.classList.add("is-online");
        row.append(avatar);
        row.append(words(id === session.memberId ? `${m.name} (you)` : agentLabel(session, id), online, m.kind === "agent" ? "Agent" : "Person"));
        if (id === session.memberId && session.role !== "view") {
          const change = textButton(renderIcon("pencil"), "member-rename icon-button", () => void changeName(session, refresh, error), "members:rename", "Rename yourself");
          change.title = "Rename yourself";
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
            "member-row is-viewer",
            avatar,
            words(p.self ? `${p.name} (you)` : p.name, true, "View only"),
          ),
        );
      }
      if (ids.length === 0 && viewers.length === 0) list.append(h("li", "hint", "No members yet."));
      return [list, h("p", "hint", "Assign a card to “Any agent” (@ai) to let any AI agent pick it up.")];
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
  if (name === null || name === current) return;
  const res = await session.send(T_MEMBER_RENAMED, { memberId: session.memberId, name });
  report(res.ok ? "" : res.message); // offline or refused: one line, the panel stays usable
  if (!res.ok) return;
  await updateRoom(session.roomId, { memberName: name }); // storage optional: failure ignored
  refresh();
}
