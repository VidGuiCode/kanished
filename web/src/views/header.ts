// The board header (P2-04, P2-FIX-39): one bar of glass. Left: "Rooms" (back to the start page),
// the room name, the role badge and, for an owner who has not saved the owner key, the "Key not
// saved" chip. Right: the save slot (save status, notes), the AI connector badge, the stack of
// avatars (who is in the room and who is online), Share and the Room menu.
//
// The Room menu holds what the old header showed as a row of buttons: a line that says who you
// are, People, Labels, Archived, Activity (owner), API tokens (the page for AI agents, edit and owner
// links), and for the owner Rename room, Save owner key and Keep this room, and Export for everybody. Last, behind a
// line, the owner has what ends the room: Move to a fresh room and Burn room. Its head line also says when the
// room is deleted (P4-02), which the bar shows where it has the width for it.
//
// On a phone the bar is one row — back, the name with the save status under it, Share and the menu
// button — and the column tabs are the second row of the same bar. The menu is a sheet at the
// bottom of the screen and also holds Filters and Sort.
//
// Update text in place to keep focus through remote edits.
import { cardCount, columnCount, nearLimit } from "../model/limits";
import { roomTitle, type DeviceRoom } from "../device/rooms";
import { archivedCards } from "../model/derived";
import type { CardSort } from "../model/filter";
import { getOwn } from "../model/records";
import type { BoardState } from "../model/types";
import { MAX_ROOM_NAME, T_ROOM_RENAMED } from "../model/types";
import type { RoomSession } from "../room/session";
import { renderAvatar } from "../ui/avatar";
import { renderBrandMark } from "../ui/brand";
import { clear, h, textButton } from "../ui/dom";
import { promptDialog } from "../ui/dialog";
import { renderDot, renderIcon } from "../ui/icon";
import type { IconName } from "../ui/icon";
import { menuHead, openMenu } from "../ui/menu";
import type { MenuItem } from "../ui/menu";
import { isPhoneLayout } from "../ui/media";
import { countWords } from "../ui/text";
import { formatDate } from "../ui/time";
import { ROLE_BADGE } from "./device-rooms";
import { NOT_KEPT } from "./owner-key";
import { renderAvatarStack } from "./online";
import type { Presence } from "./online";
import { SORT_LABELS } from "./filter-bar";
import { openShareDialog } from "./share";

// What the two AI connector states mean (FR-TOKEN-05, OQ-09): the badge's tooltip and the words a
// screen reader gets after the badge text.
export const CONNECTOR_ACTIVE_HELP = "The server can read this room while an AI app works on it.";
export const CONNECTOR_USED_HELP =
  "An AI app was connected to this room. A changed server could have kept a way to read it.";

// The sentence of the owner-key reminder (FR-ROOM-03): the chip's tooltip and what a screen
// reader hears after "Key not saved".
export const OWNER_KEY_HELP = "You own this room only in this browser. Save your owner key so you don't lose it.";

// HeaderActions is what the Room menu can do. The board owns the panels, the pages and the filter;
// the header only shows the ways to them.
export interface HeaderActions {
  people: () => void;
  labels: () => void;
  archived: () => void;
  activity?: () => void; // the room's activity log: owner only
  tokens?: () => void; // the API tokens page: edit and owner links (P3-02)
  tokensOpen?: () => boolean; // the API tokens page is on screen
  toBoard?: () => void; // back from the API tokens page to the board
  // Filters and Sort are in the menu on a phone, where the filter bar has no row of its own.
  filters?: { open: () => void; count(): number; sort(): CardSort; setSort(sort: CardSort): void };
  // The owner key (FR-ROOM-03), owner only. reminder says whether this device still reminds
  // (the key is not saved and the reminder was not dismissed); saved whether the key was saved, or a
  // personal code keeps it too.
  // unkept: this browser does not keep the room at all.
  ownerKey?: { unkept(): boolean; reminder(): boolean; saved(): boolean; open: () => void; dismiss: () => void };
  export: () => void; // the export as files (P4-03): every role
  keep?: () => void; // the question how long the room stays without activity (P4-02): owner only
  move?: () => void; // the board goes to a fresh room (P4-09c): owner only
  burn?: () => void; // the room is deleted (P4-04): owner only
}

export interface BoardHeader {
  el: HTMLElement; // <header>
  // The fixed place of the save status ("Saving…", "Saved", a refusal, the notes), P2-FIX-34. It
  // is the first item of the header's right group and always as wide as "Saving…", so the group
  // does not move when the words come and go; a longer text grows into the free space on its left.
  // On a phone it is the line under the room name.
  saveSlot: HTMLElement;
  reminder: HTMLElement; // Below the board on phones so the tabs and cards keep their positions.
  // The second row of the bar on a phone: the board puts the column tabs here.
  tabsSlot: HTMLElement;
  // menuButton is the button that opens the Room menu in the current layout. A panel or a page
  // that was opened from the menu gives the focus back to it.
  menuButton(): HTMLButtonElement;
  update(state: BoardState): void;
  // refresh rewrites what follows something other than the board state: the owner-key chip, the
  // dot on the phone's menu button and where the phone's back arrow leads.
  refresh(): void;
  // relayout shows the parts of the phone layout or of the desktop layout (P2-19b).
  relayout(): void;
  // destroy ends the header's subscriptions (the AI connector badge, the avatar stack).
  destroy(): void;
}

// renderBoardHeader renders the header of an open session.
export function renderBoardHeader(
  session: RoomSession,
  o: {
    navigate: (path: string) => void;
    device: DeviceRoom | null;
    presence: Presence;
    actions: HeaderActions;
    timer?: HTMLElement; // when the room is deleted (views/room-timer.ts)
    onOwnerKeySaved?: () => void;
  },
): BoardHeader {
  const el = h("header", "board-header");
  const left = h("div", "board-header-left");
  // The words sit in their own element: a phone shows only the arrow and keeps the word as the
  // button's accessible name (P2-FIX-24).
  const backText = h("span", "all-rooms-text");
  const allRooms = h("button", "all-rooms-button", headerIcon("chevron-left"), renderBrandMark(20), backText);
  // On a phone the arrow is the one way back (P2-FIX-53): from the API tokens page it leads to the
  // board, and only from the board to the rooms.
  const backToBoard = (): (() => void) | undefined => (isPhoneLayout() && o.actions.tokensOpen?.() ? o.actions.toBoard : undefined);
  const renderBack = (): void => {
    backText.textContent = backToBoard() ? "Back to board" : "Rooms";
  };
  allRooms.addEventListener("click", () => (backToBoard() ?? (() => o.navigate("/")))());
  const roleBadge = (label?: string): HTMLElement => h("span", { class: `role-badge role-${session.role}`, role: label && "img", "aria-label": label }, ROLE_BADGE[session.role]);
  const nameEl = h("h1", "board-name", roomTitle(session.state.name));
  nameEl.title = nameEl.textContent;
  const badge = roleBadge(session.role === "view" ? "You have a view-only link" : undefined);
  left.append(allRooms, h("span", { class: "header-divider", "aria-hidden": "true" }), nameEl, badge);

  // The owner-key chip (FR-ROOM-03, OQ-34): "Key not saved" with the ember dot opens the owner-key
  // dialog; the small × hides the chip on this device for good, as "Not now" did in the banner it
  // replaces. The menu item "Save owner key" stays and says "Not saved" until the key is saved.
  const ownerKey = session.role === "owner" ? (o.actions.ownerKey ?? null) : null;
  const chip = h("span", "key-chip");
  const chipHelp = h("span", "sr-only");
  const chipOpen = h("button", { class: "key-chip-open", on: { click: () => ownerKey?.open() } }, renderDot("ember"), "Key not saved", chipHelp);
  const reminder = h("div", "mobile-key");
  if (ownerKey) {
    const hide = "Hide this reminder on this device";
    const hideReminder = (): void => {
      ownerKey.dismiss();
      // The chip is gone: the focus goes to the menu, where "Save owner key" still is.
      menuButton().focus();
    };
    const dismiss = textButton("×", "key-chip-dismiss", hideReminder, undefined, hide);
    dismiss.title = hide;
    reminder.append(
      textButton("Save owner key", "secondary-button", ownerKey.open),
      textButton("Not now", "quiet-button", hideReminder),
    );
    chip.append(chipOpen, dismiss);
    left.append(chip);
  }

  const right = h("div", "board-header-right");
  const saveSlot = h("span", "header-save");
  // The AI connector state (P3-02, FR-TOKEN-05, OQ-09): nothing while the room was never open to
  // a web AI app, a badge while it is, and a lasting note after the last one lost access. The element stays in the page and is written only when the state changes, so a screen
  // reader hears a change once and a redraw says nothing.
  const connector = h("span", { class: "connector-status", role: "status" });
  // The way out stands beside the note, outside the live region, where the bar has the width for it.
  const move = o.actions.move && textButton("Move to a fresh room…", "note-move quiet-button", o.actions.move);
  const status = h("span", "header-status", connector, move);
  let connectorShown = "";
  const renderConnector = (): void => {
    const active = session.info.webConnectorActive === true;
    const since = session.info.webConnectorSince ?? null;
    const key = active ? "active" : since !== null ? `used:${since}` : "";
    if (move) move.hidden = active || !key;
    if (key === connectorShown) return;
    connectorShown = key;
    clear(connector);
    if (!key) return;
    const text = active ? "AI connector active" : `AI connector was used since ${formatDate(since ?? 0)}`;
    const help = active ? CONNECTOR_ACTIVE_HELP : CONNECTOR_USED_HELP;
    const look = active ? "badge badge-ai" : "badge badge-ai-used";
    connector.append(h("span", { class: look, title: help }, active && renderDot("live"), text, h("span", "sr-only", `. ${help}`)));
  };
  renderConnector();
  const unsubscribe = session.subscribe((e) => {
    if (e.kind === "room") renderConnector();
  });

  // Who is in the room and who is online (FR-LINK-06): a click opens the People panel.
  const stack = renderAvatarStack(session, o.presence, { onOpen: o.actions.people });

  const share = textButton(headerIcon("share"), "share-button", () => void openShareDialog(session, { device: o.device, onOwnerKeySaved: o.onOwnerKeySaved }));
  share.append(h("span", "share-text", "Share"));

  // The Room menu: one button on the desktop layout, the three-line button on a phone.
  const roomButton = h(
    "button",
    { class: "room-menu-button secondary-button", "aria-haspopup": "menu", "aria-expanded": "false" },
    "Room",
    headerIcon("chevron-down"),
  );
  const phoneButton = h(
    "button",
    { class: "header-menu-button", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": "Menu" },
    headerIcon("menu"),
  );
  // The ember dot on the phone's button stands for the chip, which a phone has no room for.
  const phoneDot = h("span", { class: "dot-ember header-menu-dot", "aria-hidden": "true" });
  phoneButton.append(phoneDot);
  const menuButton = (): HTMLButtonElement => (phoneButton.hidden ? roomButton : phoneButton);

  // whoHead is the line that says who you are. It is no menu item: nothing happens on a press.
  const whoHead = (phone: boolean): HTMLElement => {
    const memberId = session.memberId;
    const name = getOwn(session.state.members, memberId ?? "")?.name || (o.device?.memberName ?? "");
    // A view link has no name (OQ-02).
    const words = name || (session.role === "view" ? "Viewer" : "You");
    return h(
      "div",
      "menu-head",
      name !== "" && renderAvatar(name, memberId ?? ""),
      h("span", "menu-head-words", h("strong", "menu-head-name", words), name !== "" && h("span", "menu-head-you", "You"), o.timer && h("span", "menu-head-timer", o.timer.textContent)),
      // A phone has no room for the role badge in the bar, so the head line carries it.
      phone && roleBadge(),
    );
  };

  const menuItems = (phone: boolean): MenuItem[] => {
    const state = session.state;
    const members = Object.keys(state.members).length;
    // Everybody the People panel marks as online, also somebody with a view link, who is no member.
    const online = o.presence.offline() ? 0 : o.presence.people().length;
    const items: MenuItem[] = [];
    // add puts an item into the menu; name is the end of its class.
    const add = (name: string, icon: IconName, label: string, onSelect: () => void, more?: Partial<MenuItem>): void =>
      void items.push({ label, icon, className: `menu-${name}`, onSelect, ...more });
    const { people, labels, archived, activity, tokens, filters, keep, move, burn } = o.actions;
    // The bar of a phone has no avatar stack, so the menu says how many are online.
    const meta = phone && !o.presence.offline() ? `${online} online` : String(members);
    add("people", "people", "People", people, { meta, dot: phone && online > 0 ? "live" : undefined });
    add("labels", "label", "Labels", labels, { meta: String(Object.keys(state.labels).length) });
    add("archived", "archive", "Archived", archived, { meta: String(archivedCards(state).length) });
    if (activity) add("activity", "activity", "Activity", activity);
    if (tokens) {
      // The item has the name of the page it opens (FR-TOKEN-01); the text at its end says what the
      // page is for. An agent is connected when it joined with an API token that still works.
      const agents = Object.entries(state.members).filter(([id, m]) => m.kind === "agent" && !session.isRevoked(id)).length;
      add("tokens", "agent", "AI connections", tokens, {
        meta: agents === 0 ? "API tokens" : `${countWords(agents, "agent")} connected`,
        dot: agents > 0 ? "live" : undefined,
        current: o.actions.tokensOpen?.(),
      });
    }
    if (phone && filters) {
      const count = filters.count();
      add("filters", "filters", "Filters", filters.open, { separator: true, meta: count > 0 ? `${count} on` : "None" });
      // The sort has three values: they open as a sheet of their own.
      add("sort", "sort", "Sort", () => openSortMenu(filters), { meta: SORT_LABELS[filters.sort()] });
    }
    if (session.role === "owner") {
      add("rename", "pencil", "Rename room", () => void renameRoom(session, nameEl.textContent ?? ""), { separator: true });
    }
    if (ownerKey) {
      const { open, dismiss } = ownerKey;
      add("owner-key", "key", "Save owner key", open, {
        ...(ownerKey.saved() ? {} : { meta: "Not saved", dot: "ember" }),
        // On a phone "Not now" stands next to the item for as long as this device reminds: it
        // is what the × of the chip is on the desktop layout (OQ-34).
        side: phone && ownerKey.reminder() ? { label: "Not now", className: "menu-owner-key-dismiss", onSelect: dismiss } : undefined,
      });
    }
    if (keep) add("keep", "clock", "Keep this room…", keep);
    add("export", "download", "Export…", o.actions.export, { separator: session.role !== "owner" });
    if (move) add("move", "move", "Move to a fresh room…", move, { separator: true });
    if (burn) add("burn", "trash", "Burn room…", burn, { danger: true });
    return items;
  };

  const openRoomMenu = (anchor: HTMLButtonElement): void => {
    const phone = isPhoneLayout();
    openMenu(anchor, menuItems(phone), {
      label: "Room",
      head: whoHead(phone),
      className: "room-menu",
      align: "end",
      sheet: phone,
      fallbackFocus: menuButton,
    });
  };
  const openSortMenu = (filters: NonNullable<HeaderActions["filters"]>): void => {
    const now = filters.sort();
    openMenu(
      phoneButton,
      Object.entries(SORT_LABELS).map(([value, label]) => ({
        label,
        checked: value === now,
        radio: true,
        onSelect: () => filters.setSort(value as CardSort),
      })),
      {
        label: "Sort cards",
        head: menuHead("Sort cards"),
        className: "room-menu",
        sheet: true,
        fallbackFocus: menuButton,
      },
    );
  };
  for (const button of [roomButton, phoneButton]) button.addEventListener("click", () => openRoomMenu(button));

  right.append(saveSlot, status, stack.el, share, roomButton, phoneButton);
  const tabsSlot = h("div", "header-tabs");
  const usage = h("div", "board-usage");
  const updateUsage = (state: BoardState): void => {
    const limits = session.limits;
    const hints: string[] = [];
    if (nearLimit(state, limits, "card")) hints.push(`${cardCount(state)} of ${limits.maxCardsPerRoom} cards`);
    if (nearLimit(state, limits, "column")) hints.push(`${columnCount(state)} of ${limits.maxColumnsPerBoard} columns`);
    usage.textContent = hints.join("  ·  ");
  };
  updateUsage(session.state);
  el.append(left, right, usage, tabsSlot);

  const refresh = (): void => {
    const remind = !!ownerKey?.reminder();
    const help = ownerKey?.unkept() ? NOT_KEPT : OWNER_KEY_HELP;
    chipHelp.textContent = `. ${help}`;
    chipOpen.title = help;
    reminder.hidden = chip.hidden = phoneDot.hidden = !remind;
    // The dot alone says nothing to a screen reader: the button's name says it in words.
    phoneButton.setAttribute("aria-label", remind ? "Menu. Owner key not saved." : "Menu");
    renderBack();
  };
  const relayout = (): void => {
    const phone = isPhoneLayout();
    if (o.timer) (phone ? reminder : left).append(o.timer);
    const focused = document.activeElement === menuButton();
    phoneButton.hidden = !phone;
    roomButton.hidden = phone;
    if (focused) menuButton().focus(); // the focus does not go with the button of the old layout
    el.classList.toggle("is-phone", phone);
    renderBack();
  };
  refresh();
  relayout();

  return {
    el,
    saveSlot,
    reminder,
    tabsSlot,
    menuButton,
    update(state: BoardState): void {
      updateUsage(state);
      nameEl.textContent = roomTitle(state.name);
      // The full name stays reachable when the layout truncates it.
      nameEl.title = nameEl.textContent;
    },
    refresh,
    relayout,
    destroy(): void {
      unsubscribe();
      stack.destroy();
    },
  };
}

// headerIcon is an icon of the header at its fixed size.
const headerIcon = (name: IconName): SVGSVGElement => renderIcon(name, "header-icon");

// renameRoom opens the rename dialog (owner only): trimmed, 1–100 code points, unchanged → nothing
// sent; then session.send("room.renamed", …). A refusal shows in the dialog, which stays open.
async function renameRoom(session: RoomSession, current: string): Promise<void> {
  await promptDialog({
    title: "Rename room",
    label: "Room name",
    initial: current,
    inputId: "rename-input",
    maxCodePoints: MAX_ROOM_NAME,
    confirmLabel: "Rename",
    messages: { empty: "Enter a name.", tooLong: "Use at most 100 characters." },
    send: async (name) => {
      if (name === current) return null;
      const res = await session.send(T_ROOM_RENAMED, { name });
      return res.ok ? null : res.message;
    },
  });
}
