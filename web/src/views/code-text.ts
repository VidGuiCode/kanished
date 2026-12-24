// How a typed or pasted text is read as a personal code (FR-CODE-03). It is apart from the field (code-field.ts),
// because the start page needs only this: it keeps a personal code out of the password field. A message names at
// most one character of the text, or the server of a link.
import { parseCode } from "../crypto/code";

export const LENGTH = 28;

// Typed is what a text is read as. "full" has the 28 characters, as the code is written; every other kind
// has the message for a person who wants to go on with it. "part" is a code that is not typed to its end.
export type Typed = { kind: "full"; chars: string } | { kind: "empty" | "part" | "bad"; message: string };

const linkRe = /^(?:[a-z]+:\/\/)?([^/?#]*)\/(my-boards|r)\b[^#]*(?:#(.*))?$/i;

// readTyped reads a text as a code: any case, with or without its dashes and spaces, O for 0, I and L for 1.
// The link of the code on this server counts as its code.
export function readTyped(text: string): Typed {
  const { chars, bad } = readLoose(text);
  if (bad !== undefined) return { kind: "bad", message: bad };
  // Every character of a code is one letter or digit; there is no U, because it looks like V.
  const foreign = [...chars].find((c) => !/[0-9A-TV-Z]/.test(c));
  if (foreign !== undefined) return { kind: "bad", message: `A code never contains “${foreign}”.` };
  if (chars === "") return { kind: "empty", message: "Enter your code first." };
  if (chars.length !== LENGTH) {
    return { kind: chars.length < LENGTH ? "part" : "bad", message: `A code has ${LENGTH} characters. This one has ${chars.length}.` };
  }
  return { kind: "full", chars };
}

// readLoose takes everything out that a code can be written or pasted with, and finds it in a link. bad: the text
// is a link without a code for this server.
export function readLoose(text: string): { chars: string; bad?: string } {
  let code = text.normalize("NFC").replace(/[\s\p{Cf}]/gu, ""); // Cf: characters that nobody sees
  const link = linkRe.exec(code);
  if (link !== null) {
    const [, host = "", page = "", hash = ""] = link;
    if (page.toLowerCase() === "r") return { chars: "", bad: "This is the link of one board, not your personal code." };
    if (host !== "" && host.toLowerCase() !== location.host) return { chars: "", bad: `This code belongs to ${host}. Open it there.` };
    code = new URLSearchParams(hash).get("c") ?? "";
    if (code === "") return { chars: "", bad: "This link is incomplete. Enter the code itself." };
  }
  // Only ASCII letters become capitals: toUpperCase turns some other letters into I and S.
  const chars = code
    .replace(/[\p{Pd}\u2212]/gu, "") // every kind of dash, and the minus sign
    .replace(/[a-z]/g, (c) => c.toUpperCase())
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return { chars };
}

// isPersonalCode reports whether a text is a whole code without a typing mistake.
export async function isPersonalCode(text: string): Promise<boolean> {
  const typed = readTyped(text);
  if (typed.kind !== "full") return false;
  return parseCode(typed.chars).then(
    () => true,
    () => false,
  );
}
