// Shared text validation for form fields: ASCII-trim, code-point limit, required — in plain words.
import { codePoints, trimAscii } from "../model/validate";

export type TextCheck = { ok: true; value: string } | { ok: false; message: string };

// checkText trims ASCII whitespace and checks the code-point limit (a "🚀" counts as 1). `empty` is
// the message for a required field that is empty; a field says what it wants ("Enter a card
// title."), and only a caller without a name for its field keeps the general words (P2-FIX-34).
export function checkText(value: string, max: number, required: boolean, empty = "Please enter a text."): TextCheck {
  const v = trimAscii(value);
  if (required && v === "") return { ok: false, message: empty };
  if (codePoints(v) > max) return { ok: false, message: `Too long — ${max} characters max.` };
  return { ok: true, value: v };
}
