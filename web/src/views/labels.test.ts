import { afterEach, describe, expect, it, vi } from "vitest";
import { renderLabelManager } from "./labels";
import { makeFakeSession, makeState } from "../testutil/fakes";
import { apply } from "../model/reducer";
import type { Envelope, Payload } from "../model/types";
import type { RoomSession } from "../room/session";
import type { Card, Label } from "../model/types";

type FakeSession = RoomSession & {
  send: ReturnType<typeof vi.fn>;
  notify: (e?: { kind: string }) => void;
  state: ReturnType<typeof makeState>;
};

const L1 = "label000001";
const L2 = "label000002";

function sessionWith(labels: Record<string, Label> = {}, role: "owner" | "edit" | "view" = "edit"): FakeSession {
  const state = makeState();
  state.labels = { ...labels };
  const s = makeFakeSession(state, role) as FakeSession;
  return s;
}

// wireOptimistic applies successful sends through the real reducer (P2-02 behaviour).
function wireOptimistic(session: FakeSession): void {
  const inner = session.send;
  session.send = vi.fn(async (type: string, data: Record<string, unknown>) => {
    const res = await inner(type, data);
    if (res.ok) {
      const payload: Payload = { v: 1, type, by: session.memberId ?? "AAAAAAAAAAA", at: 1000, data };
      const env: Envelope = { seq: (session.state.lastSeq ?? 0) + 1, id: res.id, actor: `link:${session.role}`, ts: Date.now(), blob: "" };
      session.state = apply(session.state, env, payload).state;
      session.notify({ kind: "state" });
    }
    return res;
  });
}

function mount(session: FakeSession): HTMLElement {
  wireOptimistic(session);
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const panel = renderLabelManager(session, { onClose: () => opener.focus() });
  document.body.append(panel);
  return panel;
}

afterEach(() => {
  const open = document.querySelector(".dialog-cancel") as HTMLElement | null;
  if (open !== null) open.click(); // close a dialog a failing test left open
  document.body.replaceChildren();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("renderLabelManager", () => {
  it("lists the labels in sortedLabels order with the card count", () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" }, [L2]: { name: "ui", color: "blue" } });
    s.state.cards.card1 = { ...(s.state.cards.card1 as Card), labels: [L1] };
    const panel = mount(s);
    const names = Array.from(panel.querySelectorAll(".label-chip")).map((el) => el.textContent);
    expect(names).toEqual(["Bug", "ui"]);
    expect(panel.querySelector(`[data-color="red"]`)).not.toBeNull();
    expect(Array.from(panel.querySelectorAll(".label-count")).map((el) => el.textContent)).toEqual(["1 card", "0 cards"]);
  });

  it("empty set → No labels yet.", () => {
    const panel = mount(sessionWith());
    expect(panel.textContent).toContain("No labels yet.");
  });

  it("create sends label.created with the chosen colour and clears the field", async () => {
    const s = sessionWith();
    const panel = mount(s);
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    input!.value = "Bug";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    const red = panel.querySelector<HTMLInputElement>('input[value="red"]');
    red!.checked = true;
    red!.dispatchEvent(new Event("change", { bubbles: true }));
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(s.send).toHaveBeenCalledWith("label.created", { labelId: expect.any(String), name: "Bug", color: "red" });
    expect(panel.querySelector<HTMLInputElement>(".label-name-input")?.value).toBe("");
    expect(panel.textContent).toContain("Bug"); // listed after the re-render
  });

  it("a duplicate name in another case shows the message and sends nothing", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    input!.value = "BUG";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(panel.querySelector(".field-error")?.textContent).toBe("A label with this name already exists.");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("empty and too-long names show the messages", async () => {
    const s = sessionWith();
    const panel = mount(s);
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(panel.querySelector(".field-error")?.textContent).toBe("Enter a name.");
    input!.value = "x".repeat(41);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(panel.querySelector(".field-error")?.textContent).toBe("Use at most 40 characters.");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("rename sends label.updated with the new name", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    (panel.querySelector(".label-rename") as HTMLElement).click();
    await flush();
    const input = document.querySelector<HTMLInputElement>(".dialog-input");
    expect(input?.value).toBe("Bug");
    input!.value = "Bug report";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(s.send).toHaveBeenCalledWith("label.updated", { labelId: L1, name: "Bug report" });
  });

  it("recolour sends label.updated with the colour", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    (panel.querySelector(".label-recolour") as HTMLElement).click();
    const teal = panel.querySelector<HTMLInputElement>('.label-row-colours input[value="teal"]');
    teal!.checked = true;
    teal!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(s.send).toHaveBeenCalledWith("label.updated", { labelId: L1, color: "teal" });
  });

  it("delete asks with the card count and sends label.deleted only after confirm", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    s.state.cards.card1 = { ...(s.state.cards.card1 as Card), labels: [L1] };
    const panel = mount(s);
    (panel.querySelector(".label-delete") as HTMLElement).click();
    await flush();
    expect(s.send).not.toHaveBeenCalled();
    expect(document.querySelector(".dialog h2")?.textContent).toBe("Delete label “Bug”?");
    expect(document.querySelector(".dialog-body p")?.textContent).toContain("It is removed from 1 card.");
    (document.querySelector(".dialog-confirm") as HTMLElement).click();
    await flush();
    expect(s.send).toHaveBeenCalledWith("label.deleted", { labelId: L1 });
  });

  it("not editable (view role): labels listed, no form, no buttons", () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } }, "view");
    const panel = mount(s);
    expect(panel.querySelector(".label-chip")?.textContent).toBe("Bug");
    expect(panel.querySelector(".label-name-input")).toBeNull();
    expect(panel.querySelectorAll("button").length).toBe(1); // only Close
  });

  it("a remote label change appears live", () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    s.state.labels = { ...s.state.labels, [L2]: { name: "ui", color: "blue" } };
    s.notify({ kind: "state" });
    expect(Array.from(panel.querySelectorAll(".label-chip")).map((el) => el.textContent)).toEqual(["Bug", "ui"]);
  });

  it("Escape closes the panel and returns the focus to the opener", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const panel = renderLabelManager(sessionWith(), { onClose: () => opener.focus() });
    document.body.append(panel);
    expect(document.querySelector(".labels-panel")).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.querySelector(".labels-panel")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps the new-label draft (name and colour) across a remote change (P2-REVIEW)", () => {
    const s = sessionWith();
    const panel = mount(s);
    const input = panel.querySelector<HTMLInputElement>(".label-name-input")!;
    input.value = "Bug";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const blue = panel.querySelector<HTMLInputElement>('input[value="blue"]')!;
    blue.checked = true;
    blue.dispatchEvent(new Event("change", { bubbles: true }));

    s.notify({ kind: "state" }); // a remote change rebuilds the body
    const again = panel.querySelector<HTMLInputElement>(".label-name-input")!;
    expect(again).not.toBe(input);
    expect(again.value).toBe("Bug");
    expect(panel.querySelector<HTMLInputElement>('input[value="blue"]')?.checked).toBe(true);
  });

  it("a refused create shows the panel's error line and keeps the draft (P2-REVIEW)", async () => {
    const s = sessionWith();
    const panel = mount(s);
    const input = panel.querySelector<HTMLInputElement>(".label-name-input")!;
    input.value = "Bug";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const message = "Cannot reach the server. Check your connection.";
    s.send.mockResolvedValueOnce({ ok: false, code: "network", message });
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(panel.querySelector(".panel-error")?.textContent).toBe(message);
    expect(panel.querySelector<HTMLInputElement>(".label-name-input")?.value).toBe("Bug");
  });
});

describe("the new-label form's error message (P2-FIX-21)", () => {
  function refuseDuplicate(panel: HTMLElement): void {
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    input!.value = "bug";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    (panel.querySelector(".label-create") as HTMLElement).click();
  }
  const shown = (panel: HTMLElement): string => {
    const el = panel.querySelector<HTMLElement>(".label-new .field-error");
    return el === null || el.style.display === "none" ? "" : (el.textContent ?? "");
  };

  it("stays after a change by another person, with the typed name", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    refuseDuplicate(panel);
    const before = panel.querySelector(".label-new .field-error");
    s.state.labels = { ...s.state.labels, [L2]: { name: "ui", color: "blue" } };
    s.notify({ kind: "state" });
    s.notify({ kind: "state" });
    await flush();
    expect(panel.querySelector(".label-new .field-error")).not.toBe(before); // the form was rebuilt
    expect(shown(panel)).toBe("A label with this name already exists.");
    expect(panel.querySelector<HTMLInputElement>(".label-name-input")?.value).toBe("bug");
    expect(panel.textContent).toContain("ui");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("leaves when the user edits the name, and stays gone after the next change", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    refuseDuplicate(panel);
    s.notify({ kind: "state" });
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    input!.value = "bugs";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shown(panel)).toBe("");
    s.notify({ kind: "state" });
    expect(shown(panel)).toBe("");
  });

  it("leaves when the create succeeds", async () => {
    const s = sessionWith();
    const panel = mount(s);
    (panel.querySelector(".label-create") as HTMLElement).click();
    expect(shown(panel)).toBe("Enter a name.");
    s.notify({ kind: "state" });
    expect(shown(panel)).toBe("Enter a name.");
    const input = panel.querySelector<HTMLInputElement>(".label-name-input");
    input!.value = "Bug";
    // No input event: the submit itself must clear the message.
    (panel.querySelector(".label-create") as HTMLElement).click();
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(shown(panel)).toBe("");
  });

  it("a panel opened again starts without the message", () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const first = mount(s);
    refuseDuplicate(first);
    (first.querySelector(".labels-close") as HTMLElement).click();
    const again = renderLabelManager(s, { onClose: () => {} });
    document.body.append(again);
    expect(shown(again)).toBe("");
  });
});

describe("the label manager's button hierarchy (P2-FIX-23)", () => {
  it("Create is the only filled button; Rename is secondary and Delete has the look of every small remove action (P2-FIX-35)", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" }, [L2]: { name: "ui", color: "blue" } }));
    const quiet = ["secondary-button", "danger-button", "muted-button", "remove-button", "icon-button"];
    const filled = Array.from(panel.querySelectorAll("button"))
      .filter((b) => !quiet.some((c) => b.classList.contains(c)))
      .map((b) => b.textContent);
    expect(filled).toEqual(["Create"]);
    expect(Array.from(panel.querySelectorAll(".label-rename")).map((b) => b.classList.contains("secondary-button"))).toEqual([true, true]);
    expect(Array.from(panel.querySelectorAll(".label-delete")).map((b) => b.className)).toEqual([
      "label-delete remove-button",
      "label-delete remove-button",
    ]);
  });
});

describe("the label rows' layout hooks (P2-FIX-24)", () => {
  it("keeps Rename, the colour and Delete in one group, so a narrow panel wraps them together", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }));
    const row = panel.querySelector(".label-row") as HTMLElement;
    expect(Array.from(row.children).map((el) => el.classList[0])).toEqual(["label-chip", "label-count", "label-actions"]);
    const actions = row.querySelector(".label-actions") as HTMLElement;
    expect(Array.from(actions.children).map((el) => el.classList[0])).toEqual(["label-rename", "label-recolour", "label-delete"]);
  });

  it("the Colour button says whose colour it is and whether its dots are open", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }));
    const button = panel.querySelector(".label-recolour") as HTMLElement;
    expect(button.textContent).toBe("Colour");
    expect(button.getAttribute("aria-label")).toBe("Colour of Bug");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(panel.querySelector("select")).toBeNull(); // no second kind of colour control
  });

  it("a viewer's rows have no controls", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }, "view"));
    expect(panel.querySelector(".label-row")).not.toBeNull();
    expect(panel.querySelector(".label-actions")).toBeNull();
  });
});

describe("the new-label form's field (P2-FIX-27)", () => {
  it("the name has the field-label style and names the input, which carries its own class for the field style", () => {
    const panel = mount(sessionWith({}));
    const label = panel.querySelector(".label-new > label") as HTMLLabelElement;
    expect(label.textContent).toBe("Label name");
    expect(label.className).toBe("field-label");
    expect(label.getAttribute("for")).toBe("label-name-input");
    const input = panel.querySelector(".label-new > input") as HTMLInputElement;
    expect(input.id).toBe("label-name-input");
    expect(input.className).toBe("label-name-input");
  });

  it("is a panel form, so Create ends it like Add link and Comment: last, on a line of its own (P2-FIX-28)", () => {
    const panel = mount(sessionWith({}));
    const form = panel.querySelector(".label-new") as HTMLElement;
    expect(form.className).toBe("label-new panel-form");
    expect(form.lastElementChild?.textContent).toBe("Create");
    expect(form.lastElementChild?.parentElement).toBe(form); // a direct child: the form's rule places it
  });
});

describe("the new-label form's error and screen readers (P2-FIX-24)", () => {
  it("is spoken once; a redraw after another person's change keeps it on screen and says nothing", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    try {
      const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
      const panel = mount(s);
      const input = panel.querySelector<HTMLInputElement>(".label-name-input");
      input!.value = "bug";
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      (panel.querySelector(".label-create") as HTMLElement).click();
      const region = document.querySelector(".alert-region") as HTMLElement;
      expect(region.textContent).toBe("A label with this name already exists.");

      // The screen reader has read it; another person now adds a label and the form is rebuilt.
      region.textContent = "";
      const before = panel.querySelector(".label-new .field-error");
      s.state.labels = { ...s.state.labels, [L2]: { name: "ui", color: "blue" } };
      s.notify({ kind: "state" });
      await flush();
      const line = panel.querySelector<HTMLElement>(".label-new .field-error");
      expect(line).not.toBe(before); // rebuilt
      expect(line?.textContent).toBe("A label with this name already exists.");
      expect(line?.getAttribute("role")).toBeNull();
      expect(region.textContent).toBe(""); // not spoken again
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("one colour control for a new label and for an existing one (P2-FIX-36)", () => {
  const COLOURS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];
  const dotsOf = (group: Element): string[] => Array.from(group.querySelectorAll("input[type=radio]")).map((r) => (r as HTMLInputElement).value);
  const rowDots = (panel: HTMLElement): HTMLElement | null => panel.querySelector(".label-row-colours");
  const recolour = (panel: HTMLElement, labelId: string): HTMLElement =>
    panel.querySelector(`[data-focus-key="label:colour:${labelId}"]`) as HTMLElement;

  it("Colour opens the form's dots under the row, with the label's colour chosen", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }));
    expect(rowDots(panel)).toBeNull();
    recolour(panel, L1).click();
    const group = rowDots(panel) as HTMLElement;
    expect(group.parentElement?.classList.contains("label-row")).toBe(true);
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(group.getAttribute("aria-label")).toBe("Colour of Bug");
    expect(dotsOf(group)).toEqual(COLOURS);
    // The same control as the form: the same classes on the group and on every dot.
    const form = panel.querySelector(".label-new .label-colour-group") as HTMLElement;
    expect(dotsOf(form)).toEqual(COLOURS);
    expect(Array.from(group.querySelectorAll("label")).map((l) => l.className)).toEqual(
      Array.from(form.querySelectorAll("label")).map((l) => l.className),
    );
    expect(group.querySelector<HTMLInputElement>("input:checked")?.value).toBe("red");
    expect(recolour(panel, L1).getAttribute("aria-expanded")).toBe("true");
    // The chosen dot has the focus, so the arrow keys work at once.
    expect(document.activeElement).toBe(group.querySelector("input:checked"));
  });

  it("the two groups are separate radio groups: a choice in one leaves the other alone", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }));
    recolour(panel, L1).click();
    const row = rowDots(panel)!.querySelector<HTMLInputElement>("input")!;
    const form = panel.querySelector<HTMLInputElement>(".label-new .label-colour-group input")!;
    expect(row.name).not.toBe(form.name);
    expect(row.name).toBe(`label-colour-${L1}`);
  });

  it("the name of the chosen colour stands after the dots, in the row and in the form", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }));
    recolour(panel, L1).click();
    expect(rowDots(panel)!.querySelector(".label-colour-name")?.textContent).toBe("Red");
    const form = panel.querySelector(".label-new .label-colour-group") as HTMLElement;
    expect(form.querySelector(".label-colour-name")?.textContent).toBe("Gray");
    const pink = form.querySelector<HTMLInputElement>('input[value="pink"]')!;
    pink.checked = true;
    pink.dispatchEvent(new Event("change", { bubbles: true }));
    expect(form.querySelector(".label-colour-name")?.textContent).toBe("Pink");
  });

  it("a pick recolours the label, keeps the dots open and the focus on the picked dot", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    recolour(panel, L1).click();
    const blue = rowDots(panel)!.querySelector<HTMLInputElement>('input[value="blue"]')!;
    blue.focus();
    blue.checked = true;
    blue.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(s.send).toHaveBeenCalledWith("label.updated", { labelId: L1, color: "blue" });
    expect(panel.querySelector(".label-row .label-chip")?.getAttribute("data-color")).toBe("blue");
    const group = rowDots(panel) as HTMLElement;
    expect(group).not.toBeNull();
    expect(group.querySelector<HTMLInputElement>("input:checked")?.value).toBe("blue");
    expect(group.querySelector(".label-colour-name")?.textContent).toBe("Blue");
    expect((document.activeElement as HTMLInputElement | null)?.value).toBe("blue");
  });

  it("a refused pick shows the reason and the dots go back to the saved colour", async () => {
    const s = sessionWith({ [L1]: { name: "Bug", color: "red" } });
    const panel = mount(s);
    s.send.mockImplementationOnce(async () => ({ ok: false as const, code: "offline", message: "You are offline." }));
    recolour(panel, L1).click();
    const blue = rowDots(panel)!.querySelector<HTMLInputElement>('input[value="blue"]')!;
    blue.checked = true;
    blue.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(panel.textContent).toContain("You are offline.");
    expect(rowDots(panel)!.querySelector<HTMLInputElement>("input:checked")?.value).toBe("red");
    expect(rowDots(panel)!.querySelector(".label-colour-name")?.textContent).toBe("Red");
  });

  it("Colour closes its dots again, and opening another row's dots closes the first", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" }, [L2]: { name: "Docs", color: "teal" } }));
    recolour(panel, L1).click();
    expect(panel.querySelectorAll(".label-row-colours")).toHaveLength(1);
    recolour(panel, L2).click();
    expect(panel.querySelectorAll(".label-row-colours")).toHaveLength(1);
    expect(rowDots(panel)!.getAttribute("aria-label")).toBe("Colour of Docs");
    expect(recolour(panel, L1).getAttribute("aria-expanded")).toBe("false");
    recolour(panel, L2).click();
    expect(rowDots(panel)).toBeNull();
    expect(document.activeElement).toBe(recolour(panel, L2));
  });

  it("a viewer has no Colour button", () => {
    const panel = mount(sessionWith({ [L1]: { name: "Bug", color: "red" } }, "view"));
    expect(panel.querySelector(".label-recolour")).toBeNull();
  });
});
