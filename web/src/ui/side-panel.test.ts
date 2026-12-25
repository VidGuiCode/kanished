// The side-panel frame (P2-FIX-13): the aside and its heading, the registry, one side panel at a
// time (P2-FIX-29), Escape for the top panel only, the focus kept across a live re-render, the
// close and the initial focus. The frame opens the aside as a modal drawer (P2-FIX-30); the
// drawer itself is tested in drawer.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { h } from "./dom";
import { closeAllPanels } from "./panels";
import { renderSidePanel } from "./side-panel";
import { makeFakeSession, makeState } from "../testutil/fakes";

afterEach(() => {
  closeAllPanels(); // a failing test must not leave a panel registered
  document.body.replaceChildren();
});

// panel builds the frame with a body that renders one paragraph and counts its renders.
function panel(o: { name?: string; label?: string; title?: string; onClose?: () => void } = {}) {
  const session = makeFakeSession(makeState(), "edit");
  const onClose = vi.fn(o.onClose ?? (() => {}));
  const body = vi.fn(() => [h("p", { class: "body" }, "body text")]);
  const sp = renderSidePanel({
    name: o.name ?? "members",
    label: o.label ?? "People",
    title: o.title ?? "People",
    session,
    body,
    onClose,
  });
  document.body.append(sp.panel);
  return { session, onClose, body, sp };
}

function escape(): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

describe("renderSidePanel", () => {
  it("builds the aside with the role, the label and the classes of its name", () => {
    const { sp } = panel({ label: "Archived cards", title: "Archived cards", name: "archived" });
    // A modal drawer is a dialog (P2-FIX-30); the drawer sets aria-modal.
    expect(sp.panel.getAttribute("role")).toBe("dialog");
    expect(sp.panel.getAttribute("aria-modal")).toBe("true");
    expect(sp.panel.getAttribute("aria-label")).toBe("Archived cards");
    // .side-panel carries the frame's CSS, the phone width included, for every panel (P2-FIX-28).
    expect(sp.panel.className).toBe("side-panel archived-panel");
    expect(sp.panel.querySelector(".archived-head h2")?.textContent).toBe("Archived cards");
    const close = sp.panel.querySelector(".archived-close");
    expect(close?.getAttribute("aria-label")).toBe("Close");
    expect(close?.getAttribute("data-focus-key")).toBe("archived:close");
    expect(close?.textContent).toBe("×");
    expect(sp.panel.querySelector(".body")?.textContent).toBe("body text");
  });

  it("does not rebuild while an input method converts text in the panel, and catches up after it", async () => {
    const { sp, body, session } = panel();
    sp.panel.dispatchEvent(new Event("compositionstart"));
    session.notify();
    expect(body).toHaveBeenCalledTimes(1);
    sp.panel.dispatchEvent(new Event("compositionend"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(body).toHaveBeenCalledTimes(2);
  });

  it("closes once, removes the panel and renders nothing afterwards", () => {
    const { sp, onClose, body, session } = panel();
    expect(body).toHaveBeenCalledTimes(1);

    sp.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(sp.panel.isConnected).toBe(false);

    sp.close();
    expect(onClose).toHaveBeenCalledTimes(1);

    session.notify();
    expect(body).toHaveBeenCalledTimes(1);
    sp.refresh();
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("answers Escape only while it is the top panel: a card panel above it keeps it open", () => {
    const side = panel({ name: "archived", label: "Archived cards", title: "Archived cards" });
    // A card opened from the panel sits after it in the document, so the card is on top (P2-FIX-05).
    const card = h("aside", { class: "card-panel" });
    document.body.append(card);

    escape();
    expect(side.onClose).not.toHaveBeenCalled();
    expect(side.sp.panel.isConnected).toBe(true);

    card.remove(); // the card closed: the side panel is on top again
    escape();
    expect(side.onClose).toHaveBeenCalledTimes(1);
    expect(side.sp.panel.isConnected).toBe(false);
  });

  it("opening a side panel closes the one that is open (P2-FIX-29)", () => {
    const people = panel({ name: "members", label: "People", title: "People" });
    const labels = panel({ name: "labels", label: "Labels", title: "Labels" });

    // People is gone and was told so once; Labels is the only side panel.
    expect(people.onClose).toHaveBeenCalledTimes(1);
    expect(people.sp.panel.isConnected).toBe(false);
    expect(labels.onClose).not.toHaveBeenCalled();
    const open = (): string[] => Array.from(document.querySelectorAll(".side-panel")).map((p) => p.className);
    expect(open()).toEqual(["side-panel labels-panel"]);

    // The closed panel left nothing behind: a change in the room does not build its body again.
    people.session.notify();
    expect(people.body).toHaveBeenCalledTimes(1);

    // A third one closes the second; the first is not closed a second time.
    const archived = panel({ name: "archived", label: "Archived cards", title: "Archived cards" });
    expect(labels.onClose).toHaveBeenCalledTimes(1);
    expect(people.onClose).toHaveBeenCalledTimes(1);
    expect(open()).toEqual(["side-panel archived-panel"]);

    // Escape closes the one that is left, and nothing is open.
    escape();
    expect(archived.onClose).toHaveBeenCalledTimes(1);
    expect(open()).toEqual([]);
  });

  it("a panel that was closed by hand is not closed again by the next one (P2-FIX-29)", () => {
    const people = panel({ name: "members", label: "People", title: "People" });
    people.sp.close();
    expect(people.onClose).toHaveBeenCalledTimes(1);

    const labels = panel({ name: "labels", label: "Labels", title: "Labels" });
    expect(people.onClose).toHaveBeenCalledTimes(1);
    expect(labels.onClose).not.toHaveBeenCalled();
    expect(labels.sp.panel.isConnected).toBe(true);
  });

  it("a card panel stays open when a side panel opens, and the side panel is on top (P2-FIX-29)", () => {
    const archived = panel({ name: "archived", label: "Archived cards", title: "Archived cards" });
    const card = h("aside", { class: "card-panel" }); // a card opened from Archived (P2-FIX-05)
    document.body.append(card);

    // "Manage labels" in the card opens Labels: Archived closes, the card stays under Labels.
    const labels = panel({ name: "labels", label: "Labels", title: "Labels" });
    expect(archived.onClose).toHaveBeenCalledTimes(1);
    expect(card.isConnected).toBe(true);
    // Labels comes with its backdrop, which lies on the card (P2-FIX-30).
    expect(Array.from(document.body.children).map((c) => c.className)).toEqual(["card-panel", "drawer-backdrop", "side-panel labels-panel"]);
    expect(labels.onClose).not.toHaveBeenCalled();
  });

  it("the focus ends in the new panel, and its close gives it to its own opener (P2-FIX-29)", async () => {
    const peopleBtn = h("button", { type: "button", class: "people-button" }, "People");
    const labelsBtn = h("button", { type: "button", class: "labels-button" }, "Labels");
    document.body.append(peopleBtn, labelsBtn);

    const people = panel({ name: "members", label: "People", title: "People", onClose: () => peopleBtn.focus() });
    await Promise.resolve();
    expect(document.activeElement).toBe(people.sp.panel.querySelector(".members-close"));

    // Opening Labels closes People, which puts the focus on the People button; Labels then takes it.
    const labels = panel({ name: "labels", label: "Labels", title: "Labels", onClose: () => labelsBtn.focus() });
    expect(document.activeElement).toBe(peopleBtn);
    await Promise.resolve();
    expect(document.activeElement).toBe(labels.sp.panel.querySelector(".labels-close"));

    // Escape closes Labels and the focus goes to the button that opened Labels, not to People's.
    escape();
    expect(document.activeElement).toBe(labelsBtn);
    expect(people.onClose).toHaveBeenCalledTimes(1);
    expect(labels.onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape while a dialog is open", () => {
    const { sp, onClose } = panel();
    const dialog = h("div", { class: "dialog" });
    document.body.append(dialog);

    escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(sp.panel.isConnected).toBe(true);
  });

  it("re-renders on a state event and keeps the focus and the caret", () => {
    const session = makeFakeSession(makeState(), "edit");
    let typed = "";
    const body = () => {
      const input = h("input", { class: "field", "data-focus-key": "test:field" });
      input.value = typed;
      input.addEventListener("input", () => {
        typed = input.value;
      });
      return [input];
    };
    const sp = renderSidePanel({ name: "members", label: "People", title: "People", session, body, onClose: () => {} });
    document.body.append(sp.panel);

    const first = sp.panel.querySelector("input") as HTMLInputElement;
    first.value = "hello world";
    first.dispatchEvent(new Event("input"));
    first.focus();
    first.setSelectionRange(6, 6);

    session.notify();
    const again = sp.panel.querySelector("input") as HTMLInputElement;
    expect(again).not.toBe(first); // the body was rebuilt
    expect(again.value).toBe("hello world");
    expect(document.activeElement).toBe(again);
    expect(again.selectionStart).toBe(6);
  });

  it("a re-render gives the panel its scroll position back (P2-FIX-35)", () => {
    const session = makeFakeSession(makeState(), "edit");
    const sp = renderSidePanel({
      name: "archived",
      label: "Archived",
      title: "Archived",
      session,
      body: () => [h("p", { class: "row" }, "row")],
      onClose: () => {},
    });
    document.body.append(sp.panel);
    // jsdom has no layout: the stand-in loses the position while the panel is empty, as a
    // browser does when the focused row is removed with the rest.
    let top = 300;
    Object.defineProperty(sp.panel, "scrollTop", {
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    const original = sp.panel.removeChild.bind(sp.panel);
    sp.panel.removeChild = ((child: Node) => {
      const removed = original(child);
      if (sp.panel.childElementCount === 0) top = 0;
      return removed;
    }) as typeof sp.panel.removeChild;
    session.notify();
    expect(sp.panel.querySelector(".row")?.textContent).toBe("row");
    expect(top).toBe(300);
  });

  it("closes with closeAllPanels", () => {
    const { sp, onClose } = panel();
    closeAllPanels();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(sp.panel.isConnected).toBe(false);
  });

  it("focuses initialFocus once the caller appended the panel, and the close button otherwise", async () => {
    const session = makeFakeSession(makeState(), "edit");
    const target = h("button", { type: "button", class: "target" }, "target");
    const sp = renderSidePanel({
      name: "members",
      label: "People",
      title: "People",
      session,
      body: () => [target],
      initialFocus: () => target,
      onClose: () => {},
    });
    // Detached nodes cannot take the focus: the frame waits one microtask, after the caller's append.
    expect(document.activeElement).not.toBe(target);
    document.body.append(sp.panel);
    await Promise.resolve();
    expect(document.activeElement).toBe(target);
    sp.close();

    // Without a target the frame focuses its close button, after the same append.
    const other = renderSidePanel({ name: "labels", label: "Labels", title: "Labels", session, body: () => [], onClose: () => {} });
    document.body.append(other.panel);
    await Promise.resolve();
    expect(document.activeElement).toBe(other.panel.querySelector(".labels-close"));
    other.close();
  });

  it("does not move the focus when the panel left the document or was closed on the same tick", async () => {
    const session = makeFakeSession(makeState(), "edit");
    const before = h("button", { type: "button" }, "before");
    document.body.append(before);
    before.focus();

    // The frame puts the panel into the document itself (P2-FIX-30); one that is taken out again
    // before the focus moves must not take it.
    const gone = renderSidePanel({ name: "members", label: "People", title: "People", session, body: () => [], onClose: () => {} });
    expect(gone.panel.isConnected).toBe(true);
    gone.panel.remove();
    await Promise.resolve();
    expect(document.activeElement).toBe(before); // detached: the guard holds

    const sp = renderSidePanel({ name: "labels", label: "Labels", title: "Labels", session, body: () => [], onClose: () => {} });
    sp.close(); // closed on the same tick: a removed panel must not steal the focus either
    document.body.append(sp.panel);
    await Promise.resolve();
    expect(document.activeElement).toBe(before);
  });

  it("is a modal drawer: the backdrop closes it like Close does, and the page is inert while it is open (P2-FIX-30)", () => {
    const app = h("div", { id: "app" }, h("button", { type: "button" }, "People"));
    document.body.append(app);
    const { sp, onClose } = panel();

    // The frame put the panel into the document, with its backdrop right under it.
    const backdrop = sp.panel.previousElementSibling as HTMLElement;
    expect(backdrop.className).toBe("drawer-backdrop");
    expect(app.hasAttribute("inert")).toBe(true);

    backdrop.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(sp.panel.isConnected).toBe(false);
    expect(document.querySelector(".drawer-backdrop")).toBeNull();
    expect(app.hasAttribute("inert")).toBe(false);
  });

  it("the page is usable again before onClose runs, so the opener can take the focus (P2-FIX-30)", () => {
    const opener = h("button", { type: "button" }, "People");
    const app = h("div", { id: "app" }, opener);
    document.body.append(app);
    let inertAtClose: boolean | null = null;
    const { sp } = panel({
      onClose: () => {
        inertAtClose = app.hasAttribute("inert");
        opener.focus();
      },
    });
    sp.close();
    expect(inertAtClose).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("shows one error line above the body, keeps it across a re-render and clears it", () => {
    const { sp, session } = panel();
    const line = (): HTMLElement => sp.panel.querySelector(".panel-error") as HTMLElement;
    // Plain text, not a live region: every re-render puts the line back, and an alert that comes
    // back is read again (P2-FIX-27).
    expect(line().getAttribute("role")).toBeNull();
    expect(line().getAttribute("aria-live")).toBeNull();
    expect(line().style.display).toBe("none");

    sp.error("You are offline. Your change is saved and will be sent when you are back online.");
    expect(line().style.display).toBe("");
    expect(line().textContent).toContain("You are offline.");
    // It sits above the body, not inside it.
    expect(line().nextElementSibling?.className).toBe("body");

    session.notify(); // a remote change rebuilds the body
    expect(sp.panel.querySelector(".panel-error")?.textContent).toContain("You are offline.");

    sp.error("");
    expect(line().style.display).toBe("none");
    expect(line().textContent).toBe("");
  });

  it("speaks an error once; a re-render keeps the line on screen and says nothing (P2-FIX-27)", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const { sp, session } = panel();
      expect(document.querySelector(".alert-region")).toBeNull(); // opening a panel says nothing

      sp.error("You are offline.");
      const region = document.querySelector(".alert-region") as HTMLElement;
      expect(region.textContent).toBe("You are offline.");

      // The screen reader has read it, which the test stands in for by emptying the region. Then
      // another person changes the board twice and the panel is rebuilt each time.
      region.textContent = "";
      session.notify();
      session.notify();
      const line = sp.panel.querySelector(".panel-error") as HTMLElement;
      expect(line.textContent).toBe("You are offline."); // still on screen
      expect(line.hidden).toBe(false);
      expect(region.textContent).toBe(""); // and not spoken again

      // The same refusal after a new try is news for the user: it is spoken again.
      sp.error("You are offline.");
      expect(region.textContent).toBe("You are offline.");

      region.textContent = "";
      sp.error(""); // clearing says nothing
      expect(region.textContent).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
