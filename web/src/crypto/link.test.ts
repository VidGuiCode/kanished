// @vitest-environment node
import { describe, expect, it } from "vitest";
import { b64u, fromB64u } from "./b64u";
import { CryptoError } from "./errors";
import { formatLink, parseLink, parseOrigin } from "./link";

const room1 = "AAAAAAAAAAAAAAAAAAAAAA";
const key = new Uint8Array(32);
for (let i = 0; i < 32; i++) key[i] = i;
const secret = new Uint8Array(32);
for (let i = 0; i < 32; i++) secret[i] = 0x40 + i;

describe("parseOrigin", () => {
  it("accepts and normalises http/https origins", () => {
    expect(parseOrigin("https://board.example.com")).toBe("https://board.example.com");
    expect(parseOrigin("HTTP://LOCALHOST:8080")).toBe("http://localhost:8080");
    expect(parseOrigin("https://127.0.0.1:443")).toBe("https://127.0.0.1:443");
    expect(parseOrigin("http://[::FFFF:127.0.0.1]:8080")).toBe("http://[::ffff:127.0.0.1]:8080");
    expect(parseOrigin("http://my_board.localhost:8080")).toBe("http://my_board.localhost:8080");
  });

  it("rejects bad schemes, hosts and ports", () => {
    expect(parseOrigin("ftp://board.example.com")).toBeNull();
    expect(parseOrigin("https://")).toBeNull();
    expect(parseOrigin("https://board.example.com/")).toBeNull();
    expect(parseOrigin("https://board.example.com:0")).toBeNull();
    expect(parseOrigin("https://board.example.com:99999")).toBeNull();
    expect(parseOrigin("https://-board.example.com")).toBeNull();
    expect(parseOrigin("https://board.example.com.")).toBeNull();
    expect(parseOrigin("https://u@board.example.com")).toBeNull();
    expect(parseOrigin("http://::1")).toBeNull();
    expect(parseOrigin("http://[beef]")).toBeNull();
    expect(parseOrigin("http://[::1]8080")).toBeNull();
    expect(parseOrigin("http://[::1]:99999")).toBeNull();
  });
});

describe("parseLink", () => {
  const good = `https://board.example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`;

  it("parses a normal link and formatLink round-trips", () => {
    const l = parseLink(good);
    expect(l.host).toBe("https://board.example.com");
    expect(l.roomId).toBe(room1);
    expect(l.key).toEqual(key);
    expect(l.secret).toEqual(secret);
    expect(formatLink(l)).toBe(good);
    expect(formatLink(parseLink(formatLink(l)))).toBe(good);
  });

  it("normalises an uppercase scheme and host", () => {
    const l = parseLink(`HTTPS://Board.Example.COM/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`);
    expect(l.host).toBe("https://board.example.com");
    expect(formatLink(l)).toBe(good);
  });

  it("accepts t before k but formats k first", () => {
    const l = parseLink(`https://board.example.com/r/${room1}#t=${b64u(secret)}&k=${b64u(key)}`);
    expect(formatLink(l)).toBe(good);
  });

  it("parses http with a port", () => {
    const l = parseLink(`http://localhost:8080/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`);
    expect(l.host).toBe("http://localhost:8080");
  });

  it("rejects every malformed link with bad_link", () => {
    const k31 = b64u(new Uint8Array(31));
    const s33 = b64u(new Uint8Array(33));
    const bad = [
      `https://board.example.com/r/${room1}`, // no fragment
      `https://board.example.com/r/${room1}#t=${b64u(secret)}`, // missing k
      `https://board.example.com/r/${room1}#k=${b64u(key)}`, // missing t
      `${good}&x=1`, // extra parameter
      `https://board.example.com/r/${room1}#k=${b64u(key)}&k=${b64u(key)}&t=${b64u(secret)}`, // duplicate k
      `https://board.example.com/r/${room1}#k=${k31}&t=${b64u(secret)}`, // key of 31 bytes
      `https://board.example.com/r/${room1}#k=${b64u(key)}&t=${s33}`, // secret of 33 bytes
      `https://board.example.com/r/${room1}#k=${b64u(key)}=&t=${b64u(secret)}`, // = padding
      `https://board.example.com/r/${room1}/#k=${b64u(key)}&t=${b64u(secret)}`, // trailing slash in path
      `https://board.example.com/x/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // wrong path
      `https://board.example.com/r/AAAAAAAAAAAAAAAAAAAAA#k=${b64u(key)}&t=${b64u(secret)}`, // 21-char room id
      `https://board.example.com/r/${room1}?a=1#k=${b64u(key)}&t=${b64u(secret)}`, // query before fragment
      `ftp://board.example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // scheme ftp
      `javascript://board.example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // scheme javascript
      `https:///r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // empty host
      `https://u@board.example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // user info
      `https://board.example.com:0/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // port 0
      `https://board.example.com:99999/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // port 99999
      `https://board .example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}`, // space inside
      `${good}${"a".repeat(2100)}`, // over 2048 bytes
    ];
    for (const input of bad) {
      try {
        parseLink(input);
        expect.unreachable("parseLink did not throw");
      } catch (e) {
        expect(e).toBeInstanceOf(CryptoError);
        expect((e as CryptoError).code).toBe("bad_link");
      }
    }
  });

  it("error messages never contain the input", () => {
    const input = `https://board.example.com/r/${room1}#k=${b64u(key)}&t=${b64u(secret)}&x=1`;
    try {
      parseLink(input);
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(input);
      for (let i = 0; i + 8 <= input.length; i++) expect(msg).not.toContain(input.slice(i, i + 8));
    }
  });

  it("fromB64u still decodes the key round trip", () => {
    expect(fromB64u(b64u(key))).toEqual(key);
  });
});
