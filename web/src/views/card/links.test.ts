import { afterEach, describe, expect, it, vi } from "vitest";
import { renderLinksSection } from "./links";
import { setDraft } from "./drafts";
import { setPanelHost } from "./panel-host";
import { buildSectionContext } from "./context";
import { makeCard, makeFakeSession, makeState } from "../../testutil/fakes";
import { apply } from "../../model/reducer";
import type { CardLink, Envelope, Payload } from "../../model/types";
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

function sessionWith(links: CardLink[] = [], role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.cards = { [CARD_ID]: makeCard({ title: "First", columnId: "colA", links: [...links] }) };
  return makeFakeSession(state, role) as FakeSession;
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

function mount(session: FakeSession): HTMLElement {
  wireOptimistic(session);
  const ctx = buildSectionContext(session, CARD_ID);
  if (ctx === null) throw new Error("no card");
  // The real section lives inside the card panel; the section's focus helper looks it up there.
  const panel = h("div", { class: "card-panel" });
  const root = document.createElement("div");
  panel.append(root);
  document.body.append(panel);
  const rerender = () => {
    const next = buildSectionContext(session, CARD_ID);
    root.replaceChildren(next === null ? document.createTextNode("") : renderLinksSection(next));
  };
  setPanelHost({ cardId: CARD_ID, rerender, openLabelManager: null });
  const unsub = session.subscribe((e) => {
    if (e.kind === "state") rerender();
  });
  unsubs.push(unsub);
  root.append(renderLinksSection(ctx));
  return root;
}

// mountForm mounts the section and opens its add form (P2-FIX-50).
function mountForm(session: FakeSession): HTMLElement {
  const root = mount(session);
  root.querySelector<HTMLElement>(".link-open")?.click(); // open already where a test mounts twice
  return root;
}

const unsubs: Array<() => void> = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  setPanelHost(null);
  for (const u of unsubs.splice(0)) u();
  document.body.replaceChildren();
});

describe("renderLinksSection", () => {
  it("renders the title or the URL as the anchor text, with the exact rel and target and the host", () => {
    const root = mount(
      sessionWith([
        { linkId: "link0000001", url: "https://example.com/docs", title: "Docs" },
        { linkId: "link0000002", url: "https://ex.com:8080/x", title: "" },
      ]),
    );
    expect(root.querySelector("h3")?.textContent).toBe("Links");
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.map((a) => a.textContent)).toEqual(["Docs", "https://ex.com:8080/x"]);
    for (const a of anchors) {
      expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
      expect(a.getAttribute("target")).toBe("_blank");
    }
    expect(anchors[0]?.getAttribute("href")).toBe("https://example.com/docs");
    // The host stands next to a title. A link without a title shows its address once: the
    // anchor is the address already (P2-FIX-35).
    const items = Array.from(root.querySelectorAll(".link-item"));
    expect(items[0]?.querySelector(".link-host")?.textContent).toBe("example.com");
    expect(items[1]?.querySelector(".link-host")).toBeNull();
    expect(items[1]?.textContent).toBe("https://ex.com:8080/xDelete");
    expect(root.textContent).not.toContain("No links.");
  });

  it("empty: a reader sees “No links.”, an editor only the button that opens the form", () => {
    expect(mount(sessionWith([], "view")).textContent).toContain("No links.");
    const root = mount(sessionWith([]));
    expect(root.textContent).toBe("Links+ Add link");
    expect(root.querySelector(".link-form")).toBeNull();
  });

  it("“Add link” opens the form with the cursor in it; Escape leaves it, keeps the text and gives the focus back (P2-FIX-50)", () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    const url = root.querySelector(".link-url-input") as HTMLInputElement;
    expect(document.activeElement).toBe(url);
    url.value = "https://example.com/half";
    url.dispatchEvent(new Event("input", { bubbles: true }));
    // A change by someone else keeps the form open.
    session.notify({ kind: "state" });
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    root.querySelector(".link-url-input")?.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true); // the card stays open
    expect(root.querySelector(".link-form")).toBeNull();
    (root.querySelector(".link-open") as HTMLElement).click();
    expect((root.querySelector(".link-url-input") as HTMLInputElement).value).toBe("https://example.com/half");
  });

  it("a card with a kept draft shows the form at once (P2-FIX-50)", () => {
    const session = sessionWith([]);
    setDraft(session, CARD_ID, "link-title", "Docs");
    const root = mount(session);
    expect((root.querySelector(".link-title-input") as HTMLInputElement).value).toBe("Docs");
  });

  it("add shows each refusal message and sends nothing", async () => {
    const cases: Array<[string, string, string]> = [
      ["", "T", "Enter a link."],
      ["example.com", "T", "Links must start with http:// or https://."],
      ["javascript:alert(1)", "T", "Links must start with http:// or https://."],
      [`https://a.b/${"x".repeat(2000 - 12 + 1)}`, "T", "This link is too long."],
      ["https://a.b", "y".repeat(201), "Use at most 200 characters for the title."],
    ];
    for (const [url, title, message] of cases) {
      const session = sessionWith([]);
      const root = mountForm(session);
      (root.querySelector(".link-url-input") as HTMLInputElement).value = url;
      (root.querySelector(".link-title-input") as HTMLInputElement).value = title;
      (root.querySelector(".link-add-button") as HTMLElement).click();
      await flush();
      expect(session.send).not.toHaveBeenCalled();
      expect(root.querySelector(".field-error")?.textContent).toBe(message);
    }
  });

  it("add success sends link.added with a new 11-char id and clears both fields", async () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    (root.querySelector(".link-url-input") as HTMLInputElement).value = "  https://example.com/docs  ";
    (root.querySelector(".link-title-input") as HTMLInputElement).value = "Docs";
    (root.querySelector(".link-add-button") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    const [type, data] = (session.send as ReturnType<typeof vi.fn>).mock.calls[0] as [string, Record<string, unknown>];
    expect(type).toBe("link.added");
    expect(data.cardId).toBe(CARD_ID);
    expect(data.url).toBe("https://example.com/docs");
    expect(data.title).toBe("Docs");
    expect(String(data.linkId)).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect((root.querySelector(".link-url-input") as HTMLInputElement).value).toBe("");
    expect((root.querySelector(".link-title-input") as HTMLInputElement).value).toBe("");
    expect(root.querySelector("a")?.textContent).toBe("Docs");
  });

  it("delete sends link.deleted without a confirm", async () => {
    const session = sessionWith([{ linkId: "link0000001", url: "https://a.b", title: "A" }]);
    const root = mount(session);
    (root.querySelector('button[aria-label="Delete link A"]') as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledWith("link.deleted", { cardId: CARD_ID, linkId: "link0000001" });
    expect(session.state.cards[CARD_ID]?.links).toEqual([]);
    expect(root.querySelector(".link-item")).toBeNull();
  });

  it("an invalid stored URL renders as plain text, never as a link", () => {
    const root = mount(sessionWith([{ linkId: "link0000001", url: "javascript:alert(1)", title: "Evil" }]));
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent).toContain("Evil");
  });

  it("view role: anchors with hosts, no form, no buttons", () => {
    const root = mount(sessionWith([{ linkId: "link0000001", url: "https://a.b", title: "A" }], "view"));
    expect(root.querySelector("a")?.textContent).toBe("A");
    expect(root.querySelector(".link-host")?.textContent).toBe("a.b");
    expect(root.querySelector(".link-form")).toBeNull();
    expect(root.querySelector("button")).toBeNull();
  });

  it("a refused add keeps both drafts in the form (P2-FIX-04a)", async () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    const inner = session.send;
    session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
      if (type === "link.added") return { ok: false, code: "offline", message: "Cannot reach the server." };
      return inner(type, data);
    }) as typeof session.send;
    const url = root.querySelector<HTMLInputElement>(".link-url-input");
    const title = root.querySelector<HTMLInputElement>(".link-title-input");
    url!.value = "https://example.com/docs";
    url!.dispatchEvent(new Event("input", { bubbles: true }));
    title!.value = "Docs";
    title!.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".link-add-button") as HTMLElement).click();
    await flush();

    expect(root.querySelector("section > .field-error")?.textContent).toBe("Cannot reach the server.");
    expect(root.querySelector<HTMLInputElement>(".link-url-input")?.value).toBe("https://example.com/docs");
    expect(root.querySelector<HTMLInputElement>(".link-title-input")?.value).toBe("Docs");
  });

  it("a refused send is spoken once; a redraw keeps the line on screen and says nothing (P2-FIX-27)", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const session = sessionWith([]);
      const root = mountForm(session);
      session.send.mockResolvedValueOnce({ ok: false, code: "offline", message: "You are offline." });
      const url = root.querySelector(".link-url-input") as HTMLInputElement;
      url.value = "https://example.com/docs";
      url.dispatchEvent(new Event("input", { bubbles: true }));
      (root.querySelector(".link-add-button") as HTMLElement).click();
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
});

describe("the add-link form's error message (P2-FIX-21)", () => {
  const shown = (root: HTMLElement): string => {
    const el = root.querySelector<HTMLElement>(".link-form .field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };
  function refuse(root: HTMLElement): void {
    const url = root.querySelector(".link-url-input") as HTMLInputElement;
    url.value = "example.com";
    url.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector(".link-add-button") as HTMLElement).click();
  }

  it("the add-link form is a panel form that ends with Add link and Cancel (P2-FIX-28, P3-FIX-11)", () => {
    const root = mountForm(sessionWith([]));
    const form = root.querySelector(".link-form") as HTMLElement;
    expect(form.className).toBe("link-form panel-form");
    expect(Array.from(form.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Add link", "Cancel"]);
    // The error line sits between the fields and the button, as in the comment and label forms.
    expect(Array.from(form.children).map((c) => c.className)).toEqual([
      "link-url-input",
      "link-title-input",
      "field-error",
      "card-panel-actions",
    ]);
  });

  it("Cancel closes the form and forgets the typed link; Escape keeps it (P3-FIX-11)", () => {
    const root = mountForm(sessionWith([]));
    const url = (): HTMLInputElement | null => root.querySelector(".link-url-input");
    const open = (): void => (root.querySelector(".link-open") as HTMLElement).click();
    refuse(root);
    url()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(url()).toBeNull();
    open();
    expect(url()?.value).toBe("example.com");
    (root.querySelector(".link-cancel") as HTMLElement).click();
    expect(url()).toBeNull();
    open();
    expect(url()?.value).toBe("");
    expect(shown(root)).toBe("");
  });

  it("stays after a change by another person, with the typed link", () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    refuse(root);
    const before = root.querySelector(".link-form .field-error");
    // The line stands under the field it is about (P2-FIX-50).
    expect(before?.previousElementSibling?.className).toBe("link-url-input");
    session.notify({ kind: "state" });
    session.notify({ kind: "state" });
    expect(root.querySelector(".link-form .field-error")?.previousElementSibling?.className).toBe("link-url-input");
    expect(root.querySelector(".link-form .field-error")).not.toBe(before); // the form was rebuilt
    expect(shown(root)).toBe("Links must start with http:// or https://.");
    expect((root.querySelector(".link-url-input") as HTMLInputElement).value).toBe("example.com");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("leaves when the user edits the URL or the title", () => {
    for (const field of [".link-url-input", ".link-title-input"]) {
      const session = sessionWith([]);
      const root = mountForm(session);
      refuse(root);
      session.notify({ kind: "state" });
      (root.querySelector(field) as HTMLInputElement).dispatchEvent(new Event("input", { bubbles: true }));
      expect(shown(root)).toBe("");
      session.notify({ kind: "state" });
      expect(shown(root)).toBe("");
    }
  });

  it("leaves when the link is added", async () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    refuse(root);
    session.notify({ kind: "state" });
    // No input event: the submit itself must clear the message.
    (root.querySelector(".link-url-input") as HTMLInputElement).value = "https://example.com";
    (root.querySelector(".link-add-button") as HTMLElement).click();
    await flush();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(root.querySelectorAll(".link-item").length).toBe(1);
    expect(shown(root)).toBe("");
  });

  it("closing the panel drops the message", () => {
    const session = sessionWith([]);
    const root = mountForm(session);
    refuse(root);
    setPanelHost(null);
    const ctx = buildSectionContext(session, CARD_ID);
    root.replaceChildren(renderLinksSection(ctx!));
    expect(shown(root)).toBe("");
  });
});
