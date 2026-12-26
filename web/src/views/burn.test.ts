import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { getRoom, saveRoom } from "../device/rooms";
import { makeFakeSession, makeState, memoryAddress, TEST_ROOM } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { closeToast } from "../ui/toast";
import { formatLink } from "../crypto/link";
import { renderBoard } from "./board";
import { openBurnDialog } from "./burn";

const NAME = "Uni project";
const link = formatLink({ host: location.origin, roomId: TEST_ROOM, key: new Uint8Array(32).fill(1), secret: new Uint8Array(32).fill(2) });

const dialog = (): HTMLElement | null => document.querySelector(".dialog");
const button = (name: string): HTMLButtonElement => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;
const field = (): HTMLInputElement => document.querySelector<HTMLInputElement>("#burn-name")!;
const error = (): string => dialog()!.querySelector(".dialog-error")!.textContent!;
const type = (text: string): void => {
  field().value = text;
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const network = (): ApiError => new ApiError(0, "network");
const notFound = (): ApiError => new ApiError(404, "room_not_found");

beforeEach(async () => {
  await saveRoom({
    roomId: TEST_ROOM, host: location.origin, link, role: "owner", name: NAME, memberId: "AAAAAAAAAAA", memberName: "Ana", joined: true,
    ownerKeySaved: true, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
  });
  URL.createObjectURL = () => "blob:1";
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(async () => {
  closeAllDialogs();
  await new Promise((done) => setTimeout(done)); // ui/layers.ts counts them one task later
  closeToast();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function open(name = NAME) {
  const state = makeState();
  state.name = name;
  const session = makeFakeSession(state, "owner");
  openBurnDialog(session);
  return session;
}

// held answers the request when the test says so.
function held(session: ReturnType<typeof open>): { ok: () => void; fail: (err: Error) => void } {
  let ok!: () => void;
  let fail!: (err: Error) => void;
  session.api.deleteRoom.mockImplementationOnce(() => new Promise<void>((resolve, reject) => ([ok, fail] = [resolve, reject])));
  return { ok: () => ok(), fail: (err) => fail(err) };
}

// burn types the name and presses the button.
function burn(): void {
  type(NAME);
  button("Burn room").click();
}

describe("the owner burns the room (P4-04)", () => {
  it("says why the button is off: once as much is typed as the name has, or after Enter", () => {
    const wrong = "This is not the name of the room.";
    open();
    type("Uni projec");
    expect([error(), field().hasAttribute("aria-invalid")]).toEqual(["", false]);
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect([error(), field().getAttribute("aria-invalid")]).toEqual([wrong, "true"]);
    type("Uni projecT");
    expect([error(), field().getAttribute("aria-invalid"), button("Burn room").disabled]).toEqual([wrong, "true", true]);
    type(NAME);
    expect([error(), field().hasAttribute("aria-invalid"), button("Burn room").disabled]).toEqual(["", false, false]);
    type("uni project");
    expect(error()).toBe(wrong);
    type("Uni");
    expect(error()).toBe("");
  });

  it("a name that nobody can see counts as no name", () => {
    open("\u200b");
    expect(dialog()!.querySelector("strong")!.textContent).toBe("Unnamed room");
    expect(button("Burn room").disabled).toBe(true);
  });

  it("shows what else is lost", () => {
    const warning = document.createElement("p");
    openBurnDialog(makeFakeSession(makeState(), "owner"), warning);
    expect(dialog()!.contains(warning)).toBe(true);
  });

  it("offers an export first, and only the room's name turns the button on", () => {
    const session = open();
    expect(dialog()!.getAttribute("role")).toBe("dialog");
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Burn this room?");
    expect(dialog()!.textContent).toContain("Nobody can undo it.");
    expect(dialog()!.textContent).toContain("An export is a copy to read and keep. Kanished cannot open it as a board again.");
    expect(document.activeElement).toBe(button("Save an export first"));
    expect(button("Burn room").disabled).toBe(true);
    for (const wrong of ["", "uni project", "Uni projec", "Uni  projects"]) {
      type(wrong);
      expect(button("Burn room").disabled).toBe(true);
      field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    expect(session.api.deleteRoom).not.toHaveBeenCalled();
    type(NAME);
    expect(button("Burn room").disabled).toBe(false);
    button("Cancel").click();
    expect(dialog()).toBeNull();
    expect(session.api.deleteRoom).not.toHaveBeenCalled();
    expect(session.end).not.toHaveBeenCalled();
  });

  it.each([
    ["spaces around it and more than one between the words", "  Plan   A\u00a0B ", "Plan A B"],
    ["a letter that the keyboard makes of two characters", "Caf\u00e9", "Cafe\u0301"],
    ["a curly apostrophe", "Ana\u2019s board", "Ana's board"],
    ["curly quotation marks", "\u201cQ3\u201d and \u201eQ4\u201c", "\"Q3\" and \"Q4\""],
    ["a long dash and a minus", "Plan \u2014 \u22121", "Plan - -1"],
    ["a hyphen that does not break, and three dots as one sign", "non\u2011stop\u2026", "non-stop..."],
    ["letters that are joined to one", "\ufb01n", "fin"],
    ["signs that nobody sees", "A\u200bB\u200e \u2764\ufe0f so\u00adft", "AB \u2764 soft"],
    ["a room without a name has the name that the page shows", "", "Kanished room"],
  ])("the name counts as the person can type it: %s", (_, name, typed) => {
    open(name);
    const shown = dialog()!.querySelector("strong")!.textContent!;
    type(shown);
    expect(button("Burn room").disabled).toBe(false);
    if (name !== "") {
      type(typed);
      expect(button("Burn room").disabled).toBe(false);
    }
  });

  it("the export opens over it, keeps what is typed, and hands the focus to the name after a file was saved", () => {
    open();
    type("Uni");
    button("Save an export first").click();
    expect(document.querySelectorAll(".dialog h2")[document.querySelectorAll(".dialog h2").length - 1]!.textContent).toBe("Export this room");
    button("Download JSON").click();
    button("Close").click();
    expect(field().value).toBe("Uni");
    expect(document.activeElement).toBe(field());
  });

  it("burns the room: this browser forgets it, and the board ends with the page that says so", async () => {
    const session = open();
    const answer = held(session);
    burn();
    expect(session.api.deleteRoom).toHaveBeenCalledWith(TEST_ROOM);
    expect(button("Burning…").disabled).toBe(true);
    session.whenGone!(); // the stream tells it before the answer is here
    expect(session.end).not.toHaveBeenCalled();
    answer.ok();
    await waitUntil(() => session.fatalCode !== null, "the end");
    expect(session.end.mock.calls).toEqual([["burned-by-you"]]);
    expect(getRoom(TEST_ROOM)).toBeNull();
    expect(session.api.getEvents).not.toHaveBeenCalled();
  });

  it("files that remain: the page says so, and this browser keeps the owner link", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(new ApiError(500, "files_remain"));
    burn();
    await waitUntil(() => session.fatalCode !== null, "the end");
    expect(session.fatalCode).toBe("files-remain");
    expect(getRoom(TEST_ROOM)).not.toBeNull();
  });

  it("a room that somebody else burned before is not called burned by this person", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(notFound());
    burn();
    await waitUntil(() => session.fatalCode !== null, "the end");
    expect(session.fatalCode).toBe("room_not_found");
  });

  it.each([
    [new ApiError(403, "forbidden"), "This link does not allow this action. The room was not burned."],
    [new ApiError(429, "rate_limited"), "Too many requests. Please wait a moment and try again. The room was not burned."],
  ])("a refusal says that the room is still there, and it can be tried again (%s)", async (refusal, text) => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(refusal);
    burn();
    await waitUntil(() => error() !== "", "the refusal");
    expect(error()).toBe(text);
    expect(session.api.getEvents).not.toHaveBeenCalled();
    expect(field().hasAttribute("aria-invalid")).toBe(false);
    expect(session.whenGone).toBeUndefined(); // the board hears of a burn itself again
    button("Burn room").click();
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
  });

  it("a lost answer, and the room is gone: this person burned it", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(network());
    session.api.getEvents.mockRejectedValueOnce(notFound());
    burn();
    await waitUntil(() => session.fatalCode !== null, "the end");
    expect(session.fatalCode).toBe("burned-by-you");
    expect(getRoom(TEST_ROOM)).toBeNull();
  });

  it("a lost answer, and the stream already told of the burn: nothing is asked", async () => {
    const session = open();
    const answer = held(session);
    burn();
    session.whenGone!();
    answer.fail(network());
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
    expect(session.api.getEvents).not.toHaveBeenCalled();
  });

  it("a server that says it cannot do it did not burn the room", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(new ApiError(503, "storage_unavailable"));
    burn();
    await waitUntil(() => error() !== "", "the message");
    expect(error()).toBe("The server cannot save data right now. The room was not burned.");
    expect(session.whenGone).toBeUndefined();
    expect(session.api.getEvents).not.toHaveBeenCalled();
  });

  // lost burns without an answer; the room is still there.
  async function lost(): Promise<ReturnType<typeof open>> {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(new ApiError(0, "timeout"));
    burn();
    await waitUntil(() => error() !== "", "the message");
    return session;
  }

  it("a lost answer, and the room is still there: the burn can still arrive, and then this person burned it", async () => {
    const session = await lost();
    expect(error()).toBe("The server took too long to answer. The room is still there, but the burn can still arrive in the next minute.");
    expect(field().hasAttribute("aria-invalid")).toBe(false);
    expect(getRoom(TEST_ROOM)).not.toBeNull();
    button("Cancel").click();
    session.whenGone!();
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
  });

  it.each(["the connection came back", "a minute later"])("a lost answer, and the room is still there: %s, anybody can have burned it", async (when) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const session = open();
      session.api.deleteRoom.mockRejectedValueOnce(network());
      session.api.getEvents.mockRejectedValueOnce(network());
      burn();
      await vi.waitUntil(() => error() !== "");
      session.notify({ kind: "status", status: "offline" });
      vi.advanceTimersByTime(59_000);
      expect(session.whenGone).toBeDefined();
      if (when === "a minute later") vi.advanceTimersByTime(1000);
      else session.notify({ kind: "status", status: "online" });
      expect(session.whenGone).toBeUndefined(); // the board hears of a burn itself again
      session.api.deleteRoom.mockRejectedValueOnce(notFound());
      button("Burn room").click();
      await vi.waitUntil(() => session.fatalCode !== null);
      expect(session.fatalCode).toBe("room_not_found");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the end of the doubt about the first try does not stop the second one", async () => {
    const session = await lost();
    const answer = held(session);
    button("Burn room").click();
    session.notify({ kind: "status", status: "online" });
    session.whenGone!(); // the stream tells of the second try before its answer
    expect(session.end).not.toHaveBeenCalled();
    answer.ok();
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
  });

  it("no answer at all: it says that nobody knows, and the next sign of the burn ends the board", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(network());
    session.api.getEvents.mockRejectedValueOnce(network());
    burn();
    await waitUntil(() => error() !== "", "the message");
    expect(error()).toBe("The server does not answer, so the room may be burned already. Try again when the connection is back.");
    expect(session.end).not.toHaveBeenCalled();
    session.whenGone!(); // the stream is back
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
  });

  it("no answer at all, and the next try finds no room: the first try burned it", async () => {
    const session = open();
    session.api.deleteRoom.mockRejectedValueOnce(network()).mockRejectedValueOnce(notFound());
    session.api.getEvents.mockRejectedValueOnce(network());
    burn();
    await waitUntil(() => error() !== "", "the message");
    button("Burn room").click();
    await waitUntil(() => session.fatalCode === "burned-by-you", "the end");
  });

  it("a dialog that was closed meanwhile tells the refusal beside the board", async () => {
    const session = open();
    const answer = held(session);
    burn();
    closeAllDialogs();
    answer.fail(new ApiError(429, "rate_limited"));
    await waitUntil(() => document.querySelector(".toast") !== null, "the toast");
    expect(document.querySelector(".toast")!.textContent).toContain("The room was not burned.");
  });

  it.each(["owner", "edit", "view"] as const)("the Room menu of the %s link", (role) => {
    const root = document.createElement("div");
    document.body.append(root);
    const session = makeFakeSession(makeState(), role);
    const stop = renderBoard(root, session, { address: memoryAddress() } as Parameters<typeof renderBoard>[2]);
    root.querySelector<HTMLElement>(".room-menu-button")!.click();
    const item = document.querySelector<HTMLElement>(".menu-burn");
    expect(item !== null).toBe(role === "owner");
    item?.click();
    if (item) expect(dialog()!.querySelector("h2")!.textContent).toBe("Burn this room?");
    stop();
  });
});
