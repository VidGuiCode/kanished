// The list of boards of an AI connection (PROTOCOL.md §9.2): which rooms an AI app may open, with the
// token secret and the room key of each. Go reads the same list in internal/ailist.
import { isObject } from "../model/json";
import { MAX_ROOM_NAME } from "../model/types";
import { CryptoError } from "./errors";
import {
  isName,
  isSecret32,
  ListFullError,
  noneTwice,
  openRecord,
  padRecord,
  parseList,
  sealRecord,
} from "./record";
import { validRoomId, validShortId } from "./secrets";

// MAX_AI_BOARDS is how many boards one AI connection can hold.
export const MAX_AI_BOARDS = 20;

// AiBoard is one entry in the form it is written. A field this app does not know stays in it, so
// that a rewritten list keeps what a newer app put there: change an entry with a spread.
export interface AiBoard {
  r: string; // room id
  t: string; // id of the room's token
  s: string; // access secret of the token, b64u
  k: string; // room key, b64u
  n: string; // name of the board when the entry was written, may be ""
  [unknown: string]: unknown;
}

// AiList is the list of one connection, with its unknown fields.
export interface AiList {
  v: 1;
  boards: AiBoard[];
  [unknown: string]: unknown;
}

// parseAiList reads the text of a list, with or without its spaces. Another version, an invalid
// entry, a room twice or more than 20 boards refuse the whole list: CryptoError("bad_blob") with a
// fixed reason that holds nothing of the text.
export function parseAiList(text: Uint8Array): AiList {
  const list = parseList(text);
  const boards = list.boards;
  if (!Array.isArray(boards)) throw new CryptoError("bad_blob", "no boards");
  if (boards.length > MAX_AI_BOARDS) throw new CryptoError("bad_blob", "too many boards");
  if (!boards.every(isAiBoard)) throw new CryptoError("bad_blob", "invalid entry");
  if (!noneTwice(boards.map((b) => b.r))) throw new CryptoError("bad_blob", "a room is in it twice");
  return list as AiList;
}

function isAiBoard(x: unknown): x is AiBoard {
  return (
    isObject(x) &&
    typeof x.r === "string" &&
    validRoomId(x.r) &&
    typeof x.t === "string" &&
    validShortId(x.t) &&
    isSecret32(x.s) &&
    isSecret32(x.k) &&
    isName(x.n, 0, MAX_ROOM_NAME)
  );
}

// formatAiList writes the JSON text of a list. More than 20 boards or a text that is too long throw
// ListFullError; a list that parseAiList would refuse throws bad_blob.
export function formatAiList(list: AiList): string {
  if (list.boards.length > MAX_AI_BOARDS) throw new ListFullError();
  // Read back what is written: this checks every entry and repairs text no reader may see (§4.2).
  const text = JSON.stringify(parseAiList(new TextEncoder().encode(JSON.stringify(list))));
  padRecord("ai-list", text); // only to check the length
  return text;
}

// sealAiList writes and encrypts a list with the list key L. It throws what formatAiList throws.
export async function sealAiList(listKey: CryptoKey, connectionId: string, list: AiList): Promise<string> {
  return sealRecord(listKey, connectionId, "ai-list", formatAiList(list));
}

// openAiList decrypts and reads a list with the list key L.
export async function openAiList(listKey: CryptoKey, connectionId: string, blob: string): Promise<AiList> {
  return parseAiList(await openRecord(listKey, connectionId, "ai-list", blob));
}
