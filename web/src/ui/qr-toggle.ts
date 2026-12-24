// "Show QR code" and the place of the code (Share, the owner key, the personal code). The code is in
// the page only while it shows.
import { h, textButton } from "./dom";
import { qrSvg } from "./qr";

// qrToggle builds the button and the box that the caller puts under it. note is a line below the code,
// label a name of its own for the picture. shown runs every time the code comes up.
export function qrToggle(
  className: string,
  text: string,
  o: { note?: string; label?: string; shown?(): void } = {},
): { button: HTMLButtonElement; box: HTMLElement } {
  const box = h("div", { class: "share-qr" });
  box.style.display = "none";
  const button = textButton("Show QR code", className, () => {
    const show = box.childElementCount === 0;
    box.replaceChildren();
    box.style.display = show ? "" : "none";
    button.textContent = show ? "Hide QR code" : "Show QR code";
    if (!show) return;
    const svg = qrSvg(text);
    if (o.label !== undefined) svg.setAttribute("aria-label", o.label);
    box.append(svg);
    if (o.note !== undefined) box.append(h("p", { class: "hint share-qr-note" }, o.note));
    // In a small window the code can come up below the edge of its dialog.
    box.scrollIntoView?.({ block: "nearest" });
    o.shown?.();
  });
  return { button, box };
}
