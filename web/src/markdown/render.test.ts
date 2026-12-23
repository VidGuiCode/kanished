import { describe, expect, it } from "vitest";
import vectors from "../../../testdata/vectors/markdown.json";
import { renderInline, renderMarkdown } from "./render";
import { toTree, type TreeNode } from "./tree";

type VectorCase = { name: string; input: string; inline: boolean; output: TreeNode[] };
const cases = (vectors as { version: number; cases: VectorCase[] }).cases;

// The vectors in testdata/vectors/markdown.json are the spec (PROTOCOL.md §13).
describe("vectors", () => {
  it("has at least 45 cases so a broken import fails", () => {
    expect(cases.length).toBeGreaterThanOrEqual(45);
  });

  for (const c of cases) {
    it(c.name, () => {
      const frag = c.inline ? renderInline(c.input) : renderMarkdown(c.input);
      expect(toTree(frag)).toEqual(c.output);
    });
  }
});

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
const ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "rel", "target"]),
  ol: new Set(["start"]),
};

// walk asserts the allowlist over a whole subtree: only allowed tags, only allowed attributes, and
// every href is http/https/mailto.
function walk(node: Node): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) continue;
    if (child.nodeType !== 1) throw new Error(`unexpected node type ${child.nodeType}`);
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    expect(ALLOWED_TAGS.has(tag), `tag ${tag} not allowed`).toBe(true);
    const allowed = ALLOWED_ATTRS[tag] ?? new Set<string>();
    for (const a of Array.from(el.attributes)) {
      expect(allowed.has(a.name), `attribute ${a.name} on ${tag} not allowed`).toBe(true);
      if (tag === "a" && a.name === "href") {
        expect(/^(https?:|mailto:)/.test(a.value), `bad href ${a.value}`).toBe(true);
      }
    }
    if (tag === "a") {
      expect(el.getAttribute("rel")).toBe("noopener noreferrer nofollow");
      expect(el.getAttribute("target")).toBe("_blank");
    }
    walk(el);
  }
}

// A deterministic PRNG so the fuzz input is reproducible.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("allowlist walker", () => {
  it("renders all vector inputs plus 500 random hostile strings with only allowed output", () => {
    const alphabet = "*_`[]()<>!#->\\n\\t:/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 &\"';=";
    const rnd = mulberry32(1234);
    const inputs = [
      ...cases.map((c) => c.input),
      ...Array.from({ length: 500 }, () => {
        const len = 1 + Math.floor(rnd() * 120);
        let s = "";
        for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
        return s;
      }),
    ];
    for (const input of inputs) {
      walk(renderMarkdown(input));
      walk(renderInline(input));
    }
  });
});

describe("link attributes", () => {
  it("uses exactly href, rel and target with the normalised URL.href", () => {
    const frag = renderMarkdown("[a](https://example.com/x)");
    const a = frag.querySelector("a");
    expect(a).not.toBeNull();
    expect(Array.from(a?.attributes ?? []).map((x) => x.name).sort()).toEqual(["href", "rel", "target"]);
    expect(a?.getAttribute("href")).toBe("https://example.com/x");
    expect(a?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.textContent).toBe("a");
  });
});

describe("bare addresses", () => {
  it("keeps the punctuation after an address as text of the sentence (P2-FIX-50)", () => {
    for (const [source, address] of [
      ["See https://example.com/p.", "https://example.com/p"],
      ["(https://example.com/p)", "https://example.com/p"],
      ["https://example.com/p, then **go**", "https://example.com/p"],
      ["Really https://example.com/p?!", "https://example.com/p"],
    ] as const) {
      const frag = renderMarkdown(source);
      expect(frag.querySelector("a")?.textContent).toBe(address);
      expect(frag.textContent?.trim()).toBe(source.replaceAll("**", ""));
    }
  });
});

describe("renderInline", () => {
  it("ignores block syntax", () => {
    expect(toTree(renderInline("# x"))).toEqual(["# x"]);
    expect(toTree(renderInline("- x"))).toEqual(["- x"]);
    expect(toTree(renderInline("> x"))).toEqual(["> x"]);
  });
});

describe("fragment contract", () => {
  it("returns a DocumentFragment and never touches document.body", () => {
    const before = document.body.childNodes.length;
    const frag = renderMarkdown("hello **world**");
    expect(frag).toBeInstanceOf(DocumentFragment);
    expect(frag.childNodes.length).toBe(1);
    expect(document.body.childNodes.length).toBe(before);
  });
});
