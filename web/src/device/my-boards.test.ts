// The person's list over the whole way: two browsers of one person, their storage, the sealed list and a
// server that breaks on request. The rules alone are tested in code-rules.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importKey } from "../crypto/aead";
import { b64u, fromB64u } from "../crypto/b64u";
import { codeAuth, codeListKey, formatCode, newCode, parseCode } from "../crypto/code";
import { formatLink, parseLink } from "../crypto/link";
import { openMyBoards, sealMyBoards } from "../crypto/my-boards";
import type { MyAi, MyBoards } from "../crypto/my-boards";
import { recordId, sealRecord } from "../crypto/record";
import { hashSecret, newSecret } from "../crypto/secrets";
import { FakeLocks, FakeServer, watchWrites } from "../testutil/ai-server";
import type { Fault } from "../testutil/ai-server";
import { waitUntil } from "../testutil/wait";
import { renderRoomClosed } from "../views/room-closed";
import { aiAuth, aiWrapKey, openListKey, parseAiToken } from "../crypto/ai";
import { openAiList } from "../crypto/ai-list";
import {
  aiTokenShown, connectAiApp, disconnectAiApp, finishAiSteps, listAiApps, newAiAppToken, readAiApp, removeAiBoard, setAiBoard, setAiRights,
} from "./ai";
import { changeAiStore, planNewSecrets, readAiStore, takeSecret } from "./ai-store";
import { CHANGED, changeCode, CODE_KEY, noteChange, readCode } from "./code";
import type { CodeStore } from "./code";
import { EMPTY, linkInUse } from "./code-rules";
import { forgetAnswers, linkFromList } from "./code-sync";
import {
  boardKept,
  codeState,
  copyBoards,
  createCode,
  deleteList,
  isOnlyHere,
  joinDeviceBoards,
  lookUpCode,
  markCodeSaved,
  prepareNewCode,
  sentCode,
  shownCode,
  startMyBoards,
  stopCode,
  syncMyBoards,
  useCode,
  useNewCode,
  watchMyBoards,
} from "./my-boards";
import type { CodeState, FoundList, NewCode } from "./my-boards";
import { changeRooms, getRoom, listRooms, removeRoom, ROOMS_KEY, saveRoom, updateRoom } from "./rooms";
import type { DeviceRole, DeviceRoom } from "./rooms";

type Secrets = Record<DeviceRole, Uint8Array>;

const id = (i: number): string => b64u(new Uint8Array(16).fill(1).fill(i, 0, 1));
const [A, B, C, D] = [id(1), id(2), id(3), id(4)] as [string, string, string, string];
const KEY = new Uint8Array(32).fill(7);
const T0 = 1_800_000_000_000;

let server: FakeServer;
let secrets: Map<string, Secrets>;
let laptop: Device;
let phone: Device;

// Device is one browser of the person: what it stores and its locks.
class Device {
  readonly locks = new FakeLocks();
  stored: [string, string][] = [];
}
let current: Device | null = null;

const read = (): [string, string][] => Object.keys(localStorage).map((k) => [k, localStorage.getItem(k) ?? ""]);
function load(device: Device | null): void {
  if (current !== null) current.stored = read();
  localStorage.clear();
  for (const [k, v] of device?.stored ?? []) localStorage.setItem(k, v);
  vi.stubGlobal("navigator", { locks: device?.locks });
  forgetAnswers();
  current = device;
}

// on runs work in one browser. It may be called while the other browser waits for the server.
async function on<T>(device: Device, work: () => T | Promise<T>): Promise<T> {
  const other = current;
  load(device);
  try {
    return await work();
  } finally {
    load(other);
  }
}

let writes: ReturnType<typeof watchWrites>;

beforeEach(() => {
  writes = watchWrites(() => (navigator.locks === undefined ? undefined : current?.locks));
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  server = new FakeServer();
  secrets = new Map();
  laptop = new Device();
  phone = new Device();
});
afterEach(() => {
  current = null;
  vi.restoreAllMocks();
  writes.stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  expect(writes.unlocked).toEqual([]); // whatever the test did: no write that another tab can undo
});

const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
const breakOn = (request: RegExp, fault: Fault): void => {
  server.fault = (r) => (request.test(r) ? fault : undefined);
};
const breakOnce = (request: RegExp, fault: Fault): void => {
  server.fault = (r) => {
    if (!request.test(r)) return undefined;
    heal();
    return fault;
  };
};
const heal = (): void => {
  server.fault = () => undefined;
};
// during runs work once, while a request is on its way.
const during = (request: RegExp, work: () => Promise<unknown>): void => {
  server.before = async (r) => {
    if (!request.test(r)) return;
    server.before = () => {};
    await work();
  };
};
// prepare makes a new code that can take the place of the one in use.
const prepare = async (): Promise<NewCode> => {
  const got = await prepareNewCode();
  if (!got.ok) throw new Error(got.code);
  const { id: list, old, code } = got;
  return { id: list, old, code };
};
// asked returns the requests that work makes.
async function asked(work: () => Promise<unknown>): Promise<string[]> {
  const n = server.requests.length;
  await work();
  return server.requests.slice(n);
}

// makeRoom makes a board on the server; reset replaces one of its links.
async function makeRoom(roomId: string): Promise<void> {
  const links = { owner: newSecret(), edit: newSecret(), view: newSecret() };
  secrets.set(roomId, links);
  await server.addRoom(roomId, links);
}
async function reset(roomId: string, role: "edit" | "view"): Promise<void> {
  const links = secrets.get(roomId) as Secrets;
  const room = server.rooms.get(roomId);
  room?.links.delete(await hashSecret(links[role]));
  links[role] = newSecret();
  room?.links.set(await hashSecret(links[role]), role);
}
const linkOf = (roomId: string, role: DeviceRole): string =>
  formatLink({ host: location.origin, roomId, key: KEY, secret: secrets.get(roomId)?.[role] ?? newSecret() });

// open opens a board by a link in this browser, as views/room.ts does.
async function open(roomId: string, role: DeviceRole = "owner", name = `Board ${roomId.slice(0, 2)}`): Promise<void> {
  later(1000);
  const before = getRoom(roomId);
  const link = linkOf(roomId, role);
  if (before !== null) expect(await updateRoom(roomId, { link, role }, true)).toBe(true);
  else {
    expect(await saveRoom({
      roomId, host: location.origin, link, role, name, memberId: b64u(newSecret().subarray(0, 8)), memberName: role === "view" ? "" : "Ana Maria",
      joined: role !== "view", ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: Date.now(), lastOpenedAt: Date.now(),
    })).toBe(true);
  }
}
const here = (): string[] => listRooms().map((r) => r.roomId).sort();
const secretHere = (roomId: string): string => b64u(parseLink(getRoom(roomId)?.link ?? "").secret);
const works = (roomId: string, role: DeviceRole): string => b64u(secrets.get(roomId)?.[role] ?? newSecret());

const sync = () => syncMyBoards(server.client());
const copy = (found: FoundList) => copyBoards(found, server.client());
async function must(answer: Promise<{ ok: boolean }>): Promise<void> {
  expect(await answer).toMatchObject({ ok: true });
}

// sealed opens the list of a code on the server with nothing but the code.
async function keys(code: string): Promise<{ key: CryptoKey; rec: string; hash: string }> {
  const p = await parseCode(code);
  const auth = await codeAuth(p);
  return { key: await importKey(await codeListKey(p)), rec: await recordId(auth), hash: await hashSecret(auth) };
}
async function listOf(code: string | null): Promise<MyBoards> {
  const { key, rec, hash } = await keys(code ?? "");
  return openMyBoards(key, rec, server.lists.get(hash)?.list ?? "");
}
const listed = async (code: string | null): Promise<string[]> =>
  (await listOf(code)).boards.filter((b) => linkInUse(b) !== null).map((b) => b.r).sort();
// put stores a list on the server the way another browser does.
async function put(code: string, list: MyBoards): Promise<void> {
  const { key, rec, hash } = await keys(code);
  server.lists.set(hash, { version: (server.lists.get(hash)?.version ?? 0) + 1, list: await sealMyBoards(key, rec, list) });
}

async function look(code: string): Promise<FoundList> {
  const got = await lookUpCode(code, server.client());
  if (!got.ok || got.same) throw new Error("not found");
  return got.found;
}
// enter makes the code of another browser the one of this browser.
async function enter(code: string, evenUnsent = false): Promise<void> {
  await must(useCode(await look(code), { evenUnsent }, server.client()));
}

// pair gives both browsers the same code: the laptop makes it from boards A and B.
async function pair(): Promise<string> {
  for (const r of [A, B, C, D]) await makeRoom(r);
  const code = await on(laptop, async () => {
    await open(A);
    await open(B, "edit");
    await must(createCode(server.client()));
    await markCodeSaved(codeState().id);
    return shownCode() ?? "";
  });
  await on(phone, () => enter(code));
  return code;
}
const both = async (work: () => unknown): Promise<void> => {
  for (const d of [laptop, phone]) await on(d, async () => void (await work()));
};
// calm syncs until everything arrived, and expects that nothing more is written then.
async function calm(): Promise<void> {
  for (let i = 0; i < 3; i++) await both(() => must(sync()));
  const more = await asked(() => both(() => must(sync())));
  expect(more).toEqual(["GET /my-boards", "GET /my-boards"]);
}

const app = (i: number, over: Partial<MyAi> = {}): MyAi => ({ c: id(100 + i), x: [i, b64u(new Uint8Array(32).fill(i))], n: `App ${i}`, u: "", at: i, ...over });
const addApp = (a: MyAi, ...rooms: string[]): void =>
  changeAiStore((s) => {
    s.ai.push(a);
    s.known[a.c] = rooms.map((r) => ({ r, t: "AAAAAAAAAAA", n: "" }));
  });
// known makes the server know the secret of an app.
async function known(a: MyAi): Promise<void> {
  const connectionId = a.c;
  server.records.set(await hashSecret(await aiAuth(fromB64u(a.x[1]))), { connectionId, version: 1, tokenHash: a.c, wrapped: "AAAA", mine: "AAAA", list: "AAAA", lastUsedDay: null, signedIn: false });
}
// appNames are the AI apps that stay in this browser while a code is in use.
const appNames = (): string[] => codeState().onlyHere.apps.map((a) => a.name);
const appsHere = (): string[] => readAiStore().ai.filter((a) => a.off !== true).map((a) => a.c).sort();

// failWrites makes this browser refuse to write one key, as a full storage does.
function failWrites(key: string, from = 0): void {
  const set = Storage.prototype.setItem;
  let n = 0;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, value: string) {
    if (k === key && n++ >= from) throw new DOMException("full", "QuotaExceededError");
    set.call(this, k, value);
  });
}

describe("two browsers with one code", () => {
  it("the second one gets every board, with its link, name and member", async () => {
    const code = await pair();
    const mine = await on(laptop, () => listRooms());
    await on(phone, () => {
      expect(here()).toEqual([A, B]);
      for (const room of mine) {
        const { link, role, name, memberId, memberName, joined } = room;
        expect(getRoom(room.roomId)).toMatchObject({ link, role, name, memberId, memberName, joined, ownerKeyReminderOff: true });
      }
      expect(codeState()).toEqual({
        id: readCode()?.id, state: "on", saved: true, changing: false, refused: null, boards: 2, waiting: 0, onlyHere: { boards: [], apps: [] }, problem: null,
      });
      expect(shownCode()).toBe(code);
      expect([boardKept(A), boardKept(C), isOnlyHere(A)]).toEqual(["yes", "no", false]);
    });
  });

  it("boards that are added, renamed and removed on one follow on the other, also after a time offline", async () => {
    const code = await pair();
    server.fault = () => "down";
    await on(laptop, async () => {
      await open(C);
      await removeRoom(A);
      expect(await sync()).toMatchObject({ ok: false, code: "network" });
      expect(codeState()).toMatchObject({ waiting: 2, problem: { code: "network" } });
      expect(here()).toEqual([B, C]);
    });
    await on(phone, async () => {
      await open(D, "view");
      await updateRoom(B, { name: "Garden" });
      await sync();
    });
    heal();
    await calm();
    await both(() => {
      expect(here()).toEqual([B, C, D]);
      expect(getRoom(B)?.name).toBe("Garden");
      expect(codeState()).toMatchObject({ waiting: 0, problem: null });
    });
    expect(await listed(code)).toEqual([B, C, D]);

    await on(laptop, () => open(A)); // removed, and opened again by its link
    await calm();
    await both(() => expect(here()).toEqual([A, B, C, D]));
  });

  it("asks once when nothing is new, and writes 205 removed boards once", async () => {
    const code = await pair();
    expect(await asked(() => on(phone, sync))).toEqual(["GET /my-boards"]);
    const { key, rec, hash } = await keys(code);
    const gone = Array.from({ length: 205 }, (_, i) => ({ r: b64u(new Uint8Array(16).fill(i)), at: i }));
    const text = JSON.stringify({ ...(await listOf(code)), gone });
    server.lists.set(hash, { version: 9, list: await sealRecord(key, rec, "my-boards", text) });
    expect(await asked(() => on(phone, sync))).toEqual(["GET /my-boards", "PUT /my-boards"]);
    expect((await listOf(code)).gone).toHaveLength(200);
    await calm();
  });

  it("reads again when the other one was faster, at most 5 times", async () => {
    const code = await pair();
    await on(laptop, () => open(C));
    during(/PUT/, () => on(phone, async () => {
      await open(D);
      await must(sync());
    }));
    await on(laptop, () => must(sync()));
    expect(await listed(code)).toEqual([A, B, C, D]);

    await on(laptop, () => updateRoom(C, { name: "New" }));
    server.before = async (r) => {
      if (r.startsWith("PUT")) for (const l of server.lists.values()) l.version++;
    };
    await on(laptop, async () => {
      const requests = await asked(async () => expect(await sync()).toMatchObject({ ok: false, code: "conflict" }));
      expect(requests.filter((r) => r.startsWith("PUT"))).toHaveLength(6);
      expect([codeState().waiting, getRoom(C)?.name]).toEqual([1, "New"]);
      server.before = () => {};
      await must(sync());
      expect(codeState().waiting).toBe(0);
    });
    await calm();
    await on(phone, () => expect(getRoom(C)?.name).toBe("New"));
  });

  it("a change while the list is on its way is not lost", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      during(/PUT/, async () => {
        await updateRoom(C, { name: "Later" });
        await open(D);
      });
      await must(sync());
      expect(codeState().waiting).toBe(2);
      during(/PUT/, () => removeRoom(D)); // opened a moment ago, and that is in the list now
      await must(sync());
      expect([codeState().waiting, here()]).toEqual([1, [A, B, C]]);
      await must(sync());
      expect(codeState().waiting).toBe(0);
    });
    expect(await listed(code)).toEqual([A, B, C]);
    await calm();
    await on(phone, () => expect([getRoom(C)?.name, here()]).toEqual(["Later", [A, B, C]]));
  });

  it("a change while the first list is on its way is not lost, although nothing noted what is in that", async () => {
    for (const r of [A, B]) await makeRoom(r);
    await on(laptop, async () => {
      await open(A);
      await open(B);
      during(/POST/, async () => {
        await removeRoom(A);
        await updateRoom(B, { name: "Garden" });
      });
      await must(createCode(server.client()));
      await must(sync());
      expect([here(), getRoom(B)?.name, codeState().waiting]).toEqual([[B], "Garden", 0]);
      const list = await listOf(shownCode());
      expect(list.boards.map((b) => [b.r, b.n?.[1]])).toEqual([[B, "Garden"]]);
    });
  });

  it.each(["conflict", "in between"])("a new name keeps no board that another device removed (%s)", async (how) => {
    const code = await pair();
    await on(phone, async () => {
      await removeRoom(B);
      await must(sync());
    });
    await on(laptop, async () => {
      const rename = (): Promise<boolean> => updateRoom(B, { name: "Garden" });
      await open(C);
      if (how === "in between") during(/PUT/, rename);
      else {
        await rename();
        breakOnce(/PUT/, { status: 409, code: "conflict" });
      }
      await must(sync());
      await must(sync());
      expect([here(), readCode()?.only, codeState().waiting]).toEqual([[A, C], [], 0]);
    });
    expect(await listed(code)).toEqual([A, C]);
  });

  it.each([true, false])("two syncs at once in one browser run one after the other (locks: %s)", async (locks) => {
    await pair();
    await on(laptop, async () => {
      if (!locks) vi.stubGlobal("navigator", {});
      await open(C);
      expect(await asked(() => Promise.all([sync(), sync()]))).toEqual(["GET /my-boards", "PUT /my-boards", "GET /my-boards"]);
    });
  });

  it.each<Fault>(["lost", "late", "short", { status: 502, code: "bad_response", done: true }])(
    "an answer that does not arrive (%j) loses no change and ends calm", async (fault) => {
      const code = await pair();
      await on(laptop, async () => {
        await open(C);
        await removeRoom(A);
        breakOnce(/PUT/, fault);
        await must(sync());
        await server.arrive();
      });
      await calm();
      expect(await listed(code)).toEqual([B, C]);
      await on(phone, () => expect(here()).toEqual([B, C]));
    });

  // loseAnswer lets a request arrive, but not its answer, and nothing after it.
  const loseAnswer = (request: RegExp): void => {
    let sent = false;
    server.fault = (r) => {
      if (sent) return "down";
      sent = request.test(r);
      return sent ? "lost" : undefined;
    };
  };

  it("after an answer that got lost the newest thing that the person did on this device wins", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      loseAnswer(/PUT/);
      expect(await sync()).toMatchObject({ ok: false, code: "network" });
      await removeRoom(C);
      heal();
      await must(sync());
      expect([here(), readCode()?.sending]).toEqual([[A, B], undefined]);

      await updateRoom(B, { name: "Gardn" });
      loseAnswer(/PUT/);
      await sync();
      await updateRoom(B, { name: "Garden" });
      heal();
      await must(sync());
      expect(getRoom(B)?.name).toBe("Garden");

      // The removal comes while the list is read again.
      await open(D);
      breakOnce(/PUT/, "lost");
      during(/PUT/, async () => during(/GET/, () => removeRoom(D)));
      await must(sync());
      await must(sync());
      expect(here()).toEqual([A, B]);

      // Two answers in a row.
      await open(C);
      loseAnswer(/PUT/);
      await sync();
      await updateRoom(C, { name: "One" });
      loseAnswer(/PUT/);
      await sync();
      await removeRoom(C);
      heal();
      await must(sync());
      expect(here()).toEqual([A, B]);
    });
    await calm();
    expect(await listed(code)).toEqual([A, B]);
    await on(phone, () => expect([here(), getRoom(B)?.name]).toEqual([[A, B], "Garden"]));
  });

  it("the same for the answer to the first list", async () => {
    for (const r of [A, B]) await makeRoom(r);
    await on(laptop, async () => {
      await open(A);
      await open(B);
      loseAnswer(/POST/);
      expect(await createCode(server.client())).toMatchObject({ ok: false, code: "network" });
      expect(codeState().state).toBe("pending");
      await removeRoom(A);
      heal();
      await must(sync());
      expect([here(), await listed(shownCode())]).toEqual([[B], [B]]);
    });
  });

  it("a removal after a lost answer still gives way to another device that opened the board since", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      loseAnswer(/PUT/);
      await sync();
      heal();
    });
    await on(phone, async () => {
      await must(sync());
      await open(C);
      await must(sync());
    });
    await on(laptop, async () => {
      await removeRoom(C);
      await must(sync());
      expect(here()).toEqual([A, B, C]);
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it("a tab that closes at any point of a sync loses nothing", async () => {
    const code = await pair();
    for (const [i, fault] of (["closed", "closed-late"] as const).entries()) {
      const roomId = [C, D][i] ?? "";
      await on(laptop, async () => {
        await open(roomId);
        breakOnce(/PUT/, fault);
        const closed = new Promise<void>((done) => (server.onClosed = done));
        void sync();
        await closed;
        laptop.locks.closeTab();
      });
      await calm();
      expect(await listed(code)).toContain(roomId);
    }
  });
});

describe("what the server has is not what it should be", () => {
  it("an answer that ends early is read again, and one that stays bad changes nothing", async () => {
    await pair();
    await on(laptop, async () => {
      breakOnce(/GET/, "short");
      await must(sync());
      const before = read();
      breakOn(/GET/, "short");
      expect(await sync()).toMatchObject({ ok: false, code: "bad_response" });
      breakOn(/GET/, { status: 404, code: "bad_response" }); // the page of a proxy
      expect(await sync()).toMatchObject({ ok: false });
      expect(codeState().state).toBe("on");
      expect(read()).toEqual(before);
    });
  });

  it("a damaged, newer or very deep list is never written over", async () => {
    const code = await pair();
    const { key, rec, hash } = await keys(code);
    const deep = `${"[".repeat(10_000)}${"]".repeat(10_000)}`;
    const texts = ["{}", JSON.stringify({ ...EMPTY, v: 2 }), `{"v":1,"boards":[],"gone":[],"ai":[],"x":${deep}}`];
    const blobs = [...(await Promise.all(texts.map((t) => sealRecord(key, rec, "my-boards", t)))), "AAAA"];
    for (const list of blobs) {
      server.lists.set(hash, { version: 9, list });
      await on(laptop, async () => {
        await updateRoom(A, { name: `n${blobs.indexOf(list)}` });
        const before = read();
        expect(await asked(async () => expect(await sync()).toMatchObject({ ok: false, code: "list_newer" }))).toEqual(["GET /my-boards"]);
        expect(read()).toEqual(before);
        expect(here()).toEqual([A, B]);
      });
      expect(server.lists.get(hash)?.list).toBe(list);
    }
  });

  it("an older copy from a restored server is repaired from this browser", async () => {
    const code = await pair();
    const backup = server.backup();
    await on(laptop, async () => {
      await open(C);
      await removeRoom(B);
      await must(sync());
    });
    server.restore(backup);
    expect(await listed(code)).toEqual([A, B]);
    await on(laptop, () => must(sync()));
    expect(await listed(code)).toEqual([A, C]);
    await calm();
    await on(phone, () => expect(here()).toEqual([A, C]));
  });

  it("damaged rooms of this browser come back from the list", async () => {
    await pair();
    await on(laptop, async () => {
      localStorage.setItem(ROOMS_KEY, "{");
      await must(sync());
      expect(here()).toEqual([A, B]);
    });
  });

  it("a full list says so, writes nothing and still brings the boards of others", async () => {
    const code = await pair();
    const list = await listOf(code);
    const more = Array.from({ length: 198 }, (_, i) => ({ r: b64u(new Uint8Array(16).fill(2).fill(i, 3, 4)), k: b64u(KEY), l: { edit: [T0, b64u(newSecret())] as [number, string] } }));
    await put(code, { ...list, boards: [...list.boards, ...more] });
    await on(laptop, async () => {
      await open(C);
      expect(await asked(async () => expect(await sync()).toMatchObject({ ok: false, code: "list_full" }))).toEqual(["GET /my-boards"]);
      expect(codeState()).toMatchObject({ boards: 200, waiting: 1, problem: { code: "list_full" } });
      expect(here()).toHaveLength(201);
      await removeRoom(B);
      await must(sync());
      expect(codeState()).toMatchObject({ boards: 200, waiting: 0, problem: null });
    });
    expect(await listed(code)).toContain(C);
  });
});

describe("links", () => {
  it("a link from the list is taken when it works and may do as much; a refused one is asked for once", async () => {
    const code = await pair();
    const member = await on(phone, () => getRoom(B)?.memberId);
    await on(laptop, async () => {
      await open(B); // the owner link
      await must(sync());
    });
    const requests = await asked(() => on(phone, async () => {
      await must(sync());
      expect([getRoom(B)?.role, secretHere(B), getRoom(B)?.memberId]).toEqual(["owner", works(B, "owner"), member]);
    }));
    expect(requests).toEqual(["GET /my-boards", `GET /rooms/${B}`]);

    await on(laptop, async () => {
      await open(C, "edit");
      await must(sync());
    });
    await on(phone, () => must(sync()));
    const list = await listOf(code);
    const dead = (): [number, string] => [Date.now() + 5, b64u(newSecret())];
    await put(code, { ...list, boards: list.boards.map((b) => ({ ...b, l: b.r === C ? { edit: dead() } : { ...b.l, owner: dead() } })) });
    await on(phone, async () => {
      // An owner link cannot be reset, so the server is not even asked for another one.
      expect(await asked(async () => (await sync(), await sync()))).toEqual(["GET /my-boards", `GET /rooms/${C}`, "GET /my-boards"]);
      expect([secretHere(B), secretHere(C)]).toEqual([works(B, "owner"), works(C, "edit")]);
    });
  });

  it("a better link of a sync brings the name and the member of the browser that joined with it", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "view");
      await enter(code);
      await must(joinDeviceBoards(codeState(), server.client()));
      expect(getRoom(C)).toMatchObject({ role: "view", joined: false, memberName: "" });
    });
    const member = await on(laptop, async () => {
      await open(C, "edit"); // and joins with a name
      await must(sync());
      return getRoom(C)?.memberId;
    });
    await on(tablet, async () => {
      await must(sync());
      expect(getRoom(C)).toMatchObject({ role: "edit", joined: true, memberName: "Ana Maria", memberId: member });
      expect(secretHere(C)).toBe(works(C, "edit"));
    });
  });

  it("a server that calls a view link an owner link changes nothing", async () => {
    const code = await pair();
    const list = await listOf(code);
    const view = [Date.now(), works(B, "view")] as [number, string];
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view } } : b)) });
    const old = works(B, "edit");
    await reset(B, "edit");
    server.rooms.get(B)?.links.set(await hashSecret(fromB64u(works(B, "view"))), "owner");
    await on(phone, async () => {
      const failed = { host: location.origin, roomId: B, key: KEY, secret: fromB64u(old) };
      expect(await linkFromList(failed, server.client())).toBeNull();
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["edit", old]);
      changeRooms((rooms) => rooms.map((r) => (r.roomId === B ? { ...r, link: linkOf(B, "edit"), role: "view" as const } : r)));
      const only = await listOf(code);
      await put(code, { ...only, boards: only.boards.map((b) => (b.r === B ? { ...b, l: { view } } : b)) });
      changeCode((s) => (s.list = EMPTY));
      await must(sync());
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["view", works(B, "edit")]);
    });
  });

  it("a lower link of the list never replaces the one of this device", async () => {
    await pair();
    await on(phone, () => changeRooms((rooms) => rooms.map((r) => (r.roomId === B ? { ...r, link: linkOf(B, "owner"), role: "owner" as const } : r))));
    await on(phone, () => must(sync()));
    await on(phone, () => expect(getRoom(B)?.role).toBe("owner"));
    await calm();
    await on(laptop, () => expect(getRoom(B)?.role).toBe("owner")); // the list was healed by it
  });

  it.each([["works", true], ["is refused", false]])("two links of one role, and the one that was noted first %s", async (_, first) => {
    const code = await pair();
    const old = works(B, "edit");
    await on(phone, () => open(B, "edit")); // noted, not sent
    if (!first) await reset(B, "edit");
    const list = await listOf(code);
    const other = first ? b64u(newSecret()) : works(B, "edit");
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { edit: [Date.now(), other] } } : b)) });

    breakOn(/rooms/, { status: 500, code: "internal" });
    await on(phone, async () => {
      await open(D);
      await must(sync());
      expect(codeState().waiting).toBe(1); // nobody knows: this board waits, the other one does not
    });
    expect(await listed(code)).toContain(D);
    heal();
    await on(phone, async () => {
      await must(sync());
      expect(codeState().waiting).toBe(0);
      expect(secretHere(B)).toBe(first ? old : works(B, "edit"));
    });
    expect((await listOf(code)).boards.find((b) => b.r === B)?.l.edit?.[1]).toBe(first ? old : works(B, "edit"));
  });

  it("a join link of the list that is refused gives way to the view link of this device, once and for every browser", async () => {
    const code = await pair();
    const dead = works(B, "edit");
    await reset(B, "edit");
    const tablet = new Device();
    const requests = await on(tablet, async () => {
      await open(B, "view");
      return asked(async () => {
        await enter(code);
        expect([isOnlyHere(B), boardKept(B), codeState().waiting, getRoom(B)?.role, secretHere(B)]).toEqual([false, "yes", 0, "view", works(B, "view")]);
      });
    });
    expect(requests.filter((r) => r.startsWith("PUT") || r.includes("rooms"))).toEqual(["PUT /my-boards", `GET /rooms/${B}`, `GET /rooms/${B}`, "PUT /my-boards"]);
    expect((await listOf(code)).boards.find((b) => b.r === B)?.l).toEqual({ edit: [expect.any(Number), ""], view: [expect.any(Number), works(B, "view")] });
    // Two browsers still have the dead link, and nobody writes any more, also after every page was loaded again.
    await calm();
    for (let i = 0; i < 2; i++) for (const d of [tablet, laptop, phone]) expect(await asked(() => on(d, () => must(sync())))).toEqual(["GET /my-boards"]);
    await on(phone, () => expect(secretHere(B)).toBe(dead));
    await on(new Device(), async () => {
      await enter(code);
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["view", works(B, "view")]);
    });
    // The new join link comes in as always.
    await on(laptop, () => open(B, "edit"));
    await calm();
    await on(tablet, async () => {
      await must(sync());
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["edit", works(B, "edit")]);
    });
    expect(await asked(() => on(tablet, sync))).toEqual(["GET /my-boards"]);
  });

  it("a refused link of the list stays when it is an owner link, when nobody knows, or when this device has no better one", async () => {
    const code = await pair();
    const owner = [Date.now(), b64u(newSecret())] as [number, string];
    const tablet = new Device();
    await on(tablet, () => open(B, "view"));
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, owner } } : b)) });
    const links = async () => (await listOf(code)).boards.find((b) => b.r === B)?.l;
    await on(tablet, async () => {
      await enter(code);
      await must(sync());
      expect(codeState().waiting).toBe(0);
    });
    expect((await links())?.owner?.[1]).toBe(owner[1]);
    expect((await links())?.view).toBeUndefined();

    await put(code, list);
    await reset(B, "edit");
    await on(tablet, async () => {
      changeCode((s) => (s.list = list));
      let n = 0;
      server.fault = (r) => (r.includes("rooms") && ++n === 2 ? { status: 500, code: "internal" } : undefined); // for its own link
      await must(sync());
      expect([n, (await links())?.view]).toEqual([2, undefined]);
      heal();
      await must(sync()); // so both are asked for again
      expect((await links())?.view?.[1]).toBe(works(B, "view"));
    });

    await put(code, list);
    await reset(B, "view"); // both are dead
    await on(tablet, async () => {
      changeCode((s) => (s.list = list));
      expect((await asked(() => must(sync()))).filter((r) => r.startsWith("PUT"))).toEqual([]);
    });
  });

  it("a board that is only here follows the list when its own link does not work any more", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "edit");
      await enter(code);
      expect(isOnlyHere(C)).toBe(true);
    });
    await reset(C, "edit");
    await on(phone, async () => {
      await open(C, "edit");
      await must(sync());
    });
    await on(tablet, async () => {
      breakOn(/GET .rooms/, { status: 429, code: "rate_limited" }); // nobody knows
      await must(sync());
      expect(isOnlyHere(C)).toBe(true);
      heal();
      await must(sync());
      expect([isOnlyHere(C), secretHere(C), codeState().waiting]).toEqual([false, works(C, "edit"), 0]);
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it.each(["only here", "while the code is entered"])("a dead join link gives way to the view link of the list, and never gets into the list (%s)", async (when) => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "edit");
      if (when === "only here") await enter(code);
    });
    await on(phone, async () => {
      await open(C, "view");
      await must(sync());
    });
    await reset(C, "edit");
    await on(tablet, async () => {
      if (when === "only here") {
        breakOn(/GET .rooms/, { status: 429, code: "rate_limited" }); // nobody knows
        await must(sync());
        expect([isOnlyHere(C), getRoom(C)?.role]).toEqual([true, "edit"]);
        heal();
        await must(sync());
      } else await enter(code);
      expect([isOnlyHere(C), getRoom(C)?.role, secretHere(C)]).toEqual([false, "view", works(C, "view")]);
      await must(joinDeviceBoards(codeState(), server.client()));
      await must(sync());
    });
    expect((await listOf(code)).boards.find((b) => b.r === C)?.l).toEqual({ view: [expect.any(Number), works(C, "view")] });
    await calm();
  });

  it("the same when this browser could not save the rooms while the code was entered", async () => {
    const code = await pair();
    await on(phone, async () => {
      await open(C, "view");
      await must(sync());
    });
    const tablet = new Device();
    await on(tablet, () => open(C, "edit"));
    await reset(C, "edit");
    await on(tablet, async () => {
      failWrites(ROOMS_KEY);
      await enter(code);
      expect([codeState().problem?.code, getRoom(C)?.role]).toEqual(["code_storage", "edit"]);
      vi.restoreAllMocks();
      await must(sync());
      expect([getRoom(C)?.role, secretHere(C), isOnlyHere(C)]).toEqual(["view", works(C, "view"), false]);
      await must(sync());
      expect([boardKept(C), await asked(() => must(sync()))]).toEqual(["yes", ["GET /my-boards"]]);
    });
    expect((await listOf(code)).boards.find((b) => b.r === C)?.l).toEqual({ view: [expect.any(Number), works(C, "view")] });
    await calm();
  });

  it.each([["works", true], ["is refused", false]])("a link of a higher role that nothing noted is asked for before it is sent, and it %s", async (_, good) => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C, "view");
      await must(sync());
      const link = linkOf(C, "edit");
      if (!good) await reset(C, "edit");
      changeRooms((rooms) => rooms.map((r) => (r.roomId === C ? { ...r, role: "edit" as const, link } : r)));
      breakOn(/GET .rooms/, { status: 429, code: "rate_limited" }); // nobody knows: it waits
      await must(sync());
      expect([Object.keys((await listOf(code)).boards.find((b) => b.r === C)?.l ?? {}), boardKept(C)]).toEqual([["view"], "soon"]);
      heal();
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards", `GET /rooms/${C}`, ...(good ? ["PUT /my-boards"] : [])]);
      expect([getRoom(C)?.role, boardKept(C), codeState().waiting]).toEqual([good ? "edit" : "view", "yes", 0]);
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);
    });
  });

  it.each(["edit", "owner"] as const)("a board that is only here stays so while its link may do more than the one of the list: %s", async (role) => {
    const code = await pair();
    await on(phone, async () => {
      await open(C, "view");
      await must(sync());
    });
    await on(new Device(), async () => {
      await open(C, role);
      const requests = await asked(async () => {
        await enter(code);
        await must(sync());
        forgetAnswers();
        await must(sync());
      });
      expect(requests.filter((r) => r.includes("rooms"))).toEqual(role === "owner" ? [] : Array(3).fill(`GET /rooms/${C}`));
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);
      expect([isOnlyHere(C), secretHere(C)]).toEqual([true, works(C, role)]);
    });
  });

  it("a board that is only here stays so while its link works; that is asked once", async () => {
    const code = await pair();
    await on(phone, async () => {
      await open(C, "edit");
      await must(sync());
    });
    await reset(C, "edit");
    await on(new Device(), async () => {
      await open(C, "edit");
      await enter(code);
      await must(sync());
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);
      expect([isOnlyHere(C), secretHere(C)]).toEqual([true, works(C, "edit")]);
    });
  });

  it.each([["is refused", true], ["cannot be checked", false]])("a board that another device removed, whose own link %s here", async (_, known) => {
    await pair();
    await reset(B, "edit");
    await on(phone, async () => {
      await open(B, "edit");
      await must(sync());
    });
    await on(laptop, async () => {
      breakOn(/GET .rooms/, { status: 429, code: "rate_limited" });
      await must(sync());
      heal();
      expect(secretHere(B)).not.toBe(works(B, "edit"));
    });
    await on(phone, async () => {
      await removeRoom(B);
      await must(sync());
    });
    await on(laptop, async () => {
      if (!known) breakOn(/GET .rooms/, { status: 429, code: "rate_limited" });
      await must(sync());
      heal();
      await must(sync());
      expect([here(), isOnlyHere(B)]).toEqual(known ? [[A], false] : [[A, B], true]);
    });
  });

  it("the same when the first sync that knows it cannot write", async () => {
    await pair();
    await on(laptop, () => {
      const dead = formatLink({ host: location.origin, roomId: B, key: KEY, secret: newSecret() });
      changeRooms((rooms) => rooms.map((r) => (r.roomId === B ? { ...r, link: dead } : r)));
    });
    await on(phone, async () => {
      await removeRoom(B);
      await must(sync());
    });
    await on(laptop, async () => {
      await open(C);
      breakOnce(/PUT/, { status: 503, code: "storage_unavailable" });
      await must(sync());
      expect([here(), readCode()?.only]).toEqual([[A, C], []]);
    });
  });

  it("a routine sync never asks for a board", async () => {
    await pair();
    await on(laptop, () => updateRoom(A, { name: "Renamed" }));
    const requests = await asked(calm);
    expect(requests.filter((r) => r.includes("rooms"))).toEqual([]);
  });
});

describe("linkFromList", () => {
  const ask = (roomId: string, role: DeviceRole, secret = works(roomId, role)) =>
    linkFromList({ host: location.origin, roomId, key: KEY, secret: fromB64u(secret) }, server.client());

  it("finds the new link of the same role that another device got", async () => {
    await pair();
    const old = works(B, "edit");
    await reset(B, "edit");
    await on(laptop, async () => {
      await open(B, "edit");
      await must(sync());
    });
    await on(phone, async () => {
      expect(b64u((await ask(B, "edit", old))?.secret ?? newSecret())).toBe(works(B, "edit"));
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["edit", works(B, "edit")]);
    });
  });

  it("takes a lower link when the refused one is the link in use, and empties that one in the list", async () => {
    const code = await pair();
    const old = works(B, "edit");
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view: [T0, works(B, "view")] } } : b)) });
    await reset(B, "edit");
    await on(phone, async () => {
      expect(b64u((await ask(B, "edit", old))?.secret ?? newSecret())).toBe(works(B, "view"));
      expect(getRoom(B)?.role).toBe("view");
      await must(sync());
    });
    expect((await listOf(code)).boards.find((b) => b.r === B)?.l).toMatchObject({ edit: [expect.any(Number), ""], view: [expect.any(Number), works(B, "view")] });
    await calm();
    // The laptop still has the dead link, and gets the same one when it opens the board.
    await on(laptop, async () => expect(b64u((await ask(B, "edit", old))?.secret ?? newSecret())).toBe(works(B, "view")));
  });

  it("a better link that the person opens meanwhile stays, also when the code is stopped before a sync", async () => {
    const code = await pair();
    const old = works(B, "edit");
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view: [T0, works(B, "view")] } } : b)) });
    await reset(B, "edit");
    await on(phone, async () => {
      during(/GET .rooms/, async () => open(B, "owner"));
      expect(b64u((await ask(B, "edit", old))?.secret ?? newSecret())).toBe(works(B, "owner"));
      server.fault = () => "down";
      await must(stopCode(codeState().id, { evenUnsent: true }, server.client()));
      expect([getRoom(B)?.role, secretHere(B)]).toEqual(["owner", works(B, "owner")]);
    });
  });

  it("does not bring back a board that is removed while the server is asked", async () => {
    const code = await pair();
    const old = works(B, "edit");
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view: [T0, works(B, "view")] } } : b)) });
    await reset(B, "edit");
    await on(phone, async () => {
      during(/GET .rooms/, async () => removeRoom(B));
      expect([await ask(B, "edit", old), here()]).toEqual([null, [A]]);
    });
  });

  it.each(["another list", "only here", "stopped"])("changes nothing when the board does not follow that list any more: %s", async (what) => {
    const code = await pair();
    const old = works(B, "edit");
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view: [T0, works(B, "view")] } } : b)) });
    await reset(B, "edit");
    await on(phone, async () => {
      const start = read();
      let before = start;
      const change = async (): Promise<void> => {
        if (what === "stopped") localStorage.removeItem(CODE_KEY);
        else changeCode((s) => void (what === "only here" ? (s.only = [B]) : (s.id = "another")));
        before = read();
      };
      during(/GET .rooms/, change);
      expect(await ask(B, "edit", old)).toBeNull();
      expect(read()).toEqual(before);

      // While the list is read: nobody is asked about a link then.
      if (what === "only here") return; // the sync takes it back, because the list has this link
      localStorage.clear();
      for (const [k, v] of start) localStorage.setItem(k, v);
      during(/GET .my-boards/, change);
      expect(await asked(async () => expect(await ask(B, "edit", old)).toBeNull())).toEqual(["GET /my-boards"]);
      expect(secretHere(B)).toBe(old);
    });
  });

  it("has none for an owner link, another link, a board that stays here, without a code or without the server", async () => {
    await pair();
    await on(phone, async () => {
      expect(await asked(async () => {
        expect(await ask(A, "owner")).toBeNull();
        expect(await ask(B, "view")).toBeNull();
        expect(await ask(C, "edit")).toBeNull();
      })).toEqual([]);
      expect(await ask(B, "edit")).toBeNull(); // nothing better in the list
      server.fault = () => "down";
      expect(await ask(B, "edit")).toBeNull();
      const list = readCode()?.list ?? EMPTY;
      const none = { ...list, boards: list.boards.filter((b) => b.r !== B) };
      await put(shownCode() ?? "", none);
      changeCode((s) => Object.assign(s, { only: [B], list: none }));
      expect(await ask(B, "edit")).toBeNull(); // the list cannot be read
      heal();
      expect(await asked(async () => expect(await ask(B, "edit")).toBeNull())).toEqual(["GET /my-boards"]);
      server.fault = () => "down";
      localStorage.setItem(CODE_KEY, JSON.stringify({ v: 2 }));
      expect(await ask(B, "edit")).toBeNull();
      localStorage.removeItem(CODE_KEY);
      expect(await asked(() => ask(B, "edit"))).toEqual([]);
    });
    await on(phone, () => expect(here()).toEqual([A, B]));
  });
});

describe("the page that says that a link was replaced", () => {
  // page shows it for a link that was refused, and returns its button "Remove from this device".
  const opened: string[] = [];
  function page(roomId: string, secret: string, roomName?: string): HTMLElement {
    const root = document.createElement("div");
    const link = { host: location.origin, roomId, key: KEY, secret: fromB64u(secret) };
    renderRoomClosed(root, { code: "unauthorized", link, roomName, navigate: (path) => void opened.push(path), onRetry: () => {} });
    return root.querySelector(".link-replaced-remove") as HTMLElement;
  }
  // yes answers the question that comes first when the board leaves the list, and so every device.
  async function yes(): Promise<void> {
    await waitUntil(() => document.querySelector(".dialog-confirm") !== null, "the question");
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Remove from all your devices?");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
  }
  // gone waits until the page has removed the board and left, n times since the test began.
  const gone = (n = 1): Promise<void> => waitUntil(() => opened.length === n, "the way out");
  const failed = (roomId: string, secret: string) =>
    linkFromList({ host: location.origin, roomId, key: KEY, secret: fromB64u(secret) }, server.client());
  beforeEach(() => void opened.splice(0));

  // replaced leaves the tablet with a dead join link of C, and the phone with the new one in the list.
  async function replaced(): Promise<{ code: string; tablet: Device; old: string }> {
    const code = await pair();
    const tablet = new Device();
    const old = works(C, "edit");
    await on(tablet, async () => {
      await open(C, "edit");
      await enter(code);
      expect(isOnlyHere(C)).toBe(true);
    });
    await reset(C, "edit");
    await on(phone, async () => {
      await open(C, "edit");
      await must(sync());
    });
    return { code, tablet, old };
  }

  it("does not come for a board that is only here when the list has a link that works", async () => {
    const { tablet, old } = await replaced();
    await on(tablet, async () => {
      const running = sync();
      expect(b64u((await failed(C, old))?.secret ?? newSecret())).toBe(works(C, "edit"));
      await must(running);
      expect([isOnlyHere(C), secretHere(C)]).toEqual([false, works(C, "edit")]);
    });
  });

  it("removes nothing when a sync brought a link that works meanwhile, and opens the board", async () => {
    const { code, tablet, old } = await replaced();
    await on(tablet, async () => {
      breakOn(/GET/, { status: 429, code: "rate_limited" });
      expect(await failed(C, old)).toBeNull();
      const remove = page(C, old);
      heal();
      await must(sync());
      remove.click();
      await gone();
      expect([opened, here(), secretHere(C)]).toEqual([[`/r/${C}`], [A, B, C], works(C, "edit")]);
      await must(sync());
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it("takes only the dead link away when the list has another one, which comes with the next sync", async () => {
    const code = await pair();
    const old = works(B, "edit");
    await reset(B, "edit");
    await on(laptop, async () => {
      await open(B, "edit");
      await must(sync());
    });
    await on(phone, async () => {
      breakOn(/GET .rooms/, { status: 429, code: "rate_limited" }); // nobody knows whether it works
      expect(await failed(B, old)).toBeNull();
      const changed = vi.fn();
      const stop = watchMyBoards(changed);
      page(B, old).click();
      await gone();
      stop();
      expect([opened, here(), codeState().waiting]).toEqual([["/"], [A], 0]);
      expect(changed).toHaveBeenCalledTimes(1); // so the sync comes in a second
      heal();
      await must(sync());
      expect(secretHere(B)).toBe(works(B, "edit"));
    });
    expect(await listed(code)).toEqual([A, B]);
  });

  it("removes a board whose link in the list is the dead one, and one that is only here just here", async () => {
    const code = await pair();
    const old = { [B]: works(B, "edit"), [C]: works(C, "edit") };
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "edit");
      await enter(code);
    });
    await reset(C, "edit");
    await on(tablet, async () => {
      expect(await failed(C, old[C] ?? "")).toBeNull();
      const remove = page(C, old[C] ?? "");
      remove.click();
      remove.click(); // there is nothing any more
      await gone(2);
      expect([here(), codeState().waiting]).toEqual([[A, B], 0]);
    });
    await reset(B, "edit");
    await on(tablet, async () => {
      expect(await failed(B, old[B] ?? "")).toBeNull();
      const remove = page(B, old[B] ?? "");
      remove.click();
      await waitUntil(() => document.querySelector(".dialog-cancel") !== null, "the question");
      (document.querySelector(".dialog-cancel") as HTMLElement).click();
      await must(sync());
      expect([here(), opened]).toEqual([[A, B], ["/", "/"]]); // a no removes nothing
      remove.click();
      await yes();
      await must(sync());
      expect([here(), opened]).toEqual([[A], ["/", "/", "/"]]);
    });
    expect((await listOf(code)).gone.map((g) => g.r)).toEqual([B]);
  });

  // viewAndEdit gives both browsers board C by its view link and its join link, and then replaces that one.
  async function viewAndEdit(): Promise<{ code: string; old: string }> {
    const code = await pair();
    await on(phone, async () => {
      await open(C, "view");
      await open(C, "edit");
    });
    await calm();
    const old = works(C, "edit");
    await reset(C, "edit");
    return { code, old };
  }
  const linksOf = async (code: string, roomId: string) => (await listOf(code)).boards.find((b) => b.r === roomId)?.l;

  it("keeps the board for every device when the list has a link of a lower role besides the dead one", async () => {
    const { code, old } = await viewAndEdit();
    await on(laptop, async () => {
      page(C, old).click();
      await gone();
      expect([opened, here(), codeState().waiting]).toEqual([["/"], [A, B], 1]);
      await must(sync());
      expect([here(), getRoom(C)?.role, secretHere(C), codeState().waiting]).toEqual([[A, B, C], "view", works(C, "view"), 0]);
    });
    await calm();
    await on(phone, () => expect(here()).toEqual([A, B, C]));
    expect(await linksOf(code, C)).toEqual({ edit: [expect.any(Number), ""], view: [expect.any(Number), works(C, "view")] });
  });

  it.each(["being opened", "open"])("removes a board at once when this page knows that no other link of it works (%s)", async (how) => {
    const { code, old } = await viewAndEdit();
    await reset(C, "view");
    await on(laptop, async () => {
      expect(await failed(C, old)).toBeNull();
      const remove = async (): Promise<void> => {
        page(C, old, how === "open" ? "Garden" : undefined).click();
        await yes();
      };
      expect(await asked(remove)).toEqual([]);
      await must(sync());
      await must(sync());
      expect([here(), codeState().waiting]).toEqual([[A, B], 0]);
    });
    expect(await listed(code)).toEqual([A, B]);
  });

  it("a link that was refused before and works again counts as another one", async () => {
    const { old } = await viewAndEdit();
    const links = server.rooms.get(C)?.links;
    const view = await hashSecret(secrets.get(C)?.view ?? newSecret());
    links?.delete(view);
    await on(laptop, async () => {
      expect(await failed(C, old)).toBeNull();
      const before = listRooms();
      links?.set(view, "view"); // the server was set back
      expect(await failed(C, old)).not.toBeNull();
      changeRooms(() => before);
      page(C, old).click();
      await must(sync());
      expect([here(), secretHere(C)]).toEqual([[A, B, C], works(C, "view")]);
    });
  });

  it("does not bring back a board that another device removed meanwhile", async () => {
    const { code, old } = await viewAndEdit();
    await on(phone, async () => {
      await removeRoom(C);
      await must(sync());
    });
    await on(laptop, () => page(C, old).click());
    await calm();
    await both(() => expect(here()).toEqual([A, B]));
    expect(await listed(code)).toEqual([A, B]);
  });

  it("does not send a dead link that was not in the list yet", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C, "view");
      await must(sync());
      await open(C, "edit");
      const old = works(C, "edit");
      await reset(C, "edit");
      page(C, old).click();
      await must(sync());
      expect(secretHere(C)).toBe(works(C, "view"));
    });
    expect(await linksOf(code, C)).toEqual({ view: [expect.any(Number), works(C, "view")] });
  });

  it("removes a board whose owner link in the list is the refused one, because that is never emptied", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C, "edit");
      await open(C);
      await must(sync());
      page(C, works(C, "owner"), "Garden").click();
      await yes();
      await must(sync());
      expect(here()).toEqual([A, B]);
    });
    expect(await listed(code)).toEqual([A, B]);
  });

  it("a board that was only here comes back with the link of the list", async () => {
    const { tablet, old } = await replaced();
    await on(tablet, async () => {
      breakOn(/GET .rooms/, { status: 429, code: "rate_limited" }); // nobody knows whether it works
      expect(await failed(C, old)).toBeNull();
      expect(isOnlyHere(C)).toBe(true);
      page(C, old).click();
      await gone();
      expect([here(), isOnlyHere(C)]).toEqual([[A, B], false]);
      heal();
      await must(sync());
      expect([here(), secretHere(C)]).toEqual([[A, B, C], works(C, "edit")]);
    });
  });

  it("does not come for a board that is only here when its link worked at an earlier sync of the page", async () => {
    const code = await pair();
    await on(phone, async () => {
      await open(C, "view");
      await must(sync());
    });
    await on(new Device(), async () => {
      await open(C, "edit");
      await enter(code);
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]); // the answer is remembered
      expect(isOnlyHere(C)).toBe(true);
      const old = works(C, "edit");
      await reset(C, "edit");
      expect(b64u((await failed(C, old))?.secret ?? newSecret())).toBe(works(C, "view"));
      expect([isOnlyHere(C), secretHere(C)]).toEqual([false, works(C, "view")]);
    });
  });

  // twice leaves the tablet with a replaced join link of C that is only there, and the list with an older one.
  async function twice(view: boolean): Promise<{ code: string; tablet: Device; old: string }> {
    const code = await pair();
    await on(phone, async () => {
      if (view) await open(C, "view");
      await open(C, "edit");
      await must(sync());
    });
    await reset(C, "edit");
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "edit");
      await enter(code);
      expect(isOnlyHere(C)).toBe(true);
    });
    const old = works(C, "edit");
    await reset(C, "edit");
    return { code, tablet, old };
  }

  it("does not come when the link that the sync gave is dead too, and another one of the list works", async () => {
    const { code, tablet, old } = await twice(true);
    await on(tablet, async () => {
      expect(b64u((await failed(C, old))?.secret ?? newSecret())).toBe(works(C, "view"));
      expect(secretHere(C)).toBe(works(C, "view"));
      await must(sync());
    });
    expect(await linksOf(code, C)).toMatchObject({ edit: [expect.any(Number), ""], view: [expect.any(Number), works(C, "view")] });
  });

  it("a link that the sync gave counts when nobody knows whether it works, and not when it is refused", async () => {
    const { tablet, old } = await twice(false);
    const start = tablet.stored;
    await on(tablet, async () => expect(await failed(C, old)).toBeNull());
    tablet.stored = start;
    await on(tablet, async () => {
      let n = 0;
      server.fault = (r) => (r.startsWith("GET /rooms") && n++ > 0 ? "down" : undefined);
      expect(b64u((await failed(C, old))?.secret ?? newSecret())).toBe(secretHere(C));
      expect(secretHere(C)).not.toBe(old);
    });
  });
});

describe("the first code", () => {
  beforeEach(async () => {
    for (const r of [A, B, C]) await makeRoom(r);
    load(laptop);
  });
  const create = () => createCode(server.client());

  it("needs a board, and leaves nothing behind without one", async () => {
    expect(await create()).toMatchObject({ ok: false, code: "code_no_board" });
    const host = "https://other.example";
    changeRooms(() => [{ ...room(A), host, link: formatLink({ host, roomId: A, key: KEY, secret: newSecret() }) }]);
    expect(await create()).toMatchObject({ ok: false, code: "code_no_board" });
    expect([server.requests, codeState().state, localStorage.getItem(CODE_KEY)]).toEqual([[], "off", null]);
  });

  it("is on the server before it is shown, and asks to be saved", async () => {
    await open(A);
    await open(B, "view");
    during(/POST/, async () => expect([codeState().state, shownCode()]).toEqual(["pending", null]));
    await must(create());
    const code = shownCode();
    expect(code).toMatch(/^(\w{4}-){6}\w{4}$/);
    expect(await listed(code)).toEqual([A, B]);
    expect(codeState()).toMatchObject({ state: "on", saved: false, boards: 2, waiting: 0 });
    expect(boardKept(A)).toBe("no");
    expect(await markCodeSaved(codeState().id)).toEqual({ ok: true });
    expect([codeState().saved, boardKept(A)]).toEqual([true, "yes"]);
    server.fault = () => "down";
    expect(await asked(() => must(create()))).toEqual([]); // there is one already
    expect(shownCode()).toBe(code);
  });

  it("shows the server the person's own boards first, and goes on when a link does not work any more", async () => {
    await open(A);
    await open(B, "view");
    await open(C);
    server.rooms.delete(C);
    const sent = server.sent.length;
    await must(create());
    const proofs = server.sent.slice(sent).flatMap((t) => [A, B, C].filter((r) => t.includes(r)));
    expect(proofs).toEqual([C, A]);
  });

  it("a board that had too many new lists today is no reason against the next one", async () => {
    await open(A);
    await open(B, "edit");
    await open(C, "view");
    server.rooms.delete(B); // a board that does not work in between changes nothing
    const limit: Fault = { status: 429, code: "rate_limited", message: "Try again in 1 hour." };
    let proofs = 0;
    server.fault = (r) => (/POST/.test(r) && ++proofs === 1 ? limit : undefined);
    expect(await asked(() => must(create()))).toHaveLength(3);
    expect([codeState().state, await listed(shownCode())]).toEqual(["on", [A, B, C]]);
  });

  it("too many new lists are said only when no board of this browser can make one", async () => {
    await open(A);
    await open(B, "edit");
    server.rooms.delete(B);
    const limit: Fault = { status: 429, code: "rate_limited", message: "Try again in 1 hour." };
    let proofs = 0;
    server.fault = (r) => (/POST/.test(r) && ++proofs === 1 ? limit : undefined);
    expect(await create()).toMatchObject({ ok: false, code: "rate_limited", message: "Try again in 1 hour." });
    expect([proofs, codeState().state]).toEqual([2, "off"]);
    heal();
    await must(create()); // later
    expect(await listed(shownCode())).toEqual([A, B]);
  });

  it("gives up after 5 boards that do not work", async () => {
    for (let i = 10; i < 17; i++) {
      await makeRoom(id(i));
      await open(id(i));
      server.rooms.delete(id(i));
    }
    expect(await asked(async () => expect(await create()).toMatchObject({ ok: false, code: "code_no_board" }))).toHaveLength(5);
    expect(codeState().state).toBe("off");
  });

  it.each<Fault>(["lost", "late", "short", "down", { status: 502, code: "bad_response", done: true }])("is one code when the answer does not arrive: %j", async (fault) => {
    await open(A);
    breakOnce(/POST/, fault);
    await must(create());
    await server.arrive();
    expect(server.lists.size).toBe(1);
    expect(await listed(shownCode())).toEqual([A]);
  });

  it.each<Fault>(["closed", "closed-late"])("a tab closed in the request (%j): the next visit finishes it", async (fault) => {
    await open(A);
    breakOnce(/POST/, fault);
    const closed = new Promise<void>((done) => (server.onClosed = done));
    void create();
    await closed;
    laptop.locks.closeTab();
    await open(B);
    expect(codeState()).toMatchObject({ state: "pending", saved: false });
    await must(sync());
    expect(codeState()).toMatchObject({ state: "on", saved: false, waiting: 0 });
    expect(server.lists.size).toBe(1);
    expect(await listed(shownCode())).toEqual([A, B]);
  });

  it("without the server it stays pending, and pressing again goes on with the same code", async () => {
    await open(A);
    server.fault = () => "down";
    expect(await create()).toMatchObject({ ok: false, code: "network" });
    const next = readCode()?.next;
    expect(codeState().state).toBe("pending");
    expect([(await deleteList(codeState().id, server.client())).ok, (await prepareNewCode()).ok]).toEqual([false, false]);
    heal();
    await must(create());
    expect(shownCode()).toBe(next);
  });

  it("that is given up leaves the new secrets that an earlier code still has to bring", async () => {
    await open(A);
    planNewSecrets([app(1)]);
    server.fault = () => "down";
    expect(await create()).toMatchObject({ ok: false, code: "network" });
    await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
    expect(readAiStore().steps.map((s) => [s.do, s.c])).toEqual([["new-secret", app(1).c]]);
  });

  it("that the server refuses in the sync of another tab: this tab says that it is not saved", async () => {
    await open(A);
    // The same browser, another page: it has its own memory.
    vi.resetModules();
    const other = await import("./my-boards");
    const { FakeServer: Theirs } = await import("../testutil/ai-server");
    const theirSync = () => other.syncMyBoards(Theirs.prototype.client.call(server) as never);
    const waits = async (): Promise<void> => {
      server.fault = () => "down";
      expect(await create()).toMatchObject({ ok: false, code: "network" });
      breakOn(/POST/, { status: 403, code: "record_limit_reached" });
    };
    await waits();
    const [theirs, mine] = await Promise.all([theirSync(), sync()]);
    expect([theirs, mine]).toMatchObject([{ code: "record_limit_reached" }, { ok: false, code: "code_not_saved" }]);
    expect(other.codeState()).toMatchObject({ state: "off", problem: { code: "record_limit_reached" } });
    expect(codeState()).toMatchObject({ state: "off", problem: { code: "code_not_saved" } });

    await waits();
    const request = laptop.locks.request.bind(laptop.locks);
    let n = 0;
    vi.spyOn(laptop.locks, "request").mockImplementation(async (...args) => {
      if (args[0] === "kanished.code" && ++n === 2) await theirSync(); // just before the sync of createCode
      return request(...args);
    });
    expect(await create()).toMatchObject({ ok: false, code: "code_not_saved" });
  });

  it("pressed twice makes one", async () => {
    await open(A);
    await Promise.all([must(create()), must(create())]);
    expect(server.lists.size).toBe(1);
    expect(shownCode()).not.toBeNull();
  });

  it.each([
    [{ status: 429, code: "rate_limited", message: "Wait 9 minutes.", retryAfter: 540 }, { code: "rate_limited", message: "Wait 9 minutes.", retryAfter: 540 }],
    [{ status: 403, code: "record_limit_reached" }, { code: "record_limit_reached" }],
    [{ status: 507, code: "storage_full" }, { code: "storage_full" }],
  ])("that the server refuses is forgotten: %j", async (fault, want) => {
    await open(A);
    breakOn(/POST/, fault);
    expect(await create()).toMatchObject({ ok: false, ...want });
    expect([codeState().state, localStorage.getItem(CODE_KEY), here()]).toEqual(["off", null, [A]]);
  });

  it("of more than 200 boards is refused before a request", async () => {
    changeRooms(() => Array.from({ length: 201 }, (_, i) => room(b64u(new Uint8Array(16).fill(i)))));
    expect(await asked(async () => expect(await create()).toMatchObject({ ok: false, code: "list_full" }))).toEqual([]);
    expect([codeState().state, here().length]).toEqual(["off", 201]);
  });

  it("is not sent when it cannot be stored", async () => {
    await open(A);
    failWrites(CODE_KEY);
    expect(await asked(async () => expect(await create()).toMatchObject({ ok: false, code: "code_storage" }))).toEqual([]);
    failWrites(CODE_KEY, 1); // the time of the request cannot be stored
    expect(await asked(async () => expect(await create()).toMatchObject({ ok: false, code: "code_storage" }))).toEqual([]);
    expect(here()).toEqual([A]);
  });

  function room(roomId: string): DeviceRoom {
    return {
      roomId, host: location.origin, link: formatLink({ host: location.origin, roomId, key: KEY, secret: newSecret() }), role: "owner", name: "",
      memberId: "BBBBBBBBBBB", memberName: "", joined: false, ownerKeySaved: false, ownerKeyReminderOff: false, addedAt: 1, lastOpenedAt: 1,
    };
  }
});

describe("a new code", () => {
  const use = (made: NewCode) => useNewCode(made, server.client());

  it("is shown first, and takes the place of the old one only when the person saved it", async () => {
    const old = await pair();
    await on(laptop, async () => {
      const before = read();
      const first = await prepare();
      expect(await asked(async () => expect((await prepare()).code).not.toBe(first.code))).toEqual([]); // each time another one
      expect(read()).toEqual(before);
      const made = await prepare();
      const { code } = made;
      await open(C); // sent with it
      await must(use(made));
      expect([shownCode(), codeState().saved, codeState().changing, codeState().waiting]).toEqual([code, true, false, 0]);
      expect(await listed(code)).toEqual([A, B, C]);
    });
    expect(server.lists.size).toBe(1);
    // The other browser has the old code: it stops, and keeps its boards.
    await on(phone, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect([codeState().state, shownCode(), here()]).toEqual(["ended", null, [A, B]]);
      expect(await lookUpCode(old, server.client())).toMatchObject({ ok: false, code: "code_unknown" });
    });
  });

  it.each<Fault>(["lost", "late", "short", "down", { status: 502, code: "bad_response", done: true }])("ends with one code that works when the answer does not arrive: %j", async (fault) => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      const { code } = made;
      breakOnce(/POST/, fault);
      await must(use(made));
      await server.arrive();
      expect(shownCode()).toBe(code);
      await must(sync());
    });
    expect(server.lists.size).toBe(1);
  });

  it.each<Fault>(["closed", "closed-late"])("a tab closed in the request (%j): the next visit finishes it", async (fault) => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      const { code } = made;
      breakOnce(/POST/, fault);
      const closed = new Promise<void>((done) => (server.onClosed = done));
      void use(made);
      await closed;
      laptop.locks.closeTab();
      expect(codeState()).toMatchObject({ state: "on", changing: true });
      expect([shownCode() === code, sentCode()]).toEqual([false, code]); // the page can show both
      await open(C);
      await must(sync());
      expect([shownCode(), sentCode(), codeState().changing]).toEqual([code, null, false]);
      expect(await listed(code)).toEqual([A, B, C]);
    });
  });

  it("that has to wait keeps the old one working, and every sync tries again", async () => {
    const old = await pair();
    await on(laptop, async () => {
      const made = await prepare();
      const { code } = made;
      breakOn(/POST/, { status: 429, code: "rate_limited", retryAfter: 60 });
      expect(await use(made)).toMatchObject({ ok: false, code: "rate_limited", retryAfter: 60 });
      expect([shownCode(), codeState().changing, codeState().refused]).toEqual([old, true, null]);
      expect(await prepareNewCode()).toMatchObject({ ok: false, code: "code_pending" });
      await on(phone, () => must(sync()));
      heal();
      await must(use(made));
      expect(shownCode()).toBe(code);
    });
  });

  it("that has to wait a day does not hold up the list", async () => {
    const old = await pair();
    await on(laptop, async () => {
      const made = await prepare();
      const { code } = made;
      breakOn(/POST/, { status: 429, code: "rate_limited", retryAfter: 86_000 });
      await open(C);
      expect(await use(made)).toMatchObject({ ok: false, code: "rate_limited", retryAfter: 86_000 });
      expect([shownCode(), boardKept(C)]).toEqual([old, "yes"]);
      expect(codeState()).toMatchObject({ changing: true, waiting: 1, problem: { code: "rate_limited" } });
      await on(phone, async () => {
        await must(sync());
        expect(here()).toEqual([A, B, C]);
        await open(D);
        await removeRoom(A);
        await must(sync());
      });
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards", "POST /my-boards/code"]);
      expect(here()).toEqual([B, C, D]);

      // A refusal of the list itself does not say anything about the new code.
      server.fault = (r) => (r.startsWith("GET") ? undefined : { status: r.startsWith("PUT") ? 507 : 429, code: "storage_full" });
      await updateRoom(B, { name: "Garden" });
      expect(await sync()).toMatchObject({ ok: false, code: "storage_full" });
      expect(codeState()).toMatchObject({ changing: true, refused: null, waiting: 2 });
      heal();
      await must(sync());
      expect([shownCode(), codeState().changing, codeState().waiting]).toEqual([code, false, 0]);
    });
  });

  it("is not used while another one from another tab waits, nor after that one took the place of the old one", async () => {
    await pair();
    await on(laptop, async () => {
      const mine = await prepare();
      const theirs = await formatCode(newCode());
      changeCode((s) => (s.next = theirs));
      expect(await asked(async () => expect(await use(mine)).toMatchObject({ ok: false, code: "code_pending" }))).toEqual([]);
      await must(sync());
      expect(shownCode()).toBe(theirs);
      expect(await asked(async () => expect(await use(mine)).toMatchObject({ ok: false, code: "code_changed" }))).toEqual([]);
      expect([shownCode(), codeState().changing]).toEqual([theirs, false]);

      // The other tab puts one into use while this one is sent.
      const late = await prepare();
      const third = await formatCode(newCode());
      during(/GET/, async () => changeCode((s) => {
        s.code = third;
        delete s.next;
      }));
      expect((await use(late)).ok).toBe(false);
      expect(await use(late)).toMatchObject({ ok: false, code: "code_changed" });
      expect(readCode()).toMatchObject({ code: third });
      expect(readCode()?.next).toBeUndefined();
    });
  });

  it("that the server refused is used again when the person tries again", async () => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      breakOnce(/POST/, { status: 507, code: "storage_full" });
      expect(await use(made)).toMatchObject({ ok: false, code: "storage_full" });
      await must(use(made));
      expect(shownCode()).toBe(made.code);
    });
  });

  it("that waits for the lock is the one that is sent, also when the person makes another one meanwhile", async () => {
    await pair();
    await on(laptop, async () => {
      const first = await prepare();
      let sent: Promise<unknown> = Promise.resolve();
      let second = first;
      during(/GET/, async () => {
        sent = use(first);
        second = await prepare();
      });
      await must(sync()); // it has the lock
      expect([await sent, shownCode(), second.code === first.code]).toEqual([{ ok: true }, first.code, false]);
      expect(await use(second)).toMatchObject({ ok: false, code: "code_changed" });
      expect(shownCode()).toBe(first.code);
    });
  });

  it("another try while a sync has just put it into use says that it worked", async () => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      server.fault = () => "down";
      expect(await use(made)).toMatchObject({ ok: false, code: "network" });
      heal();
      let again: Promise<unknown> = Promise.resolve();
      during(/GET/, async () => void (again = use(made)));
      await must(sync());
      expect(await again).toEqual({ ok: true });
      expect([shownCode(), codeState().changing]).toEqual([made.code, false]);
      expect(await use(made)).toEqual({ ok: true });

      // A second press while the first one runs.
      const next = await prepare();
      during(/POST/, async () => void (again = use(next)));
      await must(use(next));
      expect([await again, shownCode()]).toEqual([{ ok: true }, next.code]);
      // Another tab put another code in its place since.
      changeCode((s) => (s.code = "X"));
      expect(await use(next)).toMatchObject({ ok: false, code: "code_changed" });
    });
  });

  it("another try after the page was loaded again, while a sync puts it into use or finds that the server refuses it", async () => {
    await pair();
    await on(laptop, async () => {
      for (const how of ["takes", "refuses"]) {
        const { code } = await prepare().then(async (made) => {
          server.fault = () => "down";
          expect(await use(made)).toMatchObject({ ok: false, code: "network" });
          return made;
        });
        const page = { id: codeState().id, old: shownCode() ?? "", code: sentCode() ?? "" }; // all that is left
        heal();
        if (how === "refuses") breakOnce(/POST/, { status: 507, code: "storage_full" });
        const [first, again] = await Promise.all([sync(), use(page)]);
        expect([first.ok, again]).toEqual([how === "takes", { ok: true }]);
        expect([shownCode(), codeState().changing]).toEqual([code, false]);
      }
    });
  });

  it("another try after a sync found that the server refuses it sends the same code", async () => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      const { code } = made;
      server.fault = () => "down";
      expect(await use(made)).toMatchObject({ ok: false, code: "network" });
      breakOnce(/POST/, { status: 507, code: "storage_full" });
      expect(await sync()).toMatchObject({ ok: false, code: "storage_full" });
      expect([codeState().changing, codeState().refused]).not.toEqual([false, null]);
      await must(use(made));
      expect(shownCode()).toBe(code);
    });
  });

  it("a retired one is never sent again, and a refused one of another tab says nothing about the one in use", async () => {
    await pair();
    await on(laptop, async () => {
      const mine = await prepare();
      await must(use(mine));
      const theirs = await prepare();
      breakOnce(/POST/, { status: 507, code: "storage_full" });
      expect(await use(theirs)).toMatchObject({ ok: false, code: "storage_full" });
      expect(await asked(async () => expect(await use(mine)).toEqual({ ok: true }))).toEqual([]); // it works
      expect([shownCode(), codeState().refused]).toEqual([mine.code, expect.any(String)]);
      await must(use(theirs)); // the tab that has it
      expect(codeState().refused).toBeNull();
      expect(await asked(async () => expect(await use(mine)).toMatchObject({ ok: false, code: "code_changed" }))).toEqual([]);
      expect([shownCode(), codeState().changing]).toEqual([theirs.code, false]);
    });
  });

  it("that the server refuses is dropped, and codeState says that it does not work", async () => {
    const old = await pair();
    await on(laptop, async () => {
      breakOn(/POST/, { status: 400, code: "bad_request" });
      expect(await use(await prepare())).toMatchObject({ ok: false, code: "bad_request" });
      expect([shownCode(), codeState().changing, codeState().refused]).toEqual([old, false, "The server did not accept this request."]);
      heal();
      await open(C);
      await must(sync());
      expect(await listed(old)).toEqual([A, B, C]);
      const made = await prepare();
      await must(use(made));
      expect([shownCode(), codeState().refused]).toEqual([made.code, null]);
    });
  });

  it("that the server refuses, or that waits while the list ends, leaves the secrets of the AI apps as they are", async () => {
    await pair();
    const steps = (): string[] => readAiStore().steps.map((s) => s.do);
    await on(laptop, async () => {
      addApp(app(1), A);
      await known(app(1));
      await must(sync());
      breakOn(/POST/, { status: 507, code: "storage_full" });
      expect(await use(await prepare())).toMatchObject({ ok: false, code: "storage_full" });
      expect([steps(), codeState().waiting]).toEqual([[], 0]);
      heal();
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);

      breakOn(/POST/, { status: 429, code: "rate_limited" });
      expect(await use(await prepare())).toMatchObject({ ok: false, code: "rate_limited" });
      expect(steps()).toEqual(["new-secret"]);
    });
    heal();
    await on(phone, () => must(deleteList(codeState().id, server.client())));
    await on(laptop, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect([steps(), appsHere()]).toEqual([[], [app(1).c]]);
    });
  });

  it("made on two devices at once: one wins, the other keeps its boards", async () => {
    await pair();
    await on(laptop, async () => {
      during(/POST/, () => on(phone, async () => {
        await must(use(await prepare()));
      }));
      expect(await use(await prepare())).toMatchObject({ ok: false, code: "code_ended" });
      expect([codeState().state, here()]).toEqual(["ended", [A, B]]);
    });
    expect(server.lists.size).toBe(1);
  });
});

describe("a list that the server does not have any more", () => {
  it.each([["deleted", 410], ["expired", 404]])("%s: nothing is asked again, the boards stay, and a new code saves them", async (_, status) => {
    const old = await pair();
    const { hash } = await keys(old);
    server.lists.delete(hash);
    if (status === 410) server.retired.add(hash);
    await on(laptop, async () => {
      await open(C);
      changeCode((s) => Object.assign(s, { only: [C], todo: EMPTY }));
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect([codeState().state, here()]).toEqual(["ended", [A, B, C]]);
      expect(await asked(async () => (await sync(), await stopSchedule()))).toEqual([]);
      await updateRoom(A, { name: "Renamed" });
      await must(createCode(server.client()));
      expect(shownCode()).not.toBe(old);
      const list = await listOf(shownCode());
      expect(list.boards.map((b) => [b.r, b.n?.[1]])).toEqual([[A, "Renamed"], [B, `Board ${B.slice(0, 2)}`]]);
      expect(isOnlyHere(C)).toBe(true); // what stayed on this device still does
    });
  });

  it.each(["a new code", "another code"])("a code that the person had not saved stays readable until %s is in use", async (what) => {
    const other = await on(phone, async () => {
      await makeRoom(D);
      await open(D);
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(laptop, async () => {
      await makeRoom(A);
      await open(A);
      await must(createCode(server.client()));
      const code = shownCode();
      const lists = server.backup();
      server.lists.clear();
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect([codeState().state, codeState().saved, shownCode()]).toEqual(["ended", false, code]);
      // The code still opens the list when the server has it again.
      server.restore(lists);
      expect(await lookUpCode(code ?? "", server.client())).toMatchObject({ ok: true });
      server.lists.delete((await keys(code ?? "")).hash);

      breakOn(/POST/, { status: 507, code: "storage_full" });
      expect(await createCode(server.client())).toMatchObject({ ok: false, code: "storage_full" });
      expect([codeState().state, shownCode()]).toEqual(["ended", code]);
      heal();
      if (what === "a new code") await must(createCode(server.client()));
      else await enter(other);
      expect(shownCode()).not.toBe(code);
      expect(localStorage.getItem(CODE_KEY)).not.toContain(code);
    });
  });

  it("a code that the person had saved is not kept", async () => {
    const code = await pair();
    server.lists.clear();
    await on(laptop, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect([codeState().state, shownCode()]).toEqual(["ended", null]);
      expect(localStorage.getItem(CODE_KEY)).not.toContain(code);
    });
  });

  it("has no boards, is not saved, and nothing waits for it", async () => {
    await pair();
    const tablet = new Device();
    const code = await on(laptop, () => shownCode() ?? "");
    await on(tablet, async () => {
      await open(C);
      await enter(code);
      await updateRoom(A, { name: "Renamed" });
    });
    await on(laptop, () => must(deleteList(codeState().id, server.client())));
    await on(tablet, async () => {
      const { id: list, waiting } = codeState();
      expect(waiting).toBe(1);
      await sync();
      const ended = {
        id: list, state: "ended", saved: false, changing: false, refused: null, boards: 0, waiting: 0, onlyHere: { boards: [{ id: C, name: getRoom(C)?.name }], apps: [] },
      };
      expect(codeState()).toMatchObject({ ...ended, problem: { code: "code_ended" } });
      breakOn(/POST/, { status: 507, code: "storage_full" });
      await createCode(server.client());
      expect(codeState()).toMatchObject({ ...ended, id: expect.any(String) as string, problem: { code: "storage_full" } });
      heal();
      await must(stopCode(codeState().id, { evenUnsent: false }, server.client())); // no question about changes
      expect(codeState().state).toBe("off");
    });
  });

  it("boards that are all only on this device: said as that, and the second yes takes them into the next code", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C);
      await enter(code);
    });
    await on(laptop, () => must(deleteList(codeState().id, server.client())));
    for (const r of [A, B]) server.rooms.delete(r); // they expired
    await on(tablet, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect(await createCode(server.client())).toMatchObject({
        ok: false, code: "code_only_here", message: "Your boards here are not in your list. Add them to your list first.",
      });
      expect([codeState().state, isOnlyHere(C)]).toEqual(["ended", true]);
      expect(await asked(async () => expect(await joinDeviceBoards(codeState(), server.client())).toEqual({ ok: true }))).toEqual([]);
      expect([codeState().state, isOnlyHere(C)]).toEqual(["ended", false]);
      await must(createCode(server.client()));
      expect(await listed(shownCode())).toContain(C);
    });
  });

  it("a first code that is refused after that leaves it ended", async () => {
    await pair();
    server.lists.clear();
    await on(laptop, async () => {
      await sync();
      breakOn(/POST/, { status: 507, code: "storage_full" });
      expect(await createCode(server.client())).toMatchObject({ ok: false, code: "storage_full" });
      expect(codeState()).toMatchObject({ state: "ended", refused: null });
      expect([readCode()?.list, here()]).toEqual([EMPTY, [A, B]]);
      heal();
      await must(createCode(server.client()));
      expect(await listed(shownCode())).toEqual([A, B]);
    });
  });

  it.each([true, false])("the new code has nothing of the old list that is not here any more (the answer arrives: %s)", async (arrives) => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(B, "owner");
      addApp(app(1), A);
      await enter(code);
      await must(joinDeviceBoards(codeState(), server.client()));
      changeCode((s) => (s.only = [B, app(1).c])); // as after a removal of what the list has too
      await removeRoom(B);
      changeAiStore((s) => (s.ai = []));
    });
    await on(laptop, () => must(deleteList(codeState().id, server.client())));
    await on(tablet, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      if (!arrives) {
        breakOnce(/POST/, "lost");
        await createCode(server.client());
      }
      await must(createCode(server.client()));
      const list = await listOf(shownCode());
      expect([list.boards.map((b) => b.r), list.gone, list.ai]).toEqual([[A], [], []]);
      expect([codeState().boards, readCode()?.only]).toEqual([1, []]);
    });
  });

  it("why a new code was refused is no news any more", async () => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      breakOn(/POST/, { status: 403, code: "forbidden" });
      expect((await useNewCode(made, server.client())).ok).toBe(false);
      expect(codeState().refused).not.toBeNull();
      heal();
      server.lists.clear();
      await sync();
      expect(codeState()).toMatchObject({ state: "ended", refused: null });
    });
  });

  // stopSchedule runs the start of a page and ends it.
  async function stopSchedule(): Promise<void> {
    const stop = startMyBoards(server.client());
    await new Promise((r) => setTimeout(r, 20));
    stop();
  }
});

describe("entering a code", () => {
  it("changes nothing before the person chooses, and says what the list has", async () => {
    const code = await pair();
    const other = new Device();
    await on(laptop, () => updateRoom(A, { name: "Alpha" }));
    await on(laptop, sync);
    await on(other, async () => {
      await open(C);
      const before = read();
      expect(await lookUpCode("nonsense", server.client())).toMatchObject({ ok: false, code: "bad_code" });
      expect(await lookUpCode(await formatCode(newCode()), server.client())).toMatchObject({ ok: false, code: "code_unknown" });
      const typed = ` ${code.toLowerCase().replaceAll("-", " ")} `;
      expect(await lookUpCode(typed, server.client())).toMatchObject({ ok: true, same: false, found: { code, names: { boards: ["Alpha", `Board ${B.slice(0, 2)}`], apps: [] } } });
      expect(read()).toEqual(before);
    });
  });

  it("the boards of this device stay here until the second yes, and nothing of them is sent", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "owner", "Private");
      const start = server.sent.length;
      await enter(code);
      expect(here()).toEqual([A, B, C]);
      expect(codeState()).toMatchObject({ boards: 2, waiting: 0, onlyHere: { boards: [{ id: C, name: "Private" }], apps: [] } });
      expect([isOnlyHere(C), boardKept(C), isOnlyHere(A)]).toEqual([true, "no", false]);
      await updateRoom(C, { name: "Still private" });
      await must(sync());
      expect(server.sent.slice(start).some((t) => t.includes(C) || t.includes(works(C, "owner")))).toBe(false);
      expect(await listed(code)).toEqual([A, B]);
      await open(D); // added later: joins
      await must(sync());
      expect(await listed(code)).toEqual([A, B, D]);

      await must(joinDeviceBoards(codeState(), server.client()));
      expect(await listed(code)).toEqual([A, B, C, D]);
      expect(codeState().onlyHere).toEqual({ boards: [], apps: [] });
    });
    await on(phone, async () => {
      await must(sync());
      expect(getRoom(C)?.name).toBe("Still private");
    });
  });

  it("a removal in the entered list removes nothing here, and the second yes wins over it everywhere", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(laptop, async () => {
      await removeRoom(A);
      await must(sync());
    });
    await on(tablet, async () => {
      await open(A);
      await enter(code);
      expect([here(), codeState().onlyHere.boards.length]).toEqual([[A, B], 1]);
      await must(joinDeviceBoards(codeState(), server.client()));
      expect(here()).toEqual([A, B]);
    });
    await calm();
    await both(() => expect(here()).toEqual([A, B]));
  });

  it("a higher link of this device is not sent without the second yes", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(B, "owner");
      await enter(code);
      expect([getRoom(B)?.role, isOnlyHere(B)]).toEqual(["owner", true]);
      expect((await listOf(code)).boards.find((b) => b.r === B)?.l.owner).toBeUndefined();
      await must(joinDeviceBoards(codeState(), server.client()));
      expect((await listOf(code)).boards.find((b) => b.r === B)?.l.owner?.[1]).toBe(works(B, "owner"));
    });
  });

  it("asks whether a link of this device works when the list has another one", async () => {
    const code = await pair();
    const refusedHere = new Device();
    const worksHere = new Device();
    await on(refusedHere, () => open(B, "edit"));
    await reset(B, "edit");
    await on(laptop, async () => {
      await open(B, "edit");
      await must(sync());
    });
    await on(refusedHere, async () => {
      await enter(code);
      expect([isOnlyHere(B), secretHere(B)]).toEqual([false, works(B, "edit")]);
    });
    await reset(B, "edit"); // now the list is behind
    await on(worksHere, async () => {
      await open(B, "edit");
      await enter(code);
      expect([isOnlyHere(B), secretHere(B)]).toEqual([true, works(B, "edit")]);
    });
  });

  it("the code of this browser again is only a sync, and keeps what waits", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      server.fault = () => "down";
      expect(await lookUpCode(code, server.client())).toMatchObject({ ok: false, code: "network" });
      expect(codeState().waiting).toBe(1);
      heal();
      expect(await lookUpCode(code, server.client())).toEqual({ ok: true, same: true });
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it("the code of this browser again, from a page that does not know it, changes nothing that joined since", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C);
      const found = await look(code); // two tabs show the same question
      await must(useCode(found, { evenUnsent: false }, server.client()));
      await must(joinDeviceBoards(codeState(), server.client()));
      const { id: list } = codeState();
      expect(await asked(() => must(useCode(found, { evenUnsent: false }, server.client())))).toEqual(["GET /my-boards"]);
      expect(codeState()).toMatchObject({ id: list, waiting: 0, onlyHere: { boards: [], apps: [] } });
      await updateRoom(C, { name: "Garden" });
      await removeRoom(A);
      await must(sync());
    });
    expect((await listOf(code)).boards.find((b) => b.r === C)?.n?.[1]).toBe("Garden");
    expect(await listed(code)).toEqual([B, C]);
  });

  it("the same code entered in two tabs at once is entered once", async () => {
    const code = await pair();
    await on(new Device(), async () => {
      const found = await look(code);
      const enterIt = () => must(useCode(found, { evenUnsent: false }, server.client()));
      let first = "";
      during(/GET .my-boards/, async () => { // the first tab reads the list again before it takes the code
        during(/GET .my-boards/, async () => { // it has the code already, the second one waits
          first = codeState().id;
          await open(D);
        });
      });
      await Promise.all([enterIt(), enterIt()]);
      expect(first).not.toBe("");
      expect([codeState().id, isOnlyHere(D), await listed(code)]).toEqual([first, false, [A, B, D]]);
    });
  });

  it("a board that another device adds is only here no longer, and nothing of this device was sent", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "edit", "Salary");
      await enter(code);
      expect(isOnlyHere(C)).toBe(true);
    });
    await on(laptop, async () => {
      await open(C, "edit", "Ours");
      await must(sync());
    });
    await on(tablet, async () => {
      const start = server.sent.length;
      const member = getRoom(C)?.memberId;
      await must(sync());
      expect(server.sent.slice(start)).toHaveLength(1); // it only read the list
      expect([isOnlyHere(C), boardKept(C), codeState().onlyHere.boards]).toEqual([false, "yes", []]);
      expect(getRoom(C)).toMatchObject({ name: "Ours", memberId: member });
      await updateRoom(C, { name: "Garden" });
      await must(sync());
    });
    await calm();
    await both(() => expect(getRoom(C)?.name).toBe("Garden"));
    await on(laptop, () => removeRoom(C));
    await calm();
    await on(tablet, async () => {
      await must(sync());
      expect(here()).toEqual([A, B]);
    });
  });

  it("another code: asks first when changes are not in the old list, and never merges the two", async () => {
    const code = await pair();
    const other = new Device();
    const second = await on(other, async () => {
      await open(D);
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(laptop, async () => {
      const found = await look(second);
      await open(C);
      breakOn(/PUT/, { status: 503, code: "storage_unavailable" });
      expect(await useCode(found, { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "code_unsent", waiting: 1 });
      expect(shownCode()).toBe(code);
      await must(useCode(found, { evenUnsent: true }, server.client()));
      heal();
      await must(sync());
      expect([shownCode(), here(), codeState().onlyHere.boards.length]).toEqual([second, [A, B, C, D], 3]);
    });
    expect(await listed(second)).toEqual([D]);
    expect(await listed(code)).toEqual([A, B]);
  });

  it("only copying the boards keeps no code and changes nothing on the server, now or later", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(B, "view");
      const found = await look(code);
      // Only the better link of the list is asked for, like in a sync.
      expect(await asked(async () => expect(await copy(found)).toEqual({ ok: true, count: 2 }))).toEqual([`GET /rooms/${B}`]);
      expect([here(), codeState().state, shownCode()]).toEqual([[A, B], "off", null]);
      expect(getRoom(B)).toMatchObject({ role: "edit", link: linkOf(B, "edit"), memberName: "Ana Maria", joined: true });
      expect(await asked(async () => expect(await copy(found)).toEqual({ ok: true, count: 0 }))).toEqual([]);
    });
    const own = new Device();
    await on(own, async () => {
      await open(C);
      await must(createCode(server.client()));
      await must(copy(await look(code)));
      await must(sync());
      expect([here(), await listed(shownCode()), isOnlyHere(A)]).toEqual([[A, B, C], [C], true]);
    });
  });

  it("copied boards that the person owns ask for their key to be saved, because nothing else keeps it here", async () => {
    const code = await pair();
    const off = (): unknown[] => [A, B].map((r) => getRoom(r)?.ownerKeyReminderOff);
    await on(new Device(), async () => {
      const found = await look(code);
      await open(A, "view");
      await must(copy(found));
      expect([getRoom(A)?.role, ...off()]).toEqual(["owner", false, true]);
    });
    await on(new Device(), async () => {
      const found = await look(code);
      await must(copy(found));
      expect(off()).toEqual([false, true]);
    });
    await on(new Device(), async () => {
      await open(C);
      await must(createCode(server.client()));
      await must(copy(await look(code)));
      expect(off()).toEqual([true, true]); // a code is kept here
    });
  });

  it("copied boards: a link that was replaced gives way, one that works or that nobody can check stays", async () => {
    const code = await pair();
    const old = await on(new Device(), async () => {
      const [found, later] = [await look(code), new Device()];
      // This browser may do more than the list says, so its own link decides.
      await open(B);
      expect(await copy(found)).toEqual({ ok: true, count: 1 });
      expect(getRoom(B)?.role).toBe("owner");
      return later;
    });
    await on(old, () => open(B, "edit"));
    await reset(B, "edit");
    await on(laptop, async () => {
      await open(B, "edit"); // the new link
      await must(sync());
    });
    await on(old, async () => {
      const found = await look(code);
      breakOn(/GET .rooms/, "down");
      const before = read();
      expect(await copy(found)).toMatchObject({ ok: false, code: "network" });
      expect(read()).toEqual(before);
      breakOn(/GET .rooms/, { status: 503, code: "storage_unavailable" });
      expect(await copy(found)).toEqual({ ok: true, count: 1 }); // board A
      expect(secretHere(B)).not.toBe(works(B, "edit"));
      heal();
      expect(await copy(found)).toEqual({ ok: true, count: 1 });
      expect(secretHere(B)).toBe(works(B, "edit"));
    });
    // The list has only a view link that works, and the join link of this browser is refused.
    const viewer = await on(new Device(), async () => {
      await open(D, "view");
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    const mine = new Device();
    await on(mine, async () => {
      await open(D, "edit");
      expect(await copy(await look(viewer))).toEqual({ ok: true, count: 0 });
      expect(getRoom(D)?.role).toBe("edit");
    });
    await reset(D, "edit");
    await on(mine, async () => {
      expect(await copy(await look(viewer))).toEqual({ ok: true, count: 1 });
      expect(getRoom(D)).toMatchObject({ role: "view", link: linkOf(D, "view") });
    });
  });

  it("copied boards: a better link goes into the list of the code that this browser uses", async () => {
    const code = await pair();
    const theirs = await on(new Device(), async () => {
      await open(B);
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(laptop, async () => {
      expect(await copy(await look(theirs))).toEqual({ ok: true, count: 1 });
      await must(sync());
      expect(getRoom(B)?.role).toBe("owner");
    });
    expect((await listOf(code)).boards.find((b) => b.r === B)?.l.owner?.[1]).toBe(works(B, "owner"));
  });

  it("copied boards: what is in the list already is no board of this device only, and gets its better link", async () => {
    const code = await pair();
    const other = new Device();
    const theirs = await on(other, async () => {
      await open(C, "view");
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(phone, async () => {
      await open(C);
      await must(sync());
    });
    await on(laptop, async () => {
      await must(copy(await look(theirs))); // before this browser knows that its own list has C
      await must(sync());
      expect([isOnlyHere(C), boardKept(C), getRoom(C)?.role]).toEqual([false, "yes", "owner"]);
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it("a copied board whose removal is not sent yet stays, and the second yes brings it back everywhere", async () => {
    const code = await pair();
    await on(laptop, async () => {
      const found = await on(new Device(), () => look(code));
      const join = (shown = codeState()) => joinDeviceBoards(shown, server.client());
      await removeRoom(A);
      await must(copy(found));
      breakOn(/PUT/, { status: 503, code: "storage_unavailable" });
      expect((await sync()).ok).toBe(false);
      heal();
      await must(sync());
      expect([here(), isOnlyHere(A), await listed(code)]).toEqual([[A, B], true, [B]]);
      await must(join());
      expect([here(), isOnlyHere(A), await listed(code)]).toEqual([[A, B], false, [A, B]]);

      // Removed and copied in another tab, while the second yes, of a page that still names it, sends what waits.
      await open(C);
      const shown = { ...codeState(), onlyHere: { boards: [{ id: A, name: "" }], apps: [] } };
      let copied: Promise<unknown> = Promise.resolve();
      during(/PUT/, async () => {
        await removeRoom(A);
        copied = copy(found);
      });
      await must(join(shown));
      expect(await copied).toEqual({ ok: true, count: 1 });
      expect([here(), isOnlyHere(A), await listed(code)]).toEqual([[A, B, C], false, [A, B, C]]);
    });
    await calm();
    await both(() => expect(here()).toEqual([A, B, C]));
  });

  it("copying that fails changes nothing", async () => {
    const code = await pair();
    await on(new Device(), async () => {
      await open(C);
      await must(createCode(server.client()));
      changeCode((s) => (s.only = [D]));
      const found = await on(new Device(), () => look(code));
      const before = read();
      failWrites(ROOMS_KEY);
      expect(await copy(found)).toMatchObject({ ok: false, code: "code_storage" });
      vi.restoreAllMocks();
      expect(read()).toEqual(before);
    });
  });

  it("goes by the list as it is at the choice, not as the page showed it", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C);
      addApp(app(1), A);
      const found = await look(code);
      await on(laptop, async () => {
        await open(C);
        addApp(app(1), A);
        await must(sync());
      });
      await must(useCode(found, { evenUnsent: false }, server.client()));
      expect(codeState()).toMatchObject({ boards: 3, waiting: 0, onlyHere: { boards: [], apps: [] } });
    });
  });

  it("changes nothing when the list cannot be read at the choice", async () => {
    const code = await pair();
    await on(new Device(), async () => {
      await open(C);
      const found = await look(code);
      const before = read();
      server.fault = () => "down";
      expect(await useCode(found, { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "network" });
      heal();
      await on(laptop, () => must(deleteList(codeState().id, server.client())));
      expect(await useCode(found, { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "code_unknown" });
      expect(read()).toEqual(before);
    });
  });

  it("a board that is opened by its link while a sync runs joins the list, and stays here no longer", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C, "owner", "Private");
      await enter(code);
      await removeRoom(C);
      changeCode((s) => (s.only = [C])); // as after a removal of a board that the list has too
      await updateRoom(A, { name: "Alpha" });
      during(/PUT/, async () => open(C));
      await must(sync());
      expect([readCode()?.only, readCode()?.todo.boards.map((b) => b.r)]).toEqual([[], [C]]);
      await must(joinDeviceBoards(codeState(), server.client()));
      expect(codeState()).toMatchObject({ state: "on", waiting: 0, problem: null });
      expect([isOnlyHere(C), await listed(code)]).toEqual([false, [A, B, C]]);

      // The same when the write does not work.
      await removeRoom(C);
      await must(sync());
      changeCode((s) => (s.only = [C]));
      await updateRoom(A, { name: "Beta" });
      during(/PUT/, async () => open(C));
      breakOn(/PUT/, { status: 507, code: "storage_full" });
      expect(await sync()).toMatchObject({ ok: false });
      expect(readCode()?.only).toEqual([]);
      heal();
      // Were it in both all the same, the second yes would not list it twice.
      changeCode((s) => (s.only = [C]));
      await must(joinDeviceBoards(codeState(), server.client()));
      expect([codeState().waiting, await listed(code)]).toEqual([0, [A, B, C]]);
    });
  });

  it("a board that is here when the code is entered stays, also when another device removed it before and says so later", async () => {
    const code = await pair();
    await on(phone, () => must(stopCode(codeState().id, { evenUnsent: false }, server.client())));
    await on(laptop, async () => {
      await removeRoom(A); // without a connection
      await removeRoom(B);
    });
    await on(phone, async () => {
      await open(A);
      await open(B, "view"); // the list has a better link
      await enter(code);
      expect(codeState()).toMatchObject({ waiting: 0, onlyHere: { boards: [] } });
    });
    await calm();
    await both(() => expect(here()).toEqual([A, B]));
    expect((await listOf(code)).boards.find((b) => b.r === B)?.l.view).toBeUndefined(); // the lower link was not added
  });

  it("a board that another device removed meanwhile keeps its name and member when it stays", async () => {
    const code = await pair();
    const whole = async (r: string): Promise<void> => {
      await calm();
      const one = (await listOf(code)).boards.find((b) => b.r === r);
      expect([one?.n?.[1], one?.m?.[2]]).toEqual([`Board ${r.slice(0, 2)}`, "Ana Maria"]);
      await both(() => expect(getRoom(r)).toMatchObject({ name: `Board ${r.slice(0, 2)}`, joined: true }));
    };
    const removedOnLaptop = (r: string) => on(laptop, async () => {
      await removeRoom(r);
      await must(sync());
    });
    // Removed between the look at the code and the choice: it stays on this device only, as it is.
    await on(phone, async () => {
      await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
      const found = await look(code);
      await removedOnLaptop(A);
      const before = getRoom(A);
      await must(useCode(found, { evenUnsent: false }, server.client()));
      expect([getRoom(A), isOnlyHere(A), await listed(code)]).toEqual([before, true, [B]]);
      await must(joinDeviceBoards(codeState(), server.client()));
    });
    await whole(A);
    // Opened again by its link, and removed before that is in the list.
    await on(phone, () => open(B, "edit"));
    await removedOnLaptop(B);
    await whole(B);
    // A new name while that is on its way.
    await on(phone, () => open(A));
    await removedOnLaptop(A);
    await on(phone, async () => {
      during(/PUT/, () => updateRoom(A, { name: "Garden" }));
      await must(sync());
    });
    await calm();
    await both(() => expect(getRoom(A)?.name).toBe("Garden"));
  });

  it("is refused while an app of its list opens a board that would stay here", async () => {
    const code = await pair();
    await on(laptop, async () => {
      addApp(app(1), A);
      await must(sync());
      await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
      await open(C, "owner", "Private");
      changeAiStore((s) => (s.known[app(1).c] = [A, C].map((r) => ({ r, t: "AAAAAAAAAAA", n: "" }))));
      server.rooms.get(C)?.tokens.push({ tokenId: "AAAAAAAAAAA", kind: "web", rights: "edit", nameBlob: "", secretHash: "" });
      const before = read();
      const answer = await useCode(await look(code), { evenUnsent: false }, server.client());
      expect(answer).toMatchObject({ ok: false, code: "ai_board_here", roomId: C });
      expect(read()).toEqual(before);
      changeAiStore((s) => (s.known[app(1).c] = [{ r: A, t: "AAAAAAAAAAA", n: "" }])); // closed for the app
      await enter(code);
      expect(codeState().onlyHere.boards).toEqual([{ id: C, name: "Private" }]);
    });
  });

  it("the second yes takes only what the question named, not what stays here since", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      addApp(app(1), C);
      changeCode((s) => Object.assign(s, { only: [C, app(1).c], todo: EMPTY }));
      const shown = codeState();
      expect(shown.onlyHere).toEqual({ boards: [{ id: C, name: getRoom(C)?.name }], apps: [{ id: app(1).c, name: "App 1" }] });
      // Another tab copies a board and an app stays here, while the question is open or the yes sends what waits.
      await makeRoom(id(5));
      await open(D);
      addApp(app(2), A);
      changeCode((s) => Object.assign(s, { only: [...s.only, D, app(2).c], todo: EMPTY }));
      during(/GET .my-boards/, async () => {
        await open(id(5));
        changeCode((s) => Object.assign(s, { only: [...s.only, id(5)], todo: EMPTY }));
      });
      await must(joinDeviceBoards(shown, server.client()));
      expect([codeState().onlyHere.boards.map((b) => b.id).sort(), appNames()]).toEqual([[D, id(5)], ["App 2"]]);
      await must(sync());
    });
    expect([await listed(code), (await listOf(code)).ai.map((a) => a.c)]).toEqual([[A, B, C], [app(1).c]]);
  });

  it("the second yes changes nothing when the list has no place", async () => {
    const code = await pair();
    const list = await listOf(code);
    const more = Array.from({ length: 198 }, (_, i) => ({ r: b64u(new Uint8Array(16).fill(2).fill(i, 3, 4)), k: b64u(KEY), l: { edit: [T0, b64u(newSecret())] as [number, string] } }));
    await put(code, { ...list, boards: [...list.boards, ...more] });
    const tablet = new Device();
    await on(tablet, async () => {
      await open(C);
      await enter(code);
      const before = read();
      expect(await joinDeviceBoards(codeState(), server.client())).toMatchObject({ ok: false, code: "list_full" });
      expect(read()).toEqual(before);
    });
  });

  it("the second yes changes nothing when another device took the last place, the list cannot be read, or the apps have no place", async () => {
    const code = await pair();
    await on(new Device(), async () => {
      await open(C);
      addApp(app(30), C);
      await known(app(30));
      await enter(code);
      const join = () => joinDeviceBoards(codeState(), server.client());
      const isUntouched = (): void => {
        expect(codeState()).toMatchObject({ waiting: 0, onlyHere: { boards: [{ id: C }], apps: [{ id: app(30).c, name: "App 30" }] } });
      };
      const list = await listOf(code);
      server.fault = () => "down";
      expect(await join()).toMatchObject({ ok: false, code: "network" });
      isUntouched();
      heal();
      const more = Array.from({ length: 198 }, (_, i) => ({ r: b64u(new Uint8Array(16).fill(2).fill(i, 3, 4)), k: b64u(KEY), l: { edit: [T0, b64u(newSecret())] as [number, string] } }));
      await put(code, { ...list, boards: [...list.boards, ...more] });
      expect(await join()).toMatchObject({ ok: false, code: "list_full" });
      isUntouched();
      await put(code, { ...list, boards: [...list.boards, ...more], ai: Array.from({ length: 20 }, (_, i) => app(i + 1)) });
      expect(await join()).toMatchObject({ ok: false, code: "ai_full" });
      isUntouched();
      server.lists.clear();
      expect(await join()).toMatchObject({ ok: false, code: "code_ended" });
      expect(isOnlyHere(C)).toBe(true);
    });
  });

  it("the second yes counts when only the upload after it fails", async () => {
    const code = await pair();
    await on(new Device(), async () => {
      await open(C);
      await enter(code);
      breakOn(/PUT/, { status: 507, code: "storage_full" });
      expect(await joinDeviceBoards(codeState(), server.client())).toEqual({ ok: true });
      expect(codeState()).toMatchObject({ waiting: 1, onlyHere: { boards: [] }, problem: { code: "storage_full" } });
      heal();
      await must(sync());
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it.each([[ROOMS_KEY, 0], [CODE_KEY, 2]])("a storage that is full once the code is in use is a problem of the list, not of the code (%s)", async (key, from) => {
    const code = await pair();
    await on(new Device(), async () => {
      await open(C);
      await must(createCode(server.client()));
      const found = await look(code);
      const used = shownCode();
      failWrites(key, from);
      expect(await useCode(found, { evenUnsent: false }, server.client())).toEqual({ ok: true, used });
      expect([shownCode(), codeState().problem?.code]).toEqual([code, "code_storage"]);
      vi.restoreAllMocks();
      await must(sync());
      expect([here(), codeState().problem, codeState().onlyHere.boards.map((b) => b.id)]).toEqual([[A, B, C], null, [C]]);
    });
  });

  it.each(["entering another code", "stopping"])("a change that another tab makes at the last moment is not lost by %s", async (what) => {
    const code = await pair();
    const second = await on(new Device(), async () => {
      await open(D);
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(laptop, async () => {
      const found = await look(second);
      const work = (evenUnsent: boolean) =>
        what === "stopping" ? stopCode(codeState().id, { evenUnsent }, server.client()) : useCode(found, { evenUnsent }, server.client());
      if (what === "stopping") {
        // Another tab holds the lock once more after the changes were sent.
        const { locks } = laptop;
        let n = 0;
        vi.stubGlobal("navigator", { locks: { request: async (...args: Parameters<FakeLocks["request"]>) => {
          if (args[0] === "kanished.code" && ++n === 2) await removeRoom(A);
          return locks.request(...args);
        } } });
      } else during(/GET .my-boards/, async () => during(/GET .my-boards/, () => removeRoom(A)));
      expect(await work(false)).toMatchObject({ ok: false, code: "code_unsent", waiting: 1 });
      expect(shownCode()).toBe(code);
      await must(work(false));
      expect(shownCode()).not.toBe(code);
    });
    expect(await listed(code)).toEqual([B]);
  });

  it("a board that stays here and is removed does not come back, and is not removed elsewhere", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      await open(B, "owner");
      await enter(code);
      await removeRoom(B);
      await must(sync());
      expect(here()).toEqual([A]);
      await must(joinDeviceBoards(codeState(), server.client()));
      expect(here()).toEqual([A]);
    });
    expect(await listed(code)).toEqual([A, B]);
  });
});

// Two tabs of one browser have the same storage. A page that still shows the first list has its id.
describe("the reminder to save the owner key", () => {
  // off is what the person or the list said about each owner board of this device.
  const off = (): Record<string, boolean> =>
    Object.fromEntries(listRooms().filter((r) => r.role === "owner").map((r) => [r.roomId, r.ownerKeyReminderOff]));
  // ready gives the phone board A from the list, C and D that stay here (D with its reminder on), and an owner
  // link of B whose key was saved. It returns the id of the list.
  async function ready(): Promise<string> {
    await pair();
    await on(laptop, async () => {
      await open(B);
      await must(sync());
    });
    await on(phone, async () => {
      await must(sync());
      await open(C);
      await open(D);
      await updateRoom(C, { ownerKeyReminderOff: true });
      await updateRoom(B, { ownerKeySaved: true });
      changeCode((s) => Object.assign(s, { only: [C, D], todo: EMPTY }));
      expect(off()).toEqual({ [A]: true, [B]: true, [C]: true, [D]: false });
    });
    return on(phone, () => codeState().id);
  }
  const back = (): Record<string, boolean> => ({ [A]: false, [B]: true, [C]: true, [D]: false });

  it.each([
    ["stopped", (list: string) => stopCode(list, { evenUnsent: false }, server.client())],
    ["deleted", (list: string) => deleteList(list, server.client())],
  ])("comes back when the code is %s, only for a board that the list kept", async (_, leave) => {
    const list = await ready();
    await on(phone, async () => {
      await must(leave(list));
      expect([codeState().state, off()]).toEqual(["off", back()]);
    });
  });

  it("comes back once when the list has ended, and a dismissed one stays away", async () => {
    const list = await ready();
    server.lists.clear();
    await on(phone, async () => {
      expect(await sync()).toMatchObject({ code: "code_ended" });
      expect(off()).toEqual(back());
      await updateRoom(A, { ownerKeyReminderOff: true });
      expect(await sync()).toMatchObject({ code: "code_ended" });
      await must(stopCode(list, { evenUnsent: false }, server.client()));
      expect(off()[A]).toBe(true);
    });
  });

  it("comes back when another person's list takes the place of the own one", async () => {
    await ready();
    const other = new Device();
    const room = id(9);
    await makeRoom(room);
    const theirs = await on(other, async () => {
      await open(room);
      await must(createCode(server.client()));
      return shownCode() ?? "";
    });
    await on(phone, async () => {
      await enter(theirs);
      expect(isOnlyHere(A)).toBe(true);
      expect(off()).toEqual({ ...back(), [room]: true });
    });
  });

  it("stays away for a failed sync and for a new code of the same list", async () => {
    await ready();
    await on(phone, async () => {
      breakOn(/my-boards/, "down");
      expect((await sync()).ok).toBe(false);
      expect([codeState().problem?.code, boardKept(A), off()[A]]).toEqual(["network", "yes", true]);
      heal();
      await must(useNewCode(await prepare(), server.client()));
      expect([boardKept(A), off()[A]]).toEqual(["yes", true]);
    });
  });

  it("storage that refuses the rooms does not keep the code in use", async () => {
    const list = await ready();
    await on(phone, async () => {
      failWrites(ROOMS_KEY);
      await must(stopCode(list, { evenUnsent: false }, server.client()));
      expect([codeState().state, here().length, off()[A]]).toEqual(["off", 4, true]);
    });
  });
});

describe("a page that shows another list than the one in use", () => {
  const client = () => server.client();
  const CHANGED_TEXT = "This browser uses another code now. Look at this page again.";
  const changed = { ok: false, code: "code_changed", message: CHANGED_TEXT };

  // twoLists: the laptop has the first code, its own board D only here and an app. The second code belongs
  // to somebody else and opens C.
  async function twoLists(): Promise<{ first: string; second: string; page: string; shown: CodeState }> {
    const first = await pair();
    const second = await on(new Device(), async () => {
      await open(C);
      await must(createCode(client()));
      return shownCode() ?? "";
    });
    const shown = await on(laptop, async () => {
      addApp(app(1), A);
      await must(sync());
      await open(D);
      changeCode((s) => Object.assign(s, { only: [D], todo: EMPTY }));
      return codeState();
    });
    return { first, second, page: shown.id, shown };
  }
  const lists = async (...codes: string[]): Promise<string[][]> => Promise.all(codes.map(listed));

  it("the second yes for the first list sends nothing to the second one", async () => {
    const { first, second, shown } = await twoLists();
    await on(laptop, async () => {
      await enter(second);
      const before = read();
      expect(await asked(async () => expect(await joinDeviceBoards(shown, client())).toEqual(changed))).toEqual([]);
      expect(read()).toEqual(before);
      await must(sync());
      expect(codeState().onlyHere.boards.map((b) => b.id).sort()).toEqual([A, B, D]);
    });
    expect([await lists(first, second), (await listOf(second)).ai]).toEqual([[[A, B], [C]], []]);
  });

  it("the same while the second code is being entered: what waits for it does nothing", async () => {
    const { first, second, page, shown } = await twoLists();
    await on(laptop, async () => {
      const found = await look(second);
      const waiting: Promise<unknown>[] = [];
      during(/GET .my-boards/, async () => { // the first code is synced once more
        during(/GET .my-boards/, async () => { // now the second one is read under the lock
          waiting.push(joinDeviceBoards(shown, client()), deleteList(page, client()));
        });
      });
      await must(useCode(found, { evenUnsent: true }, client()));
      expect(await Promise.all(waiting)).toEqual([changed, changed]);
    });
    expect(await lists(first, second)).toEqual([[A, B], [C]]);
  });

  it("a code is not entered when another tab took one into use whose changes were not sent", async () => {
    const { first, second, page } = await twoLists();
    await on(laptop, async () => {
      const found = await look(second);
      const waiting: Promise<unknown>[] = [];
      await laptop.locks.request("kanished.code", { signal: new AbortController().signal }, async () => {
        waiting.push(useCode(found, { evenUnsent: true }, client()));
        changeCode((s) => (s.id = "another"));
      });
      expect(await waiting[0]).toEqual(changed);
      expect([shownCode(), codeState().id]).toEqual([first, "another"]);
      // One that the other tab stopped using has nothing to lose.
      changeCode((s) => (s.id = page));
      during(/GET .my-boards/, async () => localStorage.removeItem(CODE_KEY));
      await must(useCode(found, { evenUnsent: false }, client()));
      expect(shownCode()).toBe(second);
    });
  });

  it("a code is not entered over a first one that another tab brought into use and saved meanwhile", async () => {
    const { second } = await twoLists();
    await on(new Device(), async () => {
      await open(C);
      breakOn(/POST .my-boards/, "down");
      expect((await createCode(client())).ok).toBe(false);
      heal();
      const found = await look(second);
      const { id: list, state } = codeState();
      expect(state).toBe("pending");
      let entering: Promise<unknown> = Promise.resolve();
      // The other tab has the lock and makes the list. The person saves the code there.
      during(/POST .my-boards/, async () => void (entering = useCode(found, { evenUnsent: false }, client())));
      await must(sync());
      const first = shownCode();
      expect([await markCodeSaved(list), first === second]).toEqual([{ ok: true }, false]);
      expect(await entering).toEqual(changed);
      expect([shownCode(), codeState().id, codeState().saved]).toEqual([first, list, true]);
      // The person sees it now, and can say yes again.
      await must(useCode(found, { evenUnsent: false }, client()));
      expect(shownCode()).toBe(second);
    });
  });

  it("saying that the code was saved counts only for the list that the page showed", async () => {
    const { second, page } = await twoLists();
    await on(laptop, async () => {
      await enter(second);
      changeCode((s) => (s.saved = false));
      expect(await markCodeSaved(page)).toEqual(changed);
      expect(codeState().saved).toBe(false);
      expect(await markCodeSaved(codeState().id)).toEqual({ ok: true });
      expect(codeState().saved).toBe(true);
    });
  });

  it("deleting and stopping leave the second list and its code alone", async () => {
    const { first, second, page } = await twoLists();
    await on(laptop, async () => {
      await enter(second);
      expect(await deleteList(page, client())).toEqual(changed);
      expect(await asked(async () => expect(await stopCode(page, { evenUnsent: true }, client())).toEqual(changed))).toEqual([]);
      expect(shownCode()).toBe(second);
      // Another code is entered while the changes of the first one are sent.
      const now = codeState().id;
      during(/GET .my-boards/, async () => changeCode((s) => (s.id = page)));
      expect(await stopCode(now, { evenUnsent: true }, client())).toEqual(changed);
      expect(shownCode()).toBe(second);
      await must(stopCode(page, { evenUnsent: false }, client()));
    });
    expect(await lists(first, second)).toEqual([[A, B], [C]]);
  });

  it("a new code that was shown for the first list is never used for the second one", async () => {
    const { first, second } = await twoLists();
    await on(laptop, async () => {
      const shown = await prepare();
      await enter(second);
      expect(await asked(async () => expect(await useNewCode(shown, client())).toEqual(changed))).toEqual([]);
      await enter(first);
      expect(await asked(async () => expect(await useNewCode(shown, client())).toEqual(changed))).toEqual([]);
      const third = await prepare();
      // Another list is in use before the page has the answer.
      during(/POST .my-boards.code/, async () => changeCode((s) => {
        Object.assign(s, { id: "another", code: second, list: EMPTY, todo: EMPTY, only: [A, B, D, app(1).c] });
        delete s.next;
      }));
      expect(await useNewCode(third, client())).toEqual(changed);
    });
    expect(await listed(second)).toEqual([C]);
  });

  it("a new code that waits for the first list is not tried again for the second one", async () => {
    await pair();
    await on(laptop, async () => {
      const made = await prepare();
      changeCode((s) => (s.next = made.code)); // sent before the page was loaded
      const request = laptop.locks.request.bind(laptop.locks);
      vi.spyOn(laptop.locks, "request").mockImplementationOnce((...args) => {
        changeCode((s) => {
          Object.assign(s, { id: "another", refused: "storage_full" });
          delete s.next;
        });
        return request(...args);
      });
      expect(await asked(async () => expect(await useNewCode(made, server.client())).toMatchObject({ ok: false, code: "code_changed" }))).toEqual([]);
      expect(readCode()?.next).toBeUndefined();
    });
  });

  it("the id stays with a new code for the same list, and another list has another one", async () => {
    const { second, page } = await twoLists();
    await on(laptop, async () => {
      await must(useNewCode(await prepare(), client()));
      expect(codeState().id).toBe(page);
      server.lists.delete((await keys(shownCode() ?? "")).hash);
      await sync();
      expect(codeState()).toMatchObject({ state: "ended", id: page });
      await must(createCode(client()));
      const { id: made } = codeState();
      await enter(second);
      expect(new Set([page, made, codeState().id, ""]).size).toBe(4);
    });
  });

  it("a code that another tab stopped using is said as that, not as one that is being saved", async () => {
    const { first, page, shown } = await twoLists();
    await on(laptop, async () => {
      const made = await prepare();
      await must(stopCode(page, { evenUnsent: false }, client()));
      expect(codeState()).toMatchObject({ id: "", state: "off" });
      const off = { ok: false, code: "code_off", message: "This browser does not use a code any more." };
      expect(await markCodeSaved(page)).toEqual(off);
      const work = [prepareNewCode, () => useNewCode(made, client()), () => joinDeviceBoards(shown, client()), () => deleteList(page, client()), () => stopCode(page, { evenUnsent: false }, client())];
      expect(await asked(async () => {
        for (const one of work) expect(await one()).toEqual(off);
      })).toEqual([]);
    });
    expect(await listed(first)).toEqual([A, B]);
  });
});

describe("AI apps in the list", () => {
  it("travel with their secret, and so does the end of one", async () => {
    const code = await pair();
    await on(laptop, async () => {
      addApp(app(1), A);
      expect(codeState().waiting).toBe(1);
      await must(sync());
      expect(codeState().waiting).toBe(0);
    });
    await on(phone, async () => {
      await must(sync());
      expect(readAiStore().ai).toEqual([app(1)]);
      changeAiStore((s) => (s.ai = s.ai.map((a) => ({ ...a, off: true as const, at: 9 }))));
      await must(sync());
    });
    await calm();
    await on(laptop, () => expect(appsHere()).toEqual([]));
    expect((await listOf(code)).ai).toEqual([app(1, { off: true, at: 9 })]);
  });

  it("of a browser that enters a code stay there until the second yes", async () => {
    const code = await pair();
    const tablet = new Device();
    await on(tablet, async () => {
      addApp(app(1), C);
      addApp(app(2, { off: true }));
      const start = server.sent.length;
      await enter(code);
      expect(codeState().onlyHere).toEqual({ boards: [], apps: [{ id: app(1).c, name: "App 1" }] });
      expect((await listOf(code)).ai).toEqual([]);
      expect(server.sent.slice(start).filter((t) => t.includes("PUT"))).toEqual([]);
      await must(joinDeviceBoards(codeState(), server.client()));
      expect((await listOf(code)).ai).toEqual([app(1)]);
      expect(appNames()).toEqual([]);
    });
  });

  it("a new one that opens a board which stays here is not sent", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      changeCode((s) => Object.assign(s, { only: [C], todo: EMPTY }));
      addApp(app(1), A, C);
      addApp(app(2), A);
      await must(sync());
      expect((await listOf(code)).ai).toEqual([app(2)]);
      expect(appNames()).toEqual(["App 1"]);
      expect(appsHere()).toEqual([app(1).c, app(2).c]);
    });
  });

  it("more than 20 together: the boards go on, and the app says it", async () => {
    const code = await pair();
    const apps = Array.from({ length: 20 }, (_, i) => app(i + 1));
    await put(code, { ...(await listOf(code)), ai: apps });
    await on(laptop, async () => {
      addApp(app(30), A);
      await open(C);
      await must(sync());
      expect(codeState().problem?.code).toBe("ai_full");
      expect(await listed(code)).toEqual([A, B, C]);
      expect((await listOf(code)).ai).toEqual(apps);
      expect(appsHere()).toContain(app(30).c);
    });
  });

  it("an app without a place in the list waits, and leaving the code asks first", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: Array.from({ length: 20 }, (_, i) => app(i + 1)) });
    await on(laptop, async () => {
      await must(sync());
      changeAiStore((s) => (s.ai = [app(30), app(31)]));
      changeCode((s) => (s.only = [app(31).c]));
      await must(sync());
      expect([codeState().waiting, codeState().problem?.code]).toEqual([1, "ai_full"]);
      expect(await stopCode(codeState().id, { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "code_unsent", waiting: 1 });
      expect(shownCode()).toBe(code);
    });
  });

  it("an app whose end this browser cannot save does not go back into the list, now or later", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: Array.from({ length: 20 }, (_, i) => app(i + 1)) });
    await on(laptop, () => must(sync()));
    // Another device disconnected the first app, connected one more, and disconnected that one too.
    const ai = [...Array.from({ length: 19 }, (_, i) => app(i + 2)), app(21, { off: true })];
    await put(code, { ...(await listOf(code)), ai });
    await on(laptop, async () => {
      failWrites("kanished.ai.v1");
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards", "GET /ai-connection"]);
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);
      vi.restoreAllMocks();
      await must(sync());
      expect(codeState().waiting).toBe(0);
    });
    expect((await listOf(code)).ai).toEqual(ai);
  });

  it("an app whose end has no place in the list does not come back, and the others go on", async () => {
    const code = await pair();
    const apps = Array.from({ length: 21 }, (_, i) => app(i + 1));
    const ids = (from: number): string[] => apps.slice(from).map((a) => a.c).sort();
    const end = async (i: number): Promise<void> => {
      changeAiStore((s) => (s.ai = s.ai.map((a) => (a.c === app(i).c ? { ...a, off: true as const, at: 50 + i } : a))));
      await must(sync());
    };
    await put(code, { ...(await listOf(code)), ai: apps.slice(0, 20) });
    await both(() => must(sync()));
    await on(laptop, async () => {
      await end(1);
      addApp(app(21), A);
      await must(sync());
    });
    expect((await listOf(code)).ai.map((a) => a.c)).toEqual(ids(1));
    await on(phone, async () => {
      await open(C);
      breakOn(/PUT/, { status: 503, code: "storage_unavailable" });
      expect(await sync()).toMatchObject({ ok: false, code: "storage_unavailable" });
      expect(readCode()?.list.ai.map((a) => a.c)).toEqual(ids(1));
      heal();
      await must(sync());
      expect(codeState()).toMatchObject({ waiting: 0, problem: null });
      expect(appsHere()).toEqual(ids(1));
    });
    expect(await listed(code)).toEqual([A, B, C]);
    await on(laptop, () => end(2)); // a place is free: the first one must not take it
    await calm();
    await both(() => expect(appsHere()).toEqual(ids(2)));
  });

  it("an older copy of the list from a restored server gets the apps again, but never more than 20", async () => {
    const code = await pair();
    const older = await listOf(code);
    const apps = Array.from({ length: 20 }, (_, i) => app(i + 1));
    await put(code, { ...older, ai: apps });
    await on(laptop, () => must(sync()));
    await put(code, { ...older, ai: [app(40), app(41)] });
    await on(laptop, async () => {
      await open(C);
      await must(sync());
      expect((await listOf(code)).ai.map((a) => a.c)).toEqual([...apps.slice(0, 18), app(40), app(41)].map((a) => a.c).sort());
      expect(codeState().problem?.code).toBe("ai_full");
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  const twenty = (): MyAi[] => Array.from({ length: 20 }, (_, i) => app(i + 1));
  const idsOf = (...numbers: number[]): string[] => numbers.map((i) => app(i).c).sort();
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const end = (i: number): void => changeAiStore((s) => (s.ai = s.ai.map((a) => (a.c === app(i).c ? { ...a, off: true as const, at: 50 + i } : a))));

  it("an end that arrives together with a new app counts on this device too", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: twenty().slice(0, 19) });
    await both(() => must(sync()));
    await on(phone, async () => {
      addApp(app(30), A);
      await must(sync());
    });
    await on(laptop, async () => {
      addApp(app(40), A);
      await must(sync());
      expect(codeState().problem?.code).toBe("ai_full");
    });
    await on(phone, async () => {
      end(1);
      await must(sync());
    });
    await on(laptop, async () => {
      await must(sync());
      expect([appsHere(), codeState().problem]).toEqual([idsOf(...range(2, 19), 30, 40), null]);
    });
    await on(phone, async () => {
      await must(sync());
      end(2);
      await must(sync());
    });
    await calm();
    await both(() => expect(appsHere()).toEqual(idsOf(...range(3, 19), 30, 40)));
  });

  it("an end that is not in the list yet makes room for a new app and is still sent", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: twenty() });
    await both(() => must(sync()));
    await on(laptop, async () => {
      end(1);
      end(2);
      addApp(app(21), A);
      addApp(app(22), A);
      expect(() => addApp(app(23), A)).toThrow("ai_full");
      expect(codeState().waiting).toBe(4);
      await must(sync());
      expect(codeState()).toMatchObject({ waiting: 0, problem: null });
    });
    expect((await listOf(code)).ai.map((a) => a.c)).toEqual(idsOf(...range(3, 22)));
    await calm();
    await both(() => expect(appsHere()).toEqual(idsOf(...range(3, 22))));
    await on(laptop, () => {
      addApp(app(24, { off: true, at: 1 }));
      expect(readAiStore().ai).toHaveLength(20); // nothing is kept for longer than needed
      // The end of an app that stays here is news for nobody.
      changeCode((s) => (s.only = [app(3).c]));
      end(3);
      addApp(app(25), A);
      expect(readAiStore().ai).toHaveLength(20);
    });
  });

  it("the second yes leaves out an app that ended, although a full list does not say so any more", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: [...twenty().slice(0, 19), app(50, { off: true, at: 99 })] });
    await both(() => must(sync()));
    const next = await on(laptop, async () => {
      end(1);
      addApp(app(21), A); // 20 entries, and one place is free
      const made = await prepare();
      await must(useNewCode(made, server.client()));
      return shownCode() ?? "";
    });
    await on(phone, async () => {
      addApp(app(40), A); // one that works
      await known(app(40));
      expect(await sync()).toMatchObject({ code: "code_ended" });
      await enter(next);
      expect(appNames()).toEqual(["App 1", "App 40"]);
      breakOn(/GET .ai-connection/, "down");
      expect(await joinDeviceBoards(codeState(), server.client())).toMatchObject({ ok: false, code: "network" });
      expect(appNames()).toEqual(["App 1", "App 40"]);
      heal();
      await must(joinDeviceBoards(codeState(), server.client()));
      expect(appNames()).toEqual(["App 1"]);
    });
    const list = await listOf(next);
    expect(list.ai.map((a) => a.c)).not.toContain(app(1).c);
    expect(list.ai.map((a) => a.c)).toContain(app(40).c);
  });

  it("an app that stays here or is new is not asked for when a full list does not have it", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: twenty() });
    await on(laptop, async () => {
      await must(sync());
      changeAiStore((s) => (s.ai = [app(40), app(41)]));
      changeCode((s) => Object.assign(s, { only: [app(40).c], list: { ...s.list, ai: [...s.list.ai, app(40)] } }));
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards"]);
      expect(appsHere()).toEqual(expect.arrayContaining(idsOf(40, 41)));
    });
  });

  it("after the end of a list every app that stays here goes into the next one, whatever the old list had", async () => {
    await pair();
    await on(laptop, async () => {
      addApp(app(40), A);
      changeCode((s) => Object.assign(s, { only: [app(40).c], list: { ...s.list, ai: twenty() } }));
      server.lists.clear();
      expect(await sync()).toMatchObject({ code: "code_ended" });
      expect(await asked(() => must(joinDeviceBoards(codeState(), server.client())))).toEqual([]);
      expect(appNames()).toEqual([]);
    });
  });

  it("an app that a full list of a restored server does not have ends here only when the server does not know it", async () => {
    const code = await pair();
    await put(code, { ...(await listOf(code)), ai: twenty() });
    await both(() => must(sync()));
    const backup = server.backup();
    await on(laptop, async () => {
      end(1);
      end(2);
      addApp(app(21), A);
      addApp(app(22), A);
      await must(sync());
    });
    expect((await listOf(code)).ai.map((a) => a.c)).toEqual(idsOf(...range(3, 22)));
    server.restore(backup);
    await known(app(21));
    await on(laptop, async () => {
      breakOn(/GET .ai-connection/, { status: 503, code: "storage_unavailable" });
      expect(await sync()).toMatchObject({ ok: false, code: "storage_unavailable" }); // nobody knows
      expect(appsHere()).toEqual(idsOf(...range(3, 22)));
      heal();
      await must(sync());
      // The list of the backup brings the first app back, as it does with every end after it.
      expect([appsHere(), codeState().problem]).toEqual([idsOf(1, ...range(3, 21)), null]);
    });
    await calm();
    await both(() => expect(appsHere()).toEqual(idsOf(1, ...range(3, 21))));
  });

  it("that cannot be read do not stop the boards, but no code is entered over them", async () => {
    const code = await pair();
    await on(laptop, async () => {
      localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
      await open(C);
      await must(sync());
      expect(localStorage.getItem("kanished.ai.v1")).toBe(JSON.stringify({ v: 2 }));
    });
    const tablet = new Device();
    await on(tablet, async () => {
      localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
      expect(await useCode(await look(code), { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "list_newer" });
      expect(codeState().state).toBe("off");
    });
  });
});

// A real AI app, connected on the laptop to board A, and the browsers that manage it.
describe("AI apps on two browsers", () => {
  const client = () => server.client();
  const secretOf = (c: string): string => readAiStore().ai.find((a) => a.c === c)?.x[1] ?? "";
  const stepsOf = (what: string): number => readAiStore().steps.filter((s) => s.do === what).length;
  const isOff = async (code: string, c: string): Promise<boolean> => (await listOf(code)).ai.find((a) => a.c === c)?.off === true;
  // asApp returns the boards that the app opens with its token, as /mcp does. null: the token does not work.
  async function asApp(token: string): Promise<string[] | null> {
    const t = parseAiToken(token);
    const hash = await hashSecret(t);
    const rec = [...server.records.values()].find((x) => x.tokenHash === hash);
    if (rec === undefined) return null;
    const key = await openListKey(await importKey(await aiWrapKey(t)), rec.connectionId, "ai-key", rec.wrapped);
    const list = await openAiList(await importKey(key), rec.connectionId, rec.list);
    return list.boards.filter((b) => server.rooms.get(b.r)?.tokens.some((x) => x.tokenId === b.t)).map((b) => b.r);
  }
  const knows = async (secret: string): Promise<boolean> => server.records.has(await hashSecret(await aiAuth(fromB64u(secret))));

  // connected gives both browsers the code and the app.
  async function connected(): Promise<{ code: string; c: string; token: string }> {
    const code = await pair();
    const { id: c, token } = await on(laptop, async () => {
      const got = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "edit" }] }, client());
      if (!got.ok) throw new Error(got.code);
      await aiTokenShown(got.id);
      await must(sync());
      return got;
    });
    await on(phone, () => must(sync()));
    return { code, c, token };
  }
  async function newCodeOnLaptop(): Promise<string> {
    const made = await prepare();
    await must(useNewCode(made, client()));
    return made.code;
  }
  // behind leaves the phone with the new code and the old secret of the app: the laptop replaced it after
  // the phone read the list.
  async function behind(): Promise<{ code: string; c: string; token: string; old: string }> {
    const { c, token } = await connected();
    const code = await on(laptop, async () => {
      breakOn(/secret$/, { status: 500, code: "internal" });
      return newCodeOnLaptop();
    });
    heal();
    await on(phone, () => enter(code));
    await on(laptop, () => must(sync()));
    const old = await on(phone, () => secretOf(c));
    expect(await knows(old)).toBe(false);
    return { code, c, token, old };
  }

  it("each one manages the app that the other connected", async () => {
    const { code, c, token } = await connected();
    await on(phone, async () => {
      expect(listAiApps()).toMatchObject({ apps: [{ id: c, name: "Claude" }] });
      await open(C);
      await must(setAiBoard(c, C, "read", client()));
      await must(setAiRights(c, A, "read", client()));
      expect(await readAiApp(c, client())).toMatchObject({ app: { boards: [{ roomId: A, access: "read" }, { roomId: C, access: "read" }] } });
      expect(await asApp(token)).toEqual([A, C]);
      expect(await disconnectAiApp(c, client())).toEqual({ ok: true, later: false, left: [] });
      await must(sync());
    });
    expect(await isOff(code, c)).toBe(true);
    await on(laptop, async () => {
      // This page does not know it yet.
      expect(await readAiApp(c, client())).toMatchObject({ ok: false, code: "ai_gone" });
      expect(listAiApps()).toEqual({ ok: true, apps: [] });
    });
  });

  it("connecting, disconnecting and a new secret ask for a sync", async () => {
    const asks = vi.fn();
    window.addEventListener(CHANGED, asks);
    try {
      const { c } = await connected();
      asks.mockClear();
      await on(laptop, async () => {
        await disconnectAiApp(c, client());
        expect(asks).toHaveBeenCalledTimes(1);
        const second = await connectAiApp({ name: "Second", boards: [{ roomId: A, access: "read" }] }, client());
        expect(asks).toHaveBeenCalledTimes(2);
        if (!second.ok) throw new Error(second.code);
        // The page finishes a disconnect without a sync.
        await must(sync());
        breakOnce(/DELETE .ai-connection/, "down");
        expect(await disconnectAiApp(second.id, client())).toMatchObject({ later: true });
        asks.mockClear();
        await finishAiSteps(client());
        expect([asks.mock.calls.length, listAiApps()]).toEqual([1, { ok: true, apps: [] }]);
        await finishAiSteps(client());
        expect(asks).toHaveBeenCalledTimes(1);
      });
    } finally {
      window.removeEventListener(CHANGED, asks);
    }
  });

  it("a new code gives the app a new secret; the app and the other browser go on", async () => {
    const { c, token } = await connected();
    const old = await on(laptop, () => secretOf(c));
    const code = await on(laptop, async () => {
      const made = await newCodeOnLaptop();
      expect(secretOf(c)).not.toBe(old);
      expect([stepsOf("new-secret"), codeState().waiting]).toEqual([0, 0]);
      expect((await listOf(made)).ai.map((a) => a.x[1])).toEqual([secretOf(c)]);
      return made;
    });
    expect([await knows(old), await asApp(token)]).toEqual([false, [A]]);
    await on(phone, async () => {
      await enter(code);
      await must(setAiRights(c, A, "read", client()));
    });
    await calm();
  });

  it.each<Fault>(["down", "lost", "late", "short", { status: 500, code: "internal" }, { status: 502, code: "", done: true }, { status: 429, code: "rate_limited" }])(
    "a new secret whose request breaks (%j) is finished by a later sync, and the app's token never stops", async (fault) => {
      const { c, token } = await connected();
      await on(laptop, async () => {
        const again = await newAiAppToken(c, client()); // nobody has seen this one
        const made = again.ok ? again.token : "";
        expect(await asApp(token)).toBeNull();
        breakOn(/secret$/, fault);
        const code = await newCodeOnLaptop();
        expect(await asApp(made)).toEqual([A]);
        heal();
        await server.arrive();
        await must(sync());
        expect(await knows(secretOf(c))).toBe(true);
        expect([stepsOf("new-secret"), codeState().waiting]).toEqual([0, 0]);
        expect((await listOf(code)).ai.map((a) => a.x[1])).toEqual([secretOf(c)]);
        expect(await asApp(made)).toEqual([A]);
        if (typeof fault === "object" && fault.done !== true) {
          expect(await readAiApp(c, client())).toMatchObject({ app: { gone: false, tokenUnseen: true } });
        }
      });
      expect(server.records.size).toBe(1);
    });

  it.each<Fault>(["closed", "closed-late"])("a tab that closes while the secret is replaced (%s): the page still manages the app", async (fault) => {
    const { c, token } = await connected();
    await on(laptop, async () => {
      breakOnce(/secret$/, fault);
      const closed = new Promise<void>((done) => (server.onClosed = done));
      void newCodeOnLaptop();
      await closed;
      laptop.locks.closeTab();
      expect(codeState().waiting).toBe(1);
      expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: false } });
      await must(sync());
      expect([stepsOf("new-secret"), await knows(secretOf(c)), await asApp(token)]).toEqual([0, true, [A]]);
    });
  });

  it("a secret that is still to be replaced is no reason to say that all is in the list", async () => {
    await connected();
    await on(laptop, async () => {
      breakOn(/secret$/, { status: 500, code: "internal" });
      await newCodeOnLaptop();
      expect(await stopCode(codeState().id, { evenUnsent: false }, client())).toMatchObject({ ok: false, code: "code_unsent", waiting: 1 });
    });
  });

  it("a new code is not used when the new secrets cannot be planned", async () => {
    const { c } = await connected();
    await on(laptop, async () => {
      const made = await prepare();
      const before = shownCode();
      failWrites("kanished.ai.v1");
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "browser_storage" });
      vi.restoreAllMocks();
      expect([shownCode(), stepsOf("new-secret")]).toEqual([before, 0]);
      expect(await readAiApp(c, client())).toMatchObject({ app: { gone: false } });
    });
  });

  it.each([true, false])("a browser with the old secret finds the new one in the list (with locks: %s)", async (withLocks) => {
    for (const work of ["read", "add", "remove", "token", "disconnect"]) {
      server = new FakeServer();
      laptop = new Device();
      phone = new Device();
      const { code, c, token, old } = await behind();
      await on(phone, async () => {
        if (!withLocks) vi.stubGlobal("navigator", {});
        if (work === "read") expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: false, boards: [{ roomId: A, status: "open" }] } });
        else if (work === "add") {
          await open(C);
          await must(setAiBoard(c, C, "edit", client()));
          expect(await asApp(token)).toEqual([A, C]);
        } else if (work === "remove") {
          expect(await removeAiBoard(c, A, client())).toEqual({ ok: true, later: false, left: [] });
          expect(await asApp(token)).toEqual([]);
        } else if (work === "token") {
          const got = await newAiAppToken(c, client());
          expect(got.ok && (await asApp(got.token))).toEqual([A]);
        } else {
          expect(await disconnectAiApp(c, client())).toEqual({ ok: true, later: false, left: [] });
          expect(server.records.size).toBe(0);
          await must(sync());
          expect(await isOff(code, c)).toBe(true);
          return;
        }
        expect(secretOf(c)).not.toBe(old);
      });
    }
  });

  it("a secret that is replaced in the middle of an operation is found too", async () => {
    const { c } = await connected();
    const code = await on(laptop, async () => {
      breakOn(/secret$/, { status: 500, code: "internal" });
      return newCodeOnLaptop();
    });
    heal();
    await on(phone, async () => {
      await enter(code);
      during(/POST .ai-connection.token/, () => on(laptop, () => must(sync())));
      const got = await newAiAppToken(c, client());
      expect(got.ok && (await asApp(got.token))).toEqual([A]);
      await aiTokenShown(c);
      expect(readAiStore().steps).toEqual([]);
    });
  });

  it("without the list nobody says that the app is gone, and nothing is marked as disconnected", async () => {
    const { c } = await behind();
    await on(phone, async () => {
      breakOn(/my-boards/, "down");
      expect(await readAiApp(c, client())).toMatchObject({ ok: false, code: "network" });
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: false, code: "network" });
      heal();
      expect(listAiApps()).toMatchObject({ apps: [{ id: c, ending: false }] });
    });
    // The laptop makes one more code: the list of the phone has ended.
    await on(laptop, () => newCodeOnLaptop());
    await on(phone, async () => {
      expect(await readAiApp(c, client())).toMatchObject({ ok: false, code: "code_ended" });
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: false, code: "code_ended" });
      expect(readAiStore().ai).toMatchObject([{ c }]);
      expect(readAiStore().ai[0]?.off).toBeUndefined();
    });
    expect(server.records.size).toBe(1);
  });

  it("an app that the server does not know, while a new code waits for its answer: said after one try", async () => {
    const { c } = await connected();
    await on(laptop, async () => {
      const made = await prepare();
      breakOn(/POST .my-boards.code/, { status: 429, code: "rate_limited" });
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "rate_limited" });
      server.records.clear();
      // The list was read under the old code, and it has no other secret: the answer is sure.
      expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: true } });
      expect(codeState().changing).toBe(true);
      heal();
      expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: true } });
      expect(codeState().changing).toBe(false);
    });
  });

  it.each<Fault>(["lost", "closed-late"])("a disconnect that worked without an answer (%s) reaches the list with the next sync", async (fault) => {
    const { code, c, token } = await connected();
    await on(laptop, async () => {
      breakOnce(/DELETE .ai-connection/, fault);
      if (fault === "lost") expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: true });
      else {
        const closed = new Promise<void>((done) => (server.onClosed = done));
        void disconnectAiApp(c, client());
        await closed;
        laptop.locks.closeTab();
      }
      expect(listAiApps()).toMatchObject({ apps: [{ id: c, ending: true }] });
      expect(codeState().waiting).toBe(1);
    });
    expect(await asApp(token)).toBeNull();
    // Until then no browser shows it as working.
    await on(phone, async () => {
      expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: true } });
    });
    expect(await isOff(code, c)).toBe(false);
    await on(laptop, async () => {
      breakOn(/GET .my-boards/, "down");
      expect(await finishAiSteps(client())).toMatchObject({ ok: true });
      expect(listAiApps()).toMatchObject({ apps: [{ ending: true }] }); // nobody knows without the list
      heal();
      await must(sync());
      expect(listAiApps()).toEqual({ ok: true, apps: [] });
    });
    expect(await isOff(code, c)).toBe(true);
    await on(phone, async () => {
      await must(sync());
      expect(listAiApps()).toEqual({ ok: true, apps: [] });
    });
    await calm();
  });

  it("a disconnect that did not arrive goes on with the secret that another browser made meanwhile", async () => {
    const { c } = await connected();
    const code = await on(laptop, async () => {
      breakOn(/secret$/, { status: 500, code: "internal" });
      return newCodeOnLaptop();
    });
    heal();
    await on(phone, async () => {
      await enter(code);
      breakOnce(/DELETE .ai-connection/, "down");
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: true });
    });
    await on(laptop, () => must(sync())); // the new secret
    expect(server.records.size).toBe(1);
    await on(phone, () => must(sync()));
    expect([server.records.size, await isOff(code, c)]).toEqual([0, true]);
  });

  // shared puts the app of the laptop and the phone into another list. The laptop entered its code first and
  // still keeps the app and board C for itself when the phone says the second yes.
  async function joinedByPhone(): Promise<{ code: string; c: string; token: string }> {
    const { c, token } = await connected();
    const code = await on(new Device(), async () => {
      await open(D);
      await must(createCode(client()));
      return shownCode() ?? "";
    });
    await on(laptop, async () => {
      await must(stopCode(codeState().id, { evenUnsent: false }, client()));
      await open(C, "owner", "Private");
      await enter(code);
      expect(appNames()).toEqual(["Claude"]);
    });
    await on(phone, async () => {
      await enter(code);
      await must(joinDeviceBoards(codeState(), client()));
    });
    return { code, c, token };
  }

  it.each(["before", "after"])("an app that another device put into the list is only here no longer (%s the next sync)", async (when) => {
    const { code, c, token } = await joinedByPhone();
    await on(laptop, async () => {
      if (when === "after") {
        await must(sync());
        expect(codeState().onlyHere).toEqual({ boards: [{ id: C, name: "Private" }], apps: [] });
      }
      expect(await setAiBoard(c, C, "read", client())).toMatchObject({ ok: false, code: "ai_only_here", roomId: C });
    });
    expect([await asApp(token), await isOff(code, c)]).toEqual([[A], false]);
  });

  it.each(["before", "after"])("a new code gives such an app a new secret too (%s the next sync)", async (when) => {
    const { c, token } = await joinedByPhone();
    await on(laptop, async () => {
      if (when === "after") await must(sync());
      const old = secretOf(c);
      await newCodeOnLaptop();
      expect([await knows(old), await knows(secretOf(c)), await asApp(token)]).toEqual([false, true, [A]]);
      expect((await listOf(shownCode())).ai.map((a) => a.x[1])).toEqual([secretOf(c)]);
    });
  });

  it("no new code is used when it is not known whether such an app needs a new secret", async () => {
    const { code } = await joinedByPhone();
    await on(laptop, async () => {
      localStorage.setItem("kanished.ai.v1", JSON.stringify({ v: 2 }));
      const made = await prepare();
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "list_newer" });
      expect(shownCode()).toBe(code);
    });
  });

  it.each(["before", "after"])("the end of such an app reaches the list (%s the next sync)", async (when) => {
    const { code, c } = await joinedByPhone();
    await on(laptop, async () => {
      if (when === "after") await must(sync());
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: false });
      await must(sync());
    });
    expect(await isOff(code, c)).toBe(true);
    await on(phone, async () => {
      await must(sync());
      expect(listAiApps()).toEqual({ ok: true, apps: [] });
    });
  });

  it("disconnecting again after a lost answer finishes it", async () => {
    const { code, c } = await connected();
    await on(laptop, async () => {
      breakOnce(/DELETE .ai-connection/, "lost");
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: true });
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: false });
      expect(readAiStore().steps).toEqual([]);
      await must(sync());
    });
    expect(await isOff(code, c)).toBe(true);
  });

  it("disconnecting one app does not end another one whose end is not finished", async () => {
    const { c } = await connected();
    await on(laptop, async () => {
      const other = await connectAiApp({ name: "Other", boards: [{ roomId: A, access: "read" }] }, client());
      if (!other.ok) throw new Error(other.code);
      breakOnce(/DELETE .ai-connection/, "lost");
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: true, later: true });
      expect(await disconnectAiApp(other.id, client())).toMatchObject({ ok: true, later: false });
      expect(listAiApps()).toMatchObject({ apps: [{ id: c, ending: true }] });
      expect(await asApp(other.token)).toBeNull();
    });
  });

  it("an app that ended some other way is not marked, and removing it here does not bring it back", async () => {
    const { code, c } = await connected();
    server.records.clear();
    await on(phone, async () => {
      expect(await disconnectAiApp(c, client())).toMatchObject({ ok: false, code: "ai_gone" });
      expect(await disconnectAiApp(c, client(), true)).toMatchObject({ ok: true, gone: true });
      await must(sync());
      await must(sync());
      expect([listAiApps(), appNames()]).toEqual([{ ok: true, apps: [] }, []]);
      await must(joinDeviceBoards(codeState(), client()));
      expect(listAiApps()).toEqual({ ok: true, apps: [] });
    });
    expect(await isOff(code, c)).toBe(false);
    await on(laptop, () => expect(appsHere()).toEqual([c]));
  });

  // stopped leaves the phone without the code and with the app, which opens the phone's own board C too.
  async function stopped(): Promise<{ code: string; c: string }> {
    const { code, c } = await connected();
    await on(phone, async () => {
      await must(stopCode(codeState().id, { evenUnsent: false }, client()));
      await open(C, "owner", "Private");
      await must(setAiBoard(c, C, "edit", client()));
    });
    return { code, c };
  }
  const tryCode = async (code: string) => useCode(await look(code), { evenUnsent: false }, client());

  it("a code that is refused because of an app: the app got a new secret since, and the board can be closed here", async () => {
    const { c } = await stopped();
    const code = await on(laptop, () => newCodeOnLaptop());
    await on(phone, async () => {
      expect(await tryCode(code)).toMatchObject({ ok: false, code: "ai_board_here", roomId: C });
      expect([codeState().state, secretOf(c)]).toEqual(["off", await on(laptop, () => secretOf(c))]);
      expect(await removeAiBoard(c, C, client())).toEqual({ ok: true, later: false, left: [] });
      await must(tryCode(code));
      expect([isOnlyHere(A), isOnlyHere(C)]).toEqual([false, true]);
    });
    expect(server.rooms.get(A)?.tokens).toHaveLength(1);
  });

  it("a board that another browser closed for the app is no reason to refuse the code", async () => {
    const { code, c } = await stopped();
    await on(laptop, () => removeAiBoard(c, C, client())); // it has no link of C, but the app does not find C any more
    await on(phone, async () => {
      expect(readAiStore().known[c]?.map((b) => b.r)).toEqual([A, C]);
      await must(tryCode(code));
      expect(isOnlyHere(C)).toBe(true);
    });
  });

  it("a browser that does not know the app is asked to close the board too, and can do it on the board", async () => {
    const { code, c } = await connected();
    await on(laptop, async () => {
      await removeRoom(A);
      await must(sync());
    });
    const tablet = new Device();
    await on(tablet, async () => {
      await open(A);
      const before = read();
      expect(await tryCode(code)).toMatchObject({ ok: false, code: "ai_board_here", roomId: A });
      expect(read()).toEqual(before);
      const [token] = server.rooms.get(A)?.tokens ?? [];
      await client().withSecret(secrets.get(A)?.owner ?? newSecret()).revokeToken(A, token?.tokenId ?? "");
      // A board that is opened while the lists of the apps are read counts too.
      await on(laptop, async () => {
        await open(D);
        await must(setAiBoard(c, D, "read", client()));
        await removeRoom(D);
        await must(sync());
      });
      during(/GET .ai-connection/, async () => open(D));
      expect(await tryCode(code)).toMatchObject({ ok: false, code: "ai_board_here", roomId: D });
      await removeRoom(D);
      await must(tryCode(code));
      expect([isOnlyHere(A), here()]).toEqual([true, [A, B]]);
    });
  });

  it("while a new code waits, the apps keep their secrets, and a disconnect goes on", async () => {
    const { code, c, token } = await connected();
    await on(laptop, async () => {
      const made = await prepare();
      breakOn(/POST .my-boards.code/, { status: 429, code: "rate_limited", retryAfter: 86_000 });
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "rate_limited" });
      const old = secretOf(c);
      expect(await asked(() => must(sync()))).toEqual(["GET /my-boards", "POST /my-boards/code"]);
      expect([stepsOf("new-secret"), secretOf(c), await knows(old)]).toEqual([1, old, true]);
      expect((await listOf(code)).ai.map((a) => a.x[1])).toEqual([old]);
      heal();
      await must(sync());
      expect(shownCode()).toBe(made.code);
      expect([await knows(old), await knows(secretOf(c)), await asApp(token)]).toEqual([false, true, [A]]);
      expect((await listOf(shownCode())).ai.map((a) => a.x[1])).toEqual([secretOf(c)]);
    });

    const next = await connected();
    await on(laptop, async () => {
      breakOn(/DELETE .ai-connection/, { status: 503, code: "storage_unavailable" });
      expect(await disconnectAiApp(next.c, client())).toMatchObject({ ok: true, later: true });
      const made = await prepare();
      breakOn(/POST .my-boards.code/, { status: 429, code: "rate_limited", retryAfter: 86_000 });
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "rate_limited" });
      await must(sync());
      expect([codeState().changing, await isOff(next.code, next.c), stepsOf("disconnect")]).toEqual([true, true, 0]);
    });
  });

  it("a board that stays on this device is not opened to an app of the list, but to one that stays here too", async () => {
    const { code, c } = await connected();
    await on(laptop, async () => {
      await open(C);
      changeCode((s) => Object.assign(s, { only: [C], todo: EMPTY }));
      const requests = await asked(async () => {
        expect(await setAiBoard(c, C, "read", client())).toMatchObject({ ok: false, code: "ai_only_here", roomId: C });
      });
      expect(requests).toEqual([]);
      const own = await connectAiApp({ name: "Own", boards: [{ roomId: C, access: "read" }] }, client());
      if (!own.ok) throw new Error(own.code);
      await must(sync());
      expect((await listOf(code)).ai.map((a) => a.c)).toEqual([c]);
      expect(appNames()).toEqual(["Own"]);
      await open(D);
      changeCode((s) => Object.assign(s, { only: [...s.only, D], todo: EMPTY }));
      await must(setAiBoard(own.id, D, "read", client()));
      // Only a board that stays here makes the browser look into the list.
      expect(await asked(() => must(setAiBoard(own.id, A, "read", client())))).not.toContain("GET /my-boards");
      // The second yes takes both along.
      await must(joinDeviceBoards(codeState(), client()));
      expect((await listOf(code)).ai.map((a) => a.c).sort()).toEqual([c, own.id].sort());
      await must(setAiBoard(c, C, "read", client()));
    });
  });

  it("a board and an app that both stay here: a list that cannot be written, or has ended, is no reason against it", async () => {
    const { code } = await connected();
    await on(laptop, async () => {
      await open(C);
      await open(D);
      changeCode((s) => Object.assign(s, { only: [C, D], todo: EMPTY }));
      const own = await connectAiApp({ name: "Own", boards: [{ roomId: C, access: "read" }] }, client());
      if (!own.ok) throw new Error(own.code);
      const list = await listOf(code);
      const more = Array.from({ length: 199 }, (_, i) => ({ r: b64u(new Uint8Array(16).fill(2).fill(i, 3, 4)), k: b64u(KEY), l: { edit: [T0, b64u(newSecret())] as [number, string] } }));
      await put(code, { ...list, boards: [...list.boards.filter((b) => b.r === A), ...more] });
      await makeRoom(id(9));
      await open(id(9));
      expect(await sync()).toMatchObject({ ok: false, code: "list_full" });
      await must(setAiBoard(own.id, D, "read", client()));

      await must(removeAiBoard(own.id, D, client()));
      breakOn(/GET .my-boards/, "down"); // nobody knows whether the list has the app by now
      expect(await setAiBoard(own.id, D, "read", client())).toMatchObject({ ok: false, code: "network" });
      heal();
      server.lists.clear();
      expect(await sync()).toMatchObject({ code: "code_ended" });
      await must(setAiBoard(own.id, D, "read", client()));
      expect(await asApp(own.token)).toEqual([C, D]);
    });
  });

  it("an app that opens a board which stays here stays here from the start, and also after a sync that failed", async () => {
    const { code, c } = await connected();
    await on(laptop, async () => {
      await open(C);
      await open(D);
      changeCode((s) => Object.assign(s, { only: [C, D], todo: EMPTY }));
      const own = await connectAiApp({ name: "Own", boards: [{ roomId: C, access: "read" }] }, client());
      if (!own.ok) throw new Error(own.code);
      expect([appNames(), codeState().waiting]).toEqual([["Own"], 0]);
      await must(setAiBoard(own.id, D, "read", client()));
      // An app from before, that only the board says something about.
      addApp(app(1), C);
      await updateRoom(A, { name: "Alpha" });
      breakOnce(/PUT .my-boards/, { status: 409, code: "conflict" });
      during(/PUT .my-boards/, () => removeRoom(C));
      await must(sync());
      expect((await listOf(code)).ai.map((a) => a.c)).toEqual([c]);
      expect(appNames().sort()).toEqual(["App 1", "Own"]);
    });
  });

  it("a secret for a new code that is given up is forgotten, but not one that the server may have or others may know", async () => {
    const { c, token } = await connected();
    const wait = async (): Promise<void> => {
      const made = await prepare();
      breakOn(/POST .my-boards.code/, { status: 429, code: "rate_limited", retryAfter: 86_000 });
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "rate_limited" });
      expect(stepsOf("new-secret")).toBe(1);
    };
    const stop = () => stopCode(codeState().id, { evenUnsent: true }, client());
    const saved = await on(laptop, () => read());
    for (const work of [stop, () => deleteList(codeState().id, client())]) {
      const backup = server.backup();
      await on(laptop, async () => {
        await wait();
        expect(await stopCode(codeState().id, { evenUnsent: false }, client())).toMatchObject({ ok: false, code: "code_unsent", waiting: 2 });
        await must(work());
        heal();
        expect([readAiStore().steps, appsHere()]).toEqual([[], [c]]);
        localStorage.clear();
        for (const [k, v] of saved) localStorage.setItem(k, v);
      });
      server.restore(backup);
    }
    await on(laptop, async () => {
      // The new code is in use, and whoever has the old one can know the secret of the app.
      breakOn(/secret$/, { status: 500, code: "internal" });
      await newCodeOnLaptop();
      const old = secretOf(c);
      // The server has the next secret, but its answer got lost.
      server.fault = (r) => (/secret$/.test(r) ? "lost" : /GET .ai-connection/.test(r) && server.requests.at(-2)?.endsWith("secret") ? "down" : undefined);
      await sync();
      expect([await knows(old), secretOf(c), stepsOf("new-secret")]).toEqual([false, old, 1]);
      heal();
      breakOn(/my-boards/, "down"); // so that the new code waits and the step does not end before
      const made = await prepare();
      await useNewCode(made, client());
      await must(stop());
      heal();
      expect(stepsOf("new-secret")).toBe(1);
      expect(await readAiApp(c, client())).toMatchObject({ app: { gone: false } });
      expect([stepsOf("new-secret"), await knows(secretOf(c)), await asApp(token)]).toEqual([0, true, [A]]);
    });
  });

  it("a token that nobody has seen is still known as that after a tab closed while the secret was replaced", async () => {
    for (const first of ["the page", "the sync"]) {
      server = new FakeServer();
      [laptop, phone] = [new Device(), new Device()];
      const { c } = await connected();
      await on(laptop, async () => {
        await must(newAiAppToken(c, client())); // nobody has seen this one
        breakOnce(/secret$/, "closed-late");
        const closed = new Promise<void>((done) => (server.onClosed = done));
        void newCodeOnLaptop();
        await closed;
        laptop.locks.closeTab();
        if (first === "the sync") await must(sync());
        expect(await readAiApp(c, client())).toMatchObject({ app: { gone: false, tokenUnseen: true } });
        await aiTokenShown(c);
        expect(await readAiApp(c, client())).toMatchObject({ app: { gone: false, tokenUnseen: false } });
      });
    }
  });

  it("a new secret is no news about a token that is known by another blob", async () => {
    await on(laptop, () => {
      planNewSecrets([app(1)]);
      const step = { do: "new-token" as const, c: app(1).c, at: 1 };
      changeAiStore((s) => {
        for (const x of s.steps) if (x.do === "new-secret") x.m = "before";
        s.steps.push({ ...step, id: "1", m: "before" }, { ...step, id: "2", m: "other" });
      });
      takeSecret(app(1).c, b64u(newSecret()), "now");
      expect(readAiStore().steps).toMatchObject([{ id: "1", m: "now" }, { id: "2", m: "other" }]);
    });
  });

  // unconfirmed leaves the laptop with an app that the server does not know, and a first code that waits.
  async function unconfirmed(request: Fault): Promise<string> {
    await makeRoom(A);
    await open(A);
    const got = await connectAiApp({ name: "Claude", boards: [{ roomId: A, access: "edit" }] }, client());
    if (!got.ok) throw new Error(got.code);
    server.fault = (r) => (r.startsWith("POST") ? request : "down");
    await createCode(client());
    expect(codeState().state).toBe("pending");
    server.records.clear();
    heal();
    return got.id;
  }

  it("a first code that is not confirmed knows nothing about an app, and is not sent because of one", async () => {
    await on(laptop, async () => {
      const c = await unconfirmed("down");
      await removeRoom(A);
      expect(await asked(async () => {
        expect(await readAiApp(c, client())).toMatchObject({ ok: true, app: { gone: true } });
        expect(await disconnectAiApp(c, client())).toMatchObject({ ok: false, code: "ai_gone" });
      })).toEqual(["GET /ai-connection", "GET /ai-connection"]);
      expect(listAiApps()).toMatchObject({ apps: [{ id: c }] });
    });
  });

  it("an app that is removed while the first code waits for its answer does not come back from that list", async () => {
    await on(laptop, async () => {
      const c = await unconfirmed("lost");
      expect(await disconnectAiApp(c, client(), true)).toMatchObject({ ok: true, gone: true });
      await must(sync());
      await must(sync());
      expect([codeState().state, appsHere()]).toEqual(["on", []]);
    });
  });

  it("a new code that is refused leaves the secrets that an earlier new code still has to bring", async () => {
    const { c, token } = await connected();
    await on(laptop, async () => {
      const old = secretOf(c);
      breakOn(/ai-connection/, "down");
      await newCodeOnLaptop();
      expect(stepsOf("new-secret")).toBe(1);
      const made = await prepare();
      breakOn(/POST .my-boards|ai-connection/, { status: 507, code: "storage_full" });
      expect(await useNewCode(made, client())).toMatchObject({ ok: false, code: "storage_full" });
      expect([stepsOf("new-secret"), codeState().waiting]).toEqual([1, 1]);
      heal();
      await must(sync());
      expect([stepsOf("new-secret"), await knows(old), await asApp(token)]).toEqual([0, false, [A]]);
    });
  });

  it("a board that is being opened to an app of a list while its code is entered: the code waits, and is refused", async () => {
    const { code, c } = await connected();
    await on(phone, async () => {
      await must(stopCode(codeState().id, { evenUnsent: false }, client()));
      await open(D);
      const found = await look(code);
      let entering: Promise<unknown> = Promise.resolve();
      during(/POST .rooms.*tokens/, async () => {
        entering = useCode(found, { evenUnsent: false }, client());
        await Promise.race([entering, new Promise((r) => setTimeout(r, 100))]);
      });
      await must(setAiBoard(c, D, "edit", client()));
      expect(await entering).toMatchObject({ ok: false, code: "ai_board_here", roomId: D });
      expect([codeState().state, isOnlyHere(D)]).toEqual(["off", false]);
    });
  });

  it("planned secrets: one for each app, and none when one app has no place here", async () => {
    await on(laptop, () => {
      planNewSecrets([app(1), app(2)]);
      const first = readAiStore().steps;
      planNewSecrets([app(1), app(2), app(3)]);
      expect(readAiStore().steps.slice(0, 2)).toEqual(first);
      expect(readAiStore().steps.map((s) => [s.do, s.c])).toEqual([1, 2, 3].map((i) => ["new-secret", app(i).c]));
      const before = readAiStore();
      expect(() => planNewSecrets(Array.from({ length: 21 }, (_, i) => app(i + 1)))).toThrow("ai_full");
      expect(readAiStore()).toEqual(before);
    });
  });
});

describe("what codeState and boardKept say", () => {
  it("soon only for a board with a change that waits", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      expect(boardKept(C)).toBe("soon");
      await must(sync());
      expect(boardKept(C)).toBe("yes");
    });
    // The edit link of B stops, and another browser falls back to the view link: nothing is left to do here.
    const old = works(B, "edit");
    const list = await listOf(code);
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { ...b.l, view: [T0, works(B, "view")] } } : b)) });
    await reset(B, "edit");
    await on(phone, async () => {
      await linkFromList({ host: location.origin, roomId: B, key: KEY, secret: fromB64u(old) }, server.client());
      await must(sync());
    });
    await on(laptop, async () => {
      await must(sync());
      expect([boardKept(B), codeState().waiting, codeState().problem]).toEqual(["no", 0, null]);
      // One that no note says anything about is found by the next sync.
      changeRooms((rooms) => rooms.map((r) => (r.roomId === B ? { ...r, role: "owner" as const, link: linkOf(B, "owner") } : r)));
      expect(boardKept(B)).toBe("soon");
    });
  });

  it("a new name alone does not make the code open the board soon", async () => {
    const code = await pair();
    const list = await listOf(code);
    await reset(B, "edit");
    await put(code, { ...list, boards: list.boards.map((b) => (b.r === B ? { ...b, l: { edit: [T0 + 9000, ""], view: [T0 + 9000, works(B, "view")] } } : b)) });
    await on(laptop, async () => {
      await must(sync());
      expect(boardKept(B)).toBe("no");
      await updateRoom(B, { name: "Garden" });
      expect([boardKept(B), codeState().waiting]).toEqual(["no", 1]);
      await open(B, "edit");
      expect(boardKept(B)).toBe("soon");
      await must(sync());
      expect(boardKept(B)).toBe("yes");
    });
  });

  it("a browser without a code has no problem, whatever the last sync ran into", async () => {
    await on(laptop, async () => {
      expect(await createCode(server.client())).toMatchObject({ ok: false, code: "code_no_board" });
      expect(codeState()).toMatchObject({ state: "off", problem: null });
    });
    await pair();
    await on(laptop, async () => {
      server.fault = () => "down";
      await sync();
      expect(codeState().problem?.code).toBe("network");
      localStorage.removeItem(CODE_KEY); // another tab stopped using it
      expect(codeState()).toMatchObject({ state: "off", problem: null });
    });
  });
});

describe("leaving", () => {
  it("stopping sends what waits first, keeps the boards, and later changes touch only this browser", async () => {
    const code = await pair();
    await on(laptop, async () => {
      await open(C);
      await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
      expect([codeState().state, localStorage.getItem(CODE_KEY), here()]).toEqual(["off", null, [A, B, C]]);
      expect(await asked(async () => {
        await removeRoom(A);
        await must(sync());
      })).toEqual([]);
    });
    expect(await listed(code)).toEqual([A, B, C]);
  });

  it("stopping asks when something cannot be sent, but not when nothing waits", async () => {
    const code = await pair();
    server.fault = () => "down";
    await on(phone, () => must(stopCode(codeState().id, { evenUnsent: false }, server.client())));
    await on(laptop, async () => {
      await removeRoom(A);
      expect(await stopCode(codeState().id, { evenUnsent: false }, server.client())).toMatchObject({ ok: false, code: "code_unsent", waiting: 1 });
      expect(shownCode()).toBe(code);
      await must(stopCode(codeState().id, { evenUnsent: true }, server.client()));
      expect(shownCode()).toBeNull();
    });
    expect(await listed(code)).toEqual([A, B]);
  });

  it.each<[string, Fault | undefined]>([["answered", undefined], ["lost", "lost"], ["down once", "down"]])("deleting the list (%s) ends it for every browser and keeps the boards", async (_, fault) => {
    await pair();
    await on(laptop, async () => {
      if (fault !== undefined) breakOnce(/DELETE/, fault);
      await must(deleteList(codeState().id, server.client()));
      expect([codeState().state, here(), server.lists.size]).toEqual(["off", [A, B], 0]);
    });
    await on(phone, async () => {
      expect(await sync()).toMatchObject({ ok: false, code: "code_ended" });
      expect(here()).toEqual([A, B]);
      await must(deleteList(codeState().id, server.client())); // takes the notice away
      expect(codeState().state).toBe("off");
    });
  });

  it("deleting takes a board that only the list has into this browser first; when that fails, the list stays", async () => {
    const code = await pair();
    await on(phone, async () => {
      await open(C);
      await must(sync());
    });
    phone.stored = []; // the phone is lost
    await on(laptop, async () => {
      const list = codeState().id;
      expect(here()).toEqual([A, B]);
      breakOn(/GET .my-boards/, { status: 503, code: "storage_unavailable" });
      expect(await deleteList(list, server.client())).toMatchObject({ ok: false, code: "storage_unavailable" });
      heal();
      failWrites(ROOMS_KEY);
      expect(await deleteList(list, server.client())).toMatchObject({ ok: false, code: "code_storage" });
      vi.restoreAllMocks();
      expect([codeState().state, here(), await listed(code)]).toEqual(["on", [A, B], [A, B, C]]);
      await must(deleteList(list, server.client()));
      expect([codeState().state, here(), server.lists.size]).toEqual(["off", [A, B, C], 0]);
      expect(getRoom(C)).toMatchObject({ role: "owner", link: linkOf(C, "owner") });
    });
  });

  it("deleting a list that another device deleted already stops the code here", async () => {
    await pair();
    await on(phone, () => must(deleteList(codeState().id, server.client())));
    await on(laptop, async () => {
      expect(await deleteList(codeState().id, server.client())).toEqual({ ok: true, gone: true });
      expect([codeState().state, codeState().problem, here()]).toEqual(["off", null, [A, B]]);
    });
  });

  it("deleting without an answer says that nobody knows, and stays a problem until a sync works or the code is another one", async () => {
    await pair();
    const later: Fault = { status: 429, code: "rate_limited", retryAfter: 60 };
    await on(laptop, async () => {
      const remove = () => deleteList(codeState().id, server.client());
      // The second try, too, says nothing about the first one.
      for (const second of ["down", later, { status: 502, code: "bad_response" }] as Fault[]) {
        let first = true;
        server.fault = (r) => {
          if (!r.startsWith("DELETE")) return undefined;
          const fault = first ? "down" : second;
          first = false;
          return fault;
        };
        const got = await remove();
        expect(got).toMatchObject({ ok: false, unsure: true });
        expect([codeState().state, codeState().problem?.code]).toEqual(["on", !got.ok && got.code]);
        heal();
        await must(sync());
        expect(codeState().problem).toBeNull();
      }
      // A clear no is no doubt, and neither is a deletion that was never sent.
      breakOn(/DELETE/, later);
      expect(await remove()).toEqual(expect.not.objectContaining({ unsure: true }));
      expect(codeState().problem).toBeNull();
      breakOn(/GET/, "down");
      expect(await remove()).toEqual(expect.not.objectContaining({ unsure: true }));
      expect(codeState().problem?.code).toBe("network");
    });
  });

  it("a problem of one list or code is none of the one that another tab took into use", async () => {
    await pair();
    await on(laptop, async () => {
      server.fault = () => "down";
      for (const change of [(s: CodeStore) => void (s.id = "another"), (s: CodeStore) => void (s.code = "X")]) {
        await sync();
        expect(codeState().problem?.code).toBe("network");
        changeCode(change);
        expect(codeState().problem).toBeNull();
      }
    });
  });

  it("deleting that fails keeps the code, and a new code without an answer is deleted too", async () => {
    await pair();
    await on(laptop, async () => {
      server.fault = () => "down";
      expect(await deleteList(codeState().id, server.client())).toMatchObject({ ok: false, code: "network" });
      expect(codeState().state).toBe("on");
      heal();
      const made = await prepare();
      server.fault = (r, n) => (r.startsWith("POST") ? "lost" : r.startsWith("GET") && n > server.requests.lastIndexOf("POST /my-boards/code") && server.requests.includes("POST /my-boards/code") ? "down" : undefined);
      expect(await useNewCode(made, server.client())).toMatchObject({ ok: false, code: "network" });
      expect(codeState().changing).toBe(true);
      heal();
      await must(deleteList(codeState().id, server.client()));
      expect([server.lists.size, codeState().state]).toEqual([0, "off"]);
    });
  });
});

describe("what a request and this browser hold", () => {
  it("no request and no error contains the code, a key or a name", async () => {
    const code = await pair();
    const p = await parseCode(code);
    await on(laptop, async () => {
      addApp(app(1), A);
      await open(C, "owner", "Secret garden");
      const real = await connectAiApp({ name: "Claude at home", boards: [{ roomId: A, access: "read" }] }, server.client());
      const manage = (): string => (real.ok ? (readAiStore().ai.find((a) => a.c === real.id)?.x[1] ?? "") : "");
      const oldManage = manage();
      await must(sync());
      const made = await prepare();
      await must(useNewCode(made, server.client()));
      const second = shownCode() ?? "";
      const q = await parseCode(second);
      server.fault = () => ({ status: 500, code: "internal", message: "boom" });
      const errors = JSON.stringify([await sync(), await lookUpCode(code, server.client()), await deleteList(codeState().id, server.client()), codeState().problem]);
      const secretTexts = [
        code, second, code.replaceAll("-", ""), second.replaceAll("-", ""), b64u(p), b64u(q), b64u(await codeListKey(p)), b64u(await codeListKey(q)),
        b64u(KEY), "Secret garden", "Ana Maria", "App 1", app(1).x[1], "Claude at home", oldManage, manage(), real.ok ? real.token : "", works(C, "owner"), works(B, "edit"),
      ];
      expect(new Set(secretTexts).size).toBe(secretTexts.length);
      const all = [...server.sent, errors];
      for (const text of secretTexts) expect(all.filter((t) => t.includes(text))).toEqual([]);
    });
  });

  it.each([CODE_KEY, ROOMS_KEY])("a storage that is full after the list was written: a text, and the next sync repairs (%s)", async (key) => {
    const code = await pair();
    await on(phone, async () => {
      await open(D);
      await must(sync());
    });
    await on(laptop, async () => {
      await open(C);
      failWrites(key);
      expect(await sync()).toMatchObject({ ok: false, code: "code_storage" });
      expect(here()).toContain(A);
      vi.restoreAllMocks();
      await must(sync());
      expect([here(), codeState().waiting, codeState().problem]).toEqual([[A, B, C, D], 0, null]);
    });
    expect(await listed(code)).toEqual([A, B, C, D]);
    await calm();
  });

  it("blocked storage and a newer store are said, and nothing throws", async () => {
    await pair();
    await on(laptop, async () => {
      localStorage.setItem(CODE_KEY, JSON.stringify({ v: 2 }));
      expect(codeState()).toMatchObject({ state: "off", problem: { code: "list_newer" } });
      expect([shownCode(), boardKept(A), isOnlyHere(A), (await markCodeSaved(codeState().id)).ok]).toEqual([null, "no", false, false]);
      for (const work of [sync(), createCode(server.client()), stopCode(codeState().id, { evenUnsent: true }, server.client()), deleteList(codeState().id, server.client())]) {
        expect(await work).toMatchObject({ ok: false, code: "list_newer" });
      }
      vi.stubGlobal("localStorage", undefined);
      expect(codeState().problem?.code).toBe("code_storage");
      expect(await sync()).toMatchObject({ ok: false, code: "code_storage" });
      vi.unstubAllGlobals();
    });
  });

  it("tells who watches, until they stop", async () => {
    await pair();
    await on(laptop, async () => {
      let n = 0;
      const stop = watchMyBoards(() => n++);
      await sync();
      expect(n).toBe(1);
      await markCodeSaved(codeState().id);
      window.dispatchEvent(new StorageEvent("storage", { key: CODE_KEY }));
      window.dispatchEvent(new StorageEvent("storage", { key: "other" }));
      noteChange();
      expect(n).toBe(4);
      stop();
      await sync();
      noteChange();
      expect(n).toBe(4);
    });
  });
});

describe("startMyBoards", () => {
  let hidden = false;
  let stop = (): void => {};
  const GET = "GET /my-boards";
  // tick moves the clock and waits until the requests of a sync are done; crypto needs real time.
  const tick = async (ms: number): Promise<number> => {
    const n = server.requests.length;
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 3; i++) {
      const before = server.requests.length;
      await waitUntil(() => idle === 0, "the sync");
      if (server.requests.length === before) break;
    }
    return server.requests.length - n;
  };
  let idle = 0; // syncs that run, seen from their locks

  beforeEach(async () => {
    await pair();
    load(laptop);
    const { locks } = laptop;
    vi.stubGlobal("navigator", { locks: { request: async (...args: Parameters<FakeLocks["request"]>) => {
      idle++;
      try {
        return await locks.request(...args);
      } finally {
        setImmediateReal(() => idle--);
      }
    } } });
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"], now: Date.now() });
  });
  afterEach(() => stop());
  const start = (): void => void (stop = startMyBoards(server.client()));
  const show = (visible: boolean): void => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("syncs at the start but not at once, a second after a change, and every 5 minutes in view", async () => {
    start();
    const n = server.requests.length;
    await Promise.resolve();
    expect(server.requests.length).toBe(n);
    expect(await tick(0)).toBe(1);
    expect(await tick(299_000)).toBe(0);
    expect(await tick(1000)).toBe(1);
    await updateRoom(A, { name: "One" });
    await Promise.resolve();
    expect(await tick(900)).toBe(0);
    expect(await tick(100)).toBe(2);
    hidden = true;
    expect(await tick(3_600_000)).toBe(0);
    await updateRoom(A, { name: "Two" }); // a change is sent all the same
    await Promise.resolve();
    expect(await tick(1000)).toBe(2);
    show(true);
    expect(await tick(0)).toBe(0); // it was a moment ago
    expect(await tick(10_000)).toBe(1); // but not dropped: another device can have changed something
    show(false);
    await tick(10_000);
    show(true);
    expect(await tick(0)).toBe(1);
    stop();
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event(CHANGED));
    expect(await tick(3_600_000)).toBe(0);
  });

  it("coming back into view puts off no change that waits, also when the page is hidden again", async () => {
    start();
    await tick(0);
    await updateRoom(A, { name: "One" });
    await Promise.resolve();
    show(true);
    show(false);
    expect(await tick(1000)).toBe(2);
  });

  it("tries again after a minute, when the connection is back, and never before the server allows it", async () => {
    breakOn(/GET/, { status: 503, code: "storage_unavailable" });
    start();
    expect(await tick(0)).toBe(1);
    expect(await tick(59_000)).toBe(0);
    expect(await tick(1000)).toBe(1);
    window.dispatchEvent(new Event("online"));
    expect(await tick(0)).toBe(1);
    breakOn(/GET/, { status: 429, code: "rate_limited", retryAfter: 600 });
    expect(await tick(60_000)).toBe(1);
    heal();
    window.dispatchEvent(new Event("online"));
    noteChange();
    show(true);
    expect(await tick(599_000)).toBe(0);
    expect(await tick(1000)).toBe(1);
  });

  it("a new code that has to wait a day does not stop it", async () => {
    const made = await prepare();
    server.fault = (r) => (r.startsWith("POST") ? { status: 429, code: "rate_limited", retryAfter: 86_000 } : undefined);
    expect((await useNewCode(made, server.client())).ok).toBe(false);
    start();
    expect(await tick(0)).toBe(2);
    await open(C);
    await Promise.resolve();
    await tick(1000);
    expect(await listed(shownCode())).toEqual([A, B, C]);
    expect(await tick(300_000)).toBe(2);
  });

  it("a first code that the server refuses later: why is said, and its pause holds up no other code", async () => {
    const other = shownCode() ?? "";
    await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
    server.fault = () => "down";
    expect(await createCode(server.client())).toMatchObject({ ok: false, code: "network" });
    breakOn(/POST/, { status: 429, code: "rate_limited", message: "Too many new lists.", retryAfter: 72_000 });
    start();
    expect(await tick(0)).toBe(3); // the list, and then each of the two boards
    expect(codeState()).toMatchObject({ state: "off", problem: { code: "rate_limited", message: "Too many new lists." } });
    heal();
    await enter(other);
    expect(codeState()).toMatchObject({ state: "on", problem: null });
    expect(await tick(300_000)).toBe(1); // without a change here
    await open(C);
    await Promise.resolve();
    expect(await tick(1000)).toBe(2);
    await must(stopCode(codeState().id, { evenUnsent: false }, server.client()));
    expect(codeState()).toMatchObject({ state: "off", problem: null });
  });

  it("a long pause of the server holds up no code that another tab entered meanwhile", async () => {
    breakOn(/GET/, { status: 429, code: "rate_limited", retryAfter: 72_000 });
    start();
    expect(await tick(0)).toBe(1);
    heal();
    expect(await tick(3_600_000)).toBe(0);
    changeCode((s) => (s.id = "another")); // nothing tells this tab
    expect(await tick(300_000)).toBe(1);
  });

  it("goes on when the clock is set back while the page is hidden", async () => {
    start();
    await tick(0);
    show(false);
    await tick(400_000);
    vi.setSystemTime(Date.now() - 7_200_000);
    show(true);
    expect(await tick(0)).toBe(1);
  });

  it("a clock that is set back does not make a pause of the server longer", async () => {
    breakOn(/GET/, { status: 429, code: "rate_limited", retryAfter: 60 });
    start();
    expect(await tick(0)).toBe(1);
    heal();
    vi.setSystemTime(Date.now() - 7_200_000);
    await open(C);
    await Promise.resolve();
    expect(await tick(59_000)).toBe(0);
    expect(await tick(1000)).toBe(2);
  });

  it("a change while a sync runs is sent by the next one", async () => {
    start();
    during(/GET/, async () => {
      await updateRoom(A, { name: "One" });
      await Promise.resolve();
      server.before = async (r) => {
        if (r !== GET) return;
        server.before = () => {};
        await updateRoom(A, { name: "Two" });
      };
    });
    await tick(0);
    await tick(1000);
    await tick(1000);
    expect((await listOf(shownCode())).boards.find((b) => b.r === A)?.n?.[1]).toBe("Two");
  });

  it("asks nothing without a code", async () => {
    localStorage.removeItem(CODE_KEY);
    start();
    expect(await tick(0)).toBe(0);
    await updateRoom(A, { name: "One" });
    window.dispatchEvent(new Event("online"));
    expect(await tick(600_000)).toBe(0);
  });
});

const setImmediateReal = ((realSetTimeout) => (f: () => void) => void realSetTimeout(f, 5))(globalThis.setTimeout);

// Three browsers do what people do, on a server that loses answers, closes tabs and gives errors. The
// rules alone run far more often in code-rules.test.ts; this is about the order of the requests.
describe("three browsers at random on a bad server", () => {
  const SEEDS = 25;

  it(`${SEEDS} runs: no opened board is lost, what stays here is never sent, and all end equal`, async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed);
      const pick = <X>(from: readonly X[]): X => from[Math.floor(rand() * from.length)] as X;
      const why = `seed ${seed}`;
      server = new FakeServer();
      secrets = new Map();
      const devices = [new Device(), new Device(), new Device()];
      const ids = Array.from({ length: 6 }, (_, i) => id(i + 1));
      for (const r of ids) await makeRoom(r);
      await makeRoom(id(50));
      const code = await on(devices[0] as Device, async () => {
        await open(ids[0] ?? "");
        await must(createCode(server.client()));
        await markCodeSaved(codeState().id);
        return shownCode() ?? "";
      });
      for (const d of devices.slice(1)) {
        await on(d, async () => {
          if (d === devices[2]) await open(id(50), "owner", "Private");
          await enter(code);
        });
      }
      const opened = new Map<string, boolean>(); // by board: the last thing the person did was opening it
      opened.set(ids[0] ?? "", true);
      const faults: Fault[] = ["down", "lost", "short", { status: 500, code: "internal" }, { status: 502, code: "bad_response", done: true }];

      for (let i = 0; i < 25; i++) {
        later(Math.floor(rand() * 60_000));
        const d = pick(devices);
        await on(d, async () => {
          const what = rand();
          const r = pick(ids);
          if (what < 0.25) {
            await open(r, pick(["owner", "edit"] as const));
            opened.set(r, true);
          } else if (what < 0.35 && getRoom(r) !== null) {
            await removeRoom(r);
            opened.set(r, false);
          } else if (what < 0.45 && getRoom(r) !== null) await updateRoom(r, { name: `Name ${i}` });
          else if (what < 0.5) await reset(r, "edit");
          else {
            server.fault = () => (rand() < 0.3 ? pick(faults) : undefined);
            await sync();
            heal();
          }
        });
      }
      for (let i = 0; i < 4; i++) for (const d of devices) await on(d, () => must(sync()));
      const list = await listOf(code);
      const inList = await listed(code);
      for (const [r, isOpen] of opened) if (isOpen) expect(inList, why).toContain(r);
      for (const b of list.boards) if (linkInUse(b) !== null) expect([b.n?.[1], b.m?.[2]], why).toEqual([expect.stringMatching(/./), "Ana Maria"]);
      expect(JSON.stringify(list), why).not.toContain(id(50));
      for (const d of devices) {
        await on(d, async () => {
          expect(readCode()?.list, why).toEqual(list);
          expect((readCode() as CodeStore).todo, why).toEqual(EMPTY);
          const only = readCode()?.only ?? [];
          expect(here().filter((r) => !only.includes(r)), why).toEqual(inList.filter((r) => !only.includes(r)));
          expect(only.filter((r) => r !== id(50) && !here().includes(r)), why).toEqual([]);
          expect((await asked(() => must(sync()))).filter((r) => r.startsWith("P")), why).toEqual([]);
        });
      }
      await on(devices[2] as Device, () => expect(isOnlyHere(id(50)), why).toBe(true));
    }
  }, 60_000);
});

// mulberry32 is a small seeded generator of numbers from 0 to 1.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
