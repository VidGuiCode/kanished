// @vitest-environment node
import { describe, expect, it } from "vitest";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { formatToken, parseToken, type ApiToken } from "./token";

const room1 = "AAAAAAAAAAAAAAAAAAAAAA";
const key = new Uint8Array(32);
for (let i = 0; i < 32; i++) key[i] = i;
const secret = new Uint8Array(32);
for (let i = 0; i < 32; i++) secret[i] = 0x40 + i;

function sample(kind: "local" | "web"): ApiToken {
  return { kind, url: "https://board.example.com", roomId: room1, tokenId: "tokAAAAAAAA", secret, key };
}

describe("parseToken / formatToken", () => {
  it("round-trips local and web tokens, kind from the prefix", () => {
    for (const kind of ["local", "web"] as const) {
      const t = sample(kind);
      const s = formatToken(t);
      expect(s.startsWith(`kan_${kind}_`)).toBe(true);
      const parsed = parseToken(s);
      expect(parsed).toEqual(t);
      expect(formatToken(parsed)).toBe(s);
    }
  });

  it("the JSON payload has the exact key order u, r, t, s, k and no spaces", () => {
    const s = formatToken(sample("local"));
    const body = new TextDecoder().decode(fromB64u(s.slice("kan_local_".length)));
    const want = `{"u":"https://board.example.com","r":"${room1}","t":"tokAAAAAAAA","s":"${b64u(secret)}","k":"${b64u(key)}"}`;
    expect(body).toBe(want);
  });

  it("normalises an uppercase URL host", () => {
    const t = { ...sample("web"), url: "https://BOARD.example.COM:8443" };
    expect(parseToken(formatToken(t)).url).toBe("https://board.example.com:8443");
  });

  it("rejects every malformed token with bad_token", () => {
    const good = formatToken(sample("local"));
    const payload = (mod: (m: Record<string, unknown>) => void): string => {
      const m: Record<string, unknown> = {
        u: "https://board.example.com",
        r: room1,
        t: "tokAAAAAAAA",
        s: b64u(secret),
        k: b64u(key),
      };
      mod(m);
      return `kan_local_${b64u(new TextEncoder().encode(JSON.stringify(m)))}`;
    };
    const bad = [
      good.replace("kan_local_", "kan_x_"), // prefix kan_x_
      good.slice("kan_local_".length), // no prefix
      "kan_local_!!!", // body not base64url
      `kan_local_${b64u(new TextEncoder().encode("[1,2]"))}`, // body is a JSON array
      `kan_local_${b64u(new TextEncoder().encode("not json"))}`, // body is not JSON
      payload((m) => delete m.k), // missing k
      payload((m) => {
        m.x = "1";
      }), // extra key x
      payload((m) => {
        m.U = m.u;
        delete m.u;
      }), // key U instead of u
      payload((m) => {
        m.t = 42;
      }), // t is a number
      payload((m) => {
        m.u = "https://board.example.com/";
      }), // url with trailing slash
      payload((m) => {
        m.u = "https://board.example.com/mcp";
      }), // url with path
      payload((m) => {
        m.r = "short";
      }), // bad room id
      payload((m) => {
        m.t = "tokAAAAAAA";
      }), // token id of 10 chars
      payload((m) => {
        m.s = b64u(new Uint8Array(31));
      }), // secret of 31 bytes
      "", // empty string
      `kan_web_${"A".repeat(2100)}`, // longer than 2048 bytes
    ];
    for (const input of bad) {
      try {
        parseToken(input);
        expect.unreachable("parseToken did not throw");
      } catch (e) {
        expect(e).toBeInstanceOf(CryptoError);
        expect((e as CryptoError).code).toBe("bad_token");
      }
    }
  });

  it("error messages never contain the input", () => {
    const input = formatToken(sample("web")) + "x";
    try {
      parseToken(input);
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(input);
      for (let i = 0; i + 8 <= input.length; i++) expect(msg).not.toContain(input.slice(i, i + 8));
    }
  });
});
