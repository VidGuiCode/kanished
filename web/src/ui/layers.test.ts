import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listen } from "../listen";
import { waitUntil } from "../testutil/wait";
import { addLayer, countLayers, leavePage, onPage } from "./layers";

// The page's own entry is /page, and before it stands /before.
const press = (): void => void window.dispatchEvent(new Event("click"));
const task = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const mark = (): unknown => (history.state as { kanishedLayer?: number } | null)?.kanishedLayer ?? 0;

let heard: string[] = []; // the steps that reach the router, which listens later than ui/layers.ts
let stop = (): void => {};
let closers: (() => void)[] = [];
let shut: string[] = [];

// layer opens a layer that notes its close, as the dialogs and drawers do. then: what its close opens or does.
function layer(name: string, then?: () => void): () => void {
  let isOpen = true;
  const close = (): void => {
    if (!isOpen) return;
    isOpen = false;
    gone();
    shut.push(name);
    then?.();
  };
  const gone = addLayer(close);
  closers.push(close);
  return close;
}

async function step(go: () => void): Promise<void> {
  const stepped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true, capture: true }));
  go();
  await stepped;
  await task();
}

beforeEach(async () => {
  heard = [];
  shut = [];
  history.pushState(null, "", "/before");
  history.pushState(null, "", "/page");
  addLayer(() => {})(); // the file looks where it is
  await task();
  stop = listen(window, "popstate", () => heard.push(location.pathname));
});

afterEach(async () => {
  for (const close of closers.reverse()) close();
  closers = [];
  await waitUntil(() => mark() === 0, "the page's own entry");
  stop();
});

describe("Back and the open layers (P3-FIX-12)", () => {
  it("each layer has an entry with a number, and Back closes the one on top", async () => {
    history.replaceState({ own: "x" }, "");
    press();
    const { length } = history;
    layer("card");
    await task();
    layer("panel");
    await task();
    expect([history.length, history.state, location.href]).toEqual([length + 2, { own: "x", kanishedLayer: 2 }, `${location.origin}/page`]);
    await step(() => history.back());
    expect([shut, mark()]).toEqual([["panel"], 1]);
    await step(() => history.back());
    expect([shut, history.state]).toEqual([["panel", "card"], { own: "x" }]);
    expect(heard).toEqual([]); // the page was not rendered again
    await step(() => history.back());
    expect(heard).toEqual(["/before"]);
  });

  it("two steps at once close two layers, the top one first", async () => {
    press();
    layer("card");
    layer("question");
    await task();
    await step(() => history.go(-2));
    expect(shut).toEqual(["question", "card"]);
  });

  it("a layer that closes by itself takes its entry along", async () => {
    press();
    const close = layer("card");
    await task();
    await step(close);
    expect([mark(), shut, heard]).toEqual([0, ["card"], []]);
    await step(() => history.back());
    expect(heard).toEqual(["/before"]);
  });

  it("a layer that opens another one in its place, or opens for a moment, changes nothing", async () => {
    press();
    const { length } = history;
    layer("moment")();
    await task();
    expect(history.length).toBe(length);
    const close = layer("menu", () => layer("dialog"));
    await task();
    close();
    await task();
    expect([history.length, mark()]).toEqual([length + 1, 1]);
    await step(() => history.back());
    expect(shut).toEqual(["moment", "menu", "dialog"]);
  });

  it("a layer that opens while the page steps back stays open and gets its entry", async () => {
    press();
    const close = layer("first");
    await task();
    await step(() => {
      close();
      setTimeout(() => layer("second"), 0);
    });
    expect([shut, mark()]).toEqual([["first"], 1]);
  });

  // Chrome counts neither a finger that scrolls nor these keys as a press.
  it.each<[string, () => Event]>([
    ["press", () => new Event("click")],
    ["key", () => new KeyboardEvent("keydown", { key: "Tab" })],
  ])("a question that Back brings up stays, and gets its entry with the next %s", async (_, input) => {
    press();
    layer("code", () => layer("keep it?"));
    await task();
    await step(() => history.back());
    expect([shut, mark()]).toEqual([["code"], 0]);
    window.dispatchEvent(new Event("pointerdown"));
    for (const key of ["Escape", "Alt", "Shift", "Control", "Meta"]) window.dispatchEvent(new KeyboardEvent("keydown", { key }));
    layer("more")();
    await task();
    expect(mark()).toBe(0);
    window.dispatchEvent(input());
    await task();
    expect(mark()).toBe(1);
    await step(() => history.back());
    expect([shut, mark(), heard]).toEqual([["code", "more", "keep it?"], 0, []]);
  });

  it("a layer that opened while the address showed a key gets its entry when the key is gone", async () => {
    history.replaceState(null, "", "/page#k=secret");
    press();
    layer("card");
    await task();
    expect(mark()).toBe(0);
    history.replaceState(null, "", "/page");
    countLayers();
    await task();
    expect([mark(), location.hash]).toEqual([1, ""]);
    await step(() => history.back());
    expect([shut, heard]).toEqual([["card"], []]);
  });

  it("Forward to an entry whose layer is closed steps back", async () => {
    press();
    layer("card");
    await task();
    await step(() => history.back());
    await step(() => history.forward());
    await waitUntil(() => mark() === 0, "the step back");
    expect([location.pathname, heard]).toEqual(["/page", []]);
  });

  it("a page that loads on the entry of a layer, as after a reload, steps out of it", async () => {
    history.pushState({ kanishedLayer: 2 }, ""); // of the page before the reload
    history.replaceState({ kanishedLayer: 1 }, "");
    await step(() => window.dispatchEvent(new Event("pageshow")));
    expect([mark(), heard]).toEqual([0, []]);
  });

  it.each(["/page#k=secret", "/oauth/authorize"])("no entry at %s", async (address) => {
    history.replaceState(null, "", address);
    press();
    const { length } = history;
    layer("card");
    await task();
    expect([history.length, history.state]).toEqual([length, null]);
  });

  it("onPage runs at once on the page's own entry, and otherwise after the step to it", async () => {
    const then = vi.fn(() => history.pushState(null, "", "/next"));
    onPage(then);
    expect(then).toHaveBeenCalledTimes(1);
    history.replaceState(null, "", "/page");
    press();
    const close = layer("menu", layer("card"));
    await task();
    close();
    await step(() => onPage(then)); // the layers are closed, their entries are still there
    expect([then.mock.calls.length, location.pathname, history.state]).toEqual([2, "/next", null]);
    await step(() => history.back());
    expect([location.pathname, mark(), heard]).toEqual(["/page", 0, ["/page"]]);
  });

  it("leavePage leaves the page with a layer open, which gets no entry in between", async () => {
    press();
    const close = layer("question");
    layer("card");
    await task();
    close();
    leavePage();
    await waitUntil(() => location.pathname === "/before", "the entry before the page");
    expect(heard).toEqual(["/before"]);
    history.pushState(null, "", "/page"); // as the router does that asks first: the card is still open
    press();
    const { length } = history;
    layer("question")();
    leavePage(); // at once, before the layers are counted
    await waitUntil(() => location.pathname === "/before", "the entry before the page");
    await task();
    expect([mark(), history.length]).toEqual([1, length]); // the entry is the one of the card, on the page it is on now
  });

  it("the browser leaves the page where it is scrolled to until the step out of a layer is over", async () => {
    const seen: string[] = [];
    const restoration = (): number => seen.push(history.scrollRestoration);
    // Right after every listener of the step, where Safari scrolls.
    const stopSeeing = listen(window, "popstate", () => queueMicrotask(restoration), true);
    press();
    const close = layer("menu");
    await task();
    restoration();
    await step(close);
    restoration();
    expect(seen).toEqual(["manual", "manual", "auto"]);
    seen.length = 0;
    const next = layer("menu");
    await task();
    next();
    await step(() => onPage(restoration)); // what changes the address leaves an entry that the browser may scroll
    stopSeeing();
    expect(seen[0]).toBe("auto");
  });

  it("what waits in onPage waits also for a step that is on its way already, in its order", async () => {
    press();
    const close = layer("card");
    await task();
    const order: string[] = [];
    await step(() => {
      close();
      setTimeout(() => {
        onPage(() => order.push("one"));
        onPage(() => order.push("two"));
        expect(order).toEqual([]);
      }, 0);
    });
    expect(order).toEqual(["one", "two"]);
  });
});
