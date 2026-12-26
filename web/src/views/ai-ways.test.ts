import { afterEach, describe, expect, it } from "vitest";
import { waitUntil } from "../testutil/wait";
import { h } from "../ui/dom";
import { PRIVATE_TEXT, PROGRAM_NOTE, renderAiWays, TOKEN_TEXT, WAY_PRIVATE, WAY_SIGN_IN, WAY_TOKEN, WAYS_OWNER_ONLY, WAYS_QUESTION } from "./ai-ways";
import type { AiWays } from "./ai-ways";

const need = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (el === null) throw new Error(`missing ${sel}`);
  return el;
};
const texts = (sel: string): string[] => Array.from(document.querySelectorAll(sel)).map((e) => e.textContent ?? "");
const ways = (): [string, boolean][] =>
  Array.from(document.querySelectorAll<HTMLDetailsElement>(".ai-ways > details")).map((d) => [d.querySelector("summary")?.textContent ?? "", d.open]);
const choose = (kind: string): void => need(`input[value="${kind}"]`).click();

function mount(mayConnect = true): AiWays {
  const view = renderAiWays("t", mayConnect, h("div", "local"), h("button", "connect"));
  document.body.replaceChildren(view.el);
  return view;
}

afterEach(() => document.body.replaceChildren());

describe("the question which AI app to connect (P3-FIX-10)", () => {
  it("asks first, chooses nothing, and shows only the ways of the answer, the simplest one first and open", async () => {
    const view = mount();
    expect(need("legend").textContent).toBe(WAYS_QUESTION);
    expect(texts(".token-option")).toEqual(["claude.ai, ChatGPT or another web app", "Claude Code", "Codex", "Another program"]);
    expect([view.kind(), ways()]).toEqual(["web", []]);
    choose("web");
    expect([view.kind(), ways()]).toEqual(["web", [[WAY_SIGN_IN, true]]]);
    expect(need(".token-snippet-text").textContent).toBe(`${location.origin}/mcp`);
    await waitUntil(() => document.querySelector("[aria-live]")?.textContent === "The steps are below.", "the words for a screen reader");
    for (const kind of ["code", "codex", "other"] as const) {
      choose(kind);
      expect([view.kind(), ways()]).toEqual([kind, [[WAY_SIGN_IN, true], [WAY_PRIVATE, false], [WAY_TOKEN, false]]]);
    }
  });

  it("says beside each way what it means for the board", () => {
    mount();
    choose("codex");
    expect(texts(".ai-ways > details:nth-child(2) p")).toEqual([PRIVATE_TEXT, PROGRAM_NOTE]);
    expect(need(".ai-ways > details:nth-child(2)").contains(need(".local"))).toBe(true);
    // The words are the link, and the README has this heading: GitHub makes the address from it.
    const program = need<HTMLAnchorElement>(".ai-ways > details:nth-child(2) a");
    expect([program.textContent, program.href, program.target, program.rel]).toEqual([PROGRAM_NOTE, "https://github.com/VidGuiCode/kanished#the-kanished-program", "_blank", "noopener noreferrer"]);
    expect(texts(".ai-ways > details:nth-child(3) p")).toEqual([TOKEN_TEXT]);
    expect(need(".ai-ways > details:nth-child(3)").contains(need(".connect"))).toBe(true);
    expect(TOKEN_TEXT).toContain("The server can read these boards");
    expect(PRIVATE_TEXT).toContain("this board alone");
  });

  it("what was typed for one way is there when the person comes back to it", () => {
    mount();
    const local = document.createElement("input");
    choose("code");
    need(".local").append(local);
    local.value = "Laptop";
    choose("web");
    expect(local.isConnected).toBe(false);
    choose("codex");
    expect(need<HTMLInputElement>(".local input").value).toBe("Laptop");
  });

  it("without a board of their own a person has only the private way, open", () => {
    mount(false);
    expect(texts(".token-option")).toEqual(["Claude Code", "Codex", "Another program"]);
    expect(need(".ai-start-note").textContent).toBe(WAYS_OWNER_ONLY);
    choose("code");
    expect(ways()).toEqual([[WAY_PRIVATE, true]]);
    expect(document.querySelector(".connect")).toBeNull();
  });

  it("lock keeps the answer while a token is on screen", () => {
    const view = mount();
    choose("code");
    view.lock(true);
    expect(need<HTMLFieldSetElement>("fieldset").disabled).toBe(true);
    view.lock(false);
    choose("codex");
    expect(view.kind()).toBe("codex");
  });
});
