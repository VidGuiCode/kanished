import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceRoom } from "../device/rooms";
import type { CardSort } from "../model/filter";
import { makeFakeSession, makeState, stubMediaQuery, TEST_ROOM } from "../testutil/fakes";
import { CONNECTOR_ACTIVE_HELP, CONNECTOR_USED_HELP, OWNER_KEY_HELP, renderBoardHeader } from "./header";
import type { HeaderActions } from "./header";
import { watchPresence } from "./online";

const ME = "BBBBBBBBBBB";

function device(over: Partial<DeviceRoom> = {}): DeviceRoom {
  return {
    roomId: TEST_ROOM,
    host: "http://localhost:8080",
    link: "http://localhost:8080/r/" + TEST_ROOM + "#k=" + "A".repeat(43) + "&t=" + "B".repeat(43),
    role: "owner",
    name: "Uni project",
    memberId: ME,
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1,
    lastOpenedAt: 2,
    ...over,
  };
}

// actionsFor builds what the board gives the header: every way is a spy. The owner key and the
// filter keep their state in the object the test gets back, so a test can change it.
function actionsFor(role: "owner" | "edit" | "view") {
  const key = { saved: false, off: false, unkept: false };
  const filter = { count: 0, sort: "manual" as CardSort };
  const page = { tokensOpen: false };
  const spies = {
    people: vi.fn(),
    labels: vi.fn(),
    archived: vi.fn(),
    activity: vi.fn(),
    tokens: vi.fn(),
    filtersOpen: vi.fn(),
    setSort: vi.fn((sort: CardSort) => {
      filter.sort = sort;
    }),
    keyOpen: vi.fn(),
    keep: vi.fn(),
    export: vi.fn(),
    move: vi.fn(),
    burn: vi.fn(),
    keyDismiss: vi.fn(() => {
      key.off = true;
    }),
  };
  const actions: HeaderActions = {
    people: spies.people,
    labels: spies.labels,
    archived: spies.archived,
    activity: role === "owner" ? spies.activity : undefined,
    tokens: role === "view" ? undefined : spies.tokens,
    tokensOpen: () => page.tokensOpen,
    export: spies.export,
    keep: role === "owner" ? spies.keep : undefined,
    move: role === "owner" ? spies.move : undefined,
    burn: role === "owner" ? spies.burn : undefined,
    filters: { open: spies.filtersOpen, count: () => filter.count, sort: () => filter.sort, setSort: spies.setSort },
    ownerKey:
      role === "owner"
        ? { unkept: () => key.unkept, reminder: () => !key.saved && !key.off, saved: () => key.saved, open: spies.keyOpen, dismiss: spies.keyDismiss }
        : undefined,
  };
  return { actions, spies, key, filter, page };
}

const mounted: (() => void)[] = [];

// mount renders a header for a role. The member of this device is in the room's member list
// unless the device has no name.
function mount(
  role: "owner" | "edit" | "view",
  dev: DeviceRoom | null = device({ role }),
  o: { info?: unknown; actions?: (a: HeaderActions) => HeaderActions; member?: boolean } = {},
) {
  const root = document.createElement("div");
  document.body.append(root);
  const state = makeState();
  state.members = {};
  if (dev !== null && dev.memberName !== "" && o.member !== false) state.members[ME] = { name: dev.memberName, kind: "human" };
  const session = makeFakeSession(state, role);
  if (o.info !== undefined) (session as unknown as { info: unknown }).info = o.info;
  if (dev !== null && role !== "view") session.setMemberId(ME);
  const navigate = vi.fn();
  const presence = watchPresence(session, { now: () => Date.now() });
  const a = actionsFor(role);
  const actions = o.actions === undefined ? a.actions : o.actions(a.actions);
  const header = renderBoardHeader(session, { navigate, device: dev, presence, actions });
  root.append(header.el);
  mounted.push(() => {
    header.destroy();
    presence.destroy();
  });
  return { root, session, state, navigate, header, presence, ...a };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function q<T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (el === null) throw new Error(`no ${selector}`);
  return el;
}

// The Room menu, as the page shows it.
function menuLabels(): string[] {
  return Array.from(document.querySelectorAll(".menu .menu-item .menu-label")).map((el) => el.textContent ?? "");
}
function menuItem(cls: string): HTMLButtonElement {
  return q<HTMLButtonElement>(document, `.menu .${cls}`);
}
function meta(cls: string): string | null {
  return document.querySelector(`.menu .${cls} .menu-meta`)?.textContent ?? null;
}

// openRename opens the rename dialog the way an owner does: Room, then "Rename room".
function openRename(root: HTMLElement): void {
  q(root, ".room-menu-button").click();
  menuItem("menu-rename").click();
}

function cleanup(): void {
  // Close a possibly still-open dialog so the module-level openCount resets.
  (document.querySelector(".dialog-cancel") as HTMLElement | null)?.click();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); // an open menu
  for (const stop of mounted.splice(0)) stop();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

describe("renderBoardHeader", () => {
  afterEach(cleanup);

  it("lays out the bar: Rooms, the name, the role and the key chip; then status, people, Share and Room (P2-FIX-39)", () => {
    const { root, header } = mount("owner");
    expect(Array.from(q(root, ".board-header-left").children).map((el) => el.classList[0])).toEqual([
      "all-rooms-button",
      "header-divider",
      "board-name",
      "role-badge",
      "key-chip",
    ]);
    expect(Array.from(q(root, ".board-header-right").children).map((el) => el.classList[0])).toEqual([
      "header-save",
      "header-status",
      "people-stack",
      "share-button",
      "room-menu-button",
      "header-menu-button",
    ]);
    // The row of the column tabs is the bar's last part; the board fills it on a phone.
    expect(root.querySelector(".board-header")?.lastElementChild).toBe(header.tabsSlot);
    expect(header.tabsSlot.classList.contains("header-tabs")).toBe(true);
    expect(header.tabsSlot.childElementCount).toBe(0);
    // Share is a word with an icon, for every role.
    for (const role of ["owner", "edit", "view"] as const) {
      const share = q(mount(role).root, ".share-button");
      expect(share.textContent).toBe("Share");
      expect(share.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("the save status has its own slot, first in the right group (P2-FIX-34)", () => {
    const { root, header } = mount("owner");
    expect(header.saveSlot.classList.contains("header-save")).toBe(true);
    expect(q(root, ".board-header-right").firstElementChild).toBe(header.saveSlot);
    // The slot is empty until the board puts its save status there, and it is no live region itself.
    expect(header.saveSlot.childElementCount).toBe(0);
    expect(header.saveSlot.getAttribute("role")).toBeNull();
    // Without a name the slot is still first.
    const anonymous = mount("view", null);
    expect(q(anonymous.root, ".board-header-right").firstElementChild).toBe(anonymous.header.saveSlot);
  });

  it("shows the room name and the role badge; the menu's head line says who you are", () => {
    const m = mount("owner");
    expect(q(m.root, ".board-name").textContent).toBe("Uni project");
    // The truncated name keeps its full text.
    expect(q(m.root, ".board-name").getAttribute("title")).toBe("Uni project");
    expect(q(m.root, ".role-badge").textContent).toBe("Owner");
    // "You: Ana" left the bar (P2-FIX-39): the name is the first line of the Room menu.
    expect(m.root.querySelector(".you-line")).toBeNull();
    q(m.root, ".room-menu-button").click();
    const head = q(document, ".menu .menu-head");
    expect(head.querySelector(".menu-head-name")?.textContent).toBe("Ana");
    expect(head.querySelector(".menu-head-you")?.textContent).toBe("You");
    expect(head.querySelector(".avatar")).not.toBeNull();
    // The head line is no item: nothing to press, and the desktop menu has no second role badge.
    expect(head.querySelector("button")).toBeNull();
    expect(head.querySelector(".role-badge")).toBeNull();
    cleanup();

    const edit = mount("edit", device({ role: "edit", memberName: "" }));
    expect(q(edit.root, ".role-badge").textContent).toBe("Can edit");
    q(edit.root, ".room-menu-button").click();
    expect(q(document, ".menu-head-name").textContent).toBe("You");
    expect(document.querySelector(".menu-head .avatar")).toBeNull();
    cleanup();

    const view = mount("view", device({ role: "view", memberName: "" }));
    expect(q(view.root, ".role-badge").textContent).toBe("View only");
    expect(q(view.root, ".role-badge").getAttribute("aria-label")).toBe("You have a view-only link");
    expect(q(view.root, ".role-badge").getAttribute("role")).toBe("img");
    // A view link has no name: it reads as "Viewer", as in the list of who is online (OQ-02).
    q(view.root, ".room-menu-button").click();
    expect(q(document, ".menu-head-name").textContent).toBe("Viewer");
    expect(document.querySelector(".menu-head-you")).toBeNull();
  });

  it("the name of the device record is the head line until the room's own member list has it", () => {
    const m = mount("edit", device({ role: "edit", memberName: "Ana" }), { member: false });
    expect(Object.keys(m.state.members)).toEqual([]);
    q(m.root, ".room-menu-button").click();
    expect(q(document, ".menu-head-name").textContent).toBe("Ana");
    expect(q(document, ".menu-head-you").textContent).toBe("You");
  });

  it("“Rooms” carries the arrow and the brand mark and navigates to /", () => {
    const m = mount("owner");
    const allRooms = q<HTMLButtonElement>(m.root, ".all-rooms-button");
    expect(allRooms.querySelector("svg.brand-mark")).not.toBeNull();
    // The word sits in its own element, after the arrow and the mark: a phone shows the arrow
    // alone and the word stays the button's accessible name (P2-FIX-24).
    expect(Array.from(allRooms.children).map((el) => el.classList.item(el.classList.length - 1))).toEqual([
      "header-icon",
      "brand-mark",
      "all-rooms-text",
    ]);
    expect(q(allRooms, ".all-rooms-text").textContent).toBe("Rooms");
    expect(allRooms.textContent).toBe("Rooms");
    expect(allRooms.getAttribute("aria-label")).toBeNull(); // the word names the button
    allRooms.click();
    expect(m.navigate).toHaveBeenCalledWith("/");
  });

  it("update changes only the heading text", () => {
    const m = mount("owner");
    const state = makeState();
    state.name = "Renamed board";
    m.header.update(state);
    expect(m.root.querySelector(".board-name")?.textContent).toBe("Renamed board");
    expect(m.root.querySelector(".board-name")?.getAttribute("title")).toBe("Renamed board");
    const empty = makeState();
    empty.name = "";
    m.header.update(empty);
    expect(m.root.querySelector(".board-name")?.textContent).toBe("Unnamed room");
  });

  it("rename: empty and 101 code points show the dialog errors; unchanged sends nothing", async () => {
    const m = mount("owner");
    openRename(m.root);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#rename-input");
    const confirm = document.querySelector(".dialog-confirm") as HTMLElement;
    const err = document.querySelector(".dialog-error") as HTMLElement;
    expect(input).not.toBeNull();
    // The dialog renames the room, and says so (P2-FIX-37).
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Rename room");
    expect(document.querySelector(".dialog-label")?.textContent).toBe("Room name");
    expect(input?.getAttribute("aria-label")).toBe("Room name");
    expect(input?.value).toBe("Uni project");

    input!.value = "   ";
    confirm.click();
    await flush();
    expect(err.textContent).toBe("Enter a name.");
    expect(m.session.send).not.toHaveBeenCalled();

    input!.value = "x".repeat(101);
    confirm.click();
    await flush();
    expect(err.textContent).toBe("Use at most 100 characters.");
    expect(m.session.send).not.toHaveBeenCalled();

    input!.value = "Uni project"; // unchanged → nothing sent, dialog closes
    confirm.click();
    await flush();
    expect(m.session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")).toBeNull();
  });

  it("rename: a valid trimmed name is sent as room.renamed", async () => {
    const m = mount("owner");
    openRename(m.root);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#rename-input");
    input!.value = "  Alpha 2  ";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(m.session.send).toHaveBeenCalledWith("room.renamed", { name: "Alpha 2" });
    expect(document.querySelector(".dialog")).toBeNull();
  });

  it("rename: a refused send shows the message in the dialog's error line and keeps it open", async () => {
    const m = mount("owner");
    (m.session.send as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, code: "read_only", message: "Only the owner can rename." });
    openRename(m.root);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#rename-input");
    input!.value = "Alpha 2";
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    const err = document.querySelector(".dialog-error") as HTMLElement;
    expect(err.textContent).toBe("Only the owner can rename.");
    expect(document.querySelector(".dialog")).not.toBeNull(); // stays open
  });
});

describe("the Room menu (P2-FIX-39)", () => {
  afterEach(cleanup);

  it("holds every way the old header had, per role", () => {
    const owner = mount("owner");
    const button = q<HTMLButtonElement>(owner.root, ".room-menu-button");
    expect(button.textContent).toBe("Room");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.click();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const menu = q(document, ".menu");
    // A screen reader hears the menu's name.
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.getAttribute("aria-label")).toBe("Room");
    expect(menu.classList.contains("room-menu")).toBe(true);
    expect(menu.classList.contains("menu-sheet")).toBe(false);
    // Filters and Sort are in the filter row on the desktop layout, not here.
    expect(menuLabels()).toEqual(["People", "Labels", "Archived", "Activity", "AI connections", "Rename room", "Save owner key", "Keep this room…", "Export…", "Move to a fresh room…", "Burn room…"]);
    // One line before the owner's own items, and one before the two that end the room.
    const lines = Array.from(menu.querySelectorAll(".menu-separator"));
    expect(lines.map((el) => el.nextElementSibling?.className)).toEqual(["menu-item menu-rename", "menu-item menu-move"]);
    expect(lines[0]?.getAttribute("role")).toBe("separator");
    // Every item has an icon that a screen reader skips.
    for (const item of Array.from(menu.querySelectorAll(".menu-item"))) {
      expect(item.querySelector("svg.menu-icon")?.getAttribute("aria-hidden")).toBe("true");
      expect(item.getAttribute("role")).toBe("menuitem");
    }
    cleanup();

    const edit = mount("edit");
    q(edit.root, ".room-menu-button").click();
    expect(menuLabels()).toEqual(["People", "Labels", "Archived", "AI connections", "Export…"]);
    // The export is about the whole room too, so the line stands before it.
    expect(Array.from(document.querySelectorAll(".menu .menu-separator")).map((el) => el.nextElementSibling?.classList.contains("menu-export"))).toEqual([true]);
    cleanup();

    const view = mount("view");
    q(view.root, ".room-menu-button").click();
    expect(menuLabels()).toEqual(["People", "Labels", "Archived", "Export…"]);
  });

  it("each item calls its action once and closes the menu", () => {
    const m = mount("owner");
    const button = q<HTMLButtonElement>(m.root, ".room-menu-button");
    const cases: [string, ReturnType<typeof vi.fn>][] = [
      ["menu-people", m.spies.people],
      ["menu-labels", m.spies.labels],
      ["menu-archived", m.spies.archived],
      ["menu-activity", m.spies.activity],
      ["menu-tokens", m.spies.tokens],
      ["menu-owner-key", m.spies.keyOpen],
      ["menu-keep", m.spies.keep],
      ["menu-export", m.spies.export],
      ["menu-move", m.spies.move],
      ["menu-burn", m.spies.burn],
    ];
    for (const [cls, spy] of cases) {
      button.click();
      menuItem(cls).click();
      expect(spy, cls).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".menu"), cls).toBeNull();
      expect(button.getAttribute("aria-expanded")).toBe("false");
    }
    for (const [, spy] of cases) expect(spy).toHaveBeenCalledTimes(1);
  });

  it("works with the arrow keys, Home, End and Escape", () => {
    const m = mount("owner");
    const button = q<HTMLButtonElement>(m.root, ".room-menu-button");
    button.focus();
    button.click();
    const key = (k: string): void => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    };
    // The first item has the focus when the menu opens.
    expect(document.activeElement).toBe(menuItem("menu-people"));
    key("ArrowDown");
    expect(document.activeElement).toBe(menuItem("menu-labels"));
    key("ArrowUp");
    key("ArrowUp"); // from the first item to the last
    expect(document.activeElement).toBe(menuItem("menu-burn"));
    key("Home");
    expect(document.activeElement).toBe(menuItem("menu-people"));
    key("End");
    expect(document.activeElement).toBe(menuItem("menu-burn"));
    key("Escape");
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(m.spies.keyOpen).not.toHaveBeenCalled();
  });

  it("counts the members, the labels, the archived cards and the connected agents", () => {
    const m = mount("owner");
    m.state.members["CCCCCCCCCCC"] = { name: "Claude", kind: "agent" };
    m.state.members["DDDDDDDDDDD"] = { name: "Old bot", kind: "agent" };
    m.session.revokedIds.add("DDDDDDDDDDD");
    m.state.labels = { lbl00000001: { name: "bug", color: "red" }, lbl00000002: { name: "ui", color: "blue" } };
    const card = Object.values(m.state.cards)[0];
    if (card === undefined) throw new Error("the fixture has no card");
    card.archived = true;
    q(m.root, ".room-menu-button").click();
    expect(meta("menu-people")).toBe("3"); // Ana and both agents: a revoked agent stays a member
    expect(document.querySelector(".menu .menu-people .dot-live")).toBeNull();
    expect(meta("menu-labels")).toBe("2");
    expect(meta("menu-archived")).toBe("1");
    expect(meta("menu-activity")).toBeNull();
    // An agent whose token was revoked is not connected.
    expect(meta("menu-tokens")).toBe("1 agent connected");
    expect(document.querySelector(".menu .menu-tokens .dot-live")?.getAttribute("aria-hidden")).toBe("true");
    cleanup();

    // No agent: the item says what the page is for.
    const none = mount("edit");
    q(none.root, ".room-menu-button").click();
    expect(meta("menu-tokens")).toBe("API tokens");
    expect(document.querySelector(".menu .menu-tokens .dot-live")).toBeNull();
  });

  it("“AI connections” is marked as the open page while the API tokens page is on screen", () => {
    const m = mount("edit");
    const button = q<HTMLButtonElement>(m.root, ".room-menu-button");
    button.click();
    expect(menuItem("menu-tokens").hasAttribute("aria-current")).toBe(false);
    menuItem("menu-tokens").click();
    m.page.tokensOpen = true;
    button.click();
    expect(menuItem("menu-tokens").getAttribute("aria-current")).toBe("page");
    expect(menuItem("menu-people").hasAttribute("aria-current")).toBe(false);
  });

  it("menuButton is the Room button on the desktop layout and the three-line button on a phone", () => {
    const setPhone = stubMediaQuery(false);
    const { root, header } = mount("owner");
    const room = q<HTMLButtonElement>(root, ".room-menu-button");
    const phone = q<HTMLButtonElement>(root, ".header-menu-button");
    expect(room.hidden).toBe(false);
    expect(phone.hidden).toBe(true);
    expect(header.menuButton()).toBe(room);
    expect(header.el.classList.contains("is-phone")).toBe(false);

    room.focus();
    setPhone(true);
    header.relayout();
    expect(document.activeElement).toBe(phone); // the focus follows the button (P2-FIX-53)
    expect(room.hidden).toBe(true);
    expect(phone.hidden).toBe(false);
    expect(header.menuButton()).toBe(phone);
    expect(header.el.classList.contains("is-phone")).toBe(true);

    phone.blur();
    setPhone(false);
    header.relayout();
    expect(header.menuButton()).toBe(room);
    expect(document.activeElement).toBe(document.body); // a layout change alone takes no focus
  });
});

describe("the owner-key chip (FR-ROOM-03, OQ-34)", () => {
  afterEach(cleanup);

  it("an owner without a saved key sees “Key not saved” with its meaning; it opens the owner key", () => {
    const m = mount("owner");
    const chip = q(m.root, ".key-chip");
    expect(chip.hidden).toBe(false);
    const open = q<HTMLButtonElement>(chip, ".key-chip-open");
    expect(open.textContent).toBe(`Key not saved. ${OWNER_KEY_HELP}`);
    expect(open.querySelector(".sr-only")?.textContent).toBe(`. ${OWNER_KEY_HELP}`);
    expect(open.title).toBe(OWNER_KEY_HELP);
    expect(open.querySelector(".dot-ember")?.getAttribute("aria-hidden")).toBe("true");
    // A room that this browser does not keep is not "only in this browser".
    m.key.unkept = true;
    m.header.refresh();
    expect(open.title).toBe("This browser does not keep this room. Save the owner key now, or you can lose the room.");
    expect(open.querySelector(".sr-only")?.textContent).toBe(`. ${open.title}`);
    // Nothing here is a live region: the chip is redrawn with the board (CONVENTIONS, Gotchas).
    expect(chip.querySelector("[role]")).toBeNull();
    open.click();
    expect(m.spies.keyOpen).toHaveBeenCalledTimes(1);
    expect(m.spies.keyDismiss).not.toHaveBeenCalled();
  });

  it("the × hides the chip, tells the board and moves the focus to the Room button; the menu still says “Not saved”", () => {
    const m = mount("owner");
    const dismiss = q<HTMLButtonElement>(m.root, ".key-chip-dismiss");
    expect(dismiss.getAttribute("aria-label")).toBe("Hide this reminder on this device");
    expect(dismiss.type).toBe("button");
    dismiss.focus();
    dismiss.click();
    expect(m.spies.keyDismiss).toHaveBeenCalledTimes(1);
    expect(m.spies.keyOpen).not.toHaveBeenCalled();
    // The board calls refresh after it stored the choice.
    m.header.refresh();
    expect(q(m.root, ".key-chip").hidden).toBe(true);
    const room = q<HTMLButtonElement>(m.root, ".room-menu-button");
    expect(document.activeElement).toBe(room);

    // The key is still not saved: the menu item says so, with the ember dot.
    room.click();
    expect(meta("menu-owner-key")).toBe("Not saved");
    expect(document.querySelector(".menu .menu-owner-key .dot-ember")?.getAttribute("aria-hidden")).toBe("true");
    // The desktop menu has no "Not now": the × of the chip was that.
    expect(document.querySelector(".menu .menu-side")).toBeNull();
  });

  it("a saved key: no chip, and “Save owner key” stays in the menu without a note", () => {
    const m = mount("owner");
    m.key.saved = true;
    m.header.refresh();
    expect(q(m.root, ".key-chip").hidden).toBe(true);
    q(m.root, ".room-menu-button").click();
    expect(menuLabels()).toContain("Save owner key");
    expect(meta("menu-owner-key")).toBeNull();
    expect(document.querySelector(".menu .menu-owner-key .dot-ember")).toBeNull();
  });

  it("an edit link and a view link have no chip and no owner-key item", () => {
    for (const role of ["edit", "view"] as const) {
      const m = mount(role);
      expect(m.root.querySelector(".key-chip")).toBeNull();
      q(m.root, ".room-menu-button").click();
      expect(menuLabels()).not.toContain("Save owner key");
      expect(menuLabels()).not.toContain("Rename room");
      cleanup();
    }
  });

  it("an owner whose board gives no owner-key actions gets no chip and no item", () => {
    const m = mount("owner", device(), { actions: (a) => ({ ...a, ownerKey: undefined }) });
    expect(m.root.querySelector(".key-chip")).toBeNull();
    q(m.root, ".room-menu-button").click();
    expect(menuLabels()).toEqual(["People", "Labels", "Archived", "Activity", "AI connections", "Rename room", "Keep this room…", "Export…", "Move to a fresh room…", "Burn room…"]);
  });
});

describe("the phone's menu sheet (P2-19b, P2-FIX-39)", () => {
  afterEach(cleanup);

  it("the three-line button opens the Room menu as a sheet, with Filters and Sort and the role in its head", () => {
    stubMediaQuery(true);
    const m = mount("owner");
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    button.click();
    const menu = q(document, ".menu");
    expect(menu.classList.contains("menu-sheet")).toBe(true);
    expect(menu.getAttribute("aria-label")).toBe("Room");
    expect(document.querySelector(".menu-scrim")).not.toBeNull();
    expect(menuLabels()).toEqual([
      "People",
      "Labels",
      "Archived",
      "Activity",
      "AI connections",
      "Filters",
      "Sort",
      "Rename room",
      "Save owner key",
      "Keep this room…",
      "Export…",
      "Move to a fresh room…",
      "Burn room…",
    ]);
    // Three lines: before Filters, before the owner's own items and before the two that end the room.
    expect(Array.from(menu.querySelectorAll(".menu-separator")).map((el) => el.nextElementSibling?.className)).toEqual([
      "menu-item menu-filters",
      "menu-item menu-rename",
      "menu-item menu-move",
    ]);
    // The bar of a phone has no room for the role badge: the head line carries it.
    expect(q(menu, ".menu-head .role-badge").textContent).toBe("Owner");
    expect(q(menu, ".menu-head-name").textContent).toBe("Ana");
    // A press on the dimmed page closes the sheet and gives the focus back.
    q(document, ".menu-scrim").click();
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelector(".menu-scrim")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("People says how many are online, because the bar has no avatar stack", () => {
    stubMediaQuery(true);
    const m = mount("owner");
    m.state.members["CCCCCCCCCCC"] = { name: "Bo", kind: "human" };
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    button.click();
    expect(meta("menu-people")).toBe("1 online");
    expect(document.querySelector(".menu .menu-people .dot-live")).not.toBeNull();
    q(document, ".menu-scrim").click();

    // The stream is offline: who is online is not known, so the item says only the count.
    (m.session as unknown as { status: string }).status = "offline";
    button.click();
    expect(meta("menu-people")).toBe("2");
    expect(document.querySelector(".menu .menu-people .dot-live")).toBeNull();
  });

  it("a viewer who is online counts too, as in the People panel (P3-FIX-11)", async () => {
    vi.useFakeTimers();
    stubMediaQuery(true);
    const m = mount("owner");
    m.session.readPresence = async () => ({ v: 1, memberId: "VVVVVVVVVVV", name: "", at: Date.now() });
    m.session.notify({ kind: "presence", actor: "link:view", blob: "x" });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.presence.people()).toHaveLength(2);
    q(m.root, ".header-menu-button").click();
    expect(meta("menu-people")).toBe("2 online");
  });

  it("Filters says how many are on and opens the filter sheet", () => {
    stubMediaQuery(true);
    const m = mount("edit");
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    button.click();
    expect(meta("menu-filters")).toBe("None");
    menuItem("menu-filters").click();
    expect(m.spies.filtersOpen).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".menu")).toBeNull();

    m.filter.count = 2;
    button.click();
    expect(meta("menu-filters")).toBe("2 on");
  });

  it("Sort names the order and opens a second sheet of three choices; one of them is set", () => {
    stubMediaQuery(true);
    const m = mount("edit");
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    button.click();
    expect(meta("menu-sort")).toBe("Manual order");
    menuItem("menu-sort").click();

    const sheet = q(document, ".menu");
    expect(sheet.getAttribute("aria-label")).toBe("Sort cards");
    expect(sheet.classList.contains("menu-sheet")).toBe(true);
    const options = Array.from(sheet.querySelectorAll<HTMLButtonElement>(".menu-item"));
    expect(options.map((b) => b.textContent)).toEqual(["Manual order", "Priority", "Due date"]);
    expect(q(sheet, ".menu-head").textContent).toBe("Sort cards"); // a visible title (P2-FIX-53)
    expect(options.map((b) => b.getAttribute("role"))).toEqual(["menuitemradio", "menuitemradio", "menuitemradio"]);
    expect(options.map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    (options[2] as HTMLButtonElement).click();
    expect(m.spies.setSort).toHaveBeenCalledWith("due");
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    // The menu names the new order.
    button.click();
    expect(meta("menu-sort")).toBe("Due date");
  });

  it("a header without filter actions has no Filters and no Sort", () => {
    stubMediaQuery(true);
    const m = mount("view", null, { actions: (a) => ({ people: a.people, labels: a.labels, archived: a.archived, export: a.export }) });
    q(m.root, ".header-menu-button").click();
    expect(menuLabels()).toEqual(["People", "Labels", "Archived", "Export…"]);
    expect(q(document, ".menu-head .role-badge").textContent).toBe("View only");
  });

  it("the dot on the button and its name follow the owner-key reminder; “Not now” in the sheet ends it (OQ-34)", () => {
    stubMediaQuery(true);
    const m = mount("owner");
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    const dot = q(button, ".header-menu-dot");
    expect(dot.hidden).toBe(false);
    expect(dot.getAttribute("aria-hidden")).toBe("true");
    // The dot alone says nothing to a screen reader: the name says it.
    expect(button.getAttribute("aria-label")).toBe("Menu. Owner key not saved.");

    button.click();
    expect(meta("menu-owner-key")).toBe("Not saved");
    const side = menuItem("menu-owner-key-dismiss");
    expect(side.textContent).toBe("Not now");
    expect(side.getAttribute("role")).toBe("menuitem");
    // The two buttons stand in one row that is no item itself.
    expect(side.parentElement?.getAttribute("role")).toBe("none");
    expect(side.parentElement?.firstElementChild).toBe(menuItem("menu-owner-key"));
    side.click();
    expect(m.spies.keyDismiss).toHaveBeenCalledTimes(1);
    expect(m.spies.keyOpen).not.toHaveBeenCalled();
    expect(document.querySelector(".menu")).toBeNull();

    m.header.refresh();
    expect(dot.hidden).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Menu");
    // The item stays and still says "Not saved"; "Not now" is gone for good.
    button.click();
    expect(meta("menu-owner-key")).toBe("Not saved");
    expect(document.querySelector(".menu .menu-owner-key-dismiss")).toBeNull();
    menuItem("menu-owner-key").click();
    expect(m.spies.keyOpen).toHaveBeenCalledTimes(1);
  });

  it("an edit link has a plain “Menu” button without a dot", () => {
    stubMediaQuery(true);
    const m = mount("edit");
    const button = q<HTMLButtonElement>(m.root, ".header-menu-button");
    expect(button.getAttribute("aria-label")).toBe("Menu");
    expect(q(button, ".header-menu-dot").hidden).toBe(true);
  });
});

describe("the header's avatar stack (FR-LINK-06)", () => {
  afterEach(cleanup);

  it("stands before Share, names who is online and opens the People panel", () => {
    const m = mount("owner");
    const stack = q<HTMLButtonElement>(m.root, ".people-stack-button");
    expect(stack.querySelector(".sr-only")?.textContent).toBe("People: 1 member, 1 online: Ana (you)");
    expect(stack.closest(".people-stack")?.nextElementSibling?.classList.contains("share-button")).toBe(true);
    stack.click();
    expect(m.spies.people).toHaveBeenCalledTimes(1);
  });

  it("destroy ends the stack's subscription too", () => {
    const m = mount("owner");
    m.header.destroy();
    m.state.members["CCCCCCCCCCC"] = { name: "Bo", kind: "human" };
    m.session.notify({ kind: "state" });
    expect(q(m.root, ".people-stack-button > .sr-only").textContent).toBe("People: 1 member, 1 online: Ana (you)");
  });
});

describe("the AI connector state (P3-02)", () => {
  afterEach(cleanup);

  // The session's room info with the AI connector fields (FR-TOKEN-05, OQ-09).
  function mountWithConnector(active: boolean, since: number | null) {
    const m = mount("edit", device({ role: "edit" }), { info: { role: "edit", webConnectorActive: active, webConnectorSince: since } });
    const setInfo = (a: boolean, s: number | null): void => {
      (m.session as unknown as { info: unknown }).info = { role: "edit", webConnectorActive: a, webConnectorSince: s };
    };
    return { ...m, setInfo };
  }
  const SINCE = new Date(2026, 11, 3, 12).getTime(); // local noon, so every time zone says 3 Dec

  it("AI connector: nothing while the room never had a web connector token (P3-02)", () => {
    const { root } = mountWithConnector(false, null);
    const slot = root.querySelector(".connector-status") as HTMLElement;
    expect(slot.childElementCount).toBe(0);
    expect(slot.textContent).toBe("");
    expect(root.querySelector(".badge")).toBeNull();
    // A room info of an older server has neither field: also nothing.
    const old = mount("edit");
    expect(old.root.querySelector(".badge")).toBeNull();
  });

  it("AI connector: the badge while a web connector token is active, with its meaning (P3-02)", () => {
    const { root } = mountWithConnector(true, SINCE);
    const badge = root.querySelector(".badge-ai") as HTMLElement;
    // The live dot is a picture; the words are the ones the PRD names (FR-TOKEN-05).
    expect(badge.firstElementChild?.classList.contains("dot-live")).toBe(true);
    expect(badge.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(badge.textContent).toBe(`AI connector active. ${CONNECTOR_ACTIVE_HELP}`);
    expect(badge.getAttribute("title")).toBe(CONNECTOR_ACTIVE_HELP);
    expect(badge.querySelector(".sr-only")?.textContent).toBe(`. ${CONNECTOR_ACTIVE_HELP}`);
    expect(root.querySelector(".badge-ai-used")).toBeNull();
    // The state is the first thing in the status slot and holds no button.
    expect(root.querySelector(".header-status")?.firstElementChild?.classList.contains("connector-status")).toBe(true);
    expect(root.querySelector(".connector-status button")).toBeNull();
  });

  it("AI connector: a room message turns the badge on, and off into the lasting note with its date (P3-02)", () => {
    const { root, session, setInfo } = mountWithConnector(false, null);
    setInfo(true, SINCE);
    session.notify({ kind: "room" });
    expect(root.querySelector(".badge-ai")?.textContent).toBe(`AI connector active. ${CONNECTOR_ACTIVE_HELP}`);
    setInfo(false, SINCE);
    session.notify({ kind: "room" });
    expect(root.querySelector(".badge-ai")).toBeNull();
    const note = root.querySelector(".badge-ai-used") as HTMLElement;
    expect(note.firstChild?.textContent).toBe("AI connector was used since 3 Dec 2026");
    expect(note.getAttribute("title")).toBe(CONNECTOR_USED_HELP);
    // The note has no live dot and cannot be dismissed (OQ-09): it has no button.
    expect(note.querySelector(".dot-live")).toBeNull();
    expect(root.querySelector(".connector-status button")).toBeNull();
  });

  it("the owner has “Move to a fresh room…” beside the lasting note, and only there", () => {
    const info = (active: boolean, since: number | null) => ({ info: { role: "owner", webConnectorActive: active, webConnectorSince: since } });
    const { root, session, spies } = mount("owner", device({ role: "owner" }), info(false, null));
    const move = q<HTMLButtonElement>(root, ".note-move");
    expect(move.hidden).toBe(true);
    Object.assign(session, info(true, SINCE));
    session.notify({ kind: "room" });
    expect(move.hidden).toBe(true);
    Object.assign(session, info(false, SINCE));
    session.notify({ kind: "room" });
    expect(move.hidden).toBe(false);
    expect(move.textContent).toBe("Move to a fresh room…");
    expect(root.querySelector(".connector-status")?.nextElementSibling).toBe(move); // the live region does not read it out
    move.click();
    expect(spies.move).toHaveBeenCalledTimes(1);
    expect(mountWithConnector(false, SINCE).root.querySelector(".note-move")).toBeNull(); // an edit link
  });

  it("AI connector: the element is written only when the state changes, so it is spoken once (P3-02)", () => {
    const { root, session, setInfo } = mountWithConnector(true, SINCE);
    const slot = root.querySelector(".connector-status") as HTMLElement;
    expect(slot.getAttribute("role")).toBe("status");
    const badge = slot.firstElementChild;
    // A room message that changes only the timer, and a board change, leave the same node.
    session.notify({ kind: "room" });
    session.notify({ kind: "state" });
    expect(root.querySelector(".connector-status")).toBe(slot);
    expect(slot.firstElementChild).toBe(badge);
    // A board change alone never reads the room info again.
    setInfo(false, SINCE);
    session.notify({ kind: "state" });
    expect(slot.firstElementChild).toBe(badge);
  });

  it("destroy ends the header's subscription: a later room message changes nothing (P3-02)", () => {
    const { root, session, setInfo, header } = mountWithConnector(false, null);
    header.destroy();
    setInfo(true, SINCE);
    session.notify({ kind: "room" });
    expect(root.querySelector(".badge")).toBeNull();
  });
});
