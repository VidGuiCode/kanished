// Member avatars (P2-08): a small initials badge, no images (no third-party requests, no per-member
// colour). Pure string work for initials; the DOM piece uses the same ui/dom helper as everywhere.
import { h } from "./dom";

// initials returns the badge text of a name: the first code point of the first two words,
// uppercased ("Ana Lima" → "AL", "bo" → "B"); "?" when the name has none. Brackets, quotes and other
// ASCII punctuation in front of a word are skipped ("Ana (Berlin)" → "AB").
export function initials(name: string): string {
  const letters = name
    .split(" ")
    .map((word) => [...word.replace(/^[!-/:-@[-`{-~]+/, "")][0])
    .filter((letter) => letter !== undefined);
  return letters.slice(0, 2).join("").toUpperCase() || "?";
}

// isAgentId says whether a member id belongs to an agent: the shared "ai" member or the member of
// one API token ("tok_…", PROTOCOL.md §1). The id alone decides, so an agent that is no longer in
// the member list keeps its shape.
function isAgentId(memberId: string): boolean {
  return memberId === "ai" || memberId.startsWith("tok_");
}

// renderAvatar renders an avatar badge with the given label in the title. The ai member always
// shows "AI". An agent has the class is-agent, which gives it a square shape (P2-FIX-38); a
// person has a circle. The text itself is aria-hidden: the neighbouring name carries the meaning.
export function renderAvatar(label: string, memberId: string): HTMLElement {
  const text = memberId === "ai" ? "AI" : initials(label);
  const cls = isAgentId(memberId) ? "avatar is-agent" : "avatar";
  return h("span", { class: cls, title: label, "aria-hidden": "true" }, text);
}
