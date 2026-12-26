// Small line icons (P2-FIX-34, P2-FIX-39): built with createElementNS, no HTML strings and no
// outside file.
// An icon is decoration: it is aria-hidden and the element around it carries the words (a tile
// badge has its accessible name, "3 comments"). The lines take the text colour of that element
// (currentColor), so an icon follows the theme and the state of its badge without a rule of its own.
import { h } from "./dom";
import { svg } from "./svg";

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
  | "clock"
  | "download"
  | "check"
  // The card drawer (P2-FIX-40).
  | "up"
  | "down"
  | "trash"
  | "move";

// One icon is a list of shapes on a 16 × 16 grid: a path, a circle (middle and radius) or a rounded
// square (corner, width, height, radius of its corners).
type Shape = string | readonly [cx: number, cy: number, r: number] | readonly [x: number, y: number, width: number, height: number, rx: number];

const ICONS: Record<IconName, readonly Shape[]> = {
  // A box with a tick.
  checklist: [[2.5, 2.5, 11, 11, 2.5], "M5.4 8.3l1.9 1.9 3.4-3.9"],
  // A speech bubble.
  comment: ["M4 3h8a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 12 11H8.2L5 13.5V11H4a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 4 3z"],
  // Two chain links.
  link: [
    "M6.9 9.1a2.4 2.4 0 0 0 3.4 0l1.9-1.9a2.4 2.4 0 0 0-3.4-3.4l-.7.7",
    "M9.1 6.9a2.4 2.4 0 0 0-3.4 0L3.8 8.8a2.4 2.4 0 0 0 3.4 3.4l.7-.7",
  ],
  // A circle with a bar across it.
  blocked: [[8, 8, 5.5], "M4.2 4.2l7.6 7.6"],
  // An arrow head to the left: back.
  "chevron-left": ["M10 3.5 5.5 8l4.5 4.5"],
  // An arrow head down: this button opens a menu.
  "chevron-down": ["M4 6l4 4 4-4"],
  // An arrow out of a tray.
  share: ["M8 10V2.5M5 5l3-3 3 3M3 8.5v4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-4"],
  // Two heads.
  people: [
    [6, 5.5, 2.5],
    "M1.5 13.5c0-2.4 2-4 4.5-4s4.5 1.6 4.5 4M10.8 3.2a2.5 2.5 0 0 1 0 4.6M12.2 9.9c1.4.6 2.3 1.9 2.3 3.6",
  ],
  // A tag with its hole.
  label: [
    "M2.5 3.5a1 1 0 0 1 1-1h4.1l5.9 5.9a1 1 0 0 1 0 1.4l-3.7 3.7a1 1 0 0 1-1.4 0L2.5 7.6z",
    [5.6, 5.6, 0.6],
  ],
  // A box with a lid.
  archive: [[2, 2.5, 12, 3.5, 1], "M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3"],
  // A pulse line.
  activity: ["M1.5 8h3l2-5 3 10 2-5h3"],
  // A spark with a small plus: an AI agent.
  agent: [
    "M7 2c.4 3.2 1.8 4.6 5 5-3.2.4-4.6 1.8-5 5-.4-3.2-1.8-4.6-5-5 3.2-.4 4.6-1.8 5-5z",
    "M12.5 10.5v3.5M10.75 12.25h3.5",
  ],
  pencil: ["M2.5 13.5l.7-3.1 7.3-7.3a1.4 1.4 0 0 1 2 0l.4.4a1.4 1.4 0 0 1 0 2l-7.3 7.3z"],
  key: [[5, 11, 2.8], "M7 9l6.5-6.5M11 5l2 2M9.2 6.8l1.5 1.5"],
  // Three lines: the phone's menu button.
  menu: ["M2.5 4.5h11M2.5 8h11M2.5 11.5h11"],
  // Two sliders.
  filters: ["M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6", [10, 5, 1.5], [6, 11, 1.5]],
  // An arrow down and an arrow up.
  sort: ["M4.5 3v10M2.5 11l2 2 2-2M11.5 13V3M9.5 5l2-2 2 2"],
  clock: [[8, 8, 5.5], "M8 5v3l2 1.5"],
  // An arrow into a tray.
  download: ["M8 2.5V10M5 7l3 3 3-3M3 8.5v4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-4"],
  check: ["M3.5 8.5l3 3 6-7"],
  // An arrow up, an arrow down: the place of a checklist item.
  up: ["M8 13V3M4 7l4-4 4 4"],
  down: ["M8 3v10M4 9l4 4 4-4"],
  // A bin with its lid.
  trash: ["M3 4.5h10M6.5 4.5V3a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 .5.5v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 1h3.8a1 1 0 0 0 1-1l.6-8"],
  // An arrow to the right: "Move to…".
  move: ["M3 8h9.5M9 4.5 12.5 8 9 11.5"],
};

// renderIcon builds the icon `name`. The stylesheet sizes it with the text around it (.icon); a
// place that needs a fixed size (a menu row, a header button) gives the icon a class of its own, look.
export function renderIcon(name: IconName, ...look: string[]): SVGSVGElement {
  const parts = ICONS[name].map((shape) => {
    if (typeof shape === "string") return svg("path", { d: shape });
    if (shape.length === 3) return svg("circle", { cx: shape[0], cy: shape[1], r: shape[2] });
    const [x, y, width, height, rx] = shape;
    return svg("rect", { x, y, width, height, rx });
  });
  const lines = { fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round" };
  return svg("svg", { class: ["icon", `icon-${name}`, ...look].join(" "), viewBox: "0 0 16 16", width: 12, height: 12, ...lines, "aria-hidden": "true", focusable: "false" }, ...parts);
}

// renderDot is the small dot before a state: "live" for online or active, "ember" for "this needs you". It is
// decoration like an icon.
export function renderDot(kind: "live" | "ember"): HTMLElement {
  return h("span", { class: `dot-${kind}`, "aria-hidden": "true" });
}
