// toTree converts a rendered DOM subtree into a plain JSON-comparable tree for the vector tests
// (testdata/vectors/markdown.json is the spec). Text nodes become strings (adjacent ones merge),
// elements become {tag, attrs?, children?}; attrs is omitted when empty, children when empty.
export type TreeNode = string | { tag: string; attrs?: Record<string, string>; children?: TreeNode[] };

export function toTree(node: Node): TreeNode[] {
  const out: TreeNode[] = [];
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      // TEXT_NODE
      const text = child.textContent ?? "";
      const last = out[out.length - 1];
      if (typeof last === "string") out[out.length - 1] = last + text;
      else out.push(text);
      continue;
    }
    if (child.nodeType === 1) {
      // ELEMENT_NODE
      const el = child as Element;
      const attrs: Record<string, string> = {};
      for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
      const node: { tag: string; attrs?: Record<string, string>; children?: TreeNode[] } = {
        tag: el.tagName.toLowerCase(),
      };
      if (Object.keys(attrs).length > 0) node.attrs = attrs;
      const children = toTree(el);
      if (children.length > 0) node.children = children;
      out.push(node);
      continue;
    }
    // Comments and everything else are dropped.
  }
  return out;
}
