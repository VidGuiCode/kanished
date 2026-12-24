// How a card section sends its changes (P2-FIX-06): a refused change shows its message as the last
// line of the section, until the next change or another card.
import { announceAlert } from "../../ui/announce";
import { h } from "../../ui/dom";
import type { CardSectionContext } from "./context";
import { onPanelClose, rerenderPanel } from "./panel-host";

export interface SectionSender {
  // send posts one event. onRefused runs first on a local refusal, so the section can put its draft
  // back before the re-render.
  send(ctx: CardSectionContext, type: string, data: Record<string, unknown>, onRefused?: () => void): Promise<boolean>;
  errorLine(): HTMLElement | null;
  reset(): void;
}

// sectionSender makes the sender of one section, once for the page: at most one card panel is open.
export function sectionSender(): SectionSender {
  let error: string | null = null;
  const reset = (): void => {
    error = null;
  };
  onPanelClose(reset);
  return {
    send: async (ctx, type, data, onRefused) => {
      error = null;
      const res = await ctx.session.send(type, data);
      if (res.ok) return true;
      onRefused?.();
      error = res.message;
      announceAlert(error); // spoken once here; the line itself is plain text (P2-FIX-27)
      rerenderPanel();
      return false;
    },
    errorLine: () => (error === null ? null : h("p", { class: "field-error" }, error)),
    reset,
  };
}
