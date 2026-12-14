// @vitest-environment node
// The board-state record helpers (P2-FIX-02): a record without a prototype makes an id such as
// "constructor" an ordinary id, so a lookup can never reach Object.prototype.
import { describe, expect, it } from "vitest";
import { copyRecord, emptyRecord, getOwn } from "./records";

describe("board-state records", () => {
  it("emptyRecord has no prototype and no inherited key", () => {
    const r = emptyRecord<number>();
    expect(Object.getPrototypeOf(r)).toBeNull();
    expect("constructor" in r).toBe(false);
    expect("toString" in r).toBe(false);
  });

  it("copyRecord copies the own keys and has no prototype", () => {
    const src: Record<string, number> = { a: 1, b: 2 };
    const copy = copyRecord(src);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.keys(copy).sort()).toEqual(["a", "b"]);
    expect(copy.a).toBe(1);
    copy.a = 3;
    expect(src.a).toBe(1); // a copy, not the same object
  });

  it("getOwn ignores inherited keys", () => {
    expect(getOwn(emptyRecord<number>(), "constructor")).toBeUndefined();
    expect(getOwn({}, "constructor")).toBeUndefined();
    expect(getOwn({}, "toString")).toBeUndefined();
    expect(getOwn({}, "hasOwnProperty")).toBeUndefined();
  });

  it("getOwn returns an own value, also one named constructor", () => {
    const r = emptyRecord<number>();
    r["constructor"] = 7;
    expect(getOwn(r, "constructor")).toBe(7);
    const plain: Record<string, number> = { constructor: 5 };
    expect(getOwn(plain, "constructor")).toBe(5);
  });
});
