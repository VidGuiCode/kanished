import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHold } from "./render-hold";
import type { RenderHold } from "./render-hold";

let box: HTMLElement;
let field: HTMLInputElement;
let done: ReturnType<typeof vi.fn<() => void>>;
let hold: RenderHold;
let render: () => void;

// mount builds a view whose render counts only the runs that were not put off.
function mount(press: boolean): void {
  box = document.createElement("div");
  field = document.createElement("input");
  box.append(field);
  document.body.append(box);
  done = vi.fn<() => void>();
  render = () => {
    if (hold.skip()) return;
    done();
  };
  hold = renderHold(box, () => render(), { press });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  hold.destroy();
  vi.useRealTimers();
  document.body.replaceChildren();
});

const fire = (el: EventTarget, type: string): void => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));

describe("renderHold", () => {
  it("renders at once while nothing holds", () => {
    mount(false);
    render();
    render();
    expect(done).toHaveBeenCalledTimes(2);
  });

  it("puts the render off during a conversion and runs it once after the last input event", () => {
    mount(false);
    fire(field, "compositionstart");
    render();
    render();
    expect(done).not.toHaveBeenCalled();
    fire(field, "compositionend");
    expect(done).not.toHaveBeenCalled(); // the browser's last "input" event may still come
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("the next conversion that starts at once keeps the render waiting", () => {
    mount(false);
    fire(field, "compositionstart");
    render();
    fire(field, "compositionend");
    fire(field, "compositionstart");
    vi.runAllTimers();
    expect(done).not.toHaveBeenCalled();
    fire(field, "focusout"); // no compositionend: the focus went away
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("nothing waits, nothing runs", () => {
    mount(true);
    fire(field, "compositionstart");
    fire(field, "compositionend");
    fire(box, "pointerdown");
    fire(window, "pointerup");
    vi.runAllTimers();
    expect(done).not.toHaveBeenCalled();
  });

  it("a press keeps the pressed button until its click; the click's own render runs at once", () => {
    mount(true);
    fire(box, "pointerdown");
    render(); // a remote change between press and release
    expect(done).not.toHaveBeenCalled();
    fire(box, "pointerup");
    box.addEventListener("click", () => render());
    fire(box, "click");
    expect(done).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1); // the click's render showed everything already
  });

  it("a press without a click lets the render go after the release", () => {
    mount(true);
    fire(box, "pointerdown");
    render();
    fire(window, "pointercancel");
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("two reasons: the render waits for the last one; destroy drops it", () => {
    mount(false);
    hold.hold("a");
    hold.hold("b");
    render();
    hold.release("a");
    expect(done).not.toHaveBeenCalled();
    hold.release("b");
    expect(done).toHaveBeenCalledTimes(1);
    hold.hold("a");
    render();
    hold.destroy();
    hold.release("a");
    expect(done).toHaveBeenCalledTimes(1);
  });
});
