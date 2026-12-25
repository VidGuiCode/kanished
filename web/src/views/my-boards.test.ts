import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../api/messages";
import { formatLink } from "../crypto/link";
import { getRoom, listRooms, saveRoom } from "../device/rooms";
import type { CodeResult, CodeState, FoundList } from "../device/my-boards";
import { stubMediaQuery } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast, showToast } from "../ui/toast";
import { renderMyBoards } from "./my-boards";

const CODE = "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG";
const CHARS = CODE.replaceAll("-", "");
const ROOM = "AAECAwQFBgcICQoLDA0ODw";
const OFF: CodeState = { id: "", state: "off", saved: false, changing: false, refused: null, boards: 0, waiting: 0, onlyHere: { boards: [], apps: [] }, problem: null };
const ON: CodeState = { ...OFF, id: "list1", state: "on", saved: true, boards: 2 };
const ENDED: CodeState = { ...OFF, id: "list1", state: "ended" };
const HERE = { boards: [{ id: ROOM, name: "Küche" }, { id: "b", name: "" }], apps: [{ id: "c", name: "Claude" }] };
const ok: CodeResult = { ok: true };
const no = (code: string, message = `about ${code}`, more: object = {}): CodeResult & { ok: false } => ({ ok: false, code, message, ...more });
const found = (boards: string[]): FoundList => ({ code: CODE, list: { v: 1, boards: [], gone: [], ai: [] }, names: { boards, apps: [] } });

const m = vi.hoisted(() => ({ state: {} as unknown, code: null as string | null, sent: null as string | null, watchers: new Set<() => void>() }));
vi.mock("../device/my-boards", () => ({
  codeState: () => m.state,
  shownCode: () => m.code,
  sentCode: () => m.sent,
  watchMyBoards: (f: () => void) => {
    m.watchers.add(f);
    return () => m.watchers.delete(f);
  },
  createCode: vi.fn(),
  syncMyBoards: vi.fn(),
  markCodeSaved: vi.fn(),
  prepareNewCode: vi.fn(),
  useNewCode: vi.fn(),
  lookUpCode: vi.fn(),
  useCode: vi.fn(),
  copyBoards: vi.fn(),
  joinDeviceBoards: vi.fn(),
  stopCode: vi.fn(),
  deleteList: vi.fn(),
}));
const device = vi.mocked(await import("../device/my-boards"));
const writes = () => [device.useCode, device.copyBoards, device.joinDeviceBoards, device.stopCode, device.deleteList, device.createCode].map((f) => f.mock.calls.length);
const NOTHING = [0, 0, 0, 0, 0, 0];

function set(state: Partial<CodeState>, code: string | null = CODE): void {
  m.state = { ...(m.state as CodeState), ...state };
  m.code = code;
  for (const f of [...m.watchers]) f();
}

// held makes a call wait until the returned function gives it an answer; settled lets everything after that run.
const held = <T>(f: { mockImplementationOnce(work: () => Promise<T>): unknown }): ((r: T) => void) => {
  let answer: ((r: T) => void) | undefined;
  const wait = new Promise<T>((resolve) => (answer = resolve));
  f.mockImplementationOnce(() => wait);
  return (r) => answer?.(r);
};
const spoken = (): string => [...document.querySelectorAll("[aria-live=polite]")].map((el) => el.textContent).join("");
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const root = document.createElement("div");
const navigate = vi.fn((path: string) => {
  // The router replaces the page.
  root.replaceChildren();
  if (path === "/") root.innerText = "";
});
const show = (link: string | null = null): void => renderMyBoards(root, { navigate, link });
const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const text = (sel = ".my-boards"): string => q(sel)?.textContent ?? "";
const h2 = (): string => root.querySelector("h2")?.textContent ?? "";
// The way back stands beside the heading; head has the text of both, and buttons are all others.
const head = (): string[] => [...root.querySelectorAll(".code-head > *")].map((el) => el.textContent ?? "");
const buttons = (within = "#page"): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].filter((b) => b.closest(".code-head") === null);
const names = (within = "#page"): string[] => buttons(within).map((b) => b.textContent ?? "");
const filled = (): string[] => buttons().filter((b) => !/secondary-button|danger-button/.test(b.className)).map((b) => b.textContent ?? "");
const locked = (b: Element | null | undefined): boolean => b?.getAttribute("aria-disabled") === "true";
const press = (label: string, within = "#page"): void => {
  const b = [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].filter((x) => x.textContent === label).pop();
  if (b === undefined) throw new Error(`no button ${label}: ${names(within).join(", ")}`);
  b.click();
};
const shows = (part: string): Promise<void> => waitUntil(() => document.body.textContent?.includes(part) === true, part);
const field = (): HTMLInputElement => {
  const el = q<HTMLInputElement>(".code-input");
  if (el === null) throw new Error("no field");
  return el;
};
const type = (value: string): void => {
  field().value = value;
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const send = (value: string): void => {
  type(value);
  q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
};
const addRoom = (roomId: string, name: string, role: "owner" | "edit" = "owner"): void => {
  saveRoom({
    roomId, name, role, host: location.origin, link: formatLink({ host: location.origin, roomId, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) }), memberId: "BBBBBBBBBBB", memberName: "Ana",
    joined: true, ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 1,
  });
};

beforeEach(() => {
  root.id = "page";
  document.body.append(root);
  m.state = OFF;
  m.code = m.sent = null;
  m.watchers.clear();
  vi.resetAllMocks();
  device.markCodeSaved.mockImplementation(async () => {
    set({ saved: true }, m.code);
    return ok;
  });
});
afterEach(() => {
  closeAllDialogs();
  closeToast();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  root.replaceChildren();
  localStorage.clear();
});

describe("entering a code (P3-21)", () => {
  it("shows one field with the focus, one filled button and the way back", () => {
    show();
    expect(head()).toEqual(["Enter your personal code", "Back to start"]);
    expect(document.activeElement).toBe(field());
    expect([names(), filled()]).toEqual([["Show my boards"], ["Show my boards"]]);
    press("Back to start");
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("with a touch keyboard the heading has the focus, and the easier way is named", () => {
    stubMediaQuery(true);
    show();
    expect(document.activeElement?.textContent).toBe("Enter your personal code");
    expect(text()).toContain("scan it with this device's camera");
  });

  it.each([
    ["", "Enter your code first."],
    ["7K3U", "A code never contains “U”."],
    [CHARS.slice(1), "A code has 28 characters. This one has 27."],
    ["https://other.example.com/my-boards#c=x", "This code belongs to other.example.com. Open it there."],
  ])("%j is not sent, and the text stays", (value, message) => {
    show();
    send(value);
    expect([q(".field-error")?.textContent, field().value, document.activeElement]).toEqual([message, value, field()]);
    expect(device.lookUpCode).not.toHaveBeenCalled();
  });

  it.each([
    ["bad_code", "Show my boards"],
    ["code_unknown", "Show my boards"],
    ["network", "Try again"],
    ["rate_limited", "Try again"],
    ["list_newer", "Reload"],
  ])("%s: the reason stands at the field, the text stays, the button says %s", async (code, label) => {
    device.lookUpCode.mockResolvedValue(no(code));
    show();
    buttons()[0]?.focus();
    send(CODE);
    expect([names()[0], field().readOnly]).toEqual(["Looking for your boards…", true]);
    await shows(`about ${code}`);
    expect([names()[0], field().value, field().readOnly]).toEqual([label, CODE, false]);
    expect(device.lookUpCode.mock.calls).toEqual([[CHARS]]);
    // Back to the text only when a change to it can help.
    expect(document.activeElement).toBe(label === "Show my boards" ? field() : buttons()[0]);
    // “Reload” loads the page, any other word looks again.
    q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(device.lookUpCode).toHaveBeenCalledTimes(label === "Reload" ? 1 : 2);
    expect(writes()).toEqual(NOTHING);
  });

  it("two presses look once, and an answer after Cancel asks nothing", async () => {
    m.state = ON;
    const answer = held(device.lookUpCode);
    show();
    press("Use another code");
    send(CODE);
    q("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(device.lookUpCode).toHaveBeenCalledTimes(1);
    press("Cancel");
    answer({ ok: true, same: false, found: found(["A"]) });
    await settled();
    expect([h2(), q(".toast")]).toEqual(["Your personal code", null]);
  });

  it("the code of this browser leads to its page", async () => {
    device.lookUpCode.mockImplementation(async () => {
      set(ON);
      return { ok: true, same: true };
    });
    show();
    send(CODE);
    await shows("This browser already uses this code.");
    expect(h2()).toBe("Your personal code");
  });

  it("a change in another tab does not take away what is being typed", () => {
    show();
    type("7K3M");
    const el = field();
    el.focus();
    set(ON);
    expect([field() === el, el.value, document.activeElement === el]).toEqual([true, "7K3M", true]);
    type("");
    set({ boards: 3 });
    expect(h2()).toBe("Your personal code");
  });

  it("what stands around a typed text follows the state", () => {
    addRoom(ROOM, "Küche");
    m.state = ENDED;
    show();
    type("7K3M");
    set(ON); // another tab
    expect([h2(), text(".code-notice"), names(), field().value]).toEqual(["Enter your personal code", "", ["Show my boards", "Cancel"], "7K3M"]);
    set(ENDED);
    expect([h2(), names()[1]]).toEqual(["Enter your new code", "Save my boards with a new code"]);
    set(ON);
    press("Cancel");
    expect(h2()).toBe("Your personal code");
  });

  it("storage that is blocked: only the reason and the ways on", () => {
    m.state = { ...OFF, problem: { code: "code_storage", message: "Allow it." } };
    show();
    expect([q(".code-input"), text(".code-notice"), head()]).toEqual([null, "Allow it.Reload", ["Enter your personal code", "Back to start"]]);
  });

  it("says why a first code came to nothing", () => {
    m.state = { ...OFF, problem: { code: "code_not_saved", message: "Not saved." } };
    show();
    expect([text(".code-notice"), q(".code-input") !== null]).toEqual(["Not saved.", true]);
  });
});

describe("a list that has ended (P3-21)", () => {
  it.each([["not saved", CODE], ["saved", null]])("a code that was %s", (_, code) => {
    set(ENDED, code);
    show();
    expect(q(".code-box")?.textContent ?? null).toBe(code);
    expect(text().includes("You had not saved this code.")).toBe(code !== null);
  });

  it("says so and offers the new code first, then a new list", async () => {
    addRoom(ROOM, "Küche");
    m.state = ENDED;
    device.createCode.mockImplementation(async () => {
      set({ ...ON, saved: false });
      return ok;
    });
    show();
    expect(q(".code-head + .code-notice")?.textContent).toBe(`${messageFor("code_ended")} Your boards are still in this browser.`);
    expect([head(), names()]).toEqual([["Enter your new code", "Back to start"], ["Show my boards", "Save my boards with a new code", "Go on without a code"]]);
    press("Save my boards with a new code");
    await waitUntil(() => q(".code-box")?.textContent === CODE, "the new code");
    expect(h2()).toBe("Your personal code");
    press("Save later", ".dialog");
    expect(document.activeElement?.textContent).toBe("Your personal code");
  });

  it("without a board here there is nothing to save", () => {
    m.state = ENDED;
    show();
    expect(names()).toEqual(["Show my boards", "Go on without a code"]);
  });

  it("the news can be put away without a code; a failure says why", async () => {
    m.state = ENDED;
    device.stopCode.mockResolvedValueOnce(no("code_storage", "Cannot save.")).mockImplementation(async () => {
      set(OFF, null);
      return ok;
    });
    show();
    press("Go on without a code");
    await shows("Cannot save.");
    press("Go on without a code");
    await shows("This browser does not use a code any more.");
    expect([device.stopCode.mock.calls, navigate.mock.calls]).toEqual([[["list1", { evenUnsent: true }], ["list1", { evenUnsent: true }]], [["/"]]]);
  });

  it("an answer after the person left moves nobody", async () => {
    m.state = ENDED;
    const answer = held(device.stopCode);
    show();
    press("Go on without a code");
    navigate("/r/x");
    answer(ok);
    await settled();
    expect([navigate.mock.calls, q(".toast"), root.childElementCount]).toEqual([[["/r/x"]], null, 0]);
  });

  it("a new code that is saved while something is typed ends the page of the old one", async () => {
    addRoom(ROOM, "Küche");
    m.state = ENDED;
    device.createCode.mockImplementation(async () => {
      set({ ...ON, saved: false });
      return ok;
    });
    show();
    type("7K3M");
    press("Save my boards with a new code");
    await waitUntil(() => q(".code-box") !== null, "the new code");
    press("I wrote it down", ".dialog");
    await settled();
    press("Done", ".dialog");
    expect([h2(), text().includes(messageFor("code_ended"))]).toEqual(["Your personal code", false]);
  });
});

describe("a first code that waits for the server (P3-21)", () => {
  it("shows no code, tries again, and goes on by itself", async () => {
    m.state = { ...OFF, id: "list1", state: "pending", problem: { code: "network", message: "No server." } };
    device.syncMyBoards.mockResolvedValue(no("network", "No server."));
    show();
    expect(text()).toContain("Your code is not ready yet.No server.");
    expect([head(), names()]).toEqual([["Your personal code", "Back to start"], ["Try again", "Enter another code"]]);
    press("Try again");
    expect([locked(buttons()[0]), names()[0]]).toEqual([true, "Trying…"]);
    expect(text()).toContain("Your code is being saved…");
    press("Trying…"); // it runs already
    await waitUntil(() => !locked(buttons()[0]), "the button");
    expect(device.syncMyBoards).toHaveBeenCalledTimes(1);
    set({ ...ON, saved: false });
    expect(text()).toContain("Not saved yet.");
  });
});

describe("a link with a code (P3-21)", () => {
  it("opens the list and asks; the code is in no field and nothing is written", async () => {
    device.lookUpCode.mockResolvedValue({ ok: true, same: false, found: found(["Küche 10", "", "Küche 2"]) });
    show(CHARS);
    expect(text()).toBe("Opening your list…");
    await shows("This code opens 3 boards.");
    expect([...document.querySelectorAll(".code-names li")].map((li) => li.textContent)).toEqual(["Küche 2", "Küche 10", "Unnamed board"]);
    expect(text(".dialog-warning")).toBe("Did someone else send you this link? Then do not choose “This is my code”: they could open every board you add to it.");
    expect(new XMLSerializer().serializeToString(document)).not.toContain(CHARS);
    expect(document.querySelector("input")).toBeNull();
    expect(writes()).toEqual(NOTHING);
  });

  it.each([["", 0], [CHARS, 1]])("a broken one says so (%j)", async (link, requests) => {
    device.lookUpCode.mockResolvedValue(no("bad_code"));
    show(link);
    await shows("This link is incomplete");
    expect(names()).toEqual(["Enter my code", "Back to start"]);
    expect(device.lookUpCode).toHaveBeenCalledTimes(requests);
    press("Enter my code");
    expect(field().value).toBe("");
  });

  it.each([
    ["code_unknown", ["Enter my code", "Back to start"]],
    ["network", ["Try again", "Enter my code", "Back to start"]],
    ["list_newer", ["Reload", "Enter my code", "Back to start"]],
  ])("%s: the reason and what can help", async (code, ways) => {
    device.lookUpCode.mockResolvedValue(no(code));
    show(CHARS);
    await shows("Your boards could not be opened");
    expect(text(".problem-page")).toContain(`about ${code}`);
    expect(names()).toEqual(ways);
    if (code !== "network") return;
    device.lookUpCode.mockResolvedValue({ ok: true, same: false, found: found(["A"]) });
    press("Try again");
    await shows("This code opens 1 board.");
    expect(device.lookUpCode.mock.calls).toEqual([[CHARS], [CHARS]]);
  });

  it("an answer that comes after the person left changes nothing on the next page", async () => {
    let answer = (): void => {};
    device.lookUpCode.mockImplementation(() => new Promise((resolve) => (answer = () => resolve(no("network")))));
    show(CHARS);
    navigate("/r/x");
    answer();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.childElementCount).toBe(0);
  });
});

describe("the first question (P3-21)", () => {
  async function ask(boards = ["Küche"], link = false): Promise<void> {
    device.lookUpCode.mockResolvedValue({ ok: true, same: false, found: found(boards) });
    show(link ? CHARS : null);
    if (!link) send(CODE);
    await shows("This code opens");
  }
  const used = (state: Partial<CodeState> = {}): void =>
    void device.useCode.mockImplementation(async () => {
      set({ ...ON, ...state });
      return ok;
    });

  it("no choice stands out or has the focus, and Cancel writes nothing", async () => {
    await ask();
    expect([names(), filled()]).toEqual([["This is my code", "Only copy the boards", "Cancel"], []]);
    expect(document.activeElement?.tagName).toBe("H2");
    expect(q(".dialog-warning")).toBeNull(); // only for a link
    expect(head()).toEqual([]); // Cancel is the way back
    expect(text()).toContain("If you go on, anyone who uses this browser can open this board.");
    expect(text()).toContain("It opens here from now on. The code is not kept, and boards you add later do not follow.");
    expect(text()).not.toContain("present code");
    press("Cancel");
    expect([navigate.mock.calls, writes()]).toEqual([[["/"]], NOTHING]);
  });

  it("without boards there is nothing to copy", async () => {
    await ask([]);
    expect(names()).toEqual(["This is my code", "Cancel"]);
    expect(h2()).toBe("This code opens 0 boards.");
    expect(text()).not.toContain("anyone who uses this browser");
  });

  it("“This is my code” takes it and arrives at the start page", async () => {
    let answer = (): void => {};
    device.useCode.mockImplementation(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      set(ON);
      return ok;
    });
    await ask();
    buttons()[0]?.focus();
    press("This is my code");
    await waitUntil(() => buttons().every(locked), "the choices are locked");
    // The pressed button keeps the focus, and what happens stands above the choices.
    expect(document.activeElement).toBe(buttons()[0]);
    expect([text("[role=status]"), q("[role=status] + .code-choices") !== null]).toEqual(["Getting your boards…", true]);
    press("Cancel");
    press("This is my code");
    expect(navigate).not.toHaveBeenCalled();
    answer();
    await shows("2 boards from the code are in this browser now.");
    expect(device.useCode.mock.calls).toEqual([[found(["Küche"]), { evenUnsent: false }]]);
    expect([navigate.mock.calls, device.joinDeviceBoards.mock.calls]).toEqual([[["/"]], []]);
  });

  it("says no number when the boards may not be here yet", async () => {
    used({ problem: { code: "network", message: "No server." } });
    await ask();
    press("This is my code");
    await shows("This browser uses your code now.");
  });

  it("“Only copy the boards” takes no code", async () => {
    device.copyBoards.mockResolvedValueOnce(no("code_storage")).mockResolvedValue({ ok: true, count: 1 });
    await ask(["A", "B"]);
    press("Only copy the boards");
    await shows("about code_storage");
    expect(buttons().some(locked)).toBe(false);
    press("Only copy the boards");
    await shows("1 board from the code is in this browser now.");
    expect(writes()).toEqual([0, 2, 0, 0, 0, 0]);
  });

  it("“Only copy the boards” says so when all of them were here already", async () => {
    device.copyBoards.mockResolvedValue({ ok: true, count: 0 });
    await ask(["A"]);
    press("Only copy the boards");
    await shows("The boards from the code were in this browser already.");
  });

  it("with another code in use it says what happens to that one", async () => {
    m.state = ON;
    device.lookUpCode.mockResolvedValue({ ok: true, same: false, found: found(["A"]) });
    show();
    press("Use another code");
    expect(names()).toEqual(["Show my boards", "Cancel"]);
    send(CODE);
    await shows("This browser then stops using your present code; the boards that are here stay.");
  });

  it("a code that another tab took into use meanwhile is not replaced without a word", async () => {
    used();
    await ask(["A"], true);
    set(ON, "another");
    press("This is my code");
    await shows("This browser then stops using your present code; the boards that are here stay.");
    expect([h2(), text(".dialog-warning") !== "", writes()]).toEqual(["This code opens 1 board.", true, NOTHING]);
    set({ id: "list2" }, "one more");
    press("This is my code");
    await new Promise((r) => setTimeout(r, 0));
    expect(writes()).toEqual(NOTHING);
    press("This is my code");
    await shows("2 boards from the code are in this browser now.");
  });

  it("when another tab entered this very code, nothing is replaced", async () => {
    used();
    await ask();
    set(ON, CODE);
    press("This is my code");
    await shows("2 boards from the code are in this browser now.");
  });

  it.each<[string, Partial<CodeState>, string | null]>([
    ["its list ended", ENDED, null],
    ["another tab stopped it", OFF, null],
    ["another tab entered this very code", { id: "list2" }, CODE],
  ])("when the present code went while the question was open, one press is enough: %s", async (_, state, code) => {
    set(ON, "another");
    used();
    await ask(["A"], true);
    expect(text()).toContain("This browser then stops using your present code");
    set(state, code);
    press("This is my code");
    await shows("2 boards from the code are in this browser now.");
    expect(device.useCode).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["This is my code", device.useCode, () => held(device.useCode)],
    ["Only copy the boards", device.copyBoards, () => held(device.copyBoards)],
  ])("“%s”: an answer after the person left moves nobody", async (choice, call, hold) => {
    const answer = hold();
    await ask();
    press(choice);
    await waitUntil(() => call.mock.calls.length === 1, "the call");
    navigate("/r/x");
    answer({ ...ok, count: 1 });
    await settled();
    expect([navigate.mock.calls, q(".toast"), root.childElementCount]).toEqual([[["/r/x"]], null, 0]);
  });

  it("a code that was never saved is shown first; still not saved, nothing happens", async () => {
    set({ ...ON, saved: false }, "MINE-9QTX");
    used();
    await ask(["A"], true);
    press("This is my code");
    expect(q(".code-box")?.textContent).toBe("MINE-9QTX");
    // Not the code that was just entered: it says so first.
    expect(document.activeElement?.textContent).toBe("This browser uses this code now. Save it before you change to the other one. This code opens 2 boards in any browser.");
    press("Cancel", ".dialog");
    await new Promise((r) => setTimeout(r, 0));
    expect([h2(), writes()]).toEqual(["This code opens 1 board.", NOTHING]);
    press("This is my code");
    press("I wrote it down", ".dialog");
    await settled();
    press("Done", ".dialog");
    await shows("2 boards from the code are in this browser now.");
  });

  it("changes that are not in the old list: how many, try again, or go on without them", async () => {
    m.state = ON;
    device.useCode.mockResolvedValue(no("code_unsent", "x", { waiting: 3 }));
    await ask(["A"], true);
    press("This is my code");
    await shows("3 changes are not in your list yet.");
    expect(text(".dialog")).toContain("they stay in this browser, but your other devices will not get them.");
    expect(names(".dialog")).toEqual(["Cancel", "Continue anyway", "Try again"]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    press("Try again", ".dialog");
    await waitUntil(() => device.useCode.mock.calls.length === 2 && q(".dialog") !== null, "the question again");
    press("Cancel", ".dialog");
    await new Promise((r) => setTimeout(r, 0));
    expect(h2()).toBe("This code opens 1 board.");
    press("This is my code");
    await waitUntil(() => device.useCode.mock.calls.length === 3 && q(".dialog") !== null, "the question");
    used();
    press("Continue anyway", ".dialog");
    await shows("2 boards from the code are in this browser now.");
    expect(device.useCode.mock.calls.map((c) => c[1].evenUnsent)).toEqual([false, false, false, true]);
  });

  it("an AI app that opens a board of this browser: the board is named, and its owner gets the way there", async () => {
    addRoom(ROOM, "Küche");
    expect(getRoom(ROOM)?.name).toBe("Küche");
    device.useCode.mockResolvedValue(no("ai_board_here", "x", { roomId: ROOM }));
    await ask();
    press("This is my code");
    await shows("An AI app in this list can open “Küche”, but this board is not in the list. Close the board for the AI app first, then enter the code again.");
    expect(text()).not.toContain("Do that on the device");
    press("Open its AI page");
    expect(navigate).toHaveBeenCalledWith(`/r/${ROOM}/tokens`);
  });

  it("where this browser cannot do that, it says which one can", async () => {
    addRoom(ROOM, "", "edit");
    expect(listRooms()).toHaveLength(1);
    device.useCode.mockResolvedValue(no("ai_board_here", "x", { roomId: ROOM }));
    await ask();
    press("This is my code");
    await shows("“Unnamed board”");
    expect(text()).toContain("Do that on the device where you connected the AI app.");
    expect(names()).toEqual(["This is my code", "Only copy the boards", "Cancel"]);
  });

  it("any other failure stands under the choices; another code in use by now draws the page again", async () => {
    device.useCode.mockResolvedValueOnce(no("network"));
    await ask();
    press("This is my code");
    await shows("about network");
    expect(h2()).toBe("This code opens 1 board.");
    buttons()[0]?.focus();
    device.useCode.mockResolvedValueOnce(no("timeout"));
    press("This is my code");
    await shows("about timeout");
    expect(document.activeElement?.textContent).toBe("This is my code");
    device.useCode.mockImplementation(async () => {
      set(ON);
      return no("code_changed", "Another code.");
    });
    press("This is my code");
    await shows("Another code.");
    expect(h2()).toBe("Your personal code");
  });
});

describe("the second question (P3-21)", () => {
  async function ask(link: boolean): Promise<void> {
    device.lookUpCode.mockResolvedValue({ ok: true, same: false, found: found(["A"]) });
    device.useCode.mockImplementation(async () => {
      set({ ...ON, onlyHere: HERE });
      return ok;
    });
    show(link ? CHARS : null);
    if (!link) send(CODE);
    await shows("This code opens");
    press("This is my code");
    await shows("here are not in your list.");
  }

  it("names the boards and the AI apps, and does not repeat the warning about the link", async () => {
    await ask(true);
    expect(h2()).toBe("2 boards and 1 AI app here are not in your list.");
    expect([...document.querySelectorAll(".code-names li")].map((li) => li.textContent)).toEqual(["Küche", "Unnamed board", "Claude (AI app)"]);
    expect(q(".dialog-warning")).toBeNull();
    expect(text()).toContain("Then everyone with your code can open them.");
    expect([names(), filled(), document.activeElement?.tagName]).toEqual([["Add them", "Do not add them"], [], "H2"]);
  });

  it("leaving the page or keeping them adds nothing", async () => {
    await ask(false);
    expect(q(".dialog-warning")).toBeNull();
    press("Do not add them");
    expect([navigate.mock.calls, device.joinDeviceBoards.mock.calls.length]).toEqual([[["/"]], 0]);
  });

  it("adds them to the list that was on screen, and a failure can be tried again", async () => {
    await ask(false);
    device.joinDeviceBoards.mockResolvedValueOnce(no("list_full")).mockResolvedValue(ok);
    press("Add them");
    set({ id: "list2", onlyHere: { ...HERE, boards: [...HERE.boards, { id: "new", name: "Fremd" }] } }); // another tab
    await shows("about list_full");
    press("Add them");
    await shows("boards from the code are in this browser now.");
    // Only what the question named.
    expect(device.joinDeviceBoards.mock.calls.map(([shown]) => [shown.id, shown.onlyHere])).toEqual([["list1", HERE], ["list1", HERE]]);
  });

  it.each(["code_changed", "code_off", "code_ended"])("%s: there is nothing to add to any more, and the page says why", async (code) => {
    await ask(false);
    device.joinDeviceBoards.mockResolvedValue(no(code));
    press("Add them");
    await waitUntil(() => h2() === "Your personal code", "the page of the code");
    expect([text(".code-notice"), navigate.mock.calls]).toEqual([`about ${code}`, []]);
  });

  it("an answer after the person left moves nobody", async () => {
    await ask(false);
    const answer = held(device.joinDeviceBoards);
    press("Add them");
    navigate("/r/x");
    answer(ok);
    await settled();
    expect([navigate.mock.calls, q(".toast"), root.childElementCount]).toEqual([[["/r/x"]], null, 0]);
  });
});

describe("your personal code (P3-21)", () => {
  it("one filled button; the code itself is not on the page", () => {
    set(ON);
    show();
    expect(text()).toContain("It opens your list of 2 boards in any browser.");
    expect(text()).not.toContain("Not saved yet");
    expect([head(), names()]).toEqual([["Your personal code", "Back to start"], ["Show my code", "Make a new code", "Use another code", "Stop using it here", "Delete my list"]]);
    // Each row says what its button is about, and what it does.
    expect([...document.querySelectorAll(".code-row strong")].map((el) => el.textContent)).toEqual(["New code", "Another code", "Your code here", "Your list"]);
    for (const b of buttons(".code-rows")) expect(document.getElementById(b.getAttribute("aria-describedby") ?? "")?.className).toBe("hint");
    expect(filled()).toEqual(["Show my code"]);
    expect(new XMLSerializer().serializeToString(root)).not.toContain("7K3M");
    press("Show my code");
    expect(q(".code-box")?.textContent).toBe(CODE);
  });

  it.each([
    ["network", "The server cannot be reached. Your boards are still in this browser.", "Try again"],
    ["list_full", "about it", "Try again"],
    ["rate_limited", "about it", "Try again"],
    ["list_newer", "about it", "Reload"],
    ["internal", "Your list could not be updated.", "Try again"],
  ])("a problem of the list: %s", async (code, message, way) => {
    set({ ...ON, problem: { code, message: "about it" } });
    device.syncMyBoards.mockResolvedValueOnce(no(code)).mockImplementation(async () => {
      set({ problem: null });
      return ok;
    });
    show();
    expect([text(".code-notice p"), names()[0]]).toEqual([message, way]);
    if (way === "Reload") return;
    press(way);
    expect([locked(buttons()[0]), names()[0]]).toEqual([true, "Trying…"]);
    await waitUntil(() => !locked(buttons()[0]), "the button");
    buttons()[0]?.focus();
    press(way);
    await waitUntil(() => q(".code-notice") === null, "the page without the box");
    expect(document.activeElement?.tagName).toBe("H2");
  });

  it("a change keeps the focus on the same button", () => {
    set(ON);
    show();
    buttons()[2]?.focus();
    const before = document.activeElement;
    set({ boards: 5 });
    expect(text()).toContain("It opens your list of 5 boards");
    expect([document.activeElement === before, document.activeElement?.textContent]).toEqual([false, "Use another code"]);
  });

  it("what is only here can join the list later", async () => {
    set({ ...ON, onlyHere: { boards: [{ id: ROOM, name: "Küche" }], apps: [] } });
    device.joinDeviceBoards.mockImplementation(async () => {
      set({ boards: 3, onlyHere: { boards: [], apps: [] } });
      return ok;
    });
    show();
    expect(text()).toContain("1 board here is not in your list.");
    press("Add to my list");
    expect(names()).toEqual(["Add it", "Do not add it"]);
    press("Do not add it");
    expect([h2(), writes()]).toEqual(["Your personal code", NOTHING]);
    press("Add to my list");
    press("Add it");
    await shows("It opens your list of 3 boards");
    expect([navigate.mock.calls.length, names().includes("Add to my list")]).toEqual([0, false]);
  });

  it("a new code that is not confirmed: keep both, and try again", async () => {
    m.sent = "NEW";
    set({ ...ON, changing: true, problem: { code: "network", message: "No server." } });
    show();
    expect(text(".code-notice p")).toBe("The server has not confirmed your new code yet. Keep both codes until this page shows which one works. No server.");
    expect([names().includes("Make a new code"), document.querySelectorAll(".code-notice").length]).toEqual([false, 1]);
    expect(text()).not.toContain("in any browser"); // nobody knows which code does
    device.useNewCode.mockResolvedValueOnce(no("code_busy", "Another tab is at it."));
    press("Try again");
    await waitUntil(() => document.querySelectorAll(".code-notice").length === 2, "the reason"); // the state does not have it
    expect(device.useNewCode).toHaveBeenLastCalledWith({ id: "list1", old: CODE, code: "NEW" }); // the one that waits
    expect(text(".code-notice")).toBe("Another tab is at it.");
    device.useNewCode.mockImplementation(async () => {
      set({ changing: false, problem: null });
      return ok;
    });
    press("Try again");
    await shows("The new code works now.");
    expect(names()).toContain("Make a new code");
  });

  it("a new code that another tab got confirmed: the page keeps its promise and says which one works", async () => {
    m.sent = "NEW";
    set({ ...ON, changing: true });
    show();
    set({ changing: false }, "NEW");
    expect(text(".code-notice")).toBe("The new code works now. Your other devices need it.");
    await waitUntil(() => spoken() === "The new code works now. Your other devices need it.", "the live region"); // nobody pressed anything
    set({ boards: 9 }, "NEW"); // a sync later it is still news
    expect(text(".code-notice")).toBe("The new code works now. Your other devices need it.");
  });

  it("“Try again” sends the code that waits by now, also when nothing else changed", () => {
    m.sent = "NEW";
    set({ ...ON, changing: true });
    show();
    m.sent = "NEWER";
    set({}, "NEW");
    device.useNewCode.mockResolvedValue(ok);
    press("Try again");
    expect(device.useNewCode).toHaveBeenCalledWith({ id: "list1", old: "NEW", code: "NEWER" });
  });

  it("a third code took the place of both: neither is called the one that works", () => {
    m.sent = "NEW";
    set({ ...ON, changing: true });
    show();
    set({ changing: false }, "THIRD");
    expect(text(".code-notice")).toBe("This browser uses another code now. Look at this page again.");
  });

  it("a list without boards says so", () => {
    set({ ...ON, boards: 0 });
    show();
    expect(text(".code-lead")).toBe("Your list has no boards.");
  });

  it("a new code that was refused is named", () => {
    set({ ...ON, refused: "Full." });
    show();
    expect(text(".code-notice")).toBe("Your last new code does not work. “Show my code” shows the one that works. Full.");
  });

  it("stops using the code after a question that starts on Cancel", async () => {
    set(ON);
    device.stopCode.mockImplementation(async () => {
      set(OFF, null);
      return ok;
    });
    show();
    press("Stop using it here");
    await shows("Stop using your code here?");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(text(".dialog")).toContain("Your boards stay in this browser.");
    expect(q(".dialog .danger")).toBeNull(); // nothing is lost
    press("Cancel", ".dialog");
    press("Stop using it here");
    await waitUntil(() => q(".dialog") !== null, "the question");
    press("Stop using it here", ".dialog");
    await shows("This browser does not use a code any more.");
    expect([device.stopCode.mock.calls, navigate.mock.calls]).toEqual([[["list1", { evenUnsent: false }]], [["/"]]]);
  });

  it("a code that was never saved is shown before it is left", async () => {
    set({ ...ON, saved: false });
    show();
    press("Stop using it here");
    expect(q(".code-box")).not.toBeNull();
    // It says why, and that way out gives the whole thing up.
    expect(document.activeElement?.textContent).toBe("Save your code before you stop using it here. This code opens 2 boards in any browser.");
    press("Cancel", ".dialog");
    await new Promise((r) => setTimeout(r, 0));
    expect([q(".dialog"), device.stopCode.mock.calls.length]).toEqual([null, 0]);
  });

  it("stopping with changes that wait asks about them, and names a new code that is not confirmed", async () => {
    m.sent = "NEW";
    set({ ...ON, changing: true });
    device.stopCode.mockResolvedValueOnce(no("code_unsent", "x", { waiting: 1 })).mockResolvedValueOnce(no("code_unsent", "x", { waiting: 2 })).mockResolvedValue(ok);
    show();
    press("Stop using it here");
    await shows("Stop using your code here?");
    press("Stop using it here", ".dialog");
    // The new code counts as a change, but the person changed nothing.
    await shows("Your new code is not confirmed");
    expect(text(".dialog-body p")).toBe("The server has not confirmed your new code yet. Keep both codes.");
    expect(text(".dialog")).not.toContain("change");
    press("Try again", ".dialog");
    await shows("1 change is not in your list yet.");
    expect(text(".dialog")).toContain("The server has not confirmed your new code yet. Keep both codes.");
    press("Continue anyway", ".dialog");
    await shows("This browser does not use a code any more.");
    expect(device.stopCode.mock.calls[2]).toEqual(["list1", { evenUnsent: true }]);
  });

  it("what became of the changes and the new code stands in the question while it is open", async () => {
    m.sent = "NEW";
    set({ ...ON, changing: true, waiting: 2 });
    device.stopCode.mockResolvedValueOnce(no("code_unsent", "x", { waiting: 2 })).mockResolvedValue(ok);
    show();
    press("Stop using it here");
    await shows("Stop using your code here?");
    press("Stop using it here", ".dialog");
    await shows("1 change is not in your list yet.");
    const asks = (): (string | null | undefined)[] => [q(".dialog h2")?.textContent, ...[...document.querySelectorAll(".dialog-body p")].map((p) => p.textContent)];
    set({ waiting: 1 });
    expect(asks()).toEqual(["Your new code is not confirmed", "The server has not confirmed your new code yet. Keep both codes."]);
    set({ changing: false, waiting: 1 }, "NEW");
    expect(asks()).toEqual(["Some changes are not saved in your list", expect.stringContaining("1 change is not"), "The new code works now. Your other devices need it."]);
    set({ waiting: 0 }, "NEW");
    expect(asks()).toEqual(["Go on now?", "The new code works now. Your other devices need it."]);
    set({ refused: "Full." }, CODE);
    expect(asks()).toEqual(["Go on now?", "Your last new code does not work. “Show my code” shows the one that works."]);
    press("Continue anyway", ".dialog");
    await shows("This browser does not use a code any more.");
    expect(m.watchers.size).toBe(1); // the page
  });

  it.each<[string, Partial<CodeState>, string | null]>([["stops the code", OFF, null], ["enters another code", { id: "list2" }, "X"]])("the question goes when another tab %s", async (_, state, code) => {
    set({ ...ON, waiting: 1 });
    device.stopCode.mockResolvedValueOnce(no("code_unsent", "x", { waiting: 1 }));
    show();
    press("Stop using it here");
    await shows("Stop using your code here?");
    press("Stop using it here", ".dialog");
    await shows("1 change is not in your list yet.");
    set({ waiting: 0 });
    expect(text(".dialog-body p")).toBe("Your changes are in your list now.");
    set(state, code);
    await settled();
    expect([q(".dialog"), device.stopCode.mock.calls.length]).toEqual([null, 1]);
  });

  it("why something failed does not follow to the field for another code", async () => {
    set(ON);
    device.deleteList.mockResolvedValue(no("storage_full", "Full."));
    show();
    press("Delete my list");
    await waitUntil(() => q(".dialog") !== null, "the question");
    press("Delete list", ".dialog");
    await shows("Full. This browser still uses your code.");
    press("Use another code");
    expect([h2(), q(".code-notice")]).toEqual(["Enter your personal code", null]);
  });

  it("deletes the list after a question that starts on Cancel; a failure says that the code is still in use", async () => {
    set(ON);
    device.deleteList.mockResolvedValueOnce(no("network", "No server.", { unsure: true })).mockImplementation(async () => {
      set(OFF, null);
      return ok;
    });
    show();
    press("Delete my list");
    await shows("Delete your list?");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(text(".dialog")).toContain("Your boards are not deleted and stay in the browsers that have them.");
    press("Delete list", ".dialog");
    await waitUntil(() => q(".code-notice") !== null, "the reason");
    expect(text(".code-notice")).toBe("The server did not confirm that your list is deleted. This browser still uses your code.");
    press("Delete my list");
    await waitUntil(() => q(".dialog") !== null, "the question");
    press("Delete list", ".dialog");
    await shows("Your list is deleted. Your boards are still in this browser.");
    expect(device.deleteList.mock.calls).toEqual([["list1"], ["list1"]]);
  });

  it.each<[string, Partial<CodeState>, string]>([
    ["the list ends", { ...ENDED, problem: { code: "code_ended", message: "It ended." } }, messageFor("code_ended")],
    ["a sync works", {}, "It opens your list of 2 boards"],
  ])("why something failed leaves the page when that is old: %s", async (_, state, now) => {
    set({ ...ON, problem: { code: "network", message: "No server." } });
    device.deleteList.mockResolvedValue(no("network", "No server.", { unsure: true }));
    show();
    press("Delete my list");
    await waitUntil(() => q(".dialog") !== null, "the question");
    press("Delete list", ".dialog");
    await shows("The server did not confirm");
    set({}); // a sync without an answer
    expect(text()).toContain("This browser still uses your code.");
    set({ problem: null, ...state }, null);
    expect([text().includes("This browser still uses your code."), text().includes(now)]).toEqual([false, true]);
  });

  it("a change in the background leaves the page where the person reads", () => {
    set(ON);
    show();
    document.documentElement.scrollTop = 331;
    const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => void (document.documentElement.scrollTop = 0));
    set({ boards: 9 });
    focus.mockRestore();
    expect([text().includes("It opens your list of 9 boards"), document.documentElement.scrollTop]).toEqual([true, 331]);
    document.documentElement.scrollTop = 0;
  });

  it("another code in use by now: nothing else happens, and the page says it", async () => {
    set(ON);
    device.deleteList.mockImplementation(async () => {
      set({ id: "list2", boards: 7 });
      return no("code_changed", "Another code.");
    });
    show();
    press("Delete my list");
    await waitUntil(() => q(".dialog") !== null, "the question");
    press("Delete list", ".dialog");
    await shows("Another code.");
    expect(text(".code-notice")).toBe("Another code.");
    set({ boards: 7, waiting: 1 }); // still true
    expect(text(".code-notice")).toBe("Another code.");
    expect(text()).toContain("It opens your list of 7 boards");
  });

  it("puts a message about the page before away", () => {
    showToast({ text: "Card archived" });
    set(ON);
    show();
    expect(q(".toast")).toBeNull();
  });

  it("stops watching when the page is gone", () => {
    set(ON);
    show();
    expect(m.watchers.size).toBe(1);
    root.replaceChildren();
    set({ boards: 9 });
    expect([m.watchers.size, root.childElementCount]).toEqual([0, 0]);
  });
});
