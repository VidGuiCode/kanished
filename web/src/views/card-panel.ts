// The card panel (a modal drawer on desktop, full screen on phones): title, column, the Markdown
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
import { announceAlert } from "../ui/announce";
import { confirmDialog } from "../ui/dialog";
import { h, clear } from "../ui/dom";
import { fieldError } from "../ui/field-error";
import { openDrawer } from "../ui/drawer";
import { renderIcon } from "../ui/icon";
import { isTopPanel } from "../ui/panels";
import { captureFocus, captureScroll, focusKeySelector, isRebuilding, rebuilding, refocus, restoreFocus } from "../ui/focus-keep";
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
import { clearCardDrafts, clearDraft, getDraft, renderDraftNote, setDraft } from "./card/drafts";
import { isPhoneLayout } from "../ui/media";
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
  // On a phone the panel is a full-screen sheet (P2-19b): its own top bar stays in view while the
  // sheet scrolls, and the board behind it must not scroll at all.
  if (isPhoneLayout()) {
    panel.classList.add("card-panel-sheet");
    document.body.classList.add("sheet-open");
  }

  // Unsaved edit state survives re-renders (the session notifies on every load), and so does the
  // editor's error message (P2-FIX-21).
  // `restored` is true while the editor shows a draft from an earlier visit; it then carries the
  // note that says so (P2-FIX-31).
  type Editing = { field: "title" | "description"; value: string; message: string; restored: boolean };
  let editing: Editing | null = null;
  // A card that still holds unsaved text opens with that text in its editor again. The
  // description goes first: the two share one editor slot, and the title's draft stays kept.
  if (canEdit(session)) {
    const descDraft = getDraft(session, cardId, "description");
    const titleDraft = getDraft(session, cardId, "title");
    if (descDraft !== undefined) editing = { field: "description", value: descDraft, message: "", restored: true };
    else if (titleDraft !== undefined) editing = { field: "title", value: titleDraft, message: "", restored: true };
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
    const snap = captureFocus(panel);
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
    // The sticky top bar of the phone sheet: on the desktop it is a plain wrapper and changes
    // nothing (P2-19b).
    const top = h("div", { class: "card-panel-top" });
    top.append(closeBtn);

    // Title: h2, or an input while editing.
    if (editing?.field === "title") {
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
        const draft: Editing = { field: "title", value: input.value, message: "", restored: false };
        editing = null;
        clearDraft(session, cardId, "title");
        if (byKey) focusAfterRender("panel:edit-title");
        if (c.value !== card.title) {
          void save(T_CARD_UPDATED, { cardId, title: c.value }).then((ok) => {
            // A refused save gives the editor back with the typed text (P2-FIX-04a).
            if (ok || editing !== null) return;
            setDraft(session, cardId, "title", draft.value, card.title);
            editing = draft;
            focusRequest = "title";
            render();
          });
        } else render();
      };
      input.addEventListener("input", () => {
        if (editing !== null) editing.value = input.value;
        setDraft(session, cardId, "title", input.value, card.title);
      });
      input.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter") {
          ke.preventDefault();
          commit(true);
        } else if (ke.key === "Escape") {
          // Escape leaves the editor and nothing else; the typed text stays as a draft (P2-FIX-31).
          ke.preventDefault();
          setDraft(session, cardId, "title", input.value, card.title);
          editing = null;
          focusAfterRender("panel:edit-title");
          render();
        }
      });
      // Chromium fires blur when the rebuild removes the input; that blur is not the user leaving
      // the field and must not save a half-typed title (P2-FIX-04a). A blur towards "Discard"
      // must not save the text the person is about to drop.
      input.addEventListener("blur", (ev) => {
        if (isRebuilding()) return;
        const to = (ev as FocusEvent).relatedTarget;
        if (to instanceof Element && to.closest(".draft-note") !== null) return;
        commit(false);
      });
      const titleRow = h("div", { class: "card-panel-title-row" }, input, err.el);
      if (editing.restored) {
        titleRow.append(
          renderDraftNote("title", () => {
            clearDraft(session, cardId, "title");
            editing = { field: "title", value: card.title, message: "", restored: false };
            focusRequest = "title";
            render();
          }),
        );
      }
      top.append(titleRow);
      if (focusRequest === "title") {
        focusRequest = null;
        queueMicrotask(() => {
          input.focus();
          input.select();
        });
      }
    } else {
      const title = h("h2", { id: titleId, class: "card-panel-title" }, card.title);
      top.append(title);
      if (editable) {
        const startEdit = () => {
          const draft = getDraft(session, cardId, "title");
          editing = { field: "title", value: draft ?? card.title, message: "", restored: draft !== undefined };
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
          { type: "button", class: "card-panel-edit-title secondary-button compact-button", "data-focus-key": "panel:edit-title" },
          "Edit title",
        );
        editTitle.addEventListener("click", startEdit);
        top.append(editTitle);
      }
    }
    panel.append(top);

    // Where the card is. An archived card is in no column: the line says where it was (P2-FIX-35).
    const inColumn = columnTitle(session, cardId);
    const where = !card.archived ? `In ${inColumn}` : inColumn !== "" ? `Was in ${inColumn}` : "Was in a deleted column";
    panel.append(h("p", { class: "card-panel-column" }, where));

    // Description: rendered Markdown, or the edit form.
    panel.append(h("h3", {}, "Description"));
    if (editing?.field === "description") {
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
        const value = editing?.value ?? ta.value;
        const draft: Editing = { field: "description", value, message: "", restored: false };
        editing = null;
        clearDraft(session, cardId, "description");
        focusOpener();
        if (value !== card.description) {
          void save(T_CARD_UPDATED, { cardId, description: value }).then((ok) => {
            if (ok || editing !== null) return;
            setDraft(session, cardId, "description", draft.value, card.description);
            editing = draft;
            focusRequest = "description";
            render();
          });
        } else render();
      };
      ta.addEventListener("input", () => {
        if (editing !== null) editing.value = ta.value;
        setDraft(session, cardId, "description", ta.value, card.description);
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
      if (editing.restored) {
        editor.append(
          renderDraftNote("description", () => {
            clearDraft(session, cardId, "description");
            editing = { field: "description", value: card.description, message: "", restored: false };
            focusRequest = "description";
            render();
          }),
        );
      }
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
        setDraft(session, cardId, "description", ta.value, card.description);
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
            const draft = getDraft(session, cardId, "description");
            editing = { field: "description", value: draft ?? "", message: "", restored: draft !== undefined };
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
          const edit = h("button", { type: "button", class: "card-panel-edit-desc secondary-button compact-button", "data-focus-key": "panel:edit-desc" }, "Edit");
          edit.addEventListener("click", () => {
            const draft = getDraft(session, cardId, "description");
            editing = { field: "description", value: draft ?? card.description, message: "", restored: draft !== undefined };
            focusRequest = "description";
            render();
          });
          panel.append(edit);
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
