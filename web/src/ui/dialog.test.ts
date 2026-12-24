import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllDialogs, closeDialogsOf, confirmDialog, openDialog, promptDialog } from "./dialog";
import { h } from "./dom";
import { showToast } from "./toast";

// A test that leaves a dialog open would leak into the next one: close everything after each test.
afterEach(() => {
  closeAllDialogs();
});

function keydown(el: Element, key: string, shiftKey = false): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
}

function dialogEl(): HTMLElement | null {
  return document.querySelector(".dialog-backdrop .dialog");
}

it("a short message of before goes when a dialog opens, one of the dialog stays (P3-21)", () => {
  showToast({ text: "2 boards are here now." });
  openDialog("t", h("div", {}, h("button", {}, "Close")), () => null, () => undefined);
  expect(document.querySelector(".toast")).toBeNull();
  const close = showToast({ text: "Copied" });
  expect(document.querySelector(".toast")).not.toBeNull();
  close();
  // One with a button stays: it can be the only way back to a text that was refused.
  const closeAction = showToast({ text: "This room is full", action: { label: "Show text", onSelect: () => undefined } });
  openDialog("t", h("div", {}, h("button", {}, "Close")), () => null, () => undefined);
  expect(document.querySelector(".toast-action")?.textContent).toBe("Show text");
  closeAction();
});

describe("confirmDialog", () => {
  it("resolves true on the confirm button and removes the dialog", async () => {
    const p = confirmDialog({ title: "Delete?", message: "Really?", confirmLabel: "Delete" });
    const dialog = dialogEl();
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe(dialog?.querySelector("h2")?.id);
    expect(document.activeElement?.textContent).toBe("Delete");
    (dialog?.querySelector(".dialog-confirm") as HTMLElement).click();
    await expect(p).resolves.toBe(true);
    expect(dialogEl()).toBeNull();
  });

  it("resolves false on Cancel and on Escape", async () => {
    const p1 = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    (dialogEl()?.querySelector(".dialog-cancel") as HTMLElement).click();
    await expect(p1).resolves.toBe(false);

    const p2 = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    keydown(dialogEl() as HTMLElement, "Escape");
    await expect(p2).resolves.toBe(false);
    expect(dialogEl()).toBeNull();
  });

  it("restores focus to the previously focused element", async () => {
    const before = document.createElement("button");
    document.body.append(before);
    before.focus();
    const p = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    await p;
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it("restores focus to the rebuilt opener by its focus key (P2-FIX-04b)", async () => {
    const opener = document.createElement("button");
    opener.setAttribute("data-focus-key", "col-menu:colA");
    document.body.append(opener);
    opener.focus();
    const p = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    // The board rebuilds its buttons while the dialog is open: the kept element is detached.
    opener.remove();
    const rebuilt = document.createElement("button");
    rebuilt.setAttribute("data-focus-key", "col-menu:colA");
    document.body.append(rebuilt);
    keydown(dialogEl() as HTMLElement, "Escape");
    await expect(p).resolves.toBe(false);
    expect(document.activeElement).toBe(rebuilt);
    rebuilt.remove();
  });

  it("traps Tab and Shift+Tab inside the dialog", async () => {
    const p = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    const dialog = dialogEl() as HTMLElement;
    const cancel = dialog.querySelector(".dialog-cancel") as HTMLElement;
    const confirm = dialog.querySelector(".dialog-confirm") as HTMLElement;
    expect(document.activeElement).toBe(confirm);
    keydown(dialog, "Tab"); // on last → wraps to first
    expect(document.activeElement).toBe(cancel);
    keydown(dialog, "Tab", true); // on first → wraps to last
    expect(document.activeElement).toBe(confirm);
    (confirm).click();
    await p;
  });

  it("opens a second dialog on top of the first; Escape closes only the top one (P2-FIX-05)", async () => {
    const p1 = confirmDialog({ title: "First", message: "m1", confirmLabel: "Yes" });
    const p2 = confirmDialog({ title: "Second", message: "m2", confirmLabel: "OK" });
    const dialogs = () => Array.from(document.querySelectorAll(".dialog-backdrop"));
    expect(dialogs().length).toBe(2);
    // Last in the body is on top (the CSS layer is the same for every dialog).
    expect(dialogs()[1]?.querySelector("h2")?.textContent).toBe("Second");
    expect(dialogs()[1]).toBe(document.body.lastElementChild);
    // Both title ids stay unique.
    const ids = dialogs().map((d) => d.querySelector(".dialog")?.getAttribute("aria-labelledby"));
    expect(new Set(ids).size).toBe(2);

    keydown(dialogs()[1] as HTMLElement, "Escape");
    await expect(p2).resolves.toBe(false);
    expect(dialogs().length).toBe(1);
    keydown(dialogs()[0] as HTMLElement, "Escape");
    await expect(p1).resolves.toBe(false);
    expect(dialogs().length).toBe(0);
  });

  it("closeAllDialogs resolves a confirm with false and a prompt with null (P2-FIX-05)", async () => {
    const p1 = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    const p2 = promptDialog({ title: "p", label: "l", maxCodePoints: 10, confirmLabel: "OK" });
    closeAllDialogs();
    await expect(p1).resolves.toBe(false);
    await expect(p2).resolves.toBeNull();
    expect(document.querySelectorAll(".dialog-backdrop").length).toBe(0);
  });

  it("traps Tab through a select and a textarea (P2-FIX-05)", () => {
    const select = document.createElement("select");
    select.append(document.createElement("option"));
    const textarea = document.createElement("textarea");
    const body = document.createElement("div");
    body.append(select, textarea);
    const dialog = openDialog("Move", body, select, () => {});
    const overlay = dialogEl() as HTMLElement;
    expect(document.activeElement).toBe(select);
    keydown(overlay, "Tab");
    expect(document.activeElement).toBe(textarea); // a textarea used to be skipped
    keydown(overlay, "Tab"); // wraps back to the select
    expect(document.activeElement).toBe(select);
    keydown(overlay, "Tab", true); // Shift+Tab wraps to the last
    expect(document.activeElement).toBe(textarea);
    dialog.close();
  });

  it("Tab and Shift+Tab go to the control beside a text that has the focus (P3-21)", () => {
    const [one, two, three] = ["one", "two", "three"].map((text) => h("button", {}, text)) as HTMLElement[] as [HTMLElement, HTMLElement, HTMLElement];
    const [top, middle, end] = ["top", "middle", "end"].map((text) => h("p", { tabindex: "-1" }, text)) as HTMLElement[] as [HTMLElement, HTMLElement, HTMLElement];
    const dialog = openDialog("Code", h("div", {}, top, one, middle, two, three, end), top, () => {});
    expect(document.activeElement).toBe(top);
    const from = (el: HTMLElement, shift: boolean): Element | null => {
      el.focus();
      keydown(el, "Tab", shift);
      return document.activeElement;
    };
    expect([from(top, false), from(middle, false), from(end, false)]).toEqual([one, two, one]);
    expect([from(top, true), from(middle, true), from(end, true)]).toEqual([three, one, three]);
    expect([from(one, false), from(three, false), from(one, true)]).toEqual([two, one, three]);
    dialog.close();
  });

  it("Tab does not stop in front of a hidden control (P3-21)", () => {
    const [one, hidden, two] = ["one", "hidden", "two"].map((text) => h("button", {}, text)) as HTMLElement[] as [HTMLElement, HTMLElement, HTMLElement];
    const box = h("div", {}, hidden);
    const dialog = openDialog("Key", h("div", {}, one, box, two), one, () => {});
    keydown(one, "Tab");
    expect(document.activeElement).toBe(hidden);
    box.hidden = true;
    one.focus();
    keydown(one, "Tab");
    expect(document.activeElement).toBe(two);
    keydown(two, "Tab", true);
    expect(document.activeElement).toBe(one);
    dialog.close();
  });

  it("labels the field, describes it with the error and marks it invalid (P2-FIX-05)", async () => {
    const p = promptDialog({ title: "t", label: "Name", maxCodePoints: 5, confirmLabel: "OK" });
    const dialog = dialogEl() as HTMLElement;
    const input = dialog.querySelector("input") as HTMLInputElement;
    const label = dialog.querySelector("label") as HTMLLabelElement;
    const error = dialog.querySelector(".dialog-error") as HTMLElement;
    expect(input.id).not.toBe("");
    expect(label.getAttribute("for")).toBe(input.id);
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(error.id).toBe(`${input.id}-error`);
    expect(input.hasAttribute("aria-invalid")).toBe(false);

    input.value = "   ";
    (dialog.querySelector(".dialog-confirm") as HTMLElement).click();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(error.textContent).toBe("Please enter a text.");

    input.value = "abc";
    input.dispatchEvent(new Event("input"));
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    (dialog.querySelector(".dialog-confirm") as HTMLElement).click();
    await expect(p).resolves.toBe("abc");
  });
});

describe("promptDialog", () => {
  it("resolves the ASCII-trimmed value on confirm and on Enter", async () => {
    const p = promptDialog({ title: "Name", label: "Name", maxCodePoints: 10, confirmLabel: "OK" });
    const input = dialogEl()?.querySelector("input") as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    input.value = "  Gui  ";
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    await expect(p).resolves.toBe("Gui");

    const p2 = promptDialog({ title: "Name", label: "Name", maxCodePoints: 10, confirmLabel: "OK" });
    const input2 = dialogEl()?.querySelector("input") as HTMLInputElement;
    input2.value = "Ada";
    keydown(input2, "Enter");
    await expect(p2).resolves.toBe("Ada");
  });

  it("returns null on Cancel and Escape", async () => {
    const p1 = promptDialog({ title: "t", label: "l", maxCodePoints: 5, confirmLabel: "OK" });
    (dialogEl()?.querySelector(".dialog-cancel") as HTMLElement).click();
    await expect(p1).resolves.toBeNull();
    const p2 = promptDialog({ title: "t", label: "l", maxCodePoints: 5, confirmLabel: "OK" });
    keydown(dialogEl() as HTMLElement, "Escape");
    await expect(p2).resolves.toBeNull();
  });

  it("refuses an empty value with an inline message and stays open", async () => {
    const p = promptDialog({ title: "t", label: "l", maxCodePoints: 5, confirmLabel: "OK" });
    const input = dialogEl()?.querySelector("input") as HTMLInputElement;
    input.value = "   ";
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    expect(dialogEl()).not.toBeNull();
    expect(dialogEl()?.querySelector(".dialog-error")?.textContent).toBe("Please enter a text.");
    input.value = "ok";
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    await expect(p).resolves.toBe("ok");
  });

  it("refuses a too-long value (code points) with an inline message", async () => {
    const p = promptDialog({ title: "t", label: "l", maxCodePoints: 2, confirmLabel: "OK" });
    const input = dialogEl()?.querySelector("input") as HTMLInputElement;
    input.value = "abc";
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    expect(dialogEl()).not.toBeNull();
    expect(dialogEl()?.querySelector(".dialog-error")?.textContent).toBe("This is too long.");
    input.value = "ab";
    (dialogEl()?.querySelector(".dialog-confirm") as HTMLElement).click();
    await expect(p).resolves.toBe("ab");
  });
});

// One rule for every dialog (P2-FIX-32): the dialog on top has the focus and keeps it, Escape
// closes it first wherever the focus is, it goes with the drawer it was opened from, and a
// question about something that cannot be undone starts on Cancel.
describe("the shared dialog rule (P2-FIX-32)", () => {
  afterEach(() => {
    closeAllDialogs();
    document.body.replaceChildren();
  });

  // settle lets the dialog's MutationObserver run: it reports in a microtask.
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  it("a question with danger starts on Cancel; a harmless one on its confirm button", async () => {
    const danger = confirmDialog({ title: "Delete column?", message: "m", confirmLabel: "Delete column", danger: true });
    expect(document.activeElement?.classList.contains("dialog-cancel")).toBe(true);
    // Enter on the focused button is a click on it: nothing is deleted.
    (document.activeElement as HTMLElement).click();
    await expect(danger).resolves.toBe(false);

    const harmless = confirmDialog({ title: "Move anyway?", message: "m", confirmLabel: "Move" });
    expect(document.activeElement?.classList.contains("dialog-confirm")).toBe(true);
    (document.activeElement as HTMLElement).click();
    await expect(harmless).resolves.toBe(true);
  });

  it("Escape closes the dialog while the focus is somewhere else, and nothing behind it reads the key", async () => {
    const behind = h("button", { type: "button" }, "Behind");
    document.body.append(behind);
    const seen = vi.fn();
    const onBubble = (ev: Event): void => seen((ev as KeyboardEvent).key);
    document.addEventListener("keydown", onBubble);
    const p = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    // The key arrives at the page, not at the dialog (the focus was lost to the body).
    keydown(document.body, "Escape");
    await expect(p).resolves.toBe(false);
    expect(dialogEl()).toBeNull();
    expect(seen).not.toHaveBeenCalled();
    // With no dialog open the key reaches the page again.
    keydown(document.body, "Escape");
    expect(seen).toHaveBeenCalledWith("Escape");
    document.removeEventListener("keydown", onBubble);
  });

  it("a focus that code behind the dialog moves away comes straight back", async () => {
    const behind = h("button", { type: "button" }, "Assign");
    document.body.append(behind);
    const p = confirmDialog({ title: "Delete card?", message: "m", confirmLabel: "Delete card", danger: true });
    const cancel = dialogEl()?.querySelector(".dialog-cancel") as HTMLElement;
    const confirm = dialogEl()?.querySelector(".dialog-confirm") as HTMLElement;
    expect(document.activeElement).toBe(cancel);
    behind.focus(); // a picker that closed gives the focus to its button
    expect(document.activeElement).toBe(cancel);
    // It returns to the control of the dialog that had it last.
    confirm.focus();
    behind.focus();
    expect(document.activeElement).toBe(confirm);
    cancel.click();
    await p;
    // Once the dialog is closed the page has the focus rule to itself again.
    behind.focus();
    expect(document.activeElement).toBe(behind);
  });

  it("only the dialog on top holds the focus; the one under it takes over when the top one closes", async () => {
    const first = confirmDialog({ title: "First", message: "m", confirmLabel: "One" });
    const firstConfirm = document.activeElement as HTMLElement;
    const second = confirmDialog({ title: "Second", message: "m", confirmLabel: "Two" });
    const secondConfirm = document.activeElement as HTMLElement;
    expect(secondConfirm.textContent).toBe("Two");
    firstConfirm.focus(); // the lower dialog cannot take it
    expect(document.activeElement).toBe(secondConfirm);
    secondConfirm.click();
    await expect(second).resolves.toBe(true);
    firstConfirm.focus();
    expect(document.activeElement).toBe(firstConfirm);
    firstConfirm.click();
    await expect(first).resolves.toBe(true);
  });

  it("a dialog that rebuilds its content puts the focus on its first useful control, found by a function", async () => {
    const body = h("div", { class: "dialog-body" });
    const close = h("button", { type: "button", class: "close" }, "Close");
    body.append(h("p", {}, "Preparing…"), close);
    const dialog = openDialog("Share", body, () => body.querySelector<HTMLElement>(".copy") ?? close, () => dialog.close());
    expect(document.activeElement).toBe(close); // no Copy button yet
    // The rows arrive: everything is rebuilt, the focused button leaves the page for a moment. A
    // browser takes the focus from an element that is removed; jsdom does not, so the test does.
    close.blur();
    body.replaceChildren(h("button", { type: "button", class: "copy" }, "Copy"), h("button", { type: "button", class: "copy" }, "Copy 2"), close);
    await settle();
    expect(document.activeElement?.textContent).toBe("Copy");
    // A rebuild that keeps the focused control leaves the focus alone.
    close.focus();
    body.append(h("p", {}, "Copied."));
    await settle();
    expect(document.activeElement).toBe(close);
    dialog.close();
  });

  it("a control that is gone or outside the dialog is never the first useful control", async () => {
    const body = h("div", { class: "dialog-body" });
    const inside = h("button", { type: "button" }, "Inside");
    const outside = h("button", { type: "button" }, "Outside");
    document.body.append(outside);
    body.append(inside);
    const dialog = openDialog("t", body, outside, () => dialog.close());
    expect(document.activeElement).toBe(inside); // the first control of the dialog instead
    dialog.close();
  });

  it("closeDialogsOf cancels the dialogs opened from that drawer and no other", async () => {
    const pageQuestion = confirmDialog({ title: "Page", message: "m", confirmLabel: "Yes" });
    const panel = h("aside", { class: "card-panel" }, h("button", { type: "button" }, "Delete card"));
    document.body.append(panel);
    const cardQuestion = confirmDialog({ title: "Delete card?", message: "m", confirmLabel: "Delete card", danger: true });
    const other = h("aside", { class: "side-panel" });
    closeDialogsOf(other); // not the owner of any dialog
    expect(document.querySelectorAll(".dialog").length).toBe(2);
    closeDialogsOf(panel);
    await expect(cardQuestion).resolves.toBe(false);
    expect(document.querySelectorAll(".dialog").length).toBe(1);
    expect(dialogEl()?.querySelector("h2")?.textContent).toBe("Page");
    closeAllDialogs();
    await expect(pageQuestion).resolves.toBe(false);
  });
});

describe("confirmDialog: the words of the two ways (P3-FIX-03)", () => {
  afterEach(() => {
    closeAllDialogs();
    document.body.replaceChildren();
  });

  it("cancelLabel replaces Cancel; without it the button says Cancel", async () => {
    const p1 = confirmDialog({ title: "t", message: "m", confirmLabel: "Leave", cancelLabel: "Go back to the token", danger: true });
    const cancel = document.querySelector(".dialog .dialog-cancel") as HTMLElement;
    expect(cancel.textContent).toBe("Go back to the token");
    expect(document.activeElement).toBe(cancel); // a danger question starts on the safe way
    cancel.click();
    await expect(p1).resolves.toBe(false);

    const p2 = confirmDialog({ title: "t", message: "m", confirmLabel: "Yes" });
    const plain = document.querySelector(".dialog .dialog-cancel") as HTMLElement;
    expect(plain.textContent).toBe("Cancel");
    plain.click();
    await expect(p2).resolves.toBe(false);
  });
});
