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
});
