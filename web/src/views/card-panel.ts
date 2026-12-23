// The card panel (a modal drawer on desktop, full screen on phones): column, title, the Markdown
// description (rendered safely with renderMarkdown), the composed card/* sections (checklist
// since P2-06) and delete. Edits are one encrypted event each through the session. A rebuild on a
// remote change keeps the focus, the caret and the scroll of the field being edited, and a refused
// save gives the typed text back (P2-FIX-04a, D-027). Text that was typed and not saved is kept as
// an in-memory draft per card and field (card/drafts.ts): closing the card or leaving an editor
// never throws it away, Escape inside an editor only leaves that editor, and the focus goes back
// to the button that opened it (P2-FIX-31).
import { messageFor } from "../api/messages";
import { renderMarkdown } from "../markdown/render";
import { MAX_CARD_TITLE, MAX_DESCRIPTION, T_CARD_ARCHIVED, T_CARD_DELETED, T_CARD_RESTORED, T_CARD_UPDATED } from "../model/types";
import { newId } from "../crypto/secrets";
import { canEdit } from "../room/session";
import type { RoomSession } from "../room/session";
import type { Card } from "../model/types";
import { announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { h, clear } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { openDrawer } from "../ui/drawer";
import { renderIcon } from "../ui/icon";
import { isTopPanel } from "../ui/panels";
import { captureFocus, captureScroll, focusKeySelector, isRebuilding, nothingFocused, rebuilding, refocus, restoreFocus } from "../ui/focus-keep";
import { renderHold } from "../ui/render-hold";
import { renderOfflineBanner } from "../ui/states";
import { checkText } from "../ui/text";
import { buildSectionContext } from "./card/context";
import { renderAssigneesSection } from "./card/assignees";
import { renderPriorityDatesSection } from "./card/dates";
import { localToday } from "../model/dates";
import { renderLabelsSection } from "./card/labels";
import { renderChecklistSection } from "./card/checklist";
import { renderLinksSection } from "./card/links";
import { renderDependenciesSection } from "./card/dependencies";
import { renderCommentsSection } from "./card/comments";
import { renderHistorySection } from "./card/history";
import { applyPendingFocus, focusAfterRender, setPanelHost } from "./card/panel-host";
import { clearCardDrafts, clearDraft, getDraft, getDraftBase, renderDraftNote, setDraft } from "./card/drafts";
import { askOverwrite, followStored, inEditorNote, missesDraft, renderChangedNote, wouldOverwrite } from "./card/overwrite";
import type { TextEdit } from "./card/overwrite";
import { isPhoneLayout, onLayoutChange } from "../ui/media";
import { isMenuOpenFor, openMenu } from "../ui/menu";
import { columnChoices } from "./quick-move";
import { openMoveDialog } from "./move-dialog";
import { confirmColumnLimit } from "./column-limit";
import { offerArchiveUndo } from "./archive-undo";

export type CardPanelOpts = {
  // returnFocus is the element that takes the focus when the panel closes, or a function that
  // returns it: the board rebuilds its tiles on every change, so a kept element is often detached
  // by the time the panel closes (P2-FIX-04a).
  returnFocus: HTMLElement | (() => HTMLElement | null);
  onClose?: () => void;
  onCardGone?: () => void;
  onManageLabels?: () => void; // the board's label manager (P2-09)
};

// current keeps the open panel's options too: a card opened from inside the panel (a blocker, a
// blocked card) must behave like the panel it came from (P2-FIX-06).
let current: { panel: HTMLElement; unsub: () => void; close: () => void; opts: CardPanelOpts } | null = null;

function columnTitle(session: RoomSession, cardId: string): string {
  const card = session.state.cards[cardId];
  const col = session.state.columns.find((c) => c.columnId === card?.columnId);
  return col?.title ?? "";
}

// openCardPanel opens the panel for cardId. One panel at a time; opening another replaces it.
export function openCardPanel(session: RoomSession, cardId: string, opts: CardPanelOpts): void {
  current?.close();

  const titleId = "card-panel-title";
  const panel = h("aside", {
    class: "card-panel",
    role: "dialog",
    "aria-labelledby": titleId,
    // The fallback name while the title is being edited and the h2 is not rendered (P2-REVIEW).
    "aria-label": session.state.cards[cardId]?.title ?? "Card",
  });
  // On a phone the panel is a full-screen sheet (P2-19b), and the board behind it must not scroll
  // at all. A phone that is turned with a card open changes the layout under it (P2-FIX-50).
  const applyLayout = (phone: boolean): void => {
    panel.classList.toggle("card-panel-sheet", phone);
    document.body.classList.toggle("sheet-open", phone);
  };
  applyLayout(isPhoneLayout());
  const stopLayout = onLayoutChange(applyLayout);

  // Unsaved edit state survives re-renders (the session notifies on every load), and so does the
  // editor's error message (P2-FIX-21).
  // `restored` is true while the editor shows a draft from an earlier visit; it then carries the
  // note that says so (P2-FIX-31).
  type Editing = TextEdit & { field: "title" | "description"; message: string; restored: boolean };
  let editing: Editing | null = null;
  // storedText is what the room holds for a field now. A handler asks for it when it runs: the
  // card of its render can be older while the panel waits with a rebuild.
  const storedText = (field: Editing["field"]): string => session.state.cards[cardId]?.[field] ?? "";
  // openEditor is an editor with the field's draft, or with the stored text.
  const openEditor = (field: Editing["field"]): Editing => {
    const draft = getDraft(session, cardId, field);
    const base = getDraftBase(session, cardId, field) ?? storedText(field);
    return { field, value: draft ?? base, base, told: null, message: "", restored: draft !== undefined };
  };
  // A card that still holds unsaved text opens with that text in its editor again. The
  // description goes first: the two share one editor slot, and the title's draft stays kept.
  if (canEdit(session)) {
    const withDraft = (["description", "title"] as const).find((field) => getDraft(session, cardId, field) !== undefined);
    if (withDraft !== undefined) editing = openEditor(withDraft);
  }
  // The editor to focus on the next render — only the render that opened it moves the focus, so a
  // remote change does not steal it back (P2-FIX-04a).
  let focusRequest: "title" | "description" | null = null;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(refresh); // the 60 s refresh of the relative times stops with the panel
    hold.destroy();
    stopLayout();
    setPanelHost(null); // every section resets its unsaved state and its pickers
    unsub();
    // The drawer takes the panel out of the document and gives the page back, before the focus
    // goes to the opener: an inert tile cannot take it (P2-FIX-30).
    closeDrawer();
    document.body.classList.remove("sheet-open");
    document.removeEventListener("keydown", onKeyDown);
    if (current?.panel === panel) current = null;
    const target = typeof opts.returnFocus === "function" ? opts.returnFocus() : opts.returnFocus;
    // The tile may have been rebuilt away; then the board itself takes the focus back.
    if (!refocus(target, null)) document.querySelector<HTMLElement>("main.board")?.focus();
    opts.onClose?.();
  };
  // The panel is a modal drawer (ui/drawer.ts, P2-FIX-30): the drawer puts it into document.body
  // on top of an open side panel (P2-FIX-05), with the backdrop under it, makes the rest of the
  // page inert and registers the close, so leaving the room closes the panel.
  const closeDrawer = openDrawer(panel, close);
  // Escape closes the panel — in the bubble phase, so a section (an open edit, the assignee
  // picker) or a dialog can handle Escape itself with preventDefault first.
  const onKeyDown = (ev: Event) => {
    const ke = ev as KeyboardEvent;
    if (ke.key !== "Escape") return;
    if (ke.defaultPrevented) return; // handled by a section or a dialog
    // A panel opened after this one is on top and answers Escape itself (P2-FIX-05).
    if (!isTopPanel(panel)) return;
    ke.preventDefault();
    close();
  };
  document.addEventListener("keydown", onKeyDown);

  let sendErrorCode: string | null = null;
  let parked: ReturnType<typeof captureFocus> = null;
  // save sends one event; false means the session refused it locally (offline, ignored, bad
  // request, no member) and the caller keeps the text in the editor.
  const save = async (type: string, data: Record<string, unknown>, eventId?: string): Promise<boolean> => {
    sendErrorCode = null;
    const res = await session.send(type, data, eventId ?? newId(16));
    if (!res.ok) {
      sendErrorCode = res.code;
      // Spoken once, here: the line below is plain text, because every render builds it again and
      // a rebuilt role="alert" is read again (P2-FIX-27).
      announceAlert(messageFor(res.code));
      render();
      return false;
    }
    return true;
  };

  // renderWhere says where the card is. Who may edit gets a button that moves the card to another
  // column (P2-FIX-50). An archived card is in no column: the line says where it was (P2-FIX-35).
  const renderWhere = (card: Card, editable: boolean): HTMLElement => {
    const column = columnTitle(session, cardId);
    if (card.archived) {
      return h("p", { class: "card-panel-column" }, column !== "" ? `Was in ${column}` : "Was in a deleted column");
    }
    if (!editable) return h("p", { class: "card-panel-column" }, `In ${column}`);
    const button = h(
      "button",
      {
        type: "button",
        class: "card-panel-column quiet-button",
        "aria-haspopup": "menu",
        "aria-expanded": String(isMenuOpenFor("panel:column")),
        title: "Move to another column",
        "data-focus-key": "panel:column",
      },
      h("span", { class: "card-panel-column-name" }, `In ${column}`),
      renderIcon("chevron-down"),
    );
    button.addEventListener("click", () => {
      openMenu(button, columnChoices(session, cardId), { label: "Column", className: "menu-solid", sheet: isPhoneLayout() });
    });
    return button;
  };

  const render = () => {
    const card = session.state.cards[cardId];
    if (card === undefined) {
      clearCardDrafts(session, cardId); // nothing can take the text of a card that is gone
      opts.onCardGone?.();
      close();
      return;
    }
    if (hold.skip()) return; // a conversion, a typed date or a press goes on: render after it
    // An archived card keeps its panel (P2-13): it renders with the archived banner below.
    // The rebuild happens on every remote change, so the field being edited keeps its focus, its
    // caret and its scroll (P2-FIX-04a) and its blur handler ignores the blur of the rebuild.
    // The panel keeps its own scroll position too (P2-FIX-35).
    let snap = captureFocus(panel);
    // Offline the edit controls go, and the focus waits on Close. Back online it returns to the
    // field it was in, unless the person went somewhere else meanwhile (P2-FIX-50).
    if (parked !== null && snap?.key === "panel:close") snap = parked;
    parked = null;
    const scrollBack = captureScroll(panel);
    rebuilding(() => clear(panel));
    if (sendErrorCode !== null) {
      panel.append(h("p", { class: "state-error" }, messageFor(sendErrorCode)));
    }
    // The panel covers the board's banner on a phone, so it carries the offline state itself.
    if (session.status === "offline") panel.append(renderOfflineBanner(session.pendingCount));
    // Every control of the panel follows the connection too, not only the sections'. An editor
    // that is already open stays open (its text is kept) and comes back offline.
    const editable = canEdit(session) && session.status !== "offline";

    // An archived card says so first (P2-13, P2-FIX-35): the notice and Restore come before the
    // title and every other control, so nobody edits it as if it were on the board. The panel
    // stays open after a restore.
    if (card.archived) {
      const banner = h("div", { class: "archived-banner" }, h("p", {}, "This card is archived."));
      if (editable) {
        const restore = h(
          "button",
          { type: "button", class: "archived-banner-restore secondary-button", "data-focus-key": "panel:restore" },
          "Restore",
        );
        restore.addEventListener("click", () => {
          void (async () => {
            // The target column may be full — confirm first, like every restore (P2-13).
            let target = session.state.columns.find((c) => c.columnId === card.columnId)?.columnId;
            if (target === undefined) target = session.state.columns[0]?.columnId;
            if (target === undefined) return;
            if (!(await confirmColumnLimit(session.state, target))) return;
            // The banner and its button go with the restore: Close takes the focus. A refused
            // restore leaves the button, and the focus on it.
            focusAfterRender("panel:close");
            const ok = await save(T_CARD_RESTORED, { cardId });
            if (!ok) panel.querySelector<HTMLElement>(focusKeySelector("panel:restore"))?.focus();
          })();
        });
        banner.append(restore);
      }
      panel.append(banner);
    }

    const closeBtn = h(
      "button",
      { type: "button", class: "card-panel-close icon-button", "aria-label": "Close", "data-focus-key": "panel:close" },
      "×",
    );
    closeBtn.addEventListener("click", close);
    // The top bar stays in view while the card scrolls: where the card is, and Close. The title is
    // under it and scrolls away: a long title used to cover half a phone (P2-FIX-50).
    panel.append(h("div", { class: "card-panel-top" }, renderWhere(card, editable), closeBtn));
    const heading = h("div", { class: "card-panel-heading" });

    // A refused text came back into the field of the open editor.
    if (editing !== null && missesDraft(editing, getDraft(session, cardId, editing.field))) editing = openEditor(editing.field);

    // Title: h2, or an input while editing.
    if (editing?.field === "title") {
      const mine = editing;
      const changed = followStored(mine, card.title, "title");
      const input = h("input", {
        class: "card-panel-title-input",
        type: "text",
        "aria-label": "Card title",
        "data-focus-key": "panel:title",
      });
      input.value = editing.value;
      const err = fieldError(editing, input);
      // byKey: Enter saved it, so the focus goes back to "Edit title". A blur saved it because the
      // person went somewhere else, and the focus stays there.
      const commit = (byKey: boolean) => {
        const c = checkText(input.value, MAX_CARD_TITLE, true, "Enter a card title.");
        if (!c.ok) {
          err.show(c.message);
          return;
        }
        const stored = storedText("title");
        if (wouldOverwrite(c.value, mine.base, stored)) {
          // Someone renamed the card meanwhile. Leaving the field saves nothing then: the editor
          // stays with the note. Enter asks.
          mine.value = input.value;
          render();
          if (byKey) {
            void askOverwrite(mine, stored, "title").then((ok) => {
              if (ok && !closed && editing === mine) commit(true);
            });
          }
          return;
        }
        const draft: Editing = { ...mine, value: input.value, message: "", restored: false };
        editing = null;
        clearDraft(session, cardId, "title");
        if (byKey) focusAfterRender("panel:edit-title");
        if (c.value !== stored && c.value !== mine.base) {
          void save(T_CARD_UPDATED, { cardId, title: c.value }).then((ok) => {
            // A refused save gives the editor back with the typed text (P2-FIX-04a).
            if (ok || editing !== null) return;
            setDraft(session, cardId, "title", draft.value, draft.base);
            editing = draft;
            focusRequest = "title";
            render();
          });
        } else render();
      };
      input.addEventListener("input", () => {
        mine.value = input.value;
        setDraft(session, cardId, "title", input.value, mine.base);
      });
      input.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter") {
          ke.preventDefault();
          commit(true);
        } else if (ke.key === "Escape") {
          // Escape leaves the editor and nothing else; the typed text stays as a draft (P2-FIX-31).
          ke.preventDefault();
          setDraft(session, cardId, "title", input.value, mine.base);
          editing = null;
          focusAfterRender("panel:edit-title");
          render();
        }
      });
      // Chromium fires blur when the rebuild removes the input; that blur is not the user leaving
      // the field and must not save a half-typed title (P2-FIX-04a). A blur towards the button of a
      // note must not save the text the person is about to drop, and one towards a dialog must not
      // answer its question. A panel that closes with the field in it keeps the text as a draft.
      input.addEventListener("blur", (ev) => {
        if (closed || isRebuilding()) return;
        if (inEditorNote((ev as FocusEvent).relatedTarget)) return;
        commit(false);
      });
      const titleRow = h("div", { class: "card-panel-title-row" }, input, err.el);
      const takeStored = (): void => {
        clearDraft(session, cardId, "title");
        editing = openEditor("title");
        focusRequest = "title";
        render();
      };
      if (changed) titleRow.append(renderChangedNote("title", "title", card.title, takeStored));
      else if (mine.restored) titleRow.append(renderDraftNote("title", takeStored));
      heading.append(titleRow);
      if (focusRequest === "title") {
        focusRequest = null;
        queueMicrotask(() => {
          input.focus();
          input.select();
        });
      }
    } else {
      const title = h("h2", { id: titleId, class: "card-panel-title" }, card.title);
      heading.append(title);
      if (editable) {
        const startEdit = () => {
          editing = openEditor("title");
          focusRequest = "title";
          render();
        };
        // A click on the title starts the edit too (P2-FIX-35). The title is no button: the
        // "Edit title" button next to it is the way for the keyboard and a screen reader. A click
        // that ends a text selection is not a wish to edit.
        title.classList.add("is-editable");
        title.addEventListener("click", () => {
          if ((window.getSelection()?.toString() ?? "") !== "") return;
          startEdit();
        });
        const editTitle = h(
          "button",
          {
            type: "button",
            class: "card-panel-edit-title icon-button",
            "aria-label": "Edit title",
            title: "Edit title",
            "data-focus-key": "panel:edit-title",
          },
          renderIcon("pencil"),
        );
        editTitle.addEventListener("click", startEdit);
        heading.append(editTitle);
      }
    }
    panel.append(heading);

    // Description: rendered Markdown, or the edit form. "Edit" stands beside the heading.
    const descHead = h("div", { class: "card-section-head" }, h("h3", {}, "Description"));
    panel.append(descHead);
    if (editing?.field === "description") {
      const mine = editing;
      const changed = followStored(mine, card.description, "description");
      const ta = h("textarea", {
        class: "card-panel-desc-input",
        rows: 10,
        "aria-label": "Description (Markdown)",
        "data-focus-key": "panel:desc",
      });
      ta.value = editing.value;
      const err = fieldError(editing, ta);
      const saveBtn = h("button", { type: "button", class: "card-panel-save", "data-focus-key": "panel:save" }, "Save");
      const cancelBtn = h("button", { type: "button", class: "card-panel-cancel secondary-button", "data-focus-key": "panel:cancel" }, "Cancel");
      // The button that opened the editor takes the focus when the editor goes (P2-FIX-31): "Edit"
      // under a description, "Add a description" on a card without one.
      const focusOpener = () => focusAfterRender("panel:edit-desc", "panel:add-desc");
      const doSave = () => {
        const c = checkText(ta.value, MAX_DESCRIPTION, false);
        if (!c.ok) {
          err.show("Description is too long (20 000 characters max).");
          return;
        }
        const value = mine.value;
        const stored = storedText("description");
        if (wouldOverwrite(value, mine.base, stored)) {
          void askOverwrite(mine, stored, "description").then((ok) => {
            if (ok && !closed && editing === mine) doSave();
          });
          return;
        }
        const draft: Editing = { ...mine, message: "", restored: false };
        editing = null;
        clearDraft(session, cardId, "description");
        focusOpener();
        if (value !== stored && value !== mine.base) {
          void save(T_CARD_UPDATED, { cardId, description: value }).then((ok) => {
            if (ok || editing !== null) return;
            setDraft(session, cardId, "description", draft.value, draft.base);
            editing = draft;
            focusRequest = "description";
            render();
          });
        } else render();
      };
      ta.addEventListener("input", () => {
        mine.value = ta.value;
        setDraft(session, cardId, "description", ta.value, mine.base);
      });
      saveBtn.addEventListener("click", doSave);
      // Cancel is the person's word that the text can go; Escape only leaves the editor.
      cancelBtn.addEventListener("click", () => {
        clearDraft(session, cardId, "description");
        editing = null;
        focusOpener();
        render();
      });
      const editor = h("div", { class: "card-panel-desc-editor" }, ta, err.el);
      const takeStored = (): void => {
        clearDraft(session, cardId, "description");
        editing = openEditor("description");
        focusRequest = "description";
        render();
      };
      if (changed) editor.append(renderChangedNote("description", "description", card.description, takeStored));
      else if (mine.restored) editor.append(renderDraftNote("description", takeStored));
      editor.append(
        h("p", { class: "hint" }, "Markdown: **bold**, *italic*, `code`, lists, links"),
        h("div", { class: "card-panel-actions" }, saveBtn, cancelBtn),
      );
      // Escape anywhere in the editor (the text box, Save, Cancel) leaves the editor and keeps the
      // card open and the text as a draft, as in every other editor of the panel (P2-FIX-31).
      editor.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key !== "Escape" || ke.defaultPrevented) return;
        ke.preventDefault();
        setDraft(session, cardId, "description", ta.value, mine.base);
        editing = null;
        focusOpener();
        render();
      });
      panel.append(editor);
      if (focusRequest === "description") {
        focusRequest = null;
        queueMicrotask(() => ta.focus());
      }
    } else {
      if (card.description.trim() === "") {
        if (editable) {
          const addDesc = h(
            "button",
            { type: "button", class: "card-panel-add-desc muted-button", "data-focus-key": "panel:add-desc" },
            "Add a description",
          );
          addDesc.addEventListener("click", () => {
            editing = openEditor("description");
            focusRequest = "description";
            render();
          });
          panel.append(addDesc);
        }
      } else {
        const md = h("div", { class: "md" });
        md.append(renderMarkdown(card.description));
        panel.append(md);
        if (editable) {
          const edit = h(
            "button",
            { type: "button", class: "card-panel-edit-desc quiet-button", "aria-label": "Edit description", "data-focus-key": "panel:edit-desc" },
            "Edit",
          );
          edit.addEventListener("click", () => {
            editing = openEditor("description");
            focusRequest = "description";
            render();
          });
          descHead.append(edit);
        }
      }
    }

    // The composed sections of the panel in the fixed order of context.ts: priority and dates
    // (P2-10), assignees (P2-08), labels (P2-09), checklist (P2-06), comments (P2-07).
    const ctx = buildSectionContext(session, cardId);
    if (ctx !== null) panel.append(renderPriorityDatesSection(ctx, localToday()));
    if (ctx !== null) panel.append(renderAssigneesSection(ctx));
    if (ctx !== null) panel.append(renderLabelsSection(ctx));
    if (ctx !== null) panel.append(renderChecklistSection(ctx));
    if (ctx !== null) panel.append(renderLinksSection(ctx));
    if (ctx !== null) panel.append(renderDependenciesSection(ctx));

    // The comments section (P2-07), after the checklist.
    if (ctx !== null) panel.append(renderCommentsSection(ctx, () => Date.now()));

    // The history section (P2-15), after the comments; the panel's 60 s refresh updates the
    // relative times of both.
    if (ctx !== null) panel.append(renderHistorySection(ctx, () => Date.now()));

    // The card's own actions sit in one row with the normal gap, after every section (P2-FIX-23).
    // The row stays at the lower edge of the drawer while the card scrolls (P2-FIX-40).
    const footer = h("div", { class: "card-panel-footer" });

    // Move to… (P2-16): the keyboard-accessible move, also available while the board is sorted.
    if (editable && !card.archived) {
      const moveTo = h(
        "button",
        { type: "button", class: "card-panel-move secondary-button", "data-focus-key": "panel:move" },
        renderIcon("move"),
        "Move to…",
      );
      moveTo.addEventListener("click", () => {
        void openMoveDialog(session, cardId);
      });
      footer.append(moveTo);
    }

    // Archive (P2-13): reversible, so no confirm; the panel closes and the focus goes to the
    // next card tile in the column, or the column's "Add card" button.
    if (editable && !card.archived) {
      const archive = h(
        "button",
        { type: "button", class: "card-panel-archive secondary-button", "data-focus-key": "panel:archive" },
        renderIcon("archive"),
        "Archive",
      );
      archive.addEventListener("click", () => {
        const columnId = card.columnId;
        void save(T_CARD_ARCHIVED, { cardId }).then((ok) => {
          if (!ok) return; // the refusal message stays in the panel
          close();
          // The board re-rendered without this tile: the column's first tile, or its add form.
          const col = Array.from(document.querySelectorAll("section.column")).find(
            (c) => c.getAttribute("data-column-id") === columnId,
          );
          const tile = col?.querySelector(".card");
          const add = col?.querySelector(".add-card");
          const target = tile instanceof HTMLElement ? tile : add instanceof HTMLElement ? add : null;
          target?.focus();
          // The card left the board: say so and offer the way back (P2-FIX-34).
          offerArchiveUndo(session, cardId);
        });
      });
      footer.append(archive);
    }

    // Delete.
    if (editable) {
      const del = h(
        "button",
        { type: "button", class: "card-panel-delete danger danger-button", "data-focus-key": "panel:delete" },
        "Delete card",
      );
      del.addEventListener("click", () => {
        void confirmDialog({
          title: "Delete card?",
          message: `“${card.title}” will be deleted for everyone. This cannot be undone.`,
          confirmLabel: "Delete card",
          danger: true,
        }).then((ok) => {
          if (!ok) return;
          void save(T_CARD_DELETED, { cardId }).then((deleted) => {
            if (deleted) close();
          });
        });
      });
      footer.append(del);
    }
    if (footer.childElementCount > 0) panel.append(footer);

    // Give the panel its scroll position and the field being edited its focus, caret and scroll
    // back (P2-FIX-04a).
    scrollBack();
    restoreFocus(panel, snap);
    // An editor that just closed hands the focus to the button that opened it (P2-FIX-31).
    applyPendingFocus(panel);
    // The control that had the focus is gone: the focus stays in the panel.
    if (snap !== null && nothingFocused()) {
      closeBtn.focus({ preventScroll: true });
      if (session.status === "offline") parked = snap;
    }
  };

  const hold = renderHold(panel, () => render(), { press: true });
  const unsub = session.subscribe((e) => {
    // "status" too: the panel hides its edit controls offline and shows them again on reconnect,
    // without waiting for the next room change (P2-FIX-04a).
    if (e.kind === "state" || e.kind === "rejected" || e.kind === "status") render();
  });
  current = { panel, unsub, close, opts };
  setPanelHost({ rerender: render, openLabelManager: opts.onManageLabels ?? null, hold });
  // The 60 s refresh of the relative times belongs to the panel now, not to the comments section.
  const refresh = setInterval(render, 60_000);
  render();
  (panel.querySelector(".card-panel-close") as HTMLElement | null)?.focus();
}

// openRelatedCard opens another card from inside the open panel (a blocker or a blocked card) and
// keeps the panel's own callbacks: a card deleted by someone else still reports it, and "Manage
// labels" still opens the board's label manager (P2-FIX-06).
export function openRelatedCard(session: RoomSession, cardId: string): void {
  const onCardGone = current?.opts.onCardGone;
  const onManageLabels = current?.opts.onManageLabels;
  openCardPanel(session, cardId, {
    returnFocus: () => document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`)),
    onCardGone,
    onManageLabels,
  });
}
