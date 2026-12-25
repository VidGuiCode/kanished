// The assignees section of the card panel (P2-08, FR-CARD-04): the assigned members with their
// avatars, a Remove button on each, and an "Assign" picker with checkboxes — "Any agent" (@ai)
// first, then the members in the People order. Read-only sessions see the list without controls.
import { memberLabel } from "../../model/derived";
import { T_CARD_ASSIGNED, T_CARD_UNASSIGNED } from "../../model/types";
import { memberIdsSorted } from "../members";
import { renderAvatar } from "../../ui/avatar";
import { h, textButton } from "../../ui/dom";
import type { CardSectionContext } from "./context";
import { renderSection, withAction } from "./context";
import { sectionPicker } from "./picker";

const picker = sectionPicker("assignees", ".assignee-picker", ".assignee-check");

// renderAssigneesSection renders the card's assignees and the Assign picker.
export function renderAssigneesSection(ctx: CardSectionContext): HTMLElement {
  picker.start(ctx.cardId);
  const body: Node[] = [];
  let action: HTMLElement | null = null;

  if (ctx.editable) {
    // A revoked agent leaves the list.
    action = picker.toggle("Assign", "assignee-assign quiet-button", () => void ctx.session.checkTokens());

    if (picker.isOpen()) {
      const box = h("div", { class: "assignee-picker", role: "group", "aria-label": "Assign to" });
      // People order, @ai first. An agent whose API token was revoked can do no work: it is not
      // offered (P2-FIX-36). One that is on the card already is taken off with its Remove button.
      const candidates = ["ai", ...memberIdsSorted(ctx.session).filter((id) => !ctx.session.isRevoked(id))];
      for (const id of candidates) {
        const label = id === "ai" ? "Any agent (@ai)" : memberLabel(ctx.state, id);
        const check = picker.check(id, "assignee-check", ctx.card.assignees.includes(id), (on) => {
          void ctx.session.send(on ? T_CARD_ASSIGNED : T_CARD_UNASSIGNED, { cardId: ctx.cardId, memberId: id });
        });
        box.append(h("label", "assignee-option", check, h("span", {}, label)));
      }
      body.push(box);
    }
  }

  // The list grows and shrinks with every tick, so it is under the picker: nothing moves under the finger.
  const list = h("ul", "assignee-list");
  for (const id of ctx.card.assignees) {
    // An agent whose token was revoked stays on the card until someone removes it, and says so.
    const name = memberLabel(ctx.state, id, ctx.session.isRevoked);
    const row = h("li", "assignee-row");
    row.append(renderAvatar(memberLabel(ctx.state, id), id), h("span", "assignee-name", name));
    if (ctx.editable) {
      const rm = textButton("Remove", "assignee-remove remove-button", () => {
        void ctx.session.send(T_CARD_UNASSIGNED, { cardId: ctx.cardId, memberId: id });
      }, undefined, `Unassign ${name}`);
      row.append(rm);
    }
    list.append(row);
  }
  if (ctx.card.assignees.length === 0) body.push(h("p", "hint", "Nobody assigned."));
  body.push(list);

  const section = withAction(renderSection("Assignees", ...body), action);
  picker.finish();
  return section;
}
