// @vitest-environment node
// Runs every case of every testdata/vectors/events/*.json file (written by Go internal/events,
// PROTOCOL.md §13) against this reducer. The input state is deep-frozen before each apply, so a
// reducer that mutates its input throws in strict mode and the vector comparison catches it.
import { describe, expect, it } from "vitest";
import { apply, applyToDraft, draftOf, initialState } from "./reducer";
import { isBlocked, isOverdue } from "./derived";
import { fromB64u } from "../crypto/b64u";
import { parsePayload } from "./codec";
import { KNOWN_TYPES } from "./validate";
import type { BoardState, Envelope } from "./types";

const modules = import.meta.glob("../../../testdata/vectors/events/*.json", {
  eager: true,
  import: "default",
}) as Record<string, VectorFile>;

type VectorEvent = {
  seq: number;
  id: string;
  actor: string;
  ts: number;
  payload: unknown;
};

type VectorCase = {
  name: string;
  limits?: { maxCardsPerRoom?: number; maxColumnsPerBoard?: number };
  events: VectorEvent[];
  expectedState: Record<string, unknown>;
  expectedDerived?: { today?: string; overdue?: string[]; blocked?: string[] };
};

type VectorFile = { name: string; cases: VectorCase[] };

// vectorFileProblems returns the PROTOCOL.md §13 problems of one vector file: no case, a case
// without events, an event type not in §4.3 (allowed only in invalid.json).
function vectorFileProblems(path: string, file: VectorFile): string[] {
  const problems: string[] = [];
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (file.cases.length === 0) problems.push(`${base}: the file has no case`);
  for (const c of file.cases) {
    if (c.events.length === 0) problems.push(`${base}/${c.name}: the case has no event`);
    for (const e of c.events) {
      const p: unknown = e.payload;
      const type = typeof p === "object" && p !== null ? (p as { type?: unknown }).type : undefined;
      if (base === "invalid.json") continue;
      if (typeof type !== "string" || !KNOWN_TYPES.has(type)) {
        problems.push(`${base}/${c.name}: event type ${JSON.stringify(type)} is not in PROTOCOL.md §4.3`);
      }
    }
  }
  return problems;
}

// deepFreeze freezes an object and everything reachable from it.
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

describe("event vectors (testdata/vectors/events)", () => {
  const paths = Object.keys(modules).sort();

  it("loads at least 7 vector files", () => {
    expect(paths.length).toBeGreaterThanOrEqual(7);
  });

  for (const path of paths) {
    const file = modules[path];
    if (file === undefined) throw new Error(`vector module ${path} failed to load`);
    describe(path, () => {
      it("follows the vector file rules (PROTOCOL.md §13)", () => {
        expect(vectorFileProblems(path, file)).toEqual([]);
      });

      for (const c of file.cases) {
        it(c.name, () => {
          expect(c.events.length).toBeGreaterThan(0);
          let state: BoardState = initialState(c.limits);
          for (const e of c.events) {
            const env: Envelope = { seq: e.seq, id: e.id, actor: e.actor, ts: e.ts, blob: "" };
            state = apply(deepFreeze(state), env, e.payload).state;
          }
          // The board records have no prototype after every event type, so an id such as
          // "constructor" never reaches Object.prototype (P2-FIX-02).
          expect(Object.getPrototypeOf(state.members)).toBeNull();
          expect(Object.getPrototypeOf(state.cards)).toBeNull();
          expect(Object.getPrototypeOf(state.labels)).toBeNull();
          // JSON.stringify drops the non-enumerable limits symbol, like Go's unexported field.
          expect(JSON.parse(JSON.stringify(state))).toEqual(c.expectedState);
          // A replay into one draft reaches the same state and leaves its start state alone.
          const start = deepFreeze(initialState(c.limits));
          const draft = draftOf(start);
          for (const e of c.events) {
            applyToDraft(draft, { seq: e.seq, id: e.id, actor: e.actor, ts: e.ts, blob: "" }, e.payload);
          }
          expect(draft).toEqual(state);
          // PROTOCOL.md §13: when the case has expectedDerived, compute the derived flags for
          // every card and compare the sorted id lists (same as Go's checkDerived).
          if (c.expectedDerived !== undefined) {
            const d = c.expectedDerived;
            if ((d.overdue?.length ?? 0) > 0 && d.today === undefined) {
              throw new Error(`${path}/${c.name}: overdue without today is a malformed vector`);
            }
            const overdue: string[] = [];
            const blocked: string[] = [];
            for (const id of Object.keys(state.cards)) {
              if (d.today !== undefined && isOverdue(state, id, d.today)) overdue.push(id);
              if (isBlocked(state, id)) blocked.push(id);
            }
            overdue.sort();
            blocked.sort();
            expect(overdue).toEqual(d.overdue ?? []);
            expect(blocked).toEqual(d.blocked ?? []);
          }
        });
      }
    });
  }
});

// The decode vectors (testdata/vectors/decode.json, PROTOCOL.md §4.2 "Decoding the payload"):
// raw payload text (or bytes, as base64url), decoded here with parsePayload and in Go with
// DecodePayload. Case i's event j is applied at seq j, with the id and ts the file's note gives.
const decodeModules = import.meta.glob("../../../testdata/vectors/decode.json", {
  eager: true,
  import: "default",
}) as Record<string, DecodeVectorFile>;

type DecodeVectorCase = {
  name: string;
  events: Array<string | { b64u: string }>;
  expect: {
    lastSeq?: number;
    ignored?: number;
    name?: string;
    columns?: string[];
    cards?: Record<string, { title: string; archived: boolean }>;
    members?: Record<string, { name: string }>;
    labels?: Record<string, { name: string }>;
  };
};

type DecodeVectorFile = { version: number; note: string; cases: DecodeVectorCase[] };

describe("decode vectors (testdata/vectors/decode.json)", () => {
  const files = Object.values(decodeModules);
  if (files.length !== 1) throw new Error("testdata/vectors/decode.json did not load");

  const file = files[0];
  if (file === undefined) throw new Error("testdata/vectors/decode.json did not load");

  it("loads at least one case", () => {
    expect(file.cases.length).toBeGreaterThan(0);
  });

  for (const c of file.cases) {
    it(c.name, () => {
      expect(c.events.length).toBeGreaterThan(0);
      let state: BoardState = initialState();
      c.events.forEach((event, i) => {
        const seq = i + 1;
        const env: Envelope = {
          seq,
          id: `evt${String(seq).padStart(19, "0")}`,
          actor: "link:owner",
          ts: 1795770000000 + seq * 1000,
          blob: "",
        };
        const bytes = typeof event === "string" ? new TextEncoder().encode(event) : fromB64u(event.b64u);
        state = apply(deepFreeze(state), env, parsePayload(bytes)).state;
      });
      const e = c.expect;
      if (e.lastSeq !== undefined) expect(state.lastSeq).toBe(e.lastSeq);
      if (e.ignored !== undefined) expect(state.ignored).toBe(e.ignored);
      if (e.name !== undefined) expect(state.name).toBe(e.name);
      if (e.columns !== undefined) expect(state.columns.map((col) => col.columnId)).toEqual(e.columns);
      if (e.cards !== undefined) {
        expect(Object.keys(state.cards).sort()).toEqual(Object.keys(e.cards).sort());
        for (const [id, want] of Object.entries(e.cards)) {
          expect({ title: state.cards[id]?.title, archived: state.cards[id]?.archived }).toEqual(want);
        }
      }
      if (e.members !== undefined) {
        expect(Object.keys(state.members).sort()).toEqual(Object.keys(e.members).sort());
        for (const [id, want] of Object.entries(e.members)) {
          expect({ name: state.members[id]?.name }).toEqual(want);
        }
      }
      if (e.labels !== undefined) {
        expect(Object.keys(state.labels).sort()).toEqual(Object.keys(e.labels).sort());
        for (const [id, want] of Object.entries(e.labels)) {
          expect({ name: state.labels[id]?.name }).toEqual(want);
        }
      }
    });
  }
});

describe("vector file rules (PROTOCOL.md §13)", () => {
  const one = (type: unknown): VectorCase => ({
    name: "a case",
    events: [{ seq: 1, id: "evt0000000000000000001", actor: "link:owner", ts: 1, payload: { type } }],
    expectedState: {},
  });

  it("vectorFileProblems finds the §13 problems", () => {
    expect(vectorFileProblems("testdata/vectors/events/x.json", { name: "x", cases: [] })).toHaveLength(1);
    expect(
      vectorFileProblems("testdata/vectors/events/x.json", {
        name: "x",
        cases: [{ name: "no events", events: [], expectedState: {} }],
      }),
    ).toHaveLength(1);
    expect(
      vectorFileProblems("testdata/vectors/events/x.json", { name: "x", cases: [one("card.exploded")] }),
    ).toHaveLength(1);
    // invalid.json exists to hold payloads the §4.3 check refuses; its case count still counts.
    expect(
      vectorFileProblems("testdata/vectors/events/invalid.json", { name: "invalid", cases: [one("card.exploded")] }),
    ).toEqual([]);
    expect(vectorFileProblems("testdata/vectors/events/x.json", { name: "x", cases: [one("card.created")] })).toEqual([]);
  });
});
