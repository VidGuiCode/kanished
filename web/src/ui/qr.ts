// QR codes drawn as SVG built only with createElementNS; the modules come from our own encoder
// (D-035). Colours are fixed black on white: QR readers need the contrast in both themes.
import { qrCode } from "./qr-code";
import { svg } from "./svg";

const QUIET_ZONE = 4; // modules

// qrSvg renders text as a QR code SVG. viewBox is (modules per side + 2*QUIET_ZONE) square.
export function qrSvg(text: string): SVGSVGElement {
  const rows = qrCode(text);
  const size = rows.length + QUIET_ZONE * 2;
  let d = "";
  rows.forEach((cells, row) => {
    cells.forEach((dark, col) => {
      if (dark) d += `M ${col + QUIET_ZONE} ${row + QUIET_ZONE} h 1 v 1 h -1 z `;
    });
  });
  return svg(
    "svg",
    { viewBox: `0 0 ${size} ${size}`, role: "img" },
    svg("rect", { x: 0, y: 0, width: size, height: size, fill: "#ffffff" }),
    svg("path", { d: d.trimEnd(), fill: "#000000" }),
  );
}

// qrSvgFile serialises the QR SVG of text into a Blob (image/svg+xml) for download.
export function qrSvgFile(text: string): Blob {
  const xml = new XMLSerializer().serializeToString(qrSvg(text));
  return new Blob([xml], { type: "image/svg+xml" });
}
