// The small questions about characters and their runs that inline Markdown is read with: by the
// renderer (markdown/render.ts), and by the activity lines, which show a checklist item without its
// marks (activity.ts). Pure, no DOM.

// isPunct reports ASCII punctuation, which a backslash turns into text.
export const isPunct = (c: string | undefined): boolean => c !== undefined && /[!-/:-@[-`{-~]/.test(c);

// isWs reports whitespace; the end of the text counts as such.
export const isWs = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

const isAlnum = (c: string | undefined): boolean => c !== undefined && /[0-9A-Za-z]/.test(c);

// runLength counts how often the character at i stands there in a row.
export function runLength(src: string, i: number): number {
  let n = 1;
  while (i + n < src.length && src[i + n] === src[i]) n++;
  return n;
}

// inWord reports whether a run of n characters at i is a "_" inside a word, which is text.
export const inWord = (src: string, i: number, n: number): boolean => src[i] === "_" && isAlnum(src[i - 1]) && isAlnum(src[i + n]);

// findRun returns the start of the next run of c at or after from that fits (its start and length), or -1.
export function findRun(src: string, from: number, c: string, fits: (at: number, n: number) => boolean): number {
  for (let k = from; k < src.length; ) {
    const n = src[k] === c ? runLength(src, k) : 0;
    if (n > 0 && fits(k, n)) return k;
    k += n || 1;
  }
  return -1;
}
