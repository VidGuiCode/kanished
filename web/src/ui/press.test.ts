import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterPress, isPressed } from "./press";

const fire = (type: string, button = 0): void => {
  window.dispatchEvent(new MouseEvent(type, { button }));
};

describe("afterPress (P2-FIX-50)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    fire("pointerup");
    vi.useRealTimers();
  });

  it("without a press it waits one task", async () => {
    const done = vi.fn();
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("waits for the release, and gives the click its turn first", async () => {
    const order: string[] = [];
    fire("pointerdown");
    void afterPress().then(() => order.push("question"));
    await vi.advanceTimersByTimeAsync(500);
    expect(order).toEqual([]);
    fire("pointerup");
    order.push("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["click", "question"]);
  });

  it("the press itself takes the focus out of a field: that is not the end of it; the window losing it is", async () => {
    const field = document.createElement("input");
    document.body.append(field);
    const done = vi.fn();
    fire("pointerdown");
    field.dispatchEvent(new FocusEvent("blur"));
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(500);
    expect([isPressed(), done.mock.calls.length]).toEqual([true, 0]);
    fire("pointerup");
    await vi.advanceTimersByTimeAsync(0);
    expect([isPressed(), done.mock.calls.length]).toEqual([false, 1]);

    fire("pointerdown");
    window.dispatchEvent(new FocusEvent("blur"));
    expect(isPressed()).toBe(false);
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(2);
    field.remove();
  });

  it("a key ends a press whose release the page never heard of (the open list of a select)", async () => {
    const done = vi.fn();
    fire("pointerdown");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("does not wait for ever for a release the page never hears of; the right button is no press", async () => {
    const done = vi.fn();
    fire("pointerdown");
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(2001);
    expect(done).toHaveBeenCalledTimes(1);
    fire("pointerup");
    fire("pointerdown", 2);
    void afterPress().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(2);
  });
});
