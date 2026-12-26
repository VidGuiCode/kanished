import { afterEach, describe, expect, it, vi } from "vitest";
import { renderCommentsSection } from "./comments";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
import type { Envelope, Payload } from "../../model/types";
import type { RoomSession } from "../../room/session";
import { h } from "../../ui/dom";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

// CARD_ID is a valid 11-character base64url id: the optimistic harness routes sends through the
// real reducer, whose validatePayload rejects ids like "card1".
const CARD_ID = "card0000001";
const ANA = "AAAAAAAAAAA"; // this device's member id
const BO = "BBBBBBBBBBB";

function comment(over: Partial<{ commentId: string; by: string; at: number; text: string; edited: boolean }> = {}) {
  return {
    commentId: "cmt00000001",
    by: ANA,
    at: Date.now() - 5000,
    text: "Hello **team**",
    edited: false,
    ...over,
  };
}

function sessionWith(
  comments: Array<ReturnType<typeof comment>>,
  role: "owner" | "edit" | "view" = "edit",
): FakeSession {
  const state = makeState();
  state.members = { [ANA]: { name: "Ana", kind: "human" }, [BO]: { name: "Bo", kind: "human" } };
  state.cards = {
    [CARD_ID]: makeCard({
      title: "First",
      columnId: "colA",
      comments: comments.map((c) => ({ ...c, commentId: c.commentId, by: c.by, at: c.at, text: c.text, edited: c.edited })),
    }),
  };
  const s = makeFakeSession(state, role) as FakeSession;
  return s;
}

// wireOptimistic makes the fake session behave like the real one (P2-02): a successful send applies
// the event to the displayed state through the real reducer and emits a state event.
function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? "AAAAAAAAAAA", at: 1000, data };
      const env: Envelope = {
        seq: (session.state.lastSeq ?? 0) + 1,
        id: res.id,
        actor: `link:${session.role}`,
        ts: Date.now(),
        blob: "",
      };
      session.state = apply(session.state, env, payload).state;
      session.notify({ kind: "state" });
    }
    return res;
  });
}

function mount(session: FakeSession, now: () => number = () => Date.now()): HTMLElement {
  wireOptimistic(session);
  const ctx = buildSectionContext(session, CARD_ID);
  if (ctx === null) throw new Error("no card");
  // The real section lives inside the card panel; the section's focus helpers look it up there.
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderCommentsSection(next, now));
  };
  setPanelHost({ cardId: CARD_ID, rerender, openLabelManager: null });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderCommentsSection(ctx, now));
  return root;
}

const unsubs: Array<() => void> = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  const open = document.querySelector(".dialog-cancel") as HTMLElement | null;
  if (open !== null) open.click(); // close a dialog a failing test left open
  document.body.replaceChildren();
  vi.useRealTimers();
});

function ctrlEnter(el: HTMLElement): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
}

describe("renderCommentsSection", () => {
  it("a time no Date can hold does not stop the section (reducer-7)", () => {
    const root = mount(sessionWith([comment({ at: 9e15 }), comment({ commentId: "cmt00000002", text: "second" })]));
    expect(root.querySelectorAll(".comment-time")).toHaveLength(2);
    expect(root.querySelector(".comment-time")?.getAttribute("title")).toBe("unknown date");
    expect(root.textContent).toContain("second");
  });

  it("the author of a comment is marked when it is an agent whose token was revoked (P2-FIX-36)", () => {
    const TOK = "tok_AAAAAAAAAAA";
    const session = sessionWith([comment({ by: TOK })]);
    session.state.members[TOK] = { name: "Claude local", kind: "agent" };
    const before = mount(session);
    expect(before.querySelector(".comment-meta")?.textContent).toContain("Claude local");
    expect(before.querySelector(".comment-meta")?.textContent).not.toContain("(revoked)");
    (session as unknown as { revokedIds: Set<string> }).revokedIds.add(TOK);
    const after = mount(session);
    expect(after.querySelector(".comment-meta")?.textContent).toContain("Claude local (revoked)");
  });

  it("renders the comments oldest first with author names, (you), time title and Markdown; no raw HTML", () => {
    const own = comment();
    const boComment = comment({ commentId: "cmt00000002", by: BO, text: "<script>alert(1)</script> **bold**" });
    const root = mount(sessionWith([own, boComment]));
    expect(root.querySelector("h3")?.textContent).toBe("Comments (2)");
    const items = Array.from(root.querySelectorAll(".comment"));
    expect(items.map((li) => li.getAttribute("data-comment-id"))).toEqual(["cmt00000001", "cmt00000002"]);
    expect(items[0]?.querySelector(".comment-meta")?.textContent).toContain("Ana (you)");
    expect(items[1]?.querySelector(".comment-meta")?.textContent).toContain("Bo");
    const time = items[0]?.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(new Date(own.at).toISOString());
    expect(time?.getAttribute("title")).toMatch(/, \d{2}:\d{2}$/);
    expect(time?.textContent).toBe("just now");
    expect(items[0]?.querySelector(".comment-text strong")?.textContent).toBe("team");
    expect(root.querySelectorAll("script").length).toBe(0);
    expect(items[1]?.querySelector(".comment-text")?.textContent).toContain("<script>alert(1)</script>");
  });

  it("shows (edited) on an edited comment", () => {
    const root = mount(sessionWith([comment({ edited: true })]));
    expect(root.querySelector(".comment-meta")?.textContent).toContain("(edited)");
  });

  it("Edit only on own comments; the owner sees Delete on every comment", () => {
    const root = mount(sessionWith([comment(), comment({ commentId: "cmt00000002", by: BO })], "owner"));
    const items = Array.from(root.querySelectorAll(".comment"));
    expect(items[0]?.querySelector(".comment-edit")).not.toBeNull(); // own comment
    expect(items[1]?.querySelector(".comment-edit")).toBeNull(); // Bo's comment
    expect(items[0]?.querySelector(".comment-delete")).not.toBeNull();
    expect(items[1]?.querySelector(".comment-delete")).not.toBeNull(); // owner deletes any
  });

  it("a member with an edit link has no Delete on another member's comment", () => {
    const root = mount(sessionWith([comment(), comment({ commentId: "cmt00000002", by: BO })], "edit"));
    const items = Array.from(root.querySelectorAll(".comment"));
    expect(items[0]?.querySelector(".comment-delete")).not.toBeNull(); // own
    expect(items[1]?.querySelector(".comment-delete")).toBeNull(); // Bo's
  });

  it("edit + Ctrl+Enter sends comment.edited; Escape sends nothing", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    expect(ta?.value).toBe("Hello **team**");
    ta!.value = "Edited **text**";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    ctrlEnter(ta!);
    await flush();
    expect(session.send).toHaveBeenCalledWith("comment.edited", { cardId: CARD_ID, commentId: "cmt00000001", text: "Edited **text**" });
    expect(root.querySelector(".comment-text")?.textContent).toContain("Edited text");
    expect(root.querySelector(".comment-meta")?.textContent).toContain("(edited)");

    // Escape cancels: nothing more is sent.
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    const ta2 = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    ta2!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".comment-edit-input")).toBeNull();
  });

  it("an unchanged edit sends nothing", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    (root.querySelector(".comment-edit-save") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    expect(root.querySelector(".comment-edit-input")).toBeNull();
  });

  it("delete asks first and sends comment.deleted only after confirm", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    (root.querySelector(".comment-delete") as HTMLElement).click();
    await flush();
    expect(session.send).not.toHaveBeenCalled(); // the dialog is open, nothing sent yet
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Delete this comment?");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("comment.deleted", { cardId: CARD_ID, commentId: "cmt00000001" });
    expect(root.querySelector(".comment")).toBeNull();
    expect(root.textContent).toContain("No comments yet.");
  });

  it("add: empty text shows 'Write something first.'; 5001 shows 'Use at most 5000 characters.'", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    ta!.value = "   ";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".comment-add-button") as HTMLElement).click();
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Write something first.");
    expect(session.send).not.toHaveBeenCalled();

    ta!.value = "x".repeat(5001);
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    ctrlEnter(ta!);
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Use at most 5000 characters.");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("Ctrl+Enter adds the comment; the field clears and keeps the focus", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    ta!.value = "A comment";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    ctrlEnter(ta!);
    await flush();
    expect(session.send).toHaveBeenCalledWith("comment.added", {
      cardId: CARD_ID,
      commentId: expect.any(String),
      text: "A comment",
    });
    const again = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    expect(again?.value).toBe("");
    expect(document.activeElement?.classList.contains("comment-add-input")).toBe(true);
  });

  it("an ok:false send result shows its message in the section's error line", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "comment.added") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    ta!.value = "A comment";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    ctrlEnter(ta!);
    await flush();
    // The section's own error line (the add form's error element stays empty).
    expect(root.querySelector("section > .field-error")?.textContent).toBe("Cannot reach the server.");
    // P2-FIX-04a: the draft comes back into the field.
    expect(root.querySelector<HTMLTextAreaElement>(".comment-add-input")?.value).toBe("A comment");
  });

  it("a refused send is spoken once; a redraw keeps the line on screen and says nothing (P2-FIX-27)", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const session = sessionWith([]);
      const root = mount(session);
      session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
      const ta = root.querySelector(".comment-add-input") as HTMLTextAreaElement;
      ta.value = "A comment";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ctrlEnter(ta);
      await flush();
      const region = document.querySelector(".alert-region") as HTMLElement;
      expect(region.textContent).toBe("You are offline.");
      const before = root.querySelector("section > .field-error");
      expect(before?.textContent).toBe("You are offline.");

      // The screen reader has read it; another person now changes the board and the section is
      // rebuilt.
      region.textContent = "";
      session.notify({ kind: "state" });
      const line = root.querySelector("section > .field-error");
      expect(line).not.toBe(before); // rebuilt
      expect(line?.textContent).toBe("You are offline."); // still on screen
      expect(line?.getAttribute("role")).toBeNull();
      expect(line?.getAttribute("aria-live")).toBeNull();
      expect(region.textContent).toBe(""); // and not spoken again
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a refused edit gives the editor back with the typed text (P2-FIX-04a)", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "comment.edited") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    ta!.value = "Edited text";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".comment-edit-save") as HTMLElement).click();
    await flush();

    expect(root.querySelector("section > .field-error")?.textContent).toBe("Cannot reach the server.");
    const back = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    expect(back).not.toBeNull();
    expect(back?.value).toBe("Edited text");
  });

  it("not editable (view role): comments visible, no form, no buttons; empty thread text", () => {
    const root = mount(sessionWith([comment()], "view"));
    expect(root.querySelector(".comment")).not.toBeNull();
    expect(root.querySelectorAll("button").length).toBe(0);
    expect(root.querySelector(".comment-add-input")).toBeNull();

    const emptyRoot = mount(sessionWith([], "view"));
    expect(emptyRoot.textContent).toContain("No comments yet.");
    expect(emptyRoot.querySelector("h3")?.textContent).toBe("Comments (0)");
  });

  it("only the render that opened the editor moves the focus in (P2-REVIEW)", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    expect(document.activeElement).toBe(root.querySelector(".comment-edit-input"));

    const other = document.createElement("input");
    document.body.append(other);
    other.focus();
    session.notify({ kind: "state" });
    await flush();
    expect(document.activeElement).toBe(other);
    expect(root.querySelector(".comment-edit-input")).not.toBeNull();
  });
});

describe("the comment forms' error messages (P2-FIX-21)", () => {
  const shown = (root: HTMLElement, within: string): string => {
    const el = root.querySelector<HTMLElement>(`${within} .field-error`);
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };

  it("the comment box is a panel form with Comment as its last direct child (P2-FIX-28)", () => {
    const root = mount(sessionWith([]));
    const form = root.querySelector(".comment-add") as HTMLElement;
    expect(form.className).toBe("comment-add panel-form");
    expect(form.lastElementChild?.textContent).toBe("Comment");
  });

  it("comment box: the message stays after a change by another person", () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".comment-add-button") as HTMLElement).click();
    const before = root.querySelector(".comment-add .field-error");
    session.notify({ kind: "state" });
    session.notify({ kind: "state" });
    expect(root.querySelector(".comment-add .field-error")).not.toBe(before); // rebuilt
    expect(shown(root, ".comment-add")).toBe("Write something first.");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("comment box: the message leaves when the user types, and when the comment is added", async () => {
    const session = sessionWith([]);
    const root = mount(session);
    (root.querySelector(".comment-add-button") as HTMLElement).click();
    session.notify({ kind: "state" });
    let ta = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    ta!.value = "x";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shown(root, ".comment-add")).toBe("");
    session.notify({ kind: "state" });
    expect(shown(root, ".comment-add")).toBe("");

    // Refused again, then sent without an input event: the submit itself clears the message.
    ta = root.querySelector<HTMLTextAreaElement>(".comment-add-input");
    ta!.value = "";
    (root.querySelector(".comment-add-button") as HTMLElement).click();
    expect(shown(root, ".comment-add")).toBe("Write something first.");
    ta!.value = "hello";
    (root.querySelector(".comment-add-button") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(shown(root, ".comment-add")).toBe("");
  });

  it("comment editor: the message stays after a change by another person and leaves on typing", async () => {
    const session = sessionWith([comment()]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    let ta = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    ta!.value = "  ";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".comment-edit-save") as HTMLElement).click();
    session.notify({ kind: "state" });
    expect(shown(root, ".comment")).toBe("Write something first.");
    expect(root.querySelector<HTMLTextAreaElement>(".comment-edit-input")?.value).toBe("  ");
    ta = root.querySelector<HTMLTextAreaElement>(".comment-edit-input");
    ta!.value = "better";
    ta!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shown(root, ".comment")).toBe("");
    session.notify({ kind: "state" });
    expect(shown(root, ".comment")).toBe("");
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe("a comment that changes while it is being edited", () => {
  it("shows the new text and asks before the typed one replaces it", async () => {
    const session = sessionWith([comment({ text: "Old" })]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    await flush();
    const ta = () => root.querySelector<HTMLTextAreaElement>(".comment-edit-input")!;
    ta().value = "Mine";
    ta().dispatchEvent(new Event("input", { bubbles: true }));
    session.state.cards[CARD_ID]!.comments[0]!.text = "Theirs";
    session.notify({ kind: "state" });
    expect(root.querySelector(".changed-note-text")?.textContent).toBe("Theirs");
    ctrlEnter(ta());
    await flush();
    expect(session.send).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>(".dialog-confirm")!.click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("comment.edited", { cardId: CARD_ID, commentId: "cmt00000001", text: "Mine" });
  });

  it("an untouched editor follows the new text and saves nothing", async () => {
    const session = sessionWith([comment({ text: "Old" })]);
    const root = mount(session);
    (root.querySelector(".comment-edit") as HTMLElement).click();
    session.state.cards[CARD_ID]!.comments[0]!.text = "Theirs";
    session.notify({ kind: "state" });
    const ta = root.querySelector<HTMLTextAreaElement>(".comment-edit-input")!;
    expect(ta.value).toBe("Theirs");
    ctrlEnter(ta);
    await flush();
    expect(session.send).not.toHaveBeenCalled();
  });
});
