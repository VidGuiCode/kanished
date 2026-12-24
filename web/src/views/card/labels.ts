// The labels section of the card panel (P2-09, FR-CARD-06): the card's label chips in card order,
// an "Edit labels" picker (checkbox list of the room's labels in sortedLabels order) and a link to
// the label manager. Read-only sessions see the chips only.
import { sortedLabels } from "../../model/labels";
import { T_CARD_LABELED, T_CARD_UNLABELED } from "../../model/types";
import { h } from "../../ui/dom";
import { renderLabelChip } from "../../ui/label-chip";
import type { CardSectionContext } from "./context";
import { renderSection, withAction } from "./context";
import { openLabelManager } from "./panel-host";
import { sectionPicker } from "./picker";

// Opened, it starts on the first label, or on "Create a label" in a room without labels.
const picker = sectionPicker("labels", ".label-picker, .label-picker-empty, .label-manage", ".label-check, .label-manage");

// renderLabelsSection renders the card's labels and the picker.
export function renderLabelsSection(ctx: CardSectionContext): HTMLElement {
  picker.start(ctx.cardId);
  const body: Node[] = [];
  let action: HTMLElement | null = null;

  const chips = h("div", { class: "label-chips" });
  for (const id of ctx.card.labels) {
    const l = ctx.state.labels[id];
    if (l !== undefined) chips.append(renderLabelChip(l));
  }
  if (ctx.card.labels.length === 0) body.push(h("p", { class: "hint" }, "No labels."));
  body.push(chips);

  if (ctx.editable) {
    action = picker.toggle("Edit labels", "label-edit quiet-button");

    if (picker.isOpen()) {
      const labels = sortedLabels(ctx.state);
      const box = h("div", { class: "label-picker", role: "group", "aria-label": "Labels" });
      for (const l of labels) {
        const check = picker.check(l.labelId, "label-check", ctx.card.labels.includes(l.labelId), (on) => {
          void ctx.session.send(on ? T_CARD_LABELED : T_CARD_UNLABELED, { cardId: ctx.cardId, labelId: l.labelId });
        });
        box.append(h("label", { class: "label-option" }, check, renderLabelChip(l)));
      }
      // A room without labels has nothing to tick (P2-FIX-35): the picker says so and the button
      // names the next step. Both open the same label manager.
      if (labels.length === 0) body.push(h("p", { class: "hint label-picker-empty" }, "No labels yet."));
      else body.push(box);

      const manage = h(
        "button",
        { type: "button", class: "label-manage secondary-button compact-button", "data-focus-key": "labels:manage" },
        labels.length === 0 ? "Create a label" : "Manage labels",
      );
      manage.addEventListener("keydown", picker.onKeyDown);
      manage.addEventListener("click", () => openLabelManager());
      body.push(manage);
    }
  }

  const section = withAction(renderSection("Labels", ...body), action);
  picker.finish();
  return section;
}
