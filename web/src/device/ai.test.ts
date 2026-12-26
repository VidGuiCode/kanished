import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importKey } from "../crypto/aead";
import { aiAuth, aiOwnerKey, aiWrapKey, openListKey, parseAiToken, sealListKey } from "../crypto/ai";
import { openAiList, sealAiList } from "../crypto/ai-list";
import type { AiBoard, AiList } from "../crypto/ai-list";
import { b64u, fromB64u } from "../crypto/b64u";
import { formatLink, parseLink } from "../crypto/link";
import { hashSecret, newId, newSecret } from "../crypto/secrets";
import { decryptEnvelope } from "../model/codec";
import { apply, initialState } from "../model/reducer";
import type { Envelope } from "../model/types";
import { FakeLocks, FakeServer, watchWrites } from "../testutil/ai-server";
import type { Fault, FakeRoom } from "../testutil/ai-server";
import {
  aiTokenShown,
  appsOn,
  appTokens,
  connectAiApp,
  disconnectAiApp,
  finishAiSteps,
  forgetAiLeft,
  freeName,
  hasAiSteps,
  listAiApps,
  newAiAppToken,
  readAiApp,
  removeAiBoard,
  setAiBoard,
  setAiRights,
  watchAiApps,
} from "./ai";
import { readAiStore } from "./ai-store";
import { getRoom, removeRoom, saveRoom, updateRoom } from "./rooms";
import type { DeviceRoom } from "./rooms";

const A = "AAAAAAAAAAAAAAAAAAAAAA";
const B = "AQIDBAUGBwgJCgsMDQ4PEA";
const C = "EBESExQVFhcYGRobHB0eHw";
const NAMES: Record<string, string> = { [A]: "Alpha", [B]: "Beta", [C]: "Gamma" };
const KEY = new Uint8Array(32).fill(7);
const MEMBER = "BBBBBBBBBBB";

let server: FakeServer;
let locks: FakeLocks;
let writes: ReturnType<typeof watchWrites>;

// addBoard makes a board that this device owns, or has another link of.
async function addBoard(roomId: string, role: "view" | "edit" | "owner" = "owner"): Promise<FakeRoom> {
  const secrets = { owner: newSecret(), edit: newSecret(), view: newSecret() };
  const room = await server.addRoom(roomId, secrets);
  const link = formatLink({ host: location.origin, roomId, key: KEY, secret: secrets[role] });
  await saveRoom({
    roomId, host: location.origin, link, role, name: NAMES[roomId] ?? "Board", memberId: MEMBER, memberName: "Ana",
    joined: role !== "view", ownerKeySaved: true, ownerKeyReminderOff: true, addedAt: 1, lastOpenedAt: 1,
  });
  return room;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  server = new FakeServer();
  locks = new FakeLocks();
  vi.stubGlobal("navigator", { locks });
  writes = watchWrites(() => (navigator.locks === undefined ? undefined : locks));
  await addBoard(A);
  await addBoard(B);
  await addBoard(C);
});

afterEach(() => {
  vi.restoreAllMocks();
  writes.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  expect(writes.unlocked).toEqual([]); // no write that another tab can undo
});

const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
const tokens = (roomId: string) => server.rooms.get(roomId)?.tokens ?? [];
const breakOn = (request: RegExp, fault: Fault): void => {
  server.fault = (r) => (request.test(r) ? fault : undefined);
};
const breakOnce = (request: RegExp, fault: Fault): void => {
  server.fault = (r) => {
    if (!request.test(r)) return undefined;
    server.fault = () => undefined;
    return fault;
  };
};
const heal = (): void => {
  server.fault = () => undefined;
};

// connect connects Claude to boards A (edit) and B (read), expects it to work and shows the token.
async function connect(boards: Record<string, "read" | "edit"> = { [A]: "edit", [B]: "read" }): Promise<{ id: string; token: string }> {
  const input = { name: "Claude", boards: Object.entries(boards).map(([roomId, access]) => ({ roomId, access })) };
  const result = await connectAiApp(input, server.client());
  if (!result.ok) throw new Error(result.code);
  expect(result.left).toEqual([]);
  await aiTokenShown(result.id);
  return { id: result.id, token: result.token };
}

// secretOf returns the secret of a connection from this browser's storage.
const secretOf = (id: string): Uint8Array => fromB64u(readAiStore().ai.find((a) => a.c === id)?.x[1] ?? "");

// open reads a stored list with the person's key.
async function open(id: string, x = secretOf(id)): Promise<AiList> {
  const rec = server.records.get(await hashSecret(await aiAuth(x)));
  if (rec === undefined) throw new Error("no record");
  const listKey = await openListKey(await importKey(await aiOwnerKey(x)), id, "ai-owner-key", rec.mine);
  return openAiList(await importKey(listKey), id, rec.list);
}

// openAsApp reads the list with nothing but the token, as /mcp does. null: the token does not work.
async function openAsApp(token: string): Promise<AiList | null> {
  const t = parseAiToken(token);
  const hash = await hashSecret(t);
  const rec = [...server.records.values()].find((r) => r.tokenHash === hash);
  if (rec === undefined) return null;
  const listKey = await openListKey(await importKey(await aiWrapKey(t)), rec.connectionId, "ai-key", rec.wrapped);
  return openAiList(await importKey(listKey), rec.connectionId, rec.list);
}

// otherDevice changes a list the way another device of the person does.
async function otherDevice(id: string, change: (boards: AiBoard[]) => AiBoard[], more: object = {}): Promise<void> {
  const x = secretOf(id);
  const hash = await hashSecret(await aiAuth(x));
  const rec = server.records.get(hash);
  if (rec === undefined) throw new Error("no record");
  const listKey = await importKey(await openListKey(await importKey(await aiOwnerKey(x)), id, "ai-owner-key", rec.mine));
  const list = await openAiList(listKey, id, rec.list);
  const blob = await sealAiList(listKey, id, { ...list, ...more, boards: change(list.boards) });
  server.records.set(hash, { ...rec, list: blob, version: rec.version + 1 });
}

// replaceSecret gives a connection a new manage secret, as another browser does after a new personal code.
// The app's token and the list stay.
async function replaceSecret(id: string): Promise<void> {
  const client = server.client().withSecret(await aiAuth(secretOf(id)));
  const { version, mine } = await client.getAiConnection();
  const listKey = await openListKey(await importKey(await aiOwnerKey(secretOf(id))), id, "ai-owner-key", mine);
  const x = newSecret();
  await client.replaceAiSecret({
    ifVersion: version,
    newAuthHash: await hashSecret(await aiAuth(x)),
    mine: await sealListKey(await importKey(await aiOwnerKey(x)), id, "ai-owner-key", listKey),
  });
}

// asOtherBrowser runs an operation of a browser that knows the same connection but none of the steps
// that this one has not finished.
async function asOtherBrowser(operation: () => Promise<unknown>): Promise<void> {
  const mine = localStorage.getItem("kanished.ai.v1") ?? "";
  localStorage.setItem("kanished.ai.v1", JSON.stringify({ ...readAiStore(), steps: [] }));
  await operation();
  localStorage.setItem("kanished.ai.v1", mine);
}

// tokenOnBoard makes a web token as another device does and returns its list entry.
async function tokenOnBoard(roomId: string): Promise<AiBoard> {
  const secret = newSecret();
  const t = newId(8);
  tokens(roomId).push({ tokenId: t, kind: "web", rights: "read", nameBlob: "x", secretHash: await hashSecret(secret) });
  return { r: roomId, t, s: b64u(secret), k: b64u(KEY), n: "" };
}

// expectClean checks that nothing is open that no connected AI app holds, and no step is left.
async function expectClean(): Promise<void> {
  const store = readAiStore();
  const active = store.ai.filter((a) => a.off !== true);
  const held = (await Promise.all(active.map((a) => open(a.c)))).flatMap((l) => l.boards.map((b) => b.t));
  const existing = [...server.rooms.values()].flatMap((r) => r.tokens.map((t) => t.tokenId));
  expect(existing.filter((t) => !held.includes(t))).toEqual([]);
  expect(server.records.size).toBe(active.length);
  expect(store.steps).toEqual([]);
}

describe("connectAiApp", () => {
  it("opens the chosen boards with one token, and with the owner's own key", async () => {
    const { id, token } = await connect();
    expect(token).toMatch(/^kan_ai_[A-Za-z0-9_-]{43}$/);
    const list = await openAsApp(token);
    expect(list?.boards.map((b) => [b.r, b.n, b.k])).toEqual([[A, "Alpha", b64u(KEY)], [B, "Beta", b64u(KEY)]]);
    expect(await open(id)).toEqual(list);
    for (const [i, rights] of ["edit", "read"].entries()) {
      const entry = list?.boards[i];
      const stored = tokens(entry?.r ?? "")[0];
      expect(stored).toMatchObject({ tokenId: entry?.t, kind: "web", rights, secretHash: await hashSecret(fromB64u(entry?.s ?? "")) });
    }
    expect(tokens(C)).toEqual([]);
    await expectClean();
  });

  it("goes in the order: token, member, next board, connection", async () => {
    await connect();
    expect(server.requests).toEqual([
      `POST /rooms/${A}/tokens`, `POST /rooms/${A}/events`, `POST /rooms/${B}/tokens`, `POST /rooms/${B}/events`, "POST /ai-connection",
    ]);
  });

  it.each([["the person", true, MEMBER], ["the token itself when the person never joined", false, "tok_"]])(
    "is announced on the board by %s, in a form every reader accepts", async (_, joined, by) => {
      await updateRoom(A, { joined });
      await connect({ [A]: "edit" });
      const event = server.rooms.get(A)?.events[0];
      const env: Envelope = { seq: 1, id: event?.id ?? "", actor: "link:owner", ts: 1, blob: event?.blob ?? "" };
      const payload = await decryptEnvelope(await importKey(KEY), A, env);
      expect(payload.by.startsWith(by)).toBe(true);
      const { state, applied } = apply(initialState(), env, payload);
      expect(applied).toBe(true);
      expect(state.members[`tok_${tokens(A)[0]?.tokenId}`]).toEqual({ name: "Claude", kind: "agent" });
    });

  it("keeps the connection in the form of the person's list and no token anywhere", async () => {
    const { id, token } = await connect();
    const now = Date.now();
    expect(readAiStore().ai).toEqual([{ c: id, x: [now, expect.stringMatching(/^.{43}$/)], n: "Claude", u: "", at: now }]);
    expect(listAiApps()).toEqual({ ok: true, apps: [{ id, name: "Claude", address: "", connectedAt: now, ending: false }] });
    const stored = JSON.stringify(localStorage);
    expect(stored).not.toContain("kan_ai_");
    expect(stored).not.toContain(token.slice("kan_ai_".length));
    expect(stored).not.toContain((await open(id)).boards[0]?.s);
  });

  it("cuts a long name for the board and names an app without one", async () => {
    const result = await connectAiApp({ name: ` ${"\u{1f600}".repeat(120)} `, boards: [{ roomId: A, access: "read" }] }, server.client());
    expect(result.ok).toBe(true);
    expect([...(readAiStore().ai[0]?.n ?? "")]).toHaveLength(100);
    expect((await connectAiApp({ name: "  ", address: "https://claude.ai/back", boards: [{ roomId: A, access: "read" }] }, server.client())).ok).toBe(true);
    expect(readAiStore().ai[1]).toMatchObject({ n: "", u: "https://claude.ai/back" });
    const names = await Promise.all((server.rooms.get(A)?.events ?? []).map(async (e) =>
      (await decryptEnvelope(await importKey(KEY), A, { seq: 1, actor: "link:owner", ts: 1, ...e })).data.name));
    expect(names).toEqual(["\u{1f600}".repeat(40), "AI app"]);
  });

  it("asks the server nothing when the choice is not possible", async () => {
    await addBoard("ICEiIyQlJicoKSorLC0uLw", "edit");
    const boards = Array.from({ length: 21 }, () => ({ roomId: newId(16), access: "read" as const }));
    const cases = [
      [{ name: "x", boards: [] }, "ai_no_board"],
      [{ name: "x", boards }, "ai_boards_full"],
      [{ name: "x", boards: [{ roomId: "ICEiIyQlJicoKSorLC0uLw", access: "read" as const }] }, "ai_not_owner"],
      [{ name: "x", boards: [{ roomId: A, access: "read" as const }, { roomId: newId(16), access: "read" as const }] }, "ai_not_owner"],
      [{ name: "x", address: "a".repeat(2001), boards: [{ roomId: A, access: "read" as const }] }, "bad_request"],
    ] as const;
    for (const [input, code] of cases) {
      expect(await connectAiApp({ ...input, boards: [...input.boards] }, server.client())).toMatchObject({ ok: false, code });
    }
    expect(server.requests).toEqual([]);
    await expectClean();
  });

  it("does not start when this browser cannot save anything", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const result = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "read" }] }, server.client());
    vi.restoreAllMocks();
    expect(result).toMatchObject({ ok: false, code: "browser_storage" });
    expect(server.requests).toEqual([]);
  });

  it("the server takes a connection id only once", async () => {
    const { id } = await connect();
    const body = { room: A, roomSecret: parseLink(getRoom(A)?.link ?? "").secret, connectionId: id, tokenHash: "0".repeat(64), wrapped: "x", mine: "x", list: "x" };
    const client = server.client().withSecret(newSecret());
    await expect(client.createAiConnection(body)).rejects.toMatchObject({ status: 409, code: "conflict" });
    await client.createAiConnection({ ...body, connectionId: newId(16) });
  });

  it("allows 20 connected apps; a disconnected one makes room", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push((await connect({ [A]: "read" })).id);
      later(1);
    }
    const input = { name: "Claude", boards: [{ roomId: B, access: "read" as const }] };
    expect(await connectAiApp(input, server.client())).toMatchObject({ ok: false, code: "ai_full" });
    expect((await disconnectAiApp(ids[3] ?? "", server.client())).ok).toBe(true);
    const last = await connectAiApp(input, server.client());
    if (last.ok) await aiTokenShown(last.id);
    expect(last.ok).toBe(true);
    expect(readAiStore().ai).toHaveLength(20);
    await expectClean();
  });

  it("names the board where it failed, and the server's waiting time", async () => {
    server.tokenLimit = 0;
    const input = { name: "Claude", boards: [{ roomId: A, access: "read" as const }] };
    expect(await connectAiApp(input, server.client())).toEqual({
      ok: false, code: "token_limit_reached", roomId: A, left: [],
      message: "This room already has the maximum number of API tokens. Revoke one first.",
    });
    server.tokenLimit = 20;
    breakOn(/POST .ai-connection/, { status: 429, code: "rate_limited", message: "Try again in 5 hours." });
    expect(await connectAiApp(input, server.client())).toMatchObject({ ok: false, message: "Try again in 5 hours." });
    breakOn(/POST .ai-connection/, { status: 403, code: "record_limit_reached" });
    expect(await connectAiApp(input, server.client())).toMatchObject({ message: expect.stringContaining("cannot take more AI connections") });
    await expectClean();
  });

  it("works when only the answer of the last request got lost", async () => {
    breakOnce(/POST .ai-connection/, "lost");
    const { token } = await connect();
    expect((await openAsApp(token))?.boards).toHaveLength(2);
    await expectClean();
  });

  it("does not believe an error that came although the server did the work", async () => {
    breakOnce(/POST .rooms.*tokens/, { status: 502, code: "", done: true });
    const input = { name: "Claude", boards: [{ roomId: A, access: "read" as const }] };
    expect(await connectAiApp(input, server.client())).toMatchObject({ ok: false, left: [] });
    expect(tokens(A)).toEqual([]); // the token was looked for and closed
    await expectClean();
  });

  it("a token that nobody saw is known until it is shown", async () => {
    const result = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "read" }] }, server.client());
    if (!result.ok) throw new Error(result.code);
    expect(await readAiApp(result.id, server.client())).toMatchObject({ app: { tokenUnseen: true } });
    expect(hasAiSteps()).toBe(true);
    await aiTokenShown(result.id);
    expect(await readAiApp(result.id, server.client())).toMatchObject({ app: { tokenUnseen: false } });
    expect(hasAiSteps()).toBe(false);
  });

  it("never sends the secret of a board on another server to this one", async () => {
    const other = newId(16);
    await addBoard(other);
    const host = "https://other.example";
    await saveRoom({ ...(getRoom(other) as DeviceRoom), host, link: formatLink({ host, roomId: other, key: KEY, secret: newSecret() }) });
    const board = { roomId: other, access: "read" as const };
    expect(await connectAiApp({ name: "Claude", boards: [board] }, server.client())).toMatchObject({ ok: false, code: "ai_not_owner" });
    expect(server.requests).toEqual([]);
    const { id } = await connect({ [A]: "read" });
    await otherDevice(id, (boards) => [...boards, { ...(boards[0] as AiBoard), r: other, t: newId(8) }]);
    server.requests.length = 0;
    const state = await readAiApp(id, server.client());
    expect(state.ok && state.app.boards[1]).toMatchObject({ roomId: other, status: "unknown", mayChange: false });
    expect(await setAiBoard(id, other, "edit", server.client())).toMatchObject({ code: "ai_not_owner" });
    expect(await removeAiBoard(id, other, server.client())).toMatchObject({ ok: true, left: [{ roomId: other }] });
    expect(server.requests.filter((r) => r.includes(other))).toEqual([]);
  });

  it("names the board whose token could not be closed again, and closes it later", async () => {
    server.fault = (r) => (/POST .ai-connection/.test(r) ? { status: 507, code: "storage_full" } : r.includes(`DELETE /rooms/${B}`) ? { status: 500, code: "internal" } : undefined);
    const result = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "edit" }, { roomId: B, access: "edit" }] }, server.client());
    expect(result).toMatchObject({ ok: false, code: "storage_full", left: [{ roomId: B, name: "Beta" }] });
    expect(tokens(A)).toEqual([]);
    expect(tokens(B)).toHaveLength(1);
    heal();
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    await expectClean();
  });
});

describe("a request that arrives late", () => {
  const input = { name: "Claude", boards: [{ roomId: A, access: "read" as const }] };

  it("a token that is not on the board yet is not named, but closed on a later visit", async () => {
    breakOnce(/POST .rooms.*tokens/, "late");
    expect(await connectAiApp(input, server.client())).toMatchObject({ ok: false, code: "network", left: [] });
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await server.arrive();
    expect(tokens(A)).toHaveLength(1);
    later(60_000);
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await expectClean();
  });

  it("a clock that jumps far ahead does not make a token forgotten", async () => {
    breakOnce(/POST .rooms.*tokens/, "late");
    await connectAiApp(input, server.client());
    await server.arrive();
    later(91 * 24 * 3_600_000);
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    await expectClean(); // it was closed, not forgotten
  });

  it("an old look does not count when the board cannot be asked any more", async () => {
    breakOnce(/POST .rooms.*tokens/, "late");
    expect((await connectAiApp(input, server.client())).left).toEqual([]); // it was not there yet
    await server.arrive();
    server.rooms.get(A)!.links.clear();
    later(3 * 60_000);
    expect((await finishAiSteps(server.client())).left).toMatchObject([{ roomId: A }]);
    await removeRoom(A);
    expect((await finishAiSteps(server.client())).left).toMatchObject([{ roomId: A }]);
  });

  it("an old look does not count either when the board was removed from this browser", async () => {
    breakOnce(/POST .rooms.*tokens/, "late");
    expect((await connectAiApp(input, server.client())).left).toEqual([]); // it was not there yet
    await server.arrive();
    await removeRoom(A);
    later(3 * 60_000);
    expect((await finishAiSteps(server.client())).left).toMatchObject([{ roomId: A }]);
    expect(tokens(A)).toHaveLength(1);
  });

  // addLate starts to add a board; the list is on its way and nothing else gets through.
  async function addLate(id: string, roomId: string): Promise<void> {
    let sent = false;
    server.fault = (r) => (sent ? "down" : ((sent = r.startsWith("PUT")), sent ? "late" : undefined));
    expect(await setAiBoard(id, roomId, "read", server.client())).toMatchObject({ ok: false, unsure: true, left: [{ roomId }] });
    heal();
  }

  it.each([["this browser", false], ["another browser", true]])(
    "an addition that arrives after %s set “No access” opens nothing", async (_, other) => {
      const { id, token } = await connect();
      await addLate(id, C);
      const remove = async (): Promise<void> => expect(await removeAiBoard(id, C, server.client())).toMatchObject({ ok: true, later: false });
      await (other ? asOtherBrowser(remove) : remove());
      await server.arrive();
      expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B]);
      expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
      expect(tokens(C)).toEqual([]);
      await expectClean();
    });

  it("an addition that arrives while “No access” is being set is closed too", async () => {
    const { id, token } = await connect();
    await addLate(id, C);
    let arrived = false;
    server.before = async (r) => {
      if (arrived || !r.startsWith("PUT")) return;
      arrived = true;
      await server.arrive();
    };
    expect(await removeAiBoard(id, C, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B]);
    await expectClean();
  });

  it("the same for a board that was being opened again, when the list cannot be written", async () => {
    const { id } = await connect();
    server.rooms.get(B)!.tokens = []; // revoked elsewhere
    await addLate(id, B);
    breakOn(/^PUT/, { status: 503, code: "storage_unavailable" });
    expect(await removeAiBoard(id, B, server.client())).toMatchObject({ ok: true, later: true });
    heal();
    await server.arrive();
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect(tokens(B)).toEqual([]);
    expect(readAiStore().steps).toEqual([]);
  });

  it("a connection that comes after all is deleted on a later visit", async () => {
    breakOnce(/POST .ai-connection/, "late");
    expect(await connectAiApp(input, server.client())).toMatchObject({ ok: false, left: [] });
    await server.arrive();
    expect(server.records.size).toBe(1);
    await finishAiSteps(server.client());
    await expectClean();
  });
});

describe("changing the boards", () => {
  it("a board whose adding was done when the tab closed stays open", async () => {
    const { id, token } = await connect();
    await closeTabIn(/PUT/, "closed-late", () => setAiBoard(id, C, "edit", server.client()));
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]);
    expect(tokens(C)).toHaveLength(1);
    await expectClean();
  });

  it("adds a board; the app's token stays the same", async () => {
    const { id, token } = await connect();
    expect(await setAiBoard(id, C, "read", server.client())).toEqual({ ok: true, left: [] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]);
    expect(tokens(C)).toMatchObject([{ rights: "read", kind: "web" }]);
    await expectClean();
  });

  it("only changes the rights of a board that is open already", async () => {
    const { id } = await connect();
    const before = await open(id);
    expect((await setAiBoard(id, B, "edit", server.client())).ok).toBe(true);
    expect((await setAiRights(id, A, "read", server.client())).ok).toBe(true);
    expect([tokens(A)[0]?.rights, tokens(B)[0]?.rights]).toEqual(["read", "edit"]);
    expect(await open(id)).toEqual(before);
    expect(server.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
  });

  it("opens a board again whose token was revoked somewhere else, and keeps unknown fields", async () => {
    const { id } = await connect();
    await otherDevice(id, (boards) => boards.map((b) => ({ ...b, later: 1 })), { more: "x" });
    server.rooms.get(B)!.tokens = [];
    expect(await setAiRights(id, B, "edit", server.client())).toMatchObject({ ok: false, code: "ai_board_closed", roomId: B });
    expect((await setAiBoard(id, B, "edit", server.client())).ok).toBe(true);
    const list = await open(id);
    expect(list.boards.map((b) => [b.r, b.later])).toEqual([[A, 1], [B, 1]]);
    expect(list.more).toBe("x");
    expect(list.boards[1]?.t).toBe(tokens(B)[0]?.tokenId);
    await expectClean();
  });

  it("adds a board when only the answer to the list got lost: its token stays", async () => {
    const { id, token } = await connect();
    breakOnce(/^PUT/, "lost");
    expect(await setAiBoard(id, C, "edit", server.client())).toEqual({ ok: true, left: [] });
    expect(tokens(C)).toMatchObject([{ rights: "edit" }]);
    expect((await openAsApp(token))?.boards.find((b) => b.r === C)?.t).toBe(tokens(C)[0]?.tokenId);
    await expectClean();
  });

  // The connection is lost right after the server stored the list.
  async function addAndLoseConnection(id: string): Promise<void> {
    let lost = false;
    server.fault = (r) => (lost ? "down" : ((lost = r.startsWith("PUT")), lost ? "lost" : undefined));
    expect(await setAiBoard(id, C, "read", server.client())).toMatchObject({ ok: false, code: "network", roomId: C, unsure: true, left: [{ roomId: C }] });
    heal();
  }

  it("a board opened again after a lost connection stays open on the next visit", async () => {
    const { id, token } = await connect();
    await addAndLoseConnection(id);
    expect(await setAiBoard(id, C, "edit", server.client())).toEqual({ ok: true, left: [] });
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]);
    expect(tokens(C)).toMatchObject([{ rights: "edit" }]);
    await expectClean();
  });

  it("changing the rights keeps such a board too, and removing it ends every step", async () => {
    const { id } = await connect();
    await addAndLoseConnection(id);
    expect(await setAiRights(id, C, "edit", server.client())).toEqual({ ok: true, left: [] });
    await expectClean();
    await removeAiBoard(id, C, server.client());
    await addAndLoseConnection(id);
    expect(await removeAiBoard(id, C, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect(tokens(C)).toEqual([]);
    await expectClean();
  });

  it("without another try the next visit finds the board in the list: it is open as the person asked", async () => {
    const { id } = await connect();
    await addAndLoseConnection(id);
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    const state = await readAiApp(id, server.client());
    expect(state.ok && state.app.boards.map((b) => [b.roomId, b.access])).toEqual([[A, "edit"], [B, "read"], [C, "read"]]);
    await expectClean();
  });

  it("the next visit does not take away what another browser did with such a board", async () => {
    const { id, token } = await connect();
    await addAndLoseConnection(id);
    await asOtherBrowser(() => setAiBoard(id, C, "edit", server.client()));
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]);
    expect(tokens(C)).toMatchObject([{ rights: "edit" }]);
    await expectClean();
  });

  it("ending the access closes such a board, and names it until that worked", async () => {
    const { id } = await connect();
    await addAndLoseConnection(id);
    breakOn(/^DELETE .rooms/, { status: 429, code: "rate_limited" });
    expect(await finishAiSteps(server.client(), true)).toMatchObject({ ok: true, left: [{ roomId: C }] });
    heal();
    // What the person asked for counts on the next visit too.
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect(tokens(C)).toEqual([]);
    await expectClean();
  });

  it("ending the access without a connection counts for every board on the next visit", async () => {
    const { id } = await connect({ [A]: "edit" });
    await addAndLoseConnection(id);
    await closeTabIn(/PUT/, "closed-late", () => setAiBoard(id, B, "read", server.client()));
    breakOn(/./, "down");
    expect((await finishAiSteps(server.client(), true)).left).toHaveLength(2);
    heal();
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect([tokens(B), tokens(C)]).toEqual([[], []]);
    await expectClean();
  });

  it("says when nobody knows whether a change happened, and not when the server refused it", async () => {
    const { id } = await connect();
    for (const fault of ["lost", { status: 500, code: "internal" }, { status: 502, code: "" }] as const) {
      breakOn(/^PATCH/, fault);
      expect(await setAiBoard(id, B, "edit", server.client())).toMatchObject({ ok: false, roomId: B, unsure: true });
    }
    breakOn(/^PATCH/, { status: 403, code: "forbidden" });
    expect(await setAiBoard(id, B, "edit", server.client())).not.toHaveProperty("unsure");
    breakOn(/^GET/, "down"); // nothing was sent that changes something
    expect(await setAiBoard(id, B, "edit", server.client())).not.toHaveProperty("unsure");
    breakOn(/^DELETE/, "lost");
    expect(await removeAiBoard(id, B, server.client())).toMatchObject({ ok: false, unsure: true });
    breakOn(/^PUT/, { status: 507, code: "storage_full" });
    expect(await setAiBoard(id, C, "read", server.client())).not.toHaveProperty("unsure"); // its token is closed again
  });

  it("shows a board that is still open although a closed tab began to remove it", async () => {
    const { id } = await connect();
    await closeTabIn(/^DELETE/, "closed", () => removeAiBoard(id, A, server.client()));
    breakOn(/^DELETE/, { status: 429, code: "rate_limited" });
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    const state = await readAiApp(id, server.client());
    expect(state.ok && state.app.boards.map((b) => [b.roomId, b.status, b.access])).toEqual([[A, "open", "edit"], [B, "open", "read"]]);
    // The person can keep it: then nothing removes it any more.
    expect((await setAiBoard(id, A, "read", server.client())).ok).toBe(true);
    heal();
    await finishAiSteps(server.client());
    expect(tokens(A)).toMatchObject([{ rights: "read" }]);
    await expectClean();
  });

  it("removes a board: first its token, then the entry", async () => {
    const { id, token } = await connect();
    server.requests.length = 0;
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect(server.requests.map((r) => r.replace(/tokens\/.*/, "tokens/…"))).toEqual([
      "GET /ai-connection", `DELETE /rooms/${A}/tokens/…`, "GET /ai-connection", `GET /rooms/${B}/tokens`, "PUT /ai-connection",
    ]);
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([B]);
    expect(await removeAiBoard(id, A, server.client())).toMatchObject({ ok: true }); // it is gone already
    await expectClean();
  });

  it("says when the access has ended but the list could not be changed, and does it on the next visit", async () => {
    const { id } = await connect();
    breakOn(/PUT/, { status: 503, code: "storage_unavailable" });
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: true, left: [] });
    expect(tokens(A)).toEqual([]);
    const state = await readAiApp(id, server.client());
    expect(state.ok && state.app.boards.map((b) => b.roomId)).toEqual([B]); // the person sees it removed
    heal();
    await finishAiSteps(server.client());
    expect((await open(id)).boards.map((b) => b.r)).toEqual([B]);
    await expectClean();
  });

  it("removes a board this browser has no link of any more, and names its open token until told not to", async () => {
    const { id, token } = await connect();
    await removeRoom(B);
    const result = await removeAiBoard(id, B, server.client());
    expect(result).toMatchObject({ ok: true, left: [{ connectionId: id, roomId: B, name: "Beta" }] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A]);
    expect((await finishAiSteps(server.client())).left).toEqual(result.left);
    await forgetAiLeft(result.left[0]!);
    expect((await finishAiSteps(server.client())).left).toEqual([]);
  });

  it("names such a token also when nobody knows whether the board left the list", async () => {
    const { id } = await connect();
    await removeRoom(B);
    let lost = false;
    server.fault = (r) => (lost ? "down" : ((lost = r.startsWith("PUT")), lost ? "lost" : undefined));
    expect(await removeAiBoard(id, B, server.client())).toMatchObject({ ok: false, code: "network", roomId: B, unsure: true, left: [{ roomId: B, name: "Beta" }] });
    heal();
    expect((await open(id)).boards.map((b) => b.r)).toEqual([A]);
    expect(tokens(B)).toHaveLength(1);
    expect((await finishAiSteps(server.client())).left).toMatchObject([{ roomId: B }]);
  });

  it("goes on naming a token that it cannot close: the clock alone proves nothing", async () => {
    const { id } = await connect();
    await removeRoom(B);
    await removeAiBoard(id, B, server.client());
    later(91 * 24 * 3_600_000);
    const { left } = await finishAiSteps(server.client());
    expect(left).toHaveLength(1);
    await forgetAiLeft(left[0]!); // the person can say so
    expect((await finishAiSteps(server.client())).left).toEqual([]);
  });

  it("removes a board that was burned, and one whose link was replaced", async () => {
    const { id } = await connect();
    server.rooms.delete(A);
    server.rooms.get(B)!.links.clear();
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect(await removeAiBoard(id, B, server.client())).toMatchObject({ ok: true, left: [{ roomId: B }] });
    expect((await open(id)).boards).toEqual([]);
  });

  it("a board that was burned and removed from this browser is over: nothing is named, and no link is needed (P4-04)", async () => {
    const { id } = await connect({ [A]: "read", [B]: "read", [C]: "read" });
    const secretHash = tokens(B)[0]?.secretHash;
    for (const r of [A, B, C]) await removeRoom(r);
    server.rooms.delete(A);
    server.requests.length = server.sent.length = 0;
    // It asks with the token's own secret, which costs nothing of the budget for wrong ones.
    expect(await readAiApp(id, server.client())).toMatchObject({ app: { boards: [{ roomId: A, status: "gone" }, { roomId: B, status: "unknown" }, { roomId: C, status: "unknown" }] } });
    const asked = server.sent[server.requests.indexOf(`GET /rooms/${B}`)] ?? "";
    expect(await hashSecret(fromB64u(/Bearer ([\w-]+)/.exec(asked)?.[1] ?? ""))).toBe(secretHash);
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: false, left: [] });
    server.rooms.delete(B);
    breakOn(new RegExp(`^GET /rooms/${C}`), { status: 404, code: "not_found" }); // a proxy's word, not the server's
    expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: true, later: false, left: [{ roomId: C }] });
    // What was named goes by itself when the board is burned later.
    heal();
    server.rooms.delete(C);
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await expectClean();
  });

  it("a token whose id never came is over too when its board was burned and removed (P4-04)", async () => {
    breakOnce(/POST .rooms.*tokens/, "late");
    const { left } = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "read" }] }, server.client());
    expect(left).toEqual([]); // it was looked for, and is not there yet
    await removeRoom(A);
    expect((await finishAiSteps(server.client())).left).toMatchObject([{ roomId: A }]);
    server.rooms.delete(A);
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await expectClean();
  });

  it("changes nothing when the token cannot be closed for the moment", async () => {
    const { id } = await connect();
    breakOn(/DELETE/, { status: 429, code: "rate_limited", message: "Wait 3 s." });
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: false, code: "rate_limited", message: "Wait 3 s.", roomId: A, left: [] });
    expect((await open(id)).boards).toHaveLength(2);
    await expectClean();
  });

  it("refuses the 21st board before it makes a token", async () => {
    const boards: Record<string, "read"> = {};
    for (let i = 0; i < 20; i++) {
      const r = newId(16);
      await addBoard(r);
      boards[r] = "read";
    }
    const { id } = await connect(boards);
    expect(await setAiBoard(id, A, "read", server.client())).toMatchObject({ ok: false, code: "ai_boards_full" });
    expect(tokens(A)).toEqual([]);
    await expectClean();
  });

  it("entries of closed and burned boards make room for a new one; one that cannot be checked stays", async () => {
    const boards: Record<string, "read"> = {};
    for (let i = 0; i < 20; i++) {
      const r = newId(16);
      await addBoard(r);
      boards[r] = "read";
    }
    const { id } = await connect(boards);
    const [closed = "", burned = "", unlinked = "", broken = "", ...others] = Object.keys(boards);
    await removeRoom(unlinked);
    server.rooms.get(broken)!.tokens = [];
    breakOn(new RegExp(`^GET /rooms/${broken}`), { status: 500, code: "internal" });
    expect(await setAiBoard(id, A, "read", server.client())).toMatchObject({ ok: false, code: "ai_boards_full" });
    server.rooms.get(closed)!.tokens = [];
    server.rooms.delete(burned);
    expect(await setAiBoard(id, A, "read", server.client())).toEqual({ ok: true, left: [] });
    expect((await open(id)).boards.map((b) => b.r)).toEqual([unlinked, broken, ...others, A]);
    // Removing a board takes the closed ones along too.
    heal();
    await removeAiBoard(id, A, server.client());
    expect((await open(id)).boards.map((b) => b.r)).toEqual([unlinked, ...others]);
    await expectClean();
  });

  it("only the owner opens a board or changes its rights", async () => {
    const { id } = await connect();
    await addBoard(C, "edit");
    expect(await setAiBoard(id, C, "read", server.client())).toMatchObject({ ok: false, code: "ai_not_owner", roomId: C, message: "Only the owner can allow this." });
    expect(await setAiRights(id, C, "read", server.client())).toMatchObject({ ok: false, code: "ai_not_owner" });
  });
});

describe("two devices and two tabs", () => {
  // race lets another device change the list before the next count writes.
  function race(id: string, count: number, change: (boards: AiBoard[]) => AiBoard[]): void {
    server.before = async (r) => {
      if (/^(PUT|POST) .ai-connection/.test(r) && count-- > 0) await otherDevice(id, change);
    };
  }

  it("makes its one change again on the list of the other device", async () => {
    const { id } = await connect();
    const theirs = await tokenOnBoard(C);
    race(id, 1, (boards) => [...boards, theirs]);
    expect(await removeAiBoard(id, A, server.client())).toMatchObject({ ok: true, later: false });
    expect((await open(id)).boards.map((b) => b.r)).toEqual([B, C]);
    await expectClean();
  });

  it("tries 5 times again, not more, and closes the new board then", async () => {
    const { id } = await connect();
    const toggle = (boards: AiBoard[]): AiBoard[] => [...boards].reverse();
    race(id, 5, toggle);
    expect((await setAiBoard(id, C, "read", server.client())).ok).toBe(true);
    await removeAiBoard(id, C, server.client());
    race(id, 6, toggle);
    expect(await setAiBoard(id, C, "read", server.client())).toMatchObject({ ok: false, code: "conflict", left: [] });
    expect(tokens(C)).toEqual([]);
    await finishAiSteps(server.client());
    await expectClean();
  });

  it("keeps the other device's token when both open the same board", async () => {
    const { id } = await connect();
    const theirs = await tokenOnBoard(C);
    race(id, 1, (boards) => [...boards, theirs]);
    expect(await setAiBoard(id, C, "edit", server.client())).toEqual({ ok: true, left: [] });
    expect(tokens(C)).toMatchObject([{ tokenId: theirs.t, rights: "edit" }]);
    await expectClean();
  });

  it("says so when another browser opened a board again while it was being removed", async () => {
    const { id } = await connect();
    let reads = 0;
    server.before = async (r) => {
      if (r !== "GET /ai-connection" || ++reads !== 2) return;
      const theirs = await tokenOnBoard(A);
      await otherDevice(id, (boards) => boards.map((b) => (b.r === A ? { ...b, ...theirs } : b)));
    };
    expect(await removeAiBoard(id, A, server.client())).toMatchObject({ ok: false, code: "conflict", roomId: A, unsure: true, left: [] });
    expect(tokens(A)).toHaveLength(1);
    await expectClean();
    expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect(tokens(A)).toEqual([]);
    await expectClean();
  });

  it("disconnecting also closes a board that another browser adds meanwhile", async () => {
    const { id, token } = await connect();
    let added = false;
    server.before = async (r) => {
      if (r !== "DELETE /ai-connection" || added) return;
      added = true;
      const theirs = await tokenOnBoard(C);
      await otherDevice(id, (boards) => [...boards, theirs]);
    };
    server.requests.length = 0;
    expect(await disconnectAiApp(id, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect([tokens(A), tokens(B), tokens(C)]).toEqual([[], [], []]);
    expect(server.requests.filter((r) => r.startsWith("DELETE /rooms"))).toHaveLength(3); // each once
    expect(await openAsApp(token)).toBeNull();
    await expectClean();
  });

  it("a disconnect that others keep overtaking says so and is finished on the next visit", async () => {
    const { id } = await connect();
    server.before = async (r) => {
      if (r === "DELETE /ai-connection") await otherDevice(id, (boards) => [...boards].reverse());
    };
    expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: false, code: "conflict" });
    expect(listAiApps()).toMatchObject({ apps: [{ ending: true }] });
    server.before = () => {};
    await finishAiSteps(server.client());
    await expectClean();
  });

  it("runs the changes of two tabs one after another", async () => {
    const { id } = await connect();
    const results = await Promise.all([
      setAiBoard(id, C, "read", server.client()), removeAiBoard(id, A, server.client()), setAiBoard(id, C, "edit", server.client()),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await open(id)).boards.map((b) => b.r)).toEqual([B, C]);
    expect(tokens(C)).toMatchObject([{ rights: "edit" }]);
    await expectClean();
  });

  it("never takes back what another tab is doing right now", async () => {
    const connecting = connect();
    const finishing = finishAiSteps(server.client());
    const { token } = await connecting;
    expect(await finishing).toEqual({ ok: true, left: [] });
    expect((await openAsApp(token))?.boards).toHaveLength(2);
  });

  it("says so when the other tab does not finish", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { id } = await connect();
    void locks.request("kanished.ai", { signal: new AbortController().signal }, () => new Promise(() => {}));
    const waiting = removeAiBoard(id, A, server.client());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await waiting).toMatchObject({ ok: false, code: "ai_busy", left: [] });
    expect(tokens(A)).toHaveLength(1);
  });

  it("works in one page without the browser's locks", async () => {
    vi.stubGlobal("navigator", {});
    const { id } = await connect();
    await Promise.all([setAiBoard(id, C, "read", server.client()), removeAiBoard(id, A, server.client())]);
    expect((await open(id)).boards.map((b) => b.r)).toEqual([B, C]);
  });

  it("tells a page about a change in another tab", () => {
    const changed = vi.fn();
    const stop = watchAiApps(changed);
    window.dispatchEvent(new StorageEvent("storage", { key: "kanished.rooms.v1" }));
    expect(changed).not.toHaveBeenCalled();
    window.dispatchEvent(new StorageEvent("storage", { key: "kanished.ai.v1" }));
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    window.dispatchEvent(new StorageEvent("storage", { key: "kanished.ai.v1" }));
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("newAiAppToken", () => {
  it("replaces the token and keeps the boards", async () => {
    const { id, token } = await connect();
    const before = await open(id);
    const result = await newAiAppToken(id, server.client());
    if (!result.ok) throw new Error(result.code);
    expect(await openAsApp(token)).toBeNull();
    expect(await openAsApp(result.token)).toEqual(before);
    expect(JSON.stringify(localStorage)).not.toContain(result.token.slice(7));
    await aiTokenShown(id);
    await expectClean();
  });

  it("works on a list that changed meanwhile, and when an answer got lost", async () => {
    const { id } = await connect();
    let once = true;
    server.before = async (r) => {
      if (r === "POST /ai-connection/token" && once) {
        once = false;
        await otherDevice(id, (boards) => [...boards].reverse());
      }
    };
    const first = await newAiAppToken(id, server.client());
    expect(first.ok && (await openAsApp(first.token))?.boards.map((b) => b.r)).toEqual([B, A]);
    breakOnce(/token$/, "lost");
    const second = await newAiAppToken(id, server.client());
    expect(second.ok && (await openAsApp(second.token))?.boards.map((b) => b.r)).toEqual([B, A]);
    expect(readAiStore().steps).toHaveLength(1); // only the newest token waits to be seen
    await aiTokenShown(id);
    await expectClean();
  });

  it("the next visit knows a token that nobody saw", async () => {
    const { id } = await connect();
    const unseen = async (): Promise<unknown> => {
      const state = await readAiApp(id, server.client());
      return state.ok && state.app.tokenUnseen;
    };
    await closeTabIn(/POST .ai-connection.token/, "closed", () => newAiAppToken(id, server.client()));
    expect(await unseen()).toBe(false); // the old one still works
    await closeTabIn(/POST .ai-connection.token/, "closed-late", () => newAiAppToken(id, server.client()));
    expect(await unseen()).toBe(true);
    await finishAiSteps(server.client());
    expect(await unseen()).toBe(true);
    expect((await newAiAppToken(id, server.client())).ok).toBe(true);
    expect(await unseen()).toBe(true); // the person left while it was made
    await aiTokenShown(id);
    expect(await unseen()).toBe(false);
    await expectClean();
  });

  it("the next visit also knows it when the answer and then the connection got lost", async () => {
    const { id, token } = await connect();
    let lost = false;
    server.fault = (r) => (lost ? "down" : ((lost = /token$/.test(r)), lost ? "lost" : undefined));
    expect(await newAiAppToken(id, server.client())).toMatchObject({ ok: false, code: "network", unsure: true });
    heal();
    expect(await openAsApp(token)).toBeNull();
    expect(await readAiApp(id, server.client())).toMatchObject({ app: { tokenUnseen: true } });
  });

  it("a refusal leaves the old token as it is", async () => {
    const { id, token } = await connect();
    breakOn(/token$/, { status: 429, code: "rate_limited" });
    const result = await newAiAppToken(id, server.client());
    expect(result).toMatchObject({ ok: false, code: "rate_limited" });
    expect(result).not.toHaveProperty("unsure");
    expect(await openAsApp(token)).not.toBeNull();
    await expectClean();
  });
});

describe("disconnectAiApp", () => {
  it("closes every board, deletes the connection and marks it", async () => {
    const { id, token } = await connect();
    server.requests.length = 0;
    expect(await disconnectAiApp(id, server.client())).toEqual({ ok: true, later: false, left: [] });
    expect(server.requests.map((r) => r.replace(/tokens\/.*/, "tokens/…"))).toEqual([
      "GET /ai-connection", `DELETE /rooms/${A}/tokens/…`, `DELETE /rooms/${B}/tokens/…`, "DELETE /ai-connection",
    ]);
    expect(await openAsApp(token)).toBeNull();
    expect(readAiStore()).toMatchObject({ ai: [{ c: id, off: true, at: Date.now() + 1 }], known: {}, steps: [] });
    expect(listAiApps()).toEqual({ ok: true, apps: [] });
    expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: false, code: "ai_gone" });
    await expectClean();
  });

  it("names a board that could not be closed", async () => {
    const { id } = await connect();
    breakOn(new RegExp(`DELETE /rooms/${A}`), { status: 500, code: "internal" });
    expect(await disconnectAiApp(id, server.client())).toEqual({ ok: true, later: false, left: [{ connectionId: id, roomId: A, name: "Alpha" }] });
    heal();
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await expectClean();
  });

  it("says when only the end is missing, and finishes it on the next visit", async () => {
    const { id } = await connect();
    breakOn(/DELETE .ai-connection/, "down");
    expect(await disconnectAiApp(id, server.client())).toEqual({ ok: true, later: true, left: [] });
    expect(listAiApps()).toMatchObject({ apps: [{ id, ending: true }] });
    heal();
    await finishAiSteps(server.client());
    expect(listAiApps()).toMatchObject({ apps: [] });
    await expectClean();
  });

  it("without a connection nothing changes, and with one that breaks the open boards are named", async () => {
    const { id } = await connect();
    breakOn(/./, "down");
    expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: false, code: "network", left: [] });
    expect(listAiApps()).toMatchObject({ apps: [{ ending: false }] });
    breakOn(/DELETE/, "down");
    const result = await disconnectAiApp(id, server.client());
    expect(result).toMatchObject({ ok: false, code: "network" });
    expect(result.left.map((l) => l.name)).toEqual(["Alpha", "Beta"]);
    heal();
    expect((await finishAiSteps(server.client())).left).toEqual([]);
    await expectClean();
  });

  it("without the server for a moment, ending the access closes the boards all the same", async () => {
    const { id, token } = await connect();
    breakOn(/^DELETE/, "down");
    expect((await disconnectAiApp(id, server.client())).left).toHaveLength(2);
    breakOnce(/^GET .ai-connection/, { status: 429, code: "rate_limited" });
    expect(await finishAiSteps(server.client(), true)).toEqual({ ok: true, left: [] });
    expect([tokens(A), tokens(B)]).toEqual([[], []]); // nothing is named because nothing is open
    expect(listAiApps()).toMatchObject({ apps: [{ id, ending: true }] });
    await finishAiSteps(server.client());
    expect(await openAsApp(token)).toBeNull();
    await expectClean();
  });

  it("trying again and again keeps one step for a board that cannot be closed", async () => {
    const { id } = await connect();
    server.fault = (r) => {
      if (r.startsWith(`DELETE /rooms/${A}`)) return { status: 403, code: "forbidden" };
      return /DELETE .ai-connection/.test(r) ? { status: 503, code: "storage_unavailable" } : undefined;
    };
    await disconnectAiApp(id, server.client());
    for (let i = 0; i < 5; i++) await finishAiSteps(server.client());
    expect(readAiStore().steps.map((s) => s.do).sort()).toEqual(["disconnect", "token"]);
    heal();
    await finishAiSteps(server.client());
    await finishAiSteps(server.client());
    await expectClean();
  });

  it("the next visit closes what a disconnect left, also when it cannot read the connection", async () => {
    const { id } = await connect();
    breakOn(/^DELETE/, "down");
    expect((await disconnectAiApp(id, server.client())).left).toHaveLength(2);
    breakOnce(/^GET .ai-connection/, { status: 429, code: "rate_limited" });
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect([tokens(A), tokens(B)]).toEqual([[], []]);
  });

  it.each([["before it", "GET"], ["in the middle of it", "DELETE"]])(
    "a disconnect is no success when another browser replaced the secret %s", async (_, method) => {
      const { id, token } = await connect();
      let done = false;
      server.before = async (r) => {
        if (done || r !== `${method} /ai-connection`) return;
        done = true;
        const theirs = await tokenOnBoard(C);
        await otherDevice(id, (boards) => [...boards, theirs]);
        await replaceSecret(id);
      };
      expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: false, code: "ai_gone", left: [] });
      expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]); // it works on
      expect(tokens(C)).toHaveLength(1);
      if (method === "GET") expect([tokens(A).length, tokens(B).length]).toEqual([1, 1]); // not without that question
      // The app stays on the page, which says that and asks before it is removed.
      expect(listAiApps()).toMatchObject({ apps: [{ id, ending: false }] });
      expect(await readAiApp(id, server.client())).toMatchObject({ ok: true, app: { gone: true } });
      expect(hasAiSteps()).toBe(false);
    });

  it("a disconnect of an earlier visit ends the same way, and closes nothing without a new question", async () => {
    const { id } = await connect();
    breakOn(/^DELETE .ai-connection/, "down");
    expect(await disconnectAiApp(id, server.client())).toMatchObject({ ok: true, later: true });
    heal();
    await replaceSecret(id);
    expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
    expect(listAiApps()).toMatchObject({ apps: [{ id, ending: false }] });
    expect(server.records.size).toBe(1);
  });

  it("does not take an app for disconnected whose secret another browser replaced", async () => {
    const { id, token } = await connect();
    // An addition that was done, but this browser never heard of it.
    await closeTabIn(/PUT/, "closed-late", () => setAiBoard(id, C, "edit", server.client()));
    await replaceSecret(id);
    expect(await readAiApp(id, server.client())).toMatchObject({ ok: true, app: { gone: true, boards: [{ roomId: A, status: "unknown" }, { roomId: B }] } });
    // The next visit cannot know whether the board belongs to the app: it is named, not closed.
    expect(await finishAiSteps(server.client())).toMatchObject({ ok: true, left: [{ roomId: C }] });
    expect((await openAsApp(token))?.boards.map((b) => b.r)).toEqual([A, B, C]);
    expect([A, B, C].map((r) => tokens(r).length)).toEqual([1, 1, 1]);
    // The person removes the app here. What this browser knows of is closed; no mark says that it is off.
    expect(await disconnectAiApp(id, server.client(), true)).toMatchObject({ ok: true, later: false, gone: true });
    expect([tokens(A), tokens(B)]).toEqual([[], []]);
    expect(readAiStore().ai).toEqual([]);
  });

  it("tidies up a connection that is not on the server any more", async () => {
    const { id } = await connect();
    server.records.clear();
    const state = await readAiApp(id, server.client());
    expect(state).toMatchObject({ ok: true, app: { gone: true, boards: [{ name: "Alpha", status: "unknown" }, { name: "Beta" }] } });
    expect(await removeAiBoard(id, A, server.client())).toMatchObject({ ok: false, code: "ai_gone" });
    expect(await disconnectAiApp(id, server.client(), true)).toEqual({ ok: true, later: false, gone: true, left: [] });
    await expectClean();
  });

  it("ends a connection whose list does not open", async () => {
    const { id } = await connect();
    for (const [hash, rec] of server.records) server.records.set(hash, { ...rec, list: rec.mine });
    expect(await readAiApp(id, server.client())).toMatchObject({ ok: false, code: "ai_unreadable" });
    expect((await setAiBoard(id, C, "read", server.client())).ok).toBe(false);
    expect((await disconnectAiApp(id, server.client())).ok).toBe(true);
    await expectClean();
  });
});

describe("readAiApp", () => {
  it("asks each board what the app may do there, and no board counts it as a use", async () => {
    const { id } = await connect({ [A]: "edit", [B]: "read", [C]: "read" });
    await updateRoom(A, { name: "Alpha 2" });
    server.rooms.get(B)!.tokens = []; // revoked elsewhere
    server.rooms.delete(C); // burned or expired
    server.requests.length = 0;
    const state = await readAiApp(id, server.client());
    const row = { access: null, lastUsedAt: null, mayChange: true };
    expect(state).toEqual({
      ok: true,
      app: {
        id, name: "Claude", connectedAt: Date.now(), gone: false, lastUsedDay: null, tokenUnseen: false, signedIn: false,
        boards: [
          { ...row, roomId: A, name: "Alpha 2", status: "open", access: "edit" },
          { ...row, roomId: B, name: "Beta", status: "closed" },
          { ...row, roomId: C, name: "Gamma", status: "gone" },
        ],
      },
    });
    expect(server.requests.filter((r) => !r.endsWith("/tokens") && r !== "GET /ai-connection")).toEqual([]);
  });

  it("knows which connected apps have a board, until that ends here or was seen to have ended elsewhere (P3-REVIEW)", async () => {
    const { id } = await connect();
    expect([appsOn(A), appsOn(B), appsOn(C)]).toEqual([["Claude"], ["Claude"], []]);
    server.rooms.get(A)!.tokens = []; // revoked on its board
    breakOn(new RegExp(`GET /rooms/${B}`), "down"); // says nothing about B
    await readAiApp(id, server.client());
    expect([appsOn(A), appsOn(B)]).toEqual([[], ["Claude"]]);
    heal();
    const nameless = await connectAiApp({ name: "", boards: [{ roomId: B, access: "read" }] }, server.client());
    expect(nameless.ok).toBe(true);
    await removeAiBoard(id, B, server.client());
    expect(appsOn(B)).toEqual(["AI app"]);
    await disconnectAiApp(nameless.ok ? nameless.id : "", server.client());
    expect(appsOn(B)).toEqual([]);
    localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
    expect(appsOn(B)).toEqual([]); // nothing to say, and nothing breaks
  });

  it("knows whether an app is signed in, and which tokens belong to an app, also those that another browser added (P3-FIX-10)", async () => {
    const { id } = await connect({ [A]: "edit" });
    const tokenOf = (roomId: string): string => tokens(roomId)[0]?.tokenId ?? "";
    expect(appTokens()).toEqual(new Set([tokenOf(A)]));
    await setAiBoard(id, B, "read", server.client());
    const both = new Set([tokenOf(A), tokenOf(B)]);
    // As in a browser that got the app before the other one added the board.
    const store = JSON.parse(localStorage.getItem("kanished.ai.v1") ?? "") as { known: Record<string, { r: string }[]> };
    store.known[id] = (store.known[id] ?? []).filter((b) => b.r === A);
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    expect(appTokens()).toEqual(new Set([tokenOf(A)]));
    for (const rec of server.records.values()) rec.signedIn = true;
    expect(await readAiApp(id, server.client())).toMatchObject({ ok: true, app: { signedIn: true, connectedAt: Date.now() } });
    expect(appTokens()).toEqual(both);
    server.rooms.get(B)!.tokens = []; // revoked on its board
    await readAiApp(id, server.client());
    expect(appTokens()).toEqual(new Set([tokenOf(A)]));
    await disconnectAiApp(id, server.client());
    expect(appTokens()).toEqual(new Set());
    localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
    expect(appTokens()).toEqual(new Set()); // nothing to say, and nothing breaks
  });

  it("freeName gives a second app of the same name another one, within 40 characters", () => {
    expect(freeName("Claude", [])).toBe("Claude");
    expect(freeName("Claude", ["Claude"])).toBe("Claude 2");
    expect(freeName("Claude", ["Claude 2", "Claude", "Claude 3"])).toBe("Claude 4");
    expect(freeName("", [""])).toBe("");
    const long = "x".repeat(40);
    expect(freeName(long, [long])).toBe(`${"x".repeat(36)} 2`);
  });

  it("a board that cannot be checked does not hide the others", async () => {
    const { id } = await connect({ [A]: "edit", [B]: "read", [C]: "read" });
    await removeRoom(A);
    breakOn(new RegExp(`GET /rooms/${B}`), "down");
    const state = await readAiApp(id, server.client());
    expect(state.ok && state.app.boards).toMatchObject([
      { name: "Alpha", status: "unknown", mayChange: false },
      { name: "Beta", status: "unknown", mayChange: true, message: "Cannot reach the server. Check your connection." },
      { name: "Gamma", status: "open", access: "read" },
    ]);
    breakOn(/./, "down");
    expect(await readAiApp(id, server.client())).toMatchObject({ ok: false, code: "network" });
    expect(await readAiApp(newId(16), server.client())).toMatchObject({ ok: false, code: "ai_gone" });
  });
});

// closeTabIn runs an operation in a tab that closes in the request that matches.
async function closeTabIn(request: RegExp | number, fault: Fault, operation: () => Promise<unknown>): Promise<boolean> {
  const start = server.requests.length;
  server.fault = (r, n) => ((typeof request === "number" ? n === start + request : request.test(r)) ? fault : undefined);
  const closed = new Promise<true>((resolve) => (server.onClosed = () => resolve(true)));
  const didClose = await Promise.race([closed, operation().then(() => false)]);
  if (didClose) locks.closeTab();
  heal();
  return didClose;
}

// Every operation is broken in every one of its requests, in every way. Whatever happens, no board stays
// open that is neither shown nor named, and the next visit leaves nothing behind.
describe("a failure in any request", () => {
  type Operation = (id: string) => Promise<{ ok: boolean; left?: { roomId: string }[] }>;
  const operations: [string, Operation][] = [
    ["connect", () => connectAiApp({ name: "Second", boards: [{ roomId: A, access: "read" }, { roomId: C, access: "edit" }] }, server.client())],
    ["add", (id) => setAiBoard(id, C, "edit", server.client())],
    ["open again", async (id) => {
      server.rooms.get(B)!.tokens = [];
      return setAiBoard(id, B, "edit", server.client());
    }],
    ["change rights", (id) => setAiRights(id, B, "edit", server.client())],
    ["remove", (id) => removeAiBoard(id, A, server.client())],
    ["new token", (id) => newAiAppToken(id, server.client())],
    ["disconnect", (id) => disconnectAiApp(id, server.client())],
  ];
  const faults: [string, Fault][] = [
    ["does not arrive", "down"],
    ["loses its answer", "lost"],
    ["is refused", { status: 507, code: "storage_full" }],
    ["fails on the server", { status: 500, code: "internal" }],
    ["gets a proxy's answer", { status: 502, code: "" }],
    ["gets a proxy's answer although it worked", { status: 502, code: "", done: true }],
    ["is in a tab that closes", "closed"],
    ["is in a tab that closes before the answer", "closed-late"],
  ];

  for (const [name, operation] of operations) {
    it.each(faults)(`${name}: a request %s`, async (_, fault) => {
      // Only request n breaks, or all from n on (a connection that is lost).
      for (const only of [true, false]) {
        for (let n = 0, count = 1; n < count; n++) {
          localStorage.removeItem("kanished.ai.v1");
          server.records.clear();
          for (const room of server.rooms.values()) room.tokens = [];
          const { id } = await connect();
          const from = server.requests.length;
          if (fault === "closed" || fault === "closed-late") {
            const closed = await closeTabIn(n, fault, () => operation(id));
            if (closed) count = n + 2;
            // The next visit can fail as well.
            breakOn(/^DELETE/, { status: 429, code: "rate_limited" });
            await expectNamed((await finishAiSteps(server.client())).left);
            heal();
          } else {
            server.fault = (_r, i) => ((only ? i === from + n : i >= from + n) ? fault : undefined);
            const result = await operation(id);
            if (server.requests.length > from + n) count = n + 2; // request n was made: break the next one too
            await expectNamed(result.left);
            // What the operation says is true: the board it opened has its token.
            if (result.ok && (name === "add" || name === "open again")) await expectOpen(id, name === "add" ? C : B);
            if (!only) await expectNamed((await finishAiSteps(server.client())).left); // still no connection
            heal();
            if (!result.ok && name === "add") {
              // The person tries again, and it stays that way.
              expect(await operation(id)).toMatchObject({ ok: true });
              await finishAiSteps(server.client());
              await expectOpen(id, C);
            }
          }
          // The next visit: right away, and again when nothing can be on its way any more.
          expect((await finishAiSteps(server.client())).left).toEqual([]);
          later(3 * 60_000);
          expect(await finishAiSteps(server.client())).toEqual({ ok: true, left: [] });
          // The connection was deleted, but this browser never heard it: the page offers to remove the app.
          const state = await readAiApp(id, server.client());
          if (name === "disconnect" && state.ok && state.app.gone) {
            expect(await disconnectAiApp(id, server.client(), true)).toMatchObject({ ok: true, left: [] });
          }
          const store = readAiStore();
          expect(store.steps.filter((s) => s.do !== "new-token")).toEqual([]);
          localStorage.setItem("kanished.ai.v1", JSON.stringify({ ...store, steps: [] }));
          await expectClean();
        }
      }
    }, 60_000);
  }

  // expectNamed checks that every open token is shown by the page with what it may do, or that its board
  // is named. The page is read with a working server: what it cannot read, it says.
  async function expectNamed(left: { roomId: string }[] = []): Promise<void> {
    const broken = server.fault;
    heal();
    const shown = new Map<string, string>();
    const apps = listAiApps();
    for (const { id } of apps.ok ? apps.apps : []) {
      const state = await readAiApp(id, server.client());
      const listed = state.ok && !state.app.gone ? await open(id) : { boards: [] };
      for (const board of state.ok ? state.app.boards : []) {
        const t = listed.boards.find((b) => b.r === board.roomId)?.t;
        if (t !== undefined && board.status === "open") shown.set(t, board.access ?? "");
      }
    }
    for (const [roomId, room] of server.rooms) {
      for (const t of room.tokens) if (shown.get(t.tokenId) !== t.rights) expect(left.map((l) => l.roomId)).toContain(roomId);
    }
    server.fault = broken;
  }

  // expectOpen checks that the app reaches a board: its entry has a token that is there.
  async function expectOpen(id: string, roomId: string): Promise<void> {
    const entry = (await open(id)).boards.find((b) => b.r === roomId);
    expect(entry).toBeDefined();
    expect(tokens(roomId).filter((t) => t.tokenId === entry?.t)).toMatchObject([{ rights: "edit" }]);
  }
});

describe("what is stored", () => {
  it("is never written over when a newer version wrote it", async () => {
    for (const newer of [{ v: 2 }, { v: 1, ai: [{ c: "?" }], known: {}, steps: [] }, { v: 1, ai: [], known: {}, steps: [{ do: "other" }] }]) {
      const text = JSON.stringify(newer);
      localStorage.setItem("kanished.ai.v1", text);
      expect(listAiApps()).toMatchObject({ ok: false, code: "list_newer" });
      expect(await connectAiApp({ name: "x", boards: [{ roomId: A, access: "read" }] }, server.client())).toMatchObject({ code: "list_newer" });
      expect(localStorage.getItem("kanished.ai.v1")).toBe(text);
    }
    expect(server.requests).toEqual([]);
  });

  // fillStorage makes a browser at its limit: only what is not larger than before can be written. The
  // known boards of the app are what an earlier visit saw.
  function fillStorage(id: string, known: string[]): void {
    const store = readAiStore();
    store.known[id] = (store.known[id] ?? []).filter((b) => known.includes(b.r));
    localStorage.setItem("kanished.ai.v1", JSON.stringify(store));
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (value.length > (this.getItem(key)?.length ?? 0)) throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    });
  }

  it("a full storage never keeps a person from ending access", async () => {
    const { id } = await connect({ [A]: "edit", [B]: "read", [C]: "read" });
    fillStorage(id, [B, C]);
    try {
      expect(await removeAiBoard(id, A, server.client())).toEqual({ ok: true, later: false, left: [] });
      expect(tokens(A)).toEqual([]);
      // Opening one still needs a step that is saved first.
      expect(await setAiBoard(id, A, "read", server.client())).toMatchObject({ ok: false, code: "browser_storage" });
      expect(tokens(A)).toEqual([]);
      expect(await disconnectAiApp(id, server.client())).toEqual({ ok: true, later: false, left: [] });
    } finally {
      vi.restoreAllMocks();
    }
    await expectClean();
  });

  it("a full storage does not keep “End access” from closing a board that the list has", async () => {
    const { id } = await connect({ [A]: "edit", [B]: "read" });
    await closeTabIn(/PUT/, "closed-late", () => setAiBoard(id, C, "read", server.client()));
    fillStorage(id, [A, B, C]);
    try {
      expect(await finishAiSteps(server.client(), true)).toEqual({ ok: true, left: [] });
      expect(tokens(C)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
    await expectClean();
  });

  it("reads as empty when it is no JSON", () => {
    localStorage.setItem("kanished.ai.v1", "{");
    expect(listAiApps()).toEqual({ ok: true, apps: [] });
  });
});
