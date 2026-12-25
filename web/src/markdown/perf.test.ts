// @vitest-environment node
// Performance tests for the Markdown renderer run in the node environment with the minimal DOM
// stub from testutil/minidom.ts: jsdom's DOM is an order of magnitude slower than a browser's and
// saturates under parallel test workers, so in jsdom the 200 ms bar would measure the machine,
// not the algorithm. The bar's purpose is "no quadratic blow-up" (docs: task P1-08); a quadratic
// input still fails by seconds with the stub. Real-DOM correctness is covered by render.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import { installMiniDom } from "../testutil/minidom";
import { renderMarkdown } from "./render";

beforeAll(() => {
  installMiniDom();
});

describe("performance (hostile input stays linear)", () => {
  const hostile: [string, string][] = [
    ["20000 stars", "*".repeat(20_000)],
    ["20000 open brackets", "[".repeat(20_000)],
    ["20000 backticks", "`".repeat(20_000)],
    ["10000 double-star-a", "**a".repeat(10_000)],
    ["5000 quote lines", ">\n".repeat(5_000)],
  ];
  for (const [name, input] of hostile) {
    it(`${name} renders in under 200 ms`, () => {
      renderMarkdown(input); // warm-up: the bar is about complexity, not JIT cold start
      // Minimum of 5 runs: contention only adds time, never speed, so the min measures the
      // renderer. A quadratic blow-up fails every run.
      let elapsed = Infinity;
      for (let k = 0; k < 5; k++) {
        const start = performance.now();
        renderMarkdown(input);
        elapsed = Math.min(elapsed, performance.now() - start);
      }
      expect(elapsed, `${name} took ${elapsed} ms`).toBeLessThan(200);
    });
  }

  // Runs of spaces and '#', which several parts of a block rule can match (websec-01), and links. The short
  // input comes first: a rule that backtracks fails there after seconds, while the long input would
  // never come back.
  const growing: [string, (n: number) => string][] = [
    ["heading with inner spaces", (n) => `# x${" ".repeat(n)}y`],
    ["heading with space-hash pairs", (n) => `# ${" #".repeat(n / 2)}y`],
    ["heading with a run of hashes, then spaces", (n) => `# x ${"#".repeat(n / 2)}${" ".repeat(n / 2)}y`],
    ["heading as a list continuation", (n) => `- a\n  # x${" ".repeat(n)}y`],
    ["heading behind a paragraph", (n) => `a\n# x${" ".repeat(n)}y`],
    ["horizontal rule characters, then text", (n) => `${"- ".repeat(n / 2)}y`],
    ["bullet with inner spaces", (n) => `- x${" ".repeat(n)}y`],
    // U+2028 is no line end for the renderer, but "." does not match it: the item rules refuse the line.
    ["bullet with spaces before U+2028", (n) => `- ${" ".repeat(n)}\u2028`],
    ["bullet with spaces and text before U+2028", (n) => `- ${" ".repeat(n)}x\u2028`],
    ["ordered item with spaces before U+2028", (n) => `1. ${" ".repeat(n)}\u2028`],
    // Links whose address never ends, or ends at a space: the way to its end is long for each of them.
    // n links and not n characters, so that a search for each link takes seconds and not half the bar.
    ["links without a closing bracket", (n) => "[a](".repeat(n)],
    ["links with a space before the closing bracket", (n) => `${"[a](".repeat(n)} )`],
    ["ordered item as a list continuation", (n) => `- a\n  1. ${" ".repeat(n)}\u2028`],
  ];
  for (const [name, make] of growing) {
    it(`${name} renders in under 200 ms`, () => {
      for (const n of [2_000, 19_980]) {
        const input = make(n);
        let elapsed = Infinity;
        for (let k = 0; k < 5; k++) {
          const start = performance.now();
          renderMarkdown(input);
          elapsed = Math.min(elapsed, performance.now() - start);
          if (elapsed > 1000) break; // already failed: do not wait for the other runs
        }
        expect(elapsed, `${name} (${n}) took ${elapsed} ms`).toBeLessThan(200);
      }
    });
  }
});
