/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { capsOfToken, replyError, socketAddress } from "./sagebrush-client";

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

describe("sagebrush-client", () => {
  // Sagebrush bundles this one file for browsers with no Node shims: it must
  // not import anything else (the conat client stack pulls in node:path,
  // process and Buffer).
  it("imports nothing but socket.io-client", () => {
    const source = readFileSync(join(__dirname, "sagebrush-client.ts"), "utf8");
    const imports = [
      ...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gms),
      ...source.matchAll(/\brequire\(\s*"([^"]+)"\s*\)/g),
      ...source.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g),
    ].map((m) => m[1]);
    expect([...new Set(imports)]).toEqual(["socket.io-client"]);
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bprocess\.|\bBuffer\b|\brequire\(/);
  });

  it("reads caps from the token's claims, defaulting to read-only", () => {
    const token = (claims: unknown) => `${b64url({})}.${b64url(claims)}.sig`;
    expect(capsOfToken(token({ page: { caps: { write: true } } }))).toEqual({
      write: true,
    });
    expect(capsOfToken(token({ page: { caps: { write: "yes" } } }))).toEqual({
      write: false,
    });
    expect(capsOfToken(token({}))).toEqual({ write: false });
    expect(capsOfToken("garbage")).toEqual({ write: false });
    // non-ASCII claims decode as UTF-8
    expect(
      capsOfToken(token({ name: "Zoë", page: { caps: { write: true } } })),
    ).toEqual({ write: true });
  });

  it("puts the socket under <basepath>/conat", () => {
    expect(socketAddress("https://h.example.com")).toEqual({
      origin: "https://h.example.com",
      path: "/conat",
    });
    expect(socketAddress("https://h.example.com/base/")).toEqual({
      origin: "https://h.example.com",
      path: "/base/conat",
    });
  });

  it("maps refusals to contract codes with the right sent flag", () => {
    expect(replyError({ error: "x", code: "ENOENT" })).toMatchObject({
      code: "ENOENT",
      sent: true,
    });
    expect(
      replyError({ error: "busy", code: 429, retry_after_ms: 1500 }),
    ).toMatchObject({ code: "RATE_LIMITED", sent: true, retry_after_ms: 1500 });
    expect(
      replyError({ error: "no services matching", code: 503 }),
    ).toMatchObject({ code: "OFFLINE", sent: false });
    expect(replyError({ error: "exam", code: "EXAM_MODE" })).toMatchObject({
      code: "EXAM_MODE",
      sent: true,
    });
    for (const code of ["CONNECTION_LOST", 403]) {
      expect(replyError({ error: "denied", code })).toMatchObject({
        code: "TOKEN_EXPIRED",
        sent: true,
      });
    }
    expect(replyError({ error: "boom", code: 500 })).toMatchObject({
      code: "UNKNOWN_OUTCOME",
      sent: true,
    });
  });
});
