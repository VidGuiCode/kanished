// a11y.ts (P5-06): check looks at an open page with axe-core. a11y.spec.ts calls it on the pages, panels, menus and dialogs;
// ai-access.spec.ts does it for a connected AI app, because the server takes only 10 new connections a day.
import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { NodeResult, Result, RunOptions } from "axe-core";

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
// axe gives up on text near a decoration of CSS (the corner of a card), on a single sign and on "⋯". With these options
// it measures them too, against the ground of the element.
const OPTIONS = { checks: { "color-contrast": { options: { ignorePseudo: true, ignoreLength: true, ignoreUnicode: false } } } } as RunOptions;

const at = (node: NodeResult): string => node.target.join(" ");
const nodesOf = (rules: Result[], id: string): NodeResult[] => rules.filter((rule) => rule.id === id).flatMap((rule) => rule.nodes);
const say = (id: string, node: NodeResult): string =>
  `${node.impact} ${id}: ${at(node)} (${[...node.any, ...node.all, ...node.none].map((c) => c.message).join("; ")})`;

// inTheMiddle checks one rule again for the controls that axe could not judge, with each of them in the middle of its
// panel: a bar that stays in view can lie over a part of it. It returns what is wrong then, or still not decided.
async function inTheMiddle(page: Page, id: string, nodes: NodeResult[]): Promise<string[]> {
  if (nodes.length === 0) return [];
  const found: string[] = [];
  const places = await page.evaluateHandle(() => [...document.querySelectorAll("*")].map((el) => [el, el.scrollLeft, el.scrollTop] as const));
  for (let left = nodes.map(at), first = left.shift(); first !== undefined; first = left.shift()) {
    await page.locator(first).evaluate((el) => {
      window.scrollTo(0, 0); // a control of the bar at the top has nothing under it there
      el.scrollIntoView({ block: "center", inline: "nearest" });
    });
    const axe = new AxeBuilder({ page }).options(OPTIONS).withRules([id]);
    for (const target of [first, ...left]) axe.include(target);
    const { passes, violations, incomplete } = await axe.analyze();
    found.push(...[...nodesOf(violations, id), ...nodesOf(incomplete, id)].filter((node) => at(node) === first).map((node) => say(id, node)));
    const good = nodesOf(passes, id).map(at);
    left = left.filter((target) => !good.includes(target));
  }
  await places.evaluate((all) => {
    for (const [el, x, y] of all) if (el.scrollLeft !== x || el.scrollTop !== y) el.scrollTo({ left: x, top: y, behavior: "instant" });
  });
  return found;
}

// clearView takes away what axe cannot see through and nobody would miss: the shade at the lower edge of a menu that
// scrolls, and the end of the board's box, which a longer page (API tokens) goes past. off puts both back.
const clearView = (page: Page, on: boolean): Promise<void> =>
  page.evaluate((isOn) => {
    for (const menu of document.querySelectorAll<HTMLElement>(".menu")) menu.style.backgroundImage = isOn ? "none" : "";
    const longPage = document.querySelector<HTMLElement>("#app:has(.tokens-page)");
    if (longPage) longPage.style.height = isOn ? "auto" : "";
  }, on);

// undecided returns the texts whose contrast axe did not decide. What lies under an open menu or dialog is not among
// them: it is checked before that opens. Neither are the lines of Activity on a phone, where the large targets of the
// card names lie over the lines beside them: the same lines are decided in a wide window.
async function undecided(page: Page, incomplete: Result[]): Promise<NodeResult[]> {
  const nodes = nodesOf(incomplete, "color-contrast");
  const counts = await page.evaluate((targets) => {
    const top = [...document.querySelectorAll(".dialog, .menu")].at(-1) ?? document;
    return targets.map((target) => {
      const el = document.querySelector(target);
      return top.contains(el) && !(el?.closest(".activity-line") && window.innerWidth <= 640);
    });
  }, nodes.map(at));
  return nodes.filter((_, i) => counts[i]);
}

// check looks at what is on screen, in both themes. The page itself is never wider than the window.
export async function check(page: Page, what: string): Promise<void> {
  // Not innerWidth: a phone zooms out until a page that is too wide fits, and innerWidth grows with it.
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${what} is wider than the window`).toBeLessThanOrEqual(0);
  // axe makes the Firefox of Playwright crash, at some pages every second time. Chromium and WebKit do its checks.
  if (page.context().browser()?.browserType().name() === "firefox") return;
  await clearView(page, true);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations, incomplete } = await new AxeBuilder({ page }).options(OPTIONS).withTags(WCAG).analyze();
    const found = violations.filter(({ id }) => id !== "target-size").flatMap(({ id, nodes }) => nodes.map((node) => say(id, node)));
    found.push(...(await inTheMiddle(page, "target-size", nodesOf(violations, "target-size"))));
    found.push(...(await inTheMiddle(page, "color-contrast", await undecided(page, incomplete))));
    expect.soft(found, `${what}, ${colorScheme}`).toEqual([]);
  }
  await clearView(page, false);
}
