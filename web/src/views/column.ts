// One board column: header (title, card count, actions menu), the card list and the add-card
// form. All changes go through ctx.save as one encrypted event each.
import { columnOf } from "../model/records";
import { checkCanCreate } from "../model/limits";
import type { BoardState, Card, Column } from "../model/types";
import { checklistProgress, isOverdue, memberLabel } from "../model/derived";
import { renderAvatar } from "../ui/avatar";
import { renderIcon } from "../ui/icon";
import { renderLabelChip } from "../ui/label-chip";
import { addDays, formatDueDate } from "../model/dates";
import { paperOf } from "../model/paper";
import { blockers } from "../model/dependencies";
import { MAX_CARD_TITLE, MAX_COLUMN_TITLE, T_CARD_ARCHIVED, T_CARD_CREATED, T_COLUMN_DELETED, T_COLUMN_MOVED, T_COLUMN_RENAMED, T_COLUMN_UPDATED } from "../model/types";
import { newId } from "../crypto/secrets";
import type { Role } from "../api/client";
import { canEdit } from "../room/session";
import type { RoomSession } from "../room/session";
import { confirmDialog } from "../ui/dialog";
import { h, textButton, type Child } from "../ui/dom";
import { draftErrorSlot, fieldError } from "../ui/field-error";
import type { FieldError } from "../ui/field-error";
import { focusKeySelector, isRebuilding, nothingFocused } from "../ui/focus-keep";
import { onEnter, onEscape, withoutShift } from "../ui/keys";
import { closeMenu, isMenuOpenFor, menuHead, moreButton, openMenu } from "../ui/menu";
import type { MenuItem, MenuOptions } from "../ui/menu";
import { capital, checkText, countWords } from "../ui/text";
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

// What a Done column is, in its menu and under the pointer on its tag.
const DONE_MEANS = "Cards here count as finished";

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
  onManageLabels?: (cardId: string) => void; // the board's label manager (P2-09)
  today: string; // the board's local date, refreshed daily (P2-10)
  rerender: () => void;
  clearFilters: () => void;
}

// formError builds the error line of the inline form `key`. Its message is kept with the board's
// form drafts, so the board's rebuild on every change does not drop it (P2-FIX-21); typing in the
// field clears it, and so does closing the form.
export function formError(ctx: ColumnCtx, key: string, field: HTMLElement): FieldError {
  const store = `error:${key}`;
  return fieldError(
    draftErrorSlot(
      () => ctx.draft(store),
      (message) => ctx.setDraft(store, message),
    ),
    field,
  );
}

// closeForm closes the inline form `key` and gives up what was typed in it.
export function closeForm(ctx: ColumnCtx, key: string): void {
  ctx.setFormOpen(key, false);
  ctx.setDraft(key, "");
  ctx.setDraft(`error:${key}`, "");
  ctx.rerender();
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
  const items: MenuItem[] = [
    {
      label: "Rename",
      onSelect: () => startRename(ctx, col),
    },
  ];
  // Move left / Move right are hidden at the board edges (P2-16); each announces its result.
  // after is the place in the row of the column it goes behind, -1 for the first place.
  const move = (label: string, after: number, to: number): void => {
    items.push({
      label,
      onSelect: () => {
        const afterId = ctx.state.columns[after]?.columnId ?? null;
        void ctx.save(T_COLUMN_MOVED, { columnId: col.columnId, after: afterId }, newId(16));
        announce(`Moved column “${col.title}” to position ${to + 1} of ${ctx.state.columns.length}.`);
      },
    });
  };
  if (index > 0) move("Move left", index - 2, index - 1);
  if (!last) move("Move right", index + 1, index + 1);
  items.push(
    {
      label: "Done column",
      checked: col.done,
      hint: DONE_MEANS,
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

// showTile scrolls a long column to the card that was just added at its end (P2-FIX-50). A card that the
// filter hides would seem to be lost, so a line says where it is and how to see it.
function showTile(ctx: ColumnCtx, cardId: string): void {
  const find = (): HTMLElement | null => document.querySelector(focusKeySelector(`card:${cardId}`));
  if (find() === null && ctx.state.cards[cardId]?.archived === false) {
    const onSelect = (): void => {
      ctx.clearFilters();
      find()?.focus(); // which scrolls to it
    };
    showToast({ text: "Card added. The filter hides it.", action: { label: "Clear filters", onSelect } });
  }
  find()?.scrollIntoView?.({ block: "nearest" });
}

// deleteColumn deletes a column and asks first while it holds cards (FR-BOARD-02). It reads the
// column as it is now: other people add cards or rename it while the menu or the question is open,
// and a card or a name the person was not asked about brings the question again.
async function deleteColumn(ctx: ColumnCtx, columnId: string): Promise<void> {
  let agreed: readonly string[] = [];
  let name: string | null = null;
  for (;;) {
    const col = columnOf(ctx.session.state, columnId);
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

// tileMeta renders the badges under the title of a tile, nothing when there are none.
function tileMeta(ctx: ColumnCtx, cardId: string, card: Card): HTMLElement[] {
  const badges: HTMLElement[] = [];
  const badge = (look: string, words: string, ...children: Child[]): void => void badges.push(h("span", { class: look, "aria-label": words }, ...children));
  // The count badges start with a small icon (P2-FIX-34): a bare "1" or "2" says nothing about
  // what it counts. The icon is decoration; the badge's accessible name has the words.
  // Checklist badge on the tile (P2-06): "2/5", aria-labelled; complete when all are done.
  const { done, total } = checklistProgress(card);
  if (total > 0) {
    badge(`card-checklist-badge${done === total ? " is-complete" : ""}`, `Checklist: ${done} of ${total} done`, renderIcon("checklist"), `${done}/${total}`);
  }
  // The counts of comments (P2-07) and links (P2-11).
  for (const [what, n] of [["comment", card.comments.length], ["link", card.links.length]] as const) {
    if (n > 0) badge(`card-${what}-badge`, countWords(n, what), renderIcon(what), n);
  }
  // "Blocked" badge on the tile (P2-12): text, never colour only; it counts the active blockers.
  const active = blockers(ctx.state, cardId).filter((b) => b.active).length;
  if (active > 0) badge("card-blocked-badge", `Blocked by ${countWords(active, "card")}`, renderIcon("blocked"), "Blocked");
  // Label chips on the tile (P2-09): the name is truncated with CSS; title keeps the full one.
  if (card.labels.length > 0) {
    badges.push(h("span", "card-labels", ...card.labels.flatMap((id) => ctx.state.labels[id] ?? []).map((l) => renderLabelChip(l))));
  }
  // Priority and due date badges on the tile (P2-10): text, never colour only. Overdue uses
  // the danger tokens, and what is due today the warning tokens.
  if (card.priority !== "none") badges.push(h("span", `card-priority priority-${card.priority}`, capital(card.priority)));
  if (card.dueDate !== null) {
    const due = formatDueDate(card.dueDate, ctx.today);
    if (isOverdue(ctx.state, cardId, ctx.today)) badge("card-due is-near is-overdue", `Overdue, due ${due}`, `Overdue · ${due}`);
    // The day before tomorrow that is not over: today, unless the card is finished.
    else if (isOverdue(ctx.state, cardId, addDays(ctx.today, 1))) badges.push(h("span", "card-due is-near", `Due ${due}`));
    else badges.push(h("span", "card-due", `Due ${due}`));
  }
  // Assignee avatars on the tile (P2-08): up to 3, then "+N"; the group names everyone.
  const { assignees } = card;
  if (assignees.length > 0) {
    badge(
      "card-assignees",
      `Assigned to ${assignees.map((id) => memberLabel(ctx.state, id, ctx.session.isRevoked)).join(", ")}`,
      ...assignees.slice(0, 3).map((id) => renderAvatar(memberLabel(ctx.state, id), id)),
      assignees.length > 3 && h("span", "avatar-more", `+${assignees.length - 3}`),
    );
  }
  return badges.length > 0 ? [h("span", "card-meta", ...badges)] : [];
}

// renderColumn renders one column section. `visible` (P2-14) is the filter bar's list of visible
// card ids for this column, in display order; when given, the tiles come from it instead of the
// column's own order, and the header counts them.
export function renderColumn(ctx: ColumnCtx, col: Column, visible?: readonly string[] | null): HTMLElement {
  const titleId = `col-title-${col.columnId}`;
  // aria-label is the fallback name: while the title is being renamed the h2 is not rendered, so the
  // labelledby reference points at nothing (P2-REVIEW).
  const section = h("section", {
    class: "column",
    "data-column-id": col.columnId,
    "data-paper": col.done ? "done" : paperOf(col.columnId),
    "aria-labelledby": titleId,
    "aria-label": col.title,
  });

  // Header: title (or rename input), card count, menu.
  const header = h("header", "column-header");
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
      const c = checkText(raw, MAX_COLUMN_TITLE, raw !== edit.base, "Enter a column title.");
      if (!c.ok) {
        err.show(c.message);
        input.focus();
        return;
      }
      err.clear();
      const base = edit.base;
      const stored = columnOf(ctx.state, col.columnId)?.title ?? col.title;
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
    onEnter(input, () => commit(true));
    onEscape(input, () => closeForm(ctx, renameKey));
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
  // While a filter is on, a plain count says how many cards are shown; a limit counts them all, as on
  // the tabs of a phone.
  const shown = (visible ?? col.cards).filter((id) => ctx.state.cards[id]?.archived === false);
  const full = col.limit !== null && col.cards.length >= col.limit;
  const count = h(
    "span",
    {
      class: `column-count${full ? " is-full" : ""}`,
      "aria-label":
        col.limit === null
          ? countWords(shown.length, "card")
          : `${col.cards.length} of ${countWords(col.limit, "card")}${full ? ", column is full" : ""}`,
    },
    col.limit === null ? String(shown.length) : `${col.cards.length} / ${col.limit}`,
  );
  header.append(count);

  // A done column's tag (P2-12): the title alone must not be the only signal.
  if (col.done) {
    header.append(h("span", { class: "column-done-tag", title: DONE_MEANS }, "Done"));
  }

  if (canEdit(ctx.session)) {
    const menuButton = moreButton("column-menu", `Column actions for ${col.title}`, `col-menu:${col.columnId}`);
    menuButton.addEventListener("click", () => openColumnMenu(ctx, col, menuButton));
    header.append(menuButton);
  }
  section.append(header);

  // Cards: the visible order when the filter bar gave one, else the column's own.
  const list = h("ol", "cards");
  for (const cardId of shown) {
    const card = ctx.state.cards[cardId]!;
    const li = h("li", "card-item");
    const btn = h(
      "button",
      {
        class: "card card-open",
        "data-card-id": cardId,
        "data-focus-key": `card:${cardId}`,
      },
      col.done ? h("span", { class: "finish-star", "aria-hidden": "true" }) : null,
      h("span", "card-title", card.title),
    );
    btn.append(...tileMeta(ctx, cardId, card));
    // The tile is rebuilt on every change, so the panel resolves its focus target when it closes
    // (P2-FIX-04a): the first of the keys that is still on the page.
    const open = (...focusKeys: string[]): void => {
      openCardPanel(ctx.session, cardId, {
        returnFocus: () => {
          for (const key of focusKeys) {
            const el = document.querySelector<HTMLElement>(focusKeySelector(key));
            if (el !== null) return el;
          }
          return null;
        },
        onCardGone: ctx.onCardGone,
        onManageLabels: ctx.onManageLabels,
      });
    };
    btn.addEventListener("click", () => open(`card:${cardId}`));
    li.append(btn);
    // The tile's actions menu (P2-16): Open, Move to…, Archive — keyboard reachable.
    if (canEdit(ctx.session)) {
      const actions = h(
        "button",
        {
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
            // Back to the tile's actions menu, or the tile itself when the menu is gone.
            onSelect: () => open(`card-actions:${cardId}`, `card:${cardId}`),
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
            ? { label: `Actions for ${card.title}`, sheet: true, head: menuHead(card.title) }
            : {},
        );
      });
      li.append(actions);
    }
    list.append(li);
  }
  section.append(list);
  // "No cards yet" goes while the new-card box is open: the box is the answer to it (P2-FIX-34). Cards
  // that a filter hides are there: the filter bar says that none matches.
  if (col.cards.length + shown.length === 0 && !ctx.formOpen(`addcard:${col.columnId}`)) section.append(h("p", "empty-note", "No cards yet"));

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
      const add = textButton("Add", "add-card-submit", () => submit());
      // After the first card there is nothing left to cancel: the button says "Done". With a title
      // in the field it says "Cancel" again, because it throws that title away (P2-FIX-50).
      const leaveWord = (): string => (addedIn === addKey && ta.value.trim() === "" ? "Done" : "Cancel");
      const cancel = textButton(leaveWord(), "add-card-cancel", () => closeForm(ctx, addKey));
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
          const lastCard = columnOf(ctx.state, col.columnId)?.cards.at(-1) ?? null;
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
          if (ok) showTile(ctx, cardId);
          if (!ok && ctx.draft(addKey) === "") {
            ctx.setDraft(addKey, raw);
            ctx.setFormOpen(addKey, true); // it may be closed by now
            ctx.rerender();
          }
        })().finally(() => { add.disabled = false; });
      };
      ta.addEventListener("input", () => {
        ctx.setDraft(addKey, ta.value);
        cancel.textContent = leaveWord();
      });
      onEnter(ta, submit, withoutShift);
      // Escape only puts the box away: the title is in it again the next time. Cancel gives it up.
      onEscape(ta, () => {
        ctx.setFormOpen(addKey, false);
        ctx.setDraft(`error:${addKey}`, "");
        ctx.rerender();
      });
      section.append(
        h("div", "add-card-form", ta, err.el, h("div", "add-card-actions", add, cancel)),
      );
      // Focus the field only when nothing else is focused: a re-render while the user works
      // elsewhere (the card panel, another column) must not steal the focus.
      queueMicrotask(() => {
        if (nothingFocused()) ta.focus();
      });
    } else {
      const addBtn = textButton("+ Add card", "add-card", () => {
        addedIn = null;
        ctx.setFormOpen(addKey, true);
        ctx.rerender();
      }, addKey);
      section.append(addBtn);
    }
  }
  return section;
}
