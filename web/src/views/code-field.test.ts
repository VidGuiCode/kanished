import { afterEach, describe, expect, it, vi } from "vitest";
import { waitUntil } from "../testutil/wait";
import { announce } from "../ui/announce";
import { codeGroups, renderCodeField } from "./code-field";
import { isPersonalCode, readTyped } from "./code-text";

// The code of PROTOCOL.md §9.3 for 16 zero bytes would hide a wrong order: these are 28 different places.
const CHARS = "7K3M9QTXABCD00115678WXYZ12FG";
const CODE = "7K3M-9QTX-ABCD-0011-5678-WXYZ-12FG";
const full = { kind: "full", chars: CHARS };
const length = (n: number): string => `A code has 28 characters. This one has ${n}.`;

describe("readTyped (P3-21)", () => {
  it.each([
    ["as it is shown", CODE],
    ["without dashes", CHARS],
    ["in lower case, with O, I and L", "7k3m-9qtx-abcd-oOiL-5678-wxyz-l2fg"],
    ["with spaces and line breaks", " 7K3M 9QTX\r\nABCD 0011\n5678\tWXYZ 12FG "],
    ["with no-break spaces and characters that nobody sees", "\u200e7K3M\u00a09QTX\u200bABCD\ufeff0011\u00ad5678\u202fWXYZ\u206012FG"],
    ["with other kinds of dashes", "7K3M\u20109QTX\u2011ABCD\u20130011\u20145678\u2212WXYZ\uff0d12FG"],
    ["the link of this server", `${location.origin}/my-boards#c=${CHARS}`],
    ["that link without its scheme, with a query and dashes", `${location.host}/my-boards/?x=1#c=${CODE}`],
    ["that link in capitals", `HTTP://${location.host.toUpperCase()}/MY-BOARDS#c=${CHARS}`],
  ])("reads a code %s", (_, text) => {
    expect(readTyped(text)).toEqual(full);
  });

  it.each([
    ["", "empty", "Enter your code first."],
    [" - \n", "empty", "Enter your code first."],
    [CODE.slice(0, -1), "part", length(27)],
    ["7", "part", length(1)],
    [`${CODE}7`, "bad", length(29)],
    ["7K3U", "bad", "A code never contains “U”."],
    ["7k3u", "bad", "A code never contains “U”."],
    ["7K3ü", "bad", "A code never contains “ü”."],
    ["7K3u\u0308", "bad", "A code never contains “ü”."],
    ["7K3\u0131", "bad", "A code never contains “\u0131”."], // toUpperCase makes I of it
    ["7K3😀", "bad", "A code never contains “😀”."],
    [`https://other.example.com:8443/my-boards#c=${CHARS}`, "bad", "This code belongs to other.example.com:8443. Open it there."],
    [`${location.origin}/my-boards`, "bad", "This link is incomplete. Enter the code itself."],
    [`${location.origin}/my-boards%23c=${CHARS}`, "bad", "This link is incomplete. Enter the code itself."],
    [`${location.origin}/r/AAAAAAAAAAAAAAAAAAAAAA#k=x&s=y`, "bad", "This is the link of one board, not your personal code."],
    ["https://other.example.com/r/AAAAAAAAAAAAAAAAAAAAAA", "bad", "This is the link of one board, not your personal code."],
  ])("%j is %s", (text, kind, message) => {
    expect(readTyped(text)).toEqual({ kind, message });
  });
});

describe("isPersonalCode (P3-21)", () => {
  it("is true only for a whole code with the right check bits", async () => {
    const { formatCode, newCode } = await import("../crypto/code");
    const code = await formatCode(newCode());
    expect(await isPersonalCode(code)).toBe(true);
    expect(await isPersonalCode(code.toLowerCase().replaceAll("-", " "))).toBe(true);
    const last = code.at(-1) === "0" ? "1" : "0";
    expect(await isPersonalCode(code.slice(0, -1) + last)).toBe(false);
    expect(await isPersonalCode(code.slice(0, -1))).toBe(false);
    expect(await isPersonalCode("correct horse battery staple")).toBe(false);
  });
});

describe("codeGroups (P3-21)", () => {
  it("has a line break only after a dash, and the exact code as its text", () => {
    const p = document.createElement("p");
    p.append(...codeGroups(CODE));
    expect(p.textContent).toBe(CODE);
    expect([...p.children].map((el) => el.tagName).join(" ")).toBe("SPAN WBR SPAN WBR SPAN WBR SPAN WBR SPAN WBR SPAN WBR SPAN");
    expect(codeGroups("")).toEqual([]);
    p.replaceChildren(...codeGroups("7K3M9"));
    expect(p.textContent).toBe("7K3M-9");
  });
});

describe("renderCodeField (P3-21)", () => {
  const PREVIEW = ".code-preview:not(.code-hint)";
  afterEach(() => document.body.replaceChildren());

  const type = (input: HTMLInputElement, text: string): void => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const text = (el: HTMLElement, selector: string): string => el.querySelector(selector)?.textContent ?? "missing";

  it("was a password field before its text shows, and is labelled and described", () => {
    const set = vi.spyOn(HTMLInputElement.prototype, "setAttribute");
    const { el, input } = renderCodeField();
    expect(set.mock.calls).toContainEqual(["type", "password"]);
    set.mockRestore();
    document.body.append(el);
    expect([input.type, input.autocomplete, input.getAttribute("autocapitalize"), input.getAttribute("spellcheck")]).toEqual([
      "text", "current-password", "characters", "false",
    ]);
    expect(input.getAttribute("enterkeyhint")).toBe("go");
    expect([input.hasAttribute("maxlength"), input.hasAttribute("name")]).toEqual([false, false]);
    expect(el.querySelector("label")?.getAttribute("for")).toBe(input.id);
    for (const id of (input.getAttribute("aria-describedby") ?? "").split(" ")) expect(document.getElementById(id)).not.toBeNull();
    expect(el.querySelector(PREVIEW)?.getAttribute("aria-hidden")).toBe("true");
    expect(el.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
    const other = renderCodeField();
    expect(other.input.id).not.toBe(input.id);
  });

  it("shows the code as it is read and how far it is, and never changes what was typed", () => {
    const { el, input, read } = renderCodeField();
    expect([text(el, PREVIEW), text(el, ".code-count"), read().kind]).toEqual(["", "0 of 28 characters", "empty"]);
    type(input, "7k3m 9qtx-oil");
    expect([text(el, PREVIEW), text(el, ".code-count"), read().kind]).toEqual(["7K3M-9QTX-011", "11 of 28 characters", "part"]);
    expect(input.value).toBe("7k3m 9qtx-oil");
    type(input, "7k3ü");
    expect([text(el, PREVIEW), text(el, ".code-count")]).toEqual(["7K3ü", "4 of 28 characters"]);
    type(input, `${location.origin}/my-boards#c=${CHARS}`);
    expect([text(el, PREVIEW), text(el, ".code-count"), read()]).toEqual([CODE, "28 of 28 characters", full]);
    type(input, "https://other.example.com/my-boards#c=7K3M");
    expect([text(el, PREVIEW), text(el, ".code-count")]).toEqual(["", ""]);
    type(input, CHARS.repeat(50)); // a long text does not fill the page
    expect([text(el, PREVIEW).replaceAll("-", "").length, text(el, ".code-count")]).toEqual([32, "1400 of 28 characters"]);
  });

  it("says in the place of the code how it may be typed, until something is", () => {
    const { el, input } = renderCodeField();
    const shown = (): string[] => [...el.querySelectorAll<HTMLElement>(".code-preview")].filter((p) => !p.hidden).map((p) => p.textContent ?? "");
    expect(shown()).toEqual(["Capitals, spaces and dashes do not matter."]);
    type(input, "7k");
    expect(shown()).toEqual(["7K"]);
    type(input, "");
    expect(shown()).toEqual(["Capitals, spaces and dashes do not matter."]);
  });

  it("says at 28 characters whether the code can be right, without a request", async () => {
    const { formatCode, newCode } = await import("../crypto/code");
    const fetch = vi.spyOn(globalThis, "fetch");
    const code = await formatCode(newCode());
    const wrong = code.slice(0, -1) + (code.at(-1) === "0" ? "1" : "0");
    const { el, input } = renderCodeField();
    const count = (): string => text(el, ".code-count");
    type(input, code.toLowerCase());
    await waitUntil(() => count() === "28 of 28 characters. It looks right.", "right");
    expect(el.querySelector(".is-right")).not.toBeNull();
    type(input, wrong);
    await waitUntil(() => count() === "28 of 28 characters. At least one is wrong.", "wrong");
    expect([el.querySelector(".is-right"), el.querySelector(".is-wrong") !== null]).toEqual([null, true]);
    type(input, code.replace(/^./, "U"));
    await waitUntil(() => count() === "28 of 28 characters. At least one is wrong.", "no code has a U");
    // An answer about a text that is not there any more says nothing.
    type(input, code);
    type(input, code.slice(0, -1));
    await new Promise((r) => setTimeout(r, 20));
    expect([count(), el.querySelector(".is-right, .is-wrong")]).toEqual(["27 of 28 characters", null]);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  it("speaks that result, and nothing before the last character", async () => {
    const { formatCode, newCode } = await import("../crypto/code");
    const code = await formatCode(newCode());
    const { input } = renderCodeField();
    const spoken = (): string => document.querySelector("[aria-live=polite]")?.textContent ?? "";
    announce("before");
    await waitUntil(() => spoken() === "before", "the live region");
    type(input, code.slice(0, -1));
    await new Promise((r) => setTimeout(r, 40));
    expect(spoken()).toBe("before");
    type(input, code);
    await waitUntil(() => spoken() === "28 of 28 characters. It looks right.", "the result");
  });

  it("an error takes the result away, so that two lines never say two things about one code", async () => {
    const { formatCode, newCode } = await import("../crypto/code");
    const code = await formatCode(newCode());
    const { el, input, error } = renderCodeField();
    const result = (): unknown[] => [text(el, ".code-count"), el.querySelector(".is-right, .is-wrong")];
    type(input, code);
    await waitUntil(() => el.querySelector(".is-right") !== null, "the result");
    error.show("No list.");
    expect(result()).toEqual(["28 of 28 characters", null]);
    type(input, code); // the error comes before the result
    error.show("No list.");
    await new Promise((r) => setTimeout(r, 40));
    expect(result()).toEqual(["28 of 28 characters", null]);
  });

  it("an error stands under the field until the person types again, and the input stays", () => {
    const { el, input, error } = renderCodeField();
    type(input, "7K3M");
    error.show("Text.");
    expect([text(el, ".field-error"), input.getAttribute("aria-invalid"), input.value]).toEqual(["Text.", "true", "7K3M"]);
    type(input, "7K3M9");
    expect([text(el, ".field-error"), input.hasAttribute("aria-invalid")]).toEqual(["", false]);
    error.show("Text.");
    error.clear();
    expect([text(el, ".field-error"), input.hasAttribute("aria-invalid")]).toEqual(["", false]);
  });
});
