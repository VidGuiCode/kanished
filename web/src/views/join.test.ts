import { afterEach, describe, expect, it, vi } from "vitest";
import { renderJoin } from "./join";
import type { SendResult } from "../room/session";

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function mount(onJoin: (name: string) => Promise<SendResult>, roomName = "Alpha") {
  const root = document.createElement("div");
  document.body.append(root);
  renderJoin(root, { roomName, onJoin });
  return root;
}

function submitForm(root: HTMLElement): void {
  root.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("renderJoin", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("heading with and without a room name; the one-line explainer", () => {
    const root = mount(async () => ({ ok: true, id: "e" }), "Alpha");
    expect(root.querySelector("h1")?.textContent).toBe("Join “Alpha”");
    expect(root.querySelector(".join-brand + p")?.textContent).toBe("Kanished is a shared board for one project. You need no account.");
    expect(root.querySelector(".hint")?.textContent).toContain("Your name is shown to everyone in this room.");
    const bare = mount(async () => ({ ok: true, id: "e" }), "");
    expect(bare.querySelector("h1")?.textContent).toBe("Join this room");
  });

  it("has a label wired to the input", () => {
    const root = mount(async () => ({ ok: true, id: "e" }));
    expect(root.querySelector('label[for="join-name"]')?.textContent).toBe("Your name");
    expect(root.querySelector("#join-name")?.getAttribute("aria-describedby")).toBe("join-name-error");
  });

  it("empty and spaces-only → 'Enter your name.', onJoin not called", async () => {
    const onJoin = vi.fn(async () => ({ ok: true, id: "e" } as SendResult));
    const root = mount(onJoin);
    const input = root.querySelector<HTMLInputElement>("#join-name")!;
    input.value = "";
    submitForm(root);
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Enter your name.");
    for (const nothingToSee of ["   ", "\u200b"]) {
      input.value = nothingToSee;
      input.dispatchEvent(new Event("input"));
      submitForm(root);
      await flush();
      expect(root.querySelector(".field-error")?.textContent).toBe("Enter your name.");
    }
    expect(onJoin).not.toHaveBeenCalled();
  });

  it("41 code points (with an emoji) → 'Use at most 40 characters.'; exactly 40 is accepted", async () => {
    const onJoin = vi.fn(async () => ({ ok: true, id: "e" } as SendResult));
    const root = mount(onJoin);
    const input = root.querySelector<HTMLInputElement>("#join-name")!;
    input.value = "🚀" + "a".repeat(40); // 41 code points
    submitForm(root);
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Use at most 40 characters.");
    expect(onJoin).not.toHaveBeenCalled();
    input.value = "🚀" + "a".repeat(39); // 40 code points
    submitForm(root);
    await flush();
    expect(onJoin).toHaveBeenCalledTimes(1);
  });

  it("the name is ASCII-trimmed before onJoin; while pending the button is disabled with 'Joining…'", async () => {
    let release: (() => void) | null = null;
    const onJoin = vi.fn(async (name: string) => {
      expect(name).toBe("Bo Ana");
      await new Promise<void>((res) => {
        release = res;
      });
      return { ok: true, id: "e" } as SendResult;
    });
    const root = mount(onJoin);
    const input = root.querySelector<HTMLInputElement>("#join-name")!;
    const button = root.querySelector('button[type="submit"]') as HTMLButtonElement;
    input.value = "  Bo Ana  ";
    submitForm(root);
    await flush();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Joining…");
    (release as (() => void) | null)?.();
    await flush();
    expect(onJoin).toHaveBeenCalledTimes(1);
  });

  it("a refusal shows the message, re-enables the button and keeps the typed name", async () => {
    const onJoin = vi.fn(async () => ({ ok: false, code: "offline", message: "Cannot reach the server." } as SendResult));
    const root = mount(onJoin);
    const input = root.querySelector<HTMLInputElement>("#join-name")!;
    const button = root.querySelector('button[type="submit"]') as HTMLButtonElement;
    input.value = "Bo";
    submitForm(root);
    await flush();
    expect(root.querySelector(".field-error")?.textContent).toBe("Cannot reach the server.");
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Join");
    expect(input.value).toBe("Bo");
    expect(root.querySelector("form")).not.toBeNull(); // the screen stays
  });

  it("a rejected onJoin re-enables the button instead of leaving 'Joining…' for ever (P2-REVIEW)", async () => {
    const onJoin = vi.fn(async () => {
      throw new Error("boom");
    });
    const root = mount(onJoin);
    const input = root.querySelector<HTMLInputElement>("#join-name")!;
    const button = root.querySelector('button[type="submit"]') as HTMLButtonElement;
    input.value = "Bo";
    submitForm(root);
    await flush();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Join");
    expect(input.value).toBe("Bo");
    expect(root.querySelector(".field-error")?.textContent).toBe("Cannot reach the server. Check your connection.");
  });

  it("an initial name fills the input", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderJoin(root, { roomName: "Alpha", initialName: "Ana", onJoin: async () => ({ ok: true, id: "e" }) });
    expect(root.querySelector<HTMLInputElement>("#join-name")?.value).toBe("Ana");
  });
});
