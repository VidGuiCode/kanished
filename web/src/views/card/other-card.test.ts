// What a section keeps of a card between two renders (a refused date, an error line, an open editor or picker)
// never shows in the next card, however the first one closed and however late an answer comes.
import { afterEach, describe, expect, it } from "vitest";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { closeAllDialogs } from "../../ui/dialog";
import { closeMenu } from "../../ui/menu";
import { closeAllPanels } from "../../ui/panels";
import { openCardPanel, openRelatedCard } from "../card-panel";
import { unsavedDates } from "./dates";

type Session = ReturnType<typeof makeFakeSession>;

const one = <T extends HTMLElement>(selector: string): T => {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`nothing matches ${selector}`);
  return el;
};
const click = (selector: string): void => one(selector).click();
const key = (el: Element, name: string): void => void el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
// task waits for the next task: a date that was saved or refused lets go of the card then.
const task = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function type(selector: string, text: string): void {
  const field = one<HTMLInputElement>(selector);
  field.focus();
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

// typeDate types into a date field. leave says whether the focus leaves the field too.
function typeDate(selector: string, date: string, leave: boolean): void {
  const field = one<HTMLInputElement>(selector);
  field.focus();
  key(field, "2");
  field.value = date;
  if (leave) field.dispatchEvent(new FocusEvent("blur"));
}

// room has two cards. The second one has no items and no comments, or the same parts as the first one. The answers of
// the server wait for refuse.
function room(alike = false): { session: Session; refuse: () => Promise<void> } {
  const state = makeState();
  const parts = (n: string) => ({
    dueDate: "2099-12-10",
    checklist: [{ itemId: `item${n}`, text: `Item ${n}`, done: false }],
    comments: [{ commentId: `comment${n}`, by: "AAAAAAAAAAA", at: 1, text: `Comment ${n}`, edited: false }],
  });
  state.cards.card1 = makeCard({ title: "First", ...parts("1") } as never);
  state.cards.card2 = makeCard({ title: "Second", ...(alike ? parts("2") : {}) } as never);
  const session = makeFakeSession(state);
  const waiting: (() => void)[] = [];
  session.send.mockImplementation(() => new Promise((resolve) => waiting.push(() => resolve({ ok: false, code: "ignored", message: "Refused." }))));
  return {
    session,
    refuse: async () => {
      await flush();
      expect(waiting.length).toBe(1);
      waiting.forEach((answer) => answer());
      await flush();
      await task();
    },
  };
}

const open = (session: Session, cardId: string): void => openCardPanel(session, cardId, { returnFocus: () => null });

// shown is everything a person sees of the open card.
function shown(): unknown {
  const fields = Array.from(document.querySelectorAll<HTMLInputElement>(".card-panel :is(input, textarea, select)"));
  const focus = document.activeElement?.getAttribute("data-focus-key");
  return [one(".card-panel").cloneNode(true), fields.map((f) => [f.value, f.checked]), focus, unsavedDates().map((d) => d.text)];
}

const WAYS: Record<string, (session: Session) => void> = {
  "its Close button": () => click(".card-panel-close"),
  Escape: () => {
    for (let i = 0; i < 3 && document.querySelector(".card-panel"); i++) key(document.activeElement ?? document.body, "Escape");
  },
  "Back or another page": () => closeAllPanels(),
  "a card behind it": () => {},
  "its deletion by somebody else": (session) => {
    delete session.state.cards.card1;
    session.notify();
  },
  "its archiving by somebody else and Close": (session) => {
    session.state.cards.card1!.archived = true;
    session.notify();
    click(".card-panel-close");
  },
};

// goOn leaves the first card on one of the ways and opens the second one. between runs while no card is open.
async function goOn(session: Session, way: string, between = async (): Promise<void> => {}): Promise<void> {
  const field = document.activeElement;
  WAYS[way]!(session);
  if (field && !field.isConnected) field.dispatchEvent(new FocusEvent("blur")); // Chromium sends it for a field that is taken away
  if (document.querySelector(".card-panel")) return openRelatedCard(session, "card2");
  await flush();
  await between();
  open(session, "card2");
}

// What a person can leave behind in a card, and the texts that must be in its fields again.
const LEFT: Record<string, { act: () => void | Promise<void>; back?: [selector: string, text: string] }> = {
  "a date that is being typed": { act: () => typeDate("#card-start-date", "2099-12-24", false) },
  "a refused date": { act: () => typeDate("#card-start-date", "2099-12-24", true) },
  "a typed title": { act: () => (click(".card-panel-edit-title"), type(".card-panel-title-input", "Typed")), back: [".card-panel-title-input", "Typed"] },
  "a typed description": { act: () => (click(".card-panel-add-desc"), type(".card-panel-desc-input", "Typed")), back: [".card-panel-desc-input", "Typed"] },
  "a checklist item that is too long": {
    act: () => (type(".checklist-add-input", "x".repeat(501)), click(".checklist-add-button")),
    back: [".checklist-add-input", "x".repeat(501)],
  },
  "an open checklist item": {
    act: async () => (click(".checklist-item-menu"), click(".checklist-menu-edit"), await flush(), type(".checklist-edit-input", "Typed")),
    back: [".checklist-edit-input", "Typed"],
  },
  "a link that is none": {
    act: () => (click(".link-open"), type(".link-url-input", "ftp://typed"), click(".link-add-button")),
    back: [".link-url-input", "ftp://typed"],
  },
  "an open link form": { act: () => click(".link-open") },
  "an open list of blockers": { act: () => (click(".dep-add"), type(".dep-filter", "Sec")) },
  "an open list of people": { act: () => click(".assignee-assign") },
  "an open list of labels": { act: () => click(".label-edit") },
  "an empty comment": { act: () => click(".comment-add-button") },
  "an open comment": { act: async () => (click(".comment-edit"), await flush(), type(".comment-edit-input", "Typed")), back: [".comment-edit-input", "Typed"] },
  "an open history": { act: () => click(".history-toggle") },
};

// What a person sends, and the refusal comes later.
const SENT: typeof LEFT = {
  "a date": { act: () => typeDate("#card-start-date", "2099-12-01", true) },
  "a title": { act: () => (LEFT["a typed title"]!.act(), key(one(".card-panel-title-input"), "Enter")), back: LEFT["a typed title"]!.back },
  "a description": { act: () => (LEFT["a typed description"]!.act(), click(".card-panel-save")), back: LEFT["a typed description"]!.back },
  "a checklist item": { act: () => (type(".checklist-add-input", "Typed"), click(".checklist-add-button")), back: [".checklist-add-input", "Typed"] },
  "a changed checklist item": {
    act: async () => (await LEFT["an open checklist item"]!.act(), click(".checklist-edit-save")),
    back: LEFT["an open checklist item"]!.back,
  },
  "a tick": { act: () => click(".checklist-toggle") },
  "a link": { act: () => (click(".link-open"), type(".link-url-input", "https://typed.example"), click(".link-add-button")), back: [".link-url-input", "https://typed.example"] },
  "a blocker": { act: () => (click(".dep-add"), click(".dep-option")) },
  "a comment": { act: () => (type(".comment-add-input", "Typed"), click(".comment-add-button")), back: [".comment-add-input", "Typed"] },
  "a changed comment": { act: async () => (await LEFT["an open comment"]!.act(), click(".comment-edit-save")), back: LEFT["an open comment"]!.back },
  "an archiving": { act: () => click(".card-panel-archive") },
};

function reset(): void {
  closeMenu();
  closeAllDialogs();
  closeAllPanels();
  document.body.replaceChildren();
}

afterEach(reset);

// clean is the second card as it shows when nothing was done in the first one.
const cleanBy: Record<string, unknown> = {};
async function clean(way: string): Promise<unknown> {
  if (cleanBy[way]) return cleanBy[way];
  const { session } = room();
  open(session, "card1");
  await goOn(session, way);
  await flush();
  cleanBy[way] = shown();
  reset();
  return cleanBy[way];
}

// expectClean looks at the second card, and once more after a change of somebody else redraws it.
async function expectClean(session: Session, before: unknown): Promise<void> {
  await flush();
  expect(shown()).toEqual(before);
  session.notify();
  expect(shown()).toEqual(before);
}

function expectBack(session: Session, back: [string, string] | undefined): void {
  if (!back || !session.state.cards.card1 || session.state.cards.card1.archived) return;
  open(session, "card1");
  expect(one<HTMLInputElement>(back[0]).value).toBe(back[1]);
}

describe.each(Object.keys(WAYS))("a card left by %s leaves nothing in the next one", (way) => {
  it.each(Object.entries(LEFT))("%s", async (_, { act, back }) => {
    const before = await clean(way);
    const { session } = room();
    open(session, "card1");
    const untouched = shown();
    await act();
    expect(shown()).not.toEqual(untouched);
    await goOn(session, way);
    await expectClean(session, before);
    expectBack(session, back);
  });

  it.each(Object.entries(SENT))("%s that is refused while the next card is open", async (_, { act, back }) => {
    const before = await clean(way);
    const { session, refuse } = room();
    open(session, "card1");
    await act();
    await goOn(session, way);
    await flush();
    await refuse();
    await expectClean(session, before);
    expectBack(session, back);
  });

  if (way === "a card behind it") return; // it opens at once
  it.each(Object.entries(SENT))("%s that is refused before the next card opens", async (_, { act, back }) => {
    const before = await clean(way);
    const { session, refuse } = room();
    open(session, "card1");
    await act();
    await goOn(session, way, refuse);
    await expectClean(session, before);
    expectBack(session, back);
  });
});

describe("a refusal that comes late leaves alone what the person does in the next card", () => {
  it.each(Object.entries(SENT))("%s", async (_, { act }) => {
    for (const [name, next] of Object.entries(LEFT)) {
      const { session, refuse } = room(true);
      open(session, "card1");
      await act();
      openRelatedCard(session, "card2");
      await flush();
      await next.act();
      await task();
      session.notify(); // a redraw alone changes nothing below
      const before = shown();
      await refuse();
      expect(shown(), name).toEqual(before);
      reset();
    }
  });
});
