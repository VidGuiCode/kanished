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
// noreferrer nofollow" and target="_blank"; on `ol` only start. Every text goes in through
// document.createTextNode — nothing is ever parsed as HTML. Entities stay literal text.
// The vectors in testdata/vectors/markdown.json are the spec; render.test.ts applies all of them.

const MAX_QUOTE_DEPTH = 5;
const MAX_EMPH_DEPTH = 10;

// Allowed output elements; anything else is never created.
const ALLOWED_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "strong",
  "em",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "blockquote",
  "a",
  "hr",
  "br",
]);

function el(tag: string): HTMLElement {
  if (!ALLOWED_TAGS.has(tag)) throw new Error(`markdown: tag not allowed: ${tag}`);
  return document.createElement(tag);
}

function text(s: string): Text {
  return document.createTextNode(s);
}

// makeLink builds the only element that carries attributes: an <a> with exactly href, rel and
// target, and a validated http/https/mailto href.
function makeLink(href: string, labelNodes: (out: HTMLElement) => void): HTMLElement {
  const a = el("a");
  a.setAttribute("href", href);
  a.setAttribute("rel", "noopener noreferrer nofollow");
  a.setAttribute("target", "_blank");
  labelNodes(a);
  return a;
}

// safeUrl returns the normalised href for an allowed url, or null. The scheme before the first
// ':' must be http/https/mailto (case-insensitive) and new URL must agree on the protocol — the
// URL parser strips tabs and newlines, so "java\tscript:" is caught by the protocol check.
function safeUrl(url: string): string | null {
  const colon = url.indexOf(":");
  if (colon <= 0) return null;
  const scheme = url.slice(0, colon).toLowerCase();
  if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "mailto:") return null;
  return u.href;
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

const SPACE = 0x20;
const HASH = 0x23;

// parseHeading reads an ATX heading line: up to 3 spaces, 1 to 3 '#', a space, the content, and an
// optional closing run of '#' behind a space, which is dropped with the spaces around it. It scans
// from the ends instead of using one regex for the whole line: the content, the spaces before the
// closing run and the spaces after it can all match the same run of spaces, and a regex tries every
// way to share it out. null means the line is no heading.
function parseHeading(line: string): { level: number; content: string } | null {
  const m = headingStartRe.exec(line);
  if (m === null || /[\u2028\u2029]/.test(line)) return null;
  let start = m[0].length;
  while (line.charCodeAt(start) === SPACE) start += 1;
  let end = line.length;
  while (end > start && line.charCodeAt(end - 1) === SPACE) end -= 1;
  let k = end;
  while (k > start && line.charCodeAt(k - 1) === HASH) k -= 1;
  if (k > start && k < end && line.charCodeAt(k - 1) === SPACE) {
    end = k;
    while (end > start && line.charCodeAt(end - 1) === SPACE) end -= 1;
  }
  return { level: (m[1] ?? "").length, content: line.slice(start, end) };
}

// isBlockStart reports whether the line starts a non-paragraph block.
function isBlockStart(line: string): boolean {
  return (
    fenceRe.test(line) || hrRe.test(line) || parseHeading(line) !== null || quoteRe.test(line) || bulletRe.test(line) || orderedRe.test(line)
  );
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
function parseBlocksInto(src: string, out: DocumentFragment | HTMLElement, quoteDepth: number): void {
  const lines = src.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // Fenced code block.
    const fence = fenceRe.exec(line);
    if (fence !== null) {
      const fenceStr = fence[1] ?? "";
      const c = fenceStr.charAt(0);
      const n = fenceStr.length;
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const l = lines[i] ?? "";
        const m = /^ {0,3}([`~]+) *$/.exec(l);
        if (m !== null && (m[1] ?? "").charAt(0) === c && (m[1] ?? "").length >= n) break;
        body.push(l);
        i += 1;
      }
      i += 1; // skip the closing fence (or run to EOF on an unclosed fence)
      const pre = el("pre");
      const code = el("code");
      code.append(text(body.join("\n")));
      pre.append(code);
      out.append(pre);
      continue;
    }

    // Horizontal rule (before lists, so "- - -" is a rule).
    if (hrRe.test(line)) {
      out.append(el("hr"));
      i += 1;
      continue;
    }

    // ATX heading.
    const heading = parseHeading(line);
    if (heading !== null) {
      const h = el(`h${heading.level}`);
      renderInlineInto(heading.content, h, 0, false, new Map());
      out.append(h);
      i += 1;
      continue;
    }

    // Blockquote.
    const quote = quoteRe.exec(line);
    if (quote !== null && quoteDepth < MAX_QUOTE_DEPTH) {
      const inner: string[] = [];
      while (i < lines.length) {
        const q = quoteRe.exec(lines[i] ?? "");
        if (q === null) break;
        inner.push(q[1] ?? "");
        i += 1;
      }
      const bq = el("blockquote");
      parseBlocksInto(inner.join("\n"), bq, quoteDepth + 1);
      out.append(bq);
      continue;
    }

    // List (bullet or ordered; a different kind starts a new list).
    const bullet = bulletRe.exec(line);
    const ordered = bullet === null ? orderedRe.exec(line) : null;
    if (bullet !== null || ordered !== null) {
      const wantOrdered = ordered !== null;
      const items: string[] = [];
      let start: number | null = null;
      while (i < lines.length) {
        const l = lines[i] ?? "";
        if (isBlank(l)) break;
        const b = bulletRe.exec(l);
        const o = orderedRe.exec(l);
        const item = wantOrdered ? o : b;
        const other = wantOrdered ? b : o;
        if (item === null || other !== null) break;
        if (wantOrdered && items.length === 0) {
          const num = Number(item[1]);
          if (num !== 1) start = num;
        }
        items.push((wantOrdered ? item[2] : item[1]) ?? "");
        i += 1;
        // Continuation lines: non-blank, not a block start, indented ≥ 2 spaces.
        while (i < lines.length) {
          const cont = lines[i] ?? "";
          if (isBlank(cont) || isBlockStart(cont) || !cont.startsWith("  ")) break;
          items[items.length - 1] = `${items[items.length - 1] ?? ""}\n${cont.slice(2)}`;
          i += 1;
        }
      }
      const list = el(wantOrdered ? "ol" : "ul");
      if (start !== null) list.setAttribute("start", String(start));
      for (const itemText of items) {
        const li = el("li");
        appendInlineLines(itemText, li);
        list.append(li);
      }
      out.append(list);
      continue;
    }

    // Paragraph: consecutive lines that are not blank and not a block start, joined with \n → br.
    // The first line is always consumed — this branch is also the fallback for quotes deeper
    // than the depth limit, which stay visible as text.
    const para: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (isBlank(l) || isBlockStart(l)) break;
      para.push(l);
      i += 1;
    }
    const p = el("p");
    appendInlineLines(para.join("\n"), p);
    out.append(p);
  }
}

// appendInlineLines renders text with inline markup, turning each \n into a <br>.
function appendInlineLines(s: string, out: HTMLElement): void {
  const parts = s.split("\n");
  for (let k = 0; k < parts.length; k++) {
    if (k > 0) out.append(el("br"));
    renderInlineInto(parts[k] ?? "", out, 0, false, new Map());
  }
}

const ASCII_PUNCT = new Set(Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"));

function isWs(c: string | undefined): boolean {
  return c === undefined || /\s/.test(c);
}

function isAlnum(c: string | undefined): boolean {
  return c !== undefined && /[0-9A-Za-z]/.test(c);
}

// renderInlineInto scans src left to right and appends inline nodes to out. depth limits
// emphasis recursion; noLinks disables link parsing (used for link labels); noCloser memoises
// "no closer of this kind exists at or after position p" so hostile input stays linear.
function renderInlineInto(
  src: string,
  out: DocumentFragment | HTMLElement,
  depth: number,
  noLinks: boolean,
  noCloser: Map<string, number>,
): void {
  let buf = "";
  const flush = () => {
    if (buf !== "") {
      out.append(text(buf));
      buf = "";
    }
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? "";

    // 1. Backslash escape before ASCII punctuation.
    if (c === "\\" && i + 1 < src.length && ASCII_PUNCT.has(src[i + 1] ?? "")) {
      buf += src[i + 1];
      i += 2;
      continue;
    }

    // 2. Code span: a run of n backticks closes at the next run of exactly n backticks.
    if (c === "`") {
      let n = 0;
      while (src[i + n] === "`") n += 1;
      const kind = `\`${n}`;
      const known = noCloser.get(kind);
      let j = -1;
      if (known === undefined || i < known) {
        j = findBacktickRun(src, i + n, n);
        if (j < 0) noCloser.set(kind, i);
      }
      if (j < 0) {
        buf += src.slice(i, i + n);
        i += n;
        continue;
      }
      let content = src.slice(i + n, j);
      if (content.length > 1 && content.startsWith(" ") && content.endsWith(" ") && content.trim() !== "") {
        content = content.slice(1, -1);
      }
      flush();
      const code = el("code");
      code.append(text(content));
      out.append(code);
      i = j + n;
      continue;
    }

    // 3. Autolink <https://…> or <mailto:…>. Not inside a link label: a label is text and may
    // not hold a second link (P2-FIX-06).
    if (c === "<" && !noLinks) {
      const m = /^<(https?:\/\/[^\s<]*|mailto:[^\s<]*)>/.exec(src.slice(i));
      if (m !== null) {
        const raw = m[1] ?? "";
        const href = safeUrl(raw);
        if (href !== null) {
          flush();
          out.append(makeLink(href, (a) => a.append(text(raw))));
          i += m[0].length;
          continue;
        }
      }
      buf += c;
      i += 1;
      continue;
    }

    // 4. Link [label](url).
    if (c === "[" && !noLinks) {
      const close = src.indexOf("]", i + 1);
      if (close > i + 1 && !src.slice(i + 1, close).includes("[") && src[close + 1] === "(") {
        const closeParen = src.indexOf(")", close + 2);
        if (closeParen > close + 2) {
          const label = src.slice(i + 1, close);
          const rawUrl = src.slice(close + 2, closeParen);
          if (!/\s/.test(rawUrl)) {
            const href = safeUrl(rawUrl);
            flush();
            if (href !== null) {
              out.append(makeLink(href, (a) => renderInlineInto(label, a, depth + 1, true, new Map())));
            } else {
              // Not allowed: the label inline, no <a>, no url.
              renderInlineInto(label, out, depth, noLinks, noCloser);
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
      buf += c;
      i += 1;
      continue;
    }

    // 5. Bare URL at a word start.
    if (!noLinks && (c === "h") && (i === 0 || /[\s([{<"']/.test(src[i - 1] ?? ""))) {
      const m = /^(https?:\/\/[^\s<]+)/.exec(src.slice(i));
      if (m !== null) {
        let raw = m[1] ?? "";
        while (raw.length > 0 && ".,:;!?)'\"".includes(raw[raw.length - 1] ?? "")) raw = raw.slice(0, -1);
        const href = raw === "" ? null : safeUrl(raw);
        if (href !== null) {
          flush();
          out.append(makeLink(href, (a) => a.append(text(raw))));
          i += raw.length; // the full stop after an address is text of the sentence
          continue;
        }
      }
      buf += c;
      i += 1;
      continue;
    }

    // 6. Emphasis.
    if (c === "*" || c === "_") {
      let n = 0;
      while (src[i + n] === c) n += 1;
      const prev = src[i - 1];
      const next = src[i + n];
      if (c === "_" && isAlnum(prev) && isAlnum(next)) {
        buf += c;
        i += 1;
        continue;
      }
      const L = Math.min(n, 3);
      if (depth >= MAX_EMPH_DEPTH || isWs(next)) {
        buf += c;
        i += 1;
        continue;
      }
      const kind = c.repeat(L);
      const known = noCloser.get(kind);
      let j = -1;
      let m = 0;
      if (known === undefined || i < known) {
        [j, m] = findCloser(src, i + n, c, L);
        if (j < 0) noCloser.set(kind, i);
      }
      if (j < 0) {
        buf += src.slice(i, i + n);
        i += n;
        continue;
      }
      // Leftover opener characters of a longer run stay text.
      if (n > L) buf += src.slice(i, i + n - L);
      flush();
      // A closer run longer than L gives its extra characters to the end of the inner content.
      const inner = src.slice(i + L, j + Math.max(0, m - L));
      let node: HTMLElement;
      if (L === 3) {
        const em = el("em");
        const strong = el("strong");
        renderInlineInto(inner, strong, depth + 1, noLinks, new Map());
        em.append(strong);
        node = em;
      } else if (L === 2) {
        node = el("strong");
        renderInlineInto(inner, node, depth + 1, noLinks, new Map());
      } else {
        node = el("em");
        renderInlineInto(inner, node, depth + 1, noLinks, new Map());
      }
      out.append(node);
      i = j + m;
      continue;
    }

    // 7. Line break inside a paragraph/list item.
    if (c === "\n") {
      flush();
      out.append(el("br"));
      i += 1;
      continue;
    }

    // 8. Anything else is text.
    buf += c;
    i += 1;
  }
  flush();
}

// findBacktickRun returns the start of the next run of exactly n backticks at or after from, or -1.
function findBacktickRun(src: string, from: number, n: number): number {
  let k = from;
  while (k < src.length) {
    if (src[k] === "`") {
      let m = 0;
      while (src[k + m] === "`") m += 1;
      if (m === n) return k;
      k += m;
    } else {
      k += 1;
    }
  }
  return -1;
}

// findCloser returns [start, runLength] of the first valid closer run of delimiter c (length ≥ L)
// at or after from, or [-1, 0]. A closer must be preceded by a non-whitespace character; a `_`
// run inside a word is text; for a single delimiter, runs of 2+ are skipped (doubled run).
function findCloser(src: string, from: number, c: string, L: number): [number, number] {
  let k = from;
  while (k < src.length) {
    if (src[k] === c) {
      let m = 0;
      while (src[k + m] === c) m += 1;
      const prev = src[k - 1];
      const next = src[k + m];
      const intraword = c === "_" && isAlnum(prev) && isAlnum(next);
      if (!intraword && !isWs(prev) && m >= L && !(L === 1 && m >= 2)) return [k, m];
      k += m;
    } else {
      k += 1;
    }
  }
  return [-1, 0];
}
