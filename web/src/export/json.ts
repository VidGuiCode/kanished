// The JSON export of a board: everything a move to a fresh room needs, and a copy to keep.
import type { BoardState } from "../model/types";

export const EXPORT_VERSION = 1;

export interface BoardExport {
  kanished: typeof EXPORT_VERSION;
  exportedAt: number;
  state: BoardState;
}

// boardToJson returns {kanished, exportedAt, state} as JSON with two spaces; state is the board as it is.
export function boardToJson(state: BoardState, exportedAt: number): string {
  return JSON.stringify({ kanished: EXPORT_VERSION, exportedAt, state } satisfies BoardExport, null, 2);
}
