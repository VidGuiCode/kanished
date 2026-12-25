// P2-17, P2-FIX-39: who is online — the live list (watchPresence) and the header's avatar stack.
import { afterEach, describe, expect, it, vi } from "vitest";
import { countWords, onlineLabel, renderAvatarStack, watchPresence } from "./online";
import type { AvatarStack, Presence } from "./online";
import { makeFakeSession, makeState } from "../testutil/fakes";
import type { PresencePayload } from "../sync/presence";

const ME = "AAAAAAAAAAA";
const BO = "BBBBBBBBBBB";
const VIE = "CCCCCCCCCCC";

type FakeSession = ReturnType<typeof makeFakeSession>;

// setup builds a session with your own entry plus the live list and the stack on it. Presence
// events are fed with a fake blob string the test controls.
function setup(o: { self?: string | null; decoder?: (blob: string) => PresencePayload | null } = {}) {
  vi.useFakeTimers();
  const state = makeState();
  state.members = { [ME]: { name: "Ana", kind: "human" }, [BO]: { name: "Bo", kind: "human" } };
  const session: FakeSession = makeFakeSession(state, "edit");
  if (o.self === null) (session as unknown as { memberId: string | null }).memberId = null;
  else session.setMemberId(o.self ?? ME);
  session.readPresence = async (blob: string) => (o.decoder === undefined ? decode(blob) : o.decoder(blob));
  const presence: Presence = watchPresence(session, { now: () => Date.now() });
  const onOpen = vi.fn();
  const stack: AvatarStack = renderAvatarStack(session, presence, { onOpen });
  document.body.append(stack.el);
  return { session, state, presence, stack, onOpen, el: stack.el };
}

// decode maps the test's blob strings to payloads: "bo" / "viewer" / anything else → null. `at` is
// the moment the message arrives: a presence message older than 10 minutes is ignored (P2-FIX-03b).
function decode(blob: string): PresencePayload | null {
  const at = Date.now();
  if (blob === "bo") return { v: 1, memberId: BO, name: "Bo", at };
  if (blob === "viewer") return { v: 1, memberId: VIE, name: "", at };
  return null;
}

async function arrive(session: FakeSession, blob: string, actor = "link:edit"): Promise<void> {
  session.notify({ kind: "presence", actor, blob });
  await vi.advanceTimersByTimeAsync(0); // the list decodes asynchronously
}

function setStatus(session: FakeSession, status: "online" | "offline"): void {
  (session as unknown as { status: string }).status = status;
  session.notify({ kind: "status", status });
}

function names(p: Presence): string[] {
  return p.people().map(onlineLabel);
}

function label(el: HTMLElement): string | null {
  return (el.querySelector(".people-stack-button") as HTMLButtonElement).getAttribute("aria-label");
}

// faces lists the avatars of the stack: the title of each one, with "*" for an online dot.
function faces(el: HTMLElement): string[] {
  return [...el.querySelectorAll<HTMLElement>(".avatar-stack .avatar")].map(
    (a) => (a.classList.contains("is-online") ? "*" : "") + (a.title !== "" ? a.title : (a.textContent ?? "")),
  );
}

function tipNames(el: HTMLElement): string[] {
  return [...el.querySelectorAll(".people-tip-name")].map((n) => n.textContent ?? "");
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("watchPresence", () => {
  it("lists you first, then people by name, and a viewer last as “Viewer”", async () => {
    const { session, presence } = setup();
    expect(names(presence)).toEqual(["Ana (you)"]);

    await arrive(session, "viewer");
    await arrive(session, "bo");
    expect(names(presence)).toEqual(["Ana (you)", "Bo", "Viewer"]);
    // A viewer is online and no member of the room.
    expect(presence.people().map((p) => p.member)).toEqual([true, true, false]);
    expect(presence.people().map((p) => p.self)).toEqual([true, false, false]);
    expect(presence.isOnline(BO)).toBe(true);
    expect(presence.isOnline(VIE)).toBe(true);
    expect(presence.isOnline("DDDDDDDDDDD")).toBe(false);
  });

  it.each(["link:view", "token:AAAAAAAAAAA"])("a message from %s never speaks for a member: it is a Viewer", async (actor) => {
    const { session, presence } = setup({
      decoder: (blob) => ({ v: 1, memberId: blob === "bo" ? BO : blob === "me" ? ME : VIE, name: "The Owner", at: Date.now() }),
    });
    await arrive(session, "bo", actor);
    await arrive(session, "someone", actor);
    await arrive(session, "me", actor);
    expect(names(presence)).toEqual(["Ana (you)", "Viewer", "Viewer"]);
    expect(presence.people().map((p) => p.member)).toEqual([true, false, false]);
    expect(presence.isOnline(BO)).toBe(false);

    // The member's own message still counts, next to the visitor who used the same id.
    await arrive(session, "bo", "link:owner");
    expect(names(presence)).toEqual(["Ana (you)", "Bo", "Viewer", "Viewer"]);
    expect(presence.isOnline(BO)).toBe(true);
  });

  it("a rename in the state wins over the encrypted name", async () => {
    const { session, state, presence } = setup();
    await arrive(session, "bo");
    expect(names(presence)).toEqual(["Ana (you)", "Bo"]);

    state.members[BO] = { name: "Bob", kind: "human" };
    session.notify({ kind: "state" });
    expect(names(presence)).toEqual(["Ana (you)", "Bob"]);
  });

  it("an entry disappears 60 s after its last message, without a new event", async () => {
    const { session, presence } = setup();
    const changed = vi.fn();
    presence.subscribe(changed);
    await arrive(session, "bo");
    expect(names(presence)).toEqual(["Ana (you)", "Bo"]);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(presence.isOnline(BO)).toBe(true); // still inside the 60 s window

    changed.mockClear();
    await vi.advanceTimersByTimeAsync(11_000); // past 60 s: the 10 s interval tells the listeners
    expect(changed).toHaveBeenCalled();
    expect(names(presence)).toEqual(["Ana (you)"]);
  });

  it("an undecodable blob is ignored silently", async () => {
    const { session, presence } = setup({ decoder: () => null });
    const changed = vi.fn();
    presence.subscribe(changed);
    await arrive(session, "bo");
    expect(names(presence)).toEqual(["Ana (you)"]);
    expect(changed).not.toHaveBeenCalled();
  });

  it("a session without a member id lists only what presence brings", async () => {
    const { session, presence } = setup({ self: null });
    expect(presence.people()).toEqual([]);
    await arrive(session, "viewer");
    expect(names(presence)).toEqual(["Viewer"]);
  });

  it("your own entry never expires", async () => {
    const { presence } = setup();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(names(presence)).toEqual(["Ana (you)"]);
  });

  it("while the stream is offline the list is only you, and it comes back with the stream (P2-FIX-24)", async () => {
    const { session, presence } = setup();
    const changed = vi.fn();
    presence.subscribe(changed);
    await arrive(session, "bo");
    expect(presence.offline()).toBe(false);

    changed.mockClear();
    setStatus(session, "offline");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(presence.offline()).toBe(true);
    expect(names(presence)).toEqual(["Ana (you)"]);
    expect(presence.isOnline(BO)).toBe(false);

    setStatus(session, "online");
    expect(presence.offline()).toBe(false);
    expect(names(presence)).toEqual(["Ana (you)", "Bo"]);
  });

  it("subscribe returns its own stop, and destroy clears the interval and the session subscription", async () => {
    const { session, presence } = setup();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = presence.subscribe(first);
    presence.subscribe(second);
    await arrive(session, "bo");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    stopFirst();
    session.notify({ kind: "state" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    presence.destroy();
    expect(vi.getTimerCount()).toBe(0); // no interval left behind
    await arrive(session, "viewer"); // unsubscribed: nothing arrives
    session.notify({ kind: "state" });
    expect(second).toHaveBeenCalledTimes(2);
    expect(presence.isOnline(VIE)).toBe(false);
  });
});

describe("somebody who comes learns who is here (P3-FIX-11)", () => {
  it("answers a new person and a new visitor once, and never itself or somebody it knows", async () => {
    const { session, presence } = setup({
      decoder: (blob) => (blob === "me" ? { v: 1, memberId: ME, name: "Ana", at: Date.now() } : decode(blob)),
    });
    const answers = vi.mocked(session.answerPresence);
    await arrive(session, "me");
    await arrive(session, "me", "link:view");
    expect(answers).not.toHaveBeenCalled();
    await arrive(session, "bo");
    await arrive(session, "bo");
    expect(answers.mock.calls).toEqual([[2]]); // two people are online now
    await arrive(session, "viewer", "link:view");
    await arrive(session, "viewer", "link:view");
    expect(answers.mock.calls).toEqual([[2], [3]]);
    presence.destroy();
  });

  it("answers somebody again who was away for more than a minute", async () => {
    const { session, presence } = setup();
    await arrive(session, "bo");
    await vi.advanceTimersByTimeAsync(80_000);
    await arrive(session, "bo");
    expect(session.answerPresence).toHaveBeenCalledTimes(2);
    presence.destroy();
  });
});

describe("renderAvatarStack (P2-FIX-39, FR-LINK-06)", () => {
  it("shows the people who are online first, each with a dot, then the other members", async () => {
    const { session, el } = setup();
    // Ana is online; Bo is a member who is not here.
    expect(faces(el)).toEqual(["*Ana (you), online", "Bo"]);

    await arrive(session, "bo");
    await arrive(session, "viewer");
    expect(faces(el)).toEqual(["*Ana (you), online", "*Bo, online", "*Viewer, online"]);
    // The pictures are for the eye: the names are in the button's own name.
    expect(el.querySelector(".avatar-stack")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("names each person who is online in its accessible name and in the box of names", async () => {
    const { session, el } = setup();
    expect(label(el)).toBe("People: 2 members, 1 online: Ana (you)");
    expect(tipNames(el)).toEqual(["Ana (you)"]);

    await arrive(session, "bo");
    await arrive(session, "viewer");
    // A view link has no name and is still listed, as "Viewer"; it is no member.
    expect(label(el)).toBe("People: 2 members, 3 online: Ana (you), Bo, Viewer");
    expect(tipNames(el)).toEqual(["Ana (you)", "Bo", "Viewer"]);
    expect(el.querySelector(".people-tip-head")?.textContent).toBe("Online now");
    expect(el.querySelector(".people-tip-foot")?.textContent).toBe("2 members in this room");
    // The box repeats the button's name, so a screen reader skips it.
    expect(el.querySelector(".people-tip")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens the People panel on a click and says that it opens a dialog", () => {
    const { stack, onOpen } = setup();
    expect(stack.button.type).toBe("button");
    expect(stack.button.getAttribute("aria-haspopup")).toBe("dialog");
    stack.button.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("shows three faces and “+N” when the room has more than four people", () => {
    const { session, state, el } = setup();
    state.members["DDDDDDDDDDD"] = { name: "Dee", kind: "human" };
    state.members["EEEEEEEEEEE"] = { name: "Eli", kind: "human" };
    session.notify({ kind: "state" });
    // Four people fit.
    expect(faces(el)).toEqual(["*Ana (you), online", "Bo", "Dee", "Eli"]);

    state.members["FFFFFFFFFFF"] = { name: "Fay", kind: "human" };
    session.notify({ kind: "state" });
    expect(faces(el)).toEqual(["*Ana (you), online", "Bo", "Dee", "+2"]);
    expect(el.querySelector(".people-stack-more")?.textContent).toBe("+2");
    expect(label(el)).toBe("People: 5 members, 1 online: Ana (you)");
  });

  it("leaves out an agent whose token was revoked, and counts one member in the singular", () => {
    vi.useFakeTimers();
    const state = makeState();
    state.members = { [ME]: { name: "Ana", kind: "human" }, [BO]: { name: "Bot", kind: "agent" } };
    const session = makeFakeSession(state, "owner");
    session.setMemberId(ME);
    session.revokedIds.add(BO);
    const presence = watchPresence(session, { now: () => Date.now() });
    const stack = renderAvatarStack(session, presence, { onOpen: vi.fn() });
    expect(faces(stack.el)).toEqual(["*Ana (you), online"]);

    delete state.members[BO];
    session.notify({ kind: "state" });
    expect(label(stack.el)).toBe("People: 1 member, 1 online: Ana (you)");
    expect(stack.el.querySelector(".people-tip-foot")?.textContent).toBe("1 member in this room");
    presence.destroy();
  });

  it("writes nothing when nothing changed, so a screen reader hears a change once", async () => {
    const { session, stack, el } = setup();
    await arrive(session, "bo");
    const first = el.querySelector(".avatar-stack .avatar");
    const set = vi.spyOn(stack.button, "setAttribute");
    await arrive(session, "bo"); // the same person again
    session.notify({ kind: "state" });
    await vi.advanceTimersByTimeAsync(10_000); // the interval
    expect(set).not.toHaveBeenCalled();
    expect(el.querySelector(".avatar-stack .avatar")).toBe(first);
  });

  it("says “no one online” for a session that is not in the list itself", async () => {
    const { session, el } = setup({ self: null });
    expect(label(el)).toBe("People: 2 members, no one online");
    expect(el.querySelector(".people-tip-head")?.textContent).toBe("No one online");
    expect(tipNames(el)).toEqual([]);
    expect(faces(el)).toEqual(["Ana", "Bo"]);

    await arrive(session, "viewer");
    expect(label(el)).toBe("People: 2 members, 1 online: Viewer");
  });

  it("while the stream is offline it shows no dots and says so; the dots return with the stream (P2-FIX-24)", async () => {
    const { session, el } = setup();
    await arrive(session, "bo");
    expect(faces(el)).toEqual(["*Ana (you), online", "*Bo, online"]);

    setStatus(session, "offline");
    // Who is online is not known: nobody carries a dot, and Bo is listed as a member.
    expect(faces(el)).toEqual(["Ana (you)", "Bo"]);
    expect(label(el)).toBe("People: 2 members. You are offline.");
    expect(el.querySelector(".people-tip-head")?.textContent).toBe("You are offline");
    expect(tipNames(el)).toEqual([]);

    setStatus(session, "online");
    expect(faces(el)).toEqual(["*Ana (you), online", "*Bo, online"]);
    expect(label(el)).toBe("People: 2 members, 2 online: Ana (you), Bo");
  });

  it("a board that opens offline starts without dots", () => {
    vi.useFakeTimers();
    const state = makeState();
    state.members = { [ME]: { name: "Ana", kind: "human" } };
    const session = makeFakeSession(state, "edit");
    session.setMemberId(ME);
    (session as unknown as { status: string }).status = "offline";
    const presence = watchPresence(session, { now: () => Date.now() });
    const stack = renderAvatarStack(session, presence, { onOpen: vi.fn() });
    expect(label(stack.el)).toBe("People: 1 member. You are offline.");
    expect(stack.el.querySelector(".is-online")).toBeNull();
    presence.destroy();
  });

  it("Escape puts the names away; they come back when the focus or the pointer leaves", () => {
    const { stack, el } = setup();
    stack.button.focus();
    stack.button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(el.classList.contains("is-dismissed")).toBe(true);
    // Another key changes nothing.
    stack.button.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(el.classList.contains("is-dismissed")).toBe(true);
    stack.button.blur();
    expect(el.classList.contains("is-dismissed")).toBe(false);

    stack.button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(el.classList.contains("is-dismissed")).toBe(true);
    el.dispatchEvent(new Event("pointerleave"));
    expect(el.classList.contains("is-dismissed")).toBe(false);
  });

  it("destroy ends the stack's subscription: a later arrival changes nothing", async () => {
    const { session, stack, el } = setup();
    stack.destroy();
    await arrive(session, "bo");
    expect(label(el)).toBe("People: 2 members, 1 online: Ana (you)");
  });
});

describe("countWords and onlineLabel", () => {
  it("write a count with its noun and mark yourself", () => {
    expect(countWords(0, "member")).toBe("0 members");
    expect(countWords(1, "member")).toBe("1 member");
    expect(countWords(4, "member")).toBe("4 members");
    expect(onlineLabel({ memberId: ME, name: "Ana", self: true, member: true })).toBe("Ana (you)");
    expect(onlineLabel({ memberId: BO, name: "Bo", self: false, member: true })).toBe("Bo");
  });
});
