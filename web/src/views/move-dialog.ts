// The "Move to…" dialog (P2-16, FR-BOARD-05): pick a column and a position for a card with the
// keyboard alone. Built on ui/dialog.ts (focus trap, Escape, focus return). The confirm about a
// full target column must be able to open, so this dialog closes itself before asking.
import { h } from "../ui/dom";
import { openDialog } from "../ui/dialog";
import { announce } from "../ui/announce";
import { confirmColumnLimit } from "./column-limit";
import { quotedCardTitle } from "../model/activity";
import { positionOf, positionToAfter } from "../model/moves";
import type { MovePosition } from "../model/moves";
import { T_CARD_MOVED } from "../model/types";
import type { RoomSession } from "../room/session";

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
    for (const col of session.state.columns) {
      colSelect.append(h("option", { value: col.columnId }, col.title));
    }
    colSelect.value = card.columnId;

    // fillPositions rebuilds the position options for the chosen column: Top, "After “<card>”"
    // for every card of that column (the moving card excluded), then Bottom.
    const fillPositions = (preselect: number | null): void => {
      const columnId = colSelect.value;
      const rest = (session.state.columns.find((c) => c.columnId === columnId)?.cards ?? []).filter(
        (id) => id !== cardId && !session.state.cards[id]?.archived,
      );
      posSelect.replaceChildren();
      posSelect.append(h("option", { value: "0" }, "Top"));
      rest.forEach((id, i) => {
        // A long title is cut (P2-FIX-33): the option list is never wider than the screen.
        const title = session.state.cards[id]?.title ?? "a card";
        posSelect.append(h("option", { value: String(i + 1) }, `After ${quotedCardTitle(title)}`));
      });
      posSelect.append(h("option", { value: String(rest.length) }, "Bottom"));
      // "Bottom" (rest.length) equals the last After option's index when the list is not empty;
      // preselecting by clamped value keeps a valid choice in every case.
      if (preselect === null) return;
      const values = Array.from(posSelect.querySelectorAll("option")).map((o) => o.value);
      const want = String(Math.min(preselect, rest.length));
      posSelect.value = values.includes(want) ? want : "0";
    };

    const current = positionOf(session.state, cardId);
    fillPositions(current !== null && current.columnId === card.columnId ? current.index : 0);
    colSelect.addEventListener("change", () => fillPositions(0));

    const move = h("button", { type: "button", class: "dialog-confirm" }, "Move");
    const cancel = h("button", { type: "button", class: "dialog-cancel" }, "Cancel");
    const body = h(
      "div",
      { class: "dialog-body" },
      h("label", { class: "dialog-field" }, "Column", colSelect),
      h("label", { class: "dialog-field" }, "Position", posSelect),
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
      const pos: MovePosition = { columnId: colSelect.value, index: Number(posSelect.value) };
      dialog?.close(); // before any confirm dialog, which needs the dialog slot
      void (async () => {
        const now = positionOf(session.state, cardId);
        if (now !== null && now.columnId === pos.columnId && now.index === pos.index) {
          announce("Nothing to move.");
          finish();
          return;
        }
        if (pos.columnId !== card.columnId) {
          // FR-BOARD-08: going over the target column's limit needs the user's confirm first.
          if (!(await confirmColumnLimit(session.state, pos.columnId, cardId))) {
            announce("Move cancelled.");
            finish();
            return;
          }
        }
        const res = await session.send(T_CARD_MOVED, {
          cardId,
          columnId: pos.columnId,
          after: positionToAfter(session.state, cardId, pos),
        });
        if (res.ok) {
          const colTitle = session.state.columns.find((c) => c.columnId === pos.columnId)?.title ?? "";
          const rest = (session.state.columns.find((c) => c.columnId === pos.columnId)?.cards ?? []).filter(
            (id) => id !== cardId && !session.state.cards[id]?.archived,
          );
          announce(`Moved “${card.title}” to “${colTitle}”, position ${pos.index + 1} of ${rest.length + 1}.`);
        }
        finish();
      })();
    });
  });
}
