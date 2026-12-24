// QR codes drawn as SVG built only with createElementNS; the modules come from our own encoder
// (D-035). Colours are fixed black on white: QR readers need the contrast in both themes.
import { qrCode } from "./qr-code";

const SVG_NS = "http://www.w3.org/2000/svg";
const QUIET_ZONE = 4; // modules

// qrSvg renders text as a QR code SVG. viewBox is (modules per side + 2*QUIET_ZONE) square.
export function qrSvg(text: string): SVGSVGElement {
  const rows = qrCode(text);
  const size = rows.length + QUIET_ZONE * 2;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("role", "img");
  const white = document.createElementNS(SVG_NS, "rect");
  white.setAttribute("x", "0");
  white.setAttribute("y", "0");
  white.setAttribute("width", String(size));
  white.setAttribute("height", String(size));
  white.setAttribute("fill", "#ffffff");
  svg.append(white);
  let d = "";
  rows.forEach((cells, row) => {
    cells.forEach((dark, col) => {
      if (dark) d += `M ${col + QUIET_ZONE} ${row + QUIET_ZONE} h 1 v 1 h -1 z `;
    });
  });
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d.trimEnd());
  path.setAttribute("fill", "#000000");
  svg.append(path);
  return svg;
}

// qrSvgFile serialises the QR SVG of text into a Blob (image/svg+xml) for download.
export function qrSvgFile(text: string): Blob {
  const svg = qrSvg(text);
  const xml = new XMLSerializer().serializeToString(svg);
  return new Blob([xml], { type: "image/svg+xml" });
}
