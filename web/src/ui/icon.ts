// Small line icons (P2-FIX-34, P2-FIX-39): built with createElementNS, no HTML strings and no
// outside file.
// An icon is decoration: it is aria-hidden and the element around it carries the words (a tile
// badge has its accessible name, "3 comments"). The lines take the text colour of that element
// (currentColor), so an icon follows the theme and the state of its badge without a rule of its own.
const SVG_NS = "http://www.w3.org/2000/svg";

export type IconName =
  | "checklist"
  | "comment"
  | "link"
  | "blocked"
  // The board header and the Room menu (P2-FIX-39).
  | "chevron-left"
  | "chevron-down"
  | "share"
  | "people"
  | "label"
  | "archive"
  | "activity"
  | "agent"
  | "pencil"
  | "key"
  | "menu"
  | "filters"
  | "sort"
  | "check"
  // The card drawer (P2-FIX-40).
  | "up"
  | "down"
  | "trash"
  | "move";

// One icon is a list of shapes on a 16 × 16 grid: a path (d), a circle or a rounded square.
type Shape = { d: string } | { circle: [number, number, number] } | { rect: [number, number, number, number, number] };

const ICONS: Record<IconName, readonly Shape[]> = {
  // A box with a tick.
  checklist: [{ rect: [2.5, 2.5, 11, 11, 2.5] }, { d: "M5.4 8.3l1.9 1.9 3.4-3.9" }],
  // A speech bubble.
  comment: [{ d: "M4 3h8a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 12 11H8.2L5 13.5V11H4a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 4 3z" }],
  // Two chain links.
  link: [
    { d: "M6.9 9.1a2.4 2.4 0 0 0 3.4 0l1.9-1.9a2.4 2.4 0 0 0-3.4-3.4l-.7.7" },
    { d: "M9.1 6.9a2.4 2.4 0 0 0-3.4 0L3.8 8.8a2.4 2.4 0 0 0 3.4 3.4l.7-.7" },
  ],
  // A circle with a bar across it.
  blocked: [{ circle: [8, 8, 5.5] }, { d: "M4.2 4.2l7.6 7.6" }],
  // An arrow head to the left: back.
  "chevron-left": [{ d: "M10 3.5 5.5 8l4.5 4.5" }],
  // An arrow head down: this button opens a menu.
  "chevron-down": [{ d: "M4 6l4 4 4-4" }],
  // An arrow out of a tray.
  share: [{ d: "M8 10V2.5M5 5l3-3 3 3M3 8.5v4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-4" }],
  // Two heads.
  people: [
    { circle: [6, 5.5, 2.5] },
    { d: "M1.5 13.5c0-2.4 2-4 4.5-4s4.5 1.6 4.5 4M10.8 3.2a2.5 2.5 0 0 1 0 4.6M12.2 9.9c1.4.6 2.3 1.9 2.3 3.6" },
  ],
  // A tag with its hole.
  label: [
    { d: "M2.5 3.5a1 1 0 0 1 1-1h4.1l5.9 5.9a1 1 0 0 1 0 1.4l-3.7 3.7a1 1 0 0 1-1.4 0L2.5 7.6z" },
    { circle: [5.6, 5.6, 0.6] },
  ],
  // A box with a lid.
  archive: [{ rect: [2, 2.5, 12, 3.5, 1] }, { d: "M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3" }],
  // A pulse line.
  activity: [{ d: "M1.5 8h3l2-5 3 10 2-5h3" }],
  // A spark with a small plus: an AI agent.
  agent: [
    { d: "M7 2c.4 3.2 1.8 4.6 5 5-3.2.4-4.6 1.8-5 5-.4-3.2-1.8-4.6-5-5 3.2-.4 4.6-1.8 5-5z" },
    { d: "M12.5 10.5v3.5M10.75 12.25h3.5" },
  ],
  pencil: [{ d: "M2.5 13.5l.7-3.1 7.3-7.3a1.4 1.4 0 0 1 2 0l.4.4a1.4 1.4 0 0 1 0 2l-7.3 7.3z" }],
  key: [{ circle: [5, 11, 2.8] }, { d: "M7 9l6.5-6.5M11 5l2 2M9.2 6.8l1.5 1.5" }],
  // Three lines: the phone's menu button.
  menu: [{ d: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11" }],
  // Two sliders.
  filters: [{ d: "M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6" }, { circle: [10, 5, 1.5] }, { circle: [6, 11, 1.5] }],
  // An arrow down and an arrow up.
  sort: [{ d: "M4.5 3v10M2.5 11l2 2 2-2M11.5 13V3M9.5 5l2-2 2 2" }],
  check: [{ d: "M3.5 8.5l3 3 6-7" }],
  // An arrow up, an arrow down: the place of a checklist item.
  up: [{ d: "M8 13V3M4 7l4-4 4 4" }],
  down: [{ d: "M8 3v10M4 9l4 4 4-4" }],
  // A bin with its lid.
  trash: [{ d: "M3 4.5h10M6.5 4.5V3a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 .5.5v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 1h3.8a1 1 0 0 0 1-1l.6-8" }],
  // An arrow to the right: "Move to…".
  move: [{ d: "M3 8h9.5M9 4.5 12.5 8 9 11.5" }],
};

// renderIcon builds the icon `name`. The stylesheet sizes it with the text around it (.icon); a
// place that needs a fixed size (a menu row, a header button) gives the icon a class of its own.
export function renderIcon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `icon icon-${name}`);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const shape of ICONS[name]) {
    if ("d" in shape) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", shape.d);
      svg.append(path);
    } else if ("circle" in shape) {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", String(shape.circle[0]));
      circle.setAttribute("cy", String(shape.circle[1]));
      circle.setAttribute("r", String(shape.circle[2]));
      svg.append(circle);
    } else {
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(shape.rect[0]));
      rect.setAttribute("y", String(shape.rect[1]));
      rect.setAttribute("width", String(shape.rect[2]));
      rect.setAttribute("height", String(shape.rect[3]));
      rect.setAttribute("rx", String(shape.rect[4]));
      svg.append(rect);
    }
  }
  return svg;
}
