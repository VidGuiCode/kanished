import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardToMarkdown } from "../export/markdown";
import { makeCard, makeFakeSession, makeState, memoryAddress } from "../testutil/fakes";
import { closeAllDialogs } from "../ui/dialog";
import { renderBoard } from "./board";
import { openExportDialog } from "./export";

const NOW = new Date(2026, 10, 27, 14, 5).getTime();
const AGENT = "tok_BBBBBBBBBBB";

// The files that the page saved: jsdom has no object URLs, and a click on a[download] does nothing there.
type Saved = { name: string; type: string };
let saved: Saved[] = [];
let blobs: Blob[] = [];
let refuseAt = 0; // the browser refuses this file, counted from 1

beforeEach(() => {
  saved = [];
  blobs = [];
  refuseAt = 0;
  URL.createObjectURL = (blob: Blob) => {
    if (blobs.length + 1 === refuseAt) throw new Error("no room");
    return `blob:${blobs.push(blob)}`;
  };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const blob = blobs[Number(this.href.slice("blob:".length)) - 1]!;
    saved.push({ name: this.download, type: blob.type });
  });
});
afterEach(async () => {
  closeAllDialogs();
  await new Promise((done) => setTimeout(done)); // ui/layers.ts counts them one task later
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const dialog = (): HTMLElement | null => document.querySelector(".dialog");
const press = (name: string): void => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === name)!.click();
const textOf = (blob: Blob): Promise<string> =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });

// room is a board with an archived card and an agent whose token was revoked.
function room(role: "owner" | "edit" | "view" = "owner") {
  const state = makeState();
  state.cards.old = makeCard({ title: "Old card", archived: true, assignees: [AGENT] });
  state.members[AGENT] = { name: "Claude", kind: "agent" };
  const session = makeFakeSession(state, role);
  session.revokedIds.add(AGENT);
  return { state, session };
}

describe("the Export dialog (P4-03)", () => {
  it("saves one file for each press, the Markdown file and the JSON file of the board, and sends nothing", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { state, session } = room();
    openExportDialog(session, { now: () => NOW });
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Export this room");
    expect(session.checkTokens).toHaveBeenCalledTimes(1);
    press("Download Markdown");
    expect(saved).toHaveLength(1);
    press("Download JSON");
    expect(saved.map((f) => [f.name, f.type])).toEqual([
      ["uni-project-2026-11-27.md", "text/markdown;charset=utf-8"],
      ["uni-project-2026-11-27.json", "application/json;charset=utf-8"],
    ]);
    const md = await textOf(blobs[0]!);
    expect(md).toBe(boardToMarkdown(state, { exportedAt: NOW, includeArchived: true, revoked: session.isRevoked }));
    expect(md).toContain("Old card");
    expect(md).toContain("Claude (revoked)");
    expect(JSON.parse(await textOf(blobs[1]!))).toEqual({ kanished: 1, exportedAt: NOW, state: JSON.parse(JSON.stringify(state)) });
    expect(fetch).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("leaves the archived cards out of the Markdown file on wish", async () => {
    openExportDialog(room().session, { now: () => NOW });
    dialog()!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click();
    press("Download Markdown");
    expect(saved.map((f) => f.name)).toEqual(["uni-project-2026-11-27.md"]);
    expect(await textOf(blobs[0]!)).not.toContain("Old card");
    press("Download JSON");
    expect(saved.map((f) => f.name)).toEqual(["uni-project-2026-11-27.md", "uni-project-2026-11-27.json"]);
    expect(await textOf(blobs[1]!)).toContain("Old card"); // the copy to move a board with is always whole
  });

  it("holds what the board shows when the file is made, not when the dialog opened", async () => {
    const { state, session } = room();
    openExportDialog(session);
    Object.assign(session, { state: { ...state, name: "New name" } });
    press("Download JSON");
    expect(saved[0]!.name).toMatch(/^new-name-/);
    expect(await textOf(blobs[0]!)).toContain("New name");
  });

  it("tells once, when it is gone, whether a file was saved", () => {
    const { session } = room();
    const onDone = vi.fn();
    openExportDialog(session, { onDone });
    press("Close");
    openExportDialog(session, { onDone });
    press("Download JSON");
    expect(onDone).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onDone.mock.calls).toEqual([[false], [true]]);
  });

  it("a file that the browser refuses is told, and the next try takes the message away", () => {
    refuseAt = 1;
    const onDone = vi.fn();
    openExportDialog(room().session, { onDone });
    const error = dialog()!.querySelector<HTMLElement>('[role="alert"]')!;
    press("Download Markdown");
    expect(error.textContent).toBe("The file could not be saved. Try again.");
    expect(error.style.display).toBe("");
    refuseAt = 0;
    press("Download Markdown");
    expect(saved).toHaveLength(1);
    expect(error.style.display).toBe("none");
    press("Close");
    expect(onDone.mock.calls).toEqual([[true]]);
  });

  it("when only the second file fails, one was saved and the message shows", () => {
    refuseAt = 2;
    const onDone = vi.fn();
    openExportDialog(room().session, { onDone });
    press("Download Markdown");
    press("Download JSON");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("The file could not be saved. Try again.");
    press("Close");
    expect(onDone.mock.calls).toEqual([[true]]);
  });
});

describe("the ways to the export on the board (P4-03)", () => {
  function board(role: "owner" | "edit" | "view"): { root: HTMLElement; stop: () => void } {
    const root = document.createElement("div");
    document.body.append(root);
    return { root, stop: renderBoard(root, room(role).session, { address: memoryAddress() }) };
  }

  it.each(["owner", "edit", "view"] as const)("the Room menu has it for the role %s", (role) => {
    const { root, stop } = board(role);
    const opener = root.querySelector<HTMLElement>(".room-menu-button")!;
    opener.click();
    document.querySelector<HTMLElement>(".menu .menu-export")!.click();
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Export this room");
    press("Close");
    expect(document.activeElement).toBe(opener);
    stop();
  });

  it("the event of “Export now” opens it as long as the board is there", () => {
    const { stop } = board("view");
    document.dispatchEvent(new CustomEvent("kanished:export"));
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Export this room");
    stop();
    expect(dialog()).toBeNull();
    document.dispatchEvent(new CustomEvent("kanished:export"));
    expect(dialog()).toBeNull();
  });
});
