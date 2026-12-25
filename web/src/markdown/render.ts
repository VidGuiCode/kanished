// Safe Markdown renderer — DOM only, no HTML parsing, no dependencies (D-004).
//
// Supported subset: paragraphs with line breaks (br), ATX headings h1–h3, fenced code blocks
// (``` or ~~~), blockquotes (depth ≤ 5), bullet/ordered lists (no nesting, 2-space continuations),
// horizontal rules, and inline: backslash escapes, code spans, autolinks <https://…>, links
// [label](url), bare URLs, emphasis *…* **…** ***…*** (depth ≤ 10), links with http/https/mailto
// schemes only. Autolinks are not parsed inside a link label, so a label never holds a second link.
//
// Safety rules (PRD §7, FR-CARD-01): the output may only contain the elements
// p h1 h2 h3 strong em code pre ul ol li blockquote a hr br; on `a` only href, rel="noopener
// noreferrer nofollow" and target="_blank"; on `ol` only start. Every text goes in as
// a text node — nothing is ever parsed as HTML. Entities stay literal text.
// The vectors in testdata/vectors/markdown.json are the spec; render.test.ts applies all of them.

import { findRun, inWord, isPunct, isWs, runLength } from "../model/runs";
import { h, type Child } from "../ui/dom";

const MAX_QUOTE_DEPTH = 5;
const MAX_EMPH_DEPTH = 10;

// Tag is an allowed output element; anything else is never created.
type Tag = "p" | "h1" | "h2" | "h3" | "strong" | "em" | "code" | "pre" | "ul" | "ol" | "li" | "blockquote" | "a" | "hr" | "br";
const el = (tag: Tag, ...children: Child[]): HTMLElement => h(tag, null, ...children);

// makeLink builds the only element that carries attributes: an <a> with exactly href, rel and
// target, and a validated http/https/mailto href.
const makeLink = (href: string, text?: string): HTMLElement => h("a", { href, rel: "noopener noreferrer nofollow", target: "_blank" }, text);

// safeUrl returns the normalised href for an allowed url, or null. The scheme before the first
// ':' must be http/https/mailto (case-insensitive) and new URL must agree on the protocol — the
// URL parser strips tabs and newlines, so "java\tscript:" is caught by the protocol check.
function safeUrl(url: string): string | null {
  const allowed = /^(https?|mailto):/;
  if (!allowed.test(url.toLowerCase())) return null;
  try {
    const u = new URL(url);
    return allowed.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

// prepare normalises line endings and expands tabs (spec rule 2).
function prepare(src: string): string {
  return src.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

const fenceRe = /^ {0,3}(`{3,}|~{3,})/;
const hrRe = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const headingStartRe = /^ {0,3}(#{1,3}) /;
const quoteRe = /^ {0,3}> ?(.*)$/;
// (?! ) makes " +" take the whole run of spaces. Without it, a line that "." cannot match to the end
// (U+2028) makes the regex try every way to share the run between " +" and "(.*)".
const bulletRe = /^ {0,3}[-*+] +(?! )(.*)$/;
const orderedRe = /^ {0,3}(\d{1,9})[.)] +(?! )(.*)$/;

// before returns where the run of c that ends at end begins, not before start.
function before(line: string, start: number, end: number, c: string): number {
  while (end > start && line[end - 1] === c) end--;
  return end;
}

// parseHeading reads an ATX heading line: up to 3 spaces, 1 to 3 '#', a space, the content, and an
// optional closing run of '#' behind a space, which is dropped with the spaces around it. It scans
// from the ends instead of using one regex for the whole line: the content, the spaces before the
// closing run and the spaces after it can all match the same run of spaces, and a regex tries every
// way to share it out. null means the line is no heading.
function parseHeading(line: string): { level: number; content: string } | null {
  const m = headingStartRe.exec(line);
  if (m === null || /[\u2028\u2029]/.test(line)) return null;
  let start = m[0].length;
  while (line[start] === " ") start++;
  let end = before(line, start, line.length, " ");
  const closing = before(line, start, end, "#");
  if (closing > start && closing < end && line[closing - 1] === " ") end = before(line, start, closing, " ");
  return { level: (m[1] ?? "").length, content: line.slice(start, end) };
}

// endsText reports whether the line ends a paragraph: it is blank or starts another block.
function endsText(line: string): boolean {
  return isBlank(line) || parseHeading(line) !== null || [fenceRe, hrRe, quoteRe, bulletRe, orderedRe].some((re) => re.test(line));
}

// renderMarkdown parses the block structure of src and returns the rendered fragment.
export function renderMarkdown(src: string): DocumentFragment {
  const out = new DocumentFragment();
  parseBlocksInto(prepare(src), out, 0);
  return out;
}

// renderInline renders only inline markup (no block syntax) into a fragment.
export function renderInline(src: string): DocumentFragment {
  const out = new DocumentFragment();
  renderInlineInto(prepare(src), out, 0, false, new Map());
  return out;
}

// parseBlocksInto appends the blocks of src to out. quoteDepth limits blockquote recursion;
// blocks are scanned iteratively (no recursion except blockquotes, depth ≤ 5).
function parseBlocksInto(src: string, out: ParentNode, quoteDepth: number): void {
  const lines = src.split("\n");
  let i = 0;
  // take collects what pick makes of the next lines, up to the first line it gives nothing for.
  const take = (pick: (line: string) => string | null | undefined): string[] => {
    const taken: string[] = [];
    for (; i < lines.length; i++) {
      const text = pick(lines[i] ?? "");
      if (text === null || text === undefined) break;
      taken.push(text);
    }
    return taken;
  };
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = fenceRe.exec(line)?.[1];
    const heading = parseHeading(line);
    const listRe = [bulletRe, orderedRe].find((re) => re.test(line));
    if (isBlank(line)) i++;
    else if (fence !== undefined) {
      const closing = new RegExp(`^ {0,3}(?=${fence.charAt(0)})[\`~]{${fence.length},} *$`);
      i++;
      out.append(el("pre", el("code", take((l) => (closing.test(l) ? null : l)).join("\n"))));
      i++; // skip the closing fence (or run to EOF on an unclosed fence)
    } else if (hrRe.test(line)) {
      // Before lists, so "- - -" is a rule.
      out.append(el("hr"));
      i++;
    } else if (heading !== null) {
      out.append(withInline(el(`h${heading.level}` as Tag), [heading.content]));
      i++;
    } else if (quoteRe.test(line) && quoteDepth < MAX_QUOTE_DEPTH) {
      const quote = el("blockquote");
      parseBlocksInto(take((l) => quoteRe.exec(l)?.[1]).join("\n"), quote, quoteDepth + 1);
      out.append(quote);
    } else if (listRe !== undefined) {
      // Bullet or ordered; a different kind starts a new list.
      const list = el(listRe === bulletRe ? "ul" : "ol");
      const start = Number(orderedRe.exec(line)?.[1] ?? 1);
      if (start !== 1) list.setAttribute("start", String(start));
      for (let item; (item = listRe.exec(lines[i] ?? "")) !== null; ) {
        i++;
        // Continuation lines: non-blank, not a block start, indented ≥ 2 spaces.
        const more = take((l) => (l.startsWith("  ") && !endsText(l) ? l.slice(2) : null));
        list.append(withInline(el("li"), [item.at(-1) ?? "", ...more]));
      }
      out.append(list);
    } else {
      // Paragraph: consecutive lines that are not blank and not a block start, joined with br.
      // The first line is always consumed — this branch is also the fallback for quotes deeper
      // than the depth limit, which stay visible as text.
      i++;
      out.append(withInline(el("p"), [line, ...take((l) => (endsText(l) ? null : l))]));
    }
  }
}

// withInline renders lines with inline markup into parent, with a <br> between them.
function withInline(parent: HTMLElement, lines: string[]): HTMLElement {
  lines.forEach((line, k) => {
    if (k > 0) parent.append(el("br"));
    renderInlineInto(line, parent, 0, false, new Map());
  });
  return parent;
}

// renderInlineInto scans src left to right and appends inline nodes to out. depth limits
// emphasis recursion; noLinks disables link parsing (used for link labels); noCloser memoises
// "no closer of this kind exists at or after position p" so hostile input stays linear.
function renderInlineInto(src: string, out: ParentNode, depth: number, noLinks: boolean, noCloser: Map<string, number>): void {
  let buf = "";
  let i = 0;
  // The first space or ")" behind the start of the last link address. It is also the end of every
  // address that starts before it, so the way there is taken once and not for each "[a](".
  let urlEnd = -1;
  const flush = (): void => {
    if (buf !== "") out.append(buf);
    buf = "";
  };
  // put appends a node behind the text before it, and goes on at next.
  const put = (node: Node, next: number): void => {
    flush();
    out.append(node);
    i = next;
  };
  // plain takes the next n characters as text.
  const plain = (n: number): void => {
    buf += src.slice(i, i + n);
    i += n;
  };
  const closer = (kind: string, find: () => number): number => {
    if (i >= (noCloser.get(kind) ?? Infinity)) return -1;
    const at = find();
    if (at < 0) noCloser.set(kind, i);
    return at;
  };
  while (i < src.length) {
    const c = src[i] ?? "";

    // 1. Backslash escape before ASCII punctuation.
    if (c === "\\" && isPunct(src[i + 1])) {
      i++;
      plain(1);
      continue;
    }

    // 2. Code span: a run of n backticks closes at the next run of exactly n backticks.
    if (c === "`") {
      const n = runLength(src, i);
      const end = closer(`\`${n}`, () => findRun(src, i + n, c, (_, length) => length === n));
      if (end < 0) {
        plain(n);
        continue;
      }
      let content = src.slice(i + n, end);
      if (content.startsWith(" ") && content.endsWith(" ") && content.trim() !== "") content = content.slice(1, -1);
      put(el("code", content), end + n);
      continue;
    }

    // Not inside a link label: a label is text and may not hold a second link (P2-FIX-06).
    if (!noLinks) {
      // 3. Autolink <https://…> or <mailto:…>, and 4. a bare URL at a word start.
      const isBare = c === "h" && (i === 0 || /[\s([{<"']/.test(src[i - 1] ?? ""));
      if (c === "<" || isBare) {
        const re = isBare ? /^(https?:\/\/[^\s<]+)/ : /^<(https?:\/\/[^\s<]*|mailto:[^\s<]*)>/;
        let url = re.exec(src.slice(i))?.[1] ?? "";
        while (isBare && url !== "" && ".,:;!?)'\"".includes(url.slice(-1))) url = url.slice(0, -1); // the full stop after an address is text of the sentence
        const href = safeUrl(url);
        if (href !== null) {
          put(makeLink(href, url), i + url.length + (isBare ? 0 : 2));
          continue;
        }
      }

      // 5. Link [label](url).
      const label = c === "[" ? /^\[([^[\]]+)\]\(/.exec(src.slice(i))?.[1] : undefined;
      if (label !== undefined) {
        const from = i + label.length + 3;
        if (urlEnd < from) urlEnd = from + src.slice(from).search(/[\s)]|$/);
        if (urlEnd > from && src[urlEnd] === ")") {
          const href = safeUrl(src.slice(from, urlEnd));
          flush();
          if (href !== null) {
            const a = makeLink(href);
            renderInlineInto(label, a, depth + 1, true, new Map());
            out.append(a);
          } else renderInlineInto(label, out, depth, noLinks, noCloser); // Not allowed: the label inline, no <a>, no url.
          i = urlEnd + 1;
          continue;
        }
      }
    }

    // 6. Emphasis.
    if (c === "*" || c === "_") {
      const n = runLength(src, i);
      if (!inWord(src, i, n) && depth < MAX_EMPH_DEPTH && !isWs(src[i + n])) {
        const L = Math.min(n, 3);
        // A closer is preceded by a non-whitespace character and has at least L characters; a "_" run inside a
        // word is text; for a single delimiter, runs of 2+ are skipped (doubled run).
        const end = closer(c.repeat(L), () => findRun(src, i + n, c, (at, m) => !inWord(src, at, m) && !isWs(src[at - 1]) && m >= L && (L > 1 || m < 2)));
        if (end < 0) {
          plain(n);
          continue;
        }
        // Leftover opener characters of a longer run stay text.
        buf += src.slice(i, i + n - L);
        // A closer run longer than L gives its extra characters to the end of the inner content.
        const m = runLength(src, end);
        const inner = el(L === 1 ? "em" : "strong");
        renderInlineInto(src.slice(i + L, end + m - L), inner, depth + 1, noLinks, new Map());
        put(L === 3 ? el("em", inner) : inner, end + m);
        continue;
      }
    }

    // 7. Line break inside a paragraph/list item, and 8. anything else is text.
    if (c === "\n") put(el("br"), i + 1);
    else plain(1);
  }
  flush();
}
