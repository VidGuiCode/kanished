import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import type { MoveDeps, MoveProgress, MoveStep } from "../import/move";
import type { CreatedRoom } from "../room/create";
import { makeFakeSession, makeState, memoryAddress } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { renderBoard } from "./board";
import { openMoveDialog } from "./move";
import type { OnMoved } from "./move";

// The move itself has its own tests (import/move.test.ts). Here a test says how each run and each cancel ends.
type Ending = { resolve: (created?: CreatedRoom) => void; reject: (err: Error) => void };
const { moves, FakeMoveError } = vi.hoisted(() => {
  class FakeMoveError extends Error {
    constructor(message: string, readonly step: string, readonly changed = false, readonly lost = false) {
      super(message);
    }
  }
  return { moves: [] as FakeMove[], FakeMoveError };
});
class FakeMove {
  runs: Ending[] = [];
  cancels: Ending[] = [];
  created: CreatedRoom | undefined;
  burnedElsewhere = false;
  filesRemain = false;
  timeLost = false;
  constructor(readonly session: unknown, readonly deps: MoveDeps) {
    moves.push(this);
  }
  run = (): Promise<unknown> => new Promise((resolve, reject) => this.runs.push({ resolve, reject }));
  cancel = (): Promise<unknown> => new Promise((resolve, reject) => this.cancels.push({ resolve, reject }));
}
vi.mock("../import/move", () => ({
  MoveError: FakeMoveError,
  RoomMove: function (session: unknown, deps: MoveDeps) {
    return new FakeMove(session, deps);
  },
}));

const NEW = "BBBBBBBBBBBBBBBBBBBBBB";
const links = { owner: `https://k.test/r/${NEW}#o`, edit: `https://k.test/r/${NEW}#e`, view: `https://k.test/r/${NEW}#v` };
const askNew = vi.fn<(roomId: string) => Promise<unknown>>(); // the request for the new room
const created = { roomId: NEW, links, saved: true, session: { api: { getRoom: askNew } } } as unknown as CreatedRoom;

const dialog = (): HTMLElement | null => document.querySelector(".dialog");
const heading = (): string => dialog()?.querySelector("h2")?.textContent ?? "";
const buttons = (within: ParentNode = dialog()!): string[] => [...within.querySelectorAll(".dialog-actions button")].map((b) => b.textContent!);
const press = (name: string): void => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === name)!.click();
const status = (): string => dialog()!.querySelector('[role="status"]')!.textContent!;
const error = (): string => dialog()!.querySelector(".dialog-error")!.textContent!;
const escape = (): void => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
const flush = (): Promise<void> => new Promise((done) => void setTimeout(done, 0));
const asksToStay = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

let isHere = true;
let session: ReturnType<typeof makeFakeSession>;
const onMoved = vi.fn<OnMoved>();
const last = (): FakeMove => moves.at(-1)!;

beforeEach(() => {
  isHere = true;
  askNew.mockReset().mockResolvedValue({});
  session = makeFakeSession(makeState(), "owner");
});
afterEach(async () => {
  isHere = false;
  closeAllDialogs();
  await flush();
  closeToast();
  document.body.replaceChildren();
  moves.length = 0;
  onMoved.mockReset();
  vi.restoreAllMocks();
});

const ask = (unsaved = false): void => void openMoveDialog(session, { unsaved, isHere: () => isHere, onMoved });

// start opens the question and answers it.
async function start(): Promise<FakeMove> {
  ask();
  press("Move to a fresh room");
  await waitUntil(() => last().runs.length === 1, "the run");
  return last();
}

// fail ends the latest run with an error.
async function fail(move: FakeMove, message: string, step: MoveStep, changed = false, lost = false): Promise<void> {
  move.runs.at(-1)!.reject(new FakeMoveError(message, step, changed, lost));
  await flush();
}

describe("the question before the move (P4-09c)", () => {
  it("says what is copied, what is not and what happens to the room, and starts on Cancel", async () => {
    ask();
    expect(heading()).toBe("Move to a fresh room?");
    expect([...dialog()!.querySelectorAll(".dialog-body > p")].map((p) => p.textContent).filter((t) => t !== "")).toEqual([
      "This copies the board into a new room with a new key and new links, then burns this room. Everyone needs the new links. The old links will show “This room no longer exists”.",
      "Copied: columns with their limits, cards with all their fields, archived cards, labels, checklists, links, dependencies, and comments with the author's name and date in the text. People are copied as names. The timer keeps its setting.",
      "Not copied: card history, the activity log and API tokens. You become the creator of every card, at the time of the move. AI apps lose their access: connect them again.",
    ]);
    expect(buttons()).toEqual(["Cancel", "Move to a fresh room"]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    press("Cancel");
    await flush();
    expect(dialog()).toBeNull();
    expect(last().runs).toEqual([]);
    expect(session.whenGone).toBeUndefined();
    expect(asksToStay()).toBe(false);
  });

  it("warns about data that this page cannot read and about text that is not saved", () => {
    (session as unknown as { unreadable: number }).unreadable = 2;
    ask(true);
    expect([...dialog()!.querySelectorAll(".dialog-warning")].map((p) => p.textContent)).toEqual([
      "Some data of this board could not be read. It is not copied, and it is deleted with this room.",
      "You typed text that is not saved. It is not copied. To keep it, cancel and save it first.",
    ]);
  });

  it("shows the warning of the board, too", () => {
    const warning = document.createElement("p");
    void openMoveDialog(session, { unsaved: false, warning, isHere: () => isHere, onMoved });
    expect(dialog()!.contains(warning)).toBe(true);
  });

  it("saves the JSON export and stays open, also when the browser refuses the file", () => {
    const names: string[] = [];
    URL.createObjectURL = () => "blob:1";
    URL.revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    ask();
    press("Save an export first");
    expect(names).toEqual([expect.stringMatching(/^uni-project-\d{4}-\d\d-\d\d\.json$/)]);
    expect(heading()).toBe("Move to a fresh room?");
    closeAllDialogs();
    URL.createObjectURL = () => {
      throw new Error("no room");
    };
    ask();
    press("Save an export first");
    expect(error()).toBe("The file could not be saved. Try again.");
    expect(last().runs).toEqual([]);
  });

  it.each(["owner", "edit", "view"] as const)("is in the Room menu of the owner only, before Burn room (%s link)", (role) => {
    const root = document.createElement("div");
    document.body.append(root);
    const stop = renderBoard(root, makeFakeSession(makeState(), role), { address: memoryAddress() });
    root.querySelector<HTMLElement>(".room-menu-button")!.click();
    const labels = [...document.querySelectorAll(".menu .menu-label")].map((el) => el.textContent);
    expect(labels.slice(-2)).toEqual(role === "owner" ? ["Move to a fresh room…", "Burn room…"] : [expect.anything(), "Export…"]);
    if (role === "owner") {
      document.querySelector<HTMLElement>(".menu-move")!.click();
      expect(heading()).toBe("Move to a fresh room?");
      expect(dialog()!.querySelector(".dialog-warning")).toBeNull();
    }
    stop();
  });
});

it("the board says whether somebody typed text that is not saved", () => {
  const root = document.createElement("div");
  document.body.append(root);
  const stop = renderBoard(root, session, { address: memoryAddress() });
  root.querySelector<HTMLElement>(".add-card")!.click();
  const field = root.querySelector<HTMLTextAreaElement>(".add-card-input")!;
  field.value = "Half a thought";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  root.querySelector<HTMLElement>(".room-menu-button")!.click();
  document.querySelector<HTMLElement>(".menu-move")!.click();
  expect(dialog()!.querySelector(".dialog-warning")!.textContent).toContain("You typed text that is not saved.");
  stop();
});

describe("the move on its way", () => {
  it("says each step, keeps the tab, and shows the page with the new links", async () => {
    const move = await start();
    expect(session.whenGone).toBeDefined();
    const texts: string[] = [];
    const tell = (p: MoveProgress): void => {
      move.deps.onProgress(p);
      texts.push(status());
    };
    for (const step of ["plan", "create", "timer"] as const) tell({ step, sent: 0, total: 0 });
    tell({ step: "copy", sent: 0, total: 700 });
    tell({ step: "copy", sent: 500, total: 700 });
    for (const step of ["save", "burn", "done"] as const) tell({ step, sent: 700, total: 700 });
    expect(texts).toEqual([
      "Checking the board", "Creating the new room", "Creating the new room", "Copying 0 of 700 changes", "Copying 500 of 700 changes",
      "Saving the new room on this device", "Burning the old room", "Burning the old room", // the page says that it is done
    ]);
    expect(buttons()).toEqual(["Cancel move"]);
    expect(asksToStay()).toBe(true);
    session.whenGone!(); // the stream tells of the burn before the run ends: the board stays
    expect(session.end).not.toHaveBeenCalled();

    move.runs[0]!.resolve(created);
    await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
    expect(dialog()).toBeNull();
    expect(asksToStay()).toBe(false);
    expect(session.end).not.toHaveBeenCalled();
    const [room, page] = onMoved.mock.calls[0]!;
    expect(room).toBe(created);
    const openBoard = vi.fn();
    const el = page!(openBoard);
    document.body.append(el);
    await flush();
    expect([el.getAttribute("role"), el.getAttribute("aria-label")]).toEqual(["region", "Moved to a fresh room"]);
    const spoken = (): string => document.querySelector("[aria-live=polite]")?.textContent ?? "";
    await waitUntil(() => spoken() !== "", "the words for a screen reader");
    expect(spoken()).toContain("Moved to a fresh room. Send the new join link to everyone.");
    expect(el.querySelector("h2")!.textContent).toBe("Moved to a fresh room");
    expect(el.textContent).toContain("Send the new join link to everyone. The old links now show “This room no longer exists”.");
    expect(el.querySelector(".dialog-warning")).toBeNull();
    expect([...el.querySelectorAll(".share-row")].map((row) => [row.querySelector("h3")!.textContent, row.querySelector("input")!.value])).toEqual([
      ["Join link — can edit", links.edit], ["View link — view only", links.view], ["Owner link — only for you", links.owner],
    ]);
    expect(document.activeElement!.textContent).toBe("Open the new board");
    press("Open the new board");
    expect(openBoard).toHaveBeenCalledTimes(1);
  });

  it("each link of the page can be copied, and has a QR code", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const move = await start();
    move.runs[0]!.resolve(created);
    await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
    document.body.append(onMoved.mock.calls[0]![1]!(vi.fn()));
    for (const row of document.querySelectorAll(".share-row")) row.querySelector<HTMLElement>(".share-copy")!.click();
    await waitUntil(() => document.querySelectorAll(".share-copy.is-copied, .share-copy .icon").length === 3, "three copies");
    expect(writeText.mock.calls).toEqual([[links.edit], [links.view], [links.owner]]);
    document.querySelector<HTMLElement>('[data-role="owner"] .share-qr-toggle')!.click();
    await waitUntil(() => document.querySelector('[data-role="owner"] svg[role="img"], [data-role="owner"] .share-qr svg') !== null, "the QR code");
    vi.unstubAllGlobals();
  });

  it("the page says it when somebody else burned the old room meanwhile", async () => {
    const move = await start();
    move.burnedElsewhere = true;
    move.runs[0]!.resolve(created);
    await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
    expect(onMoved.mock.calls[0]![1]!(vi.fn()).querySelector(".dialog-warning")!.textContent).toBe(
      "Somebody else burned the old room meanwhile. If they moved it too, there is a second new room: agree on one.",
    );
  });
});

describe("a move whose old room left files on the server", () => {
  it("the page says that the old room stays in the rooms and can come back", async () => {
    const move = await start();
    move.filesRemain = true;
    move.runs[0]!.resolve(created);
    await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
    expect(onMoved.mock.calls[0]![1]!(vi.fn()).querySelector(".dialog-warning")!.textContent).toBe(
      "The server could not delete the files of the old room yet. It keeps trying. The old room stays in your rooms: if it opens again, burn it there.",
    );
  });
});

it("the page says that the new room did not get a time that was set at the very end", async () => {
  const move = await start();
  move.timeLost = true;
  move.runs[0]!.resolve(created);
  await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
  expect(onMoved.mock.calls[0]![1]!(vi.fn()).querySelector(".dialog-warning")!.textContent).toBe(
    "The time of the old room was changed meanwhile. Set it in the new room.",
  );
});

describe("a move that stops", () => {
  it("before the copy is whole: Try again goes on, and nothing offers the new room", async () => {
    const move = await start();
    move.created = created;
    await fail(move, "Cannot reach the server.", "copy");
    expect([error(), status()]).toEqual(["Cannot reach the server.", ""]);
    expect(buttons()).toEqual(["Cancel move", "Try again"]);
    expect(document.activeElement?.textContent).toBe("Try again");
    expect(dialog()!.querySelector(".share-row")).toBeNull();
    expect(asksToStay()).toBe(true); // the new room is half full
    press("Try again");
    expect(moves).toHaveLength(1);
    expect(move.runs).toHaveLength(2);
    expect([error(), buttons()]).toEqual(["", ["Cancel move"]]);
  });

  it.each(["save", "burn"] as const)("at the step %s: the new links and the new board are there too", async (step) => {
    const move = await start();
    move.created = created;
    await fail(move, "The new room is ready, but …", step);
    expect(buttons()).toEqual(["Cancel move", "Open the new board", "Try again"]);
    expect([...dialog()!.querySelectorAll("input")].map((i) => i.value)).toEqual([links.edit, links.view, links.owner]);
    press("Open the new board");
    await flush();
    expect(onMoved.mock.calls).toEqual([[created, undefined]]);
    expect([dialog(), move.cancels.length, asksToStay()]).toEqual([null, 0, false]); // the new room is not deleted
  });

  it.each([[404, "room_not_found"], [0, "network"]])("the new board does not open when it is burned meanwhile, but without a connection it does (%d)", async (httpStatus, code) => {
    const move = await start();
    move.created = created;
    await fail(move, "The new room is ready, but …", "burn");
    askNew.mockRejectedValue(new ApiError(httpStatus, code, ""));
    press("Open the new board");
    expect([error(), buttons()]).toEqual(["", []]);
    await flush();
    expect(askNew.mock.calls).toEqual([[NEW]]);
    expect([onMoved.mock.calls.length, move.runs.length]).toEqual(code === "network" ? [1, 1] : [0, 2]); // the run says what is left
  });

  it("the new board does not open any more when the move is cancelled meanwhile", async () => {
    const move = await start();
    move.created = created;
    await fail(move, "This browser could not save the new room.", "save");
    let answer = (): void => undefined;
    askNew.mockReturnValue(new Promise((resolve) => (answer = () => resolve({}))));
    press("Open the new board");
    expect(status()).toBe("Checking the board");
    escape();
    await flush();
    move.cancels[0]!.resolve();
    await flush();
    answer();
    await flush();
    expect([dialog(), onMoved.mock.calls.length]).toEqual([null, 0]);
  });

  it("when the board changed meanwhile: Copy again, and not the board of an old copy", async () => {
    const move = await start();
    move.created = created;
    await fail(move, "This board was changed during the move.", "burn", true);
    expect(buttons()).toEqual(["Cancel move", "Copy again"]);
    press("Copy again");
    expect(move.runs).toHaveLength(2);
  });

  it("a server that asks for its password: the real question, and its refusal in the dialog", async () => {
    const move = await start();
    const creator = { run: vi.fn(async () => Promise.reject(new ApiError(403, "create_password_required", "This server needs a password."))) };
    const made = move.deps.create(creator as never).catch((err: Error) => err);
    await waitUntil(() => document.querySelectorAll(".dialog").length === 2, "the password question");
    escape(); // it closes the question and not the move
    expect(await made).toBeInstanceOf(ApiError);
    expect(move.cancels).toEqual([]);
    expect(buttons()).toEqual(["Cancel move"]);
  });
});

describe("a move that the person cancels", () => {
  it.each(["the button", "Escape"])("%s: it says so while it takes time, ignores the end of the run, and goes back to the board", async (how) => {
    const move = await start();
    if (how === "Escape") escape();
    else press("Cancel move");
    await flush();
    expect([status(), buttons()]).toEqual(["Cancelling…", []]);
    move.deps.onProgress({ step: "copy", sent: 1, total: 2 });
    expect(status()).toBe("Cancelling…");
    await fail(move, "The move was cancelled.", "copy");
    expect(error()).toBe("");
    escape(); // it does not cancel twice
    await flush();
    expect(move.cancels).toHaveLength(1);
    move.cancels[0]!.resolve();
    await flush();
    expect(dialog()).toBeNull();
    expect(document.querySelector(".toast")!.textContent).toBe("The move was cancelled. The room is as it was.");
    expect(session.whenGone).toBeUndefined();
    expect([session.end.mock.calls.length, asksToStay(), onMoved.mock.calls.length]).toEqual([0, false, 0]);
  });

  it("the run was faster: the new links show, whatever cancel says", async () => {
    const move = await start();
    press("Cancel move");
    await flush();
    move.runs[0]!.resolve(created);
    move.cancels[0]!.reject(new FakeMoveError("The old room may be burned already, so the new room was kept.", "done"));
    await waitUntil(() => onMoved.mock.calls.length > 0, "the end");
    await flush();
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect([dialog(), document.querySelector(".toast")]).toEqual([null, null]);
  });

  it("the new room had to be kept: it says so, with its links and its board, and Try again is not there", async () => {
    const move = await start();
    move.created = created;
    await fail(move, "No answer", "burn");
    press("Cancel move");
    await flush();
    move.cancels[0]!.reject(new FakeMoveError("The old room may be burned already, so the new room was kept.", "burn"));
    await flush();
    expect(error()).toBe("The old room may be burned already, so the new room was kept.");
    expect(buttons()).toEqual(["Close", "Cancel again", "Open the new board"]);
    expect(dialog()!.querySelectorAll(".share-row")).toHaveLength(3);
    session.whenGone!();
    press("Close");
    expect(session.end.mock.calls).toEqual([["room_not_found"]]); // the board of a room that is gone does not stay
  });

  it("the old room is gone and the copy is not whole: Finish the copy comes first, and the board can be exported", async () => {
    const names: string[] = [];
    URL.createObjectURL = () => "blob:1";
    URL.revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const move = await start();
    move.created = created;
    await fail(move, "The server's storage is full.", "copy");
    press("Cancel move");
    await flush();
    const message = "The old room is gone, and the new one is not finished. Finish the copy, or you lose the board.";
    move.cancels[0]!.reject(new FakeMoveError(message, "copy", false, true));
    await flush();
    expect(buttons()).toEqual(["Close", "Save an export", "Finish the copy"]);
    expect(document.activeElement?.textContent).toBe("Finish the copy");
    press("Save an export");
    expect(names).toEqual([expect.stringMatching(/\.json$/)]);
    expect(error()).toBe(message); // it stays
    press("Finish the copy");
    expect(move.runs).toHaveLength(2);
  });

  it("the old room is gone while the move was on its way: no way out leaves the board behind without a word", async () => {
    const move = await start();
    move.created = created;
    await fail(move, "The old room is gone …", "burn", false, true);
    expect(buttons()).toEqual(["Close", "Save an export", "Finish the copy"]);
    expect(dialog()!.querySelector(".share-row")).toBeNull();
    escape(); // it asks again
    await flush();
    move.cancels[0]!.reject(new FakeMoveError("The old room is gone …", "burn", false, true));
    await flush();
    expect(buttons()).toEqual(["Close", "Save an export", "Finish the copy"]);
  });

  it("a cancel after the old room went does not say that the room is as it was", async () => {
    const move = await start();
    session.whenGone!();
    press("Cancel move");
    await flush();
    move.cancels[0]!.resolve();
    await flush();
    expect(session.end.mock.calls).toEqual([["room_not_found"]]);
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("the new room could not be deleted: it can be tried again, copied again, or left", async () => {
    const move = await start();
    move.created = created;
    press("Cancel move");
    await flush();
    move.cancels[0]!.reject(new FakeMoveError("The partly copied room could not be deleted.", "copy", true));
    await flush();
    expect(buttons()).toEqual(["Close", "Cancel again", "Copy again"]);
    press("Cancel again");
    await flush();
    expect(move.cancels).toHaveLength(2);
    move.cancels[1]!.reject(new FakeMoveError("The partly copied room could not be deleted.", "copy", true));
    await flush();
    press("Close");
    expect([dialog(), session.whenGone, asksToStay(), session.end.mock.calls.length]).toEqual([null, undefined, false, 0]);
  });

  it("leaving the board cancels the move, and no dialog opens over the next page", async () => {
    const move = await start();
    closeAllDialogs();
    isHere = false;
    await flush();
    expect([dialog(), asksToStay()]).toEqual([null, false]);
    expect(move.cancels).toHaveLength(1);
    move.cancels[0]!.reject(new FakeMoveError("The partly copied room could not be deleted.", "copy", true));
    await flush();
    expect(dialog()).toBeNull();
    expect(document.querySelector(".toast-alert")!.textContent).toBe("The partly copied room could not be deleted.");
  });

  it("leaving a board that only this page still has: an export saves it from the next page", async () => {
    const move = await start();
    closeAllDialogs();
    isHere = false;
    await flush();
    move.cancels[0]!.reject(new FakeMoveError("The old room is gone. Finish the copy, or you lose it.", "copy", false, true));
    await flush();
    expect(document.querySelector(".toast-text")!.textContent).toBe("The old room is gone. Save an export, or you lose it.");
    press("Save an export");
    expect(heading()).toBe("Export this room");
  });

  it("leaving the board while the old room is burned: no refusal stands beside the end of the move", async () => {
    const move = await start();
    closeAllDialogs();
    isHere = false;
    await flush();
    move.runs[0]!.resolve(created);
    move.cancels[0]!.reject(new FakeMoveError("The old room may be burned already, so the new room was kept.", "done"));
    await flush();
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect([dialog(), document.querySelector(".toast"), asksToStay()]).toEqual([null, null, false]);
  });
});
