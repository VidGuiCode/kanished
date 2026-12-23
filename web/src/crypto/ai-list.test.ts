// @vitest-environment node
import { describe, expect, it } from "vitest";
import { importKey } from "./aead";
import { formatAiList, openAiList, parseAiList, sealAiList, type AiBoard, type AiList } from "./ai-list";
import { b64u } from "./b64u";
import { ListFullError } from "./record";
import { newId, newKey, newSecret } from "./secrets";

const parse = (text: string): AiList => parseAiList(new TextEncoder().encode(text));

function board(name = "Board"): AiBoard {
  return { r: newId(16), t: newId(8), s: b64u(newSecret()), k: b64u(newKey()), n: name };
}

describe("list of an AI connection", () => {
  it("is sealed and opened with every field, also unknown ones", async () => {
    const key = await importKey(newKey());
    const c = newId(16);
    const list: AiList = { v: 1, boards: [{ ...board(), later: { x: [1] } }, board("")], more: null };
    const blob = await sealAiList(key, c, list);
    expect(await openAiList(key, c, blob)).toStrictEqual(list);
    await expect(openAiList(key, newId(16), blob)).rejects.toMatchObject({ code: "decrypt" });
  });

  it("unknown fields stay when an entry is added, also one called __proto__", () => {
    const list = parse('{"v":1,"boards":[],"__proto__":{"boards":7},"y":2}');
    const text = formatAiList({ ...list, boards: [...list.boards, board()] });
    expect(text).toContain('"__proto__":{"boards":7}');
    expect(parse(text).y).toBe(2);
    expect(parse(text).boards).toHaveLength(1);
  });

  it("20 boards can be written, 21 cannot", () => {
    const boards = Array.from({ length: 21 }, () => board());
    expect(parse(formatAiList({ v: 1, boards: boards.slice(1) })).boards).toHaveLength(20);
    expect(() => formatAiList({ v: 1, boards })).toThrow(ListFullError);
  });

  it("a text of 16 384 bytes can be written, one byte more cannot", () => {
    const empty = formatAiList({ v: 1, boards: [], x: "" }).length;
    const fits = "x".repeat(16_384 - empty);
    expect(formatAiList({ v: 1, boards: [], x: fits })).toHaveLength(16_384);
    expect(() => formatAiList({ v: 1, boards: [], x: `${fits}x` })).toThrow(ListFullError);
  });

  it("20 boards with the longest names fit", () => {
    const boards = Array.from({ length: 20 }, () => board("\u{1f600}".repeat(100)));
    expect(parse(formatAiList({ v: 1, boards })).boards).toHaveLength(20);
  });

  it("an entry that no reader accepts is not written", () => {
    const twice = board();
    for (const boards of [[board(" x")], [{ ...board(), s: "" }], [twice, { ...board(), r: twice.r }]]) {
      expect(() => formatAiList({ v: 1, boards })).toThrow(/^malformed blob: [a-z ]+$/);
    }
  });

  it("half an emoji in a name is written as U+FFFD", () => {
    const text = formatAiList({ v: 1, boards: [board("a\ud83d")] });
    expect(parse(text).boards[0]?.n).toBe("a\ufffd");
    expect(text).toContain("a\ufffd");
  });
});
