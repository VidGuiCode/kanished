// One board column: header (title, card count, actions menu), the card list and the add-card
// form. All changes go through ctx.save as one encrypted event each.
import { checkCanCreate } from "../model/limits";
import type { BoardState, Column } from "../model/types";
import { checklistProgress, memberLabel } from "../model/derived";
import { renderAvatar } from "../ui/avatar";
import { renderIcon } from "../ui/icon";
import { renderLabelChip } from "../ui/label-chip";
import { formatDueDate } from "../model/dates";
import { isOverdue, isBlocked } from "../model/derived";
import { blockers } from "../model/dependencies";
import { MAX_CARD_TITLE, MAX_COLUMN_TITLE, T_CARD_ARCHIVED, T_CARD_CREATED, T_COLUMN_DELETED, T_COLUMN_MOVED, T_COLUMN_RENAMED, T_COLUMN_UPDATED } from "../model/types";
import { newId } from "../crypto/secrets";
import type { Role } from "../api/client";
import { canEdit } from "../room/session";
import type { RoomSession } from "../room/session";
import { confirmDialog } from "../ui/dialog";
import { h } from "../ui/dom";
import { draftErrorSlot, fieldError } from "../ui/field-error";
import type { FieldError } from "../ui/field-error";
import { focusKeySelector, isRebuilding, nothingFocused } from "../ui/focus-keep";
import { closeMenu, isMenuOpenFor, openMenu } from "../ui/menu";
import type { MenuItem, MenuOptions } from "../ui/menu";
import { checkText } from "../ui/text";
import { openCardPanel } from "./card-panel";
import { openMoveDialog } from "./move-dialog";
import { columnChoices } from "./quick-move";
import { isPhoneLayout } from "../ui/media";
import { announce } from "../ui/announce";
import { showToast } from "../ui/toast";
import { confirmColumnLimit, promptColumnLimit, saysOtherColumn } from "./column-limit";
import { offerArchiveUndo } from "./archive-undo";
import { askOverwrite, followStored, inEditorNote, renderChangedNote, wouldOverwrite } from "./card/overwrite";
import type { TextEdit } from "./card/overwrite";

// ColumnCtx is the slice of the board view a column needs.
export interface ColumnCtx {
  session: RoomSession;
  role: Role;
  state: BoardState;
  save: (type: string, data: Record<string, unknown>, eventId?: string) => Promise<boolean>;
  formOpen: (key: string) => boolean;
  setFormOpen: (key: string, open: boolean) => void;
  draft: (key: string) => string;
  setDraft: (key: string, value: string) => void;
  // A render never moves the focus by itself: ask for it, and the render that builds the field
  // takes the request (P2-FIX-04b).
  requestFocus: (key: string) => void;
  consumeFocusRequest: (key: string) => boolean;
  onCardGone: () => void;
  onManageLabels?: () => void; // the board's label manager (P2-09)
  today: string; // the board's local date, refreshed daily (P2-10)
  rerender: () => void;
}

// formError builds the error line of the inline form `key`. Its message is kept with the board's
// form drafts, so the board's rebuild on every change does not drop it (P2-FIX-21); typing in the
// field clears it, and so does closing the form.
function formError(ctx: ColumnCtx, key: string, field: HTMLElement): FieldError {
  const store = `error:${key}`;
  return fieldError(
    draftErrorSlot(
      () => ctx.draft(store),
      (message) => ctx.setDraft(store, message),
    ),
    field,
  );
}

// renameEdit is the open rename of a column. Its text, the name it started from and the name the
// person was told about live with the board's form drafts, like the text of every inline form.
function renameEdit(ctx: ColumnCtx, key: string): TextEdit {
  return {
    get value() {
      return ctx.draft(key);
    },
    set value(v: string) {
      ctx.setDraft(key, v);
    },
    get base() {
      return ctx.draft(`base:${key}`);
    },
    set base(v: string) {
      ctx.setDraft(`base:${key}`, v);
    },
    get told() {
      return ctx.draft(`told:${key}`);
    },
    set told(v: string | null) {
      ctx.setDraft(`told:${key}`, v ?? "");
    },
  };
}

// startRename opens the rename input of a column with its name, which it selects.
function startRename(ctx: ColumnCtx, col: Column): void {
  const key = `rename:${col.columnId}`;
  Object.assign(renameEdit(ctx, key), { value: col.title, base: col.title, told: null });
  ctx.setFormOpen(key, true);
  ctx.requestFocus(key);
  ctx.rerender();
}

// columnMenuItems builds the actions of one column: Rename, Move left and Move right, Done column,
// Set card limit and Delete. The column header's menu button opens them, and on a phone, where
// the header is hidden, the button at the end of the tab row does (P2-FIX-39).
export function columnMenuItems(ctx: ColumnCtx, col: Column): MenuItem[] {
  const index = ctx.state.columns.findIndex((c) => c.columnId === col.columnId);
  const last = index === ctx.state.columns.length - 1;
  const only = ctx.state.columns.length === 1;
  // Move left / Move right are hidden at the board edges (P2-16); each announces its result.
  const moveAnnounce = (toIndex: number): void => {
    announce(`Moved column “${col.title}” to position ${toIndex + 1} of ${ctx.state.columns.length}.`);
  };
  const items: MenuItem[] = [
    {
      label: "Rename",
      onSelect: () => startRename(ctx, col),
    },
  ];
  if (index > 0) {
    items.push({
      label: "Move left",
      onSelect: () => {
        const after = index >= 2 ? (ctx.state.columns[index - 2]?.columnId ?? null) : null;
        void ctx.save(T_COLUMN_MOVED, { columnId: col.columnId, after }, newId(16));
        moveAnnounce(index - 1);
      },
    });
  }
  if (!last) {
    items.push({
      label: "Move right",
      onSelect: () => {
        const after = ctx.state.columns[index + 1]?.columnId ?? null;
        void ctx.save(T_COLUMN_MOVED, { columnId: col.columnId, after }, newId(16));
        moveAnnounce(index + 1);
      },
    });
  }
  items.push(
    {
      label: "Done column",
      checked: col.done,
      hint: "Cards here no longer block other cards",
      onSelect: () => {
        void ctx.save(T_COLUMN_UPDATED, { columnId: col.columnId, done: !col.done }, newId(16));
      },
    },
    {
      label: "Set card limit…",
      onSelect: () => {
        void promptColumnLimit(ctx.session, col.columnId);
      },
    },
    {
      label: "Delete",
      disabled: only,
      danger: true,
      hint: only ? "A board needs at least one column" : undefined,
      onSelect: () => {
        void deleteColumn(ctx, col.columnId);
      },
    },
  );
  return items;
}

// The open column menu: its button, its column, and what the menu says and offers of it: the name,
// the Done mark, the place and the neighbours that Move left and Move right pass.
let shownMenu: { focusKey: string; columnId: string; title: string; looks: string } | null = null;

const looksOf = (columns: readonly Column[], columnId: string): string => {
  const at = columns.findIndex((c) => c.columnId === columnId);
  return JSON.stringify([columns[at]?.title, columns[at]?.done, at, columns[at - 1]?.columnId, columns[at + 1]?.columnId]);
};

// openColumnMenu opens the actions of a column under button.
export function openColumnMenu(ctx: ColumnCtx, col: Column, button: HTMLElement, o: MenuOptions = {}): void {
  openMenu(button, columnMenuItems(ctx, col), o);
  const focusKey = button.getAttribute("data-focus-key") ?? "";
  shownMenu = { focusKey, columnId: col.columnId, title: col.title, looks: looksOf(ctx.state.columns, col.columnId) };
}

// closeStaleColumnMenu closes the open column menu when its column was renamed, moved or deleted
// meanwhile, and says why: the person chose the actions of a column under its old name, and Delete
// must not hit another one. The board calls it after every change (P2-FIX-50).
export function closeStaleColumnMenu(columns: readonly Column[]): void {
  const shown = shownMenu;
  if (shown === null) return;
  if (!isMenuOpenFor(shown.focusKey)) {
    shownMenu = null;
    return;
  }
  if (looksOf(columns, shown.columnId) === shown.looks) return;
  shownMenu = null;
  closeMenu();
  const now = columns.find((c) => c.columnId === shown.columnId);
  const text =
    now === undefined
      ? `“${shown.title}” was deleted.`
      : now.title !== shown.title
        ? `“${shown.title}” is now “${now.title}”.`
        : "The columns changed. Open the menu again.";
  showToast({ text, alert: true });
}

// A board with more columns than this has too many rows for the sheet: "Move to…" lists them.
const MAX_QUICK_COLUMNS = 5;

// quickMoves lists "Move to <column>" for every column but the card's own.
function quickMoves(ctx: ColumnCtx, cardId: string): MenuItem[] {
  return columnChoices(ctx.session, cardId)
    .filter((c) => c.checked !== true)
    .map(({ label, onSelect }) => ({ label: `Move to ${label}`, icon: "move", onSelect }));
}

// The add-card form that has added a card since it was opened (its form key).
let addedIn: string | null = null;

// showTile scrolls a long column to the card that was just added at its end (P2-FIX-50).
function showTile(cardId: string): void {
  const tile = document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`));
  if (tile !== null && typeof tile.scrollIntoView === "function") tile.scrollIntoView({ block: "nearest" });
}

// deleteColumn deletes a column and asks first while it holds cards (FR-BOARD-02). It reads the
// column as it is now: other people add cards or rename it while the menu or the question is open,
// and a card or a name the person was not asked about brings the question again.
async function deleteColumn(ctx: ColumnCtx, columnId: string): Promise<void> {
  let agreed: readonly string[] = [];
  let name: string | null = null;
  for (;;) {
    const col = ctx.session.state.columns.find((c) => c.columnId === columnId);
    if (col === undefined) return; // someone else deleted it
    if (col.cards.every((id) => agreed.includes(id)) && (name === null || name === col.title)) break;
    agreed = col.cards;
    name = col.title;
    const n = agreed.length;
    const ok = await confirmDialog({
      title: `Delete column “${col.title}”?`,
      message:
        n === 0
          ? "It has no cards."
          : n === 1
            ? "Its 1 card is archived; you can restore it from Archived."
            : `Its ${n} cards are archived; you can restore them from Archived.`,
      confirmLabel: "Delete column",
      danger: true,
    });
    if (!ok) return;
  }
  const at = ctx.session.state.columns.findIndex((c) => c.columnId === columnId);
  if (!(await ctx.save(T_COLUMN_DELETED, { columnId }, newId(16)))) return;
  // The menu button that had the focus is gone with its column: go on with a neighbour.
  const left = ctx.session.state.columns;
  const next = left[Math.min(at, left.length - 1)];
  if (next !== undefined && nothingFocused()) {
    const key = isPhoneLayout() ? "column-tabs-menu" : `col-menu:${next.columnId}`;
    document.querySelector<HTMLElement>(focusKeySelector(key))?.focus();
  }
}

// renderColumn renders one column section. `visible` (P2-14) is the filter bar's list of visible
// card ids for this column, in display order; when given, the tiles come from it instead of the
// column's own order (the header count still counts every card).
export function renderColumn(ctx: ColumnCtx, col: Column, visible?: readonly string[] | null): HTMLElement {
  const titleId = `col-title-${col.columnId}`;
  // aria-label is the fallback name: while the title is being renamed the h2 is not rendered, so the
  // labelledby reference points at nothing (P2-REVIEW).
  const section = h("section", {
    class: "column",
    "data-column-id": col.columnId,
    "aria-labelledby": titleId,
    "aria-label": col.title,
  });

  // Header: title (or rename input), card count, menu.
  const header = h("header", { class: "column-header" });
  const renameKey = `rename:${col.columnId}`;
  if (ctx.formOpen(renameKey)) {
    const input = h("input", {
      class: "column-rename",
      type: "text",
      "aria-label": `Rename column ${col.title}`,
      "data-focus-key": `col-rename:${col.columnId}`,
    });
    const edit = renameEdit(ctx, renameKey);
    const changed = followStored(edit, col.title, "name");
    input.value = edit.value || col.title;
    const err = formError(ctx, renameKey, input);
    const commit = (byKey: boolean) => {
      const raw = input.value;
      const c = checkText(raw, MAX_COLUMN_TITLE, true, "Enter a column title.");
      if (!c.ok) {
        err.show(c.message);
        input.focus();
        return;
      }
      err.clear();
      const base = edit.base;
      const stored = ctx.state.columns.find((x) => x.columnId === col.columnId)?.title ?? col.title;
      if (wouldOverwrite(c.value, base, stored)) {
        // Someone renamed the column meanwhile. Leaving the field saves nothing then: the input
        // stays with the note. Enter asks.
        if (byKey) {
          void askOverwrite(edit, stored, "name").then((ok) => {
            if (ok && ctx.formOpen(renameKey)) commit(true);
          });
        }
        return;
      }
      ctx.setFormOpen(renameKey, false);
      ctx.setDraft(renameKey, "");
      if (c.value === stored || c.value === base) {
        ctx.rerender(); // nothing changed: just close the input
        return;
      }
      // The name stays out of the board until the save is accepted; a refusal reopens the input
      // with the typed name (P2-FIX-04b).
      void ctx.save(T_COLUMN_RENAMED, { columnId: col.columnId, title: c.value }, newId(16)).then((ok) => {
        if (!ok && !ctx.formOpen(renameKey)) {
          edit.value = raw;
          edit.base = base;
          ctx.setFormOpen(renameKey, true);
          ctx.requestFocus(renameKey);
          ctx.rerender();
        }
      });
    };
    input.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Enter") {
        ke.preventDefault();
        commit(true);
      } else if (ke.key === "Escape") {
        ke.preventDefault();
        err.clear();
        ctx.setFormOpen(renameKey, false);
        ctx.setDraft(renameKey, "");
        ctx.rerender();
      }
    });
    // A rebuild that removes this node is not the user leaving the field (D-027).
    input.addEventListener("blur", (ev) => {
      if (!isRebuilding() && !inEditorNote((ev as FocusEvent).relatedTarget)) commit(false);
    });
    input.addEventListener("input", () => ctx.setDraft(renameKey, input.value));
    header.append(input, err.el);
    if (changed) header.append(renderChangedNote(renameKey, "name", col.title, () => startRename(ctx, col)));
    queueMicrotask(() => {
      if (!ctx.consumeFocusRequest(renameKey)) return;
      input.focus();
      input.select();
    });
  } else {
    const title = h("h2", { id: titleId, class: "column-title" }, col.title);
    // A click on the name starts the rename (P2-FIX-35), as "Rename" in the column menu does; the
    // menu stays the way for the keyboard and a screen reader.
    if (canEdit(ctx.session)) {
      title.classList.add("is-editable");
      title.addEventListener("click", () => startRename(ctx, col));
    }
    header.append(title);
  }
  // Card count in the header: the plain count, or "n / limit" with a full warning (P2-13). Its
  // accessible name counts in words: "1 card", "2 cards", "1 of 1 card" (P2-FIX-24).
  const full = col.limit !== null && col.cards.length >= col.limit;
  const count = h(
    "span",
    {
      class: `column-count${full ? " is-full" : ""}`,
      "aria-label":
        col.limit === null
          ? `${col.cards.length} card${col.cards.length === 1 ? "" : "s"}`
          : `${col.cards.length} of ${col.limit} card${col.limit === 1 ? "" : "s"}${full ? ", column is full" : ""}`,
    },
    col.limit === null ? String(col.cards.length) : `${col.cards.length} / ${col.limit}`,
  );
  header.append(count);

  // A done column's tag (P2-12): the title alone must not be the only signal.
  if (col.done) {
    header.append(h("span", { class: "column-done-tag", title: "Cards here count as finished" }, "Done"));
  }

  if (canEdit(ctx.session)) {
    const menuButton = h(
      "button",
      {
        type: "button",
        class: "icon-button column-menu",
        "aria-label": `Column actions for ${col.title}`,
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "data-focus-key": `col-menu:${col.columnId}`,
      },
      "⋯",
    );
    menuButton.addEventListener("click", () => openColumnMenu(ctx, col, menuButton));
    header.append(menuButton);
  }
  section.append(header);

  // Cards: the visible order when the filter bar gave one, else the column's own.
  const list = h("ol", { class: "cards" });
  for (const cardId of visible ?? col.cards) {
    const card = ctx.state.cards[cardId];
    if (card === undefined || card.archived) continue;
    const li = h("li", { class: "card-item" });
    const btn = h(
      "button",
      {
        type: "button",
        class: "card card-open",
        "data-card-id": cardId,
        "data-focus-key": `card:${cardId}`,
      },
      col.done ? h("span", { class: "finish-star", "aria-hidden": "true" }) : null,
      h("span", { class: "card-title" }, card.title),
    );
    const meta = h("span", { class: "card-meta" });
    // The count badges start with a small icon (P2-FIX-34): a bare "1" or "2" says nothing about
    // what it counts. The icon is decoration; the badge's accessible name has the words.
    // Checklist badge on the tile (P2-06): "2/5", aria-labelled; complete when all are done.
    const progress = checklistProgress(card);
    if (progress.total > 0) {
      const badge = h(
        "span",
        {
          class: `card-checklist-badge${progress.done === progress.total ? " is-complete" : ""}`,
          "aria-label": `Checklist: ${progress.done} of ${progress.total} done`,
        },
        renderIcon("checklist"),
        `${progress.done}/${progress.total}`,
      );
      meta.append(badge);
    }
    // Comment count badge on the tile (P2-07).
    if (card.comments.length > 0) {
      meta.append(
        h(
          "span",
          { class: "card-comment-badge", "aria-label": `${card.comments.length} comment${card.comments.length === 1 ? "" : "s"}` },
          renderIcon("comment"),
          String(card.comments.length),
        ),
      );
    }
    // Link count badge on the tile (P2-11).
    if (card.links.length > 0) {
      meta.append(
        h(
          "span",
          { class: "card-link-badge", "aria-label": `${card.links.length} link${card.links.length === 1 ? "" : "s"}` },
          renderIcon("link"),
          String(card.links.length),
        ),
      );
    }
    // "Blocked" badge on the tile (P2-12): text, never colour only; N = the active blockers.
    if (isBlocked(ctx.state, cardId)) {
      const active = blockers(ctx.state, cardId).filter((b) => b.active).length;
      meta.append(
        h(
          "span",
          { class: "card-blocked-badge", "aria-label": `Blocked by ${active} card${active === 1 ? "" : "s"}` },
          renderIcon("blocked"),
          "Blocked",
        ),
      );
    }
    // Label chips on the tile (P2-09): the name is truncated with CSS; title keeps the full one.
    const chips = h("span", { class: "card-labels" });
    for (const id of card.labels) {
      const l = ctx.state.labels[id];
      if (l !== undefined) chips.append(renderLabelChip(l));
    }
    if (card.labels.length > 0) meta.append(chips);

    // Priority and due date badges on the tile (P2-10): text, never colour only. Overdue uses
    // the danger tokens.
    if (card.priority !== "none") {
      const p = card.priority;
      const label = (p[0] ?? p).toUpperCase() + p.slice(1);
      meta.append(h("span", { class: `card-priority priority-${card.priority}` }, label));
    }
    if (card.dueDate !== null) {
      const overdue = isOverdue(ctx.state, cardId, ctx.today);
      const due = formatDueDate(card.dueDate, ctx.today);
      if (overdue) {
        meta.append(
          h("span", { class: "card-due is-overdue", "aria-label": `Overdue, due ${due}` }, `Overdue · ${due}`),
        );
      } else {
        meta.append(h("span", { class: "card-due" }, `Due ${due}`));
      }
    }
    // Assignee avatars on the tile (P2-08): up to 3, then "+N"; the group names everyone.
    if (card.assignees.length > 0) {
      const names = card.assignees.map((id) => memberLabel(ctx.state, id, ctx.session.isRevoked)).join(", ");
      const group = h("span", { class: "card-assignees", "aria-label": `Assigned to ${names}` });
      for (const id of card.assignees.slice(0, 3)) {
        group.append(renderAvatar(memberLabel(ctx.state, id), id));
      }
      if (card.assignees.length > 3) {
        group.append(h("span", { class: "avatar-more" }, `+${card.assignees.length - 3}`));
      }
      meta.append(group);
    }
    if (meta.childElementCount > 0) btn.append(meta);
    // The tile is rebuilt on every change, so the panel resolves its focus target when it closes
    // (P2-FIX-04a).
    btn.addEventListener("click", () =>
      openCardPanel(ctx.session, cardId, {
        returnFocus: () => document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`)),
        onCardGone: ctx.onCardGone,
        onManageLabels: ctx.onManageLabels,
      }),
    );
    li.append(btn);
    // The tile's actions menu (P2-16): Open, Move to…, Archive — keyboard reachable.
    if (canEdit(ctx.session)) {
      const actions = h(
        "button",
        {
          type: "button",
          class: "card-actions",
          "aria-label": `Actions for ${card.title}`,
          "aria-haspopup": "menu",
          "data-focus-key": `card-actions:${cardId}`,
        },
        "⋯",
      );
      actions.addEventListener("click", () => {
        const phone = isPhoneLayout();
        const items: MenuItem[] = [
          {
            label: "Open",
            icon: phone ? "pencil" : undefined,
            onSelect: () =>
              openCardPanel(ctx.session, cardId, {
                // Back to the tile's actions menu, or the tile itself when the menu is gone.
                returnFocus: () =>
                  document.querySelector<HTMLElement>(focusKeySelector(`card-actions:${cardId}`)) ??
                  document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`)),
                onCardGone: ctx.onCardGone,
                onManageLabels: ctx.onManageLabels,
              }),
          },
          // On a phone a card cannot be dragged past the screen's edge in one move, so the sheet has
          // a row for each other column of a small board (P2-FIX-50).
          ...(phone && ctx.state.columns.length <= MAX_QUICK_COLUMNS ? quickMoves(ctx, cardId) : []),
          {
            label: "Move to…",
            icon: phone ? "sort" : undefined,
            onSelect: () => {
              void openMoveDialog(ctx.session, cardId);
            },
          },
          {
            label: "Archive",
            icon: phone ? "archive" : undefined,
            onSelect: () => {
              // The card leaves the board at once, so a line says what happened and offers the
              // way back (P2-FIX-34).
              void ctx.save(T_CARD_ARCHIVED, { cardId }, newId(16)).then((ok) => {
                if (ok) offerArchiveUndo(ctx.session, cardId);
              });
            },
          },
        ];
        openMenu(
          actions,
          items,
          phone
            ? { label: `Actions for ${card.title}`, sheet: true, head: h("div", { class: "menu-head" }, h("strong", { class: "menu-head-name" }, card.title)) }
            : {},
        );
      });
      li.append(actions);
    }
    list.append(li);
  }
  section.append(list);
  const realCount = col.cards.filter((id) => ctx.state.cards[id] !== undefined && !ctx.state.cards[id]?.archived).length;
  // "No cards yet" goes while the new-card box is open: the box is the answer to it (P2-FIX-34).
  if (realCount === 0) {
    if (!ctx.formOpen(`addcard:${col.columnId}`)) section.append(h("p", { class: "empty-note" }, "No cards yet"));
  } else if (visible !== null && visible !== undefined && visible.length === 0) {
    // The column has cards but the filter hides them all (P2-14).
    section.append(h("p", { class: "empty-note" }, "No matching cards"));
  }

  // Add card.
  if (canEdit(ctx.session)) {
    const addKey = `addcard:${col.columnId}`;
    if (ctx.formOpen(addKey)) {
      const ta = h("textarea", {
        class: "add-card-input",
        rows: 2,
        placeholder: "Card title",
        "aria-label": `New card in ${col.title}`,
        "data-focus-key": addKey,
      });
      ta.value = ctx.draft(addKey);
      const err = formError(ctx, addKey, ta);
      const add = h("button", { type: "button", class: "add-card-submit" }, "Add");
      // After the first card there is nothing left to cancel: the button says "Done". With a title
      // in the field it says "Cancel" again, because it throws that title away (P2-FIX-50).
      const leaveWord = (): string => (addedIn === addKey && ta.value.trim() === "" ? "Done" : "Cancel");
      const cancel = h("button", { type: "button", class: "add-card-cancel" }, leaveWord());
      const submit = () => {
        if (add.disabled) return;
        const raw = ta.value;
        const title = raw.replace(/\n/g, " ");
        const c = checkText(title, MAX_CARD_TITLE, true, "Enter a card title.");
        if (!c.ok) {
          err.show(c.message);
          ta.focus();
          return;
        }
        const refusal = checkCanCreate(ctx.session.state, ctx.session.limits, "card");
        if (refusal) {
          ctx.setDraft(addKey, raw);
          err.show(refusal);
          ta.focus();
          return;
        }
        err.clear();
        add.disabled = true;
        void (async () => {
          // A column WIP target still allows an explicit override.
          if (!(await confirmColumnLimit(ctx.state, col.columnId))) return;
          // The title stays in the form: it was meant for the column with the name of before.
          if (saysOtherColumn(ctx.session, col.columnId, col.title, "The card was not added.")) return;
          ta.value = "";
          const lastCard = ctx.state.columns.find((c) => c.columnId === col.columnId)?.cards.at(-1) ?? null;
          // Clear the submitted draft immediately. A refusal restores it unless the user
          // has already typed another card (P2-FIX-04b).
          ctx.setDraft(addKey, "");
          const cardId = newId(8);
          addedIn = addKey; // before the save: the board shows the card and the form at once
          const ok = await ctx.save(
            T_CARD_CREATED,
            { cardId, columnId: col.columnId, title: c.value, after: lastCard },
            newId(16),
          );
          if (ok) showTile(cardId);
          if (!ok && ctx.draft(addKey) === "") {
            ctx.setDraft(addKey, raw);
            ctx.rerender();
          }
        })().finally(() => { add.disabled = false; });
      };
      add.addEventListener("click", submit);
      cancel.addEventListener("click", () => {
        err.clear();
        ctx.setFormOpen(addKey, false);
        ctx.setDraft(addKey, "");
        ctx.rerender();
      });
      ta.addEventListener("input", () => {
        ctx.setDraft(addKey, ta.value);
        cancel.textContent = leaveWord();
      });
      ta.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" && !ke.shiftKey) {
          ke.preventDefault();
          submit();
        } else if (ke.key === "Escape") {
          ke.preventDefault();
          err.clear();
          ctx.setFormOpen(addKey, false);
          ctx.setDraft(addKey, "");
          ctx.rerender();
        }
      });
      section.append(
        h("div", { class: "add-card-form" }, ta, err.el, h("div", { class: "add-card-actions" }, add, cancel)),
      );
      // Focus the field only when nothing else is focused: a re-render while the user works
      // elsewhere (the card panel, another column) must not steal the focus.
      queueMicrotask(() => {
        if (document.activeElement === document.body || document.activeElement === null) ta.focus();
      });
    } else {
      const addBtn = h(
        "button",
        {
          type: "button",
          class: "add-card",
          "data-focus-key": addKey,
        },
        "+ Add card",
      );
      addBtn.addEventListener("click", () => {
        addedIn = null;
        ctx.setFormOpen(addKey, true);
        ctx.rerender();
      });
      section.append(addBtn);
    }
  }
  return section;
}
