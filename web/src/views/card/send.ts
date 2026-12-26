// How a card section sends its changes (P2-FIX-06): a refused change shows its message as the last
// line of the section, until the next change or another card. A section that adds something keeps the
// typed text as a draft until it is sent.
import { announceAlert } from "../../ui/announce";
import { h } from "../../ui/dom";
import type { Attrs } from "../../ui/dom";
import type { FieldErrorSlot } from "../../ui/field-error";
import { refocus } from "../../ui/focus-keep";
import type { CardSectionContext } from "./context";
import { clearDraft, getDraft, setDraft } from "./drafts";
import { isShownCard, onPanelClose, rerenderPanel } from "./panel-host";

export interface SectionSender {
  // send posts one event. onRefused runs first on a local refusal, so the section can put its draft
  // back before the re-render.
  send(ctx: CardSectionContext, type: string, data: Record<string, unknown>, onRefused?: () => void): Promise<boolean>;
  // sendForm sends what stands in the fields of an add form (by the names of their drafts) and empties
  // them; the first one keeps the focus. A refusal gives the texts back (P2-FIX-04a).
  sendForm(ctx: CardSectionContext, button: HTMLButtonElement, fields: Record<string, DraftField>, type: string, data: Record<string, unknown>, onRefused?: () => void): Promise<void>;
  errorLine(): HTMLElement | null;
  form: FieldErrorSlot; // the message of the section's add form
}

type DraftField = HTMLInputElement | HTMLTextAreaElement;

// draftField is a field that keeps what is typed as a draft of the card (drafts.ts).
export function draftField<K extends "input" | "textarea">(ctx: CardSectionContext, field: string, tag: K, attrs: Attrs): HTMLElementTagNameMap[K] {
  const input = h(tag, attrs);
  input.value = getDraft(ctx.session, ctx.cardId, field) ?? "";
  input.addEventListener("input", () => setDraft(ctx.session, ctx.cardId, field, input.value));
  return input;
}

// sectionSender makes the sender of one section, once for the page: at most one card panel is open.
export function sectionSender(): SectionSender {
  let error: string | null = null;
  const form = { message: "" };
  onPanelClose(() => {
    error = null;
    form.message = "";
  });
  const send: SectionSender["send"] = async (ctx, type, data, onRefused) => {
    error = null;
    const res = await ctx.session.send(type, { cardId: ctx.cardId, ...data });
    if (res.ok) return true;
    onRefused?.();
    if (isShownCard(ctx.cardId)) error = res.message;
    announceAlert(res.message); // spoken once here; the line itself is plain text (P2-FIX-27)
    rerenderPanel();
    return false;
  };
  return {
    send,
    sendForm: async (ctx, button, fields, type, data, onRefused) => {
      const { session, cardId } = ctx;
      const inputs = Object.entries(fields);
      const typed = inputs.map(([field, input]) => [field, input.value] as const);
      for (const [field, input] of inputs) {
        input.value = "";
        clearDraft(session, cardId, field);
      }
      button.disabled = true;
      const ok = await send(ctx, type, data, () => {
        onRefused?.();
        if (typed.some(([field]) => getDraft(session, cardId, field) !== undefined)) return;
        for (const [field, value] of typed) setDraft(session, cardId, field, value);
      });
      button.disabled = false;
      if (ok) refocus(null, inputs[0]?.[1].dataset.focusKey ?? "");
    },
    errorLine: () => (error === null ? null : h("p", "field-error", error)),
    form,
  };
}
