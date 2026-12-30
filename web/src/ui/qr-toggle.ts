// "Show QR code" and the place of the code (Share, the owner key, the personal code). The code is in
// the page only while it shows.
import { h, textButton } from "./dom";
import { qrSvg } from "./qr";

// qrToggle builds the button and the box that the caller puts under it. label is the name of the picture for a
// screen reader, note a line below it. shown runs every time the code comes up. text can be asked for each time.
export function qrToggle(
  className: string,
  text: string | (() => Promise<string>),
  label: string,
  o: { access?: string; note?: string; shown?(): void } = {},
): { button: HTMLButtonElement; box: HTMLElement } {
  const box = h("div", "share-qr");
  box.style.display = "none";
  const button = textButton("Show QR code", className, async () => {
    const show = box.childElementCount === 0;
    box.replaceChildren();
    box.style.display = show ? "" : "none";
    button.textContent = show ? "Hide QR code" : "Show QR code";
    name();
    if (!show) return;
    const now = typeof text === "string" ? text : await text();
    // Hidden again, or shown by a second press, while the text was on its way.
    if (box.style.display === "none" || box.childElementCount > 0) return;
    const svg = qrSvg(now);
    svg.setAttribute("aria-label", label);
    box.append(svg);
    if (o.note !== undefined) box.append(h("p", "hint share-qr-note", o.note));
    // In a small window the code can come up below the edge of its dialog.
    box.scrollIntoView?.({ block: "nearest" });
    o.shown?.();
  });
  function name(): void {
    if (o.access) button.setAttribute("aria-label", `${button.textContent} for ${o.access}`);
  }
  name();
  return { button, box };
}
