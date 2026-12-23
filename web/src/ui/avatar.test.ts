import { describe, expect, it } from "vitest";
import { initials, renderAvatar } from "./avatar";

describe("initials", () => {
  it("two words, one word, three words (first two), leading spaces", () => {
    expect(initials("Ana Lima")).toBe("AL");
    expect(initials("bo")).toBe("B");
    expect(initials("Ana Lima Costa")).toBe("AL");
    expect(initials("  Ana Lima ")).toBe("AL");
  });

  it("is code-point safe with an emoji first character", () => {
    expect(initials("😀 Ana")).toBe("😀A");
    expect(initials("Ana (Berlin)")).toBe("AB");
    expect(initials("()")).toBe("?");
  });

  it("empty → ?", () => {
    expect(initials("")).toBe("?");
    expect(initials("   ")).toBe("?");
  });
});

describe("renderAvatar", () => {
  it("shows the initials with the label as title, hidden from assistive tech", () => {
    const el = renderAvatar("Ana Lima", "memberAna01");
    expect(el.className).toBe("avatar");
    expect(el.textContent).toBe("AL");
    expect(el.getAttribute("title")).toBe("Ana Lima");
    expect(el.getAttribute("aria-hidden")).toBe("true");
  });

  it("the ai member shows AI", () => {
    expect(renderAvatar("Any agent", "ai").textContent).toBe("AI");
  });

  it("an agent has the agent shape, a person has not (P2-FIX-38)", () => {
    expect(renderAvatar("Any agent", "ai").className).toBe("avatar is-agent");
    const token = renderAvatar("Build bot", "tok_abc123");
    expect(token.className).toBe("avatar is-agent");
    expect(token.textContent).toBe("BB");
    // A person whose name starts like a token id is still a person: only the id decides.
    expect(renderAvatar("tok_ Tom", "memberTom01").className).toBe("avatar");
    expect(renderAvatar("", "").className).toBe("avatar");
  });
});
