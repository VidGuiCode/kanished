// The question at the top of the API tokens page (P3-FIX-10): which AI app does the person want to connect? Then
// only the steps for that one follow, the simplest way first. Nothing is chosen in advance. A way through which the
// server can read the board stands only under the sentence that says so (AI_TRADE_OFF, views/ai-access.ts), and
// the private way, the bridge, says beside it what is different there.
import { announce } from "../ui/announce";
import { h } from "../ui/dom";
import { signInSnippet } from "./snippets";
import type { AiKind } from "./snippets";
import { fold, snippetParts } from "./token-once";

const KINDS: readonly [AiKind, string][] = [
  ["web", "claude.ai, ChatGPT or another web app"],
  ["code", "Claude Code"],
  ["codex", "Codex"],
  ["other", "Another program"],
];

export const WAYS_QUESTION = "Which AI app do you want to connect?";
export const WAY_SIGN_IN = "Sign in, without a token";
export const WAY_PRIVATE = "Private: the server never reads the board";
export const WAY_TOKEN = "With a token";
export const PRIVATE_TEXT = "A small program on your computer, the bridge, opens this board alone for the AI app. The key stays on your computer.";
// The README has the downloads, the Docker line and how to build it (FR-MCP-08).
export const PROGRAM_NOTE = "Download it first: see “The kanished program” in the README.";
const README = "https://github.com/VidGuiCode/kanished#the-kanished-program";
export const TOKEN_TEXT = "You choose the boards here and give the app one token. The server can read these boards while the app works.";
export const WAYS_OWNER_ONLY = "Only the owner of this board can connect claude.ai, ChatGPT and other web apps.";

// radioLabel puts one of several choices beside its words.
export const radioLabel = (input: HTMLInputElement, text: string): HTMLElement =>
  h("label", "token-option", input, h("span", "token-option-name", text));

export interface AiWays {
  el: HTMLElement;
  kind(): AiKind; // "web" before the question is answered
  lock(on: boolean): void; // a token is on screen or being made: its steps stay
}

// renderAiWays builds the question and the steps. mayConnect: the person owns a board that a web AI app may get;
// without one only the private way is there. local makes a token for the bridge, connect one for a web AI app.
export function renderAiWays(id: string, mayConnect: boolean, local: HTMLElement, connect: HTMLElement): AiWays {
  let kind: AiKind = "web";
  const steps = h("div");
  const show = (next: AiKind): void => {
    kind = next;
    const isProgram = next !== "web";
    steps.replaceChildren(h(
      "div",
      "ai-ways",
      mayConnect && fold(WAY_SIGN_IN, true, ...snippetParts(signInSnippet(next, location.origin)).parts),
      isProgram && fold(WAY_PRIVATE, !mayConnect, h("p", {}, PRIVATE_TEXT), h("p", "hint", h("a", { href: README, target: "_blank", rel: "noopener noreferrer" }, PROGRAM_NOTE)), local),
      isProgram && mayConnect && fold(WAY_TOKEN, false, h("p", {}, TOKEN_TEXT), connect),
    ));
    announce("The steps are below.");
  };
  const question = h(
    "fieldset",
    "token-choice",
    h("legend", "field-label", WAYS_QUESTION),
    ...KINDS.filter(([value]) => mayConnect || value !== "web").map(([value, name]) =>
      radioLabel(h("input", { type: "radio", name: `${id}-kind`, value, on: { change: () => show(value) } }), name)),
  );
  return {
    el: h("div", "ai-home", question, !mayConnect && h("p", "hint ai-start-note", WAYS_OWNER_ONLY), steps),
    kind: () => kind,
    lock: (on) => {
      question.disabled = on;
    },
  };
}
