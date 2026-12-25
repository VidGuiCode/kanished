// The "This link was replaced" page (P2-18, FR-LINK-05): shown when a link no longer works because
// the owner reset it. It never offers to retry the old link — it cannot work again — and it lets the
// reader drop the dead record from this device (the record holds the room key, so keeping it is a
// choice, not an accident). The layout is the one of every error page (views/error-page.ts).
import { textButton } from "../ui/dom";
import { renderErrorPage } from "./error-page";

export type LinkReplacedOpts = {
  roomName: string; // "" → "this room"
  navigate(path: string): void;
  remove(): void | Promise<void>; // drops the device record of this room
  removeLabel?: string; // when removing does more than that
  ask?(): Promise<boolean> | null; // asks before that; null: nothing to ask
};

// renderLinkReplaced renders the replaced-link state into root and returns its box.
export function renderLinkReplaced(root: HTMLElement, o: LinkReplacedOpts): HTMLElement {
  const name = o.roomName === "" ? "this room" : `“${o.roomName}”`;
  const go = async (): Promise<void> => {
    await o.remove();
    o.navigate("/");
  };
  const remove = textButton(o.removeLabel ?? "Remove from this device", "link-replaced-remove secondary-button", () => {
    const asked = o.ask?.() ?? null;
    if (asked === null) void go();
    else void asked.then((yes) => (yes ? go() : undefined));
  });
  const box = renderErrorPage({
    title: "This link was replaced",
    text: `The owner of ${name} reset this link, so it no longer opens the room. Ask the owner for the new link.`,
    actions: [remove],
    onBack: () => o.navigate("/"),
    className: "link-replaced",
    backClassName: "link-replaced-back",
  });
  root.append(box);
  return box;
}
