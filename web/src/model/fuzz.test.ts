// @vitest-environment node
// Property test (P1-14): 2 000 random payload-shaped objects go through the reducer with the same
// invariants as the Go FuzzApply (ported in invariants.ts). Fixed seed: deterministic. The reducer
// must never throw and the invariants must hold after every apply.
import { describe, expect, it } from "vitest";
import { apply, initialState } from "./reducer";
import { checkInvariants } from "./invariants";
import { KNOWN_TYPES } from "./validate";
import { parseSnapshotState, serializeState } from "./snapshot";
import type { Envelope, Limits, Payload } from "./types";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IDS = ["colTodo0001", "colDoing001", "colDone0001", "card0000001", "card0000002", "memberAna01", "lab001", "nope", ""];
const TYPES = [...KNOWN_TYPES, "unknown.type", "", "room.created"];
const ACTORS = ["link:owner", "link:edit", "link:view"];

function randomValue(rand: () => number, depth: number): unknown {
  const r = rand();
  if (depth > 3 || r < 0.35) {
    const pick = Math.floor(rand() * 6);
    if (pick === 0) return Math.floor(rand() * 1e12);
    if (pick === 1) return rand() < 0.5;
    if (pick === 2) return null;
    if (pick === 3) return IDS[Math.floor(rand() * IDS.length)];
    if (pick === 4) return Math.floor(rand() * 100) - 5;
    return `s${Math.floor(rand() * 1e6)}`;
  }
  if (r < 0.7) {
    const n = Math.floor(rand() * 4);
    const arr: unknown[] = [];
    for (let i = 0; i < n; i++) arr.push(randomValue(rand, depth + 1));
    return arr;
  }
  const n = Math.floor(rand() * 5);
  const obj: Record<string, unknown> = {};
  const keys = ["name", "title", "columnId", "cardId", "memberId", "after", "done", "limit", "columns", "description", "priority", "kind", "v", "type", "by", "at", "data", "x"];
  for (let i = 0; i < n; i++) obj[keys[Math.floor(rand() * keys.length)] ?? "x"] = randomValue(rand, depth + 1);
  return obj;
}

function randomPayload(rand: () => number): Payload {
  return {
    v: rand() < 0.9 ? 1 : Math.floor(rand() * 3),
    type: TYPES[Math.floor(rand() * TYPES.length)] ?? "",
    by: IDS[Math.floor(rand() * IDS.length)] ?? "",
    at: Math.floor(rand() * 2e12),
    data: (randomValue(rand, 0) ?? {}) as Record<string, unknown>,
  };
}

describe("fuzz reducer (seeded, deterministic)", () => {
  it("2000 random payloads: no throw, invariants hold after every apply, canonical JSON round-trips", () => {
    const rand = mulberry32(0x5eed5eed);
    const limits: Limits = { maxCardsPerRoom: 50, maxColumnsPerBoard: 8 };
    let state = initialState(limits);
    let ignoredPrev = 0;
    for (let i = 0; i < 2000; i++) {
      const env: Envelope = {
        seq: i + 1,
        id: `evt${String(i + 1).padStart(20, "0")}`,
        actor: ACTORS[i % ACTORS.length] ?? "link:edit",
        ts: 1795770000000 + i,
        blob: "",
      };
      const payload = randomPayload(rand);
      // apply never throws (a caught exception counts as ignored).
      state = apply(state, env, payload).state;
      expect(state.lastSeq).toBe(i + 1);
      expect(state.ignored).toBeGreaterThanOrEqual(ignoredPrev);
      ignoredPrev = state.ignored;
      const problems = checkInvariants(state);
      expect(problems, `apply #${i} payload ${JSON.stringify(payload).slice(0, 120)}`).toEqual([]);
    }
    // The final state serialises and parses back identically (snapshot shape, PROTOCOL.md §5).
    const parsed = parseSnapshotState(serializeState(state), limits);
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(state);
  });
});

