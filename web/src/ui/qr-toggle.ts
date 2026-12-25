// "Show QR code" and the place of the code (Share, the owner key, the personal code). The code is in
// the page only while it shows.
import { h, textButton } from "./dom";
import { qrSvg } from "./qr";

// qrToggle builds the button and the box that the caller puts under it. label is the name of the picture for a
// screen reader, note a line below it. shown runs every time the code comes up.
export function qrToggle(
  className: string,
  text: string,
  label: string,
  o: { note?: string; shown?(): void } = {},
): { button: HTMLButtonElement; box: HTMLElement } {
  const box = h("div", "share-qr");
  box.style.display = "none";
  const button = textButton("Show QR code", className, () => {
    const show = box.childElementCount === 0;
    box.replaceChildren();
    box.style.display = show ? "" : "none";
    button.textContent = show ? "Hide QR code" : "Show QR code";
    if (!show) return;
    const svg = qrSvg(text);
    svg.setAttribute("aria-label", label);
    box.append(svg);
    if (o.note !== undefined) box.append(h("p", "hint share-qr-note", o.note));
    // In a small window the code can come up below the edge of its dialog.
    box.scrollIntoView?.({ block: "nearest" });
    o.shown?.();
  });
  return { button, box };
}
