// The priority and dates section of the card panel (P2-10, FR-CARD-08/FR-CARD-10): a priority
// select and start/due date inputs; every change is one card.updated event. Read-only sessions
// see plain text. Overdue is text, never colour only.
import { formatDueDate } from "../../model/dates";
import { isOverdue } from "../../model/derived";
import { T_CARD_UPDATED } from "../../model/types";
import { h } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import type { FieldError } from "../../ui/field-error";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { onPanelClose, rerenderPanel } from "./panel-host";

type DateField = "startDate" | "dueDate";

// A refused date (the date check, or a change the session refused) is kept here per field: the
// message, and the value the person chose, which stays in the field so they see what was refused
// and can correct it (P2-FIX-35). The panel rebuilds on every session change and both must
// outlive that (P2-FIX-21). A kept value is never saved; it leaves when the person changes the
// field again, when the other date is saved, when another card's section renders or the panel
// closes.
const refused: Record<DateField, { message: string; value: string | null }> = {
  startDate: { message: "", value: null },
  dueDate: { message: "", value: null },
};
let stateCardId = "";

function forget(field: DateField): void {
  refused[field].message = "";
  refused[field].value = null;
}

onPanelClose(() => {
  forget("startDate");
  forget("dueDate");
});

// The ids tie each visible label to its field, so a click on "Start date" puts the cursor in the
// field (P2-FIX-35). One card panel is open at a time, so the ids are unique in the page.
const FIELD_ID = { priority: "card-priority", startDate: "card-start-date", dueDate: "card-due-date" } as const;

const REFUSED_ORDER: Record<DateField, string> = {
  startDate: "The start date is after the due date.",
  dueDate: "The due date is before the start date.",
};

const PRIORITY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

// renderPriorityDatesSection renders the priority select and the two date inputs (or plain text
// on read-only sessions). today is the board's date, refreshed daily by the board.
export function renderPriorityDatesSection(ctx: CardSectionContext, today: string): HTMLElement {
  if (stateCardId !== ctx.cardId) {
    stateCardId = ctx.cardId;
    forget("startDate");
    forget("dueDate");
  }
  const body: Node[] = [];

  if (ctx.editable) {
    const priorityRow = h("div", { class: "date-row" }, h("label", { class: "date-label", for: FIELD_ID.priority }, "Priority"));
    const select = h("select", {
      id: FIELD_ID.priority,
      class: "priority-select",
      "aria-label": "Priority",
      "data-focus-key": "dates:priority",
    });
    for (const o of PRIORITY_OPTIONS) {
      const opt = h("option", { value: o.value }, o.label);
      if (o.value === ctx.card.priority) (opt as HTMLOptionElement).selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => {
      void ctx.session.send(T_CARD_UPDATED, { cardId: ctx.cardId, priority: (select as HTMLSelectElement).value });
    });
    priorityRow.append(select);
    // Priority, Start date and Due date stand in one row, each with its label above it and its
    // error line under it (P2-FIX-40); a phone shows two of them in a row.
    body.push(
      h(
        "div",
        { class: "date-fields" },
        h("div", { class: "date-field" }, priorityRow),
        h("div", { class: "date-field" }, ...dateInput(ctx, "Start date", "startDate")),
        h("div", { class: "date-field" }, ...dateInput(ctx, "Due date", "dueDate")),
      ),
    );
    if (isOverdue(ctx.state, ctx.cardId, today)) {
      body.push(h("p", { class: "overdue-note" }, `Overdue (due ${formatDueDate(ctx.card.dueDate ?? today, today)})`));
    }
  } else {
    const priority = PRIORITY_OPTIONS.find((o) => o.value === ctx.card.priority)?.label ?? ctx.card.priority;
    body.push(h("p", { class: "date-text" }, `Priority: ${priority}`));
    if (ctx.card.startDate !== null || ctx.card.dueDate !== null) {
      const start = ctx.card.startDate !== null ? `Start: ${formatDueDate(ctx.card.startDate, today)}` : null;
      const due = ctx.card.dueDate !== null ? `Due: ${formatDueDate(ctx.card.dueDate, today)}` : null;
      const parts = [start, due].filter((p) => p !== null) as string[];
      body.push(h("p", { class: "date-text" }, parts.join(" · ")));
      if (isOverdue(ctx.state, ctx.cardId, today)) body.push(h("p", { class: "overdue-note" }, "Overdue"));
    } else {
      body.push(h("p", { class: "date-text" }, "No dates"));
    }
  }

  return renderSection("Priority and dates", ...body);
}

// dateInput renders one labelled date input, its Clear button and its error line, which stands
// directly under the row. An empty value means null. The resulting start ≤ due is checked before
// anything is sent. A refused value stays in the field with its message under it; Clear shows
// only while the field has a value.
function dateInput(ctx: CardSectionContext, label: string, field: DateField): HTMLElement[] {
  const other: DateField = field === "startDate" ? "dueDate" : "startDate";
  const row = h("div", { class: "date-row" }, h("label", { class: "date-label", for: FIELD_ID[field] }, label));
  const input = h("input", {
    id: FIELD_ID[field],
    type: "date",
    class: "date-input",
    "aria-label": label,
    "data-focus-key": `dates:${field}`,
  });
  const err: FieldError = fieldError(refused[field]);
  input.value = refused[field].value ?? ctx.card[field] ?? "";
  const clear = h("button", {
    type: "button",
    class: "date-clear remove-button",
    "aria-label": `Clear ${label.toLowerCase()}`,
    "data-focus-key": `dates:clear:${field}`,
  }, "Clear");
  const syncClear = (): void => {
    clear.style.display = input.value === "" ? "none" : "";
  };
  syncClear();

  // refuse keeps the chosen value in the field and says why it was not saved. A refused Clear
  // has no value to keep: the field shows the saved date again.
  const refuse = (value: string | null, message: string): void => {
    refused[field].value = value;
    if (value === null) input.value = ctx.card[field] ?? "";
    err.show(message);
    syncClear();
  };

  const send = (value: string | null) => {
    forget(field);
    err.clear();
    void ctx.session.send(T_CARD_UPDATED, { cardId: ctx.cardId, [field]: value }).then((res) => {
      if (res.ok) {
        // The other field's kept value was checked against the old date: it goes, and the field
        // shows what is saved again.
        if (refused[other].value !== null || refused[other].message !== "") {
          forget(other);
          rerenderPanel();
        }
        return;
      }
      refuse(value, res.message);
      rerenderPanel(); // this section may have been rebuilt meanwhile: show the kept message
    });
  };

  input.addEventListener("change", () => {
    const value = input.value === "" ? null : input.value;
    syncClear();
    if (value === null) {
      if (ctx.card[field] === null) {
        forget(field); // an emptied field that was never saved: nothing to send
        err.clear();
        return;
      }
      send(null); // cleared
      return;
    }
    // start ≤ due on the resulting values, else refuse locally.
    const start = field === "startDate" ? value : ctx.card.startDate;
    const due = field === "dueDate" ? value : ctx.card.dueDate;
    if (start !== null && due !== null && start > due) {
      refuse(value, REFUSED_ORDER[field]);
      return;
    }
    if (value === ctx.card[field]) {
      forget(field); // back to the saved date: nothing to send
      err.clear();
      return;
    }
    send(value);
  });
  clear.addEventListener("click", () => {
    const hadSaved = ctx.card[field] !== null;
    input.value = "";
    syncClear();
    if (hadSaved) send(null);
    else {
      forget(field);
      err.clear();
    }
    // The button is gone with the value: the field takes the focus.
    input.focus();
  });
  row.append(input, clear);
  return [row, err.el];
}
