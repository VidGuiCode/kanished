import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeResult, CodeState } from "../device/my-boards";
import { closeAllDialogs } from "../ui/dialog";
import { downloadBlob } from "../ui/download";
import { qrSvg } from "../ui/qr";
import { closeToast } from "../ui/toast";
import { waitUntil } from "../testutil/wait";
import { CODE_WARNING, onlyHereText, openNewCode, openSaveCode } from "./save-code";

const CODE = "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG";
const NEW = "1111-2222-3333-4444-5555-6666-7777";
const OFF: CodeState = { id: "", state: "off", saved: false, changing: false, refused: null, boards: 0, waiting: 0, onlyHere: { boards: [], apps: [] }, problem: null };
const ON: CodeState = { ...OFF, id: "list1", state: "on", boards: 3 };
const no = (code: string, message = `about ${code}`): CodeResult & { ok: false } => ({ ok: false, code, message });

// One settable state stands for the whole layer below the views.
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
  joinDeviceBoards: vi.fn(),
  markCodeSaved: vi.fn(),
  prepareNewCode: vi.fn(),
  useNewCode: vi.fn(),
}));
vi.mock("../ui/download", () => ({ downloadBlob: vi.fn() }));
const device = vi.mocked(await import("../device/my-boards"));

function set(state: Partial<CodeState>, code: string | null = null): void {
  m.state = { ...(m.state as CodeState), ...state };
  m.code = code;
  for (const f of [...m.watchers]) f();
}
const made = async (): Promise<CodeResult> => {
  set(ON, CODE);
  return { ok: true };
};

const q = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel);
const body = (): string => q(".save-code")?.textContent ?? "";
const buttons = (): string[] => [...document.querySelectorAll(".save-code button")].map((b) => b.textContent ?? "");
const footer = (): string[] => [...document.querySelectorAll(".save-code .dialog-actions button")].map((b) => b.textContent ?? "");
// The filled buttons: the others carry a class that makes them quiet, as those of .share-actions do.
const filled = (): string[] =>
  [...document.querySelectorAll(".save-code button")]
    .filter((b) => (b.closest(".share-actions") === null ? !b.matches(".dialog-cancel, .secondary-button") : b.matches(".share-copy")))
    .map((b) => b.textContent ?? "");
const press = (text: string): void => {
  const b = [...document.querySelectorAll<HTMLButtonElement>(".dialog button")].filter((x) => x.textContent === text).pop();
  if (b === undefined) throw new Error(`no button ${text}: ${buttons().join(", ")}`);
  b.click();
};
// settled lets a press that saves something in this browser finish.
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const shows = (text: string): Promise<void> => waitUntil(() => document.body.textContent?.includes(text) === true, text);
const clipboard = (writeText: (text: string) => Promise<void>): void => void vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
const read = (blob: Blob): Promise<string> =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });
const codeOnScreen = (): boolean => new XMLSerializer().serializeToString(document).includes(CODE.slice(0, 4));

beforeEach(() => {
  m.state = OFF;
  m.code = m.sent = null;
  m.watchers.clear();
  vi.resetAllMocks();
  device.markCodeSaved.mockImplementation(async () => {
    set({ saved: true }, m.code);
    return { ok: true };
  });
  device.createCode.mockImplementation(made);
});
afterEach(() => {
  m.state = ON; // nothing to ask any more
  closeAllDialogs();
  closeAllDialogs();
  closeToast();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

describe("onlyHereText", () => {
  const b = (n: number): { id: string; name: string }[] => Array.from({ length: n }, (_, i) => ({ id: String(i), name: "" }));
  it.each([
    [0, 0, ""],
    [1, 0, "1 board here is not in your list."],
    [0, 1, "1 AI app here is not in your list."],
    [3, 1, "3 boards and 1 AI app here are not in your list."],
    [0, 2, "2 AI apps here are not in your list."],
  ])("%i boards and %i apps", (boards, apps, text) => {
    expect(onlyHereText({ boards: b(boards), apps: b(apps) })).toBe(text);
  });
});

describe("the save dialog (P3-21)", () => {
  it("shows no code before the server has the list, then the code with its warning, read from its first sentence", async () => {
    let answer = (): void => {};
    device.createCode.mockImplementation(async () => {
      set({ id: "list1", state: "pending" }); // stored, not confirmed
      await new Promise<void>((resolve) => (answer = resolve));
      return made();
    });
    openSaveCode();
    expect(body()).toContain("Creating your code…");
    expect(footer()).toEqual(["Close"]);
    expect(codeOnScreen()).toBe(false);
    answer();
    await shows("This code opens 3 boards in any browser.");
    expect(document.activeElement?.textContent).toBe("This code opens 3 boards in any browser.");
    expect(q(".ai-warning")?.textContent).toBe(CODE_WARNING);
    // The code comes before the warning, and nothing is red.
    expect([...(q(".save-code")?.children ?? [])].map((el) => el.querySelector(".code-box") !== null || el.className)).toEqual(["", true, "ai-warning", "field-error", "dialog-actions"]);
    expect(q(".dialog-warning")).toBeNull();
    expect(q(".code-box")?.textContent).toBe(CODE);
    expect(q(".code-box")?.getAttribute("aria-hidden")).toBe("true");
    // A page translator sends the text of the page to another site: never the code.
    const texts = [...document.querySelectorAll(".save-code *")].filter((el) => el.children.length === 0 && /7 ?K ?3 ?M/.test(el.textContent ?? ""));
    expect([texts.length, texts.every((el) => el.closest("[translate=no]") !== null)]).toEqual([2, true]);
    expect(q(".save-code .sr-only")?.textContent).toBe("The code: 7 K 3 M, 9 Q T X, A B C D, 0 0 1 1, 5 6 7 8, W X Y Z, 1 2 F G");
    expect(buttons()).toEqual(["Copy code", "Show QR code", "Download file", "Save later", "I wrote it down"]);
    expect(filled()).toEqual(["Copy code"]);
    expect(device.markCodeSaved).not.toHaveBeenCalled();
  });

  it("says what stays out", () => {
    set({ ...ON, onlyHere: { boards: [{ id: "a", name: "X" }], apps: [] } }, CODE);
    openSaveCode();
    expect(body()).toContain("This code opens 3 boards in any browser. 1 board here is not in your list.");
    expect(device.createCode).not.toHaveBeenCalled();
  });

  it("a refusal has its text and Try again, and no code", async () => {
    device.createCode.mockResolvedValueOnce(no("rate_limited", "Wait a day."));
    openSaveCode();
    await shows("Wait a day.");
    expect([footer(), codeOnScreen()]).toEqual([["Close", "Try again"], false]);
    press("Try again");
    await shows(CODE);
    expect(device.createCode).toHaveBeenCalledTimes(2);
  });

  it("without a board there is nothing to try again", async () => {
    device.createCode.mockResolvedValueOnce(no("code_no_board"));
    openSaveCode();
    await shows("about code_no_board");
    expect(footer()).toEqual(["Close"]);
  });

  it("when all boards stay here, it offers to add them, and says who can open them then", async () => {
    set({ id: "old", state: "ended" });
    device.createCode.mockResolvedValueOnce(no("code_only_here"));
    device.joinDeviceBoards.mockResolvedValueOnce(no("network", "No server.")).mockResolvedValue({ ok: true });
    openSaveCode();
    await shows("Then everyone with your code can open them.");
    press("Add them to my list");
    await shows("No server.");
    expect(device.createCode).toHaveBeenCalledTimes(1);
    device.createCode.mockResolvedValueOnce(no("code_only_here"));
    press("Try again");
    await shows("about code_only_here");
    press("Add them to my list");
    await shows(CODE);
    expect(device.joinDeviceBoards.mock.calls.map(([shown]) => shown.id)).toEqual(["old", "old"]);
  });

  it("without an answer it says that the code is being saved, and goes on by itself when the server has it", async () => {
    device.createCode.mockImplementation(async () => {
      set({ id: "list1", state: "pending", problem: { code: "network", message: "No server." } });
      return no("network", "No server.");
    });
    openSaveCode();
    await shows("Your code is not ready yet.");
    expect([body().includes("No server."), footer(), codeOnScreen()]).toEqual([true, ["Close", "Try again"], false]);
    q(".dialog-cancel")?.focus();
    set({}); // another sync without an answer: nothing moves
    expect(document.activeElement?.textContent).toBe("Close");
    set({ ...ON }, CODE);
    expect(q(".code-box")?.textContent).toBe(CODE);
  });

  it("opened while the first code still waits, it tries again at once", async () => {
    set({ id: "list1", state: "pending" });
    device.syncMyBoards.mockImplementation(made);
    openSaveCode();
    await shows(CODE);
    expect(device.createCode).not.toHaveBeenCalled();
  });

  it("copying the code saves it: only Done is left", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    set(ON, CODE);
    openSaveCode();
    press("Copy code");
    await waitUntil(() => footer().join() === "Done", "Done");
    expect(writeText).toHaveBeenCalledWith(CODE); // never a link
    expect(device.markCodeSaved.mock.calls).toEqual([["list1"]]);
    expect(filled()).toEqual(["Done"]);
    press("Done");
    expect(q(".save-code")).toBeNull();
  });

  it("a copy that this browser cannot note is not called saved", async () => {
    clipboard(async () => {});
    set(ON, CODE);
    openSaveCode();
    device.markCodeSaved.mockResolvedValue(no("code_storage", "Cannot save."));
    press("Copy code");
    await shows("Cannot save.");
    expect([footer(), filled()]).toEqual([["Save later", "I wrote it down"], ["Copied"]]);
    press("I wrote it down");
    expect(footer()).toEqual(["Save later", "I wrote it down"]);
  });

  it("a clipboard that refuses selects the code and says how to copy it, and saves nothing", async () => {
    clipboard(async () => Promise.reject(new Error("no")));
    set(ON, CODE);
    openSaveCode();
    press("Copy code");
    await shows("Press Ctrl+C to copy.");
    expect(getSelection()?.toString()).toBe(CODE);
    expect([device.markCodeSaved.mock.calls.length, footer()]).toEqual([0, ["Save later", "I wrote it down"]]);
    q(".code-box")?.dispatchEvent(new Event("copy", { bubbles: true })); // the person did it
    press("I saved it");
    await settled();
    expect(device.markCodeSaved).toHaveBeenCalledTimes(1);
  });

  it("the file has the code, the address and the warning, but no link with the code", async () => {
    set(ON, CODE);
    openSaveCode();
    press("Download file");
    const [name, blob] = vi.mocked(downloadBlob).mock.calls[0] ?? [];
    expect(name).toMatch(/^kanished-code-\d{4}-\d\d-\d\d\.txt$/);
    const text = await read(blob as Blob);
    expect(text).toContain(`Your personal code for ${location.origin}/my-boards\n\n${CODE}\n\nSaved on `);
    expect(text).toContain(CODE_WARNING);
    expect(text).not.toContain("#");
    expect(footer()).toEqual(["Done"]);
    expect(buttons()).toContain("Downloaded");
  });

  it("the QR code has the link of the code; it is no proof, but the person can say so at once", async () => {
    set(ON, CODE);
    openSaveCode();
    press("Show QR code");
    expect(q(".share-qr svg path")?.getAttribute("d")).toBe(qrSvg(`${location.origin}/my-boards#c=${CODE.replaceAll("-", "")}`).querySelector("path")?.getAttribute("d"));
    expect(body()).toContain("Scan it with your phone's camera.");
    expect(device.markCodeSaved).not.toHaveBeenCalled();
    press("Hide QR code");
    expect(q(".share-qr svg")).toBeNull();
    // Nobody knows whether the phone has it: the button is a statement of the person.
    expect([footer(), filled()]).toEqual([["Save later", "I saved it"], ["I saved it"]]);
    press("I saved it");
    await settled();
    expect(device.markCodeSaved).toHaveBeenCalledTimes(1);
    expect(q(".save-code")).toBeNull();
  });

  it("the password manager is there only where the browser has one, and is no proof", async () => {
    const store = vi.fn<(credential: unknown) => Promise<void>>(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { credentials: { store } }));
    vi.stubGlobal("PasswordCredential", class { constructor(readonly data: unknown) {} });
    set(ON, CODE);
    openSaveCode();
    press("Save in password manager");
    await shows("If your browser does not ask, copy the code.");
    expect(store.mock.calls[0]?.[0]).toEqual({ data: { id: expect.stringMatching(/^My boards \d{4}-\d\d-\d\d \d\d:\d\d$/) as string, password: CODE } });
    expect(device.markCodeSaved).not.toHaveBeenCalled();
    store.mockRejectedValueOnce(new Error("no"));
    press("Save in password manager");
    await shows("That did not work. Copy the code.");
  });

  it("a person who wrote it down says so, and the same button is Done then; a double click is one press", async () => {
    set(ON, CODE);
    openSaveCode();
    const last = q(".dialog-actions .secondary-button");
    last?.focus();
    last?.click();
    await waitUntil(() => q("[aria-live=polite]")?.textContent === "Done", "the new name of the button, spoken");
    last?.dispatchEvent(new MouseEvent("click", { detail: 2 }));
    expect(device.markCodeSaved.mock.calls).toEqual([["list1"]]);
    expect([footer(), filled(), document.activeElement === last]).toEqual([["Done"], ["Done"], true]);
    press("Show QR code");
    expect(footer()).toEqual(["Done"]); // it is noted already
    press("Done");
    expect([q(".save-code"), device.markCodeSaved.mock.calls.length]).toEqual([null, 1]);
  });

  it("an Enter key that stays down is one press", async () => {
    set(ON, CODE);
    openSaveCode();
    const enter = (repeat: boolean): void => {
      const b = q(".dialog-actions button:last-child");
      const ev = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      if (b?.dispatchEvent(ev) === true) b.click(); // what a browser does
    };
    enter(false);
    enter(true);
    await settled();
    expect([device.markCodeSaved.mock.calls.length, footer()]).toEqual([1, ["Done"]]);
    enter(false);
    expect(q(".save-code")).toBeNull();
  });

  it("while a new code is not confirmed it shows both by name, promises for none that it works, and has no QR code", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    m.sent = NEW;
    set({ ...ON, saved: true, changing: true }, CODE);
    openSaveCode();
    expect(document.activeElement?.textContent).toBe("The server has not confirmed your new code yet. Keep both codes.");
    expect([...document.querySelectorAll(".save-code :is(h3, .code-box)")].map((el) => el.textContent)).toEqual(["Your old code", CODE, "Your new code", NEW]);
    expect([body().includes("in any browser"), buttons()]).toEqual([false, ["Copy code", "Download file", "Copy code", "Download file", "Close"]]);
    expect([filled(), q(".ai-warning")?.textContent]).toEqual([[], "Whoever has the code that works can open every board in your list. Nobody can restore a lost code."]);
    press("Copy code"); // the last one: the new code
    await waitUntil(() => writeText.mock.calls.length === 1, "the copy");
    expect([writeText.mock.calls, device.markCodeSaved.mock.calls.length]).toEqual([[[NEW]], 0]);
    // Each code has its name for a screen reader too, whose buttons have the same names.
    expect([...document.querySelectorAll(".save-code [role=group]")].map((el) => el.getAttribute("aria-label"))).toEqual(["Your old code", "Your new code"]);
    set({ changing: false }, CODE); // the server refused the new one
    expect(document.activeElement?.textContent).toBe("Your new code does not work. Your old code still works. This code opens 3 boards in any browser.");
    expect([buttons().includes("Show QR code"), q("[role=group]")]).toEqual([true, null]);
  });

  it("when the new code is confirmed while both show, it says that this one is left", () => {
    m.sent = NEW;
    set({ ...ON, saved: true, changing: true }, CODE);
    openSaveCode();
    m.sent = null;
    set({ changing: false }, NEW);
    expect([document.activeElement?.textContent, q(".code-box")?.textContent]).toEqual(["The new code works now. Your other devices need it. This code opens 3 boards in any browser.", NEW]);
  });

  it("two codes that show together never take the place of each other where they are saved", async () => {
    const store = vi.fn<(credential: { data: { id: string; password: string } }) => Promise<void>>(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { credentials: { store } }));
    vi.stubGlobal("PasswordCredential", class { constructor(readonly data: unknown) {} });
    m.sent = NEW;
    set({ ...ON, saved: true, changing: true }, CODE);
    openSaveCode();
    for (const kind of ["Save in password manager", "Download file"]) {
      for (const b of [...document.querySelectorAll<HTMLButtonElement>(".save-code button")].filter((x) => x.textContent === kind)) b.click();
    }
    await waitUntil(() => store.mock.calls.length === 2, "both");
    const entries = store.mock.calls.map(([c]) => [c.data.id.replace(/[\d-]+ [\d:]+ /, ""), c.data.password]);
    expect(entries).toEqual([["My boards old", CODE], ["My boards new", NEW]]);
    const files = vi.mocked(downloadBlob).mock.calls;
    expect(files.map(([name]) => name.replace(/[\d-]+\./, "."))).toEqual(["kanished-old-code.txt", "kanished-new-code.txt"]);
    expect(await Promise.all(files.map(async ([, blob]) => (await read(blob)).split(" for ")[0]))).toEqual(["Your old code", "Your new code"]);
  });

  it("in the way of something else it says why, and Cancel gives that up", () => {
    set(ON, CODE);
    openSaveCode({ intro: "Save it first." });
    expect([document.activeElement?.textContent, footer()]).toEqual(["Save it first. This code opens 3 boards in any browser.", ["Cancel", "I wrote it down"]]);
  });

  it("a list without boards says so", () => {
    set({ ...ON, boards: 0 }, CODE);
    openSaveCode();
    expect(document.activeElement?.textContent).toBe("Your list has no boards.");
  });

  it.each(["Save later", "Escape", "page"])("%s leaves the code unsaved, and says once that the dialog closed", (way) => {
    const onClosed = vi.fn();
    set(ON, CODE);
    openSaveCode({ onClosed });
    if (way === "Escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    else if (way === "page") closeAllDialogs();
    else press(way);
    expect(q(".save-code")).toBeNull();
    expect([device.markCodeSaved.mock.calls.length, onClosed.mock.calls.length, m.watchers.size]).toEqual([0, 1, 0]);
  });

  it("a code that is saved already has only Close", () => {
    set({ ...ON, saved: true }, CODE);
    openSaveCode();
    expect([footer(), filled()]).toEqual([["Close"], ["Copy code"]]);
    press("Download file");
    expect([footer(), filled(), device.markCodeSaved.mock.calls.length]).toEqual([["Close"], ["Copy code"], 0]);
  });

  it("a browser that cannot note it says so and stays", async () => {
    set(ON, CODE);
    openSaveCode();
    device.markCodeSaved.mockResolvedValue(no("code_storage", "Cannot save."));
    press("Show QR code");
    press("I saved it");
    await settled();
    expect(q(".save-code .field-error")?.textContent).toBe("Cannot save.");
  });

  it.each([
    [{ id: "list2" }, NEW, "This browser uses another code now."],
    [{ ...OFF }, null, "This browser does not use a code any more."],
    [{ state: "ended" as const }, null, "Your list is not on this server any more."],
  ])("a code that is not in use any more leaves the screen (%#)", (state, code, text) => {
    set(ON, CODE);
    openSaveCode();
    set(state, code);
    expect(body()).toContain(text);
    expect([codeOnScreen(), footer()]).toEqual([false, ["Close"]]);
  });

  it("a new code of the same list takes the place of the old one on screen", () => {
    set(ON, CODE);
    openSaveCode();
    set({ saved: true }, NEW);
    expect(q(".code-box")?.textContent).toBe(NEW);
  });
});

describe("the dialog of a new code (P3-21)", () => {
  beforeEach(() => {
    set({ ...ON, saved: true }, CODE);
    device.prepareNewCode.mockResolvedValue({ ok: true, id: "list1", old: CODE, code: NEW });
  });
  const onClosed = vi.fn();
  const open = async (): Promise<void> => {
    openNewCode({ onClosed });
    await waitUntil(() => q(".code-box")?.textContent === NEW, "the new code");
  };

  it("says what happens, has no QR code, and sends nothing before the person has saved it", async () => {
    await open();
    expect(body()).toContain("Save it first. Then your old code stops, and your other devices need this one.");
    expect(body()).toContain("Anyone who already opened your list still has the boards in it.");
    expect(body()).toContain(CODE_WARNING);
    expect([buttons(), filled()]).toEqual([["Copy code", "Download file", "Cancel", "I wrote it down"], ["Copy code"]]);
    const last = q(".dialog-actions .secondary-button");
    last?.click();
    last?.dispatchEvent(new MouseEvent("click", { detail: 2 })); // a double click sends nothing
    expect([footer(), filled(), device.useNewCode.mock.calls.length]).toEqual([["Cancel", "Use the new code"], ["Use the new code"], 0]);
    device.useNewCode.mockResolvedValue({ ok: true });
    press("Use the new code");
    await shows("The new code works now.");
    expect(q(".save-code")).toBeNull();
    expect(device.useNewCode).toHaveBeenCalledWith(expect.objectContaining({ id: "list1", old: CODE, code: NEW }));
  });

  it("Cancel with nothing kept forgets the code without a question", async () => {
    await open();
    press("Cancel");
    expect([q(".dialog"), q(".toast")]).toEqual([null, null]);
  });

  it.each(["Cancel", "Escape"])("%s after the code was kept asks, and going back shows the same code", async (way) => {
    await open();
    press("Download file");
    const leave = (): void => {
      if (way === "Cancel") press("Cancel");
      else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    };
    leave();
    await shows("The new code will not work. Your old code stays.");
    press("Go back");
    await waitUntil(() => q(".code-box")?.textContent === NEW, "the new code again");
    expect(footer()).toEqual(["Cancel", "Use the new code"]); // it was kept already
    expect([onClosed.mock.calls.length, device.prepareNewCode.mock.calls.length]).toEqual([0, 1]);
    leave();
    await shows("The new code will not work. Your old code stays.");
    press("Keep the old code");
    await waitUntil(() => onClosed.mock.calls.length === 1, "the end");
    expect(device.useNewCode).not.toHaveBeenCalled();
  });

  it.each(["the password manager", "copying it by hand"])("%s is no proof: the person says that it is saved before the code can be used", async (way) => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { credentials: { store: async () => {} } }));
    vi.stubGlobal("PasswordCredential", class {});
    device.useNewCode.mockResolvedValue({ ok: true });
    await open();
    if (way === "copying it by hand") q(".code-box")?.dispatchEvent(new Event("copy", { bubbles: true }));
    else {
      press("Save in password manager");
      await shows("If your browser does not ask, copy the code.");
    }
    expect([footer(), filled()]).toEqual([["Cancel", "I saved it"], ["I saved it"]]);
    // It can be saved all the same: who gives up hears that it is worth nothing, and nothing is taken for said.
    press("Cancel");
    await shows("The new code will not work. Your old code stays.");
    press("Go back");
    await waitUntil(() => q(".code-box")?.textContent === NEW, "the new code again");
    expect([footer(), filled()]).toEqual([["Cancel", "I saved it"], ["I saved it"]]);
    const last = q(".dialog-confirm");
    last?.click();
    last?.dispatchEvent(new MouseEvent("click", { detail: 2 }));
    expect([footer(), device.useNewCode.mock.calls.length]).toEqual([["Cancel", "Use the new code"], 0]);
    await waitUntil(() => q("[aria-live=polite]")?.textContent === "Use the new code", "the new name of the button, spoken");
    q(".code-box")?.dispatchEvent(new Event("copy", { bubbles: true })); // it was said already
    press("Use the new code");
    await shows("The new code works now.");
    expect(device.useNewCode).toHaveBeenCalledTimes(1);
  });

  it("another page gets no question, only the news", async () => {
    await open();
    press("Download file");
    history.replaceState(null, "", "/r/x");
    closeAllDialogs();
    await waitUntil(() => q(".toast") !== null, "the toast");
    expect([q(".dialog"), q(".toast")?.textContent, onClosed.mock.calls.length]).toEqual([null, "The new code will not work. Your old code stays.", 1]);
  });

  it.each<[string, Partial<CodeState>]>([["ended", { state: "ended" }], ["another list", { id: "list2" }]])("the dialog goes with the old code (%s) and does not promise that it works", async (_, state) => {
    await open();
    press("Download file");
    set(state, null);
    await waitUntil(() => onClosed.mock.calls.length === 1, "the end");
    expect([q(".dialog"), q(".toast")?.textContent]).toEqual([null, "The new code will not work."]);
  });

  it("the question goes when another tab takes another code into use, and no other new code is shown", async () => {
    await open();
    press("Download file");
    press("Cancel");
    await shows("The new code will not work. Your old code stays.");
    set({ id: "list2" }, "X");
    await waitUntil(() => onClosed.mock.calls.length === 1, "the end");
    expect([q(".dialog"), q(".toast")?.textContent, device.prepareNewCode.mock.calls.length]).toEqual([null, "The new code will not work.", 1]);
  });

  it.each([true, false])("a code that comes after the one of another tab is given up, and says so (dialog open: %j)", async (isOpen) => {
    await open();
    press("Download file");
    device.useNewCode.mockImplementation(async () => {
      m.sent = "X"; // the other one waits
      set({ changing: true }, CODE);
      return no("code_pending", "Later.");
    });
    press("Use the new code");
    if (!isOpen) closeAllDialogs();
    await shows("Another new code was made meanwhile. The one you had here will not work.");
    expect(document.body.textContent).not.toMatch(/Later|Keep both/);
    if (!isOpen) return;
    expect([q(".code-box"), footer()]).toEqual([null, ["Close"]]);
    press("Close");
    expect([q(".dialog"), onClosed.mock.calls.length]).toEqual([null, 1]);
  });

  it("while it is sent the buttons do nothing but keep the focus", async () => {
    await open();
    press("Download file");
    let answer = (): void => {};
    device.useNewCode.mockImplementation(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return { ok: true };
    });
    const confirm = q(".dialog-confirm");
    confirm?.focus();
    confirm?.click();
    confirm?.click();
    press("Cancel");
    expect([confirm?.textContent, document.activeElement === confirm, confirm?.getAttribute("aria-disabled")]).toEqual(["Changing your code…", true, "true"]);
    expect(device.useNewCode).toHaveBeenCalledTimes(1);
    answer();
    await shows("The new code works now.");
  });

  it("a refusal says that the old code works, and can be tried again", async () => {
    await open();
    press("Download file");
    device.useNewCode.mockResolvedValueOnce(no("storage_full", "Full.")).mockResolvedValue({ ok: true });
    press("Use the new code");
    await shows("Full. Nothing changed. Your old code still works.");
    expect(footer()).toEqual(["Close", "Try again"]);
    press("Try again");
    await shows("The new code works now.");
  });

  it("without an answer it says to keep both codes, never that nothing changed", async () => {
    await open();
    press("Download file");
    device.useNewCode.mockImplementation(async () => {
      m.sent = NEW;
      set({ changing: true }, CODE);
      return no("network", "No server.");
    });
    press("Use the new code");
    await shows("No server. Keep both codes until the page “Your personal code” shows which one works.");
    expect(body()).not.toContain("Nothing changed");
    press("Close");
    expect([q(".dialog"), q(".toast")]).toEqual([null, null]);
  });

  describe("a new code whose answer comes by itself while the dialog is open", () => {
    const unsure = async (): Promise<void> => {
      await open();
      press("Download file");
      device.useNewCode.mockImplementation(async () => {
        m.sent = NEW;
        set({ changing: true }, CODE);
        return no("network", "No server.");
      });
      press("Use the new code");
      await shows("Keep both codes");
    };

    it("it works: the dialog goes and says so", async () => {
      await unsure();
      set({ problem: null }, CODE); // still no answer
      expect(body()).toContain("Keep both codes");
      set({ changing: false }, NEW);
      expect([q(".dialog"), q(".toast")?.textContent]).toEqual([null, "The new code works now. Your other devices need it."]);
      expect(m.watchers.size).toBe(0);
    });

    it("it was refused: the dialog says that the old one works", async () => {
      await unsure();
      set({ changing: false, refused: "gone" }, CODE);
      expect([body(), footer()]).toEqual(["Your new code does not work. Your old code still works.Close", ["Close"]]);
    });

    it("the list has a third code by now: nothing false is said about the two", async () => {
      await unsure();
      set({ changing: false, id: "list2" }, "X");
      expect(document.body.textContent).not.toMatch(/works now|still works/);
    });

    it("it works when Try again comes back with an error: that counts", async () => {
      await unsure();
      device.useNewCode.mockImplementation(async () => {
        set({ changing: false }, NEW);
        return no("code_changed", "Another code.");
      });
      press("Try again");
      await shows("The new code works now.");
      expect(q(".dialog")).toBeNull();
    });
  });

  it("a dialog that was closed meanwhile still says what came of it", async () => {
    await open();
    press("Download file");
    let answer = (): void => {};
    device.useNewCode.mockImplementation(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return no("storage_full", "Full.");
    });
    press("Use the new code");
    closeAllDialogs();
    expect(q(".dialog")).toBeNull();
    answer();
    await waitUntil(() => q(".toast") !== null, "the toast");
    expect(q(".toast")?.textContent).toBe("Full. Nothing changed. Your old code still works.");
  });

  it("when the list is not the same any more, it says only that", async () => {
    await open();
    press("Download file");
    device.useNewCode.mockImplementation(async () => {
      set({ id: "list2" }, "X");
      return no("code_changed", "Another code.");
    });
    press("Use the new code");
    await shows("Another code.");
    expect([body(), footer()]).toEqual(["Another code.Close", ["Close"]]);
  });

  it("a code that cannot be made says why", async () => {
    device.prepareNewCode.mockResolvedValue(no("code_pending", "Later."));
    openNewCode();
    await shows("Later.");
    expect(footer()).toEqual(["Close"]);
  });
});
