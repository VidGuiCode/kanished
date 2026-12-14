// The Kanished three-column brand mark (P2-FIX-17): built with createElementNS (no HTML strings)
// and coloured exclusively through CSS classes backed by theme.css tokens, so it adapts cleanly to
// light and dark themes with zero external assets.
const SVG_NS = "http://www.w3.org/2000/svg";

type RectSpec = {
  className: string;
  x: string;
  y: string;
  width: string;
  height: string;
  rx: string;
};

// Three kanban columns progressing from solid work on the left to a fading card and spark on the
// right (ephemeral board identity).
const MARK_SHAPES: readonly RectSpec[] = [
  { className: "brand-mark-solid", x: "2", y: "3", width: "5", height: "18", rx: "1.75" },
  { className: "brand-mark-solid", x: "9.5", y: "3", width: "5", height: "10", rx: "1.75" },
  { className: "brand-mark-mid", x: "9.5", y: "15", width: "5", height: "6", rx: "1.75" },
  { className: "brand-mark-fade", x: "17", y: "3", width: "5", height: "8", rx: "1.75" },
  { className: "brand-mark-spark", x: "17.5", y: "13.5", width: "4", height: "4", rx: "1.2" },
];

// renderBrandMark builds a decorative SVG icon of the Kanished mark at size × size px.
// It is aria-hidden because the surrounding heading or button always carries the real text label.
export function renderBrandMark(size = 24): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "brand-mark");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const s of MARK_SHAPES) {
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", s.className);
    rect.setAttribute("x", s.x);
    rect.setAttribute("y", s.y);
    rect.setAttribute("width", s.width);
    rect.setAttribute("height", s.height);
    rect.setAttribute("rx", s.rx);
    svg.append(rect);
  }
  return svg;
}
