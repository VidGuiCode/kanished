import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFor } from "../api/messages";
import { parseAiToken } from "../crypto/ai";
import { b64u } from "../crypto/b64u";
import { formatLink } from "../crypto/link";
import { hashSecret, newSecret } from "../crypto/secrets";
import { aiTokenShown, connectAiApp, disconnectAiApp, listAiApps, removeAiBoard } from "../device/ai";
import { changeAiStore, readAiStore } from "../device/ai-store";
import { createCode, syncMyBoards } from "../device/my-boards";
import { removeRoom, listRooms, saveRoom, updateRoom } from "../device/rooms";
import { FakeLocks, FakeServer } from "../testutil/ai-server";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { AI_MIX_WARNING, AI_TRADE_OFF } from "./ai-boards";
import {
  CONSENT_AGAIN,
  CONSENT_ENDED,
  CONSENT_FULL,
  CONSENT_MAYBE_ENDED,
  CONSENT_NO_BOARDS,
  CONSENT_NOT_ENDED,
  CONSENT_NOT_OWNER,
  CONSENT_OPEN,
  CONSENT_OWN,
  consentOdd,
  consentTwin,
  CONSENT_UNKNOWN,
  renderConsent,
} from "./consent";

const A = "AAAAAAAAAAAAAAAAAAAAAA";
const B = "AQIDBAUGBwgJCgsMDQ4PEA";
const C = "EBESExQVFhcYGRobHB0eHw";
const NAMES: Record<string, string> = { [A]: "Alpha", [B]: "Beta", [C]: "Gamma" };
const QUERY = "client_id=kc1_x&state=s";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const STRANGER = "https://claude.ai.evil.example/cb";
const CONSENT = "POST /oauth/consent";

let server: FakeServer;
let root: HTMLElement;
const left: string[] = []; // where the page sent the browser
const paths: string[] = [];

async function addBoard(roomId: string, role: "edit" | "owner" = "owner"): Promise<void> {
  const secrets = { owner: newSecret(), edit: newSecret(), view: newSecret() };
  await server.addRoom(roomId, secrets);
  saveRoom({
    roomId, host: location.origin, role, name: NAMES[roomId] ?? "Board", memberId: "BBBBBBBBBBB", memberName: "Ana",
    link: formatLink({ host: location.origin, roomId, key: new Uint8Array(32).fill(7), secret: secrets[role] }),
    joined: true, ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 1,
  });
}

function mount(redirectUri = CLAUDE, more: { clientName?: string; redirectTo?: string } = { clientName: "Claude" }): void {
  server.signIns.set(QUERY, { redirectUri, ...more });
  root = document.createElement("div");
  document.body.replaceChildren(root);
  renderConsent(root, { navigate: (path) => paths.push(path), query: QUERY, leave: (url) => left.push(url), api: server.client() });
}

const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const need = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = q<T>(sel);
  if (el === null) throw new Error(`missing ${sel}`);
  return el;
};
const text = (): string => root.textContent ?? "";
const title = (): string => q("h2")?.textContent ?? "";
const said = (): string => q(".alert-region")?.textContent ?? ""; // to a screen reader
const shows = (what: string): Promise<void> => waitUntil(() => text().includes(what), what);
const buttons = (): string[] => [...root.querySelectorAll("button")].map((b) => b.textContent ?? "");
const button = (label: string): HTMLButtonElement => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent === label);
  if (b === undefined) throw new Error(`no button ${label}`);
  return b;
};
const pick = (roomId: string, value: string): void => {
  const select = need<HTMLSelectElement>(`.ai-row[data-room-id="${roomId}"] select`);
  select.value = value;
  select.dispatchEvent(new Event("change"));
};
const count = (request: string): number => server.requests.filter((r) => r === request).length;
// holdConsent keeps the consent on its way until the returned function is called.
const holdConsent = (): { waits: () => boolean; go: () => void } => {
  let go: (() => void) | undefined;
  server.before = (r) => (r === CONSENT ? new Promise<void>((resolve) => (go = resolve)) : undefined);
  return { waits: () => go !== undefined, go: () => go?.() };
};
const tokens = (roomId: string) => server.rooms.get(roomId)?.tokens ?? [];
const rights = (roomId: string): string[] => tokens(roomId).map((t) => t.rights);
// everywhere is all a page keeps.
const everywhere = (): string =>
  [new XMLSerializer().serializeToString(document), JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, JSON.stringify(history.state), document.title]
    .join("\n");

// connected makes a connection of the app before the page is opened, as an earlier sign-in did.
async function connected(boards: Record<string, "read" | "edit">, address = CLAUDE, shown = true): Promise<{ id: string; token: string }> {
  const result = await connectAiApp({ name: "Claude", address, boards: Object.entries(boards).map(([roomId, access]) => ({ roomId, access })) }, server.client());
  if (!result.ok) throw new Error(result.code);
  if (shown) aiTokenShown(result.id);
  return result;
}

beforeEach(async () => {
  left.length = paths.length = 0;
  server = new FakeServer();
  await addBoard(A);
  await addBoard(B);
});

afterEach(() => {
  closeAllDialogs();
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("who asks", () => {
  it("shows the address in full, what the app calls itself, the trade-off and the boards", async () => {
    mount();
    expect(text()).toContain("Loading");
    await shows("Choose boards");
    expect(title()).toBe("Connect this AI app?");
    expect(document.activeElement).toBe(need("h2"));
    expect(need(".consent-at").textContent).toBe("claude.ai");
    expect(need(".consent-name").textContent).toBe("calls itself “Claude”");
    expect(need(".consent-name bdi").textContent).toBe("Claude");
    expect(text()).toContain(AI_TRADE_OFF);
    expect(text()).toContain(CONSENT_OWN);
    expect(text()).not.toContain(CONSENT_UNKNOWN);
    expect(text()).not.toContain("on this device");
    for (const id of [A, B]) expect(need<HTMLSelectElement>(`.ai-row[data-room-id="${id}"] select`).value).toBe("none");
    expect(buttons()).toEqual(["Connect", "Cancel"]);
    expect(server.requests).toEqual(["GET /oauth/authorize/info"]); // nothing is made or read before a decision
    expect(left).toEqual([]);
  });

  it("warns about an address it does not know, and takes tricks out of the name", async () => {
    mount(STRANGER, { clientName: `\u202e${"x".repeat(60)}<b>` });
    await shows(CONSENT_UNKNOWN);
    expect(need(".consent-at").textContent).toBe("claude.ai.evil.example");
    expect(need("bdi").textContent).toBe("x".repeat(40));
    expect(q("b")).toBeNull();
  });

  it.each(["", "\u200b\u202e"])("an app without a name (%j) has no line for it", async (clientName) => {
    mount(CLAUDE, { clientName });
    await shows("Choose boards");
    expect(q(".consent-name")).toBeNull();
  });

  it("a program on this device is named as one", async () => {
    mount("http://localhost:33418/cb", { clientName: "Claude Code" });
    await shows("It is a program on this device.");
    expect(need(".consent-at").textContent).toBe("localhost:33418");
    expect(text()).not.toContain(CONSENT_UNKNOWN);
  });
});

describe("what looks the same and is not (P3-FIX-10)", () => {
  // minute sets the time of this computer: 25 December 2026, 14:05 and so on.
  const minute = (n: number): void => void vi.setSystemTime(new Date(2026, 11, 25, 14, n));

  it("an unknown address on a known website stands there whole, with what is unknown, and its app never gets the plain name", async () => {
    const odd = "https://claude.ai/some/page?next=x";
    mount(odd);
    await shows(consentOdd("claude.ai"));
    expect(text()).not.toContain(CONSENT_UNKNOWN);
    expect(need(".consent-at").textContent).toBe(odd);
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog h2").textContent).toBe(`Connect ${odd}?`);
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(readAiStore().ai.map((a) => a.n)).toEqual(["Unknown app on claude.ai"]);
  });

  it("two earlier connections of the app stand with the time of connecting, and the next one gets a name of its own", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    minute(5);
    await connected({ [A]: "read" });
    minute(6);
    await connected({ [B]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    expect([...document.querySelectorAll(".code-row .hint")].map((e) => e.textContent).sort()).toEqual([
      "Connected: 25 Dec 2026, 14:05 · Not used yet", "Connected: 25 Dec 2026, 14:06 · Not used yet",
    ]);
    // Each has the name that the boards and the API tokens page show, also for a screen reader on its button.
    changeAiStore((s) => void s.ai.forEach((a, i) => (a.n = `Claude ${i + 1}`)));
    mount();
    await waitUntil(() => document.querySelectorAll(".code-row").length === 2, "both again");
    expect([...document.querySelectorAll(".code-row button")].map((b) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.firstChild?.textContent).sort()).toEqual(["Claude 1", "Claude 2"]);
    button("Choose boards").click();
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(readAiStore().ai.map((a) => a.n).sort()).toEqual(["Claude", "Claude 1", "Claude 2"]);
  });

  it("a local program hears that an app of its name is on the list already, and is never offered that connection", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    minute(5);
    const local = "http://localhost:1/cb";
    await connected({ [A]: "read" }, local);
    mount("http://localhost:2/cb", { clientName: "Claude" });
    await shows(consentTwin("Claude", "25 Dec 2026, 14:05"));
    expect(q(".code-row")).toBeNull();
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => left.length > 0, "the way back");
    // The second one counts too, when the first one has ended.
    await disconnectAiApp(readAiStore().ai.find((a) => a.n === "Claude")?.c ?? "", server.client());
    mount("http://localhost:3/cb", { clientName: "Claude" });
    await shows(consentTwin("Claude 2", "25 Dec 2026, 14:05"));
    // Nobody finished that sign-in, so the sentence says no more than what the API tokens page shows.
    expect(text()).toContain("is on your list of connected apps already");
    expect(text()).not.toContain("is connected already");
    mount("http://localhost:3/cb", { clientName: "Codex" });
    await shows("Choose boards");
    expect(q(".consent-twin")).toBeNull();
    // One whose disconnecting is not finished is no app to end once more.
    server.fault = (r) => (r === "DELETE /ai-connection" ? { status: 500, code: "internal" } : undefined);
    await disconnectAiApp(readAiStore().ai.find((a) => a.n === "Claude 2")?.c ?? "", server.client());
    expect(listAiApps()).toMatchObject({ apps: [{ name: "Claude 2", ending: true }] });
    mount("http://localhost:3/cb", { clientName: "Claude" });
    await shows("Choose boards");
    expect(q(".consent-twin")).toBeNull();
  });

  it("boards of the same name are told apart in the form and in an earlier connection", async () => {
    await updateRoom(B, { name: "Alpha" });
    await connected({ [A]: "read", [B]: "edit" });
    mount();
    await shows(CONSENT_AGAIN);
    const marks = (sel: string): (string | null)[] => [...document.querySelectorAll(`${sel} .ai-row-mark`)].map((e) => e.textContent);
    expect(marks(".consent-boards")).toEqual([expect.stringContaining(`id ${A}`), expect.stringContaining(`id ${B}`)]);
    button("Choose boards").click();
    expect(marks(".ai-form").sort()).toEqual([expect.stringContaining(`id ${A}`), expect.stringContaining(`id ${B}`)]);
  });
});

describe("a request that leads nowhere", () => {
  it("a bad link shows the server's reason and sends nobody anywhere", async () => {
    mount();
    server.signIns.clear();
    await shows("This sign-in link does not work");
    expect(text()).toContain("Unknown app.");
    expect(buttons()).toEqual(["Back to start"]);
    button("Back to start").click();
    expect(paths).toEqual(["/"]);
    expect(left).toEqual([]);
  });

  it("without the server it offers Try again, and that works", async () => {
    server.fault = () => "down";
    mount();
    await shows("The sign-in could not start");
    expect(text()).toContain(messageFor("network"));
    server.fault = () => ({ status: 429, code: "rate_limited", message: "Too many requests." });
    button("Try again").click();
    await shows("Too many requests.");
    server.fault = () => ({ status: 502, code: "bad", message: "<html>" });
    button("Try again").click();
    await waitUntil(() => title() === "The sign-in could not start" && !text().includes("Too many"), "the next failure");
    expect(text()).not.toContain("<html>");
    server.fault = () => undefined;
    button("Try again").click();
    await shows("Choose boards");
  });

  it.each(["https://xn--a/cb", "com.example.app://[x/cb"])("an address that a browser refuses (%s) is said, not thrown", async (address) => {
    mount(address);
    await shows("This browser cannot open the address of the AI app.");
    expect(title()).toBe("This sign-in link does not work");
    expect(left).toEqual([]);
  });

  it("an error for an app that Kanished knows goes to the app at once", async () => {
    mount(CLAUDE, { redirectTo: `${CLAUDE}?error=invalid_request` });
    await waitUntil(() => left.length > 0, "the way back");
    expect(left).toEqual([`${CLAUDE}?error=invalid_request`]);
  });

  it("an error for a program on this device goes there only when the person presses the button (P3-REVIEW)", async () => {
    const local = "http://127.0.0.1:33418/cb";
    mount(local, { redirectTo: `${local}?error=invalid_request` });
    await shows("The AI app sent something wrong.");
    expect(left).toEqual([]);
    button("Back to 127.0.0.1:33418").click();
    expect(left).toEqual([`${local}?error=invalid_request`]);
  });

  it("an error for an unknown app goes there only when the person presses the button", async () => {
    mount(STRANGER, { redirectTo: `${STRANGER}?error=invalid_request` });
    await shows("The AI app sent something wrong.");
    expect(left).toEqual([]);
    button("Back to claude.ai.evil.example").click();
    expect(left).toEqual([`${STRANGER}?error=invalid_request`]);
  });
});

describe("without a board to give", () => {
  it.each([
    ["a browser without boards", () => [A, B].forEach(removeRoom), "This browser does not know your boards", CONSENT_NO_BOARDS],
    ["a person who owns none", () => listRooms().forEach((r) => saveRoom({ ...r, role: "edit" })), "You own no board here", CONSENT_NOT_OWNER],
  ] as const)("%s gets the reason, a way on, and Cancel", async (_, change, head, reason) => {
    change();
    mount();
    await shows(reason);
    expect(title()).toBe(head);
    expect(text()).toContain(CONSENT_OPEN);
    button("Open my boards here").click();
    expect(paths).toEqual(["/my-boards"]);
    button("Cancel").click();
    await shows("Nothing was connected");
    expect(left).toEqual([`${CLAUDE}?error=access_denied`]);
  });

  it("boards that only the person's list has are fetched first", async () => {
    expect((await createCode(server.client())).ok).toBe(true);
    removeRoom(A);
    mount();
    await shows("Choose boards");
    expect(count("GET /my-boards")).toBe(1);
  });

  it("a list that does not answer keeps nobody waiting", async () => {
    expect((await createCode(server.client())).ok).toBe(true);
    let go: (() => void) | undefined;
    server.before = (r) => (r === "GET /my-boards" ? new Promise<void>((resolve) => (go = resolve)) : undefined);
    const timers = vi.spyOn(globalThis, "setTimeout");
    mount();
    await waitUntil(() => go !== undefined, "the sync");
    const wait = timers.mock.calls.find((c) => c[1] === 3000);
    expect(q(".ai-form")).toBeNull();
    (wait?.[0] as () => void)();
    await shows("Choose boards");
    go?.(); // the next test needs the lock of the list
  });
});

describe("Connect", () => {
  it("makes the connection, sends the consent and goes back; the token stays nowhere", async () => {
    mount();
    await shows("Choose boards");
    button("Connect").click();
    expect(text()).toContain(messageFor("ai_no_board"));
    pick(A, "edit");
    pick(B, "read");
    expect(text()).toContain(AI_MIX_WARNING);
    const consent = holdConsent();
    button("Connect").click();
    await waitUntil(consent.waits, "the consent");
    expect([...root.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Connecting…", true], ["Cancel", true]]);
    consent.go();
    await waitUntil(() => left.length > 0, "the way back");
    expect(left).toEqual([`${CLAUDE}?code=C1`]);
    expect([rights(A), rights(B)]).toEqual([["edit"], ["read"]]);
    expect(title()).toBe("Connected");
    // Nobody is told to close a page that the browser is still leaving.
    expect(text()).toContain("Going back to claude.ai…");
    expect(text()).not.toContain("close this page");
    const [app] = readAiStore().ai;
    expect(app).toMatchObject({ n: "Claude", u: CLAUDE });
    expect(readAiStore().steps).toEqual([]); // the token counts as shown
    const token = server.codes[0] ?? "";
    const kept = everywhere();
    for (const secret of [token, b64u(parseAiToken(token)), "code=C1"]) expect(kept).not.toContain(secret);
    // Whoever is not taken away by the browser still finds the way.
    button("Back to claude.ai").click();
    expect(left).toHaveLength(2);
    expect(server.sent.filter((s) => s.includes(token))).toHaveLength(1);
  });

  it("leaves only when it is stored that the app got its token, also when another tab writes (P3-REVIEW)", async () => {
    const isNoted = (): boolean => readAiStore().steps.length === 0;
    mount();
    await shows("Choose boards");
    pick(A, "read");
    const consent = holdConsent();
    button("Connect").click();
    await waitUntil(consent.waits, "the consent");
    const locks = new FakeLocks();
    void locks.request("kanished.storage", { signal: new AbortController().signal }, () => new Promise(() => {}));
    const request = vi.spyOn(locks, "request");
    vi.stubGlobal("navigator", { locks });
    consent.go();
    await waitUntil(() => request.mock.calls.length > 0, "the write");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([left, isNoted()]).toEqual([[], false]);
    locks.closeTab();
    await waitUntil(() => left.length > 0, "the way back");
    expect(isNoted()).toBe(true);
  });

  it("an app with an address of its own opens beside the page, which can then be closed", async () => {
    mount("com.example.app:/cb");
    await shows("Choose boards");
    expect(need(".consent-at").textContent).toBe("an app on this device (com.example.app:)");
    expect(text()).toContain(CONSENT_UNKNOWN);
    expect(text()).not.toContain("It is a program on this device."); // the line above says it
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(text()).toContain("Go back to the AI app. You can close this page.");
    expect(buttons()).toContain("Back to com.example.app:");
    expect(readAiStore().ai[0]?.n).toBe("com.example.app:");
  });

  it("the name of an unknown app shows its domain, also when its host is long (P3-REVIEW)", async () => {
    mount("https://chatgpt-connector-by-openai-official-app.evil.example/cb", { clientName: "ChatGPT" });
    await shows("Choose boards");
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(readAiStore().ai[0]?.n).toBe("…tor-by-openai-official-app.evil.example");
  });

  it("an unknown app gets nothing before a second question, and is saved under its address", async () => {
    mount(STRANGER);
    await shows("Choose boards");
    pick(A, "read");
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    expect(need(".dialog").textContent).toContain("Connect claude.ai.evil.example?");
    need(".dialog .dialog-cancel").click();
    await waitUntil(() => q(".dialog") === null, "the page");
    expect(server.requests).toEqual(["GET /oauth/authorize/info"]);
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(left).toEqual([`${STRANGER}?code=C1`]);
    expect(readAiStore().ai[0]).toMatchObject({ n: "claude.ai.evil.example", u: STRANGER });
  });

  it("a consent that fails twice and then works makes one connection with one token", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (r === CONSENT ? "down" : undefined);
    button("Connect").click();
    await waitUntil(() => buttons()[0] === "Try again", "the first failure");
    expect(text()).toContain(messageFor("network"));
    expect(need<HTMLFieldSetElement>("fieldset").disabled).toBe(true); // the boards are open already
    server.fault = (r) => (r === CONSENT ? { status: 503, code: "storage_unavailable" } : undefined);
    button("Try again").click();
    await waitUntil(() => text().includes(messageFor("storage_unavailable")) && buttons()[0] === "Try again", "the second failure");
    server.fault = () => undefined;
    button("Try again").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(count("POST /ai-connection")).toBe(1);
    expect(count("POST /ai-connection/token")).toBe(0);
    expect(tokens(A)).toHaveLength(1);
    expect(count(CONSENT)).toBe(3);
    expect(server.codes).toHaveLength(1);
  });

  it("an answer that got lost, and too many requests, are tried again too", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (r === CONSENT ? "lost" : undefined);
    button("Connect").click();
    await waitUntil(() => buttons()[0] === "Try again", "the lost answer");
    server.fault = (r) => (r === CONSENT ? { status: 429, code: "rate_limited", message: "Wait a minute." } : undefined);
    button("Try again").click();
    await shows("Wait a minute.");
    server.fault = () => undefined;
    button("Try again").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(left).toEqual([`${CLAUDE}?code=C2`]);
    expect(count("POST /ai-connection")).toBe(1);
  });

  it("a refusal that stays takes the connection back and says why", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (r === CONSENT ? { status: 400, code: "bad_request", message: "The link is not complete." } : undefined);
    button("Connect").click();
    await shows("This sign-in link does not work");
    expect(text()).toContain("The link is not complete.");
    expect(server.records.size).toBe(0);
    expect(tokens(A)).toEqual([]);
    expect(listAiApps()).toEqual({ ok: true, apps: [] });
    expect(left).toEqual([]);
  });

  it("a board that could not be closed again after a failure is named", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (/^(DELETE \/rooms|POST \/ai-connection$)/.test(r) ? { status: 500, code: "internal" } : undefined);
    button("Connect").click();
    await shows(`${messageFor("internal")} “Alpha”: ${CONSENT_NOT_ENDED}`);
    // Cancel does not forget it.
    server.fault = () => undefined;
    button("Cancel").click();
    await shows("The sign-in was cancelled");
    expect(text()).toContain(CONSENT_NOT_ENDED);
    expect(left).toEqual([]);
  });

  it("too many apps: the message says where to disconnect one", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    const store = readAiStore();
    for (let i = 0; i < 20; i++) store.ai.push({ c: b64u(new Uint8Array(16).fill(i + 40)), x: [1, b64u(new Uint8Array(32).fill(i + 1))], n: "x", u: "", at: 1 });
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    button("Connect").click();
    await shows(CONSENT_FULL);
    expect(text()).toContain(messageFor("ai_full"));
    expect(buttons()[0]).toBe("Connect");
  });

  it("with a personal code the person's list has the new app before the page is left", async () => {
    expect((await createCode(server.client())).ok).toBe(true);
    mount();
    await shows("Choose boards");
    pick(A, "read");
    const order: string[] = [];
    server.before = (r) => {
      if (r === CONSENT) order.push(`${CONSENT} after ${count("PUT /my-boards")}`);
    };
    button("Connect").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(order).toEqual([`${CONSENT} after 1`]);
    // Another browser with the same list knows the app and where it came from.
    localStorage.removeItem("kanished.ai.v1");
    expect((await syncMyBoards(server.client())).ok).toBe(true);
    expect(readAiStore().ai).toMatchObject([{ n: "Claude", u: CLAUDE }]);
  });

  it("someone who left the page meanwhile is not sent anywhere, and the app reads as unfinished", async () => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    let go = (): void => undefined;
    server.before = (r) => (r === "POST /ai-connection" ? new Promise<void>((resolve) => (go = resolve)) : undefined);
    button("Connect").click();
    await waitUntil(() => count("POST /ai-connection") === 1, "the last request");
    root.replaceChildren();
    go();
    await waitUntil(() => server.records.size === 1, "the connection");
    await new Promise((r) => setTimeout(r, 20));
    expect(count(CONSENT)).toBe(0);
    expect(left).toEqual([]);
    expect(readAiStore().steps).toHaveLength(1);
  });
});

describe("Cancel", () => {
  it("tells the app, and leaves by itself only to an address that Kanished knows", async () => {
    mount();
    await shows("Choose boards");
    button("Cancel").click();
    await shows("Nothing was connected");
    expect(left).toEqual([`${CLAUDE}?error=access_denied`]);
    left.length = 0;
    mount(STRANGER);
    await shows("Choose boards");
    button("Cancel").click();
    await shows("Nothing was connected");
    expect(text()).toContain("You can close this page.");
    expect(left).toEqual([]);
    button("Back to claude.ai.evil.example").click();
    expect(left).toEqual([`${STRANGER}?error=access_denied`]);
    expect(server.sent.join()).not.toContain("kan_ai_");
  });

  it("without the server it still says that nothing was connected, and Try again tells the app", async () => {
    mount();
    await shows("Choose boards");
    server.fault = () => "down";
    button("Cancel").click();
    await shows("Nothing was connected");
    const why = `The AI app does not know it yet. ${messageFor("network")}`;
    expect(text()).toContain(why);
    await waitUntil(() => said() === why, "the announcement");
    expect(buttons()).toEqual(["Try again"]);
    expect(left).toEqual([]);
    server.fault = () => ({ status: 429, code: "rate_limited", message: "Wait a minute." });
    button("Try again").click();
    await shows("Wait a minute.");
    server.fault = () => undefined;
    button("Try again").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(left).toEqual([`${CLAUDE}?error=access_denied`]);
    expect(buttons()).toEqual(["Back to claude.ai"]);
  });

  it("a refusal that stays is not tried again", async () => {
    mount();
    await shows("Choose boards");
    server.signIns.clear();
    button("Cancel").click();
    await shows("Nothing was connected");
    expect(buttons()).toEqual([]);
  });

  async function failedConsent(redirectUri = CLAUDE): Promise<void> {
    mount(redirectUri);
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (r === CONSENT ? "down" : undefined);
    button("Connect").click();
    await waitUntil(() => buttons()[0] === "Try again", "the failure");
    server.fault = () => undefined;
  }

  it("after a consent that failed it disconnects the app again", async () => {
    await failedConsent();
    expect(server.records.size).toBe(1);
    button("Cancel").click();
    await shows("Nothing was connected");
    expect(server.records.size).toBe(0);
    expect(tokens(A)).toEqual([]);
    expect(left).toEqual([`${CLAUDE}?error=access_denied`]);
  });

  it("when that does not work, it says so and does not leave", async () => {
    await failedConsent();
    server.fault = (r) => (r === CONSENT ? undefined : "down");
    button("Cancel").click();
    await shows("The sign-in was cancelled");
    expect(text()).toContain(CONSENT_NOT_ENDED);
    expect(left).toEqual([]);
    button("Back to claude.ai").click();
    expect(left).toEqual([`${CLAUDE}?error=access_denied`]);
  });

  it("Try again after a lost connection still says what could not be ended", async () => {
    await failedConsent();
    server.fault = () => "down";
    button("Cancel").click();
    await shows("The AI app does not know it yet.");
    server.fault = () => undefined;
    button("Try again").click();
    await waitUntil(() => buttons().includes("Back to claude.ai"), "the answer");
    expect(title()).toBe("The sign-in was cancelled");
    expect(text()).toContain(CONSENT_NOT_ENDED);
    expect(left).toEqual([]);
  });

  it("a board that another app could not be closed on says nothing about this one", async () => {
    const other = await connected({ [A]: "read" }, "");
    server.fault = (r) => (r.startsWith(`DELETE /rooms/${A}/tokens`) ? { status: 500, code: "internal" } : undefined);
    expect((await disconnectAiApp(other.id, server.client())).left).toHaveLength(1);
    server.fault = (r) => (r.startsWith("POST /rooms/") ? { status: 429, code: "rate_limited", message: "Wait a minute." } : undefined);
    mount();
    await shows("Choose boards");
    pick(B, "read");
    button("Connect").click();
    await shows("Wait a minute.");
    expect(text()).not.toContain(CONSENT_NOT_ENDED);
    server.fault = (r) => (r === CONSENT ? "down" : undefined);
    button("Try again").click();
    await shows(messageFor("network"));
    server.fault = () => undefined;
    button("Cancel").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(title()).toBe("Nothing was connected");
    expect(tokens(B)).toEqual([]);
  });

  it("an app that the person disconnected in another tab has ended", async () => {
    await failedConsent();
    const [app] = readAiStore().ai;
    expect(await disconnectAiApp(app?.c ?? "", server.client())).toMatchObject({ ok: true, left: [] });
    button("Cancel").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(title()).toBe("Nothing was connected");
  });

  it("with a personal code the person's list knows that the app has ended before the page is left", async () => {
    expect((await createCode(server.client())).ok).toBe(true);
    await failedConsent();
    const order: string[] = [];
    server.before = (r) => {
      if (r === CONSENT) order.push(`${CONSENT} after ${count("PUT /my-boards")}`);
    };
    const known = count("PUT /my-boards");
    button("Cancel").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(order).toEqual([`${CONSENT} after ${known + 1}`]);
    localStorage.removeItem("kanished.ai.v1");
    expect((await syncMyBoards(server.client())).ok).toBe(true);
    expect(listAiApps()).toEqual({ ok: true, apps: [] });
  });

  it("an unknown app is asked about once: Try again after a failed consent sends only the consent", async () => {
    mount(STRANGER);
    await shows("Choose boards");
    pick(A, "read");
    server.fault = (r) => (r === CONSENT ? "down" : undefined);
    button("Connect").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => buttons()[0] === "Try again", "the failure");
    server.fault = () => undefined;
    button("Try again").click();
    await waitUntil(() => left.length > 0 || q(".dialog") !== null, "the way back");
    expect(q(".dialog")).toBeNull();
    expect(left).toEqual([`${STRANGER}?code=C1`]);
    expect(count("POST /ai-connection")).toBe(1);
  });

  it.each(["Connect", "Cancel"])("someone who left the page while the answer to %s was on its way is not sent anywhere", async (what) => {
    mount();
    await shows("Choose boards");
    pick(A, "read");
    const consent = holdConsent();
    button(what).click();
    await waitUntil(consent.waits, "the consent");
    root.replaceChildren();
    consent.go();
    await new Promise((r) => setTimeout(r, 20));
    expect(count(CONSENT)).toBe(1);
    expect(left).toEqual([]);
  });
});

describe("the same boards again", () => {
  it("one press gives the app a new token for the boards it has, and makes no second connection", async () => {
    const { token } = await connected({ [A]: "edit", [B]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    expect(text()).toContain(CONSENT_OWN);
    expect(need(".consent-boards").textContent).toBe("Alpha Read and editBeta Read");
    expect(text()).toContain("Not used yet");
    expect(button("Use these boards").getAttribute("aria-describedby")).toBe(need(".token-row-main").id);
    expect(buttons()).toEqual(["Use these boards", "Choose boards", "Cancel"]);
    const consent = holdConsent();
    button("Use these boards").click();
    await waitUntil(consent.waits, "the consent");
    expect([...root.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Connecting…", true], ["Choose boards", true], ["Cancel", true]]);
    await waitUntil(() => q("[aria-live]")?.textContent === "Connecting…", "the words for a screen reader");
    consent.go();
    await waitUntil(() => left.length > 0, "the way back");
    expect(title()).toBe("Connected");
    expect(server.records.size).toBe(1);
    expect(count("POST /ai-connection/token")).toBe(1);
    expect(server.codes[0]).not.toBe(token);
    expect(tokens(A)).toHaveLength(1);
    expect(readAiStore().steps).toEqual([]);
  });

  it("a consent that fails is tried again alone; Cancel then says that the earlier sign-in has ended", async () => {
    await connected({ [A]: "read" });
    await connected({ [B]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    server.fault = (r) => (r === CONSENT ? "down" : undefined);
    button("Use these boards").click();
    await shows(`${messageFor("network")} ${CONSENT_ENDED} Finish this one.`);
    // It stands in the row that was pressed: the list can be longer than the screen.
    expect(button("Try again").nextElementSibling).toBe(need(".field-error"));
    // The other connection and other boards would leave this one without its app.
    expect([...root.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([
      ["Try again", false], ["Use these boards", true], ["Choose boards", true], ["Cancel", false],
    ]);
    button("Try again").click();
    await waitUntil(() => count(CONSENT) === 2 && buttons()[0] === "Try again", "the second failure");
    expect(count("POST /ai-connection/token")).toBe(1);
    server.fault = () => undefined;
    button("Cancel").click();
    await shows("The sign-in was cancelled");
    expect(text()).toContain(CONSENT_ENDED);
    expect(server.records.size).toBe(2); // the app stays, with its boards
    expect(left).toEqual([]);
  });

  it("the newest connection comes first, and each button is about its own boards", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const older = await connected({ [A]: "read" });
    now.mockReturnValue(2_000_000);
    const newer = await connected({ [B]: "edit" });
    now.mockRestore();
    mount();
    await shows(CONSENT_AGAIN);
    expect([...root.querySelectorAll(".consent-boards")].map((e) => e.textContent)).toEqual(["Beta Read and edit", "Alpha Read"]);
    const hash = async (token: string): Promise<string> => hashSecret(parseAiToken(token));
    [...root.querySelectorAll("button")].filter((b) => b.textContent === "Use these boards")[1]?.click();
    await waitUntil(() => left.length > 0, "the way back");
    const hashes = [...server.records.values()].map((r) => r.tokenHash);
    expect(hashes).toContain(await hash(newer.token));
    expect(hashes).toContain(await hash(server.codes[0] ?? ""));
    expect(hashes).not.toContain(await hash(older.token));
  });

  it("a board that cannot be checked stands there as not known", async () => {
    await connected({ [A]: "read", [B]: "read" });
    server.fault = (r) => (r === `GET /rooms/${B}/tokens` ? { status: 500, code: "internal" } : undefined);
    mount();
    await shows(CONSENT_AGAIN);
    expect(need(".consent-boards").textContent).toBe("Alpha ReadBeta Not known");
  });

  it("a new token whose answer got lost: the page says that the earlier sign-in may have ended, also after Cancel", async () => {
    await connected({ [A]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    let lost = false;
    server.fault = (r) => {
      if (lost) return "down";
      lost = r === "POST /ai-connection/token";
      return lost ? "lost" : undefined;
    };
    button("Use these boards").click();
    await waitUntil(() => buttons()[0] === "Try again", "the failure");
    expect(text()).toContain(CONSENT_MAYBE_ENDED);
    server.fault = () => undefined;
    button("Cancel").click();
    await shows("The sign-in was cancelled");
    expect(text()).toContain(CONSENT_MAYBE_ENDED);
    expect(left).toEqual([]);
    expect(buttons()).toEqual(["Back to claude.ai"]);
  });

  it("a new token that cannot be made leaves everything open to choose", async () => {
    await connected({ [A]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    server.fault = (r) => (r === "POST /ai-connection/token" ? { status: 500, code: "internal" } : undefined);
    button("Use these boards").click();
    await waitUntil(() => buttons()[0] === "Try again", "the failure");
    expect(text()).not.toContain(CONSENT_ENDED);
    expect([...root.querySelectorAll("button")].map((b) => b.disabled)).toEqual([false, false, false]);
    button("Choose boards").click();
    expect(need(".token-form-title").textContent).toBe("Choose boards");
  });

  it("a connection that ended meanwhile leads to the choice, with the reason", async () => {
    await connected({ [A]: "read" });
    mount();
    await shows(CONSENT_AGAIN);
    server.records.clear();
    button("Use these boards").click();
    await waitUntil(() => q(".ai-form") !== null, "the choice");
    expect(need(".ai-form .field-error").textContent).toBe(messageFor("ai_gone"));
    await waitUntil(() => said() === messageFor("ai_gone"), "the announcement");
  });

  it("an unknown app is asked about here too", async () => {
    await connected({ [A]: "read" }, STRANGER);
    mount(STRANGER);
    await shows(CONSENT_AGAIN);
    button("Use these boards").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-cancel").click();
    await waitUntil(() => q(".dialog") === null, "the page");
    expect(count("POST /ai-connection/token")).toBe(0);
    button("Use these boards").click();
    await waitUntil(() => q(".dialog") !== null, "the question");
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => left.length > 0, "the way back");
    expect(server.codes).toHaveLength(1);
  });

  it("a local program, another address, a token made by hand, an app without boards and an ended one are not offered", async () => {
    const choice = async (address: string): Promise<void> => {
      mount(address);
      await shows("Choose boards");
      expect(q(".ai-form")).not.toBeNull();
      expect(text()).not.toContain(CONSENT_AGAIN);
    };
    const local = "http://localhost:33418/cb";
    await connected({ [A]: "read" }, local);
    await choice(local);
    // Any program can take the scheme of another one too.
    await connected({ [A]: "read" }, "com.example.app:/cb");
    await choice("com.example.app:/cb");
    await connected({ [A]: "read" }, "");
    await choice(CLAUDE);
    const { id } = await connected({ [A]: "read" });
    await choice(STRANGER);
    expect((await removeAiBoard(id, A, server.client())).ok).toBe(true);
    await choice(CLAUDE);
    await connected({ [A]: "read" });
    server.records.clear();
    await choice(CLAUDE);
  });

  it("an app whose disconnect is not finished is not offered", async () => {
    const { id } = await connected({ [A]: "read" });
    server.fault = (r) => (r.startsWith("DELETE ") ? "down" : undefined);
    await disconnectAiApp(id, server.client());
    expect(listAiApps()).toMatchObject({ ok: true, apps: [{ id, ending: true }] });
    server.fault = () => undefined;
    mount();
    await shows("Choose boards");
    expect(q(".ai-form")).not.toBeNull();
    expect(text()).not.toContain(CONSENT_AGAIN);
  });
});
