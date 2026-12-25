import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLink } from "../crypto/link";
import type { AiFailure } from "../device/ai";
import { saveRoom, updateRoom } from "../device/rooms";
import { waitUntil } from "../testutil/wait";
import { h } from "../ui/dom";
import { aiRooms, boardNames, connectForm, lastUsedText, tellApart } from "./ai-boards";
import type { ChosenBoard } from "./ai-boards";

const A = "AAAAAAAAAAAAAAAAAAAAAA";
const B = "AQIDBAUGBwgJCgsMDQ4PEA";
const C = "EBESExQVFhcYGRobHB0eHw";

function addBoard(roomId: string, name: string, role: "edit" | "owner", host = location.origin): void {
  saveRoom({
    roomId, host, role, name, memberId: "BBBBBBBBBBB", memberName: "Ana",
    link: formatLink({ host, roomId, key: new Uint8Array(32).fill(7), secret: new Uint8Array(32).fill(9) }),
    joined: true, ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 1,
  });
}

const need = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (el === null) throw new Error(`missing ${sel}`);
  return el;
};
const select = (roomId: string): HTMLSelectElement => need(`.ai-row[data-room-id="${roomId}"] select`);
const pick = (roomId: string, value: string): void => {
  select(roomId).value = value;
  select(roomId).dispatchEvent(new Event("change"));
};
const submit = (): HTMLButtonElement => need(".ai-submit");
const cancel = (): HTMLButtonElement => need(".ai-cancel");
const fields = (): HTMLFieldSetElement => need("fieldset");

type Answer = Awaited<ReturnType<Parameters<typeof connectForm>[0]["send"]>>;
const failed = (code: string, message: string, more: Partial<AiFailure> & { keep?: boolean } = {}): Answer => ({ ok: false, code, message, ...more });

// mount shows the form without an open board; each call of send waits for answer().
function mount(o: Partial<Parameters<typeof connectForm>[0]> = {}) {
  const sent: ChosenBoard[][] = [];
  let resolve: (a: Answer) => void = () => undefined;
  const onCancel = vi.fn();
  const form = connectForm({
    id: "t",
    title: h("h1", { id: "t-title" }, "Connect"),
    send: (boards) => {
      sent.push(boards);
      return new Promise((r) => {
        resolve = r;
      });
    },
    cancel: onCancel,
    ...o,
  });
  document.body.append(form.el);
  const answer = async (a: Answer): Promise<void> => {
    resolve(a);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { form, sent, answer, onCancel };
}

beforeEach(() => {
  addBoard(C, "Gamma", "edit");
  addBoard(A, "Alpha", "owner");
  addBoard(B, "Beta", "owner");
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe("the boards", () => {
  it("lists the boards of this server, the person's own first, and the open board before them", () => {
    addBoard("ICEiIyQlJicoKSorLC0uLw", "Elsewhere", "owner", "https://other.example");
    expect(aiRooms().map((r) => r.name).at(-1)).toBe("Gamma");
    expect(aiRooms()).toHaveLength(3);
    expect(aiRooms(C)[0]?.name).toBe("Gamma");
  });

  it("without an open board all boards stand in the list, with nothing chosen and nothing folded", () => {
    mount();
    expect(document.querySelector("details")).toBeNull();
    expect(document.body.textContent).not.toContain("This board");
    for (const id of [A, B, C]) expect(select(id).value).toBe("none");
    expect(select(C).disabled).toBe(true);
    submit().click();
    expect(need(".field-error").textContent).toBe("Choose at least one board.");
    expect(document.activeElement?.closest(".is-disabled")).toBeNull();
    // Above the first board, where the focus is: the list can be longer than the screen.
    expect(need(".field-error").nextElementSibling).toBe(need(".ai-boards"));
    expect(document.activeElement).toBe(document.querySelector(".ai-row select"));
  });
});

describe("boards of the same name (P3-FIX-10)", () => {
  const marks = (): (string | undefined)[] => [A, B, C].map((id) => document.querySelector(`.ai-row[data-room-id="${id}"] .ai-row-mark`)?.textContent);

  it("say when they were opened and their id, which the AI app names too; the others do not", async () => {
    mount();
    expect(marks()).toEqual([undefined, undefined, undefined]);
    document.body.replaceChildren();
    await updateRoom(B, { name: " alpha", lastOpenedAt: Date.now() - 3 * 3_600_000 });
    mount();
    expect(marks()).toEqual([expect.stringMatching(new RegExp(`^Opened .+, id ${A}$`)), `Opened 3 h ago, id ${B}`, undefined]);
    // A screen reader reads it with the name.
    expect(need(`.ai-row[data-room-id="${B}"] .ai-row-mark`).closest("label")?.htmlFor).toBe(select(B).id);
  });

  it("a board that is not in this browser has only its id, and is told apart from one that is", () => {
    const far = { roomId: "ICEiIyQlJicoKSorLC0uLw", name: "Alpha" };
    expect(tellApart(far, [far])).toBe(`id ${far.roomId}`);
    expect(tellApart({ ...far, name: "Delta" }, [far])).toBe("");
  });
});

describe("connectForm", () => {
  it("puts head and foot around the boards and names itself after its title", () => {
    mount({ head: [h("p", { id: "head" })], foot: [h("p", { id: "foot" })] });
    const order = Array.from(need(".ai-form").children).map((e) => e.id || e.className);
    expect(order).toEqual(["t-title", "head", "token-choice", "foot", "field-error", "ai-actions"]);
    expect(need(".ai-form").getAttribute("aria-labelledby")).toBe("t-title");
  });

  it("locks everything while it sends, and stays locked when the page goes on by itself", async () => {
    const lock = vi.fn();
    const { sent, answer, form } = mount({ lock });
    pick(A, "edit");
    pick(B, "read");
    submit().click();
    expect(sent[0]).toHaveLength(2);
    expect(sent[0]).toEqual(expect.arrayContaining([{ roomId: A, access: "edit" }, { roomId: B, access: "read" }]));
    expect([submit().disabled, cancel().disabled, fields().disabled]).toEqual([true, true, true]);
    expect(submit().textContent).toBe("Connecting…");
    await waitUntil(() => document.querySelector("[aria-live]")?.textContent === "Connecting…", "the words for a screen reader");
    expect(lock.mock.calls).toEqual([[true]]);
    form.submit(); // Enter in a field of the page
    expect(sent).toHaveLength(1);
    await answer(null);
    expect([submit().disabled, cancel().disabled, fields().disabled]).toEqual([true, true, true]);
  });

  it("a failure unlocks it: Try again where that can help, Connect where the person has to change something", async () => {
    const { sent, answer } = mount();
    submit().click(); // its message stands above the boards, the next one beside the button again
    pick(A, "read");
    submit().focus();
    submit().click();
    await answer(failed("network", "Cannot reach the server."));
    expect(need(".field-error").textContent).toBe("Cannot reach the server.");
    expect([submit().disabled, cancel().disabled, fields().disabled]).toEqual([false, false, false]);
    expect(submit().textContent).toBe("Try again");
    expect(document.activeElement).toBe(submit());
    expect(need(".field-error").nextElementSibling).toBe(need(".ai-actions"));
    submit().click();
    await answer(failed("ai_full", "Too many apps."));
    expect(submit().textContent).toBe("Connect");
    submit().click();
    await answer(failed("internal", "Not on this board.", { roomId: A }));
    expect(need(`.ai-row[data-room-id="${A}"] .ai-row-note`).textContent).toBe("Not on this board.");
    expect(document.activeElement).toBe(select(A)); // the focus brings the message into view
    expect(sent).toHaveLength(3);
  });

  it("keep: the choice stays locked, and Try again sends the same boards again", async () => {
    const { sent, answer, onCancel } = mount();
    pick(A, "read");
    submit().click();
    await answer(failed("network", "Cannot reach the server.", { keep: true }));
    expect([submit().disabled, cancel().disabled, fields().disabled]).toEqual([false, false, true]);
    expect(submit().textContent).toBe("Try again");
    submit().click();
    expect(sent).toEqual([[{ roomId: A, access: "read" }], [{ roomId: A, access: "read" }]]);
    await answer(failed("network", "Cannot reach the server.", { keep: true }));
    cancel().click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when a field of the page has an error", () => {
    const { sent } = mount({ check: () => false });
    pick(A, "read");
    submit().click();
    expect(sent).toEqual([]);
    expect(submit().disabled).toBe(false);
  });

  it("ask is the last question before anything is sent; no leaves the form as it is", async () => {
    let answerAsk: (yes: boolean) => void = () => undefined;
    const ask = vi.fn(() => new Promise<boolean>((r) => (answerAsk = r)));
    const { sent } = mount({ ask });
    submit().click();
    expect(ask).not.toHaveBeenCalled(); // no board was chosen
    pick(A, "read");
    submit().click();
    answerAsk(false);
    await new Promise((r) => setTimeout(r, 0));
    expect([sent.length, submit().disabled, submit().textContent]).toEqual([0, false, "Connect"]);
    submit().click();
    answerAsk(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([[{ roomId: A, access: "read" }]]);
  });
});

describe("the texts both pages use", () => {
  it("boardNames names each board once, also one without a name", () => {
    const [alpha, none] = [{ roomId: A, name: "Alpha" }, { roomId: "ICEiIyQlJicoKSorLC0uLw", name: "" }];
    expect(boardNames([alpha, none, alpha])).toBe("“Alpha”, “Unnamed board”");
  });

  it("boardNames names two boards of one name as two, each with what tells it apart (P3-FIX-10)", async () => {
    await updateRoom(B, { name: "Alpha", lastOpenedAt: Date.now() - 3 * 3_600_000 });
    const text = boardNames([{ roomId: A, name: "Alpha" }, { roomId: B, name: "Alpha" }, { roomId: C, name: "Gamma" }]);
    expect(text).toMatch(new RegExp(`^“Alpha” \\(Opened .+, id ${A}\\), “Alpha” \\(Opened 3 h ago, id ${B}\\), “Gamma”$`));
  });

  it("lastUsedText gives the day, or says that there was none", () => {
    expect(lastUsedText(null)).toBe("Not used yet");
    expect(lastUsedText("2026-03-05")).toMatch(/^Last used: .*2026/);
  });
});
