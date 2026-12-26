// The Kanished three-column brand mark (P2-FIX-17): built with createElementNS (no HTML strings)
// and coloured exclusively through CSS classes backed by theme.css tokens, so it adapts cleanly to
// light and dark themes with zero external assets.
import { svg } from "./svg";

// Three kanban columns progressing from solid work on the left to a fading card and spark on the
// right (ephemeral board identity).
const MARK_SHAPES: readonly (readonly [look: string, x: number, y: number, width: number, height: number, rx: number])[] = [
  ["solid", 2, 3, 5, 18, 1.75],
  ["solid", 9.5, 3, 5, 10, 1.75],
  ["mid", 9.5, 15, 5, 6, 1.75],
  ["fade", 17, 3, 5, 8, 1.75],
  ["spark", 17.5, 13.5, 4, 4, 1.2],
];

// renderBrandMark builds a decorative SVG icon of the Kanished mark at size × size px.
// It is aria-hidden because the surrounding heading or button always carries the real text label.
export function renderBrandMark(size = 24): SVGSVGElement {
  const look = { class: "brand-mark", width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" };
  return svg("svg", look, ...MARK_SHAPES.map(([name, x, y, width, height, rx]) => svg("rect", { class: `brand-mark-${name}`, x, y, width, height, rx })));
}
