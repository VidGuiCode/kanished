// The card's history section (P2-15, FR-CARD-07): plain sentences, newest first, from the
// board state and the session's event details (P2-FIX-25). The relative times refresh through
// the panel's own 60 s re-render (P2-FIX-04a); the "Show all" depth survives those re-renders
// (it is kept per open card).
import { h, clear } from "../../ui/dom";
import { formatDateTime, formatRelative, isoDateTime } from "../../ui/time";
import { cardHistory } from "../../model/activity";
import type { ActivityLine } from "../../model/activity";
import type { CardSectionContext } from "./context";
import { renderSection } from "./context";

const MAX_SHOWN = 20;

// The card whose history is expanded ("Show all" clicked); the panel re-renders often, so this
// survives. A different card in the panel starts collapsed.
let expandedCard: string | null = null;

// renderHistorySection renders the History section of the card panel. now is the clock of the
// relative times; the panel passes its own and refreshes it every 60 s.
export function renderHistorySection(ctx: CardSectionContext, now: () => number): HTMLElement {
  const box = h("div", { class: "history-box" }); // refilled without touching the heading
  const render = (): void => {
    clear(box);
    box.append(...buildContent(ctx, now, render));
  };
  render();
  return renderSection("History", box);
}

// buildContent returns the list, the Show-all button and the muted note; render is re-run by the
// Show-all click so the section expands without touching the rest of the panel.
function buildContent(
  ctx: CardSectionContext,
  now: () => number,
  render: () => void,
): Node[] {
  const lines = cardHistory(ctx.state, ctx.cardId, (seq) => ctx.session.entryDetail(seq), ctx.session.isRevoked);
  const expanded = expandedCard === ctx.cardId;
  const shown = expanded ? lines : lines.slice(0, MAX_SHOWN);
  const out: Node[] = [];
  if (lines.length === 0) {
    out.push(h("p", { class: "hint" }, "No history yet."));
    out.push(h("p", { class: "history-note" }, "Only the last 100 changes of a card are kept."));
    return out;
  }
  const list = h("ol", { class: "history-list", tabindex: "-1", "data-focus-key": `history:list:${ctx.cardId}` });
  for (const line of shown) list.append(renderLine(line, now()));
  out.push(list);
  if (lines.length > shown.length) {
    const btn = h(
      "button",
      { type: "button", class: "history-more muted-button", "data-focus-key": "history:more" },
      `Show all (${lines.length})`,
    );
    btn.addEventListener("click", () => {
      expandedCard = ctx.cardId;
      render();
      // The button is gone once every line is shown: the list itself takes the focus (P2-REVIEW).
      document.querySelector<HTMLElement>(`[data-focus-key="history:list:${ctx.cardId}"]`)?.focus();
    });
    out.push(btn);
  }
  out.push(h("p", { class: "history-note" }, "Only the last 100 changes of a card are kept."));
  return out;
}

// renderLine is one history line: the actor in strong, the phrase, " · ", the relative time
// (title = the absolute one) and the via note in muted text.
function renderLine(line: ActivityLine, now: number): HTMLElement {
  const li = h("li", { class: "history-line" });
  li.append(h("strong", {}, line.who), ` ${line.text}`, h("span", { class: "line-sep" }, " · "), renderWhen("history", line, now));
  return li;
}

// renderWhen is the end of a history or activity line: the relative time (title = the absolute
// one) and the via note. The two are one piece that never breaks in the middle (P2-FIX-36): "4 min
// ago via owner link" moves to the next line as a whole. kind is the class prefix of the list.
export function renderWhen(kind: "history" | "activity", line: ActivityLine, now: number): HTMLElement {
  const when = h(
    "span",
    { class: `${kind}-when line-when` },
    h("time", { class: `${kind}-time`, datetime: isoDateTime(line.at), title: formatDateTime(line.at) }, formatRelative(line.at, now)),
  );
  if (line.via !== "") when.append(h("span", { class: `${kind}-via` }, ` ${line.via}`));
  return when;
}
