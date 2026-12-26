// The priority and dates section of the card panel (P2-10, FR-CARD-08/FR-CARD-10): a priority
// select and start/due date inputs; every change is one card.updated event. Read-only sessions
// see plain text. Overdue is text, never colour only.
import { formatDueDate } from "../../model/dates";
import { isOverdue, PRIORITY_ORDER } from "../../model/derived";
import { quotedCardTitle } from "../../model/activity";
import { T_CARD_UPDATED } from "../../model/types";
import type { Card } from "../../model/types";
import { confirmDialog } from "../../ui/dialog";
import { h, textButton } from "../../ui/dom";
import { fieldError } from "../../ui/field-error";
import type { FieldError } from "../../ui/field-error";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";
import { isRebuilding } from "../../ui/focus-keep";
import { inEditorNote } from "./overwrite";
import { afterPress } from "../../ui/press";
import { capital } from "../../ui/text";
import { holdPanel, isShownCard, onPanelClose, releasePanel, rerenderPanel } from "./panel-host";
import type { UnsavedText } from "../unsaved-text";

type DateField = "startDate" | "dueDate";

// A refused date (the date check, or a change the session refused) is kept here per field: the
// message, and the value the person chose, which stays in the field so they see what was refused
// and can correct it (P2-FIX-35). The panel rebuilds on every session change and both must
// outlive that (P2-FIX-21). A kept value is never saved; it leaves when the person changes the
// field again, when the other date is saved or the panel closes. base is the saved date the kept value started from.
type Refused = { message: string; value: string | null; base: string | null };
const NOTHING: Refused = { message: "", value: null, base: null };
const refused: Record<DateField, Refused> = {
  startDate: { ...NOTHING },
  dueDate: { ...NOTHING },
};

// unsaved says, per date field of the open panel, which date stands in it without being saved.
const unsaved = new Map<DateField, () => UnsavedText | null>();

// unsavedDates lists the dates of the open card that are in their field and not saved: one that is
// being typed (saved on leaving the field) and one that was refused. Half a date has no text yet.
export function unsavedDates(): UnsavedText[] {
  return Array.from(unsaved.values()).flatMap((read) => read() ?? []);
}

onPanelClose(() => {
  for (const kept of Object.values(refused)) Object.assign(kept, NOTHING);
  unsaved.clear();
});

// The ids tie each visible label to its field, so a click on "Start date" puts the cursor in the
// field (P2-FIX-35). One card panel is open at a time, so the ids are unique in the page.
const FIELD_ID = { startDate: "card-start-date", dueDate: "card-due-date" };

const REFUSED_ORDER: Record<DateField, string> = {
  startDate: "The start date is after the due date.",
  dueDate: "The due date is before the start date.",
};

// renderPriorityDatesSection renders the priority select and the two date inputs (or plain text
// on read-only sessions). today is the board's date, refreshed daily by the board.
export function renderPriorityDatesSection(ctx: CardSectionContext, today: string): HTMLElement {
  const body: Node[] = [];

  unsaved.clear(); // the fields below register again
  if (ctx.editable) {
    const select = h(
      "select",
      { id: "card-priority", class: "priority-select", "aria-label": "Priority", "data-focus-key": "dates:priority" },
      ...[...PRIORITY_ORDER].reverse().map((value) => h("option", { value }, capital(value))), // "None" is the first one
    );
    select.value = ctx.card.priority;
    select.addEventListener("change", () => {
      void ctx.session.send(T_CARD_UPDATED, { cardId: ctx.cardId, priority: select.value });
    });
    // Priority, Start date and Due date stand in one row, each with its label above it and its
    // error line under it (P2-FIX-40); a phone shows two of them in a row.
    body.push(
      h(
        "div",
        "date-fields",
        h("div", "date-field", h("div", "date-row", h("label", { class: "date-label", for: select.id }, "Priority"), select)),
        h("div", "date-field", ...dateInput(ctx, "Start date", "startDate", today)),
        h("div", "date-field", ...dateInput(ctx, "Due date", "dueDate", today)),
      ),
    );
  } else {
    const { priority, startDate, dueDate } = ctx.card;
    const dates = ([["Start", startDate], ["Due", dueDate]] as const).flatMap(([what, date]) => (date === null ? [] : `${what}: ${formatDueDate(date, today)}`));
    body.push(h("p", "date-text", `Priority: ${capital(priority)}`), h("p", "date-text", dates.join(" · ") || "No dates"));
  }
  if (isOverdue(ctx.state, ctx.cardId, today)) {
    body.push(h("p", "overdue-note", ctx.editable ? `Overdue (due ${formatDueDate(ctx.card.dueDate ?? today, today)})` : "Overdue"));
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
  const input = h("input", {
    id: FIELD_ID[field],
    type: "date",
    class: "date-input",
    "aria-label": label,
    "data-focus-key": `dates:${field}`,
  });
  const err: FieldError = fieldError({ ...refused[field] });
  // keep is the one way to change what is kept, because an answer can come late (panel-host.ts).
  const keep = (which: DateField, kept: Partial<Refused>): void => {
    if (isShownCard(ctx.cardId)) Object.assign(refused[which], kept);
  };
  input.value = refused[field].value ?? ctx.card[field] ?? "";
  // base is the saved date the person knows of: the one the field showed before they changed it.
  let base = refused[field].value !== null ? refused[field].base : ctx.card[field];
  const clear = textButton("Clear", "date-clear remove-button", () => {
    typing = false;
    input.value = "";
    void commit();
    // The button is gone with the value: the field takes the focus.
    input.focus();
    releasePanel(hold);
  }, `dates:clear:${field}`, `Clear ${label.toLowerCase()}`);
  const syncClear = (): void => {
    clear.style.display = input.value ? "" : "none";
  };
  syncClear();

  // refuse keeps the chosen value in the field and says why it was not saved. A refused Clear
  // has no value to keep: the field shows the saved date again.
  const refuse = (value: string | null, message: string): void => {
    keep(field, { message, value, base });
    if (value === null) showSaved();
    err.show(message);
    syncClear();
  };

  // stored is the card now: the panel does not follow the room while a date is typed.
  const stored = (): Card => ctx.session.state.cards[ctx.cardId] ?? ctx.card;
  const saved = (which: DateField): string | null => stored()[which];

  const showSaved = (): void => {
    base = saved(field);
    input.value = base ?? "";
    syncClear();
  };
  // settle drops what was refused: the field shows the saved date, with no message.
  const settle = (): void => {
    keep(field, NOTHING);
    err.clear();
    showSaved();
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
        if (!input.isConnected && !document.querySelector("main.board")) return false;
        const now = saved(field);
        const what = label.toLowerCase();
        const card = quotedCardTitle(stored().title);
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

  const send = async (value: string | null): Promise<void> => {
    const before = base;
    base = value;
    keep(field, NOTHING);
    err.clear();
    const res = await ctx.session.send(T_CARD_UPDATED, { cardId: ctx.cardId, [field]: value });
    if (!res.ok) {
      base = before;
      refuse(value, res.message);
      rerenderPanel(); // this section may have been rebuilt meanwhile: show the kept message
    } else if (refused[other].message) {
      // The other field's kept value was checked against the old date: it goes, and the field
      // shows what is saved again.
      keep(other, NOTHING);
      rerenderPanel();
    }
  };

  // commit saves what the field holds. It resolves when the session has taken or refused it.
  const commit = async (): Promise<void> => {
    const value = input.value || null;
    syncClear();
    if (value === null && input.validity.badInput) {
      refuse(null, "Enter the whole date."); // half a date is no wish to clear the saved one
      rerenderPanel(); // a new field: the typed parts have no other way out
      return;
    }
    // The person changed nothing, or wants what is saved already: nothing to send. The field shows
    // the saved date, which can be a newer one of someone else.
    if (value === base || value === saved(field)) {
      return settle();
    }
    // start ≤ due on the resulting values, else refuse locally.
    const start = field === "startDate" ? value : saved("startDate");
    const due = field === "dueDate" ? value : saved("dueDate");
    if (value !== null && start !== null && due !== null && start > due) {
      refuse(value, REFUSED_ORDER[field]);
      return;
    }
    if (await mayReplace(value)) await send(value);
    else settle();
  };

  // typing: a date is being typed and not saved yet. byKey: the last thing the person did in the
  // field was a key, so a "change" comes from typing and not from the calendar.
  let typing = false;
  let byKey = false;
  let saving = false; // a typed date, in the task of the blur or the key that saves it
  const hold = field + ctx.cardId; // a late release is not for the panel of another card
  unsaved.set(field, () => {
    const value = input.value;
    if (typing || asking ? value === (base ?? "") && !input.validity.badInput : refused[field].value === null) return null;
    return { label: `${label}: “${stored().title}”`, text: value };
  });
  // The panel is drawn one task after the save. The save can be done before the focus that leaves the
  // field has reached the next control, and a rebuild in between takes that control away: the person
  // then starts again at the top of the page.
  const finishTyping = (): void => {
    typing = false;
    saving = true;
    setTimeout(() => (saving = false), 0);
    void commit().finally(() => setTimeout(() => {
      if (!typing) releasePanel(hold);
    }, 0));
  };
  input.addEventListener("keydown", (ke: KeyboardEvent) => {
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
  input.addEventListener("input", syncClear);
  input.addEventListener("change", () => {
    if (typing) {
      if (!byKey) finishTyping();
    } else if (!saving && !asking) void commit(); // Safari sends one more, after the blur that saved the date
  });
  input.addEventListener("blur", (ev) => {
    if (!typing || isRebuilding()) return;
    if (inEditorNote((ev as FocusEvent).relatedTarget)) return; // "Leave this room?": it comes back
    // Another window took the focus and the field has it back later. A year below 1000 is then a
    // year that is still being typed.
    if (document.activeElement === input && (!input.value || input.value < "1000")) return;
    finishTyping();
  });
  // A press on Clear drops the typed date, so it must not save it first: the field keeps the focus
  // until the click. A press that is let go elsewhere changes nothing. Tab to Clear is a normal way
  // out of the field and saves the date.
  clear.addEventListener("mousedown", (ev) => {
    if (typing) ev.preventDefault();
  });
  return [h("div", "date-row", h("label", { class: "date-label", for: input.id }, label), input, clear), err.el];
}
