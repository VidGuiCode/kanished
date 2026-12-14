// media.test.ts (P2-19b): the phone-layout query and its change listener, with matchMedia stubbed.
import { afterEach, describe, expect, it, vi } from "vitest";

import { PHONE_QUERY, isPhoneLayout, onLayoutChange } from "./media";

type ChangeListener = (ev: MediaQueryListEvent) => void;

// stubMatchMedia replaces window.matchMedia with one query list the test drives by hand.
function stubMatchMedia(matches: boolean) {
  const listeners: ChangeListener[] = [];
  const state = {
    queries: [] as string[],
    listenerCount: () => listeners.length,
    change: (next: boolean): void => {
      for (const cb of [...listeners]) cb({ matches: next } as MediaQueryListEvent);
    },
  };
  const mql = {
    matches,
    media: PHONE_QUERY,
    onchange: null,
    addEventListener: (_type: string, cb: ChangeListener): void => {
      listeners.push(cb);
    },
    removeEventListener: (_type: string, cb: ChangeListener): void => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    },
    addListener: (cb: ChangeListener): void => {
      listeners.push(cb);
    },
    removeListener: (cb: ChangeListener): void => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    },
    dispatchEvent: (): boolean => true,
  };
  vi.stubGlobal("matchMedia", (query: string) => {
    state.queries.push(query);
    return mql;
  });
  return state;
}

describe("isPhoneLayout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is true when the phone query matches", () => {
    const stub = stubMatchMedia(true);
    expect(isPhoneLayout()).toBe(true);
    expect(stub.queries).toEqual([PHONE_QUERY]);
  });

  it("is false when the phone query does not match", () => {
    stubMatchMedia(false);
    expect(isPhoneLayout()).toBe(false);
  });

  it("is false when the browser has no matchMedia", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(isPhoneLayout()).toBe(false);
  });
});

describe("onLayoutChange", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls back with the new state and stops after the unsubscribe", () => {
    const stub = stubMatchMedia(false);
    const seen: boolean[] = [];
    const stop = onLayoutChange((phone) => seen.push(phone));
    expect(stub.listenerCount()).toBe(1);

    stub.change(true);
    stub.change(false);
    expect(seen).toEqual([true, false]);

    stop();
    expect(stub.listenerCount()).toBe(0);
    stub.change(true);
    expect(seen).toEqual([true, false]);
  });

  it("returns a no-op unsubscribe without matchMedia", () => {
    vi.stubGlobal("matchMedia", undefined);
    const seen: boolean[] = [];
    const stop = onLayoutChange((phone) => seen.push(phone));
    stop();
    expect(seen).toEqual([]);
  });
});
