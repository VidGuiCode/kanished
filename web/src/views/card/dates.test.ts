import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPriorityDatesSection, unsavedDates } from "./dates";
import { buildSectionContext } from "./context";
import { setPanelHost } from "./panel-host";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
import type { Envelope, Payload } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { h } from "../../ui/dom";
import { closeAllDialogs } from "../../ui/dialog";
import { afterPress } from "../../ui/press";
import { waitUntil } from "../../testutil/wait";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

// CARD_ID is a valid 11-character base64url id: the optimistic harness routes sends through the
// real reducer, whose validatePayload rejects ids like "card1".
const CARD_ID = "card0000001";
const TODAY = "2026-12-01";

function sessionWith(over: Partial<ReturnType<typeof makeCard>> = {}, role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.cards = { [CARD_ID]: makeCard({ title: "First", columnId: "colA", ...over }) };
  return makeFakeSession(state, role) as FakeSession;
}

// wireOptimistic makes the fake session behave like the real one (P2-02): a successful send applies
// the event to the displayed state through the real reducer and emits a state event.
function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? "AAAAAAAAAAA", at: 1000, data };
      const env: Envelope = {
        seq: (session.state.lastSeq ?? 0) + 1,
        id: res.id,
        actor: `link:${session.role}`,
        ts: Date.now(),
        blob: "",
      };
      session.state = apply(session.state, env, payload).state;
      session.notify({ kind: "state" });
    }
    return res;
  });
}

function mount(session: FakeSession): HTMLElement {
  wireOptimistic(session);
  const ctx = buildSectionContext(session, CARD_ID);
  if (ctx === null) throw new Error("no card");
  // The real section lives inside the card panel; the section's helpers look it up there.
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderPriorityDatesSection(next, TODAY));
  };
  setPanelHost({ cardId: CARD_ID, rerender, openLabelManager: null });
  root.append(renderPriorityDatesSection(ctx, TODAY));
  return root;
}

const unsubs: Array<() => void> = [];

// errorOf is the message under one date field ("" while its line is hidden): the line stands
// directly after the field's row (P2-FIX-35).
function errorOf(root: HTMLElement, label: "Start date" | "Due date"): string {
  const row = root.querySelector(`input[aria-label="${label}"]`)?.closest(".date-row");
  const el = row?.nextElementSibling;
  if (!(el instanceof HTMLElement) || !el.classList.contains("field-error")) throw new Error(`no error line under ${label}`);
  return el.style.display === "none" ? "" : (el.textContent ?? "");
}

function settle(): Promise<void> {
  return (async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  })();
}

afterEach(() => {
  closeAllDialogs();
  setPanelHost(null); // resets the section's kept message (P2-FIX-21)
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

describe("renderPriorityDatesSection", () => {
  it("priority change sends card.updated with the priority and the state follows", async () => {
    const session = sessionWith();
    const root = mount(session);
    const select = root.querySelector(".priority-select") as HTMLSelectElement;
    expect(select.value).toBe("none");
    select.value = "high";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, priority: "high" });
    expect(session.state.cards[CARD_ID]?.priority).toBe("high");
    expect((root.querySelector(".priority-select") as HTMLSelectElement).value).toBe("high");
  });

  it("due date input sends the date; Clear sends null", async () => {
    const session = sessionWith();
    const root = mount(session);
    const due = root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;
    due.value = "2026-12-05";
    due.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, dueDate: "2026-12-05" });
    expect(session.state.cards[CARD_ID]?.dueDate).toBe("2026-12-05");

    (root.querySelector('button[aria-label="Clear due date"]') as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, dueDate: null });
    expect(session.state.cards[CARD_ID]?.dueDate).toBeNull();
  });

  it("a start date after the due date sends nothing, keeps the chosen date and says why under Start date (P2-FIX-35)", async () => {
    const session = sessionWith({ dueDate: "2026-12-01" });
    const root = mount(session);
    const start = root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    start.value = "2026-12-02";
    start.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(errorOf(root, "Start date")).toBe("The start date is after the due date.");
    expect(errorOf(root, "Due date")).toBe("");
    // The person sees what was refused and can correct it; nothing of it is saved.
    expect((root.querySelector('input[aria-label="Start date"]') as HTMLInputElement).value).toBe("2026-12-02");
    expect(session.state.cards[CARD_ID]?.startDate).toBeNull();
    expect(session.state.cards[CARD_ID]?.dueDate).toBe("2026-12-01");
    // A change by another person rebuilds the section: the chosen date and its message stay.
    session.notify({ kind: "state" });
    expect((root.querySelector('input[aria-label="Start date"]') as HTMLInputElement).value).toBe("2026-12-02");
    expect(errorOf(root, "Start date")).toBe("The start date is after the due date.");
  });

  it("a due date before the start date is refused the same way, under Due date", async () => {
    const session = sessionWith({ startDate: "2026-12-01" });
    const root = mount(session);
    const due = root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;
    due.value = "2026-11-30";
    due.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(errorOf(root, "Due date")).toBe("The due date is before the start date.");
    expect(errorOf(root, "Start date")).toBe("");
    expect((root.querySelector('input[aria-label="Due date"]') as HTMLInputElement).value).toBe("2026-11-30");
  });

  it("a corrected date is saved and the message leaves; picking the saved date again sends nothing", async () => {
    const session = sessionWith({ startDate: "2026-11-20", dueDate: "2026-12-01" });
    const root = mount(session);
    const startField = (): HTMLInputElement => root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    startField().value = "2026-12-02";
    startField().dispatchEvent(new Event("change", { bubbles: true }));
    expect(errorOf(root, "Start date")).toBe("The start date is after the due date.");
    // Back to the saved date: the message goes and no event is sent.
    startField().value = "2026-11-20";
    startField().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(errorOf(root, "Start date")).toBe("");
    // A date that fits is saved.
    startField().value = "2026-11-30";
    startField().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, startDate: "2026-11-30" });
    expect(startField().value).toBe("2026-11-30");
    expect(errorOf(root, "Start date")).toBe("");
  });

  it("saving the other date drops a kept date: the field shows what is saved again", async () => {
    const session = sessionWith({ startDate: "2026-11-20", dueDate: "2026-12-01" });
    const root = mount(session);
    setPanelHost({ cardId: CARD_ID, rerender: () => session.notify({ kind: "state" }), openLabelManager: null });
    const start = root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    start.value = "2026-12-05";
    start.dispatchEvent(new Event("change", { bubbles: true }));
    expect(errorOf(root, "Start date")).toBe("The start date is after the due date.");
    const due = root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;
    due.value = "2026-12-10";
    due.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, dueDate: "2026-12-10" });
    // The kept start date was checked against the old due date: it is not saved by the way.
    expect((root.querySelector('input[aria-label="Start date"]') as HTMLInputElement).value).toBe("2026-11-20");
    expect(errorOf(root, "Start date")).toBe("");
    expect(session.state.cards[CARD_ID]?.startDate).toBe("2026-11-20");
  });

  it("Clear shows only while the field has a value, and clearing a kept date sends nothing", async () => {
    const session = sessionWith({ dueDate: "2026-12-01" });
    const root = mount(session);
    const clearOf = (label: string): HTMLElement => root.querySelector(`button[aria-label="Clear ${label}"]`) as HTMLElement;
    expect(clearOf("start date").style.display).toBe("none");
    expect(clearOf("due date").style.display).toBe("");
    expect(clearOf("due date").classList.contains("remove-button")).toBe(true);
    const start = root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    start.value = "2026-12-02";
    start.dispatchEvent(new Event("input", { bubbles: true })); // Safari sends no "change" before the field is left
    expect(clearOf("start date").style.display).toBe("");
    start.dispatchEvent(new Event("change", { bubbles: true }));
    expect(clearOf("start date").style.display).toBe(""); // the kept date can be cleared
    clearOf("start date").click();
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(start.value).toBe("");
    expect(errorOf(root, "Start date")).toBe("");
    expect(clearOf("start date").style.display).toBe("none");
    expect(document.activeElement).toBe(start); // the button is gone: the field has the focus
  });

  it("Priority, Start date and Due date are the three fields of one row, each with its error line in its own cell (P2-FIX-40)", () => {
    const root = mount(sessionWith());
    const rows = root.querySelectorAll(".date-fields");
    expect(rows.length).toBe(1);
    const cells = Array.from(rows[0]!.children);
    expect(cells.map((c) => c.className)).toEqual(["date-field", "date-field", "date-field"]);
    expect(cells.map((c) => c.querySelector("label")?.textContent)).toEqual(["Priority", "Start date", "Due date"]);
    // A cell holds the row of its field (label, field, Clear) and, for a date, the error line.
    expect(cells.map((c) => Array.from(c.children).map((el) => el.classList[0]))).toEqual([
      ["date-row"],
      ["date-row", "field-error"],
      ["date-row", "field-error"],
    ]);
    expect(Array.from(cells[1]!.querySelector(".date-row")!.children).map((el) => el.classList[0])).toEqual(["date-label", "date-input", "date-clear"]);
    // A view link reads the values as text: no row of fields.
    expect(mount(sessionWith({}, "view")).querySelector(".date-fields")).toBeNull();
  });

  it("the visible labels are tied to their fields, so a click on the words focuses the field (P2-FIX-35)", () => {
    const root = mount(sessionWith());
    const pairs = Array.from(root.querySelectorAll<HTMLLabelElement>("label.date-label")).map((l) => [l.textContent, l.htmlFor]);
    expect(pairs).toEqual([
      ["Priority", "card-priority"],
      ["Start date", "card-start-date"],
      ["Due date", "card-due-date"],
    ]);
    for (const label of root.querySelectorAll<HTMLLabelElement>("label.date-label")) {
      expect(label.control).toBe(root.querySelector(`#${label.htmlFor}`));
    }
    expect((root.querySelector("#card-priority") as HTMLElement).tagName).toBe("SELECT");
    expect((root.querySelector("#card-due-date") as HTMLInputElement).type).toBe("date");
  });

  it("an overdue card in edit mode shows the overdue note, the day in lower case", () => {
    const root = mount(sessionWith({ priority: "high", dueDate: "2026-11-30" }));
    expect(root.querySelector(".overdue-note")?.textContent).toBe("Overdue (due yesterday)");
  });

  it("view role shows text only: priority, dates and overdue, no inputs", () => {
    const root = mount(sessionWith({ priority: "high", dueDate: "2026-11-30" }, "view"));
    expect(root.textContent).toContain("Priority: High");
    expect(root.textContent).toContain("Due: yesterday");
    expect(root.textContent).toContain("Overdue");
    expect(root.querySelector("select")).toBeNull();
    expect(root.querySelector("input")).toBeNull();
    expect(root.querySelector("button")).toBeNull();
  });

  it("view role with no dates shows No dates", () => {
    const root = mount(sessionWith({}, "view"));
    expect(root.textContent).toContain("Priority: None");
    expect(root.textContent).toContain("No dates");
  });
});

describe("the dates that are not saved", () => {
  const key = (el: HTMLElement, k: string): void => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const due = (root: HTMLElement): HTMLInputElement => root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;

  it("a date is one from the first key that changes it until it is saved, given up or the panel closes", async () => {
    const session = sessionWith({ dueDate: "2026-12-05" });
    const root = mount(session);
    expect(unsavedDates()).toEqual([]);
    key(due(root), "ArrowUp");
    expect(unsavedDates()).toEqual([]); // still the saved one
    due(root).value = "2026-12-25";
    expect(unsavedDates()).toEqual([{ label: "Due date: “First”", text: "2026-12-25" }]);
    key(due(root), "Escape");
    expect(unsavedDates()).toEqual([]);

    key(due(root), "2");
    due(root).value = "2026-12-26";
    key(due(root), "Enter");
    await settle();
    expect(session.state.cards[CARD_ID]?.dueDate).toBe("2026-12-26");
    expect(unsavedDates()).toEqual([]);

    key(due(root), "2");
    due(root).value = "2026-12-27";
    setPanelHost(null);
    expect(unsavedDates()).toEqual([]);
  });

  it("half a date has no text yet and counts", () => {
    const root = mount(sessionWith());
    key(due(root), "1");
    expect(unsavedDates()).toEqual([]);
    vi.spyOn(due(root).validity, "badInput", "get").mockReturnValue(true);
    expect(unsavedDates()).toEqual([{ label: "Due date: “First”", text: "" }]);
  });

  it("a refused date that stays in its field counts until it is cleared", async () => {
    const root = mount(sessionWith({ startDate: "2026-12-10" }));
    due(root).value = "2026-12-05";
    due(root).dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(unsavedDates()).toEqual([{ label: "Due date: “First”", text: "2026-12-05" }]);
    (root.querySelector('button[aria-label="Clear due date"]') as HTMLElement).click();
    expect(unsavedDates()).toEqual([]);
  });

  it("a blur into a dialog saves nothing", async () => {
    const session = sessionWith();
    const root = mount(session);
    const dialog = h("div", { class: "dialog" }, h("button", {}, "Stay"));
    document.body.append(dialog);
    key(due(root), "2");
    due(root).value = "2026-12-25";
    due(root).dispatchEvent(new FocusEvent("blur", { relatedTarget: dialog.firstChild }));
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    due(root).dispatchEvent(new FocusEvent("blur"));
    await settle();
    expect(session.send).toHaveBeenCalledTimes(1);
  });
});

describe("the dates check's message (P2-FIX-21)", () => {
  // The message of the Start date field, which every test here refuses, or of the Due date.
  const shown = (root: HTMLElement, label: "Start date" | "Due date" = "Start date"): string => errorOf(root, label);
  function refuse(root: HTMLElement): void {
    const start = root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    start.value = "2026-12-02";
    start.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("stays after a change by another person", () => {
    const session = sessionWith({ dueDate: "2026-12-01" });
    const root = mount(session);
    refuse(root);
    const before = root.querySelector(".field-error");
    expect(before).not.toBeNull();
    session.notify({ kind: "state" });
    session.notify({ kind: "state" });
    expect(root.querySelector(".field-error")).not.toBe(before); // the section was rebuilt
    expect(shown(root)).toBe("The start date is after the due date.");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("leaves when a date change is accepted", async () => {
    const session = sessionWith({ dueDate: "2026-12-01" });
    const root = mount(session);
    refuse(root);
    session.notify({ kind: "state" });
    const start = root.querySelector('input[aria-label="Start date"]') as HTMLInputElement;
    start.value = "2026-11-30";
    start.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(session.send).toHaveBeenCalledWith("card.updated", { cardId: CARD_ID, startDate: "2026-11-30" });
    expect(shown(root)).toBe("");
  });

  it("a refused change keeps its message across a rebuild", async () => {
    const session = sessionWith();
    const root = mount(session);
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "Cannot reach the server." });
    const due = root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;
    due.value = "2026-12-05";
    due.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    session.notify({ kind: "state" });
    // The message stands under the field that was changed, and the chosen date stays in it
    // (P2-FIX-35); nothing of it is saved.
    expect(shown(root, "Due date")).toBe("Cannot reach the server.");
    expect(shown(root, "Start date")).toBe("");
    expect((root.querySelector('input[aria-label="Due date"]') as HTMLInputElement).value).toBe("2026-12-05");
    expect(session.state.cards[CARD_ID]?.dueDate).toBeNull();
  });

  it("a refused Clear puts the saved date back and says why", async () => {
    const session = sessionWith({ dueDate: "2026-12-05" });
    const root = mount(session);
    session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "Cannot reach the server." });
    (root.querySelector('button[aria-label="Clear due date"]') as HTMLElement).click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    session.notify({ kind: "state" });
    expect(shown(root, "Due date")).toBe("Cannot reach the server.");
    expect((root.querySelector('input[aria-label="Due date"]') as HTMLInputElement).value).toBe("2026-12-05");
  });

  it("closing the panel drops the message", () => {
    const session = sessionWith({ dueDate: "2026-12-01" });
    const root = mount(session);
    refuse(root);
    setPanelHost(null);
    session.notify({ kind: "state" });
    expect(shown(root)).toBe("");
  });
});

// The panel is not rebuilt while a date is typed, so the room can hold a newer date than the field
// shows (P2-FIX-52).
describe("a date that someone else changes while the field is in use", () => {
  const key = (el: HTMLElement, k: string): void => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const due = (root: HTMLElement): HTMLInputElement => root.querySelector('input[aria-label="Due date"]') as HTMLInputElement;
  const dialog = (): HTMLElement | null => document.querySelector(".dialog");
  const question = (): Promise<void> => waitUntil(() => dialog() !== null, "the question");
  const saved = (session: FakeSession): string | null | undefined => session.state.cards[CARD_ID]?.dueDate;
  // The change reaches the state; the panel waits, as holdPanel makes it.
  const remote = (session: FakeSession, dueDate: string | null): void => {
    session.state = { ...session.state, cards: { [CARD_ID]: { ...session.state.cards[CARD_ID]!, dueDate } } };
  };

  it.each([
    ["an empty field", null],
    ["a field with a date", "2026-12-05"],
  ])("leaving %s unchanged sends nothing and shows the new date", async (_name, before) => {
    const session = sessionWith({ dueDate: before });
    const root = mount(session);
    key(due(root), before === null ? "Delete" : "ArrowUp");
    if (before !== null) key(due(root), "ArrowDown");
    remote(session, "2028-12-31");
    expect(unsavedDates()).toEqual([]); // nothing of this person is lost when they leave
    due(root).dispatchEvent(new FocusEvent("blur"));
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(due(root).value).toBe("2028-12-31");
  });

  it("a typed date asks first; the new date can stay", async () => {
    const session = sessionWith({ dueDate: "2026-12-05" });
    const root = mount(session);
    key(due(root), "2");
    due(root).value = "2026-12-25";
    remote(session, "2028-12-31");
    due(root).dispatchEvent(new FocusEvent("blur"));
    await question();
    expect(dialog()?.textContent).toContain("Replace the changed due date?");
    expect(dialog()?.textContent).toContain(
      "Someone else changed the due date of “First” to 31 Dec 2028. Your date (25 Dec) would replace it for everyone.",
    );
    expect(unsavedDates()).toEqual([{ label: "Due date: “First”", text: "2026-12-25" }]); // still not saved
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(due(root).value).toBe("2028-12-31");
    expect(unsavedDates()).toEqual([]);
  });

  // Safari sends "change" when a typed date is left: after the "blur", or with the blur that the question makes.
  it("a change that comes after the blur or the Enter saves nothing twice and asks nothing twice", async () => {
    const session = sessionWith({ dueDate: "2026-12-05" });
    const root = mount(session);
    const type = (value: string): void => {
      key(due(root), "2");
      due(root).value = value;
    };
    const change = (): boolean => due(root).dispatchEvent(new Event("change"));
    type("2026-12-25");
    due(root).dispatchEvent(new FocusEvent("blur"));
    change();
    await settle();
    expect(session.send).toHaveBeenCalledTimes(1);

    for (const [leave, theirs] of [[new FocusEvent("blur"), "2028-12-30"], [new KeyboardEvent("keydown", { key: "Enter" }), "2028-12-31"]] as const) {
      type("2026-12-26");
      remote(session, theirs);
      due(root).dispatchEvent(leave);
      if (leave.type === "blur") change();
      await question();
      if (leave.type !== "blur") change();
      await afterPress(); // a second question would open now
      await settle();
      expect(document.querySelectorAll(".dialog")).toHaveLength(1);
      (document.querySelector(".dialog-cancel") as HTMLElement).click();
      await settle();
    }
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("after a typed date was refused, one picked from the calendar is saved", async () => {
    const session = sessionWith({ startDate: "2026-12-03", dueDate: "2026-12-05" });
    const root = mount(session);
    key(due(root), "1");
    due(root).value = "2026-12-01";
    key(due(root), "Enter");
    await settle();
    expect(errorOf(root, "Due date")).toBe("The due date is before the start date.");
    await afterPress(); // the task of the Enter is over
    due(root).value = "2026-12-25";
    due(root).dispatchEvent(new Event("change"));
    await settle();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(saved(session)).toBe("2026-12-25");
    expect(errorOf(root, "Due date")).toBe("");
  });

  it("Replace saves the typed date, and asks again when the date changed once more", async () => {
    const session = sessionWith({ dueDate: "2026-12-05" });
    const root = mount(session);
    key(due(root), "2");
    due(root).value = "2026-12-25";
    remote(session, "2028-12-31");
    key(due(root), "Enter");
    await question();
    remote(session, null);
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain(
      "Someone else removed the due date of “First”. Your date (25 Dec) would set it again for everyone.",
    );
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await settle();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(saved(session)).toBe("2026-12-25");
  });

  it("Clear asks too, unless the field was empty before", async () => {
    let session = sessionWith({ dueDate: "2026-12-05" });
    let root = mount(session);
    key(due(root), "2");
    remote(session, "2028-12-31");
    (root.querySelector('button[aria-label="Clear due date"]') as HTMLElement).click();
    await question();
    expect(dialog()?.textContent).toContain("Clearing it would remove the new date for everyone.");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await settle();
    expect(saved(session)).toBeNull();

    session = sessionWith();
    root = mount(session);
    key(due(root), "2");
    due(root).value = "2026-12-25";
    remote(session, "2028-12-31");
    (root.querySelector('button[aria-label="Clear due date"]') as HTMLElement).click();
    await settle();
    expect(session.send).not.toHaveBeenCalled();
    expect(due(root).value).toBe("2028-12-31");
  });

  it("a refused date that stays in its field remembers which date it started from", async () => {
    const session = sessionWith({ startDate: "2026-12-10", dueDate: "2026-12-20" });
    const root = mount(session);
    due(root).value = "2026-12-05";
    due(root).dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    remote(session, "2028-12-31");
    session.notify({ kind: "state" });
    expect(due(root).value).toBe("2026-12-05"); // refused, still there
    due(root).value = "2026-12-15";
    due(root).dispatchEvent(new Event("change", { bubbles: true }));
    await question();
    expect(session.send).not.toHaveBeenCalled();
  });
});
