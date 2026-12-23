// The "Move to…" dialog (P2-16, FR-BOARD-05): pick a column and a position for a card with the
// keyboard alone. Built on ui/dialog.ts (focus trap, Escape, focus return). The confirm about a
// full target column must be able to open, so this dialog closes itself before asking.
//
// Other people change the board while the dialog is open. A position is therefore kept as the card
// it follows and not as a number, and everything is read again when Move is pressed.
import { h } from "../ui/dom";
import { openDialog } from "../ui/dialog";
import { announce } from "../ui/announce";
import { fieldError } from "../ui/field-error";
import { focusKeySelector } from "../ui/focus-keep";
import { isPhoneLayout } from "../ui/media";
import { topPanel } from "../ui/panels";
import { showToast } from "../ui/toast";
import { confirmColumnLimit } from "./column-limit";
import { quotedCardTitle } from "../model/activity";
import { positionOf } from "../model/moves";
import { getOwn } from "../model/records";
import { T_CARD_MOVED } from "../model/types";
import type { Column } from "../model/types";
import type { RoomSession } from "../room/session";

// The values of the two fixed positions; every other option's value is the id of the card before
// the position. No id has these forms (ids are 11 characters).
const TOP = "top";
const BOTTOM = "bottom";

// openMoveDialog opens the dialog for cardId and resolves when it is done (moved, cancelled or
// unchanged). Nothing is sent when the chosen position is the card's current one.
export function openMoveDialog(session: RoomSession, cardId: string): Promise<void> {
  return new Promise((resolve) => {
    const card = session.state.cards[cardId];
    if (card === undefined || card.archived) {
      resolve();
      return;
    }

    const colSelect = h("select", { class: "dialog-select", "aria-label": "Column" });
    const posSelect = h("select", { class: "dialog-select", "aria-label": "Position" });
    const err = fieldError({ message: "" }, colSelect, posSelect);

    const columnOf = (columnId: string): Column | undefined => session.state.columns.find((c) => c.columnId === columnId);
    // restOf lists the cards of a column without the moving card.
    const restOf = (columnId: string): string[] => (columnOf(columnId)?.cards ?? []).filter((id) => id !== cardId);

    const fillColumns = (preselect: string): void => {
      colSelect.replaceChildren(...session.state.columns.map((col) => h("option", { value: col.columnId }, col.title)));
      if (columnOf(preselect) !== undefined) colSelect.value = preselect;
    };

    // fillPositions rebuilds the position options for the chosen column: Top, "After “<card>”" for
    // its cards, and Bottom, which is the place after the last one. An empty column has only Top.
    const fillPositions = (preselect: string): void => {
      const rest = restOf(colSelect.value);
      const options = [h("option", { value: TOP }, "Top")];
      for (const id of rest.slice(0, -1)) {
        // A long title is cut (P2-FIX-33): the option list is never wider than the screen.
        options.push(h("option", { value: id }, `After ${quotedCardTitle(session.state.cards[id]?.title ?? "a card")}`));
      }
      if (rest.length > 0) options.push(h("option", { value: BOTTOM }, "Bottom"));
      posSelect.replaceChildren(...options);
      const want = preselect !== TOP && preselect === rest[rest.length - 1] ? BOTTOM : preselect;
      posSelect.value = options.some((o) => o.value === want) ? want : TOP;
    };

    // afterOf returns the card the chosen position follows as the column is now: null for the top,
    // undefined when that card has left the column.
    const afterOf = (columnId: string, position: string): string | null | undefined => {
      if (position === TOP) return null;
      const rest = restOf(columnId);
      if (position === BOTTOM) return rest[rest.length - 1] ?? null;
      return rest.includes(position) ? position : undefined;
    };

    // currentAfter is the card this card follows now, null at the top of its column.
    const currentAfter = (): string | null => {
      const now = positionOf(session.state, cardId);
      return now === null || now.index === 0 ? null : (restOf(now.columnId)[now.index - 1] ?? null);
    };

    fillColumns(card.columnId);
    fillPositions(currentAfter() ?? TOP);
    colSelect.addEventListener("change", () => fillPositions(TOP));

    const move = h("button", { type: "button", class: "dialog-confirm" }, "Move");
    const cancel = h("button", { type: "button", class: "dialog-cancel" }, "Cancel");
    const body = h(
      "div",
      { class: "dialog-body" },
      h("label", { class: "dialog-field" }, "Column", colSelect),
      h("label", { class: "dialog-field" }, "Position", posSelect),
      err.el,
      h("div", { class: "dialog-actions" }, cancel, move),
    );

    let dialog: ReturnType<typeof openDialog> | null = null;
    const finish = (): void => {
      resolve();
    };
    dialog = openDialog(`Move “${card.title}”`, body, colSelect, () => {
      finish(); // Escape: nothing sent
    });
    cancel.addEventListener("click", () => {
      dialog?.close();
      finish();
    });
    move.addEventListener("click", () => {
      const columnId = colSelect.value;
      const position = posSelect.value;
      const from = positionOf(session.state, cardId);
      // The chosen place is gone: the dialog stays, with the choices of now.
      if (from !== null && columnOf(columnId) === undefined) {
        fillColumns(from.columnId);
        fillPositions(TOP);
        err.show("That column was deleted. Choose another one.");
        colSelect.focus();
        return;
      }
      const title = colSelect.selectedOptions[0]?.textContent ?? "";
      const now = columnOf(columnId)?.title ?? "";
      if (from !== null && now !== title) {
        fillColumns(columnId);
        err.show(`“${title}” is now “${now}”. Press Move to use it.`);
        colSelect.focus();
        return;
      }
      if (from !== null && afterOf(columnId, position) === undefined) {
        const lost = goneText(session, position);
        fillPositions(TOP);
        err.show(`${lost} Choose the position again.`);
        posSelect.focus();
        return;
      }
      dialog?.close(); // before any confirm dialog, which needs the dialog slot
      void (async () => {
        if (from === null) {
          showToast({ text: "This card is no longer on the board.", alert: true });
          finish();
          return;
        }
        if (from.columnId === columnId && afterOf(columnId, position) === currentAfter()) {
          announce("Nothing to move.");
          finish();
          return;
        }
        // FR-BOARD-08: going over the target column's limit needs the user's confirm first.
        if (!(await confirmColumnLimit(session.state, columnId, cardId))) {
          announce("Move cancelled.");
          finish();
          return;
        }
        if (saysOtherColumn(session, columnId, title)) {
          finish();
          return;
        }
        const after = afterOf(columnId, position); // again: the question can have been open for long
        if (after === undefined) {
          showToast({ text: `${goneText(session, position)} The card was not moved.`, alert: true });
          finish();
          return;
        }
        const res = await session.send(T_CARD_MOVED, { cardId, columnId, after });
        if (res.ok) sayMoved(session, cardId, columnId, from.columnId !== columnId);
        else showToast({ text: res.message, alert: true });
        finish();
      })();
    });
  });
}

// revealInList scrolls the list of a column to the tile, and nothing else: scrollIntoView would also
// stop the board on its way to the column.
function revealInList(tile: HTMLElement): void {
  const list = tile.closest<HTMLElement>(".cards");
  if (list === null) return;
  const box = list.getBoundingClientRect();
  const at = tile.getBoundingClientRect();
  if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom + 8;
  else if (at.top < box.top) list.scrollTop -= box.top - at.top + 8;
}

// saysOtherColumn reports whether the column a person chose by its name is gone or has another name
// now, and says so: they did not choose that one (P2-FIX-50).
export function saysOtherColumn(session: RoomSession, columnId: string, title: string): boolean {
  const now = session.state.columns.find((c) => c.columnId === columnId);
  if (now?.title === title) return false;
  showToast({ text: now === undefined ? "That column was deleted." : `“${title}” is now “${now.title}”. The card was not moved.`, alert: true });
  return true;
}

// goneText says that the card a position was chosen after has left the column.
function goneText(session: RoomSession, cardId: string): string {
  const card = getOwn(session.state.cards, cardId);
  return `${card === undefined ? "The card before that position" : quotedCardTitle(card.title)} is no longer in that column.`;
}

// sayMoved shows "Moved to <column>" and speaks the exact position. A phone shows one column at a
// time, so the toast offers the way to the other one, through its tab; not under an open card,
// which covers the board.
export function sayMoved(session: RoomSession, cardId: string, columnId: string, otherColumn: boolean): void {
  const col = session.state.columns.find((c) => c.columnId === columnId);
  const title = col?.title ?? "";
  const show = otherColumn && isPhoneLayout() && topPanel() === null;
  showToast({
    text: `Moved to ${title}`,
    ...(show
      ? {
          action: {
            label: "Show",
            onSelect: () => {
              const tab = Array.from(document.querySelectorAll<HTMLElement>("button.column-tab")).find(
                (b) => b.dataset.columnId === columnId,
              );
              tab?.click();
              // The button that had the focus is gone with the toast.
              const tile = document.querySelector<HTMLElement>(focusKeySelector(`card:${cardId}`));
              if (tile !== null) revealInList(tile);
              (tile ?? tab)?.focus({ preventScroll: true });
            },
          },
        }
      : {}),
  });
  // The control that had the focus went to the other column with the card, out of sight. The tab of
  // the column in view takes it.
  if (show) document.querySelector<HTMLElement>('button.column-tab[aria-current="true"]')?.focus({ preventScroll: true });
  const place = (positionOf(session.state, cardId)?.index ?? 0) + 1;
  announce(
    `Moved “${getOwn(session.state.cards, cardId)?.title ?? ""}” to “${title}”, position ${place} of ${col?.cards.length ?? place}.${show ? " Show is available." : ""}`,
  );
}
