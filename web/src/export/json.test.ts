import { describe, expect, it } from "vitest";
import { initialState } from "../model/reducer";
import type { BoardState } from "../model/types";
import { boardToJson, EXPORT_VERSION } from "./json";

const ANA: string = "constructor"; // a valid id that is also a name in Object.prototype

function board(): BoardState {
  const state = initialState();
  state.name = "Plan „🚀“";
  state.members[ANA] = { name: "Ana", kind: "human" };
  state.columns = [{ columnId: "colA0000001", title: "To do", done: false, limit: 3, cards: [] }];
  state.audit = [{ seq: 1, type: "room.created", by: "constructor", actor: "link:owner", at: 5 }];
  state.lastSeq = 7;
  state.ignored = 2;
  return state;
}

describe("boardToJson", () => {
  it("holds the version, the time and the whole board, in this order", () => {
    const text = boardToJson(board(), 1_795_770_000_000);
    expect(text.startsWith('{\n  "kanished": 1,\n  "exportedAt": 1795770000000,\n  "state": {\n    "name": "Plan „🚀“",')).toBe(true);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["kanished", "exportedAt", "state"]);
    expect(parsed).toEqual({
      kanished: EXPORT_VERSION,
      exportedAt: 1_795_770_000_000,
      state: {
        name: "Plan „🚀“",
        members: { constructor: { name: "Ana", kind: "human" } },
        columns: [{ columnId: "colA0000001", title: "To do", done: false, limit: 3, cards: [] }],
        cards: {},
        labels: {},
        audit: [{ seq: 1, type: "room.created", by: "constructor", actor: "link:owner", at: 5 }],
        lastSeq: 7,
        ignored: 2,
      },
    });
  });

  it("does not change the board", () => {
    const state = board();
    boardToJson(state, 1);
    expect(state).toEqual(board());
  });
});
