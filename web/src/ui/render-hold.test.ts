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

  // The open list of a select can take the "pointerup", and a press can end in another window.
  const select = (): HTMLSelectElement => {
    const el = document.createElement("select");
    box.append(el);
    return el;
  };
  it.each<[string, (el: HTMLElement) => void]>([
    ["the pressed select changes", (el) => fire(el, "change")],
    ["the pressed control loses the focus", (el) => fire(el, "focusout")],
    ["the list was closed with a key", (el) => fire(el, "keyup")],
    ["the window loses the focus", () => void window.dispatchEvent(new Event("blur"))],
    ["the press was taken over (a scroll, a drag)", () => fire(window, "pointercancel")],
    ["the pointer moves with no button down", () => fire(document.body, "pointermove")],
  ])("a press without a release ends when %s", (_name, end) => {
    mount(true);
    const el = select();
    fire(el, "pointerdown");
    render();
    vi.advanceTimersByTime(60_000);
    expect(done).not.toHaveBeenCalled(); // the press alone does not end
    end(el);
    expect(done).not.toHaveBeenCalled(); // the handlers of the event run first
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
    render();
    expect(done).toHaveBeenCalledTimes(2); // live updates run again
  });

  it("a press goes on while another field changes or loses the focus, and while the pointer moves with the button down", () => {
    mount(true);
    const button = document.createElement("button");
    box.append(button);
    fire(button, "pointerdown");
    render();
    fire(field, "change"); // the press takes the focus out of the field
    fire(field, "focusout");
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1 }));
    vi.runAllTimers();
    expect(done).not.toHaveBeenCalled();
    fire(button, "pointerup");
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("the open list of a select stays: a moving pointer ends the press only once the list is closed", () => {
    mount(true);
    const el = select();
    let open = true;
    vi.spyOn(el, "matches").mockImplementation((selector) => selector === ":open" && open);
    fire(el, "pointerdown");
    render();
    fire(document.body, "pointermove");
    window.dispatchEvent(new Event("blur"));
    vi.runAllTimers();
    expect(done).not.toHaveBeenCalled();
    open = false;
    fire(document.body, "pointermove");
    vi.runAllTimers();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("destroy takes every listener of a press away", () => {
    mount(true);
    const el = select();
    fire(el, "pointerdown");
    render();
    hold.destroy();
    for (const type of ["change", "focusout", "keyup"]) fire(el, type);
    for (const type of ["blur", "pointermove", "pointerup"]) fire(window, type);
    vi.runAllTimers();
    expect(done).not.toHaveBeenCalled();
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
