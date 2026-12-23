// The priority and dates section of the card panel (P2-10, FR-CARD-08/FR-CARD-10): a priority
// select and start/due date inputs; every change is one card.updated event. Read-only sessions
// see plain text. Overdue is text, never colour only.
import { formatDueDate } from "../../model/dates";
import { isOverdue } from "../../model/derived";
import { quotedCardTitle } from "../../model/activity";
import { T_CARD_UPDATED } from "../../model/types";
import { confirmDialog } from "../../ui/dialog";
import { h } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import type { FieldError } from "../../ui/field-error";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { isRebuilding } from "../../ui/focus-keep";
import { inEditorNote } from "./overwrite";
import { afterPress } from "../../ui/press";
import { holdPanel, onPanelClose, releasePanel, rerenderPanel } from "./panel-host";
import type { UnsavedText } from "../unsaved-text";

type DateField = "startDate" | "dueDate";

// A refused date (the date check, or a change the session refused) is kept here per field: the
// message, and the value the person chose, which stays in the field so they see what was refused
// and can correct it (P2-FIX-35). The panel rebuilds on every session change and both must
// outlive that (P2-FIX-21). A kept value is never saved; it leaves when the person changes the
// field again, when the other date is saved, when another card's section renders or the panel
// closes. base is the saved date the kept value started from.
const refused: Record<DateField, { message: string; value: string | null; base: string | null }> = {
  startDate: { message: "", value: null, base: null },
  dueDate: { message: "", value: null, base: null },
};
let stateCardId = "";

function forget(field: DateField): void {
  refused[field].message = "";
  refused[field].value = null;
  refused[field].base = null;
}

// unsaved says, per date field of the open panel, which date stands in it without being saved.
const unsaved = new Map<DateField, () => UnsavedText | null>();

// unsavedDates lists the dates of the open card that are in their field and not saved: one that is
// being typed (saved on leaving the field) and one that was refused. Half a date has no text yet.
export function unsavedDates(): UnsavedText[] {
  return Array.from(unsaved.values()).flatMap((read) => read() ?? []);
}

onPanelClose(() => {
  forget("startDate");
  forget("dueDate");
  unsaved.clear();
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

  unsaved.clear(); // the fields below register again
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
        h("div", { class: "date-field" }, ...dateInput(ctx, "Start date", "startDate", today)),
        h("div", { class: "date-field" }, ...dateInput(ctx, "Due date", "dueDate", today)),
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

// isTypingKey reports a key that changes a part of a date field: a digit, or an arrow up or down,
// or one that empties the part. Space and Alt+Down open the calendar.
function isTypingKey(ev: KeyboardEvent): boolean {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
  if (ev.key.length === 1) return ev.key !== " ";
  return ["Backspace", "Delete", "ArrowUp", "ArrowDown"].includes(ev.key);
}

// dateInput renders one labelled date input, its Clear button and its error line, which stands
// directly under the row. An empty value means null. The resulting start ≤ due is checked before
// anything is sent. A refused value stays in the field with its message under it; Clear shows
// only while the field has a value.
//
// A date picked from the calendar is saved at once. A date typed on the keyboard is not done at its
// first "change": the browser sends one as soon as the parts make a date, and the first digit of
// the year already makes the year 2. A typed date is saved when the person leaves the field or
// presses Enter; Escape gives the saved date back. The panel is not rebuilt meanwhile, because a
// new field would put the cursor back on its first part. So the room can hold a newer date than the
// field shows: a field the person did not change never replaces it, and a changed one asks first.
function dateInput(ctx: CardSectionContext, label: string, field: DateField, today: string): HTMLElement[] {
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
  // base is the saved date the person knows of: the one the field showed before they changed it.
  let base = refused[field].value !== null ? refused[field].base : ctx.card[field];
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
    refused[field].base = base;
    if (value === null) showSaved();
    err.show(message);
    syncClear();
  };

  // saved is the stored date now: the panel does not follow the room while a date is typed.
  const saved = (which: DateField): string | null => (ctx.session.state.cards[ctx.cardId] ?? ctx.card)[which];

  const showSaved = (): void => {
    base = saved(field);
    input.value = base ?? "";
    syncClear();
  };

  // mayReplace asks before value replaces a date that someone else saved meanwhile, and asks again
  // when that date changes while the question is open.
  let asking = false;
  const mayReplace = async (value: string | null): Promise<boolean> => {
    if (saved(field) === base) return true;
    asking = true;
    try {
      // This can run in the blur of the field, before the focus has reached the next control, and
      // the dialog gives the focus back to the one it finds. A press on a button gets its click.
      await afterPress();
      while (saved(field) !== base && saved(field) !== value) {
        // The browser's Back button took the board away: there is no page to ask on.
        if (!input.isConnected && document.querySelector("main.board") === null) return false;
        const now = saved(field);
        const what = label.toLowerCase();
        const card = quotedCardTitle((ctx.session.state.cards[ctx.cardId] ?? ctx.card).title);
        const ok = await confirmDialog({
          title: `Replace the changed ${what}?`,
          message:
            (now === null
              ? `Someone else removed the ${what} of ${card}.`
              : `Someone else changed the ${what} of ${card} to ${formatDueDate(now, today)}.`) +
            (value === null
              ? " Clearing it would remove the new date for everyone."
              : ` Your date (${formatDueDate(value, today)}) would ${now === null ? "set it again" : "replace it"} for everyone.`),
          confirmLabel: "Replace",
          cancelLabel: now === null ? "Leave it empty" : "Keep the new date",
          danger: true,
        });
        if (!ok) return false;
        base = now;
      }
      return true;
    } finally {
      asking = false;
    }
  };

  const send = (value: string | null): Promise<void> => {
    const before = base;
    base = value;
    forget(field);
    err.clear();
    return ctx.session.send(T_CARD_UPDATED, { cardId: ctx.cardId, [field]: value }).then((res) => {
      if (res.ok) {
        // The other field's kept value was checked against the old date: it goes, and the field
        // shows what is saved again.
        if (refused[other].value !== null || refused[other].message !== "") {
          forget(other);
          rerenderPanel();
        }
        return;
      }
      base = before;
      refuse(value, res.message);
      rerenderPanel(); // this section may have been rebuilt meanwhile: show the kept message
    });
  };

  // commit saves what the field holds. It resolves when the session has taken or refused it.
  const commit = async (): Promise<void> => {
    const value = input.value === "" ? null : input.value;
    syncClear();
    if (value === null && input.validity.badInput) {
      refuse(null, "Enter the whole date."); // half a date is no wish to clear the saved one
      rerenderPanel(); // a new field: the typed parts have no other way out
      return;
    }
    // The person changed nothing, or wants what is saved already: nothing to send. The field shows
    // the saved date, which can be a newer one of someone else.
    if (value === base || value === saved(field)) {
      forget(field);
      err.clear();
      showSaved();
      return;
    }
    // start ≤ due on the resulting values, else refuse locally.
    const start = field === "startDate" ? value : saved("startDate");
    const due = field === "dueDate" ? value : saved("dueDate");
    if (value !== null && start !== null && due !== null && start > due) {
      refuse(value, REFUSED_ORDER[field]);
      return;
    }
    if (!(await mayReplace(value))) {
      forget(field);
      err.clear();
      showSaved();
      return;
    }
    await send(value);
  };

  // typing: a date is being typed and not saved yet. byKey: the last thing the person did in the
  // field was a key, so a "change" comes from typing and not from the calendar.
  let typing = false;
  let byKey = false;
  const hold = `date:${field}`;
  unsaved.set(field, () => {
    const value = input.value;
    if (typing || asking ? value === (base ?? "") && !input.validity.badInput : refused[field].value === null) return null;
    return { label: `${label}: “${(ctx.session.state.cards[ctx.cardId] ?? ctx.card).title}”`, text: value };
  });
  // The panel is drawn one task after the save. The save can be done before the focus that leaves the
  // field has reached the next control, and a rebuild in between takes that control away: the person
  // then starts again at the top of the page.
  const finishTyping = (): void => {
    typing = false;
    void commit().finally(() => setTimeout(() => {
      if (!typing) releasePanel(hold);
    }, 0));
  };
  input.addEventListener("keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.key === "Enter" && typing) {
      ke.preventDefault();
      finishTyping();
    } else if (ke.key === "Escape" && typing) {
      ke.preventDefault(); // it leaves the typed date and not the card
      typing = false;
      input.value = refused[field].value ?? saved(field) ?? "";
      syncClear();
      releasePanel(hold);
      rerenderPanel(); // a half-typed date shows until the field is a new one
    } else if (isTypingKey(ke)) {
      typing = true;
      byKey = true;
      holdPanel(hold);
    }
  });
  input.addEventListener("pointerdown", () => {
    byKey = false; // the calendar opens with a press
  });
  input.addEventListener("change", () => {
    if (typing && byKey) syncClear();
    else if (typing) finishTyping();
    else void commit();
  });
  input.addEventListener("blur", (ev) => {
    if (!typing || isRebuilding()) return;
    if (inEditorNote((ev as FocusEvent).relatedTarget)) return; // "Leave this room?": it comes back
    // Another window took the focus and the field has it back later. A year below 1000 is then a
    // year that is still being typed.
    if (document.activeElement === input && (input.value === "" || input.value < "1000")) return;
    finishTyping();
  });
  // A press on Clear drops the typed date, so it must not save it first: the field keeps the focus
  // until the click. A press that is let go elsewhere changes nothing. Tab to Clear is a normal way
  // out of the field and saves the date.
  clear.addEventListener("mousedown", (ev) => {
    if (typing) ev.preventDefault();
  });
  clear.addEventListener("click", () => {
    typing = false;
    input.value = "";
    void commit();
    // The button is gone with the value: the field takes the focus.
    input.focus();
    releasePanel(hold);
  });
  row.append(input, clear);
  return [row, err.el];
}
