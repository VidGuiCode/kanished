// The Kanished three-column brand mark (P2-FIX-17): built with createElementNS (no HTML strings)
// and coloured exclusively through CSS classes backed by theme.css tokens, so it adapts cleanly to
// light and dark themes with zero external assets.
import { svg } from "./svg";

type RectSpec = {
  class: string;
  x: string;
  y: string;
  width: string;
  height: string;
  rx: string;
};

// Three kanban columns progressing from solid work on the left to a fading card and spark on the
// right (ephemeral board identity).
const MARK_SHAPES: readonly RectSpec[] = [
  { class: "brand-mark-solid", x: "2", y: "3", width: "5", height: "18", rx: "1.75" },
  { class: "brand-mark-solid", x: "9.5", y: "3", width: "5", height: "10", rx: "1.75" },
  { class: "brand-mark-mid", x: "9.5", y: "15", width: "5", height: "6", rx: "1.75" },
  { class: "brand-mark-fade", x: "17", y: "3", width: "5", height: "8", rx: "1.75" },
  { class: "brand-mark-spark", x: "17.5", y: "13.5", width: "4", height: "4", rx: "1.2" },
];

// renderBrandMark builds a decorative SVG icon of the Kanished mark at size × size px.
// It is aria-hidden because the surrounding heading or button always carries the real text label.
export function renderBrandMark(size = 24): SVGSVGElement {
  const look = { class: "brand-mark", width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" };
  return svg("svg", look, ...MARK_SHAPES.map((shape) => svg("rect", shape)));
}
