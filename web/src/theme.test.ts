// @vitest-environment node
// theme.test.ts (P2-19a, FR-UI-03): theme.css is the only file that names a colour. Every colour
// token has a light and a dark value, every pair the app renders meets WCAG 2.2 AA contrast
// (PRD §7), and native controls are asked to follow the theme too.
// The Node environment gives import.meta.url a file: URL, which is what reading src/ needs.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = new URL("./", import.meta.url);

// The stylesheets are read from disk: jsdom applies no stylesheet, and Vitest replaces every CSS
// import with an empty module, so the rules are checked on the source text.
function stylesheetsIn(dir: URL, prefix: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const entry of readdirSync(dir).sort()) {
    const url = new URL(entry, dir);
    if (statSync(url).isDirectory()) {
      out.push(...stylesheetsIn(new URL(`${entry}/`, dir), `${prefix}${entry}/`));
    } else if (entry.endsWith(".css")) {
      out.push([`${prefix}${entry}`, readFileSync(url, "utf8")]);
    }
  }
  return out;
}

const stylesheets = stylesheetsIn(SRC, "");
const THEME = "theme.css";
const DARK_MEDIA = "@media (prefers-color-scheme: dark)";

function stylesheet(name: string): string {
  const found = stylesheets.find(([file]) => file === name);
  if (found === undefined) throw new Error(`no stylesheet ${name} under src/`);
  return found[1];
}

// Named colours a stylesheet could use instead of a token. transparent, currentColor and inherit
// are allowed.
const NAMED_COLOURS = new Set([
  "aqua", "beige", "black", "blue", "brown", "coral", "crimson", "fuchsia", "gold", "gray",
  "green", "grey", "indigo", "ivory", "khaki", "lime", "maroon", "navy", "olive", "orange",
  "pink", "purple", "red", "salmon", "silver", "tan", "teal", "violet", "wheat", "white",
  "yellow",
]);
const ALLOWED_WORDS = new Set(["transparent", "currentcolor", "inherit"]);

// Tokens that are not a colour: layout, radius, stacking order, and the composite values that need
// transparency (a box-shadow, the dialog backdrop), which a hex colour cannot carry. They live in
// :root only, like the layers. A new token is a colour with a dark value, or it is listed here.
const NON_COLOUR_TOKENS = [
  "--font-sans",
  "--font-mono",
  "--space",
  "--radius-sm",
  "--radius",
  "--radius-lg",
  "--layer-tile",
  "--layer-sticky",
  "--layer-panel",
  "--layer-drag",
  "--layer-menu",
  "--layer-dialog",
  "--layer-toast",
  "--layer-skip-link",
  "--backdrop",
  // P2-FIX-38: the type scale, the 4 px spacing grid, the larger radii and the motion values.
  "--font-display",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--text-lg",
  "--text-xl",
  "--text-2xl",
  "--text-3xl",
  "--leading-tight",
  "--leading",
  "--tracking-tight",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-5",
  "--space-6",
  "--radius-xl",
  "--radius-2xl",
  "--radius-pill",
  "--dur-1",
  "--dur-2",
  "--dur-3",
  "--ease-out",
  "--ease-press",
  // P2-FIX-38: the elevation system, glass and the canvas. Each is a composite that mixes hex ink
  // tokens (--shadow-ink, --highlight, --edge, --glass, --glass-edge, --bg-tint-a/b) with
  // transparent, so it follows the theme without a dark value of its own.
  "--sh-1",
  "--sh-2",
  "--sh-3",
  "--hl-1",
  "--edge-1",
  "--edge-2",
  "--elev-well",
  "--elev-1",
  "--elev-2",
  "--elev-3",
  "--elev-4",
  "--elev-pressed",
  "--elev-accent",
  "--glass-bg",
  "--glass-bg-strong",
  "--glass-border",
  "--canvas",
];

const AA_TEXT = 4.5;
const AA_NON_TEXT = 3;

type Pair = { fg: string; bg: string; min: number; why: string };

const FIXED_PAIRS: readonly Pair[] = [
  ...["--note-yellow", "--note-peach", "--note-mint", "--note-blue", "--note-lilac"].flatMap((bg) =>
    ["--text", "--muted", "--accent-text", "--success", "--danger"].map((fg) => ({
      fg, bg, min: AA_TEXT, why: "card title and metadata on sticky notes",
    })),
  ),
  { fg: "--text", bg: "--bg", min: AA_TEXT, why: "body text" },
  { fg: "--text", bg: "--surface", min: AA_TEXT, why: "text on a column tray" },
  { fg: "--text", bg: "--bg-raised", min: AA_TEXT, why: "text on a card or form surface" },
  { fg: "--text", bg: "--surface-hover", min: AA_TEXT, why: "text on a hovered surface" },
  { fg: "--muted", bg: "--bg", min: AA_TEXT, why: "muted text" },
  { fg: "--muted", bg: "--surface", min: AA_TEXT, why: "muted text on a column tray" },
  { fg: "--muted", bg: "--bg-raised", min: AA_TEXT, why: "muted text on a card or form surface" },
  { fg: "--accent-fg", bg: "--accent", min: AA_TEXT, why: "primary button" },
  { fg: "--accent-fg", bg: "--accent-hover", min: AA_TEXT, why: "primary button hover" },
  { fg: "--accent-text", bg: "--accent-soft", min: AA_TEXT, why: "accent badge, reminder and active control" },
  { fg: "--accent-text", bg: "--bg", min: AA_TEXT, why: "accent link on canvas" },
  { fg: "--accent-text", bg: "--bg-raised", min: AA_TEXT, why: "accent text on raised surface" },
  { fg: "--accent-text", bg: "--surface", min: AA_TEXT, why: "accent text on surface" },
  { fg: "--danger", bg: "--bg", min: AA_TEXT, why: "danger text on canvas" },
  { fg: "--danger", bg: "--bg-raised", min: AA_TEXT, why: "danger text on card surface" },
  { fg: "--danger", bg: "--surface", min: AA_TEXT, why: "danger text on surface" },
  { fg: "--danger", bg: "--danger-soft", min: AA_TEXT, why: "overdue and blocked badge" },
  { fg: "--danger-fg", bg: "--danger", min: AA_TEXT, why: "offline banner and danger button" },
  { fg: "--warning-fg", bg: "--warning-bg", min: AA_TEXT, why: "warning banner and full column count" },
  { fg: "--focus", bg: "--bg", min: AA_NON_TEXT, why: "focus ring on canvas (non-text)" },
  { fg: "--focus", bg: "--bg-raised", min: AA_NON_TEXT, why: "focus ring on raised surface (non-text)" },
  { fg: "--focus", bg: "--surface", min: AA_NON_TEXT, why: "focus ring on column tray (non-text)" },
  // P2-FIX-38: the pairs of the clay, well and glass surfaces.
  { fg: "--text", bg: "--bg-raised-2", min: AA_TEXT, why: "text at the lower end of a clay surface" },
  { fg: "--text", bg: "--field", min: AA_TEXT, why: "text in an input" },
  { fg: "--text", bg: "--glass-solid", min: AA_TEXT, why: "text on a glass layer without blur" },
  { fg: "--text", bg: "--bg-tint-a", min: AA_TEXT, why: "text on the teal glow of the canvas" },
  { fg: "--text", bg: "--bg-tint-b", min: AA_TEXT, why: "text on the ember glow of the canvas" },
  { fg: "--muted", bg: "--bg-raised-2", min: AA_TEXT, why: "muted text at the lower end of a clay surface" },
  { fg: "--muted", bg: "--field", min: AA_TEXT, why: "placeholder and muted text in an input" },
  { fg: "--muted", bg: "--surface-hover", min: AA_TEXT, why: "muted text on a hovered surface" },
  { fg: "--muted", bg: "--glass-solid", min: AA_TEXT, why: "muted text on a glass layer without blur" },
  { fg: "--muted", bg: "--bg-tint-a", min: AA_TEXT, why: "muted text on the teal glow of the canvas" },
  { fg: "--muted", bg: "--bg-tint-b", min: AA_TEXT, why: "muted text on the ember glow of the canvas" },
  { fg: "--accent-fg", bg: "--accent-hi", min: AA_TEXT, why: "primary button, top of its gradient" },
  { fg: "--accent-text", bg: "--glass-solid", min: AA_TEXT, why: "accent text on a glass layer without blur" },
  { fg: "--danger", bg: "--glass-solid", min: AA_TEXT, why: "danger text on a glass layer without blur" },
  { fg: "--success", bg: "--success-soft", min: AA_TEXT, why: "Done badge" },
  { fg: "--success", bg: "--bg-raised", min: AA_TEXT, why: "complete checklist count on a card" },
  { fg: "--success", bg: "--bg-raised-2", min: AA_TEXT, why: "complete checklist count at the lower end of a card" },
  { fg: "--success", bg: "--surface", min: AA_TEXT, why: "success text on a column tray" },
  { fg: "--focus", bg: "--field", min: AA_NON_TEXT, why: "focus ring of an input (non-text)" },
  { fg: "--focus", bg: "--glass-solid", min: AA_NON_TEXT, why: "focus ring on a glass layer (non-text)" },
  { fg: "--border-control", bg: "--bg", min: AA_NON_TEXT, why: "outline of an input on the canvas (non-text)" },
  { fg: "--border-control", bg: "--bg-raised", min: AA_NON_TEXT, why: "outline of an input on a card (non-text)" },
  { fg: "--border-control", bg: "--surface", min: AA_NON_TEXT, why: "outline of an input on a column tray (non-text)" },
  { fg: "--border-control", bg: "--field", min: AA_NON_TEXT, why: "outline of an input against its own fill (non-text)" },
  { fg: "--border-control", bg: "--glass-solid", min: AA_NON_TEXT, why: "outline of an input on a glass layer (non-text)" },
  { fg: "--brand-spark", bg: "--bg-raised", min: AA_NON_TEXT, why: "the ember dot on a clay surface (non-text)" },
  { fg: "--brand-spark", bg: "--warning-bg", min: AA_NON_TEXT, why: "the ember dot on the warning tint (non-text)" },
];

// stripComments blanks comments but keeps every newline, so an offset in the result stays an offset
// in the file and an error can name its line.
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

function blockAfter(css: string, selector: RegExp, from: number, what: string): string {
  selector.lastIndex = from;
  const match = selector.exec(css);
  if (match?.[1] === undefined) throw new Error(`${THEME}: no ${what} block`);
  return match[1];
}

const ROOT_BLOCK = /:root\s*\{([^}]*)\}/g;

function tokens(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const [, name, value] = match;
    if (name === undefined || value === undefined) continue;
    out.set(name, value.trim());
  }
  return out;
}

const themeCss = stripComments(stylesheet(THEME));
const darkStart = themeCss.indexOf(DARK_MEDIA);
const light = tokens(blockAfter(themeCss, ROOT_BLOCK, 0, ":root"));
const dark =
  darkStart < 0
    ? new Map<string, string>()
    : tokens(blockAfter(themeCss, ROOT_BLOCK, darkStart, "dark"));

// luminance is the WCAG relative luminance of a 6-digit hex colour.
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255);
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

// contrast is the WCAG contrast ratio between two colours (1 to 21).
function contrast(a: string, b: string): number {
  const high = Math.max(luminance(a), luminance(b));
  const low = Math.min(luminance(a), luminance(b));
  return (high + 0.05) / (low + 0.05);
}

// chipPairs pairs every --<prefix>-<name>-fg token with its -bg token.
function chipPairs(prefix: string): Pair[] {
  const out: Pair[] = [];
  for (const name of light.keys()) {
    if (!name.startsWith(`--${prefix}-`) || !name.endsWith("-bg")) continue;
    out.push({ fg: `${name.slice(0, -3)}-fg`, bg: name, min: AA_TEXT, why: `${prefix} chip` });
  }
  return out.sort((a, b) => a.bg.localeCompare(b.bg));
}

// rawColourIn finds a colour in a declaration value, with var() references and quoted font names
// out of the way.
function rawColourIn(value: string): string | null {
  const bare = value.replace(/var\([^)]*\)/g, " ").replace(/"[^"]*"|'[^']*'/g, " ");
  const hex = /#[0-9a-fA-F]{3,8}\b/.exec(bare);
  if (hex !== null) return hex[0];
  const fn = /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.exec(bare);
  if (fn !== null) return fn[0];
  for (const word of bare.match(/[a-zA-Z]+/g) ?? []) {
    const lower = word.toLowerCase();
    if (NAMED_COLOURS.has(lower) && !ALLOWED_WORDS.has(lower)) return word;
  }
  return null;
}

describe("theme.css", () => {
  it("defines every colour token as 6-digit hex in the light and the dark block", () => {
    expect(light.size).toBeGreaterThan(20);
    expect(dark.size).toBeGreaterThan(20);

    for (const name of NON_COLOUR_TOKENS) {
      expect(light.has(name), `${name} is listed as a non-colour but theme.css has no such token`)
        .toBe(true);
    }

    for (const [name, value] of light) {
      if (NON_COLOUR_TOKENS.includes(name)) {
        // A composite value may hold a colour (a shadow, the backdrop); a bare colour is a colour
        // token and needs a dark value.
        expect(/^#[0-9a-fA-F]{3,8}$/.test(value), `${name} is a bare colour, not a composite`)
          .toBe(false);
        expect(dark.has(name), `${name} is not a colour yet it has a dark value`).toBe(false);
        continue;
      }
      expect(value, `${name} is neither a 6-digit hex colour nor listed in NON_COLOUR_TOKENS`)
        .toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark.get(name), `${name} is a colour token with no value in the dark block`)
        .toMatch(/^#[0-9a-f]{6}$/i);
    }

    for (const name of dark.keys()) {
      expect(light.has(name), `${name} is set in the dark block only`).toBe(true);
    }
  });

  it("asks for native dark controls", () => {
    expect(themeCss).toContain("color-scheme: light dark");
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    expect(html).toContain('name="color-scheme" content="light dark"');
  });

  it("keeps the QR code black on white in both themes", () => {
    expect(light.get("--qr-fg")).toBe("#000000");
    expect(light.get("--qr-bg")).toBe("#ffffff");
    expect(dark.get("--qr-fg")).toBe("#000000");
    expect(dark.get("--qr-bg")).toBe("#ffffff");
  });

  it("meets WCAG AA contrast for every pair in both themes", () => {
    const labels = chipPairs("label");
    const priorities = chipPairs("priority");
    expect(labels).toHaveLength(9);
    expect(priorities).toHaveLength(4);
    const pairs = [...FIXED_PAIRS, ...labels, ...priorities];
    const themes: ReadonlyArray<[string, Map<string, string>]> = [
      ["light", light],
      ["dark", dark],
    ];

    for (const [theme, map] of themes) {
      for (const pair of pairs) {
        const fg = map.get(pair.fg);
        const bg = map.get(pair.bg);
        if (fg === undefined || bg === undefined) {
          throw new Error(`${pair.why}: ${pair.fg}/${pair.bg} is missing in the ${theme} theme`);
        }
        const ratio = contrast(fg, bg);
        const message =
          `${pair.why}: ${pair.fg} ${fg} on ${pair.bg} ${bg} (${theme}) is ` +
          `${ratio.toFixed(2)}:1, needs ${pair.min}:1`;
        expect(Number(ratio.toFixed(2)), message).toBeGreaterThanOrEqual(pair.min);
      }
    }
  });

  it("the papers of the columns are told apart in both themes (P3-FIX-11)", () => {
    const papers = ["yellow", "peach", "mint", "blue", "lilac"];
    const rgb = (hex: string): number[] => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
    for (const [theme, map] of [["light", light], ["dark", dark]] as const) {
      papers.forEach((a, i) => {
        for (const b of papers.slice(i + 1)) {
          const [x, y] = [a, b].map((name) => rgb(map.get(`--note-${name}`) ?? ""));
          const distance = Math.hypot(...(x ?? []).map((v, at) => v - (y?.[at] ?? 0)));
          expect(distance, `${a} and ${b} (${theme})`).toBeGreaterThan(12);
        }
      });
    }
  });

  // A glass layer is the --glass ink at a strength over whatever is behind it (P2-FIX-38). The
  // strength is read from the token, so the check follows the stylesheet. mixOver is what the
  // browser paints: each channel of the ink at that share plus the rest of the ground.
  function mixOver(ink: string, ground: string, share: number): string {
    const channel = (hex: string, at: number): number => parseInt(hex.slice(at, at + 2), 16);
    return `#${[1, 3, 5]
      .map((at) => Math.round(channel(ink, at) * share + channel(ground, at) * (1 - share)).toString(16).padStart(2, "0"))
      .join("")}`;
  }

  function glassShare(token: string): number {
    const share = /var\(--glass\)\s+(\d+)%/.exec(light.get(token) ?? "")?.[1];
    if (share === undefined) throw new Error(`${token} does not mix --glass at a percentage`);
    return Number(share) / 100;
  }

  it("mixes two colours as the browser does: the known results of three mixes (P2-FIX-38)", () => {
    // By hand: half of ff and half of 00 is 7f.8, rounded to 80; a share of 1 is the ink itself.
    expect(mixOver("#ffffff", "#000000", 0.5)).toBe("#808080");
    expect(mixOver("#123456", "#abcdef", 1)).toBe("#123456");
    expect(mixOver("#123456", "#abcdef", 0)).toBe("#abcdef");
  });

  it("text on glass meets AA over every surface the board can show behind it (P2-FIX-38)", () => {
    const themes: ReadonlyArray<[string, Map<string, string>]> = [
      ["light", light],
      ["dark", dark],
    ];
    const strengths: ReadonlyArray<[string, number]> = [
      ["--glass-bg", glassShare("--glass-bg")],
      ["--glass-bg-strong", glassShare("--glass-bg-strong")],
    ];
    expect(strengths[0]?.[1]).toBeGreaterThan(0.5);
    // The strong layer is never weaker; without a blur both are solid (P2-FIX-50).
    expect(strengths[1]?.[1]).toBeGreaterThanOrEqual(strengths[0]?.[1] ?? 1);
    let cases = 0;
    for (const [theme, map] of themes) {
      const ink = map.get("--glass");
      if (ink === undefined) throw new Error(`no --glass in the ${theme} theme`);
      for (const [token, share] of strengths) {
        for (const behind of ["--bg", "--bg-tint-a", "--bg-tint-b", "--surface", "--bg-raised", "--bg-raised-2"]) {
          const ground = map.get(behind);
          if (ground === undefined) throw new Error(`no ${behind} in the ${theme} theme`);
          const glass = mixOver(ink, ground, share);
          for (const fg of ["--text", "--muted", "--accent-text", "--danger"]) {
            const colour = map.get(fg);
            if (colour === undefined) throw new Error(`no ${fg} in the ${theme} theme`);
            const ratio = contrast(colour, glass);
            cases++;
            expect(Number(ratio.toFixed(2)), `${fg} ${colour} on ${token} over ${behind} (${glass}, ${theme}): ${ratio.toFixed(2)}:1`)
              .toBeGreaterThanOrEqual(AA_TEXT);
          }
        }
      }
    }
    expect(cases).toBe(96);
  });

  // The colour dots of the Labels panel, in the order it shows them (LABEL_COLORS).
  const SWATCH_ROW = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

  // A dot is a sample of the label it gives (P2-FIX-36): the chip's fill inside a ring of the
  // chip's text colour. expectRingsStandOut checks one theme's row: every ring is ≥ 3:1 against
  // the panel background (--bg) and against the dot's own fill. The dots no longer differ from
  // their neighbours by lightness — chips of different colours do not either — so the panel
  // writes the name of the chosen colour after the row (views/labels.test.ts).
  function expectRingsStandOut(theme: string, map: Map<string, string>): void {
    const panel = map.get("--bg");
    if (panel === undefined) throw new Error(`no --bg in the ${theme} theme`);
    for (const name of SWATCH_ROW) {
      const ring = map.get(`--label-${name}-fg`);
      const fill = map.get(`--label-${name}-bg`);
      if (ring === undefined || fill === undefined) throw new Error(`no --label-${name} colours in the ${theme} theme`);
      const onPanel = contrast(ring, panel);
      expect(Number(onPanel.toFixed(2)), `${theme}: the ${name} ring ${ring} on the panel ${panel}: ${onPanel.toFixed(2)}:1`)
        .toBeGreaterThanOrEqual(AA_NON_TEXT);
      const onFill = contrast(ring, fill);
      expect(Number(onFill.toFixed(2)), `${theme}: the ${name} ring ${ring} on its fill ${fill}: ${onFill.toFixed(2)}:1`)
        .toBeGreaterThanOrEqual(AA_NON_TEXT);
    }
  }

  it("dark colour dots: the ring of every dot stands out from the panel and from its fill (P2-FIX-36)", () => {
    expectRingsStandOut("dark", dark);
  });

  it("light colour dots: the ring of every dot stands out from the panel and from its fill (P2-FIX-36)", () => {
    expectRingsStandOut("light", light);
  });

  it("measures contrast as WCAG does: the known ratios of three colour pairs (P2-FIX-27)", () => {
    // The two tests above rest on contrast(); these values come from the WCAG formula by hand.
    expect(Number(contrast("#000000", "#ffffff").toFixed(2))).toBe(21);
    expect(Number(contrast("#ffffff", "#ffffff").toFixed(2))).toBe(1);
    // #767676 is the well-known darkest gray that still gives 4.5:1 on white (4.54).
    expect(Number(contrast("#767676", "#ffffff").toFixed(2))).toBe(4.54);
  });

  it("every colour dot has the two colours of the chip it gives, and no colour of its own (P2-FIX-36)", () => {
    const app = stripComments(stylesheet("app.css"));
    for (const name of SWATCH_ROW) {
      expect(app, name).toContain(`.swatch-${name} { background: var(--label-${name}-bg); border-color: var(--label-${name}-fg); }`);
      // Gray is the default of the chip rule itself; every other colour has its own rule.
      if (name !== "gray") {
        expect(app, name).toContain(`.label-chip[data-color="${name}"] { background: var(--label-${name}-bg); color: var(--label-${name}-fg); }`);
      }
    }
    expect(app).not.toContain("--swatch-");
    expect(stripComments(stylesheet("theme.css"))).not.toContain("--swatch-");
  });

  // ruleBody is the declarations of the rule with exactly this selector (comments stripped).
  const ruleBody = (css: string, selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
    if (body === undefined) throw new Error(`no rule ${selector}`);
    return body;
  };

  it("every Archived row has the same two lines, on a piece of paper of its own (P2-FIX-36, P2-FIX-54)", () => {
    const app = stripComments(stylesheet("app.css"));
    const row = ruleBody(app, ".archived-row");
    expect(row).toContain("display: grid");
    expect(row).toContain("grid-template-columns: minmax(0, 1fr) auto");
    expect(row).toContain("border: 1px solid var(--border)");
    expect(row).toContain("background: var(--bg-raised)");
    expect(ruleBody(app, ".archived-list")).toContain("gap: var(--space-2)");
    // The title has the first line for itself, whatever its length.
    expect(ruleBody(app, ".archived-card")).toContain("grid-column: 1 / -1");
    expect(ruleBody(app, ".archived-card")).not.toContain("max-width");
  });

  it("the time and the via note of a history line never break in the middle (P2-FIX-36)", () => {
    const app = stripComments(stylesheet("app.css"));
    expect(ruleBody(app, ".line-when")).toContain("white-space: nowrap");
    expect(ruleBody(app, ".activity-when")).toContain("display: block");
    expect(ruleBody(app, ".activity-line .line-sep")).toContain("display: none");
  });

  it("no text in the app is smaller than 12 px (P2-FIX-34)", () => {
    const css = stripComments(stylesheet("app.css"));
    const small: string[] = [];
    let count = 0;
    for (const match of css.matchAll(/font-size\s*:\s*([^;}]+)/g)) {
      const value = (match[1] ?? "").replace("!important", "").trim();
      count++;
      const rem = /^([0-9.]+)rem$/.exec(value);
      const em = /^([0-9.]+)em$/.exec(value);
      const px = /^([0-9.]+)px$/.exec(value);
      // em is relative to the parent: only a factor below 1 on small text could go under, and the
      // sheet uses none below 0.85 (on body-size text). rem and px are absolute.
      if (rem !== null && Number(rem[1]) < 0.75) small.push(value);
      else if (px !== null && Number(px[1]) < 12) small.push(value);
      else if (em !== null && Number(em[1]) < 0.85) small.push(value);
      else if (rem === null && em === null && px === null && value !== "inherit" && !value.startsWith("var(")) {
        small.push(`unknown unit: ${value}`);
      }
    }
    expect(count).toBeGreaterThan(20); // the pattern still finds the rules
    expect(small, small.join(", ")).toEqual([]);
  });

  it("a chosen menu option shows a tick, hung on aria-checked (P2-FIX-34)", () => {
    const css = stripComments(stylesheet("app.css"));
    // One rule for the tile, column and filter menus: no menu draws its own mark.
    expect(css).toMatch(/\.menu-item\[aria-checked="true"\]::before\s*\{[^}]*border:\s*solid var\(--accent-text\)/);
    expect(css).toMatch(/\.menu-item\[aria-checked\]\s*\{[^}]*grid-template-columns/);
  });

  it("one rule gives every small remove action its look, quiet until it is pointed at (P2-FIX-35)", () => {
    const css = stripComments(stylesheet("app.css"));
    const rule = /(?:^|\})\s*\.remove-button\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("background: transparent;");
    expect(rule).toContain("color: var(--muted);");
    expect(rule).toContain("border: 1px solid transparent;"); // no outline at rest (P2-FIX-50)
    // Under a pointer that rests and with the keyboard on it: the same look (P2-FIX-50).
    for (const state of [/\.remove-button:hover:not\(:disabled\)\s*\{([^}]*)\}/, /\.remove-button:focus-visible\s*\{([^}]*)\}/]) {
      const hot = state.exec(css)?.[1] ?? "";
      expect(hot).toContain("color: var(--danger);");
      expect(hot).toContain("border-color: var(--danger);");
    }
    // No remove action sizes itself: the rules of the single classes keep at most a margin.
    for (const own of ["date-clear", "assignee-remove", "link-delete", "dep-remove", "comment-delete"]) {
      for (const match of css.matchAll(new RegExp(`(?:^|[},])\\s*\\.${own}\\s*\\{([^}]*)\\}`, "g"))) {
        expect(match[1], own).not.toMatch(/font-size|padding|border|background|color/);
      }
    }
  });

  it("a Markdown heading is smaller than a section heading of the card, whatever its level (P2-FIX-35)", () => {
    const css = stripComments(stylesheet("app.css"));
    const rem = (selector: RegExp): number => {
      const block = selector.exec(css)?.[1] ?? "";
      const size = /font-size:\s*([0-9.]+)rem/.exec(block)?.[1];
      if (size === undefined) throw new Error(`no font-size for ${selector}`);
      return Number(size);
    };
    const section = rem(/(?:^|\})\s*\.card-panel h3\s*\{([^}]*)\}/);
    const all = rem(/\.md h1,\s*\.md h2,\s*\.md h3,\s*\.md h4,\s*\.md h5,\s*\.md h6\s*\{([^}]*)\}/);
    const h1 = rem(/(?:^|\})\s*\.md h1\s*\{([^}]*)\}/);
    expect(section).toBe(1);
    expect(h1).toBeLessThan(section);
    expect(all).toBeLessThanOrEqual(h1);
    expect(all).toBeGreaterThanOrEqual(0.75);
  });

  it("lists have one style in a description and in a comment (P2-FIX-35)", () => {
    const css = stripComments(stylesheet("app.css"));
    expect(css).toMatch(/(?:^|\})\s*\.md ul\s*\{\s*list-style: disc;\s*\}/);
    expect(css).toMatch(/\.md ol\s*\{\s*list-style: decimal;\s*\}/);
  });

  it("the backdrop of a covered drawer does not dim, and nothing pays for a blur behind an opaque layer (P2-FIX-35, P2-FIX-49)", () => {
    const css = stripComments(stylesheet("app.css"));
    expect(css).toMatch(/\.drawer-backdrop\.is-covered\s*\{\s*background: transparent;\s*\}/);
    // It must come after every other background of the backdrop to win at the same weight.
    expect(css.lastIndexOf(".drawer-backdrop {")).toBeGreaterThan(-1);
    expect(css.indexOf(".drawer-backdrop.is-covered")).toBeGreaterThan(css.lastIndexOf(".drawer-backdrop {"));
    expect(css).not.toContain("backdrop-filter");
    expect(css).not.toContain(".drawer-backdrop ~ .drawer-backdrop");
  });

  it("names no colour outside theme.css", () => {
    const others = stylesheets.filter(([name]) => name !== THEME);
    expect(others.map(([name]) => name)).toContain("app.css");

    const offenders: string[] = [];
    for (const [name, source] of others) {
      const css = stripComments(source);
      for (const match of css.matchAll(/(?:^|[;{])\s*([-a-zA-Z][-a-zA-Z0-9]*)\s*:\s*([^;{}]+)/g)) {
        const [whole, property, value] = match;
        if (whole === undefined || property === undefined || value === undefined) continue;
        const found = rawColourIn(value);
        if (found === null) continue;
        const line = css.slice(0, match.index).split("\n").length;
        offenders.push(`${name}:${line} ${property}: ${value.trim()} (${found})`);
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
