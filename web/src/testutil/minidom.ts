// A minimal DOM stub for performance tests (node environment, no jsdom): just enough for
// markdown/render.ts (createElement, createTextNode, DocumentFragment, append, setAttribute).
// jsdom's DOM is 10–30× slower than a browser's and saturates under parallel test workers, which
// would measure the machine, not the algorithm — the perf bar checks complexity (no quadratic
// blow-up), and a quadratic case still fails seconds over the bar with this stub.
// Correctness of the real DOM output is covered by render.test.ts in jsdom.

export class MiniNode {
  childNodes: MiniNode[] = [];
  textContent = "";
  append(...nodes: MiniNode[]): void {
    this.childNodes.push(...nodes);
  }
  remove(): void {}
}

export class MiniElement extends MiniNode {
  tagName: string;
  attributes: Array<{ name: string; value: string }> = [];
  style: Record<string, string> = {};
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, value: string): void {
    this.attributes.push({ name, value });
  }
  getAttribute(name: string): string | null {
    return this.attributes.find((a) => a.name === name)?.value ?? null;
  }
  addEventListener(): void {}
  focus(): void {}
}

export class MiniText extends MiniNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

export class MiniFragment extends MiniNode {}

export function installMiniDom(): void {
  const g = globalThis as Record<string, unknown>;
  g.document = {
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniText(text),
  };
  g.DocumentFragment = MiniFragment;
  g.Node = MiniNode;
}
