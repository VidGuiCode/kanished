// The board view: renderBoard renders an open session (the opening itself — link parsing, record
// on this device, stream start — lives in views/room.ts). The board re-renders on every session
// state event (own changes are optimistic, remote ones arrive on the SSE stream); the save status,
// inline-form drafts, focus and scroll positions are kept across re-renders, and an offline banner
// disables editing while the connection is down (FR-SYNC-03).
import { listen } from "../listen";
import { columnOf } from "../model/records";
import { checkCanCreate } from "../model/limits";
import { errorCode, messageFor } from "../api/messages";
import { ApiClient } from "../api/client";
import { newColumnId, paperOf } from "../model/paper";
import { boardKept, watchMyBoards } from "../device/my-boards";
import { getRoom, updateRoom } from "../device/rooms";
import { navigate } from "../router";
import { canEdit, RoomSession } from "../room/session";
import { MAX_COLUMN_TITLE, T_COLUMN_CREATED } from "../model/types";
import { columnIdOf, columnsOf } from "../ui/board-dom";
import { clear, h, textButton } from "../ui/dom";
import { captureFocus, focusKeySelector, focusOr, nothingFocused, rebuilding, restoreFocus } from "../ui/focus-keep";
import { onEnter, onEscape } from "../ui/keys";
import { askDialog, closeAllDialogs, confirmDialog, promptDialog } from "../ui/dialog";
import { closeMenu, menuHead, moreButton } from "../ui/menu";
import { closeToast, showToast } from "../ui/toast";
import { raiseDrawer } from "../ui/drawer";
import { closeAllPanels, topPanel } from "../ui/panels";
import { afterPress } from "../ui/press";
import { PRESS, renderHold } from "../ui/render-hold";
import { say } from "../ui/form";
import { inlineError, offlineBannerLines, renderOfflineBanner, renderSyncBanner, SYNC_BANNER_TEXT } from "../ui/states";
import { renderRoomClosed } from "./room-closed";
import { checkText } from "../ui/text";
import { closeForm, closeStaleColumnMenu, formError, openColumnMenu, renderColumn } from "./column";
import type { ColumnCtx } from "./column";
import { enableDrag } from "../ui/drag";
import { captureBoard, celebrate, playBoard, prefersReducedMotion } from "../ui/motion";
import type { DroppedCard } from "../ui/motion";
import { T_CARD_MOVED, T_COLUMN_MOVED } from "../model/types";
import { visibleCards } from "../model/derived";
import { isFilterActive, loadFilterState, saveFilterState } from "../model/filter";
import type { CardFilter, CardSort } from "../model/filter";
import { cardsWithout, endOfColumn, keyboardMoveTarget, positionOf, positionToAfter, samePlace } from "../model/moves";
import type { MovePosition } from "../model/moves";
import { announce, announceAlert } from "../ui/announce";
import { renderFilterBar } from "./filter-bar";
import { ADD_PAGE, renderColumnTabs } from "./column-tabs";
import type { ColumnTabs } from "./column-tabs";
import { isPhoneLayout, onLayoutChange } from "../ui/media";
import { renderBoardHeader } from "./header";
import { watchPresence } from "./online";
import type { Presence } from "./online";
import { renderMembersPanel } from "./members";
import { renderLabelManager } from "./labels";
import { renderArchivedPanel } from "./archived";
import { renderActivityPanel } from "./activity";
import { openCardPanel } from "./card-panel";
import { unsavedDates } from "./card/dates";
import { draftFields } from "./card/drafts";
import { onPanelClose } from "./card/panel-host";
import { cardDrafts, changeTexts, placeBack, renderUnsavedTexts, takeLostDrafts } from "./unsaved-text";
import type { UnsavedText } from "./unsaved-text";
import { confirmColumnLimit, saysOtherColumn } from "./column-limit";
import { localToday } from "../model/dates";
import { NOT_KEPT, openKeyOf, shouldShowOwnerKeyReminder } from "./owner-key";
import { memoryAddress } from "./page-address";
import type { PageAddress } from "./page-address";
import { renderTokensView } from "./tokens";
import type { TokensView } from "./tokens";
import type { Change } from "../room/change";

type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; err: unknown; retry: () => void }
  | { kind: "notApplied" }
  | { kind: "info"; text: string };

type Direction = "up" | "down" | "left" | "right";
const ARROW_KEYS: Record<string, Direction | undefined> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

const NOT_APPLIED = "This change could not be applied.";

// How long a step out of the room waits for changes that are on their way before it asks.
const LEAVE_FLUSH_MS = 1000;

// FORM_NAMES are the inline forms of the board that hold typed text, by the start of their key.
const FORM_NAMES: Record<string, string> = { addcard: "New card", rename: "Column name", "add-column": "New column" };

// TEXT_PLACES say where the typed text of a refused change is now, or the text that an own change replaced.
const TEXT_PLACES = {
  field: "Your text is back in its field.",
  above: "Your text is above the columns, ready to copy.",
  replaced: "That text is above the columns, ready to copy.",
};
type TextPlace = keyof typeof TEXT_PLACES;

// LeaveGuard stands before every way out of the board inside the app: needed says whether leaving
// now would lose something, leave runs go at once or after the person agreed to lose it.
export type LeaveGuard = { needed(): boolean; leave(go: () => void): void };

// renderBoard renders the board of an open session into root and subscribes to its events.
// It returns a cleanup function (unsubscribe + drag listeners) for when the view is replaced.
// tokensApi is a testing seam for the API tokens page; the board builds its own client from the
// session's link. address names the page inside the room (the board or its API tokens page,
// P3-FIX-03): the room view gives the browser's address, and without one the page lives in memory.
// presence is who is online when the name prompt before the board followed it already.
// onClosed is called when a permanent failure replaced the board with its page. onGuard gets the
// question to ask before the browser's Back button leaves the room.
export function renderBoard(
  root: HTMLElement,
  session: RoomSession,
  o: { tokensApi?: ApiClient; address?: PageAddress; presence?: Presence; onClosed?: () => void; onGuard?: (guard: LeaveGuard) => void } = {},
): () => void {
  clear(root);
  const bannerSlot = h("div");
  const msgSlot = h("div");
  const main = h("main", { class: "board", role: "region", "aria-label": "Board", tabindex: "-1" });
  // Accessibility (P2-16): a skip link as the first focusable element, and the hidden hint the
  // picked-up card is described by. While a card is picked up, everybody sees it.
  const skipLink = h("a", { href: "#", class: "skip-link" }, "Skip to board");
  skipLink.addEventListener("click", (ev) => {
    ev.preventDefault();
    main.focus();
  });
  const pickupHint = h(
    "div",
    { id: "board-pickup-hint", class: "sr-only" },
    "Picked up. Use the arrow keys to move it, Space to drop, Escape to cancel.",
  );
  // The filter bar and the notes above the columns (P2-14).
  const filterSlot = h("div", "filter-slot");
  const noteSlot = h("div");
  // The device record of this room (P2-03), if this browser remembers it; it feeds the name in
  // the Room menu, the Share role and the owner-key reminder.
  const device = getRoom(session.roomId);
  let reminderDismissed = false;
  // unkept says that this browser cannot open the room again and its owner has not saved the key: the
  // storage refuses, or the record was removed or cleared while the board is open.
  let keySaved = device?.ownerKeySaved === true;
  const unkept = (): boolean => session.role === "owner" && !keySaved && getRoom(session.roomId) === null;
  const address = o.address ?? memoryAddress();
  // Who is online (P2-17, FR-LINK-06): one list for the header's avatar stack, the Room menu and
  // the People panel.
  const presence = o.presence ?? watchPresence(session, { now: () => Date.now() });
  // The owner key was saved (the owner-key dialog, or Share): the device remembers it and the
  // reminder goes. Storage is optional: on failure the reminder comes back on the next visit.
  const markOwnerKeySaved = (): void => {
    keySaved = true;
    if (device !== null) {
      device.ownerKeySaved = true;
      void updateRoom(session.roomId, { ownerKeySaved: true });
    }
    showKept();
  };
  // showKept shows again what follows whether this browser keeps the room and its key.
  const showKept = (): void => {
    boardHeader.refresh();
    renderBanner();
  };
  // What opened the dialog, the chip or the banner, goes when the key or the code is saved.
  const openKey = (): void => openKeyOf(session, markOwnerKeySaved, () => (nothingFocused() ? boardHeader.menuButton().focus() : undefined));
  let closeTokensPage: (() => void) | null = null;
  const boardHeader = renderBoardHeader(session, {
    navigate: (url) => guard.leave(() => navigate(url)),
    device,
    presence,
    onOwnerKeySaved: markOwnerKeySaved,
    actions: {
      people: () => openPeople(),
      labels: () => openLabelManager(),
      archived: () => openArchived(),
      // The room activity log (P2-15, FR-SYNC-05) is an owner feature.
      activity: session.role === "owner" ? () => openActivity() : undefined,
      // The API tokens page (P3-02, FR-TOKEN-01): edit and owner links only.
      tokens: session.role !== "view" ? () => showTokens(menuOpener()) : undefined,
      tokensOpen: () => closeTokensPage !== null,
      toBoard: () => tokensView?.leave(),
      filters: {
        open: () => filterBar.openSheet(boardHeader.menuButton()),
        count: () => filterBar.activeCount(),
        sort: () => filterState.sort,
        setSort: (sort) => filterBar.setSort(sort),
      },
      // The owner-key reminder (P2-04, FR-ROOM-03, OQ-34): the header shows the "Key not saved"
      // chip while the owner has neither saved the key nor dismissed the reminder. With storage
      // blocked (no record) the dismissal holds only for this page view.
      ownerKey:
        session.role === "owner"
          ? {
              unkept,
              reminder: () => (unkept() ? !reminderDismissed : !keySaved && shouldShowOwnerKeyReminder(session.role, device, reminderDismissed, boardKept(session.roomId))),
              saved: () => keySaved || boardKept(session.roomId) !== "no",
              open: openKey,
              dismiss: () => {
                if (device !== null) device.ownerKeyReminderOff = true;
                reminderDismissed = true;
                showKept();
                // Storage is optional: without it the reminder is off for this page view.
                void updateRoom(session.roomId, { ownerKeyReminderOff: true }).then((saved) => (reminderDismissed = !saved));
              },
            }
          : undefined,
    },
  });
  // The header follows a layout change before everything else on the board: what closes on the same
  // change gives the focus to the menu button of the new layout (P2-FIX-53).
  const stopHeaderLayout = onLayoutChange(boardHeader.relayout);
  // The personal code can keep the owner key too, and when this browser stops using the code the reminder
  // comes back (device/my-boards.ts).
  const stopCode = watchMyBoards(() => {
    const now = getRoom(session.roomId);
    if (device !== null && now !== null) {
      device.ownerKeySaved = keySaved ||= now.ownerKeySaved;
      device.ownerKeyReminderOff = now.ownerKeyReminderOff;
    }
    showKept();
  });
  // Site data that is cleared in the browser's settings tells no open page.
  const stopFocusWatch = listen(window, "focus", showKept);
  // menuOpener is the control a panel or a page gives the focus back to: the header control that
  // has the focus now (a menu that closes puts the focus on its button first; the avatar stack
  // opens People itself), or else the menu button of the current layout.
  const menuOpener = (): HTMLElement => {
    const active = document.activeElement;
    return active instanceof HTMLElement && boardHeader.el.contains(active) ? active : boardHeader.menuButton();
  };
  // The column switcher of the phone layout (P2-19b) is the second row of the header's bar
  // (P2-FIX-39); it stays empty on the desktop layout.
  const tabsSlot = boardHeader.tabsSlot;
  // The API tokens page (P3-02) is a view inside the room: it takes the place of the board below
  // the header, and the banners above stay, so the offline banner shows there too. It has its own
  // address inside the room (views/page-address.ts, P3-FIX-03), so the browser's Back button
  // returns to the board; the room key stays in the fragment and the session.
  const tokensSlot = h("div", "tokens-slot");
  tokensSlot.hidden = true;
  root.append(skipLink, bannerSlot, msgSlot, boardHeader.el, filterSlot, noteSlot, pickupHint, main, tokensSlot);

  // While the tokens page is open the board's own parts are hidden, not removed: the board keeps
  // following the room, so "Back to board" shows the current state at once.
  const boardParts = [skipLink, filterSlot, noteSlot, tabsSlot, main];
  let tokensView: TokensView | null = null;
  // The control that opened the page; it gets the focus back.
  let tokensOpener: HTMLElement | null = null;
  // showTokens is the user's step to the page: the address changes, and the page follows it.
  function showTokens(opener: HTMLElement | null): void {
    tokensOpener = opener;
    address.show("tokens");
  }
  function openTokensPage(): void {
    if (closeTokensPage !== null) return;
    // A card or a side panel belongs to the board: nothing of it stays open over the page.
    closeMenu();
    closeAllPanels();
    if (picked !== null) cancelPickup(false);
    for (const el of boardParts) el.hidden = true;
    tokensSlot.hidden = false;
    const api = o.tokensApi ?? new ApiClient({ secret: session.link.secret });
    // "Back to board" is a step in the address; the page closes when the address has changed.
    const view = renderTokensView(tokensSlot, session, api, () => address.show("board"), () => guard.leave(() => navigate("/my-boards")));
    tokensView = view;
    closeTokensPage = () => {
      closeTokensPage = null;
      tokensView = null;
      view();
      tokensSlot.hidden = true;
      for (const el of boardParts) el.hidden = false;
      boardHeader.refresh();
    };
    boardHeader.refresh();
  }
  // The page follows the address: a press on a button of this board, "Back to board", and the
  // browser's Back and Forward buttons all arrive here.
  const stopAddress = address.onChange((page) => {
    if (page === "tokens") {
      // A view link has no tokens page: its address is the board's.
      if (session.role === "view") address.show("board");
      else openTokensPage();
      return;
    }
    if (closeTokensPage === null) return;
    if (tokensView !== null && tokensView.holdsToken()) {
      // The browser went back while a new token is on screen. The token cannot be shown again, so
      // the page stays, its address comes back, and the page asks before it lets go.
      address.show("tokens");
      tokensView.leave();
      return;
    }
    closeTokensPage();
    // The focus goes back to the control that opened the page, or else to the Room menu, where
    // "API tokens" is. A page that was opened by its address had no opener: the board takes it.
    const opener = tokensOpener;
    tokensOpener = null;
    if (opener !== null && opener.isConnected && opener.getClientRects().length > 0) opener.focus();
    else if (opener !== null) boardHeader.menuButton().focus();
    else main.focus();
  });

  // The save status has its own slot with a fixed place (P2-FIX-34); renderStatus rewrites that
  // part only.
  // The save status (P2-FIX-28). Its first child is the one live line: "Saving…", "Saved" or a
  // refusal in plain words. Only setStatus writes it, when the status changes. Everything after it
  // (an error with its retry, the notes) is plain text that renderStatus builds again on every
  // board change: a live region that a redraw fills again is read again, so nothing rebuilt here
  // carries role="status" or role="alert".
  const saveStatusEl = h("span", "save-status");
  const saveLine = h("span", { class: "save-line", role: "status" });
  saveStatusEl.append(saveLine);
  boardHeader.saveSlot.append(saveStatusEl);

  // The side panels of the Room menu (P2-FIX-39). Each closes with the focus on the control that
  // opened it: the menu button, or the avatar stack for People. When the layout changed meanwhile
  // and hides that control, the menu button of the new layout takes it (P2-FIX-53).

  // sidePanel gives the step that opens one of them. render builds the panel; it gets what to call
  // when the panel closes and the control that has the focus back then.
  const sidePanel = (closeButton: string, render: (onClose: () => void, opener: HTMLElement, cardId?: string) => HTMLElement): ((cardId?: string) => void) => {
    let panel: HTMLElement | null = null;
    return (cardId) => {
      if (panel !== null) {
        // Opening it again brings the panel to the front: the last panel in the DOM is on top
        // (P2-FIX-05). A person cannot do it, because the header is inert under an open drawer
        // (P2-FIX-30); the branch keeps a second call from code harmless.
        raiseDrawer(panel);
        panel.querySelector<HTMLElement>(closeButton)?.focus();
        return;
      }
      const opener = menuOpener();
      panel = render(() => {
        panel = null;
        focusOr(opener, boardHeader.menuButton);
      }, opener, cardId);
    };
  };
  // The People panel (P2-08): it marks who is online (FR-LINK-06).
  const openPeople = sidePanel(".members-close", (onClose) => renderMembersPanel(session, { presence, onClose }));
  // The label manager (P2-09); the card panel can open it too, and says for which card.
  const openLabelManager = sidePanel(".labels-close", (onClose, _, cardId) => renderLabelManager(session, { onClose, cardId }));
  // The Archived panel (P2-13).
  const openArchived = sidePanel(".archived-close", (onClose, opener) =>
    renderArchivedPanel(session, { openCard: (cardId) => openCard(cardId, opener), onClose }),
  );
  // The room activity log (P2-15, FR-SYNC-05): an owner feature — only the owner's menu has it.
  const openActivity = sidePanel(".activity-close", (onClose, opener) =>
    renderActivityPanel(session, { openCard: (cardId) => openCard(cardId, opener), onClose, now: () => Date.now() }),
  );

  let status: SaveStatus = { kind: "idle" };
  const forms = new Set<string>();
  const drafts = new Map<string, string>();
  // A render alone never moves the focus: a view asks for it with a focus request, and the very
  // render that builds the field consumes the request (P2-FIX-04b). A remote change in between
  // therefore cannot put the focus into an editor the user did not open.
  let focusRequest: string | null = null;
  let unreadableDismissed = false;
  let dragActive = false;
  let dropped: DroppedCard | null = null; // the card a drag just let go, for the next render
  let offline = false;
  // What was already spoken (P2-FIX-28): the notes of the save status by their text, the banner by
  // its kind. A redraw that shows the same thing again says nothing.
  const spokenNotes = new Set<string>();
  type Banner = "" | "offline" | "sync" | "limited" | "key";
  let bannerSpoken: Banner = "";

  // save sends one event and reports whether the change was accepted, so a form can give its
  // draft back after a refusal (P2-FIX-04b).
  const save = async (type: string, data: Record<string, unknown>, eventId?: string): Promise<boolean> => {
    // Celebrate only a local move into Done. Remote edits, replay and reordering
    // must not repeatedly animate the board.
    const movedId = data.cardId;
    const finish = type === T_CARD_MOVED && typeof movedId === "string" &&
      columnOf(session.state, data.columnId)?.done === true &&
      session.state.columns.some((col) => !col.done && col.cards.includes(movedId));
    awaitingSave = false;
    setStatus({ kind: "saving" });
    let res;
    try {
      res = await session.send(type, data, eventId);
      if (!res.ok && res.code === "no_member") {
        // This device never joined: ask for a name, join, then repeat the same send.
        const name = await promptDialog({
          title: "Your name in this room",
          label: "Name",
          maxCodePoints: 40,
          confirmLabel: "Continue",
        });
        if (name === null) {
          setStatus({ kind: "info", text: "Changes need a name." });
          return false;
        }
        await session.join(name);
        return await save(type, data, eventId);
      }
    } catch (err) {
      // Every unexpected failure (not a SendResult refusal), also a refused join, shows plain words plus
      // a retry with the same id (P2-FIX-05).
      setStatus({ kind: "error", err, retry: () => void save(type, data, eventId) });
      return false;
    }
    if (!res.ok) {
      if (res.code === "ignored") {
        setStatus({ kind: "notApplied" });
        return false;
      }
      // A concurrent edit can take the last slot after the form check. The
      // caller restores its draft and rebuilds the matching inline error.
      if (res.code === "card_limit" || res.code === "column_limit") {
        const key = res.code === "card_limit" ? `addcard:${String(data.columnId)}` : "add-column";
        drafts.set(`error:${key}`, res.message);
        setStatus({ kind: "idle" });
        announceAlert(res.message);
        return false;
      }
      // offline / forbidden / bad_request / encrypt: plain words, no retry (the queue retries
      // network failures by itself).
      setStatus({ kind: "info", text: res.message });
      return false;
    }
    if (finish && main.isConnected) celebrate(root);
    if (session.pendingCount === 0) showSaved();
    else awaitingSave = true;
    return true;
  };

  let awaitingSave = false;
  function showSaved(): void {
    awaitingSave = false;
    const saved: SaveStatus = { kind: "saved" };
    setStatus(saved);
    setTimeout(() => {
      if (status === saved) setStatus({ kind: "idle" });
    }, 2000);
  }

  // The board's local date (P2-10): kept for the tiles' due/overdue badges and refreshed when the
  // day changes — the badges then flip without any event arriving.
  let today = localToday();
  const todayTimer = setInterval(() => {
    const next = localToday();
    if (next !== today) {
      today = next;
      renderContent();
    }
  }, 60_000);

  // The filter bar and the sort (P2-14, FR-BOARD-06/FR-BOARD-07): the state is per browser tab
  // (sessionStorage), never in the URL. Every change is saved and the board re-renders.
  let filterState: { filter: CardFilter; sort: CardSort } = loadFilterState(session.roomId);
  const countVisible = (): { shown: number; total: number } => {
    const v = visibleCards(session.state, filterState.filter, filterState.sort, today);
    return { shown: Object.values(v).flat().length, total: Object.values(session.state.cards).filter((card) => !card.archived).length };
  };
  const filterBar = renderFilterBar(session, {
    initial: filterState,
    onChange: (s) => {
      filterState = s;
      saveFilterState(session.roomId, s); // storage optional: errors are swallowed inside
      renderContent();
    },
    visibleCount: countVisible,
    fallbackFocus: boardHeader.menuButton,
  });
  filterSlot.append(filterBar.el);

  // The column switcher of the phone layout (P2-19b, FR-UI-02): one scroll container of columns
  // with the tabs above it. The tabs are rebuilt with the board (counts follow the filter) and the
  // active one follows the scroll position; both only exist in the phone layout.
  let stopTabsWatch: (() => void) | null = null;
  let columnTabs: ColumnTabs | null = null;

  const scrollToColumn = (columnId: string, slide = true): void => {
    const col = main.querySelector(columnId === ADD_PAGE ? ".add-column" : `[data-column-id="${columnId}"]`);
    col?.scrollIntoView({ behavior: slide && !prefersReducedMotion() ? "smooth" : "auto", inline: "start", block: "nearest" });
  };

  // landOn puts the board on a column at once, after a rebuild stopped the slide to it. A browser that
  // slides on its own thread can still move the board by a last step of the old slide, so the place
  // is checked twice more, unless someone takes the board meanwhile (P2-FIX-50).
  let landing: { columnId: string; timers: Array<ReturnType<typeof setTimeout>> } | null = null;
  const stopLanding = (): void => {
    landing?.timers.forEach(clearTimeout);
    landing = null;
  };
  const landOn = (columnId: string): void => {
    stopLanding();
    scrollToColumn(columnId, false);
    landing = {
      columnId,
      timers: [
        setTimeout(() => scrollToColumn(columnId, false), 60),
        setTimeout(() => {
          scrollToColumn(columnId, false);
          landing = null;
        }, 180),
      ],
    };
  };
  listen(main, "pointerdown wheel", stopLanding, { passive: true });

  const renderTabs = (visible: Record<string, string[]>): void => {
    stopTabsWatch?.();
    stopTabsWatch = null;
    // The tab that was active survives the rebuild: the buttons carry their column id.
    const active =
      tabsSlot.querySelector<HTMLElement>("[data-column-id][aria-current='true']")?.dataset.columnId ??
      null;
    const heading = columnTabs?.heading() ?? landing?.columnId ?? null;
    columnTabs = null;
    // The row is built again on every change: the tab or the menu button keeps the focus (P2-FIX-50).
    const focus = captureFocus(tabsSlot);
    const stripAt = tabsSlot.querySelector(".column-tabs")?.scrollLeft ?? null;
    clear(tabsSlot);
    if (!isPhoneLayout()) return;
    const counts: Record<string, number> = {};
    for (const [id, ids] of Object.entries(visible)) counts[id] = ids.length;
    // The header of a column is hidden on a phone: its name and count are on the tab, and its
    // menu is the button at the end of the tab row, for the column in view (P2-FIX-39).
    let menuButton: HTMLButtonElement | null = null;
    let menuColumn = "";
    const tabs = renderColumnTabs(session.state, {
      // The tab that was tapped is the column in view from now on: its menu does not wait for the
      // end of the scroll, and the columns on the way there do not get in between.
      scrollTo: (columnId) => {
        stopLanding();
        tabs.headFor(columnId);
        scrollToColumn(columnId);
      },
      counts,
      canAdd: canEdit(session),
      onActive: (columnId) => {
        menuColumn = columnId;
        if (menuButton === null) return;
        menuButton.disabled = offline || columnId === ADD_PAGE;
        menuButton.setAttribute("aria-label", columnId === ADD_PAGE ? "Column actions" : `Column actions for ${columnTitleOf(columnId)}`);
      },
    });
    tabsSlot.append(tabs.el);
    if (canEdit(session) && session.state.columns.length > 0) {
      menuButton = moreButton("column-tabs-menu", undefined, "column-tabs-menu"); // onActive names it
      const button = menuButton;
      button.addEventListener("click", () => {
        const col = columnOf(session.state, menuColumn);
        if (col === undefined) return;
        const head = menuHead(col.title);
        openColumnMenu(ctx, col, button, { sheet: true, head, label: `Column actions for ${col.title}` });
      });
      tabsSlot.append(button);
    }
    tabs.setActive(active ?? session.state.columns[0]?.columnId ?? "");
    // The strip stays where the person left it; a new column pushes the tab "+" on, which then stays in sight.
    if (stripAt !== null && active !== ADD_PAGE) tabs.el.scrollLeft = stripAt;
    columnTabs = tabs;
    stopTabsWatch = tabs.watch(main);
    // The rebuild stopped the board on its way to a column: it goes there at once. A new slide would
    // be dropped by the browser together with the old one.
    if (heading !== null && (heading === ADD_PAGE || columnOf(session.state, heading) !== undefined)) {
      tabs.setActive(heading);
      landOn(heading);
    }
    restoreFocus(tabsSlot, focus);
  };

  // The keyboard pick-up mode (P2-16, FR-BOARD-05): Space picks the focused card up, the arrow keys
  // move a local preview (nothing sent), Space drops and Escape cancels. Focus stays on the card.
  let picked: { cardId: string; startPos: MovePosition; pos: MovePosition } | null = null;

  const columnTitleOf = (columnId: string, state = session.state): string => columnOf(state, columnId)?.title ?? "";

  // placeText names a place on the board for a screen reader: “Doing”, position 2 of 5. The card that
  // moves counts.
  const placeText = (pos: MovePosition, cardId: string): string =>
    `“${columnTitleOf(pos.columnId)}”, position ${pos.index + 1} of ${cardsWithout(session.state, pos.columnId, cardId).length + 1}.`;

  const applyPickupStyle = (): void => {
    pickupHint.className = picked === null ? "sr-only" : "toast"; // everybody sees the keys
    if (picked === null) return;
    const el = main.querySelector(`.card-open[data-card-id="${picked.cardId}"]`);
    el?.classList.add("is-picked");
    el?.setAttribute("aria-describedby", "board-pickup-hint");
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  const cancelPickup = (remote: boolean, columnGone = false): void => {
    const p = picked;
    if (p === null) return;
    picked = null;
    const title = session.state.cards[p.cardId]?.title ?? "This card";
    renderContent();
    if (columnGone) announce("That column was deleted. Move cancelled.");
    else if (remote) announce(`“${title}” was changed by someone else. Move cancelled.`);
    else announce("Move cancelled.");
  };

  const dropPicked = (): void => {
    const p = picked;
    if (p === null) return;
    picked = null;
    const card = session.state.cards[p.cardId];
    const now = positionOf(session.state, p.cardId);
    renderContent(); // removes the preview
    if (card === undefined || now === null) return;
    const title = card.title;
    if (samePlace(now, p.pos)) {
      announce(`Dropped “${title}” in ${placeText(p.pos, p.cardId)}`);
      return;
    }
    void (async () => {
      if (p.pos.columnId !== p.startPos.columnId) {
        // FR-BOARD-08: crossing into a possibly full column needs the user's confirm first.
        const target = columnTitleOf(p.pos.columnId);
        if (!(await confirmColumnLimit(session.state, p.pos.columnId, p.cardId))) {
          announce("Move cancelled.");
          return;
        }
        if (saysOtherColumn(session, p.pos.columnId, target)) return;
      }
      await save(T_CARD_MOVED, {
        cardId: p.cardId,
        columnId: p.pos.columnId,
        after: positionToAfter(session.state, p.cardId, p.pos),
      });
      announce(`Dropped “${title}” in ${placeText(p.pos, p.cardId)}`);
    })();
  };

  const handleSpace = (cardId: string): void => {
    if (picked !== null) {
      dropPicked(); // Space drops whatever is picked (the focus is on a card either way)
      return;
    }
    // A filter hides cards, so a preview position would be wrong and the spoken positions would
    // count hidden cards: the pick-up is refused while a filter is active (P2-FIX-06, OQ-28).
    const refusal = !canEdit(session) ? "This board is read-only."
      : offline ? "You are offline."
      : filterState.sort !== "manual" ? "Cards are sorted. Use “Move to…” or choose Manual order."
      : isFilterActive(filterState.filter) ? "Cards are filtered. Use “Move to…” or clear the filters."
      : "";
    if (refusal !== "") {
      announce(refusal);
      return;
    }
    const start = positionOf(session.state, cardId);
    if (start === null) return;
    picked = { cardId, startPos: start, pos: start };
    applyPickupStyle();
    const title = session.state.cards[cardId]?.title ?? "";
    announce(`Picked up “${title}”. Use the arrow keys to move it, Space to drop, Escape to cancel.`);
  };

  // focusNeighbour moves the focus between card tiles without a mouse (P2-16).
  const focusNeighbour = (btn: HTMLButtonElement, dir: Direction): void => {
    const tilesOf = (el: Element | null | undefined): HTMLButtonElement[] => Array.from(el?.querySelectorAll<HTMLButtonElement>(".card-open") ?? []);
    const own = btn.closest<HTMLElement>("section.column");
    const at = tilesOf(own).indexOf(btn);
    if (dir === "up" || dir === "down") {
      tilesOf(own)[at + (dir === "up" ? -1 : 1)]?.focus();
      return;
    }
    const sections = columnsOf(main);
    const step = dir === "left" ? -1 : 1;
    for (let i = sections.indexOf(own as HTMLElement) + step; i >= 0 && i < sections.length; i += step) {
      const tiles = tilesOf(sections[i]);
      if (tiles.length === 0) continue; // empty columns are skipped
      tiles[Math.min(at, tiles.length - 1)]?.focus();
      return;
    }
  };

  const handleArrow = (cardId: string, btn: HTMLButtonElement, dir: Direction): void => {
    if (picked === null) {
      focusNeighbour(btn, dir);
      return;
    }
    if (picked.cardId !== cardId) return; // the focus left the picked card: no preview move
    const target = keyboardMoveTarget(session.state, picked.pos, cardId, dir);
    if (target === null) return; // at the edge
    picked = { ...picked, pos: target };
    renderContent(); // the preview; the focus restore keeps the card focused, the style re-applies
    const title = session.state.cards[cardId]?.title ?? "";
    announce(`“${title}”, ${placeText(target, cardId)}`);
  };

  // One delegated keydown listener for the whole board (the tiles re-render often).
  const onBoardKeydown = (ke: KeyboardEvent): void => {
    if (ke.defaultPrevented) return;
    const target = ke.target as HTMLElement | null;
    if (ke.key === "Escape" && picked !== null) {
      ke.preventDefault();
      cancelPickup(false);
      return;
    }
    const btn = target?.closest<HTMLButtonElement>(".card-open") ?? null;
    if (btn === null) return;
    const cardId = btn.dataset.cardId ?? "";
    const dir = ARROW_KEYS[ke.key];
    if (ke.key === " ") {
      ke.preventDefault(); // Space would otherwise click the button and open the panel
      handleSpace(cardId);
    } else if (dir !== undefined) {
      ke.preventDefault(); // the arrows would otherwise scroll the board
      handleArrow(cardId, btn, dir);
    }
  };
  main.addEventListener("keydown", onBoardKeydown);
  // The keys work only while the picked card has the focus, so a step elsewhere ends the pick-up. It ends
  // after the click of a press: the redraw would take the pressed button away.
  main.addEventListener("focusout", () => {
    void afterPress().then(() => {
      if (picked !== null && main.isConnected && document.activeElement !== main.querySelector(".is-picked")) cancelPickup(false);
    });
  });

  const ctx: ColumnCtx = {
    session,
    role: session.role,
    get state() {
      return session.state;
    },
    save,
    formOpen: (key) => forms.has(key),
    setFormOpen: (key, open) => {
      if (open) forms.add(key);
      else forms.delete(key);
    },
    draft: (key) => drafts.get(key) ?? "",
    setDraft: (key, value) => drafts.set(key, value),
    requestFocus: (key) => {
      focusRequest = key;
    },
    consumeFocusRequest: (key) => {
      if (focusRequest !== key) return false;
      focusRequest = null;
      return true;
    },
    onCardGone: () => {
      // The message about the text typed into it names the card already.
      if (lostAt !== session.state) setStatus({ kind: "info", text: "This card was deleted." });
    },
    onManageLabels: openLabelManager,
    get today() {
      return today;
    },
    rerender: () => renderContent(),
    clearFilters: () => filterBar.clear(),
  };

  // setStatus is the one place a save status is spoken, once per change of status (P2-FIX-28):
  // the quiet texts through the live line, an error through the page's alert region.
  function setStatus(s: SaveStatus): void {
    status = s;
    saveLine.textContent = s.kind === "saving" ? "Saving…" : s.kind === "saved" ? "Saved" : s.kind === "info" ? s.text : "";
    if (s.kind === "notApplied") announceAlert(NOT_APPLIED);
    else if (s.kind === "error") announceAlert(messageFor(errorCode(s.err)));
    renderStatus();
  }

  // renderBanner shows the offline banner while the stream is offline (FR-SYNC-03), with the
  // number of own changes still waiting to be sent; otherwise the sync banner while a catch-up or
  // reload keeps failing (P2-FIX-03b).
  // The banners are plain text and are built again on every status and sync event, so the words
  // are spoken here, once, when a banner appears or changes its kind (P2-FIX-28).
  function renderBanner(): void {
    const limit = session.rateLimitMessage;
    // The queue of a rate limit retries automatically. Its line is spoken once, not every second.
    const [kind, words, banner]: [Banner, string, HTMLElement?] = offline
      ? ["offline", offlineBannerLines(session.pendingCount).join(" "), renderOfflineBanner(session.pendingCount)]
      : limit
        ? ["limited", limit, h("div", "banner-sync", h("div", {}, limit))]
        : session.syncError !== null
          ? ["sync", SYNC_BANNER_TEXT, renderSyncBanner(() => void session.retrySync())]
          : unkept() && !reminderDismissed
            ? ["key", NOT_KEPT, h("div", "banner-sync", h("div", {}, NOT_KEPT), textButton("Save owner key", "banner-sync-retry secondary-button", openKey))]
            : ["", ""];
    // This one stays as it is, with the focus on its button.
    if (kind === "key" && bannerSpoken === kind) return;
    bannerSlot.replaceChildren(...(banner === undefined ? [] : [banner]));
    // What is over is spoken too, before the words of a banner that takes its place.
    const over = bannerSpoken === "offline" ? "Back online. " : bannerSpoken === "sync" && session.syncError === null ? "All changes are loaded. " : "";
    if (bannerSpoken !== kind) announce(`${offline ? "" : over}${words}`.trim());
    bannerSpoken = kind;
  }

  // applyOffline toggles data-offline on the board and disables every edit control (card tiles
  // stay clickable so cards can still be viewed while offline); drag checks the flag too.
  function applyOffline(): void {
    if (offline) main.setAttribute("data-offline", "true");
    else main.removeAttribute("data-offline");
    for (const el of main.querySelectorAll<HTMLButtonElement>("button, input, textarea, select")) {
      if (!el.classList.contains("card")) el.disabled = offline;
    }
  }

  function setOffline(on: boolean): void {
    // "You are offline" is not true any more: it goes from the panels, the dialogs, the header and the toast
    // (P3-FIX-13).
    if (offline && !on) {
      const words = messageFor("offline");
      announceAlert("");
      closeToast(words);
      if (saveLine.textContent === words) setStatus({ kind: "idle" });
      for (const line of document.querySelectorAll<HTMLElement>(".panel-error, .dialog-error")) {
        if (line.textContent !== words) continue;
        say(line, "");
        line.previousElementSibling?.removeAttribute("aria-invalid");
      }
    }
    offline = on;
    renderBanner();
    applyOffline();
    // The column menu of the phone's tab row is an edit control too.
    const tabsMenu = tabsSlot.querySelector<HTMLButtonElement>(".column-tabs-menu");
    if (tabsMenu !== null) tabsMenu.disabled = on || tabsSlot.querySelector(".column-tab-add[aria-current]") !== null;
  }

  // The message bar of a refused change. refusal is its message, place says where its typed text is
  // (null for a change without text), kept are the cards that got typed text back, keptForm is the
  // form of the board that got the text of the last refusal, refused the typed texts without a
  // field. The bar stays while text depends on it: until "Dismiss", or until the kept texts were
  // saved or discarded. Without text it goes when the person's next change is saved.
  let refusal: string | null = null;
  let place: TextPlace | null = null;
  const kept = new Set<string>();
  let keptForm: string | null = null;
  let refused: UnsavedText[] = [];
  let refusals = 0; // how many changes were refused; the step out of the room compares it

  // followRefusal takes the bar away once a newer change of this person is saved, unless typed text
  // still depends on it. A change by someone else does not take it away.
  let pendingSeen = 0;
  let newerChange = false;
  function followRefusal(rollback: boolean): void {
    const pending = session.pendingCount;
    if (pending > pendingSeen) newerChange = true;
    pendingSeen = pending;
    if (!newerChange || rollback || pending > 0) return;
    newerChange = false;
    if (refusal !== null && kept.size === 0 && refused.length === 0) hideRefusal();
  }

  // showRejected puts the typed text of a refused change back where it was and shows the message.
  // The bar is plain text and the message is spoken once, here, through the page's alert region
  // (P2-FIX-28), like every other error line. A card or a side panel covers the bar, so over an
  // open panel a toast says it, on top of everything.
  function showRejected(text: string, change?: Change): void {
    refusals += 1;
    newerChange = false;
    let where: TextPlace | null = null;
    let cardId: string | null = null;
    keptForm = null;
    if (change !== undefined) {
      const back = placeBack(session, change, {
        open: (key, value, base) => {
          // A closed form can hold a text too: Escape in "Add card" keeps it.
          if (typedInForm(key) !== "" && drafts.get(key) !== value) return false;
          drafts.set(key, value);
          drafts.set(`base:${key}`, base);
          drafts.delete(`told:${key}`);
          forms.add(key);
          keptForm = key;
          return true;
        },
      });
      const inForm = keptForm !== null;
      cardId = back.kept;
      if (cardId !== null) kept.add(cardId);
      refused = refused.concat(back.left);
      if (inForm) renderContent();
      if (back.left.length > 0) where = "above";
      else if (cardId !== null || inForm) where = "field";
    }
    showRefusal(text, where, cardId);
  }

  // refusalText is the message with the place of the text.
  function refusalText(): string {
    return `${refusal ?? ""}${place === null ? "" : ` ${TEXT_PLACES[place]}`}`;
  }

  // showRefusal shows and speaks the message; cardId is the card that holds the text.
  function showRefusal(message: string, where: TextPlace | null, cardId: string | null): void {
    refusal = message;
    place = where;
    const text = refusalText();
    renderRefusal();
    if (topPanel() === null) {
      announceAlert(text);
      return;
    }
    // The panel covers the texts above the columns; the last one belongs to this message.
    const show = cardId !== null ? () => openCard(cardId) : where === null || where === "field" ? null : () => {
      closeAllPanels();
      Array.from(msgSlot.querySelectorAll("textarea")).pop()?.focus();
    };
    showToast({ text, alert: true, ms: 12_000, action: show === null ? undefined : { label: "Show text", onSelect: show } });
  }

  // typedInForm is the text that is typed into a form of the board and not saved, "" for none. key
  // can be any key of drafts: what a form keeps beside its text (its error, its base) is no text.
  function typedInForm(key: string): string {
    const [form = "", columnId = ""] = key.split(":");
    const text = drafts.get(key) ?? "";
    if (FORM_NAMES[form] === undefined || text.trim() === "") return "";
    if (form === "rename" && (text === drafts.get(`base:${key}`) || text === columnTitleOf(columnId))) return ""; // opened, nothing typed
    return text;
  }

  // dropDeadForms gives up the forms of a column that is gone, with the render that takes them off
  // the page. What was typed in them is shown above the columns.
  function dropDeadForms(): void {
    let found = false;
    for (const key of Array.from(drafts.keys())) {
      const [form = "", columnId = ""] = key.split(":");
      if ((form !== "rename" && form !== "addcard") || columnOf(session.state, columnId) !== undefined) continue;
      const text = typedInForm(key);
      if (text !== "") {
        refused = refused.concat({ label: FORM_NAMES[form] ?? "", text });
        found = true;
      }
      forms.delete(key);
      for (const k of [key, `base:${key}`, `told:${key}`, `error:${key}`]) drafts.delete(k);
    }
    if (found) showRefusal("The column was deleted.", "above", null);
  }

  // keepLostDrafts shows what was typed into a card, a comment or a checklist item that someone else
  // deleted, or that is not in a restored backup, above the columns (P2-FIX-58). It runs before the panel of
  // the card closes. shown is the board before the change.
  let shown = session.state;
  let lostAt: typeof shown | null = null; // the board of that message
  function keepLostDrafts(): void {
    const { gone, texts } = takeLostDrafts(session, shown);
    shown = session.state;
    if (gone === "") return;
    lostAt = shown;
    refused = refused.concat(texts);
    showRefusal(gone, "above", null);
  }

  // openCard opens a card that is not reached by its tile: from a side panel, or because it holds
  // text given back (its editors open with that text). A card deleted by someone else still reports
  // it, and its labels still open the manager (P2-FIX-06).
  function openCard(cardId: string, returnFocus?: HTMLElement): void {
    openCardPanel(session, cardId, {
      returnFocus: returnFocus ?? (() => main.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`))),
      onCardGone: ctx.onCardGone,
      onManageLabels: openLabelManager,
    });
  }

  function hideRefusal(): void {
    refusal = null;
    place = null;
    kept.clear();
    keptForm = null;
    refused = [];
    clear(msgSlot);
  }

  // dismissRefusal is the × of the bar. The texts above the columns are nowhere else, so it asks first
  // (P3-FIX-13). What comes meanwhile stays, with its message.
  async function dismissRefusal(): Promise<void> {
    const asked = refused.length;
    if (asked > 0 && !(await confirmDialog({
      title: "Delete the text above the columns?",
      message: "This cannot be undone.",
      confirmLabel: "Delete",
      danger: true,
    }))) return;
    refused = refused.slice(asked);
    if (refused.length > 0) renderRefusal();
    else {
      if (asked > 0) closeToast(refusalText()); // its "Show text" would show nothing
      hideRefusal();
    }
  }

  // updateRefusal drops the cards and the form whose text was saved or discarded meanwhile, and the
  // bar with the last of them. It runs with every change of the board and when a card closes,
  // because "Discard" in a card changes nothing on the board. Texts above the columns keep the bar,
  // which then no longer says that a text is back in its field.
  function updateRefusal(): void {
    const before = kept.size;
    const formDone = keptForm !== null && typedInForm(keptForm) === "";
    if (formDone) keptForm = null;
    for (const id of Array.from(kept)) {
      if (session.state.cards[id] === undefined || draftFields(session, id, "").length === 0) kept.delete(id);
    }
    if (kept.size === before && !formDone) return;
    const inField = kept.size > 0 || keptForm !== null;
    if (!inField && refused.length === 0) {
      hideRefusal();
      return;
    }
    if (!inField && place === "field") place = "above";
    renderRefusal();
  }

  function renderRefusal(): void {
    const snap = captureFocus(msgSlot);
    clear(msgSlot);
    if (refusal === null) return;
    const bar = h("div", "msg-bar", h("span", "msg-bar-text", refusalText()));
    for (const id of kept) {
      bar.append(textButton(`Open “${session.state.cards[id]?.title ?? ""}”`, "msg-open-card secondary-button compact-button", () => openCard(id), `refused:${id}`));
    }
    const dismiss = textButton("×", "icon-button", () => void dismissRefusal(), "refused:dismiss", "Dismiss");
    bar.append(dismiss);
    msgSlot.append(bar);
    if (refused.length > 0) msgSlot.append(renderUnsavedTexts(refused));
    restoreFocus(msgSlot, snap);
  }

  // renderStatus builds the part of the save status after the live line: an error with its retry,
  // the unreadable-events note, the outdated note and the history-gap note. It runs on every board
  // change, so all of it is plain text; setStatus speaks an error and the notes are spoken below,
  // each once. The online list (P2-17) and the room name (boardHeader.update) are owned elsewhere.
  function renderStatus(): void {
    const st = saveStatusEl;
    while (st.lastChild !== null && st.lastChild !== saveLine) st.lastChild.remove();
    if (status.kind === "notApplied") {
      st.append(inlineError(NOT_APPLIED));
    } else if (status.kind === "error") {
      const message = inlineError(messageFor(errorCode(status.err)));
      const retry = textButton("Try again", "retry-button", () => {
        if (status.kind === "error") status.retry();
      });
      st.append(message, retry);
    }
    const notes: string[] = [];
    // note adds one note with the control that belongs to it, if any.
    const note = (className: string, text: string, control?: HTMLButtonElement): void => {
      notes.push(text);
      st.append(h("span", className, text));
      if (control !== undefined) st.append(control);
    };

    // Unreadable-events note, dismissible.
    if (session.unreadable > 0 && !unreadableDismissed) {
      const dismiss = textButton("×", "icon-button", () => {
        unreadableDismissed = true;
        renderStatus();
      }, undefined, "Dismiss");
      note("unreadable-note", `Some data could not be read (${session.unreadable} changes).`, dismiss);
    }

    // This page is older than the server's format version: it writes no snapshot any more and the
    // user reloads to get the current one (PROTOCOL.md §4.6). Not dismissible, and its own control.
    if (session.outdated) {
      const reload = textButton("Reload", "retry-button", () => window.location.reload());
      note("outdated-note", "A new version of Kanished is available. Reload the page to see every change.", reload);
    }

    // The board is too large for a snapshot, so the server cannot drop old changes and the room
    // fills up (PROTOCOL.md §6.3). Deleting cards is what helps, while it is still possible.
    if (session.snapshotTooLarge) {
      note(
        "room-size-note",
        "This board is very large, so the room cannot clear its old changes. Delete cards you no longer need before the room is full.",
      );
    }

    // History gap note: older events were compacted on the server and no snapshot covers them
    // (PROTOCOL.md §6.3).
    if (session.historyGapFrom !== null) note("history-gap-note", `History before #${session.historyGapFrom} is not available.`);

    // "Saving…" and "Saved" fit the slot's fixed place. Anything longer (a refusal, an error with
    // its retry, a note) is marked, so the phone layout gives it a row of its own (P2-FIX-34).
    const short = status.kind === "idle" || status.kind === "saving" || status.kind === "saved";
    boardHeader.saveSlot.classList.toggle("is-wide", !short || notes.length > 0);

    // A note is spoken the first time it shows, never by a redraw that shows it again.
    const fresh = notes.filter((text) => !spokenNotes.has(text));
    for (const text of fresh) spokenNotes.add(text);
    if (fresh.length > 0) announce(fresh.join(" "));
  }

  // While an input method converts text in a field of the board, the field must stay as it is: the
  // rebuild waits for the end of the conversion.
  // So must a card, or any other control, that is pressed: a redraw would take the drag or the click away
  // (P3-FIX-13). Nor is anything redrawn during a drag; the end of the drag does it.
  const contentHold = renderHold(main, renderContent, { press: true });
  let drawn = session.state; // the board as it is on the page

  function renderContent(): void {
    if (dragActive || contentHold.skip()) return;
    drawn = session.state;
    dropDeadForms();
    updateRefusal();
    // Remember the focused field (key, caret, scroll) and the scroll positions, restore them after
    // the re-render so remote changes never move the user's place (D-027).
    const menuWasOpen = document.activeElement?.closest(".menu") != null;
    const before = captureBoard(main);
    const snap = captureFocus(main);
    const colScroll = new Map<string, number>();
    for (const list of main.querySelectorAll(".cards")) colScroll.set(columnIdOf(list), list.scrollTop);
    const mainScrollLeft = main.scrollLeft;
    // The columns in view keep their place on the screen when one before them comes, goes or moves.
    // The place for a new column is one of them; its key is "".
    const places = (): HTMLElement[] => columnsOf(main).concat(Array.from(main.querySelectorAll<HTMLElement>(".add-column")));
    const inView = new Map<string, number>();
    const cols = places();
    for (const col of cols) {
      const middle = col.offsetLeft - (cols[0]?.offsetLeft ?? 0) + col.offsetWidth / 2 - mainScrollLeft;
      if (middle >= 0 && middle <= main.clientWidth) inView.set(columnIdOf(col), col.offsetLeft);
    }
    // The nodes are not removed by the user: a blur handler must ignore the blur this causes.
    rebuilding(() => clear(main));
    const visible = visibleCards(session.state, filterState.filter, filterState.sort, today);
    // The pick-up preview (P2-16): while a card is picked up, it is shown at the preview position —
    // locally only, nothing is sent until the drop.
    if (picked !== null) {
      for (const ids of Object.values(visible)) {
        const j = ids.indexOf(picked.cardId);
        if (j >= 0) ids.splice(j, 1);
      }
      const dest = visible[picked.pos.columnId] ?? [];
      dest.splice(Math.min(picked.pos.index, dest.length), 0, picked.cardId);
    }
    for (const col of session.state.columns) {
      main.append(renderColumn(ctx, col, visible[col.columnId]));
    }
    if (canEdit(session)) {
      main.append(renderAddColumn());
    }
    for (const list of main.querySelectorAll(".cards")) list.scrollTop = colScroll.get(columnIdOf(list)) ?? 0;
    // Columns in view that changed their order among each other leave no common shift: the board stays then.
    const shifts = new Set<number>();
    for (const col of places()) {
      const x = inView.get(columnIdOf(col));
      if (x !== undefined) shifts.add(col.offsetLeft - x);
    }
    main.scrollLeft = mainScrollLeft + (shifts.size === 1 ? Math.max(...shifts) : 0);
    renderTabs(visible);
    restoreFocus(main, snap);
    applyOffline();
    applyPickupStyle();
    renderFilterNotes();
    playBoard(main, before, dropped);
    dropped = null;
    closeStaleColumnMenu(session.state.columns);
    if (menuWasOpen && nothingFocused()) boardHeader.menuButton().focus(); // its column is gone
  }

  // The line that says the cards are sorted, with the way back to manual order (P2-FIX-53). It is
  // built once: a redraw of the board must not take a pressed or focused button away.
  const sortText = h("p", "filter-note");
  const sortReset = textButton("Reset", "sort-reset secondary-button compact-button", () => {
    filterBar.setSort("manual");
    focusOr(filterSlot.querySelector<HTMLElement>(".filter-sort-select"), boardHeader.menuButton);
  }, undefined, "Reset to manual order");
  const sortBar = h("div", "sort-bar", sortText, sortReset);

  // renderFilterNotes shows the muted line above the columns (P2-14): the sorted hint when dragging is
  // off. How many cards a filter shows, also none, stands in the filter bar alone.
  function renderFilterNotes(): void {
    if (filterState.sort === "manual") {
      sortBar.remove();
    } else {
      const by = filterState.sort === "priority" ? "priority" : "due date";
      const text = isPhoneLayout() ? `Sorted by ${by}` : `Cards are sorted by ${by}. Choose Manual order to drag them.`;
      if (sortText.textContent !== text) sortText.textContent = text;
      if (!sortBar.isConnected) noteSlot.prepend(sortBar);
    }
  }

  function renderAddColumn(): HTMLElement {
    const key = "add-column";
    const box = h("div", "add-column");
    if (forms.has(key)) {
      const input = h("input", {
        type: "text",
        class: "add-column-input",
        placeholder: "Column title",
        "aria-label": "New column title",
        "data-focus-key": key,
      });
      input.value = drafts.get(key) ?? "";
      // The message is kept with the drafts, so this rebuild on every change keeps it (P2-FIX-21).
      const err = formError(ctx, key, input);
      const add = textButton("Add", "add-column-submit", () => submit());
      const cancel = textButton("Cancel", "add-column-cancel", () => closeForm(ctx, key));
      const submit = () => {
        const c = checkText(input.value, MAX_COLUMN_TITLE, true, "Enter a column title.");
        if (!c.ok) {
          err.show(c.message);
          input.focus();
          return;
        }
        const refusal = checkCanCreate(session.state, session.limits, "column");
        if (refusal) {
          drafts.set(key, input.value);
          err.show(refusal);
          input.focus();
          return;
        }
        err.clear();
        // Keep the typed title until the save is accepted, so a refusal can give it back
        // (P2-FIX-04b); the rebuild shows the empty draft while the focus stays on the box.
        const raw = input.value;
        const lastCol = session.state.columns[session.state.columns.length - 1]?.columnId ?? null;
        drafts.set(key, "");
        input.value = "";
        input.focus(); // the form stays open for the next column
        const near = session.state.columns.filter((c) => !c.done).slice(-3).map((c) => paperOf(c.columnId)); // it looks different from them
        void save(T_COLUMN_CREATED, { columnId: newColumnId((paper) => !near.includes(paper)), title: c.value, after: lastCol }).then((ok) => {
          if (!ok && (drafts.get(key) ?? "") === "") {
            drafts.set(key, raw);
            forms.add(key); // it may be closed by now
            renderContent();
          }
        });
      };
      input.addEventListener("input", () => drafts.set(key, input.value));
      onEnter(input, submit);
      onEscape(input, () => closeForm(ctx, key));
      box.append(h("div", "add-column-form", input, err.el, h("div", "add-card-actions", add, cancel)));
      // Focus the field only when nothing else is focused (see the add-card form in column.ts).
      queueMicrotask(() => {
        if (nothingFocused()) input.focus();
      });
    } else {
      const btn = textButton("+ Add column", "add-column-button", () => {
        forms.add(key);
        renderContent();
      }, key);
      box.append(btn);
    }
    return box;
  }

  // unsavedTexts lists what the person typed on this board and did not save: in its forms, in the
  // cards (a date that is only half typed has an empty text), and the refused texts that wait to be
  // copied. A title that Escape put away in a closed form is out of sight and holds nobody back; away
  // lists it too.
  function unsavedTexts(away = false): UnsavedText[] {
    const out = refused.slice();
    for (const key of drafts.keys()) {
      const text = typedInForm(key);
      if (text !== "" && (away || forms.has(key))) out.push({ label: FORM_NAMES[key.split(":")[0] ?? ""] ?? "", text });
    }
    return out.concat(cardDrafts(session), unsavedDates());
  }

  // The guard of every way out, also of the page that takes the place of the board while it shows texts to
  // copy (P3-FIX-13). A new token on screen asks its own question (P3-FIX-03); changes
  // without an answer and typed text ask one question. Changes that are only on their way get a
  // moment to arrive first, so that a quick step away right after a save asks nothing. A refusal is
  // an answer too: it gave the text back and took the change off the board, so it asks as well.
  let closed = false;
  let leaving = false;
  const holdsToken = (): boolean => tokensView !== null && tokensView.holdsToken();
  const holdsWork = (): boolean => session.unsentCount > 0 || unsavedTexts().length > 0;
  const guard: LeaveGuard = {
    needed: () => !closed && (holdsToken() || holdsWork() || unkept()),
    leave: (go) => {
      if (tokensView !== null && tokensView.holdsToken()) tokensView.leave(() => leaveWork(go));
      else leaveWork(go);
    },
  };
  function leaveWork(go: () => void): void {
    if (closed || !(holdsWork() || unkept())) {
      go();
      return;
    }
    if (leaving) return;
    leaving = true;
    const agreed = async (): Promise<boolean> => {
      const before = refusals;
      const wait = unsavedTexts().length === 0 && !offline && !session.rateLimitMessage;
      if (wait) await session.flush(LEAVE_FLUSH_MS);
      // Decided by what is held, also without the wait: a browser that keeps no room asks with nothing to save.
      const allSaved = refusals === before && !holdsWork();
      const risk = unkept();
      if (allSaved && !risk) return true;
      if (closed) return false;
      // Read after the wait: a refusal may have given typed text back.
      const texts = unsavedTexts();
      const lost = allSaved
        ? ""
        : texts.some((t) => !t.replaced)
          ? "You typed text that is not saved. It is lost when you leave."
          : texts.length > 0
            ? "The text that your change replaced is still above the columns. It is lost when you leave."
            : session.unsentCount > 0
              ? "Some of your changes are not saved yet. They are lost when you leave."
              : "Some of your changes could not be saved. They are lost when you leave.";
      const answer = await askDialog({
        title: "Leave this room?",
        content: [risk ? h("p", {}, NOT_KEPT) : null, lost === "" ? null : h("p", {}, lost)],
        answers: [
          { label: "Stay", look: "dialog-cancel", value: "stay" },
          ...(risk ? [{ label: "Save owner key", look: "secondary-button dialog-save-key", value: "save" }] : []),
          { label: "Leave", look: "dialog-confirm danger", value: "leave" },
        ],
        start: 0, // one Enter loses nothing
      });
      if (answer === "save") openKey();
      return answer === "leave";
    };
    void agreed()
      .then((yes) => {
        if (yes && !closed) go();
      })
      .finally(() => {
        leaving = false;
      });
  }
  o.onGuard?.(guard);

  // syncPending keeps the board root's data-pending at the number of own changes this tab still
  // waits to see confirmed by the server. The header's "Saved" lasts two seconds and can hide a
  // newer queued change, so this attribute is the honest signal that a reload loses nothing
  // (P2-FIX-14): 0 means every change of this tab is stored and came back on the stream.
  function syncPending(): void {
    main.dataset.pending = String(session.pendingCount);
  }

  renderStatus();
  renderContent();
  syncPending();
  renderBanner();
  // Warn before the tab closes while a change has no server answer yet (P2-FIX-03b, FR-SYNC-03).
  // The queue is never stored on the device (offline editing is a non-goal), so a close loses it.
  // The same question protects a new token that is still on screen (P3-FIX-03) and typed text that
  // is not saved: a reload loses both.
  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    // A board that this browser never kept has its key in the address, which a reload keeps.
    if (!guard.needed() || (device === null && !holdsToken() && !holdsWork())) return;
    ev.preventDefault();
    ev.returnValue = "";
  };
  // closeAll closes what the board opened over itself: the panels live on document.body and a dialog or a
  // menu would otherwise survive the view (P2-FIX-05). A shown token goes with its page, and the toast
  // "Card archived" with Undo belongs to this board.
  const closeAll = (): void => {
    closeTokensPage?.();
    closeAllDialogs();
    closeMenu();
    closeAllPanels();
    closeToast();
  };
  const stopUnload = listen(window, "beforeunload", onBeforeUnload);
  const stopPanelWatch = onPanelClose(updateRefusal);
  const unsub = session.subscribe((e) => {
    // A rejection rolls back the optimistic state before its error is shown.
    syncPending();
    if (e.kind === "state") {
      if (awaitingSave && session.pendingCount === 0 && status.kind === "saving" && !e.rollback) showSaved();
      updateRefusal();
      followRefusal(e.rollback === true);
      keepLostDrafts();
      boardHeader.update(session.state);
      // A remote change to the picked card (deleted, archived or moved) cancels the pick-up.
      if (picked !== null) {
        const now = positionOf(session.state, picked.cardId);
        if (now === null || !samePlace(now, picked.startPos)) {
          cancelPickup(true);
        } else if (columnOf(session.state, picked?.pos.columnId) === undefined) {
          cancelPickup(true, true); // the column that shows the preview is gone, and the card with it
        }
      }
      // The stored room name follows the board's name (the start-page list shows it).
      if (device !== null && session.state.name !== device.name) {
        device.name = session.state.name;
        void updateRoom(session.roomId, { name: session.state.name }); // storage optional: failure ignored
      }
      renderStatus();
      filterBar.update(session.state);
      renderContent();
    } else if (e.kind === "status") {
      setOffline(e.status === "offline");
    } else if (e.kind === "sync") {
      renderBanner();
    } else if (e.kind === "outdated" || e.kind === "size") {
      renderStatus();
    } else if (e.kind === "rejected") {
      awaitingSave = false;
      if (status.kind === "saving" || status.kind === "saved") setStatus({ kind: "idle" });
      showRejected(e.message, e.change);
    } else if (e.kind === "replaced") {
      refused = refused.concat(changeTexts(session.state, e.change).map((t) => ({ ...t, replaced: true })));
      showRefusal("Your change replaced a text that you had not seen.", "replaced", null);
    } else if (e.kind === "fatal") {
      // Nothing can be saved in this room any more. What was typed and what was still waiting is
      // shown below the page, to be copied.
      refused = unsavedTexts(true).filter((t) => t.text !== "").concat(session.unsentChanges.flatMap((c) => changeTexts(session.state, c)));
      // Nothing of the board may stay open over the error state (P2-FIX-05).
      closeAll();
      clear(root);
      stopAddress();
      // As long as texts are here, leaving asks as it does on the board (P3-FIX-13).
      closed = refused.length === 0;
      if (closed) o.onClosed?.();
      // The link was reset (P2-18), or the room is gone or cannot be read any more (P2-FIX-37).
      // "Try again" loads the page again and shows only where that can help.
      renderRoomClosed(root, {
        code: e.code,
        link: session.link,
        roomName: session.state.name,
        leave: guard.leave,
        navigate: (path) => {
          o.onClosed?.();
          navigate(path);
        },
        onRetry: () => window.location.reload(),
      });
      if (closed) return;
      const rescued = renderUnsavedTexts(refused, "This text was not saved. Copy it before you leave this page.");
      root.append(rescued);
      // The person can be typing: Space and Enter do nothing in a text, but press the button that the page focuses.
      queueMicrotask(() => rescued.querySelector("textarea")?.focus());
    }
  });
  // dropCard sends a drag-and-drop card move. Going over the target column's limit needs the
  // user's confirm first (P2-13); a refused drop sends nothing, so the board re-renders back to the
  // stored positions.
  // The board stands still during a drag, so a column can have another name by now than the one the
  // person let the card go on.
  let inDrag = drawn;
  const dropCard = (cardId: string, columnId: string, after: string | null): void => {
    void (async () => {
      const title = columnTitleOf(columnId, inDrag);
      if (saysOtherColumn(session, columnId, title)) return;
      if (!(await confirmColumnLimit(session.state, columnId, cardId))) return;
      if (saysOtherColumn(session, columnId, title)) return;
      await save(T_CARD_MOVED, { cardId, columnId, after });
    })();
  };
  const disableDrag = enableDrag(main, {
    canEdit: () => canEdit(session) && !offline && filterState.sort === "manual",
    onCardDrop: dropCard,
    // A card dropped on a phone column tab goes to the end of that column (P2-FIX-19); a card that
    // is already last there stays put and nothing is sent.
    columnTabs: {
      list: () => Array.from(tabsSlot.querySelectorAll<HTMLElement>("button.column-tab[data-column-id]")),
      onCardDrop: (cardId, columnId) => {
        const end = endOfColumn(session.state, cardId, columnId);
        if (end === null) {
          saysOtherColumn(session, columnId, columnTitleOf(columnId, inDrag));
          return;
        }
        const from = positionOf(session.state, cardId);
        if (from !== null && samePlace(from, end)) return;
        dropCard(cardId, columnId, positionToAfter(session.state, cardId, end));
      },
    },
    onColumnDrop: (columnId, after) => {
      void save(T_COLUMN_MOVED, { columnId, after });
    },
    onDragStateChange: (on, at) => {
      dragActive = on;
      inDrag = drawn;
      dropped = at;
      contentHold.release(PRESS); // the drag holds the board now
      if (!on) renderContent();
    },
  });
  // A window resized into or out of the phone layout rebuilds the board, so the tabs (or the plain
  // columns) are what the new layout needs.
  // An open menu closes first, and when the control that opened it is not in the new layout (the menu
  // of a column), the focus goes to the menu button in view (P2-FIX-53).
  const stopLayout = onLayoutChange(() => {
    const had = !nothingFocused();
    closeMenu();
    renderContent();
    if (had && nothingFocused()) boardHeader.menuButton().focus();
  });

  // The address can name the tokens page before the board is there (a reload on that page, or the
  // address opened directly).
  if (address.current() === "tokens") {
    if (session.role === "view") address.show("board");
    else openTokensPage();
  }

  return () => {
    closed = true;
    stopAddress();
    closeAll();
    boardHeader.destroy();
    stopHeaderLayout();
    stopCode();
    stopFocusWatch();
    stopLayout();
    stopTabsWatch?.();
    stopLanding();
    filterBar.destroy();
    unsub();
    stopPanelWatch();
    disableDrag();
    stopUnload();
    contentHold.destroy();
    clearInterval(todayTimer); // the daily "today" refresh stops with the board
    presence.destroy(); // no presence list or timer survives the board
  };
}
