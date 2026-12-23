// The board header (P2-04, P2-FIX-39): one bar of glass. Left: "Rooms" (back to the start page),
// the room name, the role badge and, for an owner who has not saved the owner key, the "Key not
// saved" chip. Right: the save slot (save status, notes), the AI connector badge, the stack of
// avatars (who is in the room and who is online), Share and the Room menu.
//
// The Room menu holds what the old header showed as a row of buttons: a line that says who you
// are, People, Labels, Archived, Activity (owner), API tokens (the page for AI agents, edit and owner
// links), and for the owner Rename room and Save owner key.
//
// On a phone the bar is one row — back, the name with the save status under it, Share and the menu
// button — and the column tabs are the second row of the same bar. The menu is a sheet at the
// bottom of the screen and also holds Filters and Sort.
//
// Update text in place to keep focus through remote edits.
import { cardCount, columnCount, nearLimit } from "../model/limits";
import type { DeviceRoom } from "../device/rooms";
import { archivedCards } from "../model/derived";
import type { CardSort } from "../model/filter";
import { getOwn } from "../model/records";
import { codePoints, trimAscii } from "../model/validate";
import type { BoardState } from "../model/types";
import { T_ROOM_RENAMED } from "../model/types";
import type { RoomSession } from "../room/session";
import { renderAvatar } from "../ui/avatar";
import { renderBrandMark } from "../ui/brand";
import { clear, h } from "../ui/dom";
import { openDialog } from "../ui/dialog";
import { renderIcon } from "../ui/icon";
import { openMenu } from "../ui/menu";
import type { MenuItem } from "../ui/menu";
import { isPhoneLayout } from "../ui/media";
import { formatDate } from "../ui/time";
import { renderAvatarStack } from "./online";
import type { Presence } from "./online";
import { openShareDialog } from "./share";

const ROLE_BADGE: Record<string, string> = { owner: "Owner", edit: "Can edit", view: "View only" };
const MAX_ROOM_NAME = 100; // code points (PROTOCOL.md §4.3)

// What the two AI connector states mean (FR-TOKEN-05, OQ-09): the badge's tooltip and the words a
// screen reader gets after the badge text.
export const CONNECTOR_ACTIVE_HELP = "The server can read this room while an AI app uses a web connector token.";
export const CONNECTOR_USED_HELP =
  "An AI app used a web connector token in this room. A changed server could have kept the room key.";

// The sentence of the owner-key reminder (FR-ROOM-03): the chip's tooltip and what a screen
// reader hears after "Key not saved".
export const OWNER_KEY_HELP = "You own this room only in this browser. Save your owner key so you don't lose it.";

export const SORT_LABELS: Record<CardSort, string> = { manual: "Manual order", priority: "Priority", due: "Due date" };

// HeaderActions is what the Room menu can do. The board owns the panels, the pages and the filter;
// the header only shows the ways to them.
export interface HeaderActions {
  people(): void;
  labels(): void;
  archived(): void;
  activity?: () => void; // the room's activity log: owner only
  tokens?: () => void; // the API tokens page: edit and owner links (P3-02)
  tokensOpen?: () => boolean; // the API tokens page is on screen
  toBoard?: () => void; // back from the API tokens page to the board
  // Filters and Sort are in the menu on a phone, where the filter bar has no row of its own.
  filters?: { open(): void; count(): number; sort(): CardSort; setSort(sort: CardSort): void };
  // The owner key (FR-ROOM-03), owner only. reminder says whether this device still reminds
  // (the key is not saved and the reminder was not dismissed); saved whether the key was saved.
  ownerKey?: { reminder(): boolean; saved(): boolean; open(): void; dismiss(): void };
}

export interface BoardHeader {
  el: HTMLElement; // <header>
  // The fixed place of the save status ("Saving…", "Saved", a refusal, the notes), P2-FIX-34. It
  // is the first item of the header's right group and always as wide as "Saving…", so the group
  // does not move when the words come and go; a longer text grows into the free space on its left.
  // On a phone it is the line under the room name.
  saveSlot: HTMLElement;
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
    onOwnerKeySaved?: () => void;
  },
): BoardHeader {
  const el = h("header", { class: "board-header" });
  const left = h("div", { class: "board-header-left" });
  // The words sit in their own element: a phone shows only the arrow and keeps the word as the
  // button's accessible name (P2-FIX-24).
  const allRooms = h(
    "button",
    { type: "button", class: "all-rooms-button" },
    headerIcon("chevron-left"),
    renderBrandMark(20),
    h("span", { class: "all-rooms-text" }, "Rooms"),
  );
  // On a phone the arrow is the one way back (P2-FIX-53): from the API tokens page it leads to the
  // board, and only from the board to the rooms.
  const backToBoard = (): (() => void) | null =>
    isPhoneLayout() && o.actions.tokensOpen?.() === true ? (o.actions.toBoard ?? null) : null;
  const renderBack = (): void => {
    const text = allRooms.querySelector(".all-rooms-text");
    if (text !== null) text.textContent = backToBoard() === null ? "Rooms" : "Back to board";
  };
  allRooms.addEventListener("click", () => {
    const toBoard = backToBoard();
    if (toBoard !== null) toBoard();
    else o.navigate("/");
  });
  const nameEl = h("h1", { class: "board-name" }, session.state.name === "" ? "Unnamed room" : session.state.name);
  nameEl.title = nameEl.textContent;
  const badge = h("span", { class: `role-badge role-${session.role}` }, ROLE_BADGE[session.role] ?? session.role);
  if (session.role === "view") badge.setAttribute("aria-label", "You have a view-only link");
  left.append(allRooms, h("span", { class: "header-divider", "aria-hidden": "true" }), nameEl, badge);

  // The owner-key chip (FR-ROOM-03, OQ-34): "Key not saved" with the ember dot opens the owner-key
  // dialog; the small × hides the chip on this device for good, as "Not now" did in the banner it
  // replaces. The menu item "Save owner key" stays and says "Not saved" until the key is saved.
  const ownerKey = session.role === "owner" ? (o.actions.ownerKey ?? null) : null;
  const chip = h("span", { class: "key-chip" });
  if (ownerKey !== null) {
    const open = h(
      "button",
      { type: "button", class: "key-chip-open", title: OWNER_KEY_HELP },
      h("span", { class: "dot-ember", "aria-hidden": "true" }),
      "Key not saved",
      h("span", { class: "sr-only" }, `. ${OWNER_KEY_HELP}`),
    );
    open.addEventListener("click", () => ownerKey.open());
    const dismiss = h(
      "button",
      { type: "button", class: "key-chip-dismiss", "aria-label": "Hide this reminder on this device", title: "Hide this reminder on this device" },
      "×",
    );
    dismiss.addEventListener("click", () => {
      ownerKey.dismiss();
      // The chip is gone: the focus goes to the menu, where "Save owner key" still is.
      menuButton().focus();
    });
    chip.append(open, dismiss);
    left.append(chip);
  }

  const right = h("div", { class: "board-header-right" });
  const saveSlot = h("span", { class: "header-save" });
  const status = h("span", { class: "header-status" });
  // The AI connector state (P3-02, FR-TOKEN-05, OQ-09): nothing while the room never had a web
  // connector token, a badge while one is active, and a lasting note after the last one was
  // revoked. The element stays in the page and is written only when the state changes, so a screen
  // reader hears a change once and a redraw says nothing.
  const connector = h("span", { class: "connector-status", role: "status" });
  status.append(connector);
  let connectorShown = "";
  const renderConnector = (): void => {
    const active = session.info.webConnectorActive === true;
    const since = session.info.webConnectorSince ?? null;
    const key = active ? "active" : since !== null ? `used:${since}` : "";
    if (key === connectorShown) return;
    connectorShown = key;
    clear(connector);
    if (key === "") return;
    const text = active ? "AI connector active" : `AI connector was used since ${formatDate(since ?? 0)}`;
    const help = active ? CONNECTOR_ACTIVE_HELP : CONNECTOR_USED_HELP;
    connector.append(
      h(
        "span",
        { class: active ? "badge badge-ai" : "badge badge-ai-used", title: help },
        active ? h("span", { class: "dot-live", "aria-hidden": "true" }) : null,
        text,
        h("span", { class: "sr-only" }, `. ${help}`),
      ),
    );
  };
  renderConnector();
  const unsubscribe = session.subscribe((e) => {
    if (e.kind === "room") renderConnector();
  });

  // Who is in the room and who is online (FR-LINK-06): a click opens the People panel.
  const stack = renderAvatarStack(session, o.presence, { onOpen: () => o.actions.people() });

  const share = h("button", { type: "button", class: "share-button" }, headerIcon("share"), h("span", { class: "share-text" }, "Share"));
  share.addEventListener("click", () => {
    void openShareDialog(session, { device: o.device, onOwnerKeySaved: o.onOwnerKeySaved });
  });

  // The Room menu: one button on the desktop layout, the three-line button on a phone.
  const roomButton = h(
    "button",
    { type: "button", class: "room-menu-button secondary-button", "aria-haspopup": "menu", "aria-expanded": "false" },
    "Room",
    headerIcon("chevron-down"),
  );
  const phoneButton = h(
    "button",
    { type: "button", class: "header-menu-button", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": "Menu" },
    headerIcon("menu"),
  );
  // The ember dot on the phone's button stands for the chip, which a phone has no room for.
  const phoneDot = h("span", { class: "dot-ember header-menu-dot", "aria-hidden": "true" });
  phoneButton.append(phoneDot);
  const menuButton = (): HTMLButtonElement => (phoneButton.hidden ? roomButton : phoneButton);

  // menuHead is the line that says who you are. It is no menu item: nothing happens on a press.
  const menuHead = (phone: boolean): HTMLElement => {
    const memberId = session.memberId;
    const member = memberId !== null ? getOwn(session.state.members, memberId) : undefined;
    const name = member !== undefined && member.name !== "" ? member.name : (o.device?.memberName ?? "");
    const head = h("div", { class: "menu-head" });
    if (name !== "") {
      head.append(
        renderAvatar(name, memberId ?? ""),
        h("span", { class: "menu-head-words" }, h("strong", { class: "menu-head-name" }, name), h("span", { class: "menu-head-you" }, "You")),
      );
    } else {
      // A view link has no name (OQ-02).
      head.append(h("span", { class: "menu-head-words" }, h("strong", { class: "menu-head-name" }, session.role === "view" ? "Viewer" : "You")));
    }
    // A phone has no room for the role badge in the bar, so the head line carries it.
    if (phone) head.append(h("span", { class: `role-badge role-${session.role}` }, ROLE_BADGE[session.role] ?? session.role));
    return head;
  };

  const menuItems = (phone: boolean): MenuItem[] => {
    const state = session.state;
    const members = Object.keys(state.members).length;
    // "2 online of 4" counts members only: a view link is no member, and it is in the People panel.
    const online = o.presence.offline() ? 0 : o.presence.people().filter((p) => p.member).length;
    const items: MenuItem[] = [
      {
        label: "People",
        icon: "people",
        className: "menu-people",
        // The bar of a phone has no avatar stack, so the menu says how many are online.
        meta: phone && !o.presence.offline() ? `${String(online)} online of ${String(members)}` : String(members),
        dot: phone && online > 0 ? "live" : undefined,
        onSelect: () => o.actions.people(),
      },
      {
        label: "Labels",
        icon: "label",
        className: "menu-labels",
        meta: String(Object.keys(state.labels).length),
        onSelect: () => o.actions.labels(),
      },
      {
        label: "Archived",
        icon: "archive",
        className: "menu-archived",
        meta: String(archivedCards(state).length),
        onSelect: () => o.actions.archived(),
      },
    ];
    const activity = o.actions.activity;
    if (activity !== undefined) {
      items.push({ label: "Activity", icon: "activity", className: "menu-activity", onSelect: () => activity() });
    }
    const tokens = o.actions.tokens;
    if (tokens !== undefined) {
      // The item has the name of the page it opens (FR-TOKEN-01); the text at its end says what the
      // page is for. An agent is connected when it joined with an API token that still works.
      let agents = 0;
      for (const [id, m] of Object.entries(state.members)) {
        if (m.kind === "agent" && !session.isRevoked(id)) agents++;
      }
      items.push({
        label: "API tokens",
        icon: "agent",
        className: "menu-tokens",
        meta: agents === 0 ? "For AI agents" : `${String(agents)} ${agents === 1 ? "agent" : "agents"} connected`,
        dot: agents > 0 ? "live" : undefined,
        current: o.actions.tokensOpen?.() === true,
        onSelect: () => tokens(),
      });
    }
    const filters = o.actions.filters;
    if (phone && filters !== undefined) {
      const count = filters.count();
      items.push(
        {
          label: "Filters",
          icon: "filters",
          className: "menu-filters",
          separator: true,
          meta: count > 0 ? `${String(count)} on` : "None",
          onSelect: () => filters.open(),
        },
        {
          label: "Sort",
          icon: "sort",
          className: "menu-sort",
          meta: SORT_LABELS[filters.sort()],
          // The sort has three values: they open as a sheet of their own.
          onSelect: () => openSortMenu(filters),
        },
      );
    }
    if (session.role === "owner") {
      items.push({
        label: "Rename room",
        icon: "pencil",
        className: "menu-rename",
        separator: true,
        onSelect: () => void renameRoom(session, nameEl.textContent ?? ""),
      });
      if (ownerKey !== null) {
        const saved = ownerKey.saved();
        items.push({
          label: "Save owner key",
          icon: "key",
          className: "menu-owner-key",
          meta: saved ? undefined : "Not saved",
          dot: saved ? undefined : "ember",
          onSelect: () => ownerKey.open(),
          // On a phone "Not now" stands next to the item for as long as this device reminds: it
          // is what the × of the chip is on the desktop layout (OQ-34).
          side:
            phone && ownerKey.reminder()
              ? { label: "Not now", className: "menu-owner-key-dismiss", onSelect: () => ownerKey.dismiss() }
              : undefined,
        });
      }
    }
    return items;
  };

  const openRoomMenu = (anchor: HTMLButtonElement): void => {
    const phone = isPhoneLayout();
    openMenu(anchor, menuItems(phone), {
      label: "Room",
      head: menuHead(phone),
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
      (Object.keys(SORT_LABELS) as CardSort[]).map((value) => ({
        label: SORT_LABELS[value],
        checked: value === now,
        radio: true,
        onSelect: () => filters.setSort(value),
      })),
      {
        label: "Sort cards",
        head: h("div", { class: "menu-head" }, h("strong", { class: "menu-head-name" }, "Sort cards")),
        className: "room-menu",
        sheet: true,
        fallbackFocus: menuButton,
      },
    );
  };
  roomButton.addEventListener("click", () => openRoomMenu(roomButton));
  phoneButton.addEventListener("click", () => openRoomMenu(phoneButton));

  right.append(saveSlot, status, stack.el, share, roomButton, phoneButton);
  const tabsSlot = h("div", { class: "header-tabs" });
  const usage = h("div", { class: "board-usage" });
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
    const remind = ownerKey !== null && ownerKey.reminder();
    chip.hidden = !remind;
    phoneDot.hidden = !remind;
    // The dot alone says nothing to a screen reader: the button's name says it in words.
    phoneButton.setAttribute("aria-label", remind ? "Menu. Owner key not saved." : "Menu");
    renderBack();
  };
  const relayout = (): void => {
    const phone = isPhoneLayout();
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
    tabsSlot,
    menuButton,
    update(state: BoardState): void {
      updateUsage(state);
      nameEl.textContent = state.name === "" ? "Unnamed room" : state.name;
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
function headerIcon(name: Parameters<typeof renderIcon>[0]): SVGSVGElement {
  const icon = renderIcon(name);
  icon.classList.add("header-icon");
  return icon;
}

// renameRoom opens the rename dialog (owner only): trimmed, 1–100 code points, unchanged → nothing
// sent; then session.send("room.renamed", …) — a refusal shows its message in the dialog's error
// line and the dialog stays open.
async function renameRoom(session: RoomSession, current: string): Promise<void> {
  const input = h("input", { type: "text", class: "dialog-input", id: "rename-input", "aria-label": "Room name" });
  input.value = current;
  const error = h("p", { class: "dialog-error", role: "alert" });
  error.style.display = "none";
  const cancel = h("button", { type: "button", class: "dialog-cancel" }, "Cancel");
  const confirm = h("button", { type: "button", class: "dialog-confirm" }, "Rename");
  const body = h(
    "div",
    { class: "dialog-body" },
    h("label", { class: "dialog-label", for: "rename-input" }, "Room name"),
    input,
    error,
    h("div", { class: "dialog-actions" }, cancel, confirm),
  );
  const dialog = openDialog("Rename room", body, input, () => dialog.close());
  const submit = async (): Promise<void> => {
    const value = trimAscii(input.value);
    if (value === "") {
      error.textContent = "Enter a name.";
      error.style.display = "";
      input.focus();
      return;
    }
    if (codePoints(value) > MAX_ROOM_NAME) {
      error.textContent = "Use at most 100 characters.";
      error.style.display = "";
      input.focus();
      return;
    }
    if (value === current) {
      dialog.close();
      return;
    }
    const res = await session.send(T_ROOM_RENAMED, { name: value });
    if (!res.ok) {
      error.textContent = res.message;
      error.style.display = "";
      return;
    }
    dialog.close();
  };
  cancel.addEventListener("click", () => dialog.close());
  confirm.addEventListener("click", () => void submit());
  input.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") {
      ev.preventDefault();
      void submit();
    }
  });
}
