// Shared text validation for form fields: ASCII-trim, code-point limit, required — in plain words.
import { codePoints, trimAscii, trimName } from "../model/validate";

export type TextCheck = { ok: true; value: string } | { ok: false; message: string };

// checkText trims ASCII whitespace and checks the code-point limit (a "🚀" counts as 1). `empty` is
// the message for a required field with nothing to see in it; a field says what it wants ("Enter a card
// title."), and only a caller without a name for its field keeps the general words (P2-FIX-34). `long` is the message for a text over the limit.
export function checkText(
  value: string,
  max: number,
  required: boolean,
  empty = "Please enter a text.",
  long = `Too long — ${max} characters max.`,
): TextCheck {
  const v = required ? trimName(value) : trimAscii(value);
  if (required && v === "") return { ok: false, message: empty };
  if (codePoints(v) > max) return { ok: false, message: long };
  return { ok: true, value: v };
}

// countWords is a number with its noun: "1 member", "2 members".
export function countWords(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// capital writes a word with a capital first letter.
export function capital(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
