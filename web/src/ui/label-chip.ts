// The label chip (P2-09): a coloured pill that always shows the name — colour is never the only
// signal (FR-UI-03). CSS picks the theme tokens by data-color (app.css).
import type { LabelColor } from "../model/types";
import { h } from "./dom";

// renderLabelChip renders one label chip. title gives the full name where the tile truncates it.
export function renderLabelChip(label: { name: string; color: LabelColor }, title = label.name): HTMLElement {
  return h(
    "span",
    { class: "label-chip", "data-color": label.color, title },
    label.name,
  );
}
