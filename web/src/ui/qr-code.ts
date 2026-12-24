// A QR encoder for the links and codes the app shows, written from ISO/IEC 18004: bytes only, error
// correction level M (15 % of the code may be damaged), versions 1 to 40. No DOM; ui/qr.ts draws it.

// Grid holds the modules by row and column, true is dark. In a grid of patterns, undefined marks the
// modules that are free for data.
type Grid = (boolean | undefined)[][];

// The two tables of level M by version, from 1: error correction codewords in each block, and blocks.
const CHECK_CODEWORDS = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

// Square patterns as rings around their centre, from the inside out. The finder has its light border.
const FINDER = [true, true, false, true, false];
const ALIGNMENT = [true, false, true];

// What a reader takes for a finder pattern when it goes through one line.
const FINDER_LINE = [true, false, true, true, true, false, true];

// The eight masks by number. A mask turns over the data modules it is true for.
const MASKS: ((row: number, col: number) => boolean)[] = [
  (row, col) => (row + col) % 2 === 0,
  (row) => row % 2 === 0,
  (_, col) => col % 3 === 0,
  (row, col) => (row + col) % 3 === 0,
  (row, col) => (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0,
  (row, col) => ((row * col) % 2) + ((row * col) % 3) === 0,
  (row, col) => (((row * col) % 2) + ((row * col) % 3)) % 2 === 0,
  (row, col) => (((row * col) % 3) + ((row + col) % 2)) % 2 === 0,
];

// qrCode returns the modules of the QR code for text, true for dark, without the light border around it.
// It takes the smallest version the text fits in and throws when it does not fit in version 40 (2331
// characters). A character is one byte (Latin-1): links and codes are ASCII, and of anything above U+00FF
// only the low byte stays.
export function qrCode(text: string): boolean[][] {
  const bytes = Uint8Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
  let version = 1;
  while (bytes.length > textCapacity(version)) {
    if (version === 40) throw new Error("The text is too long for a QR code.");
    version++;
  }

  const patterns = drawPatterns(version);
  const data = placeData(patterns, addCheckCodewords(dataCodewords(bytes, version), version));
  let best: boolean[][] = [];
  let bestMask = 0;
  let lowest = Infinity;
  MASKS.forEach((mask, number) => {
    const grid = patterns.map((cells, row) => cells.map((cell, col) => cell ?? data[row]![col] !== mask(row, col)));
    const points = penalty(grid);
    if (points < lowest) [best, bestMask, lowest] = [grid, number, points];
  });
  drawInfo(best, version, bestMask);
  return best;
}

// totalCodewords counts the codewords of a version: all modules without the patterns, in eights.
function totalCodewords(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const perSide = Math.floor(version / 7) + 2;
    modules -= (25 * perSide - 10) * perSide - 55; // alignment patterns, some of them on the timing lines
  }
  if (version >= 7) modules -= 36; // the version, twice
  return Math.floor(modules / 8);
}

function dataCapacity(version: number): number {
  return totalCodewords(version) - CHECK_CODEWORDS[version - 1]! * BLOCKS[version - 1]!;
}

// The length of the text takes one byte up to version 9 and two after that.
function lengthBytes(version: number): number {
  return version < 10 ? 1 : 2;
}

// textCapacity is what stays for the text: the mode and the end mark (4 bits each) are one more byte.
function textCapacity(version: number): number {
  return dataCapacity(version) - lengthBytes(version) - 1;
}

// dataCodewords puts mode, length, text and end mark together and fills the rest up. The mode has only 4
// bits, so each byte after it lies across two codewords.
function dataCodewords(bytes: Uint8Array, version: number): number[] {
  const length = lengthBytes(version) === 1 ? [bytes.length] : [bytes.length >> 8, bytes.length & 0xff];
  const codewords: number[] = [];
  let previous = 0b0100; // mode: bytes
  for (const byte of [...length, ...bytes, 0]) {
    codewords.push(((previous & 0xf) << 4) | (byte >> 4));
    previous = byte;
  }
  const missing = dataCapacity(version) - codewords.length;
  for (let i = 0; i < missing; i++) codewords.push(i % 2 === 0 ? 0xec : 0x11);
  return codewords;
}

// addCheckCodewords cuts the data into blocks, gives each block its error correction, and mixes the blocks:
// first codeword of every block, second of every block and so on, so that one stain does not hit one block
// alone. When the data does not divide evenly, the last blocks have one codeword more.
function addCheckCodewords(data: number[], version: number): number[] {
  const count = BLOCKS[version - 1]!;
  const generator = generatorPolynomial(CHECK_CODEWORDS[version - 1]!);
  const shortLength = Math.floor(data.length / count);
  const shortBlocks = count - (data.length % count);
  const blocks: number[][] = [];
  const checks: number[][] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const block = data.slice(start, start + shortLength + (i < shortBlocks ? 0 : 1));
    start += block.length;
    blocks.push(block);
    checks.push(remainder(block, generator));
  }
  return [...interleave(blocks), ...interleave(checks)];
}

function interleave(blocks: number[][]): number[] {
  const longest = blocks.at(-1) ?? [];
  return longest.flatMap((_, i) => blocks.flatMap((block) => block[i] ?? []));
}

// multiply multiplies in the field of 256 elements that the standard uses (x^8 + x^4 + x^3 + x^2 + 1).
function multiply(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >> 7) * 0x11d);
    product ^= ((b >> bit) & 1) * a;
  }
  return product;
}

// generatorPolynomial returns (x - 1)(x - 2)(x - 4)… with degree factors, highest power first.
function generatorPolynomial(degree: number): number[] {
  let polynomial = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    polynomial = [...polynomial, 0].map((factor, j) => factor ^ multiply(polynomial[j - 1] ?? 0, root));
    root = multiply(root, 2);
  }
  return polynomial;
}

// remainder divides the data by the generator; what is left over are the error correction codewords.
function remainder(data: number[], generator: number[]): number[] {
  const rest = [...data, ...generator.slice(1).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i]!;
    generator.forEach((g, j) => (rest[i + j]! ^= multiply(g, factor)));
  }
  return rest.slice(data.length);
}

// drawPatterns draws everything that is not data and keeps the place of the format and the version light.
function drawPatterns(version: number): Grid {
  const size = version * 4 + 17;
  const grid: Grid = Array.from({ length: size }, () => Array<undefined>(size).fill(undefined));
  drawRings(grid, 3, 3, FINDER);
  drawRings(grid, 3, size - 4, FINDER);
  drawRings(grid, size - 4, 3, FINDER);
  const centres = alignmentCentres(version);
  for (const row of centres) {
    for (const col of centres) {
      if (grid[row]![col] === undefined) drawRings(grid, row, col, ALIGNMENT); // not in the finder corners
    }
  }
  for (let i = 8; i < size - 8; i++) grid[6]![i] = grid[i]![6] = i % 2 === 0; // timing lines
  drawInfo(grid, version);
  return grid;
}

function drawRings(grid: Grid, centreRow: number, centreCol: number, rings: boolean[]): void {
  for (let row = 0; row < grid.length; row++) {
    for (let col = 0; col < grid.length; col++) {
      const dark = rings[Math.max(Math.abs(row - centreRow), Math.abs(col - centreCol))];
      if (dark !== undefined) grid[row]![col] = dark;
    }
  }
}

// alignmentCentres returns the rows (and columns) of the alignment patterns: 6, and back from the other edge
// in even steps of the same width.
function alignmentCentres(version: number): number[] {
  if (version === 1) return [];
  const gaps = Math.floor(version / 7) + 1;
  // The standard has a table; only its version 32 is not what the rule gives (28).
  const step = version === 32 ? 26 : Math.ceil((version * 2 + 2) / gaps) * 2;
  return [6, ...Array.from({ length: gaps }, (_, i) => version * 4 + 10 - i * step)];
}

// drawInfo writes the format (level and mask) and from version 7 on the version, each twice, and the module
// that is always dark. Without a mask it writes them light.
function drawInfo(grid: Grid, version: number, mask?: number): void {
  const size = grid.length;
  const drawn = mask !== undefined;
  const format = drawn ? withCheckBits(mask, 10, 0x537) ^ 0x5412 : 0; // the bits of level M are 00
  for (let i = 0; i < 15; i++) {
    const dark = ((format >> i) & 1) === 1;
    grid[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i]![8] = dark;
    grid[8]![i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i] = dark;
  }
  grid[size - 8]![8] = drawn;
  if (version < 7) return;
  const versionBits = drawn ? withCheckBits(version, 12, 0x1f25) : 0;
  for (let i = 0; i < 18; i++) {
    const near = Math.floor(i / 3);
    const far = size - 11 + (i % 3);
    grid[near]![far] = grid[far]![near] = ((versionBits >> i) & 1) === 1;
  }
}

// withCheckBits appends count check bits to value: the remainder of its division by generator.
function withCheckBits(value: number, count: number, generator: number): number {
  let rest = value;
  for (let i = 0; i < count; i++) rest = (rest << 1) ^ ((rest >> (count - 1)) * generator);
  return (value << count) | rest;
}

// placeData lays the bits into the free modules, in columns of two from the right, up and down in turn.
// Modules that are left over stay light.
function placeData(patterns: Grid, codewords: number[]): boolean[][] {
  const size = patterns.length;
  const data = patterns.map((cells) => cells.map(() => false));
  let bit = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5; // the timing line has its column for itself
    for (let step = 0; step < size; step++) {
      const row = up ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (patterns[row]![col] !== undefined) continue;
        data[row]![col] = (((codewords[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) === 1;
        bit++;
      }
    }
    up = !up;
  }
  return data;
}

// penalty says how hard a masked code is to read: crowds of one colour, blocks of 2 × 2, lines that look like
// a finder, and too much of one colour. The number of the mask is in the code, so every mask can be read.
// The points are those of qrcode-generator, which drew the codes before, so that a link keeps its picture. They
// differ from the standard in three places: neighbours of one colour count instead of runs of five, a line like
// a finder counts without the light modules beside it, and the share of dark modules is not rounded.
function penalty(grid: boolean[][]): number {
  const size = grid.length;
  let points = 0;
  let darkModules = 0;
  grid.forEach((cells, row) => {
    const below = grid[row + 1];
    const lines = [grid[row - 1], cells, below];
    cells.forEach((own, col) => {
      let alike = -1; // the module itself does not count
      for (const line of lines) {
        for (let c = col - 1; c <= col + 1; c++) if (line?.[c] === own) alike++;
      }
      if (alike > 5) points += alike - 2;

      if (cells[col + 1] === own && below?.[col] === own && below[col + 1] === own) points += 3;

      if (!own) return;
      darkModules++;
      if (FINDER_LINE.every((dark, i) => cells[col + i] === dark)) points += 40;
      if (FINDER_LINE.every((dark, i) => grid[row + i]?.[col] === dark)) points += 40;
    });
  });
  return points + (Math.abs((100 * darkModules) / size / size - 50) / 5) * 10; // 10 for every 5 % off the half
}
