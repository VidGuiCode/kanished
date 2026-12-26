// @vitest-environment node
// The encoder against an independent one: qrcode-generator, which is here for this test only.
// The Node environment gives import.meta.url a file: URL, which the worker needs.
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { formatLink } from "../crypto/link";
import { qrCode } from "./qr-code";

// The longest text in bytes at level M for version 1 to 20, from table 7 of ISO/IEC 18004.
const LONGEST = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
];

// drawBoth draws each text with our encoder and with the library, as lines of # and dots.
function drawBoth(texts: string[]): Promise<{ ours: string; library: string }[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../testutil/qr-pictures.mjs", import.meta.url), { workerData: texts });
    worker.once("message", resolve);
    worker.once("error", reject);
  });
}

// mulberry32 is a small seeded generator of numbers from 0 to 1.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// randomText returns length characters from the space up to U+00FF.
function randomText(length: number, random: () => number): string {
  return Array.from({ length }, () => String.fromCharCode(32 + Math.floor(random() * 224))).join("");
}

describe("qrCode", () => {
  it("draws the shortest and the longest text of every version like the library", async () => {
    const random = mulberry32(1);
    const lengths = LONGEST.flatMap((longest, i) => [(LONGEST[i - 1] ?? -1) + 1, longest]);
    const pictures = await drawBoth(lengths.map((length) => randomText(length, random)));
    expect(pictures).toHaveLength(40);
    pictures.forEach(({ ours, library }, i) => {
      expect(ours.split("\n").length, `${lengths[i]} characters`).toBe(21 + 4 * Math.floor(i / 2));
      expect(ours === library, `${lengths[i]} characters`).toBe(true); // too large to show
    });
  }, 30_000);

  it("draws links, umlauts and characters above U+00FF like the library", async () => {
    const texts = [
      "https://boards.example/r/AAAAAAAAAAAAAAAAAAAAAA#k=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB&t=CCCCCCCCCCCCCCCCCCCCCC",
      "äöüÄÖÜß",
      "Grüße aus Köln",
      "€ and 🙂",
    ];
    const pictures = await drawBoth(texts);
    texts.forEach((text, i) => {
      const ours = qrCode(text).map((cells) => cells.map((dark) => (dark ? "#" : ".")).join("")).join("\n");
      expect(ours, text).toBe(pictures[i]?.library);
    });
  });

  it("draws 200 random texts like the library, with every mask among them", async () => {
    const random = mulberry32(2);
    const pictures = await drawBoth(Array.from({ length: 200 }, () => randomText(Math.floor(random() * 200), random)));
    expect(pictures).toHaveLength(200);
    for (const { ours, library } of pictures) expect(ours).toBe(library);
    // Three modules of the format hold the number of the mask.
    expect(new Set(pictures.map(({ ours }) => ours.split("\n")[8]?.slice(2, 5))).size).toBe(8);
  }, 30_000);

  it("refuses a text that is too long for version 20", () => {
    expect(() => qrCode("a".repeat(667))).toThrow("too long");
  });

  it("takes the owner link of a server with the longest name a host can have", () => {
    const link = formatLink({ host: `https://${"a".repeat(253)}:65535`, roomId: "A".repeat(22), key: new Uint8Array(32), secret: new Uint8Array(32) });
    expect(qrCode(link)).toHaveLength(17 + 4 * 15);
  });
});
