import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../api/client";
import type { TokenInfo } from "../api/client";
import { importKey, open, seal } from "../crypto/aead";
import { b64u } from "../crypto/b64u";
import { hashSecret } from "../crypto/secrets";
import { parseToken } from "../crypto/token";
import { T_MEMBER_JOINED } from "../model/types";
import type { RoomSession } from "../room/session";
import { makeFakeSession, makeState, TEST_ROOM } from "../testutil/fakes";
import { waitUntil } from "../testutil/wait";
import { closeAllDialogs } from "../ui/dialog";
import { AI_TRADE_OFF } from "./ai-boards";
import { PRIVATE_TEXT, PROGRAM_NOTE, WAY_PRIVATE } from "./ai-ways";
import {
  createTokenFlow,
  LEAVE_CREATING_MESSAGE,
  LEAVE_CREATING_TITLE,
  LEAVE_MESSAGE,
  LEAVE_TITLE,
  MEMBER_NOT_ADDED,
  renderTokensView,
  TOKEN_NAME_ERROR,
  tokenName,
  UNREADABLE_TOKEN_NAME,
} from "./tokens";

const KEY = new Uint8Array(32).fill(1);
const OTHER_KEY = new Uint8Array(32).fill(5);
const ORIGIN = "https://board.example.com";
const TOKEN_ID = "tokenid0001"; // 11 base64url characters
const LIMIT_TEXT = "This room already has 2 API tokens. Revoke one to create another.";

type Body = { secretHash: string; kind: "local" | "web"; rights: "read" | "edit"; nameBlob: string };

function session(role: "owner" | "edit" = "edit") {
  const s = makeFakeSession(makeState(), role);
  (s as unknown as { link: unknown }).link = { host: ORIGIN, roomId: TEST_ROOM, key: KEY, secret: new Uint8Array(32).fill(2) };
  return s;
}

// fakeApi is an ApiClient with the three token calls as spies. The list answers with `tokens`
// (the test may change the array), create with TOKEN_ID, revoke with nothing.
function fakeApi(tokens: TokenInfo[] = []) {
  const listTokens = vi.fn<(roomId: string) => Promise<TokenInfo[]>>(async () => tokens.slice());
  const createToken = vi.fn<(roomId: string, body: Body) => Promise<{ tokenId: string }>>(async () => ({ tokenId: TOKEN_ID }));
  const revokeToken = vi.fn<(roomId: string, tokenId: string) => Promise<void>>(async () => {});
  const api = { listTokens, createToken, revokeToken } as unknown as ApiClient;
  return { api, listTokens, createToken, revokeToken };
}

async function sealedName(name: string, keyBytes: Uint8Array = KEY): Promise<string> {
  return seal(await importKey(keyBytes), TEST_ROOM, "token-name", new TextEncoder().encode(JSON.stringify({ name })));
}

async function row(name: string, over: Partial<TokenInfo> = {}): Promise<TokenInfo> {
  return {
    tokenId: TOKEN_ID,
    kind: "local",
    rights: "edit",
    nameBlob: await sealedName(name),
    createdAt: Date.UTC(2026, 11, 3, 10, 30),
    lastUsedAt: null,
    ...over,
  };
}

const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const need = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = q<T>(sel);
  if (el === null) throw new Error(`missing ${sel}`);
  return el;
};
const texts = (sel: string): string[] => Array.from(document.querySelectorAll(sel)).map((e) => e.textContent ?? "");

function mount(s: RoomSession, api: ApiClient, onBack: () => void = () => {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const cleanup = renderTokensView(root, s, api, onBack);
  choose("code");
  return { root, cleanup };
}

// choose answers the question which AI app to connect. The form of a local token stands under its answer.
function choose(kind: string): void {
  need(`.ai-access input[value="${kind}"]`).click();
}

// createInUi types a name, presses "Create token" and waits for the shown-once panel.
async function createInUi(name = "Agent A"): Promise<string> {
  const input = need<HTMLInputElement>(".token-name-input");
  input.value = name;
  input.dispatchEvent(new Event("input"));
  need(".token-create").click();
  await waitUntil(() => q(".token-once") !== null, "the shown-once panel");
  return need<HTMLInputElement>(".token-value").value;
}

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", { value, configurable: true });
}

afterEach(() => {
  closeAllDialogs();
  vi.useRealTimers();
  setClipboard(undefined);
  document.body.replaceChildren();
});

describe("tokenName", () => {
  it("reads the name sealed with the room key", async () => {
    const key = await importKey(KEY);
    expect(await tokenName(key, TEST_ROOM, await sealedName("Agent A"))).toBe("Agent A");
  });

  it("gives the fallback for another key, a broken blob, text that is not JSON and a name that is not text", async () => {
    const key = await importKey(KEY);
    expect(await tokenName(key, TEST_ROOM, await sealedName("Agent A", OTHER_KEY))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, "not a blob")).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, "")).toBe(UNREADABLE_TOKEN_NAME);
    const raw = async (plain: string): Promise<string> => seal(key, TEST_ROOM, "token-name", new TextEncoder().encode(plain));
    expect(await tokenName(key, TEST_ROOM, await raw("Agent A"))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, await raw(`{"name":"Agent A"`))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, await raw(`{"name":5}`))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, await raw(`{"name":""}`))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, await raw(`["Agent A"]`))).toBe(UNREADABLE_TOKEN_NAME);
    expect(await tokenName(key, TEST_ROOM, await raw(`null`))).toBe(UNREADABLE_TOKEN_NAME);
  });
});

describe("createTokenFlow", () => {
  it("cleans a broken character in the name before it is sealed (P2-FIX-58)", async () => {
    const { api, createToken } = fakeApi();
    const res = await createTokenFlow(session(), api, { name: "Agent \ud83d", rights: "edit" }, ORIGIN);
    expect(res.ok).toBe(true);
    const [, body] = createToken.mock.calls[0] as [string, Body];
    const plain = await open(await importKey(KEY), TEST_ROOM, "token-name", body.nameBlob);
    expect(new TextDecoder().decode(plain)).toBe(`{"name":"Agent \ufffd"}`);
  });
  it("posts the hash of the secret, never the secret, and the name sealed with the room key", async () => {
    const s = session();
    const { api, createToken } = fakeApi();
    const res = await createTokenFlow(s, api, { name: "Agent A", rights: "edit" }, ORIGIN);
    if (!res.ok) throw new Error("expected a token");
    expect(createToken).toHaveBeenCalledTimes(1);
    const [roomId, body] = createToken.mock.calls[0] as [string, Body];
    expect(roomId).toBe(TEST_ROOM);
    expect(Object.keys(body).sort()).toEqual(["kind", "nameBlob", "rights", "secretHash"]);
    expect(body.kind).toBe("local");
    expect(body.rights).toBe("edit");
    expect(body.secretHash).toMatch(/^[0-9a-f]{64}$/);
    // The hash is the hash of the secret inside the token string; the secret itself is in no field.
    const secret = parseToken(res.token).secret;
    expect(body.secretHash).toBe(await hashSecret(secret));
    expect(JSON.stringify(body)).not.toContain(b64u(secret));
    expect(JSON.stringify(body)).not.toContain(res.token);
    const plain = await open(await importKey(KEY), TEST_ROOM, "token-name", body.nameBlob);
    expect(new TextDecoder().decode(plain)).toBe(`{"name":"Agent A"}`);
  });

  it("adds the token as an agent member named like the token", async () => {
    const s = session();
    const { api } = fakeApi();
    const res = await createTokenFlow(s, api, { name: "  Agent A  ", rights: "read" }, ORIGIN);
    expect(res).toMatchObject({ ok: true, tokenId: TOKEN_ID, name: "Agent A", memberAdded: true });
    expect(s.send).toHaveBeenCalledTimes(1);
    const [type, payload, eventId] = s.send.mock.calls[0] as [string, unknown, string];
    expect(type).toBe(T_MEMBER_JOINED);
    expect(payload).toEqual({ memberId: `tok_${TOKEN_ID}`, name: "Agent A", kind: "agent" });
    expect(eventId).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("returns a token string that parses back to the origin, the room, the token id and the room key", async () => {
    const { api } = fakeApi();
    const res = await createTokenFlow(session("owner"), api, { name: "Agent A", rights: "edit" }, ORIGIN);
    if (!res.ok) throw new Error("expected a token");
    expect(res.token).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);
    const parsed = parseToken(res.token);
    expect(parsed.kind).toBe("local");
    expect(parsed.url).toBe(ORIGIN);
    expect(parsed.roomId).toBe(TEST_ROOM);
    expect(parsed.tokenId).toBe(TOKEN_ID);
    expect(b64u(parsed.key)).toBe(b64u(KEY));
  });

  it("makes a new secret for every token", async () => {
    const { api } = fakeApi();
    const a = await createTokenFlow(session(), api, { name: "A", rights: "edit" }, ORIGIN);
    const b = await createTokenFlow(session(), api, { name: "A", rights: "edit" }, ORIGIN);
    if (!a.ok || !b.ok) throw new Error("expected two tokens");
    expect(a.token).not.toBe(b.token);
  });

  it("refuses an empty name, a name of spaces and 41 characters without calling the API; 40 are fine", async () => {
    const s = session();
    const { api, createToken } = fakeApi();
    for (const name of ["", "   ", "x".repeat(41), "😀".repeat(41)]) {
      expect(await createTokenFlow(s, api, { name, rights: "edit" }, ORIGIN)).toEqual({
        ok: false,
        field: "name",
        message: TOKEN_NAME_ERROR,
      });
    }
    expect(TOKEN_NAME_ERROR).toBe("Give the token a name (up to 40 characters).");
    expect(createToken).not.toHaveBeenCalled();
    expect(s.send).not.toHaveBeenCalled();
    // The limit counts characters, not UTF-16 units: 40 emoji are 80 units.
    for (const name of ["x".repeat(40), "😀".repeat(40)]) {
      expect((await createTokenFlow(s, api, { name, rights: "edit" }, ORIGIN)).ok).toBe(true);
    }
    expect(createToken).toHaveBeenCalledTimes(2);
  });

  it("gives the limit text when the room has its maximum of tokens, and adds no member", async () => {
    const s = session();
    const { api, createToken } = fakeApi();
    createToken.mockRejectedValueOnce(new ApiError(403, "token_limit_reached", LIMIT_TEXT));
    expect(await createTokenFlow(s, api, { name: "Agent A", rights: "edit" }, ORIGIN)).toEqual({
      ok: false,
      field: "form",
      message: LIMIT_TEXT,
    });
    expect(s.send).not.toHaveBeenCalled();
  });

  it("uses the token limit fallback when the server omits its sentence", async () => {
    const { api, createToken } = fakeApi();
    createToken.mockRejectedValueOnce(new ApiError(403, "token_limit_reached", ""));
    expect(await createTokenFlow(session(), api, { name: "Agent A", rights: "edit" }, ORIGIN)).toEqual({
      ok: false,
      field: "form",
      message: "This room already has the maximum number of API tokens. Revoke one first.",
    });
  });

  it("gives the server's sentence when the role is refused, and a general text for other failures", async () => {
    const { api, createToken } = fakeApi();
    createToken.mockRejectedValueOnce(new ApiError(403, "forbidden", "This needs an edit link."));
    expect(await createTokenFlow(session(), api, { name: "A", rights: "edit" }, ORIGIN)).toEqual({
      ok: false,
      field: "form",
      message: "This needs an edit link.",
    });
    createToken.mockRejectedValueOnce(new ApiError(0, "network", "fetch failed: secret detail"));
    const res = await createTokenFlow(session(), api, { name: "A", rights: "edit" }, ORIGIN);
    if (res.ok) throw new Error("expected a refusal");
    expect(res.field).toBe("form");
    expect(res.message).not.toBe("");
    expect(res.message).not.toContain("secret detail"); // never the raw error text
  });

  it("still returns the token when the member event is refused; a retry reuses the event and creates no second token", async () => {
    const s = session();
    const { api, createToken } = fakeApi();
    s.send.mockResolvedValueOnce({ ok: false, code: "network", message: "x" });
    const res = await createTokenFlow(s, api, { name: "Agent A", rights: "edit" }, ORIGIN);
    if (!res.ok) throw new Error("expected a token");
    expect(res.memberAdded).toBe(false);
    expect(parseToken(res.token).tokenId).toBe(TOKEN_ID);
    s.send.mockRejectedValueOnce(new Error("boom"));
    expect(await res.addMember()).toBe(false);
    expect(await res.addMember()).toBe(true);
    expect(createToken).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(3);
    const ids = s.send.mock.calls.map((c) => (c as unknown[])[2]);
    expect(new Set(ids).size).toBe(1);
  });
});

describe("renderTokensView: the page and the form", () => {
  it("shows the title, the lead, the form with its defaults and the empty list", async () => {
    const { api } = fakeApi();
    mount(session(), api);
    expect(need(".tokens-title").textContent).toBe("Connect an AI app");
    expect(need(".tokens-lead").textContent).toBe(
      "Let AI apps read and change this board. Each one appears as a member of the room.",
    );
    expect(texts(".token-choice-rights .token-option")).toEqual(["Read only", "Read and edit"]);
    expect(need<HTMLInputElement>(`input[value="edit"]`).checked).toBe(true);
    expect(need(".token-create").textContent).toBe("Create token");
    // This browser knows no board of the person: a way through which the server can read one is not offered.
    expect(q(`input[value="web"]`)).toBeNull();
    expect(need(".tokens-page").textContent).not.toContain(AI_TRADE_OFF);
    // Tokens have no burn right (OQ-10): the page has no checkbox at all.
    expect(q(`input[type="checkbox"]`)).toBeNull();
    await waitUntil(() => q(".tokens-list-slot .state-empty") !== null, "the empty list");
    expect(need(".tokens-list-slot .state-empty").textContent).toBe("No API tokens yet.");
    await waitUntil(() => document.activeElement === q(".tokens-title"), "focus on the title");
  });

  it("has one filled button in the form: Create token", () => {
    const { api } = fakeApi();
    mount(session(), api);
    const filled = Array.from(document.querySelectorAll(".token-form button")).filter(
      (b) => !/secondary-button|danger-button|retry-button/.test(b.className),
    );
    expect(filled.map((b) => b.textContent)).toEqual(["Create token"]);
    expect(need(".tokens-back").classList.contains("secondary-button")).toBe(true);
  });

  it("Back to board calls onBack", () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    mount(session(), api, onBack);
    need(".tokens-back").click();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("an edit link and the owner link both create local tokens; the form starts over with its defaults", async () => {
    for (const role of ["edit", "owner"] as const) {
      const { api, createToken } = fakeApi();
      const { cleanup } = mount(session(role), api);
      need<HTMLInputElement>(`input[value="read"]`).checked = true;
      const token = await createInUi("Reader");
      const body = (createToken.mock.calls[0] as [string, Body])[1];
      expect(body.kind).toBe("local");
      expect(body.rights).toBe("read");
      expect("burn" in body).toBe(false);
      expect(token).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);
      expect(need(".token-once-lead").textContent).toBe("It is shown only once. Anyone with this token can read this board.");
      need(".token-done").click();
      expect(need<HTMLInputElement>(`input[value="edit"]`).checked).toBe(true);
      expect(need<HTMLInputElement>(".token-name-input").value).toBe("");
      cleanup();
    }
  });

  it("an empty name shows the name error under the field, keeps the choices and calls no API", async () => {
    const { api, createToken } = fakeApi();
    mount(session(), api);
    need<HTMLInputElement>(`input[value="read"]`).checked = true;
    need(".token-create").click();
    await waitUntil(() => texts(".token-form .field-error").includes(TOKEN_NAME_ERROR), "the name error");
    expect(createToken).not.toHaveBeenCalled();
    expect(q(".token-once")).toBeNull();
    expect(need<HTMLInputElement>(`input[value="read"]`).checked).toBe(true);
    expect(document.activeElement).toBe(need(".token-name-input"));
    // Typing again removes the line.
    const input = need<HTMLInputElement>(".token-name-input");
    input.value = "A";
    input.dispatchEvent(new Event("input"));
    expect(texts(".token-form .field-error").filter((t) => t !== "")).toEqual([]);
  });

  it("the token limit shows its text in the form and keeps the typed name", async () => {
    const { api, createToken } = fakeApi();
    createToken.mockRejectedValueOnce(new ApiError(403, "token_limit_reached", LIMIT_TEXT));
    mount(session(), api);
    const input = need<HTMLInputElement>(".token-name-input");
    input.value = "Agent A";
    need(".token-create").click();
    await waitUntil(() => texts(".token-form .field-error").includes(LIMIT_TEXT), "the limit text");
    expect(input.value).toBe("Agent A");
    expect(q(".token-once")).toBeNull();
    expect(need<HTMLButtonElement>(".token-create").disabled).toBe(false);
    // A second try works and the old message is gone.
    need(".token-create").click();
    await waitUntil(() => q(".token-once") !== null, "the shown-once panel");
    expect(createToken).toHaveBeenCalledTimes(2);
  });

  it("Enter in the name field creates the token; a second click while creating is ignored", async () => {
    const { api, createToken } = fakeApi();
    mount(session(), api);
    const input = need<HTMLInputElement>(".token-name-input");
    input.value = "Agent A";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    need(".token-create").click();
    await waitUntil(() => q(".token-once") !== null, "the shown-once panel");
    expect(createToken).toHaveBeenCalledTimes(1);
  });
});

describe("renderTokensView: the token, shown once", () => {
  it("shows the token with its setup lines and reloads the list", async () => {
    const tokens: TokenInfo[] = [];
    const { api, listTokens, createToken } = fakeApi(tokens);
    createToken.mockImplementationOnce(async (_roomId, body) => {
      tokens.push({ tokenId: TOKEN_ID, kind: body.kind, rights: body.rights, nameBlob: body.nameBlob, createdAt: 5, lastUsedAt: null });
      return { tokenId: TOKEN_ID };
    });
    mount(session(), api);
    const token = await createInUi("Agent A");
    expect(token).toMatch(/^kan_local_[A-Za-z0-9_-]+$/);
    expect(parseToken(token).url).toBe(location.origin);
    expect(need(".token-once-title").textContent).toBe("Copy your token now");
    expect(document.activeElement).toBe(need(".token-once-title"));
    expect(need(".token-once-lead").textContent).toBe("It is shown only once. Anyone with this token can read and change this board.");
    expect(need<HTMLInputElement>(".token-value").readOnly).toBe(true);
    // One block, for the program that was chosen, and the choice stays while the token is there (P3-FIX-10).
    expect(texts(".token-once .token-snippet-title")).toEqual(["Claude Code"]);
    expect(need<HTMLFieldSetElement>(".ai-access fieldset").disabled).toBe(true);
    expect(texts(".token-snippet-text")[0]).toBe(`claude mcp add kanished -e KANISHED_TOKEN="${token}" -- kanished mcp`);
    // The form is away while the token shows, and the one filled button is Done.
    expect(q(".token-form")).toBeNull();
    const filled = Array.from(document.querySelectorAll(".token-once button")).filter(
      (b) => !/secondary-button|danger-button|retry-button/.test(b.className),
    );
    expect(filled.map((b) => b.textContent)).toEqual(["Done — I copied it"]);
    await waitUntil(() => texts(".token-row-name").includes("Agent A"), "the new token in the list");
    expect(listTokens).toHaveBeenCalledTimes(2);
  });

  it("after Done the token is nowhere on the page and the form is back, empty", async () => {
    const { api } = fakeApi();
    mount(session(), api);
    const token = await createInUi("Agent A");
    const secretPart = token.slice("kan_local_".length);
    expect(document.body.textContent).toContain(token);
    const field = need<HTMLInputElement>(".token-value");
    const pres = Array.from(document.querySelectorAll<HTMLElement>(".token-snippet-text"));
    need(".token-done").click();
    expect(q(".token-once")).toBeNull();
    expect(document.body.textContent).not.toContain(token);
    expect(document.body.textContent).not.toContain(secretPart);
    // Also the removed nodes hold nothing any more.
    expect(field.value).toBe("");
    expect(pres.map((p) => p.textContent)).toEqual([""]);
    for (const el of Array.from(document.querySelectorAll("input"))) expect(el.value).not.toContain(secretPart);
    expect(need<HTMLInputElement>(".token-name-input").value).toBe("");
    expect(document.activeElement).toBe(need(".tokens-back"));
    // Nothing was kept in the browser's storage or the address.
    expect(JSON.stringify({ ...localStorage })).not.toContain(secretPart);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(secretPart);
    expect(location.href).not.toContain(secretPart);
  });

  it("closing the page while the token shows removes it too", async () => {
    const { api } = fakeApi();
    const { root, cleanup } = mount(session(), api);
    const token = await createInUi("Agent A");
    const field = need<HTMLInputElement>(".token-value");
    cleanup();
    expect(root.childElementCount).toBe(0);
    expect(field.value).toBe("");
    expect(document.body.textContent).not.toContain(token);
  });

  it("Copy writes the token to the clipboard and says Copied for two seconds", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    setClipboard({ writeText });
    const { api } = fakeApi();
    mount(session(), api);
    const token = await createInUi("Agent A");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copy = need<HTMLButtonElement>(".token-once-field .token-copy");
    expect(copy.getAttribute("aria-label")).toBe("Copy the token");
    copy.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith(token);
    expect(copy.textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(1999);
    expect(copy.textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(1);
    expect(copy.textContent).toBe("Copy");
  });

  it.each([
    ["codex", "Copy: Codex", (t: string) => `codex mcp add kanished --env KANISHED_TOKEN="${t}" -- kanished mcp`],
    ["other", "Copy: Settings of the program", (t: string) => JSON.stringify({ mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: t } } } }, null, 2)],
  ] as const)("the setup block is the one of the program that was chosen, and copies its own text: %s", async (kind, label, text) => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    setClipboard({ writeText });
    const { api } = fakeApi();
    mount(session(), api);
    choose(kind);
    const token = await createInUi("Agent A");
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".token-snippet .token-copy")).filter((b) => b.closest(".token-once") !== null).slice(1);
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([label]);
    buttons[0]?.click();
    await waitUntil(() => buttons[0]?.textContent === "Copied", "Copied");
    expect(writeText.mock.calls).toEqual([[text(token)]]);
    expect(need(".token-once-field .token-copy").textContent).toBe("Copy");
    // After Done another program can be chosen.
    need(".token-done").click();
    expect(need<HTMLFieldSetElement>(".ai-access fieldset").disabled).toBe(false);
    choose("code");
    expect(q(".token-form")).not.toBeNull();
  });

  it("without a clipboard the token is selected and the page says how to copy by hand", async () => {
    setClipboard(undefined);
    const { api } = fakeApi();
    mount(session(), api);
    await createInUi("Agent A");
    const field = need<HTMLInputElement>(".token-value");
    need(".token-once-field .token-copy").click();
    expect(texts(".token-copy-note")[0]).toBe("Press Ctrl+C (or ⌘C) to copy.");
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(field.value.length);
    // A setup block selects its text the same way.
    need(".token-once .token-snippet .token-copy").click();
    expect(texts(".token-copy-note")[1]).toBe("Press Ctrl+C (or ⌘C) to copy.");
    expect(window.getSelection()?.toString()).toBe(texts(".token-snippet-text")[0]);
  });

  it("a refused clipboard permission gives the same hint", async () => {
    setClipboard({ writeText: vi.fn(async () => Promise.reject(new Error("denied"))) });
    const { api } = fakeApi();
    mount(session(), api);
    await createInUi("Agent A");
    const copy = need(".token-once-field .token-copy");
    copy.click();
    await waitUntil(() => texts(".token-copy-note")[0] !== "", "the copy hint");
    expect(texts(".token-copy-note")[0]).toBe("Press Ctrl+C (or ⌘C) to copy.");
    expect(copy.textContent).toBe("Copy");
  });

  it("a refused member event shows the retry note; Retry adds the member and never a second token", async () => {
    const s = session();
    const { api, createToken } = fakeApi();
    s.send.mockResolvedValueOnce({ ok: false, code: "network", message: "x" });
    mount(s, api);
    await createInUi("Agent A");
    expect(need(".token-member-note").textContent).toBe(`${MEMBER_NOT_ADDED} Retry`);
    expect(MEMBER_NOT_ADDED).toBe("The token works, but it could not be added as a member of the room.");
    expect(q(".token-once")).not.toBeNull(); // the token still shows
    // A second refusal keeps the note.
    s.send.mockResolvedValueOnce({ ok: false, code: "network", message: "x" });
    need(".token-member-retry").click();
    await waitUntil(() => s.send.mock.calls.length === 2 && !need<HTMLButtonElement>(".token-member-retry").disabled, "the second try");
    expect(q(".token-member-note")).not.toBeNull();
    need(".token-member-retry").click();
    await waitUntil(() => q(".token-member-note") === null, "the note to leave");
    expect(createToken).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(3);
  });

  it("no retry note when the member event went through", async () => {
    const { api } = fakeApi();
    mount(session(), api);
    await createInUi("Agent A");
    expect(q(".token-member-note")).toBeNull();
  });
});

describe("renderTokensView: the list", () => {
  it("shows loading first, then one row per token with kind, rights, created and last used", async () => {
    const used = Date.UTC(2026, 11, 8, 9, 5);
    const tokens = [
      await row("Agent A"),
      await row("Web reader", { tokenId: "tokenid0002", kind: "web", rights: "read", lastUsedAt: used }),
    ];
    let release: (v: TokenInfo[]) => void = () => {};
    const { api, listTokens } = fakeApi();
    listTokens.mockImplementationOnce(() => new Promise<TokenInfo[]>((r) => (release = r)));
    mount(session(), api);
    expect(need(".state-loading").textContent).toBe("Loading the tokens…");
    expect(q(".token-row")).toBeNull();
    release(tokens);
    await waitUntil(() => document.querySelectorAll(".token-row").length === 2, "two rows");
    expect(q(".state-loading")).toBeNull();
    expect(listTokens).toHaveBeenCalledWith(TEST_ROOM);
    expect(texts(".token-row-name")).toEqual(["Agent A", "Web reader"]);
    expect(texts(".token-row-kind")).toEqual(["Local", "Web app"]);
    expect(texts(".token-row-rights")).toEqual(["Read and edit", "Read only"]);
    expect(texts(".token-row-used")[0]).toBe("Last used: Never");
    expect(texts(".token-row-used")[1]).toMatch(/^Last used: .*2026/);
    expect(texts(".token-row-created")[0]).toMatch(/^Created: .*2026/);
    expect(texts(".token-revoke")).toEqual(["Revoke", "Disconnect"]); // as for the connected apps (P3-FIX-10)
    expect(need(".token-revoke").getAttribute("aria-label")).toBe("Revoke the token “Agent A”");
    expect(need(".token-revoke").className).toContain("danger-button");
  });

  it("shows the empty line when the room has no token", async () => {
    const { api } = fakeApi([]);
    mount(session(), api);
    await waitUntil(() => q(".tokens-list-slot .state-empty") !== null, "the empty line");
    expect(need(".tokens-list-slot .state-empty").textContent).toBe("No API tokens yet.");
    expect(q(".token-list")).toBeNull();
  });

  it.each([
    [new ApiError(0, "network", "fetch failed"), "Cannot reach the server. Check your connection."],
    [new ApiError(429, "rate_limited", "Too many requests. Try again in 3 seconds.", 3), "Too many requests. Try again in 3 seconds."],
  ] as const)("shows the error with Try again, which loads the list again: %s", async (failure, message) => {
    const { api, listTokens } = fakeApi([await row("Agent A")]);
    listTokens.mockRejectedValueOnce(failure);
    mount(session(), api);
    await waitUntil(() => q(".tokens-list-slot .state-error") !== null, "the error state");
    expect(q(".token-row")).toBeNull();
    expect(need(".tokens-list-slot .state-error").textContent).toContain(message);
    expect(need(".tokens-list-slot .state-error button").textContent).toBe("Try again");
    // The form stays usable while the list failed.
    expect(q(".token-form")).not.toBeNull();
    need(".tokens-list-slot .state-error button").click();
    await waitUntil(() => q(".token-row") !== null, "the row after the retry");
    expect(listTokens).toHaveBeenCalledTimes(2);
    expect(q(".tokens-list-slot .state-error")).toBeNull();
  });

  it("a name sealed with another key shows the fallback and the row can still be revoked", async () => {
    const { api } = fakeApi([
      await row("Agent A", { nameBlob: await sealedName("Agent A", OTHER_KEY) }),
      await row("Agent B", { tokenId: "tokenid0002" }),
      await row("Agent C", { tokenId: "tokenid0003", nameBlob: "not a blob" }),
    ]);
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the rows");
    // The other row is fine.
    expect(texts(".token-row-name")).toEqual(["(name could not be read)", "Agent B", "(name could not be read)"]);
    expect(need<HTMLButtonElement>(".token-revoke").disabled).toBe(false);
  });

  it("Revoke asks first; yes revokes that token and reloads the list", async () => {
    const tokens = [await row("Agent A"), await row("Agent B", { tokenId: "tokenid0002" })];
    const { api, listTokens, revokeToken } = fakeApi(tokens);
    revokeToken.mockImplementationOnce(async () => {
      tokens.splice(1, 1);
    });
    mount(session(), api);
    await waitUntil(() => document.querySelectorAll(".token-row").length === 2, "two rows");
    need(`[data-token-id="tokenid0002"] .token-revoke`).click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    // The question names the token once: in its title (P3-FIX-03).
    expect(need(".dialog h2").textContent).toBe("Revoke the token “Agent B”?");
    expect(need(".dialog-body p").textContent).toBe("AI apps that use it stop working at once.");
    expect((need(".dialog").textContent ?? "").split("Agent B").length - 1).toBe(1);
    expect(revokeToken).not.toHaveBeenCalled();
    need(".dialog-confirm").click();
    await waitUntil(() => document.querySelectorAll(".token-row").length === 1, "one row left");
    expect(revokeToken).toHaveBeenCalledTimes(1);
    expect(revokeToken).toHaveBeenCalledWith(TEST_ROOM, "tokenid0002");
    expect(listTokens).toHaveBeenCalledTimes(2);
    expect(texts(".token-row-name")).toEqual(["Agent A"]);
    expect(document.activeElement).toBe(need(".tokens-title"));
  });

  it("a revoke tells the session, so the token's agent is marked as revoked at once (P2-FIX-36)", async () => {
    const tokens = [await row("Agent A")];
    const { api, revokeToken } = fakeApi(tokens);
    revokeToken.mockImplementationOnce(async () => {
      tokens.splice(0, 1);
    });
    const s = session();
    mount(s, api);
    await waitUntil(() => document.querySelectorAll(".token-row").length === 1, "one row");
    expect(s.tokenRevoked).not.toHaveBeenCalled();
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    need(".dialog-confirm").click();
    await waitUntil(() => document.querySelectorAll(".token-row").length === 0, "no row left");
    expect(s.tokenRevoked.mock.calls).toEqual([[TOKEN_ID]]);
  });

  it("an answer that is older than the revoke does not bring the token back (P5-FIX-06)", async () => {
    const { api, listTokens } = fakeApi();
    let answer: (tokens: TokenInfo[]) => void = () => {};
    listTokens.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const s = session();
    mount(s, api);
    s.tokenRevoked(TOKEN_ID);
    answer([await row("Agent A"), await row("Agent B", { tokenId: "tokenid0002" })]);
    await waitUntil(() => q(".token-row") !== null, "the list");
    expect(texts(".token-row-name")).toEqual(["Agent B"]);
  });

  it("Cancel leaves the focus on the page when the token went while its question was open (P5-FIX-06)", async () => {
    const { api, revokeToken } = fakeApi([await row("Agent A")]);
    const s = session();
    mount(s, api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    await askRevoke();
    s.tokenRevoked(TOKEN_ID);
    expect(q(".token-row")).toBeNull();
    need(".dialog-cancel").click();
    await waitUntil(() => document.activeElement === need(".tokens-title"), "the focus on the heading");
    expect(revokeToken).not.toHaveBeenCalled();
  });

  it("a token that was revoked elsewhere leaves the open page, and a closed page listens no more (P5-FIX-06)", async () => {
    const { api, listTokens } = fakeApi([await row("Agent A"), await row("Agent B", { tokenId: "tokenid0002" })]);
    const s = session();
    const { cleanup } = mount(s, api);
    await waitUntil(() => document.querySelectorAll(".token-row").length === 2, "two rows");
    const kept = need('[data-token-id="tokenid0002"] .token-revoke');
    kept.focus();
    s.notify(); // any other change of the board leaves the rows as they are
    expect(texts(".token-row-name")).toEqual(["Agent A", "Agent B"]);

    s.revokedIds.add(`tok_${TOKEN_ID}`);
    s.notify();
    expect(texts(".token-row-name")).toEqual(["Agent B"]);
    expect(document.activeElement).toBe(kept);

    s.revokedIds.add("tok_tokenid0002");
    s.notify();
    expect(need(".tokens-list-slot .state-empty").textContent).toBe("No API tokens yet.");
    expect(document.activeElement).toBe(need(".tokens-title")); // the button that had the focus is gone
    expect(listTokens).toHaveBeenCalledTimes(1);

    cleanup();
    s.notify();
    expect(q(".tokens-list-slot")).toBeNull();
  });

  it("Cancel in the confirm revokes nothing", async () => {
    const { api, listTokens, revokeToken } = fakeApi([await row("Agent A")]);
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    need(".dialog-cancel").click();
    await waitUntil(() => q(".dialog") === null, "the dialog to close");
    expect(revokeToken).not.toHaveBeenCalled();
    expect(listTokens).toHaveBeenCalledTimes(1);
    expect(q(".token-row")).not.toBeNull();
  });

  it.each([
    [new ApiError(0, "network", "fetch failed"), "Cannot reach the server. Check your connection."],
    [new ApiError(429, "rate_limited", "Too many requests. Try again in 4 seconds.", 4), "Too many requests. Try again in 4 seconds."],
  ] as const)("a failed revoke keeps the row and offers Try again: %s", async (failure, message) => {
    const { api, revokeToken } = fakeApi([await row("Agent A")]);
    revokeToken.mockRejectedValueOnce(failure);
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    need(".dialog-confirm").click();
    await waitUntil(() => q(".token-row-error .retry-button") !== null, "the row error");
    expect(need(".token-row-error").textContent).not.toContain("fetch failed");
    expect(need(".token-row-error .state-error-inline").textContent).toBe(message);
    expect(need(".token-row-error .retry-button").textContent).toBe("Try again");
    expect(need<HTMLButtonElement>(".token-revoke").disabled).toBe(false);
    expect(need(".token-revoke").textContent).toBe("Revoke");
    need(".token-row-error .retry-button").click();
    await waitUntil(() => revokeToken.mock.calls.length === 2, "the second revoke");
  });

  // askRevoke presses Revoke of a token and waits for the question.
  async function askRevoke(tokenId = TOKEN_ID): Promise<void> {
    const revoke = need(`[data-token-id="${tokenId}"] .token-revoke`);
    revoke.focus();
    revoke.click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
  }
  // refresh makes a token, after which the page reads its list again.
  async function refresh(listTokens: ReturnType<typeof vi.fn>): Promise<void> {
    const reads = listTokens.mock.calls.length;
    const old = need(".token-list");
    await createInUi();
    await waitUntil(() => listTokens.mock.calls.length > reads && !old.isConnected, "the new rows");
  }
  // blur is what a browser does with a button that is disabled while it has the focus. jsdom leaves it there.
  const blur = (): void => (document.activeElement as HTMLElement).blur();

  it("a failed revoke shows in the row that is on the page, also when the list was read again meanwhile (P3-REVIEW)", async () => {
    const { api, listTokens, revokeToken } = fakeApi([await row("Agent A"), await row("Agent B", { tokenId: "tokenid0002" })]);
    let fail: (err: Error) => void = () => {};
    revokeToken.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the rows");
    // Once while the question is open, and once while the request is on its way.
    await askRevoke("tokenid0002");
    await refresh(listTokens);
    need(".dialog-confirm").click();
    await waitUntil(() => revokeToken.mock.calls.length === 1, "the request");
    need(".token-done").click();
    await refresh(listTokens);
    expect(need<HTMLButtonElement>('[data-token-id="tokenid0002"] .token-revoke').disabled).toBe(true);
    fail(new ApiError(0, "network", "fetch failed"));
    await waitUntil(() => q('[data-token-id="tokenid0002"] .token-row-error .retry-button') !== null, "the row error");
    expect(texts(".token-row-error")).toEqual(["", "Cannot reach the server. Check your connection.Try again"]);
    // The message stays with its token until it is tried again.
    need(".token-done").click();
    await refresh(listTokens);
    need('[data-token-id="tokenid0002"] .retry-button').click();
    await waitUntil(() => revokeToken.mock.calls.length === 2, "the second revoke");
    expect(revokeToken).toHaveBeenLastCalledWith(TEST_ROOM, "tokenid0002");
  });

  it("a failed revoke gives the focus to Try again, each time, so Escape still leaves the page (P3-REVIEW)", async () => {
    const { api, revokeToken } = fakeApi([await row("Agent A")]);
    revokeToken.mockRejectedValue(new ApiError(0, "network", "fetch failed"));
    const onBack = vi.fn();
    mount(session(), api, onBack);
    await waitUntil(() => q(".token-row") !== null, "the row");
    await askRevoke();
    need(".dialog-confirm").click();
    await waitUntil(() => q(".token-row-error .retry-button") !== null, "the row error");
    const first = need(".token-row-error .retry-button");
    expect(document.activeElement).toBe(first);
    first.click();
    await waitUntil(() => ![null, first].includes(q(".token-row-error .retry-button")), "the second error");
    const second = need(".token-row-error .retry-button");
    expect(document.activeElement).toBe(second);
    second.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("a failed revoke takes the focus from nobody who went on meanwhile (P3-REVIEW)", async () => {
    const { api, revokeToken } = fakeApi([await row("Agent A")]);
    let fail: (err: Error) => void = () => {};
    revokeToken.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    await askRevoke();
    need(".dialog-confirm").click();
    await waitUntil(() => revokeToken.mock.calls.length === 1, "the request");
    need(".token-name-input").focus();
    fail(new ApiError(0, "network", "fetch failed"));
    await waitUntil(() => q(".token-row-error .retry-button") !== null, "the row error");
    expect(document.activeElement).toBe(need(".token-name-input"));
  });

  it("a refresh of the list leaves the focus on Revoke; when that token is gone, the heading has it (P3-REVIEW)", async () => {
    const tokens = [await row("Agent A"), await row("Agent B", { tokenId: "tokenid0002" })];
    const { api, listTokens } = fakeApi(tokens);
    let answer: () => void = () => {};
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the rows");
    const revoke = (): HTMLElement => need('[data-token-id="tokenid0002"] .token-revoke');
    // refreshed focuses Revoke of the second token while the list is on its way.
    const refreshed = async (): Promise<void> => {
      listTokens.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(tokens.slice()))));
      const old = need(".token-list");
      await createInUi();
      revoke().focus();
      answer();
      await waitUntil(() => !old.isConnected, "the new rows");
    };
    await refreshed();
    expect(document.activeElement).toBe(revoke());
    tokens.pop(); // revoked in another browser
    need(".token-done").click();
    await refreshed();
    expect(document.activeElement).toBe(need(".tokens-title"));
  });

  it("Try again of the list gives the focus to the heading when the list is there (P3-REVIEW)", async () => {
    const { api, listTokens } = fakeApi([await row("Agent A")]);
    listTokens.mockRejectedValueOnce(new ApiError(0, "network", "fetch failed"));
    mount(session(), api);
    await waitUntil(() => q(".tokens-list-slot .state-error button") !== null, "the error");
    need(".tokens-list-slot .state-error button").focus();
    need(".tokens-list-slot .state-error button").click();
    await waitUntil(() => q(".token-row") !== null, "the row");
    expect(document.activeElement).toBe(need(".tokens-title"));
  });

  it("Retry for the member keeps the focus, and gives it to the heading when it is done (P3-REVIEW)", async () => {
    const s = session();
    const { api } = fakeApi();
    const refused = { ok: false, code: "network", message: "x" } as const;
    s.send.mockResolvedValueOnce(refused).mockResolvedValueOnce(refused);
    mount(s, api);
    await createInUi();
    const retry = need<HTMLButtonElement>(".token-member-retry");
    for (const focused of [retry, need(".tokens-title")]) {
      retry.focus();
      retry.click();
      blur();
      await waitUntil(() => !retry.disabled, "the answer");
      expect(document.activeElement).toBe(focused);
    }
    expect(q(".token-member-note")).toBeNull();
  });

  it("a token that is already gone counts as revoked", async () => {
    const tokens = [await row("Agent A")];
    const { api, revokeToken } = fakeApi(tokens);
    revokeToken.mockImplementationOnce(async () => {
      tokens.length = 0;
      throw new ApiError(404, "not_found", "Not found.");
    });
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    need(".dialog-confirm").click();
    await waitUntil(() => q(".tokens-list-slot .state-empty") !== null, "the empty list");
    expect(q(".token-row-error .retry-button")).toBeNull();
  });

  it("the cleanup empties the page and a late answer changes nothing", async () => {
    let release: (v: TokenInfo[]) => void = () => {};
    const { api, listTokens } = fakeApi();
    listTokens.mockImplementationOnce(() => new Promise<TokenInfo[]>((r) => (release = r)));
    const { root, cleanup } = mount(session(), api);
    cleanup();
    release([await row("Agent A")]);
    await new Promise((r) => setTimeout(r, 30)); // nothing to wait for: the check is that no row appears
    expect(root.childElementCount).toBe(0);
  });
});

describe("renderTokensView: connecting an agent (P3-FIX-03)", () => {
  it("asks which program first, then says how its private way works and where the kanished program comes from", () => {
    const { api } = fakeApi();
    mount(session(), api);
    expect(texts(".ai-ways summary")).toEqual([WAY_PRIVATE]);
    expect(texts(".ai-ways .fold-body > p")).toEqual([PRIVATE_TEXT, PROGRAM_NOTE]);
    const order = (a: string, b: string): boolean =>
      (need(a).compareDocumentPosition(need(b)) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(order(".tokens-lead", ".ai-access fieldset")).toBe(true);
    expect(order(".ai-access fieldset", ".token-form")).toBe(true);
    expect(texts("a")).toEqual([PROGRAM_NOTE]);
  });

  it("Create token says Creating… while it works, and its own words again afterwards", async () => {
    let release: (v: { tokenId: string }) => void = () => {};
    const { api, createToken } = fakeApi();
    createToken.mockImplementationOnce(() => new Promise<{ tokenId: string }>((r) => (release = r)));
    mount(session(), api);
    const button = need<HTMLButtonElement>(".token-create");
    need<HTMLInputElement>(".token-name-input").value = "Agent A";
    button.click();
    expect(button.textContent).toBe("Creating…");
    expect(button.disabled).toBe(true);
    await waitUntil(() => createToken.mock.calls.length === 1, "the create call");
    expect(button.textContent).toBe("Creating…");
    release({ tokenId: TOKEN_ID });
    await waitUntil(() => q(".token-once") !== null, "the shown-once panel");
    need(".token-done").click();
    expect(need<HTMLButtonElement>(".token-create").textContent).toBe("Create token");
    expect(need<HTMLButtonElement>(".token-create").disabled).toBe(false);
  });

  it("a rate-limited create keeps the input and shows Try again with the wait", async () => {
    const { api, createToken } = fakeApi();
    const message = "Too many requests. Try again in 12 seconds.";
    createToken.mockRejectedValueOnce(new ApiError(429, "rate_limited", message, 12));
    mount(session(), api);
    const input = need<HTMLInputElement>(".token-name-input");
    input.value = "Agent A";
    const button = need<HTMLButtonElement>(".token-create");
    button.click();
    await waitUntil(() => button.textContent === "Try again", "the retry action");
    expect(texts(".token-form .field-error")).toContain(message);
    expect(input.value).toBe("Agent A");
    button.click();
    await waitUntil(() => q(".token-once") !== null, "the token");
    expect(createToken).toHaveBeenCalledTimes(2);
    expect(button.textContent).toBe("Create token");
  });

  it("a refused create gives the button its words back", async () => {
    const { api, createToken } = fakeApi();
    createToken.mockRejectedValueOnce(new ApiError(429, "token_limit", "limit"));
    mount(session(), api);
    need<HTMLInputElement>(".token-name-input").value = "Agent A";
    need(".token-create").click();
    expect(need(".token-create").textContent).toBe("Creating…");
    await waitUntil(() => need<HTMLButtonElement>(".token-create").disabled === false, "the button enabled again");
    expect(need(".token-create").textContent).toBe("Create token");
    expect(q(".token-once")).toBeNull();
  });

  it("a wrapped JSON line can keep its indent: one element per line, with the number of its leading spaces", async () => {
    const { api } = fakeApi();
    mount(session(), api);
    choose("other");
    const token = await createInUi("Agent A");
    const pre = need(".token-snippet-text");
    const json = JSON.stringify({ mcpServers: { kanished: { command: "kanished", args: ["mcp"], env: { KANISHED_TOKEN: token } } } }, null, 2);
    // The text of the box is the text of the snippet, spaces and line breaks included.
    expect(pre.textContent).toBe(json);
    const lines = Array.from(pre.querySelectorAll<HTMLElement>(".token-snippet-line"));
    expect(lines.length).toBe(json.split("\n").length);
    const tokenLine = lines.find((l) => (l.textContent ?? "").includes(token));
    expect(tokenLine?.textContent).toBe(`        "KANISHED_TOKEN": "${token}"\n`); // 8 spaces: the fourth level of the JSON
    expect(tokenLine?.classList.contains("is-indented")).toBe(true);
    expect(tokenLine?.style.getPropertyValue("--indent")).toBe("8");
    // The first and the last line start at the edge: no indent to keep.
    expect(lines[0]?.textContent).toBe("{\n");
    expect(lines[0]?.classList.contains("is-indented")).toBe(false);
    expect(lines[0]?.style.getPropertyValue("--indent")).toBe("");
    expect(lines[lines.length - 1]?.textContent).toBe("}");
    expect(lines[1]?.style.getPropertyValue("--indent")).toBe("2");
    // A shell line is one line without an indent.
    need(".token-done").click();
    choose("code");
    await createInUi("Agent B");
    const shell = Array.from(need(".token-snippet-text").querySelectorAll<HTMLElement>(".token-snippet-line"));
    expect(shell.length).toBe(1);
    expect(shell[0]?.classList.contains("is-indented")).toBe(false);
  });

  it("a token of a web AI app is listed and revoked here too, and the question says what stops", async () => {
    const tokens = [await row("Claude", { kind: "web", rights: "read" })];
    const { api, revokeToken } = fakeApi(tokens);
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    expect(texts(".token-row-kind")).toEqual(["Web app"]);
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    expect(need(".dialog h2").textContent).toBe("Disconnect the AI app “Claude”?");
    expect(need(".dialog .dialog-body p").textContent).toBe("The AI app can't open this board any more.");
    tokens.length = 0;
    need(".dialog .dialog-confirm").click();
    await waitUntil(() => q(".tokens-list-slot .state-empty") !== null, "the empty list");
    expect(revokeToken).toHaveBeenCalledWith(TEST_ROOM, TOKEN_ID);
  });

  it("a token whose name cannot be read is asked about without a name", async () => {
    const tokens = [{ ...(await row("Agent A")), nameBlob: await sealedName("Agent A", OTHER_KEY) }];
    const { api } = fakeApi(tokens);
    mount(session(), api);
    await waitUntil(() => q(".token-row") !== null, "the row");
    need(".token-revoke").click();
    await waitUntil(() => q(".dialog") !== null, "the confirm dialog");
    expect(need(".dialog h2").textContent).toBe("Revoke this token?");
    expect(need(".dialog").textContent).not.toContain(UNREADABLE_TOKEN_NAME);
  });
});

describe("renderTokensView: leaving while the token is on screen (P3-FIX-03)", () => {
  const escape = (el: HTMLElement): KeyboardEvent => {
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev;
  };
  const dialogs = (): number => document.querySelectorAll(".dialog").length;

  it("without a token every way out leaves at once: Back to board, Escape and leave()", () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    expect(view.holdsToken()).toBe(false);
    need(".tokens-back").click();
    expect(onBack).toHaveBeenCalledTimes(1);
    const ev = escape(need(".token-name-input"));
    expect(ev.defaultPrevented).toBe(true);
    expect(onBack).toHaveBeenCalledTimes(2);
    const then = vi.fn();
    view.leave(then);
    expect(then).toHaveBeenCalledTimes(1);
    expect(onBack).toHaveBeenCalledTimes(2); // then replaces onBack
    expect(dialogs()).toBe(0);
  });

  it("Escape that something else already answered does not leave", () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    mount(session(), api, onBack);
    const input = need(".token-name-input");
    input.addEventListener("keydown", (ev) => ev.preventDefault(), { once: true });
    escape(input);
    expect(onBack).not.toHaveBeenCalled();
    // A key from outside the page (a side panel, the header) is not the page's.
    escape(document.body);
    expect(onBack).not.toHaveBeenCalled();
    // Another key inside the page does nothing.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("Back to board with a token on screen asks, starts on “Go back to the token” and keeps the token", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    const token = await createInUi("Agent A");
    expect(view.holdsToken()).toBe(true);
    need(".tokens-back").click();
    await waitUntil(() => dialogs() === 1, "the question");
    expect(need(".dialog h2").textContent).toBe("Did you copy the token?");
    expect(need(".dialog-body p").textContent).toBe("It is not shown again.");
    expect(LEAVE_TITLE).toBe("Did you copy the token?");
    expect(LEAVE_MESSAGE).toBe("It is not shown again.");
    expect(Array.from(document.querySelectorAll(".dialog-actions button")).map((b) => b.textContent)).toEqual([
      "Go back to the token",
      "Leave",
    ]);
    expect(document.activeElement).toBe(need(".dialog-cancel")); // one Enter loses nothing
    expect(onBack).not.toHaveBeenCalled();
    // A second press while the question is open asks nothing new.
    view.leave();
    expect(dialogs()).toBe(1);

    need(".dialog-cancel").click();
    await waitUntil(() => document.activeElement === need(".token-once-field .token-copy"), "the focus on the token's Copy button");
    expect(dialogs()).toBe(0);
    expect(onBack).not.toHaveBeenCalled();
    expect(need<HTMLInputElement>(".token-value").value).toBe(token);
    expect(view.holdsToken()).toBe(true);
  });

  it("Leave removes every copy of the token and then goes", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    const token = await createInUi("Agent A");
    const field = need<HTMLInputElement>(".token-value");
    const pres = Array.from(document.querySelectorAll<HTMLElement>(".token-snippet-text"));
    // The token is gone before the page is left.
    onBack.mockImplementation(() => {
      expect(document.body.textContent).not.toContain(token);
      expect(view.holdsToken()).toBe(false);
    });
    need(".tokens-back").click();
    await waitUntil(() => dialogs() === 1, "the question");
    need(".dialog-confirm").click();
    await waitUntil(() => onBack.mock.calls.length === 1, "onBack");
    expect(field.value).toBe("");
    expect(pres.map((p) => p.textContent)).toEqual([""]);
    expect(q(".token-once")).toBeNull();
    expect(q(".token-form")).not.toBeNull();
    expect(dialogs()).toBe(0);
  });

  it("Escape with a token on screen asks; Escape in the question goes back to the token", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    mount(session(), api, onBack);
    const token = await createInUi("Agent A");
    escape(need(".token-once-title"));
    await waitUntil(() => dialogs() === 1, "the question");
    expect(need(".dialog h2").textContent).toBe("Did you copy the token?");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await waitUntil(() => dialogs() === 0, "the question closed");
    expect(onBack).not.toHaveBeenCalled();
    expect(need<HTMLInputElement>(".token-value").value).toBe(token);
  });

  // heldCreate mounts the page and presses "Create token" with the server's answer held back.
  async function heldCreate() {
    const { api, createToken } = fakeApi();
    let answer: (v: { tokenId: string }) => void = () => {};
    let refuse: (err: unknown) => void = () => {};
    createToken.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          answer = resolve;
          refuse = reject;
        }),
    );
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    expect(view.holdsToken()).toBe(false);
    need<HTMLInputElement>(".token-name-input").value = "Agent A";
    need(".token-create").click();
    await waitUntil(() => createToken.mock.calls.length === 1, "the request");
    return { view, onBack, answer: () => answer({ tokenId: TOKEN_ID }), refuse: (err: unknown) => refuse(err) };
  }

  it("leaving while the token is being created asks first; Stay shows the token when it arrives (P2-FIX-53)", async () => {
    const { view, onBack, answer } = await heldCreate();
    expect(view.holdsToken()).toBe(true); // the browser's Back and "Rooms" ask the page
    view.leave();
    expect(q(".dialog h2")?.textContent).toBe(LEAVE_CREATING_TITLE);
    expect(q(".dialog-body p")?.textContent).toBe(LEAVE_CREATING_MESSAGE);
    expect(document.activeElement).toBe(q(".dialog-cancel"));
    need(".dialog-cancel").click();
    await waitUntil(() => q(".dialog") === null, "the question to go");
    expect(onBack).not.toHaveBeenCalled();
    answer();
    await waitUntil(() => q(".token-once") !== null, "the shown-once panel");
    expect(parseToken(need<HTMLInputElement>(".token-value").value).tokenId).toBe(TOKEN_ID);
    expect(view.holdsToken()).toBe(true);
  });

  it("Leave while the token is being created goes at once and asks nothing again (P2-FIX-53)", async () => {
    const { view, onBack } = await heldCreate();
    // The board asks holdsToken again when the address has changed.
    onBack.mockImplementation(() => expect(view.holdsToken()).toBe(false));
    view.leave();
    need(".dialog-confirm").click();
    await waitUntil(() => onBack.mock.calls.length === 1, "onBack");
    expect(q(".dialog")).toBeNull();
  });

  it("after a refused creation the page leaves without a question (P2-FIX-53)", async () => {
    const { view, onBack, refuse } = await heldCreate();
    refuse(new ApiError(403, "token_limit_reached", LIMIT_TEXT));
    await waitUntil(() => !need<HTMLButtonElement>(".token-create").disabled, "the refusal");
    expect(view.holdsToken()).toBe(false);
    view.leave();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("leave(then) asks too and runs then, not onBack, after Leave", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    await createInUi("Agent A");
    const then = vi.fn();
    view.leave(then);
    await waitUntil(() => dialogs() === 1, "the question");
    expect(then).not.toHaveBeenCalled();
    need(".dialog-confirm").click();
    await waitUntil(() => then.mock.calls.length === 1, "then");
    expect(onBack).not.toHaveBeenCalled();
    expect(view.holdsToken()).toBe(false);
  });

  it("Done needs no question, and afterwards the page leaves at once", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    await createInUi("Agent A");
    need(".token-done").click();
    expect(dialogs()).toBe(0);
    expect(view.holdsToken()).toBe(false);
    need(".tokens-back").click();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(dialogs()).toBe(0);
  });

  it("a page that was closed while it asked does nothing with the answer", async () => {
    const { api } = fakeApi();
    const onBack = vi.fn();
    const { cleanup: view } = mount(session(), api, onBack);
    await createInUi("Agent A");
    view.leave();
    await waitUntil(() => dialogs() === 1, "the question");
    view(); // the board closed the page
    need(".dialog-confirm").click();
    await new Promise((r) => setTimeout(r, 20)); // nothing to wait for: the check is that onBack stays uncalled
    expect(onBack).not.toHaveBeenCalled();
    view.leave(); // and a closed page asks nothing
    expect(onBack).not.toHaveBeenCalled();
  });
});
