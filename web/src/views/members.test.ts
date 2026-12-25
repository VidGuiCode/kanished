import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderMembersPanel } from "./members";
import { watchPresence } from "./online";
import type { PresencePayload } from "../sync/presence";
import { getRoom, saveRoom } from "../device/rooms";
import type { DeviceRoom } from "../device/rooms";
import { formatLink } from "../crypto/link";
import type { TokenInfo } from "../api/client";
import { makeFakeSession, makeState } from "../testutil/fakes";
import { TEST_ROOM } from "../testutil/fakes";
import type { RoomSession } from "../room/session";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

const ME = "AAAAAAAAAAA";
const BO = "BBBBBBBBBBB";
const ZOE = "CCCCCCCCCCC";
const TOK = "tok_abcdefghijk";

function sessionWith(role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.members = {
    [ME]: { name: "Ana", kind: "human" },
    [ZOE]: { name: "Zoe", kind: "human" },
    [BO]: { name: "Bo", kind: "human" },
    [TOK]: { name: "Claude", kind: "agent" },
  };
  return makeFakeSession(state, role) as FakeSession;
}

beforeEach(() => {
  const rec: DeviceRoom = {
    roomId: TEST_ROOM,
    host: location.origin,
    link: formatLink({ host: location.origin, roomId: TEST_ROOM, key: new Uint8Array(32), secret: new Uint8Array(32) }),
    role: "edit",
    name: "Room",
    memberId: ME,
    memberName: "Ana",
    joined: true,
    ownerKeySaved: false,
    ownerKeyReminderOff: false,
    addedAt: 1000,
    lastOpenedAt: 2000,
  };
  saveRoom(rec);
});

afterEach(() => {
  localStorage.clear();
  const open = document.querySelector(".dialog-cancel") as HTMLElement | null;
  if (open !== null) open.click(); // close a dialog a failing test left open
  document.body.replaceChildren();
});

function mount(session: FakeSession): { panel: HTMLElement; onClose: ReturnType<typeof vi.fn> } {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const onClose = vi.fn(() => opener.focus());
  const panel = renderMembersPanel(session, { onClose });
  document.body.append(panel);
  return { panel, onClose };
}

function escape(): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("renderMembersPanel", () => {
  it("lists you first, then people by name, then agents by name, with (you) and kind texts", () => {
    const { panel } = mount(sessionWith());
    const names = Array.from(panel.querySelectorAll(".member-name")).map((el) => el.textContent);
    expect(names).toEqual(["Ana (you)", "Bo", "Zoe", "Claude"]);
    const kinds = Array.from(panel.querySelectorAll(".member-kind")).map((el) => el.textContent);
    expect(kinds).toEqual(["Person", "Person", "Person", "Agent"]);
    expect(panel.textContent).toContain("Assign a card to “Any agent” (@ai) to let any AI agent pick it up.");
  });

  it("change your name sends member.renamed and updates the device record", async () => {
    const session = sessionWith();
    const { panel } = mount(session);
    (panel.querySelector(".member-rename") as HTMLElement).click();
    await flush();
    const input = document.querySelector<HTMLInputElement>(".dialog-input");
    expect(input?.value).toBe("Ana");
    input!.value = "Bob";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("member.renamed", { memberId: ME, name: "Bob" });
    expect(getRoom(TEST_ROOM)?.memberName).toBe("Bob");
  });

  it("invalid names show the messages and send nothing", async () => {
    const session = sessionWith();
    const { panel } = mount(session);
    (panel.querySelector(".member-rename") as HTMLElement).click();
    await flush();
    const input = document.querySelector<HTMLInputElement>(".dialog-input");
    input!.value = "   ";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog-error")?.textContent).toBe("Enter your name.");
    expect(session.send).not.toHaveBeenCalled();

    input!.value = "x".repeat(41);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog-error")?.textContent).toBe("Use at most 40 characters.");
    expect(session.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog")).not.toBeNull(); // still open
    (document.querySelector(".dialog-cancel") as HTMLElement).click();
  });

  it("an unchanged name sends nothing", async () => {
    const session = sessionWith();
    const { panel } = mount(session);
    (panel.querySelector(".member-rename") as HTMLElement).click();
    await flush();
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("a viewer has no change-name button", () => {
    const { panel } = mount(sessionWith("view"));
    expect(panel.querySelector(".member-rename")).toBeNull();
  });

  it("a member rename from another session appears live", () => {
    const session = sessionWith();
    const { panel } = mount(session);
    session.state.members[BO] = { name: "Bob", kind: "human" };
    session.notify({ kind: "state" });
    expect(Array.from(panel.querySelectorAll(".member-name")).map((el) => el.textContent)).toContain("Bob");
  });

  it("a board with no members shows 'No members yet.'", () => {
    const session = makeFakeSession(makeState(), "view") as FakeSession;
    session.setMemberId("DDDDDDDDDDD"); // a member id that never joined this room
    const { panel } = mount(session);
    expect(panel.textContent).toContain("No members yet.");
  });

  it("Escape closes the panel and returns the focus to the opener", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const panel = renderMembersPanel(sessionWith(), { onClose: () => { opener.focus(); onClose(); } });
    document.body.append(panel);
    expect(document.querySelector(".members-panel")).not.toBeNull();
    escape();
    expect(document.querySelector(".members-panel")).toBeNull();
    expect(onClose).toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it("Escape inside an open dialog does not close the panel", async () => {
    const session = sessionWith();
    const { panel } = mount(session);
    (panel.querySelector(".member-rename") as HTMLElement).click();
    await flush();
    expect(document.querySelector(".dialog")).not.toBeNull();
    // The panel's handler skips while a dialog is open, and the dialog answers the key itself,
    // wherever the focus is (P2-FIX-32): the dialog closes and the panel stays.
    escape();
    expect(document.querySelector(".members-panel")).not.toBeNull();
    expect(document.querySelector(".dialog")).toBeNull();
  });

  it("a refused rename shows the panel's error line (P2-REVIEW)", async () => {
    const session = sessionWith();
    const { panel } = mount(session);
    (panel.querySelector(".member-rename") as HTMLElement).click();
    await flush();
    const message = "Cannot reach the server. Check your connection.";
    session.send.mockResolvedValueOnce({ ok: false, code: "network", message });
    const input = document.querySelector<HTMLInputElement>(".dialog-input");
    input!.value = "Bob";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(panel.querySelector(".panel-error")?.textContent).toBe(message);
    expect(getRoom(TEST_ROOM)?.memberName).toBe("Ana"); // the device record did not follow
  });
});

describe("the People panel's button hierarchy (P2-FIX-23)", () => {
  it("Rename is a secondary button and the panel has no filled button", () => {
    const { panel } = mount(sessionWith());
    const quiet = ["secondary-button", "danger-button", "muted-button", "icon-button"];
    const filled = Array.from(panel.querySelectorAll("button")).filter((b) => !quiet.some((c) => b.classList.contains(c)));
    expect(filled.map((b) => b.textContent)).toEqual([]);
    expect(panel.querySelector(".member-rename")?.classList.contains("icon-button")).toBe(true);
    expect(panel.querySelector(".member-rename svg")).not.toBeNull();
    expect(panel.querySelector(".member-rename")?.getAttribute("title")).toBe("Rename yourself");
    expect(panel.querySelector(".member-rename")?.getAttribute("aria-label")).toBe("Rename yourself");
  });
});

describe("an agent whose API token was revoked (P2-FIX-36)", () => {
  const OLD = "tok_zzzzzzzzzzz";

  it("stays in the list, last, with (revoked) after its name and the revoked class on its row", () => {
    const session = sessionWith();
    session.state.members[OLD] = { name: "Aider", kind: "agent" }; // by name it would come before Claude
    (session as unknown as { revokedIds: Set<string> }).revokedIds.add(OLD);
    const { panel } = mount(session);
    const names = Array.from(panel.querySelectorAll(".member-name")).map((el) => el.textContent);
    expect(names).toEqual(["Ana (you)", "Bo", "Zoe", "Claude", "Aider (revoked)"]);
    const rows = Array.from(panel.querySelectorAll(".member-row"));
    expect(rows.map((r) => r.classList.contains("is-revoked"))).toEqual([false, false, false, false, true]);
    expect(rows[4]!.querySelector(".member-kind")?.textContent).toBe("Agent");
    // The avatar keeps the agent's own initials.
    expect(rows[4]!.querySelector(".avatar")?.getAttribute("title")).toBe("Aider");
  });

  it("opening People asks the session which tokens are still active, and the mark appears live", () => {
    const session = sessionWith();
    const { panel } = mount(session);
    expect((session as unknown as { checkTokens: ReturnType<typeof vi.fn> }).checkTokens).toHaveBeenCalledTimes(1);
    expect(panel.querySelector(".is-revoked")).toBeNull();
    (session as unknown as { revokedIds: Set<string> }).revokedIds.add(TOK);
    session.notify({ kind: "state" }); // what the session sends when a check added a mark
    expect(Array.from(panel.querySelectorAll(".member-name")).map((el) => el.textContent)).toEqual([
      "Ana (you)",
      "Bo",
      "Zoe",
      "Claude (revoked)",
    ]);
  });
});

describe("two agents of the same name (P3-FIX-10)", () => {
  it("say what each is and since when, as soon as the session knows it", () => {
    const session = sessionWith();
    session.state.members.tok_zzzzzzzzzzz = { name: "Claude", kind: "agent" };
    const { panel } = mount(session);
    const names = (): (string | null)[] => Array.from(panel.querySelectorAll(".member-name")).map((el) => el.textContent).slice(3).sort();
    expect(names()).toEqual(["Claude", "Claude"]);
    const at = new Date(2026, 11, 25, 14, 5).getTime();
    const token = (kind: "local" | "web", createdAt: number): TokenInfo => ({ tokenId: "", kind, rights: "edit", nameBlob: "", createdAt, lastUsedAt: null });
    session.tokenOf.set(TOK, token("local", at)).set("tok_zzzzzzzzzzz", token("web", at + 60_000));
    session.notify({ kind: "state" });
    expect(names()).toEqual(["Claude (Local, since 25 Dec 2026, 14:05)", "Claude (Web app, since 25 Dec 2026, 14:06)"]);
  });
});

describe("the People panel marks who is online (P2-FIX-39, FR-LINK-06)", () => {
  const VIE = "VVVVVVVVVVV";

  afterEach(() => {
    vi.useRealTimers();
  });

  // open mounts the panel on a live presence list. arrive feeds one presence message.
  function open(role: "owner" | "edit" | "view" = "edit") {
    vi.useFakeTimers();
    const session = sessionWith(role);
    const fake = session as unknown as {
      setMemberId: (id: string) => void;
      readPresence: (blob: string) => Promise<PresencePayload | null>;
      notify: (e: unknown) => void;
      status: string;
    };
    if (role !== "view") fake.setMemberId(ME);
    fake.readPresence = async (blob: string) => {
      if (blob === "bo") return { v: 1, memberId: BO, name: "Bo", at: Date.now() };
      if (blob === "viewer") return { v: 1, memberId: VIE, name: "", at: Date.now() };
      return null;
    };
    const presence = watchPresence(session, { now: () => Date.now() });
    const onClose = vi.fn();
    const panel = renderMembersPanel(session, { onClose, presence });
    document.body.append(panel);
    const arrive = async (blob: string): Promise<void> => {
      fake.notify({ kind: "presence", actor: "link:edit", blob });
      await vi.advanceTimersByTimeAsync(0);
    };
    return { session, fake, presence, panel, onClose, arrive };
  }

  // rows lists the panel's rows as "name|Online or -|kind", with "*" for a dot on the avatar.
  function rows(panel: HTMLElement): string[] {
    return Array.from(panel.querySelectorAll(".member-row")).map((row) => {
      const dot = row.querySelector(".avatar")?.classList.contains("is-online") === true ? "*" : "";
      const online = row.querySelector(".member-online")?.textContent ?? "-";
      return `${dot}${row.querySelector(".member-name")?.textContent ?? ""}|${online}|${row.querySelector(".member-kind")?.textContent ?? ""}`;
    });
  }

  it("you are online; the others get the mark when their presence arrives, in words and with a dot", async () => {
    const { panel, arrive } = open();
    expect(rows(panel)).toEqual(["*Ana (you)|Online|Person", "Bo|-|Person", "Zoe|-|Person", "Claude|-|Agent"]);
    await arrive("bo");
    expect(rows(panel)).toEqual(["*Ana (you)|Online|Person", "*Bo|Online|Person", "Zoe|-|Person", "Claude|-|Agent"]);
    // The word is text, so the state does not rest on a colour; the dot beside it is a picture.
    const mark = panel.querySelector(".member-online") as HTMLElement;
    // One line under the name: the state, then the kind (P2-FIX-54).
    expect(Array.from(panel.querySelectorAll(".member-meta")).map((el) => el.textContent)).toEqual([
      "Online · Person",
      "Online · Person",
      "Person",
      "Agent",
    ]);
    expect(mark.querySelector("[aria-hidden]")?.getAttribute("aria-hidden")).toBe("true");
    expect(mark.getAttribute("role")).toBeNull(); // rebuilt with the panel: never a live region
  });

  it("a view link that is online is listed after the members, as “Viewer”, view only", async () => {
    const { panel, arrive } = open();
    await arrive("viewer");
    expect(rows(panel)).toEqual([
      "*Ana (you)|Online|Person",
      "Bo|-|Person",
      "Zoe|-|Person",
      "Claude|-|Agent",
      "*Viewer|Online|View only",
    ]);
    const row = panel.querySelector(".member-row.is-viewer") as HTMLElement;
    // A viewer is no member: nothing to rename.
    expect(row.querySelector("button")).toBeNull();
  });

  it("a person who left loses the mark 60 s later, and the panel keeps its place in the page", async () => {
    const { panel, arrive } = open();
    await arrive("bo");
    await arrive("viewer");
    // The frame and its close button are the same nodes after the list was written again.
    const frame = document.querySelector(".members-panel");
    const close = document.querySelector(".members-close");
    expect(frame).not.toBeNull();
    expect(close).not.toBeNull();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(rows(panel)).toEqual(["*Ana (you)|Online|Person", "Bo|-|Person", "Zoe|-|Person", "Claude|-|Agent"]);
    expect(document.querySelector(".members-panel")).toBe(frame);
    expect(document.querySelector(".members-close")).toBe(close);
    expect(panel.isConnected).toBe(true);
  });

  it("while the stream is offline only you carry the mark", async () => {
    const { panel, arrive, fake } = open();
    await arrive("bo");
    fake.status = "offline";
    fake.notify({ kind: "status", status: "offline" });
    expect(rows(panel)).toEqual(["*Ana (you)|Online|Person", "Bo|-|Person", "Zoe|-|Person", "Claude|-|Agent"]);
  });

  it("closing the panel ends its presence subscription", async () => {
    const { panel, arrive, onClose } = open();
    (document.querySelector(".members-close") as HTMLElement).click();
    expect(onClose).toHaveBeenCalledTimes(1);
    const before = rows(panel);
    await arrive("bo");
    expect(rows(panel)).toEqual(before);
  });

  it("without a presence list the panel marks nobody (the tokens page of an older caller)", () => {
    const { panel } = mount(sessionWith());
    expect(panel.querySelector(".member-online")).toBeNull();
    expect(panel.querySelector(".avatar.is-online")).toBeNull();
    expect(panel.querySelector(".is-viewer")).toBeNull();
  });
});
