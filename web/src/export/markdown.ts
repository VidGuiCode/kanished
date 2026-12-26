// The Markdown export of a board: a file for people. Titles and names stay on one line, and text of a
// person never hides what stands after it: HTML is shown as text, as in the app, and a code block ends with
// its text.
import { roomTitle } from "../device/rooms";
import { archivedCards, memberLabel, type RevokedLookup } from "../model/derived";
import { sortedLabels } from "../model/labels";
import { columnOf, getOwn } from "../model/records";
import { T_CARD_CREATED, type BoardState, type HistoryEntry } from "../model/types";
import { capital, countWords } from "../ui/text";
import { isoDateTime } from "../ui/time";

export interface MarkdownOptions {
  exportedAt: number;
  includeArchived: boolean;
  revoked?: RevokedLookup; // the session's isRevoked: marks the names of revoked agents
}

// fmtTime renders ms as "2026-11-27 14:05 UTC", the same on every device.
export function fmtTime(ms: number): string {
  return isoDateTime(ms).replace("T", " ").replace(/:[^:]*$/, " UTC");
}

// noTags puts a backslash before the "<" of an HTML tag, but not in inline code. Only code that every reader
// of Markdown sees as such counts: `…` on one line, without "|", which splits a table even there. A line with
// any other backtick, or with a link or an address that could hold one, keeps none: each gets a backslash.
function noTags(line: string): string {
  const isOdd = line
    .replace(/`[^`|]+`|\\`|\]\((?![^\s()<`\\]*\))|\]\[(?![^\]`\\]*\])|(:\/\/|www\.)[^\s<`]*`?/gi,
      (m) => (m[0] !== "`" && /`|\][[(]/.test(m) ? "`" : ""))
    .includes("`");
  const escape = (m: string): string => (m.length < 2 ? `\\${m}` : m);
  return (isOdd ? line.replace(/\\.|`/gs, escape) : line).replace(/\\.|`[^`]+`|<(?!https?:)(?=[a-z/!?])/gis, escape);
}

// oneLine puts a title or a name on one line. At the start of a list entry it opens no code block.
export function oneLine(text: string): string {
  return noTags(text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replaceAll("~~~", "\\~~~"));
}

// block is a description or a comment: Markdown of a person without HTML. When a code block stays open, or
// has a fence that readers of Markdown do not all see alike (behind spaces, in a list or a quotation, with a
// "|" as in the head of a table), the whole text becomes a quotation, which ends all that it holds.
function block(text: string): string {
  const clean = /<[a-z/!?]/i.test(text) ? noTags : (line: string) => line;
  let fence = ""; // of the open code block
  let isLoose = false;
  const lines = text.split(/\r\n?|\n/).map((line) => {
    const [, lead = "", mark = "", rest = ""] = /^([\s>*+\-\d.)]*)(`{3,}(?!.*`)|~{3,})(.*)/s.exec(line) ?? [];
    if (fence !== "" && (!mark.startsWith(fence) || /[^ \t]/.test(rest))) return line;
    if (mark === "") return clean(line);
    isLoose ||= lead !== "" || rest.includes("|");
    fence = fence === "" && !isLoose ? mark : "";
    return fence === "" ? lead + mark + clean(rest) : line;
  });
  return (fence === "" && !isLoose ? lines : lines.map((line) => `> ${line}`)).join("\n");
}

// boardToMarkdown returns the board as a Markdown document that ends with one line break.
export function boardToMarkdown(state: BoardState, { exportedAt, includeArchived, revoked }: MarkdownOptions): string {
  // The blocks of the document. An empty one is left out.
  const out: (string | false)[] = [
    `# ${oneLine(roomTitle(state.name))}`,
    `Exported from Kanished on ${fmtTime(exportedAt)}. Board state up to change #${state.lastSeq}.`,
  ];
  const who = (id: string): string => oneLine(memberLabel(state, id, revoked));
  // section adds a heading with its list, or nothing when there is nothing to list.
  const section = (heading: string, items: string[]): void => {
    if (items.length > 0) out.push(heading, items.map((item) => `- ${item}`).join("\n"));
  };
  const event = (e: HistoryEntry): string => `${e.type} by ${who(e.by)} on ${fmtTime(e.at)}`;

  const addCard = (id: string): void => {
    const card = getOwn(state.cards, id);
    if (card === undefined) return;
    const { priority, startDate, dueDate, history } = card;
    const facts: [name: string, value: string | null][] = [
      ["Id", id],
      ["Column", card.archived ? oneLine(columnOf(state, card.columnId)?.title ?? "(deleted)") : ""],
      ["Priority", priority === "none" ? "" : capital(priority)],
      ["Start", startDate],
      ["Due", dueDate],
      ["Assignees", card.assignees.map(who).join(", ")],
      ["Labels", card.labels.map((l) => oneLine(getOwn(state.labels, l)?.name ?? l)).join(", ")],
      ["Blocked by", card.blockedBy.map((b) => `${oneLine(getOwn(state.cards, b)?.title ?? "(deleted)")} (${b})`).join(", ")],
    ];
    section(`### ${oneLine(card.title)}`, [
      ...facts.filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`),
      `Created by ${who(card.createdBy)} on ${fmtTime(card.createdAt)}`,
    ]);
    out.push(block(card.description));
    section("#### Checklist", card.checklist.map((it) => `[${it.done ? "x" : " "}] ${oneLine(it.text)}`));
    section("#### Links", card.links.map(({ title, url }) =>
      (title && `${oneLine(title)} — `) + url.replace(/[<\s\p{Cc}]/gu, encodeURIComponent)));
    // A code block or a quotation starts on its own line, or its first line would be plain text.
    section("#### Comments", card.comments.map((c) => {
      const text = block(c.text);
      return `${who(c.by)}, ${fmtTime(c.at)}${c.edited ? " (edited)" : ""}:${/^(>|```|~~~)/.test(text) ? "\n" : " "}${text}`.replaceAll("\n", "\n  ");
    }));
    const [first] = history;
    const last = history.at(-1);
    if (first === undefined || last === undefined) return;
    // The board keeps the newest 100 entries of a card.
    const some = first.type === T_CARD_CREATED ? "" : "Last ";
    out.push("#### History", `${some}${countWords(history.length, "change")}. First: ${event(first)}. Last: ${event(last)}.`);
  };

  section("## Members", Object.entries(state.members).map(([id, { kind }]) => `${who(id)} (${kind === "human" ? "person" : kind})`));
  section("## Labels", sortedLabels(state).map(({ name, color }) => `${oneLine(name)} (${color})`));
  for (const { title, done, limit, cards } of state.columns) {
    out.push(
      `## ${oneLine(title)}`,
      [done && "Done column.", limit !== null && `Card limit: ${limit}.`].filter(Boolean).join(" "),
      cards.length === 0 && "No cards.",
    );
    cards.forEach(addCard);
  }
  const archived = includeArchived ? archivedCards(state) : [];
  out.push(archived.length > 0 && "## Archived cards");
  archived.forEach(addCard);
  return `${out.filter(Boolean).join("\n\n")}\n`;
}
