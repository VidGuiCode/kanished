import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../api/client";
import { messageFor } from "../api/messages";
import { importKey } from "../crypto/aead";
import { aiAuth, aiOwnerKey, openListKey, parseAiToken, sealListKey } from "../crypto/ai";
import { openAiList } from "../crypto/ai-list";
import { b64u, fromB64u } from "../crypto/b64u";
import { formatLink, parseLink } from "../crypto/link";
import { hashSecret, newSecret } from "../crypto/secrets";
import { aiTokenShown, connectAiApp, LANDED_MS, listAiApps } from "../device/ai";
import { changeAiStore, readAiStore } from "../device/ai-store";
import { changeCode, noteChange } from "../device/code";
import { getRoom, saveRoom, updateRoom } from "../device/rooms";
import type { RoomSession } from "../room/session";
import { FakeServer } from "../testutil/ai-server";
import { makeFakeSession, makeState, TEST_ROOM } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import { announceAlert } from "../ui/announce";
import { closeAllDialogs } from "../ui/dialog";
import { h } from "../ui/dom";
import {
  AI_DISCONNECT_HINT,
  AI_ELSEWHERE,
  AI_END_HERE,
  AI_END_THERE,
  AI_NAME_ERROR,
  AI_NEW_MEMBER,
  AI_NONE,
  AI_NOT_ENDED,
  AI_NOT_SIGNED_IN,
  AI_REMOVE,
  AI_UNSEEN,
  renderAiAccess,
} from "./ai-access";
import type { AiAccessView } from "./ai-access";
import { AI_MIX_WARNING, AI_OWNER_ONLY, AI_TRADE_OFF } from "./ai-boards";
import { WAYS_OWNER_ONLY, WAYS_QUESTION } from "./ai-ways";
import { LEAVE_CREATING_AI_MESSAGE, LEAVE_MESSAGE, renderTokensView } from "./tokens";

const A = TEST_ROOM;
const B = "AQIDBAUGBwgJCgsMDQ4PEA";
const C = "EBESExQVFhcYGRobHB0eHw";
const KEY = new Uint8Array(32).fill(7);
const NAMES: Record<string, string> = { [A]: "Alpha", [B]: "Beta", [C]: "Gamma" };

let server: FakeServer;
let view: AiAccessView | null = null;
const steps: boolean[] = [];
let changed = 0;

async function addBoard(roomId: string, role: "view" | "edit" | "owner" = "owner"): Promise<void> {
  const secrets = { owner: newSecret(), edit: newSecret(), view: newSecret() };
  await server.addRoom(roomId, secrets);
  saveRoom({
    roomId, host: location.origin, role, name: NAMES[roomId] ?? "Board", memberId: "BBBBBBBBBBB", memberName: "Ana",
    link: formatLink({ host: location.origin, roomId, key: KEY, secret: secrets[role] }),
    joined: role !== "view", ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 1,
  });
}

let codePages = 0;

function mount(role: "owner" | "edit" = "owner"): void {
  const session = makeFakeSession(makeState(), role) as unknown as RoomSession;
  steps.length = 0;
  changed = codePages = 0;
  view = renderAiAccess(session, { onStep: (on) => steps.push(on), onChanged: () => void changed++, onCode: () => void codePages++, local: h("div", "the-local-form"), api: server.client() });
  document.body.append(view.el);
}

const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const need = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = q<T>(sel);
  if (el === null) throw new Error(`missing ${sel}`);
  return el;
};
const texts = (sel: string): string[] => Array.from(document.querySelectorAll(sel)).map((e) => e.textContent ?? "");
const row = (roomId: string): HTMLElement => need(`.ai-row[data-room-id="${roomId}"]`);
const select = (roomId: string): HTMLSelectElement => row(roomId).querySelector("select") as HTMLSelectElement;
const note = (roomId: string): string => row(roomId).querySelector(".ai-row-note")?.textContent ?? "";
const pick = (roomId: string, value: string): void => {
  select(roomId).value = value;
  select(roomId).dispatchEvent(new Event("change"));
};
const tokens = (roomId: string) => server.rooms.get(roomId)?.tokens ?? [];
const breakOn = (request: RegExp, code = "internal", status = 500): void => {
  server.fault = (r) => (request.test(r) ? { status, code } : undefined);
};
const heal = (): void => {
  server.fault = () => undefined;
};
const markup = (): string => new XMLSerializer().serializeToString(document);
const confirm = async (): Promise<void> => {
  await waitUntil(() => q(".dialog") !== null, "the question");
  need(".dialog .dialog-confirm").click();
};

// choose answers the question which AI app to connect; startForm goes the way with a token.
const choose = (kind: string): void => need(`.ai-access input[value="${kind}"]`).click();
const startForm = (): void => {
  choose("code");
  need(".ai-connect").click();
};

// connected connects Claude to A (edit) and B (read) and shows the page.
async function connected(boards: Record<string, "read" | "edit"> = { [A]: "edit", [B]: "read" }): Promise<string> {
  const result = await connectAiApp(
    { name: "Claude", boards: Object.entries(boards).map(([roomId, access]) => ({ roomId, access })) },
    server.client(),
  );
  if (!result.ok) throw new Error(result.code);
  aiTokenShown(result.id);
  mount();
  await waitUntil(() => q(`.ai-row[data-room-id="${A}"]`) !== null, "the boards of the app");
  return result.id;
}

async function boardsInList(appId: string): Promise<string[]> {
  const x = fromB64u(readAiStore().ai.find((a) => a.c === appId)?.x[1] ?? "");
  const rec = server.records.get(await hashSecret(await aiAuth(x)));
  if (rec === undefined) return [];
  const listKey = await openListKey(await importKey(await aiOwnerKey(x)), appId, "ai-owner-key", rec.mine);
  return (await openAiList(await importKey(listKey), appId, rec.list)).boards.map((b) => b.r);
}

beforeEach(async () => {
  server = new FakeServer();
  await addBoard(A);
  await addBoard(B);
  await addBoard(C, "edit");
});

afterEach(() => {
  view?.close();
  view = null;
  closeAllDialogs();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

describe("what the sync of the person's list changes (P3-21)", () => {
  const list = { v: 1 as const, boards: [], gone: [], ai: [] };
  const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 400));
  const lineShows = (text: string): Promise<void> => waitUntil(() => texts(".ai-app-line").some((t) => t.includes(text)), text);

  it("an app that another browser disconnected leaves the page, and a sync without a change asks nothing", async () => {
    await connected();
    const before = server.requests.length;
    noteChange();
    await settled();
    expect(server.requests).toHaveLength(before);
    need(".ai-disconnect").focus();
    changeAiStore((s) => {
      for (const a of s.ai) a.off = true;
    });
    noteChange();
    await waitUntil(() => q(".ai-app") === null, "the page without the app");
    expect(need(".ai-list-slot").textContent).toContain(AI_NONE);
    expect(document.activeElement).toBe(need(".ai-title"));
  });

  it("when the list has ended, an app that this browser lost can only be removed", async () => {
    const id = await connected();
    changeCode((s) => Object.assign(s, { code: "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG", saved: true, list }));
    noteChange();
    await settled();
    server.records.clear();
    changeCode((s) => {
      delete s.code;
      Object.assign(s, { ended: true, only: [id] });
    });
    noteChange();
    await lineShows("cannot manage this AI app any more");
    expect(need(".ai-disconnect").textContent).toBe("Remove");
    expect(need(".ai-new-token").hidden).toBe(true);
  });
});

describe("before anything is connected", () => {
  it("says what the server can read, then asks which AI app, and shows nothing else before the answer (P3-FIX-10)", () => {
    mount();
    expect(Array.from(need(".ai-access").children)[0]).toBe(need(".ai-trade-off"));
    expect(need(".ai-trade-off").textContent).toBe(AI_TRADE_OFF);
    expect(AI_TRADE_OFF).toContain("the server can read the boards you select");
    expect(AI_TRADE_OFF).toContain("whoever runs the server could change that");
    expect(need(".ai-access legend").textContent).toBe(WAYS_QUESTION);
    expect(document.querySelectorAll(".ai-access input:checked")).toHaveLength(0);
    expect(texts(".ai-access button, .ai-access details")).toEqual([]);
    expect(need(".ai-title").textContent).toBe("Connected apps");
    expect(AI_NONE).toContain("in this browser"); // another device can have one
    expect(need(".state-empty").textContent).toBe(AI_NONE);
    expect(server.requests).toEqual([]);
  });

  it("someone who owns no board reads why, and has only the way that the server cannot read (P3-REVIEW)", async () => {
    localStorage.clear();
    await addBoard(A, "edit");
    mount("edit");
    expect(need(".ai-start-note").textContent).toBe(WAYS_OWNER_ONLY);
    expect(q(".ai-access input[value=web]")).toBeNull();
    expect(q(".ai-trade-off")).toBeNull(); // nothing here lets the server read
    choose("code");
    expect(q(".ai-connect")).toBeNull();
    expect(need<HTMLDetailsElement>(".ai-ways details").open).toBe(true);
    expect(need(".ai-ways").contains(q(".the-local-form"))).toBe(true);
  });

  it("a browser that cannot save says so, and Try again looks again", () => {
    localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
    mount();
    expect(need(".ai-list-slot .state-error-inline").textContent).toContain("newer version");
    localStorage.removeItem("kanished.ai.v1");
    need(".ai-list-slot .retry-button").click();
    expect(need(".state-empty").textContent).toBe(AI_NONE);
  });
});

// hold keeps the answer of the next request that matches until the returned function is called.
function hold(request: RegExp): { waits: () => boolean; go: () => void } {
  let go: (() => void) | null = null;
  let done = false;
  server.before = (r) => {
    if (done || !request.test(r)) return undefined;
    done = true;
    return new Promise<void>((resolve) => (go = resolve));
  };
  return { waits: () => go !== null, go: () => go?.() };
}

describe("connecting", () => {
  it("the form shows this board first, nothing chosen, and a board of somebody else disabled with the reason", () => {
    mount();
    startForm();
    expect(steps).toEqual([true]);
    expect(need(".ai-home").hidden).toBe(true);
    expect(document.activeElement).toBe(need(".token-form-title"));
    expect(need<HTMLInputElement>(".ai-name").value).toBe("Claude Code");
    expect(texts(".ai-row-name")).toEqual(["This board", "Beta", "Gamma"]);
    for (const id of [A, B, C]) expect(select(id).value).toBe("none");
    expect(Array.from(select(A).options).filter((x) => !x.hidden).map((x) => x.textContent)).toEqual(["No access", "Read", "Read and edit"]);
    expect(select(B).disabled).toBe(false);
    expect(select(C).disabled).toBe(true);
    expect(note(C)).toBe(AI_OWNER_ONLY);
    expect(select(C).getAttribute("aria-describedby")).toBe(row(C).querySelector(".ai-row-note")?.id);
    expect(need(".ai-others-count").textContent).toBe("none chosen");
    expect(need(".ai-warning").hidden).toBe(true);
    // One filled button: the action of the step.
    const filled = Array.from(document.querySelectorAll(".ai-form button")).filter((b) => !b.className.includes("secondary-button"));
    expect(filled.map((b) => b.textContent)).toEqual(["Connect"]);
  });

  it("on somebody else's board the person's own boards are in view at once", async () => {
    localStorage.clear();
    await addBoard(A, "edit");
    await addBoard(B);
    mount("edit");
    startForm();
    expect(need<HTMLDetailsElement>(".ai-others").open).toBe(true);
    expect(select(A).disabled).toBe(true);
    need(".ai-submit").click();
    expect(document.activeElement).toBe(select(B));
  });

  it("without a board or a name it says what is missing and sends nothing", async () => {
    mount();
    startForm();
    // The focus alone does not bring the message into view in Safari.
    const reveal = vi.fn();
    select(A).scrollIntoView = reveal;
    need(".ai-submit").click();
    expect(reveal).toHaveBeenCalledTimes(1);
    await waitUntil(() => texts(".ai-form .field-error").includes("Choose at least one board."), "the message");
    expect(document.activeElement).toBe(select(A));
    pick(A, "read");
    expect(texts(".ai-form .field-error")).not.toContain("Choose at least one board.");
    for (const bad of ["  ", "x".repeat(41)]) {
      need<HTMLInputElement>(".ai-name").value = bad;
      need(".ai-submit").click();
      expect(texts(".ai-form .field-error")).toContain(AI_NAME_ERROR);
    }
    expect(server.requests).toEqual([]);
  });

  it("warns when a board it can edit stands beside another one", () => {
    mount();
    startForm();
    pick(A, "read");
    pick(B, "read");
    expect(need(".ai-warning").hidden).toBe(true); // it can only read
    pick(A, "edit");
    expect(need(".ai-warning").hidden).toBe(false);
    expect(need(".ai-warning").textContent).toBe(AI_MIX_WARNING);
    expect(need(".ai-others-count").textContent).toBe("1 chosen");
    pick(B, "none");
    expect(need(".ai-warning").hidden).toBe(true);
  });

  it("shows the token once with the address and the steps; after Done it is nowhere", async () => {
    mount();
    startForm();
    pick(A, "edit");
    pick(B, "read");
    need(".ai-submit").click();
    expect(view?.holds()).toBe("making");
    expect(need(".ai-submit").textContent).toBe("Connecting…");
    await waitUntil(() => q(".token-once") !== null, "the token");
    expect(view?.holds()).toBe("token");
    const field = need<HTMLInputElement>(".token-value");
    const token = field.value;
    const secret = b64u(parseAiToken(token));
    expect(token).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    expect(document.activeElement).toBe(need(".token-once-title"));
    expect(need<HTMLInputElement>(".token-address").value).toBe(`${location.origin}/mcp`);
    // Only the setup block of the program that was chosen.
    expect(texts(".token-once .token-snippet-title")).toEqual(["Claude Code"]);
    expect(need<HTMLDetailsElement>(".token-once .token-snippet").open).toBe(true);
    expect(need(".token-once").textContent).not.toContain("claude.ai"); // it signs in and needs no token
    expect(tokens(A).map((t) => [t.kind, t.rights])).toEqual([["web", "edit"]]);
    expect(tokens(B).map((t) => [t.kind, t.rights])).toEqual([["web", "read"]]);
    expect(tokens(C)).toEqual([]);
    expect(changed).toBe(1);

    need(".token-done").click();
    expect(view?.holds()).toBeNull();
    expect(steps).toEqual([true, true, false]); // the form, the token, the apps
    expect(document.activeElement).toBe(need(".ai-title"));
    expect(field.value).toBe("");
    const left = [markup(), JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, document.title].join("\n");
    expect(left).not.toContain(secret);
    // The app is there now, with what it may do.
    await waitUntil(() => q(".ai-row") !== null, "the boards of the app");
    expect(texts(".ai-app-name")).toEqual(["Claude Code"]);
    expect([select(A).value, select(B).value, select(C).value]).toEqual(["edit", "read", "none"]);
    expect(need(".ai-app-used").textContent).toMatch(/^Connected: \d+ \w+ \d+, \d\d:\d\d · Not used yet$/);
    expect(need(".ai-list-slot .hint").textContent).toBe(AI_DISCONNECT_HINT);
  });

  it("a failure keeps what was chosen, names the board it happened on, and leaves nothing open", async () => {
    mount();
    startForm();
    pick(A, "read");
    pick(B, "read");
    breakOn(new RegExp(`^POST /rooms/${B}/tokens`), "token_limit_reached", 403);
    need(".ai-submit").click();
    await waitUntil(() => note(B) !== "", "the message at the board");
    expect(note(B)).toBe("This room already has the maximum number of API tokens. Revoke one first.");
    expect(need<HTMLDetailsElement>(".ai-others").open).toBe(true);
    expect([select(A).value, select(B).value]).toEqual(["read", "read"]);
    expect(need(".ai-submit").textContent).toBe("Try again");
    expect(view?.holds()).toBeNull();
    expect(tokens(A)).toEqual([]);
    expect(q(".ai-left")).toBeNull();
    heal();
    need(".ai-submit").click();
    await waitUntil(() => q(".token-once") !== null, "the token");
  });

  it("names a board that may still be open, tries again, and can be told that it is done", async () => {
    mount();
    startForm();
    pick(A, "read");
    // Everything after the token of the board fails, also taking it back.
    breakOn(/^(POST \/ai-connection|DELETE )/);
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the board that is left");
    expect(need(".ai-left p").textContent).toContain("“Alpha” may still be open to an AI app that should not have access.");
    expect(tokens(A)).toHaveLength(1);
    need(".ai-left-retry").click();
    await waitUntil(() => !need<HTMLButtonElement>(".ai-left-retry").disabled, "the second try");
    expect(q(".ai-left")).not.toBeNull();
    heal();
    need(".ai-left-retry").click();
    await waitUntil(() => q(".ai-left") === null, "nothing left");
    expect(tokens(A)).toEqual([]);
  });

  it("nothing of the form changes while the connection is made; after a failure everything is there again", async () => {
    mount();
    startForm();
    pick(A, "edit");
    const last = hold(/^POST .ai-connection$/);
    breakOn(/^POST .ai-connection$/);
    need(".ai-submit").click();
    await waitUntil(last.waits, "the last request");
    const controls = [need(".ai-name"), select(A), select(B)];
    expect(controls.map((el) => el.matches(":disabled"))).toEqual([true, true, true]);
    last.go();
    await waitUntil(() => need(".ai-submit").textContent === "Try again", "the failure");
    expect(controls.map((el) => el.matches(":disabled"))).toEqual([false, false, false]);
    expect(select(C).matches(":disabled")).toBe(true); // somebody else's board
    expect([need<HTMLInputElement>(".ai-name").value, select(A).value]).toEqual(["Claude Code", "edit"]);
  });

  // named makes the page name a board that is left and returns the hidden text for screen readers.
  async function named(): Promise<() => string> {
    mount();
    startForm();
    pick(A, "read");
    breakOn(/^(POST .ai-connection|DELETE )/);
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the board that is left");
    heal();
    need(".ai-cancel").click();
    announceAlert(need(".ai-left p").textContent ?? ""); // the last thing it said
    return () => need(".alert-region").textContent ?? "";
  }

  it.each<[string, () => void]>([
    ["access has ended", () => need(".ai-left-retry").click()],
    ["the person did it", () => need(".ai-left-hide").click()],
    ["the page is closed", () => view?.close()],
  ])("the name of a board does not stay in the hidden text when %s", async (_, end) => {
    const said = await named();
    end();
    await waitUntil(() => q(".ai-left") === null || end.toString().includes("close"), "the end");
    await new Promise((resolve) => setTimeout(resolve, 50)); // the frames that set the text
    expect(said()).toBe("");
  });

  it("“I did that” ends the notice", async () => {
    mount();
    startForm();
    pick(A, "read");
    breakOn(/^(POST \/ai-connection|DELETE )/);
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the board that is left");
    need(".ai-left-hide").click();
    expect(q(".ai-left")).toBeNull();
    expect(readAiStore().steps.filter((s) => s.do === "token")).toEqual([]);
  });

  it("after a lost connection the notice goes by itself, and nothing real is named beside the new token", async () => {
    mount();
    startForm();
    pick(A, "read");
    server.fault = () => "down";
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the notice");
    heal();
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => q(".ai-left") === null, "no notice");
    expect(q(".ai-form")).not.toBeNull(); // the form stays

    // The same without the browser's word that it is online again: a success clears it as well.
    server.fault = () => "down";
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the notice");
    heal();
    need(".ai-submit").click();
    await waitUntil(() => q(".token-once") !== null, "the token");
    await waitUntil(() => q(".ai-left") === null, "no notice");
    expect(tokens(A)).toHaveLength(1);
  });

  it("names a board that is left also when the browser's storage got full on the way", async () => {
    mount();
    startForm();
    pick(A, "read");
    breakOn(/^DELETE /);
    const set = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (server.records.size > 0) throw new DOMException("full", "QuotaExceededError"); // the last write of connecting
      set.call(this, key, value);
    });
    need(".ai-submit").click();
    await waitUntil(() => q(".ai-left") !== null, "the board that is left");
    full.mockRestore();
    expect(need(".ai-left p").textContent).toContain("“Alpha”");
    expect(texts(".ai-form .field-error").join()).toContain("This browser cannot save your AI apps.");
    expect(tokens(A)).toHaveLength(1);
  });

  it("offers Try again only when trying again can help", async () => {
    for (let i = 0; i < 20; i++) await addBoard(b64u(crypto.getRandomValues(new Uint8Array(16))));
    mount();
    startForm();
    const all = Array.from(document.querySelectorAll<HTMLSelectElement>(".ai-form select:not(:disabled)"));
    expect(all).toHaveLength(22);
    for (const s of all.slice(0, 21)) {
      s.value = "read";
      s.dispatchEvent(new Event("change"));
    }
    need(".ai-submit").click();
    await waitUntil(() => texts(".ai-form .field-error").join().includes("at most 20 boards"), "the message");
    expect(need(".ai-submit").textContent).toBe("Connect");
    // After a failure that can pass, a changed choice makes it a first try again.
    for (const s of all.slice(1, 21)) s.value = "none";
    breakOn(/^POST /, "rate_limited", 429);
    need(".ai-submit").click();
    await waitUntil(() => need(".ai-submit").textContent === "Try again", "Try again");
    pick(A, "edit");
    expect(need(".ai-submit").textContent).toBe("Connect");
  });

  it("the token names its app", async () => {
    mount();
    startForm();
    need<HTMLInputElement>(".ai-name").value = "Cursor";
    pick(A, "read");
    need(".ai-submit").click();
    await waitUntil(() => q(".token-once") !== null, "the token");
    expect(need(".token-once-lead").textContent).toBe("Give it to “Cursor”. It is shown only once, and anyone with it can use the boards you chose.");
    expect(readAiStore().steps).toEqual([]); // it was seen
  });

  it("someone who leaves while the token is made reads on the next visit that nobody saw it", async () => {
    mount();
    startForm();
    pick(A, "read");
    const last = hold(/^POST .ai-connection$/);
    need(".ai-submit").click();
    await waitUntil(last.waits, "the last request");
    view?.giveUp();
    view?.close();
    document.body.replaceChildren();
    mount(); // the request is still on its way
    last.go();
    await waitUntil(() => texts(".ai-app-line").includes(AI_UNSEEN), "the line");
    expect(texts(".ai-app-name")).toEqual(["Claude Code"]);
  });

  it("Cancel and Escape close the form and give the focus back", () => {
    mount();
    startForm();
    need(".ai-cancel").click();
    expect(q(".ai-form")).toBeNull();
    expect(document.activeElement).toBe(need(".ai-connect"));
    startForm();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    need(".ai-name").dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true); // the page stays
    expect(q(".ai-form")).toBeNull();
    expect(steps).toEqual([true, false, true, false]);
  });
});

describe("a connected app", () => {
  it("changes rights at once, opens another board and closes one, each in its own row", async () => {
    localStorage.clear();
    await addBoard(A);
    await addBoard(B);
    await addBoard(C);
    const id = await connected();
    const before = tokens(A)[0]?.tokenId;
    select(A).focus();
    pick(A, "read");
    expect(note(A)).toBe("Saving…");
    await waitUntil(() => note(A) === "Saved", "Saved");
    expect(document.activeElement).toBe(select(A));
    expect(tokens(A).map((t) => [t.tokenId, t.rights])).toEqual([[before, "read"]]); // the same token
    pick(C, "edit");
    await waitUntil(() => note(C) === "Saved", "the board added");
    expect((await boardsInList(id)).sort()).toEqual([A, B, C].sort());
    expect(need(".ai-others-count").textContent).toBe("2 open");
    pick(B, "none");
    await waitUntil(() => note(B) === AI_NEW_MEMBER, "the board removed");
    expect(tokens(B)).toEqual([]);
    expect(await boardsInList(id)).not.toContain(B);
    expect(changed).toBe(3);
  });

  it("\"Saved\" stays for its time when the app is read again right after a change (P5-FIX-02)", async () => {
    await connected();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    pick(A, "read");
    await waitUntil(() => note(A) === "Saved", "Saved");
    const old = select(A);
    view?.refresh();
    await vi.advanceTimersByTimeAsync(1900);
    const from = performance.now();
    await waitUntil(() => performance.now() - from > 200, "time in which the app could be read");
    expect([note(A), select(A) === old]).toEqual(["Saved", true]);
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    await waitUntil(() => select(A) !== old, "the new rows");
    expect([note(A), select(A).value]).toEqual(["", "read"]);
  });

  it("a board set to No access, and back, says that the app is a new member there, and keeps saying it (P3-FIX-10)", async () => {
    await connected();
    const before = tokens(B)[0]?.tokenId;
    pick(B, "none");
    await waitUntil(() => note(B) === AI_NEW_MEMBER, "the note");
    // It is read again meanwhile: the note stays, and the other boards have none.
    view?.refresh();
    const old = select(B);
    await waitUntil(() => select(B) !== old, "the new rows");
    expect([note(A), note(B), note(C)]).toEqual(["", AI_NEW_MEMBER, AI_OWNER_ONLY]);
    pick(B, "read");
    await waitUntil(() => note(B) === AI_NEW_MEMBER && tokens(B).length > 0, "the board open again");
    expect(tokens(B)[0]?.tokenId).not.toBe(before);
    await waitUntil(() => document.querySelector("[aria-live]")?.textContent === AI_NEW_MEMBER, "the words for a screen reader");
    pick(B, "edit"); // said once
    await waitUntil(() => note(B) === "Saved", "Saved");
  });

  it("walking through the list with the arrow keys sends only where it ends", async () => {
    await connected();
    pick(A, "read");
    pick(A, "none");
    pick(A, "edit"); // back to what it was, before the first answer
    await waitUntil(() => note(A) === "Saved", "Saved");
    expect(tokens(A).map((t) => t.rights)).toEqual(["edit"]);
    expect(server.requests.filter((r) => r.startsWith("DELETE"))).toEqual([]);
  });

  it.each<[string, "lost" | { status: number; code: string }]>([
    ["is refused", { status: 429, code: "rate_limited" }],
    ["loses its answer", "lost"],
  ])("the newest choice counts when an earlier one %s", async (_, fault) => {
    await connected({ [A]: "read", [B]: "read" });
    server.fault = (r) => (r.startsWith("PATCH") ? fault : undefined);
    const first = hold(/^PATCH/);
    pick(A, "edit");
    await waitUntil(first.waits, "the change on its way");
    pick(A, "none");
    first.go();
    await waitUntil(() => note(A) === AI_NEW_MEMBER, "the board closed");
    expect(select(A).value).toBe("none");
    expect(tokens(A)).toEqual([]);
  });

  it("Try again makes the newest choice, not the one before it", async () => {
    await connected({ [A]: "read", [B]: "read" });
    breakOn(/^(PATCH|DELETE)/, "rate_limited", 429);
    const first = hold(/^PATCH/);
    pick(A, "edit");
    await waitUntil(first.waits, "the change on its way");
    pick(A, "none");
    first.go();
    await waitUntil(() => row(A).querySelector(".retry-button") !== null, "the message");
    expect(select(A).value).toBe("read"); // it is open
    heal();
    row(A).querySelector<HTMLElement>(".retry-button")?.click();
    await waitUntil(() => note(A) === AI_NEW_MEMBER, "the board closed");
    expect(tokens(A)).toEqual([]);
  });

  it("changing the rights never opens a board again that was closed somewhere else", async () => {
    await connected();
    (server.rooms.get(A) as { tokens: unknown[] }).tokens = [];
    pick(A, "read");
    await waitUntil(() => note(A).startsWith("This board is not open to the AI app any more."), "the message");
    expect(select(A).value).toBe("none");
    expect(row(A).querySelector(".is-error")).not.toBeNull();
    expect(row(A).querySelector(".retry-button")).toBeNull(); // only a choice opens it
    expect(tokens(A)).toEqual([]);
    pick(A, "read");
    await waitUntil(() => note(A) === "Saved", "Saved");
    expect(tokens(A).map((t) => t.rights)).toEqual(["read"]);
  });

  it("a request that arrives after a newer one is seen when nothing can be on its way any more", async () => {
    await connected({ [A]: "read", [B]: "read" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let late = true;
    server.fault = (r) => (late && r.startsWith("PATCH") ? ((late = false), "late") : undefined);
    pick(A, "edit");
    await waitUntil(() => select(A).value === "unknown", "Not known");
    pick(A, "read");
    await waitUntil(() => note(A) === "Saved", "Saved");
    await server.arrive();
    expect(tokens(A).map((t) => t.rights)).toEqual(["edit"]);
    await vi.advanceTimersByTimeAsync(LANDED_MS);
    vi.useRealTimers();
    await waitUntil(() => select(A).value === "edit", "what the app may do");
  });

  it("the focus stays in its row when the rights are read again by themselves", async () => {
    await connected();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    server.fault = (r) => (r.startsWith("PATCH") ? "down" : undefined);
    pick(A, "read");
    await waitUntil(() => row(A).querySelector(".retry-button") !== null, "the message");
    row(A).querySelector<HTMLElement>(".retry-button")?.focus();
    const before = select(A);
    await vi.advanceTimersByTimeAsync(LANDED_MS);
    vi.useRealTimers();
    await waitUntil(() => select(A) !== before, "the new rows");
    expect(select(A).value).toBe("edit");
    expect(document.activeElement).toBe(select(A)); // never the button that ends the app
  });

  it("a failed change shows that the state is not known, with the reason and Try again", async () => {
    await connected();
    breakOn(/^PATCH /);
    pick(A, "read");
    await waitUntil(() => row(A).querySelector(".retry-button") !== null, "the message");
    // The server may have done it before it failed: the page must not say what it does not know.
    expect(select(A).value).toBe("unknown");
    expect(select(A).selectedOptions[0]?.textContent).toBe("Not known");
    expect(row(A).querySelector(".ai-row-note")?.classList.contains("is-error")).toBe(true);
    heal();
    row(A).querySelector<HTMLElement>(".retry-button")?.click();
    await waitUntil(() => note(A) === "Saved", "Saved");
    expect(tokens(A).map((t) => t.rights)).toEqual(["read"]);
    expect(Array.from(select(A).options).map((x) => x.value)).toEqual(["none", "read", "edit"]);
  });

  it("a board that is only on this device leads to the page of the code, not to another try", async () => {
    await connected({ [A]: "edit" });
    changeCode((s) => (s.only = [B]));
    pick(B, "read");
    await waitUntil(() => note(B) !== "Saving…", "the reason");
    expect(note(B)).toBe(`${messageFor("ai_only_here")}Your code`);
    expect([select(B).value, tokens(B)]).toEqual(["none", []]);
    const way = row(B).querySelector<HTMLElement>(".retry-button");
    expect(way?.getAttribute("aria-label")).toBe("Your code: Beta");
    way?.click();
    expect(codePages).toBe(1);
  });

  it("a change that the server refused shows the old state", async () => {
    await connected();
    breakOn(/^PATCH /, "rate_limited", 429);
    pick(A, "read");
    await waitUntil(() => row(A).querySelector(".retry-button") !== null, "the message");
    expect(select(A).value).toBe("edit");
  });

  it("a change whose answer got lost never shows less than the app can do, and is read again", async () => {
    await connected();
    let lost = false;
    server.fault = (r) => (lost ? "down" : ((lost = r.startsWith("PATCH")), lost ? "lost" : undefined));
    pick(B, "edit");
    await waitUntil(() => row(B).querySelector(".retry-button") !== null, "the message");
    expect(tokens(B).map((t) => t.rights)).toEqual(["edit"]);
    expect(select(B).value).toBe("unknown");
    // It is no choice: a phone that lists it anyway cannot take it.
    expect(select(B).selectedOptions[0]?.disabled).toBe(true);
    heal();
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => select(B).value === "edit", "what the app may do");
  });

  it("“Not known” is never saved as a choice", async () => {
    await connected();
    expect(select(A).querySelector('option[value="unknown"]')).toBeNull();
    const before = server.requests.length;
    const option = document.createElement("option");
    option.value = "unknown";
    select(A).append(option);
    pick(A, "unknown");
    expect(select(A).value).toBe("edit");
    expect(note(A)).toBe("");
    expect(server.requests).toHaveLength(before);
  });

  it.each([["was saved", false], ["is being saved", true]])(
    "an older answer that comes when a change %s does not undo it on the page", async (_, during) => {
      localStorage.clear();
      for (const r of [A, B, C]) await addBoard(r);
      await connected();
      const reading = hold(new RegExp(`^GET /rooms/${B}/tokens`));
      view?.refresh();
      await waitUntil(reading.waits, "the app being read");
      const saving = during ? hold(/^PUT/) : null;
      pick(C, "edit");
      if (saving !== null) {
        await waitUntil(saving.waits, "the change on its way");
        reading.go();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect([select(C).value, note(C)]).toEqual(["edit", "Saving…"]);
        saving.go();
      }
      await waitUntil(() => note(C) === "Saved", "Saved");
      reading.go();
      const before = server.requests.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([select(C).value, note(C)]).toEqual(["edit", "Saved"]);
      // The read that was given up is made after it.
      await waitUntil(() => server.requests.length >= before + 4, "the app being read again");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(select(C).value).toBe("edit");
      expect(tokens(C).map((t) => t.rights)).toEqual(["edit"]);
    }, 10_000);

  it("the app is not read while a change is on its way, but after it", async () => {
    await connected();
    const saving = hold(/^PATCH/);
    pick(B, "edit");
    await waitUntil(saving.waits, "the change on its way");
    const before = server.requests.length;
    view?.refresh();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(server.requests).toHaveLength(before);
    expect([select(B).value, note(B)]).toEqual(["edit", "Saving…"]);
    saving.go();
    await waitUntil(() => note(B) === "Saved", "Saved");
    await waitUntil(() => server.requests.length > before, "the app being read");
    expect(select(B).value).toBe("edit");
  }, 10_000);

  it("a removal that a closed tab began is finished, and the page shows it", async () => {
    const id = await connected();
    view?.close();
    document.body.replaceChildren();
    const store = readAiStore();
    const board = store.known[id]?.find((b) => b.r === A);
    store.steps.push({ id: "s", do: "remove", c: id, at: Date.now(), r: A, n: "Alpha", t: board?.t ?? "" });
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    breakOn(/^DELETE /, "rate_limited", 429);
    mount();
    await waitUntil(() => q(".ai-row") !== null && select(A).value === "edit", "the board that is still open");
    heal();
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => select(A).value === "none", "No access");
    expect(tokens(A)).toEqual([]);
  });

  it("a board whose token was revoked elsewhere shows No access and can be opened again", async () => {
    const id = await connected();
    (server.rooms.get(A) as { tokens: unknown[] }).tokens = [];
    view?.refresh();
    await waitUntil(() => select(A).value === "none", "No access");
    pick(A, "read");
    await waitUntil(() => note(A) === "Saved", "Saved");
    expect(tokens(A).map((t) => t.rights)).toEqual(["read"]);
    expect(await boardsInList(id)).toHaveLength(2);
  });

  it("without the owner link access can only be taken away", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    const rooms = JSON.parse(localStorage.getItem("kanished.rooms.v1") ?? "[]") as { roomId: string; role: string }[];
    localStorage.setItem("kanished.rooms.v1", JSON.stringify(rooms.map((r) => (r.roomId === B ? { ...r, role: "edit" } : r))));
    mount();
    await waitUntil(() => q(".ai-row") !== null, "the boards");
    expect(select(B).value).toBe("read");
    expect(note(B)).toBe(AI_OWNER_ONLY);
    expect(Array.from(select(B).options).filter((x) => !x.disabled && !x.hidden).map((x) => x.value)).toEqual(["none", "read"]);
    pick(B, "none");
    await waitUntil(() => note(B) === AI_NEW_MEMBER, "the board closed");
    expect(tokens(B)).toEqual([]);
    expect(select(B).disabled).toBe(true);
  });

  it("New token asks, shows the new one with how to replace the old entry, and the old one is gone", async () => {
    await connected();
    const old = [...server.records.values()][0]?.tokenHash;
    need(".ai-new-token").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog .dialog-body").textContent).toContain("The old token stops working at once.");
    expect(document.activeElement).toBe(need(".dialog .dialog-cancel")); // Enter must not end the old token
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => q(".token-once") !== null, "the token");
    const token = need<HTMLInputElement>(".token-value").value;
    expect([...server.records.values()].map((r) => r.tokenHash)).toEqual([await hashSecret(parseAiToken(token))]);
    expect(old).not.toBe(await hashSecret(parseAiToken(token)));
    expect(texts(".token-snippet-steps li")[0]).toBe("Remove the old entry: claude mcp remove kanished-web");
    need(".token-done").click();
    expect(markup()).not.toContain(token);
  });

  it("each button says which app or board it is for", async () => {
    await connected();
    expect(need(".ai-new-token").getAttribute("aria-label")).toBe("New token for Claude");
    expect(need(".ai-disconnect").getAttribute("aria-label")).toBe("Disconnect Claude");
    breakOn(/^PATCH /);
    pick(A, "read");
    await waitUntil(() => row(A).querySelector(".retry-button") !== null, "the failed change");
    expect(row(A).querySelector(".retry-button")?.getAttribute("aria-label")).toBe("Try again: This board");
  });

  it("only one new token is made at a time, so none is replaced on screen", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    const second = await connectAiApp({ name: "Cursor", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (second.ok) aiTokenShown(second.id);
    mount();
    await waitUntil(() => document.querySelectorAll(".ai-row").length > 0, "the boards");
    choose("code");
    const [first, other] = Array.from(document.querySelectorAll<HTMLButtonElement>(".ai-new-token"));
    const request = hold(/ai-connection.token$/);
    first?.click();
    await confirm();
    await waitUntil(request.waits, "the request");
    expect([other?.disabled, need<HTMLButtonElement>(".ai-connect").disabled]).toEqual([true, true]);
    // The other app can be disconnected meanwhile.
    expect(Array.from(document.querySelectorAll<HTMLButtonElement>(".ai-disconnect")).map((b) => b.disabled)).toEqual([true, false]);
    other?.click();
    expect(q(".dialog")).toBeNull();
    request.go();
    await waitUntil(() => q(".token-once") !== null, "the token");
    expect(need(".token-once-lead").textContent).toMatch(/^The old token of “(Claude|Cursor)” does not work any more\./);
    need(".token-done").click();
    expect([other?.disabled, need<HTMLButtonElement>(".ai-connect").disabled]).toEqual([false, false]);
  });

  it("says that nobody saw a new token when the person left while it was made", async () => {
    await connected();
    const request = hold(/ai-connection.token$/);
    need(".ai-new-token").click();
    await confirm();
    await waitUntil(request.waits, "the request");
    view?.giveUp();
    view?.close();
    document.body.replaceChildren();
    request.go();
    mount();
    await waitUntil(() => texts(".ai-app-line").includes(AI_UNSEEN), "the line");
  });

  it("a new token that nobody saw is said", async () => {
    const id = await connected();
    const mine = [...server.records.values()][0]?.mine ?? "";
    const store = readAiStore();
    store.steps.push({ id: "s", do: "new-token", c: id, at: Date.now(), m: mine });
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    view?.refresh();
    await waitUntil(() => texts(".ai-app-line").includes(AI_UNSEEN), "the line");
  });

  // signIn is the app that exchanges its code: the server alone sees it.
  const signIn = (): void => {
    for (const rec of server.records.values()) rec.signedIn = true;
  };

  it("a sign-in that the app never finished is not shown as signed in (P3-FIX-10)", async () => {
    const result = await connectAiApp({ name: "Claude", address: "https://claude.ai/api/mcp/auth_callback", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    await aiTokenShown(result.id); // the page sent the app its code, and the app did nothing with it
    mount();
    await waitUntil(() => texts(".ai-app-line").join() === `claude.ai: ${AI_NOT_SIGNED_IN}`, "the line");
    expect(need(".ai-disconnect").hidden).toBe(false);
  });

  it("sees by itself that the app got its tokens after the page knew of it, without touching the rows (P3-FIX-10)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = await connectAiApp({ name: "Claude", address: "https://claude.ai/api/mcp/auth_callback", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    mount();
    const line = (): string => texts(".ai-app-line").join();
    await waitUntil(() => line() === `claude.ai: ${AI_NOT_SIGNED_IN}`, "the line");
    need(".ai-app-line").textContent = ""; // the first look ends when it writes the line again
    await vi.advanceTimersByTimeAsync(2500);
    await waitUntil(() => line() === `claude.ai: ${AI_NOT_SIGNED_IN}`, "the first look");
    select(A).focus();
    const box = select(A);
    signIn();
    const said = "Signed in from claude.ai. To sign in again, start in the AI app.";
    await vi.advanceTimersByTimeAsync(3000);
    await waitUntil(() => line() === said, "the sign-in");
    expect([select(A), document.activeElement]).toEqual([box, box]);
    await waitUntil(() => need("[aria-atomic]").textContent === said, "the same aloud");
    // Once somebody is signed in it asks no more.
    const asked = server.requests.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.requests).toHaveLength(asked);
  });

  it("asks a few times and then stops, and once more when the person comes back to the page (P3-FIX-10)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = await connectAiApp({ name: "Claude", address: "https://claude.ai/api/mcp/auth_callback", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    mount();
    const line = need.bind(null, ".ai-app-line");
    const shown = (): boolean => line().textContent === `claude.ai: ${AI_NOT_SIGNED_IN}`;
    await waitUntil(() => q(".ai-app-line") !== null && shown(), "the line");
    const reads = (): number => server.requests.filter((r) => /^GET \/ai-connection$/.test(r)).length;
    const first = reads();
    // The last look comes after the minute that the code of a sign-in lives.
    for (const [n, seconds] of [2, 3, 5, 10, 20, 22].entries()) {
      // A look ends when it writes the line, not with its last request; until then the page begins no other one.
      line().textContent = "";
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      await waitUntil(shown, `look ${n + 1}`);
      expect(reads()).toBe(first + n + 1);
    }
    await vi.advanceTimersByTimeAsync(600_000);
    expect(reads()).toBe(first + 6);
    signIn();
    document.dispatchEvent(new Event("visibilitychange"));
    await waitUntil(() => texts(".ai-app-line").join().startsWith("Signed in from claude.ai."), "the sign-in");
  });

  it("two connections of the same app stand with the time of connecting, and a second one is not offered the same name (P3-FIX-10)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 25, 14, 5).getTime() });
    const first = await connectAiApp({ name: "Claude Code", boards: [{ roomId: A, access: "read" }] }, server.client());
    vi.setSystemTime(new Date(2026, 11, 25, 16, 30));
    const second = await connectAiApp({ name: "Claude Code 2", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!first.ok || !second.ok) throw new Error("not connected");
    vi.useRealTimers();
    mount();
    await waitUntil(() => texts(".ai-app-used").every((t) => t.endsWith(" · Not used yet")) && document.querySelectorAll(".ai-app").length === 2, "both apps");
    expect(texts(".ai-app-used").sort()).toEqual(["Connected: 25 Dec 2026, 14:05 · Not used yet", "Connected: 25 Dec 2026, 16:30 · Not used yet"]);
    startForm();
    expect(need<HTMLInputElement>(".ai-name").value).toBe("Claude Code 3");
  });

  it.each([[false, "Claude Code 2"], [true, "Claude Code"]])("the app of another member has its name already too, but not when it was revoked (%s)", (revoked, name) => {
    const state = makeState();
    state.members.tok_abcdefghijk = { name: "Claude Code", kind: "agent" };
    const session = makeFakeSession(state, "owner");
    if (revoked) session.revokedIds.add("tok_abcdefghijk");
    view = renderAiAccess(session as unknown as RoomSession, { onStep: () => {}, onChanged: () => {}, local: h("div"), api: server.client() });
    document.body.append(view.el);
    startForm();
    expect(need<HTMLInputElement>(".ai-name").value).toBe(name);
  });

  it("an app that signed in says from where; only a new sign-in gives it a new token", async () => {
    const address = "https://claude.ai/api/mcp/auth_callback";
    const result = await connectAiApp({ name: "Claude", address, boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    mount();
    // One line says it: an app that did not finish has not signed in.
    await waitUntil(() => texts(".ai-app-line").join() === `claude.ai: ${AI_NOT_SIGNED_IN}`, "the line");
    expect(need(".ai-new-token").hidden).toBe(true);
    expect(need(".ai-disconnect").hidden).toBe(false);
    aiTokenShown(result.id);
    signIn();
    view?.refresh();
    await waitUntil(() => texts(".ai-app-line").join() === "Signed in from claude.ai. To sign in again, start in the AI app.", "the finished sign-in");
    expect(need(".ai-new-token").hidden).toBe(true);
    expect(select(A).value).toBe("read");
  });

  it("an app with an address scheme of its own does not look like a website (P3-REVIEW)", async () => {
    const result = await connectAiApp({ name: "claude.ai:", address: "claude.ai:/cb", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    await aiTokenShown(result.id);
    signIn();
    mount();
    await waitUntil(() => texts(".ai-app-line").includes("Signed in from an app on this device (claude.ai:). To sign in again, start in the AI app."), "the line");
  });

  it("a stored address that no browser opens does not break the card", async () => {
    const result = await connectAiApp({ name: "Odd", address: "https://xn--a/cb", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    aiTokenShown(result.id);
    signIn();
    mount();
    await waitUntil(() => texts(".ai-app-line").includes("Signed in from an app. To sign in again, start in the AI app."), "the line");
  });

  it("an app that cannot be read says from where it is, not that it signed in", async () => {
    const result = await connectAiApp({ name: "Claude", address: "https://claude.ai/api/mcp/auth_callback", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    server.fault = () => "down";
    mount();
    expect(texts(".ai-app-line")).toEqual(["claude.ai"]);
    await waitUntil(() => q(".ai-app .retry-button") !== null, "the error");
    expect(texts(".ai-app-line")[0]).toBe("claude.ai");
    expect(need(".ai-app").textContent).not.toContain("Signed in from");
  });

  it("Disconnect asks, closes every board and takes the app away", async () => {
    await connected();
    need(".ai-disconnect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog h2").textContent).toBe("Disconnect “Claude”?");
    expect(document.activeElement).toBe(need(".dialog .dialog-cancel"));
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => q(".ai-app") === null, "no app");
    expect([tokens(A), tokens(B), server.records.size]).toEqual([[], [], 0]);
    expect(need(".state-empty").textContent).toBe(AI_NONE);
    expect(document.activeElement).toBe(need(".ai-title"));
  });

  it("“End access” says that access has ended only when it has", async () => {
    await connected();
    server.fault = (r) => (r.startsWith("DELETE") ? "down" : undefined);
    need(".ai-disconnect").click();
    await confirm();
    await waitUntil(() => q(".ai-left") !== null, "the boards that are left");
    const said = (): string => q('[aria-live="polite"]')?.textContent ?? "";
    // One of the two stays open: the notice names it alone, and nothing says that it is over.
    breakOn(new RegExp(`^DELETE /(rooms/${B}|ai-connection)`), "rate_limited", 429);
    need(".ai-left-retry").click();
    await waitUntil(() => !(q(".ai-left p")?.textContent ?? "").includes("Alpha"), "one board less");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(need(".ai-left p").textContent).toContain("“Beta” may still be open");
    expect(said()).not.toContain("Access has ended.");
    expect(tokens(B)).toHaveLength(1);
    // The first request fails once more, the later ones work.
    let first = true;
    server.fault = (r) => (first && r === "GET /ai-connection" ? ((first = false), { status: 429, code: "rate_limited" }) : undefined);
    need(".ai-left-retry").click();
    await waitUntil(() => said() === "Access has ended.", "the end");
    expect([tokens(A), tokens(B)]).toEqual([[], []]);
  });

  it("“End access” says in the notice why it did not work", async () => {
    await connected();
    breakOn(/^DELETE/, "rate_limited", 429);
    need(".ai-disconnect").click();
    await confirm();
    await waitUntil(() => q(".ai-left") !== null, "the boards that are left");
    expect(need(".ai-left-problem").textContent).toBe("");
    need(".ai-left-retry").click();
    await waitUntil(() => need(".ai-left-problem").textContent === AI_NOT_ENDED, "the outcome");
    await waitUntil(() => need(".alert-region").textContent === AI_NOT_ENDED, "the same aloud");
    // A try that could not even start has a reason.
    const store = localStorage.getItem("kanished.ai.v1") ?? "";
    localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
    need(".ai-left-retry").click();
    await waitUntil(() => (q(".ai-left-problem")?.textContent ?? "").includes("newer version"), "the reason");
    localStorage.setItem("kanished.ai.v1", store);
    heal();
    need(".ai-left-retry").click();
    await waitUntil(() => q(".ai-left") === null, "nothing left");
  });

  it("the notice names two boards of one name as two, and its Try again says why it failed also when time went by (P3-FIX-10)", async () => {
    await updateRoom(B, { name: "Alpha", lastOpenedAt: Date.now() - 60_000 * 5 });
    await connected();
    breakOn(/^DELETE/, "rate_limited", 429);
    need(".ai-disconnect").click();
    await confirm();
    await waitUntil(() => q(".ai-left") !== null, "the boards that are left");
    const words = need(".ai-left p").textContent ?? "";
    expect(words).toContain(`id ${A})`);
    expect(words).toContain(`“Alpha” (Opened 5 min ago, id ${B})`);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
    need(".ai-left-retry").click();
    await waitUntil(() => need(".ai-left-problem").textContent === AI_NOT_ENDED, "the outcome");
  });

  it("where this browser has no link that can end the access, it does not offer it and says which link is needed (P3-REVIEW)", async () => {
    await connected();
    await updateRoom(B, { role: "view" });
    view?.close();
    document.body.replaceChildren();
    mount();
    await waitUntil(() => q(`.ai-row[data-room-id="${B}"]`) !== null, "the boards");
    // Taking the access away works for the app's list, but not for the token of the board.
    pick(B, "none");
    const names = (what: string): string => `${what} may still be open to an AI app that should not have access.`;
    await waitUntil(() => q(".ai-left p")?.textContent === `${names("“Beta”")} ${AI_END_THERE}`, "the notice");
    expect(AI_END_THERE).toContain("with its join link or owner link");
    expect(texts(".ai-left button")).toEqual(["I did that"]);
    // Beside a board that it can end, each is said for itself.
    breakOn(/^DELETE/, "rate_limited", 429);
    need(".ai-disconnect").click();
    await confirm();
    await waitUntil(() => q(".ai-left-retry") !== null, "the other board");
    expect(need(".ai-left p").textContent).toBe(`${names("“Alpha”")} ${AI_END_HERE} ${names("“Beta”")} ${AI_END_THERE}`);
    heal();
    need(".ai-left-retry").click();
    await waitUntil(() => q(".ai-left p")?.textContent === `${names("“Beta”")} ${AI_END_THERE}`, "one board less");
    expect(texts(".ai-left button")).toEqual(["I did that"]);
    // With the join link it ends by itself on the next visit.
    await updateRoom(B, { role: "edit" });
    view?.close();
    document.body.replaceChildren();
    mount();
    await waitUntil(() => tokens(B).length === 0, "the end");
  });

  it("a disconnect that is not finished offers only Try again", async () => {
    await connected();
    breakOn(/^DELETE \/ai-connection/);
    need(".ai-disconnect").click();
    await confirm();
    await waitUntil(() => texts(".ai-app-line").includes("Disconnecting is not finished yet."), "the line");
    expect(need(".ai-new-token").hidden).toBe(true);
    expect(q(".ai-row")).toBeNull();
    await waitUntil(() => !need<HTMLButtonElement>(".ai-disconnect").disabled, "the button");
    expect(need(".ai-disconnect").textContent).toBe("Try again");
    heal();
    need(".ai-disconnect").click();
    await waitUntil(() => q(".ai-app") === null, "no app");
    expect(listAiApps()).toEqual({ ok: true, apps: [] });
  });

  it("an app that the server does not know any more is said and can be removed", async () => {
    await connected();
    server.records.clear();
    view?.refresh();
    await waitUntil(() => texts(".ai-app-line").some((t) => t.includes("cannot manage this AI app any more")), "the line");
    expect(need(".ai-disconnect").textContent).toBe("Remove");
    need(".ai-disconnect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog").textContent).toContain(AI_REMOVE); // it may work on
    await confirm();
    await waitUntil(() => q(".ai-app") === null, "no app");
    expect(tokens(A)).toEqual([]);
  });

  it("Disconnect does not pretend when another browser manages the app now", async () => {
    const id = await connected();
    const x = fromB64u(readAiStore().ai[0]?.x[1] ?? "");
    const client = server.client().withSecret(await aiAuth(x));
    const { version, mine } = await client.getAiConnection();
    const listKey = await openListKey(await importKey(await aiOwnerKey(x)), id, "ai-owner-key", mine);
    const next = newSecret();
    await client.replaceAiSecret({
      ifVersion: version,
      newAuthHash: await hashSecret(await aiAuth(next)),
      mine: await sealListKey(await importKey(await aiOwnerKey(next)), id, "ai-owner-key", listKey),
    });
    need(".ai-disconnect").click(); // the page does not know it yet
    await confirm();
    await waitUntil(() => need(".ai-disconnect").textContent === "Remove", "what this browser can still do");
    expect(texts(".ai-app .state-error-inline, .ai-app-line").join()).toBe(messageFor("ai_gone")); // once
    expect([tokens(A).length, tokens(B).length, server.records.size]).toEqual([1, 1, 1]);
    need(".ai-disconnect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog").textContent).toContain(AI_REMOVE);
    await confirm();
    await waitUntil(() => q(".ai-app") === null, "no app");
    expect([tokens(A), tokens(B)]).toEqual([[], []]);
  });

  it("an app that another browser disconnected leaves the page", async () => {
    await connected();
    // A sync brings it from the person's list.
    changeAiStore((store) => (store.ai = store.ai.map((app) => ({ ...app, off: true as const }))));
    select(A).focus();
    pick(A, "read");
    await waitUntil(() => q(".ai-app") === null, "no app");
    expect(need(".state-empty").textContent).toBe(AI_NONE);
    expect(document.activeElement).toBe(need(".ai-title"));
  });

  it("without the server the app says why, and reads its boards when the connection is back", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    server.fault = () => "down";
    mount();
    await waitUntil(() => q(".ai-app .state-error-inline") !== null, "the message");
    expect(need(".ai-app .state-error-inline").textContent).toBe("Cannot reach the server. Check your connection.");
    expect(document.activeElement).toBe(document.body); // a part of the page does not take the focus
    heal();
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => q(".ai-row") !== null, "the boards");
  });

  it("says the same reason once in a card", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    server.fault = () => "down";
    mount();
    await waitUntil(() => q(".ai-app .retry-button") !== null, "the message");
    const once = ["Cannot reach the server. Check your connection."];
    // press presses a button and waits until its try has failed.
    const press = async (button: string): Promise<void> => {
      const before = server.requests.length;
      need(button).click();
      await confirm();
      await waitUntil(() => server.requests.length > before && !need<HTMLButtonElement>(button).disabled, "the end of the try");
    };
    // The card has said it before the buttons do.
    await press(".ai-new-token");
    expect(texts(".ai-app .state-error-inline")).toEqual(once);
    await press(".ai-disconnect");
    await waitUntil(() => q(".ai-app .retry-button") !== null, "the message");
    expect(texts(".ai-app .state-error-inline")).toEqual(once);
    // Disconnect says it first, and the card then finds the same.
    heal();
    need(".ai-app .retry-button").click();
    await waitUntil(() => q(".ai-row") !== null, "the boards");
    server.fault = () => "down";
    await press(".ai-disconnect");
    await waitUntil(() => q(".ai-app .retry-button") !== null, "the message");
    expect(texts(".ai-app .state-error-inline")).toEqual(once);
  });

  it("without an app here it says where the access of an app from another device ends", async () => {
    mount();
    expect(q(".ai-list-slot .hint")).toBeNull();
    view?.setListed(true);
    expect(need(".state-empty").textContent).toBe(AI_NONE);
    expect(need(".ai-list-slot .hint").textContent).toBe(AI_ELSEWHERE);
    view?.setListed(false);
    expect(q(".ai-list-slot .hint")).toBeNull();
  });

  it("a program that Kanished does not know gets no name of its own accord", () => {
    mount();
    choose("other");
    need(".ai-connect").click();
    expect(need<HTMLInputElement>(".ai-name").value).toBe("");
  });

  it("finishes what a closed tab left", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    const store = readAiStore();
    const id = store.ai[0]?.c ?? "";
    store.steps.push({ id: "s", do: "disconnect", c: id, at: Date.now() });
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    mount();
    await waitUntil(() => q(".ai-app") === null && q(".state-empty") !== null, "no app");
    expect(tokens(A)).toEqual([]);
  });
});

describe("on the API tokens page", () => {
  it("the other parts make room for a step, and leaving asks while the token is there or on its way", async () => {
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (server.client() as unknown as { fetchFn: typeof fetch }).fetchFn(url, init));
    const session = makeFakeSession(makeState(), "owner") as unknown as RoomSession;
    const root = document.createElement("div");
    document.body.append(root);
    const onBack = vi.fn();
    const api = { listTokens: async () => [] } as unknown as ApiClient;
    const page = renderTokensView(root, session, api, onBack);
    startForm();
    expect(need(".tokens-local").hidden).toBe(true);
    pick(A, "read");
    let go: () => void = () => {};
    server.before = (r) => (r === "POST /ai-connection" ? new Promise<void>((resolve) => (go = resolve)) : undefined);
    need(".ai-submit").click();
    await waitUntil(() => server.requests.includes("POST /ai-connection"), "the last request");
    expect(page.holdsToken()).toBe(true);
    page.leave();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog .dialog-body p").textContent).toBe(LEAVE_CREATING_AI_MESSAGE);
    need(".dialog .dialog-cancel").click();
    go();
    await waitUntil(() => q(".token-once") !== null, "the token");
    page.leave();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog .dialog-body p").textContent).toBe(LEAVE_MESSAGE);
    need(".dialog .dialog-cancel").click();
    await waitUntil(() => document.activeElement?.getAttribute("aria-label") === "Copy the token", "the Copy button");
    expect(onBack).not.toHaveBeenCalled();
    page.leave();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => onBack.mock.calls.length === 1, "back");
    expect(q(".token-once")).toBeNull();
    expect(page.holdsToken()).toBe(false);
    page();
    vi.unstubAllGlobals();
  });

  // openPage shows the whole page of board A; its own requests and those of the AI part go to the server.
  async function openPage(): Promise<{ close: () => void; checkTokens: ReturnType<typeof vi.fn> }> {
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (server.client() as unknown as { fetchFn: typeof fetch }).fetchFn(url, init));
    const link = parseLink(getRoom(A)?.link ?? "");
    const session = Object.assign(makeFakeSession(makeState(), "owner"), { link }) as unknown as RoomSession;
    const root = document.createElement("div");
    document.body.append(root);
    const close = renderTokensView(root, session, server.client().withSecret(link.secret), () => {});
    await waitUntil(() => q(".tokens-list-slot .state-loading") === null, "the token list");
    return { close, checkTokens: (session as unknown as { checkTokens: ReturnType<typeof vi.fn> }).checkTokens };
  }

  it("an app stands once on the page, above, and other tokens below; a change above reloads the list (P3-FIX-10)", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    server.requests.length = 0;
    const page = await openPage();
    await waitUntil(() => q(".ai-row") !== null, "the app");
    expect(q(".token-row")).toBeNull();
    expect(need(".tokens-list-slot").textContent).toBe("No other tokens.");
    const lists = (): number => server.requests.filter((r) => r === `GET /rooms/${A}/tokens`).length;
    const before = lists();
    pick(A, "read");
    await waitUntil(() => lists() > before && note(A) === "Saved", "the list read again");
    expect(page.checkTokens).toHaveBeenCalled();
    page.close();
    // The page is gone: another tab's change asks the server nothing any more.
    const after = server.requests.length;
    window.dispatchEvent(new StorageEvent("storage", { key: "kanished.ai.v1" }));
    window.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(server.requests).toHaveLength(after);
    vi.unstubAllGlobals();
  });

  it("a board that another browser added to the app is not listed twice either (P3-FIX-10)", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    const store = readAiStore();
    for (const id of Object.keys(store.known)) store.known[id] = [];
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    const page = await openPage();
    await waitUntil(() => q(".ai-row") !== null && q(".token-row") === null, "the app alone");
    page.close();
    vi.unstubAllGlobals();
  });

  it("a change that fails without a connection leaves the focus in its row", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    const page = await openPage();
    await waitUntil(() => q(".ai-row") !== null, "the boards");
    server.fault = () => "down";
    select(A).focus();
    pick(A, "read");
    await waitUntil(() => q(".tokens-list-slot .state-error") !== null, "the list that failed");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(select(A));
    // Its own Try again gives the focus to the next one.
    need(".tokens-list-slot .state-error button").click();
    await waitUntil(() => document.activeElement?.closest(".tokens-list-slot") !== null, "the focus in the list");
    page.close();
    vi.unstubAllGlobals();
  });

  it("an app that another device connected is not denied", async () => {
    await connected();
    view?.close();
    document.body.replaceChildren();
    localStorage.removeItem("kanished.ai.v1"); // this browser knows nothing of it
    const page = await openPage();
    await waitUntil(() => q(".token-row") !== null, "the list");
    expect(need(".ai-list-slot").textContent).toBe(AI_NONE + AI_ELSEWHERE);
    page.close();
    vi.unstubAllGlobals();
  });
});
