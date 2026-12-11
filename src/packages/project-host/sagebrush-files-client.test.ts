/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The browser client against the real facade over a real conat server.

import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { Client, connect } from "@cocalc/conat/core/client";
import { ConatServer, init } from "@cocalc/conat/core/server";
import {
  connectProjectFiles,
  FilesError,
  MAX_FILE_BYTES,
  SAGEBRUSH_FILES_PROTOCOL,
  type ProjectFiles,
} from "@cocalc/conat/files/sagebrush-client";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSagebrushFilesService } from "./sagebrush-files";

const PROJECT = "00000000-0000-4000-8000-0000000000bb";

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

// a token shaped like a page token; the test server doesn't verify it
function pageToken({ write }: { write: boolean }): string {
  return `${b64url({ typ: "JWT" })}.${b64url({
    v: "phat-page-v1",
    page: { project_id: PROJECT, caps: { write } },
  })}.sig`;
}

describe("Sagebrush file facade end to end", () => {
  let home: string;
  let address: string;
  let tokensSeen: string[];
  let refuseTokens: Set<string>;
  const open: ProjectFiles[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "cocalc-sb-e2e-"));
    await writeFile(join(home, "a.ipynb"), '{"cells":[]}');
    tokensSeen = [];
    refuseTokens = new Set();
    const server = init({
      port: 0,
      getUser: async (socket) => {
        const auth = socket.handshake.auth ?? {};
        if (auth.service) return { hub_id: "service" };
        tokensSeen.push(auth.bearer);
        if (refuseTokens.has(auth.bearer)) {
          throw Object.assign(new Error("page token expired"), {
            code: "TOKEN_EXPIRED",
          });
        }
        return { account_id: "00000000-0000-4000-8000-0000000000cc" };
      },
      isAllowed: async () => true,
    });
    address = server.address();
    const service = connect({
      address,
      noCache: true,
      auth: { service: true },
    });
    await service.waitUntilSignedIn({ timeout: 5000 });
    const sandbox = new SandboxedFilesystem(home);
    await initSagebrushFilesService({
      client: service,
      deps: { filesystemOf: async () => sandbox },
    });
  });

  afterEach(async () => {
    for (const files of open.splice(0)) files.close();
    Client.closeAllForTests();
    await ConatServer.closeAllForTests();
    await rm(home, { recursive: true, force: true });
  });

  const connectFiles = (
    opts: Partial<Parameters<typeof connectProjectFiles>[0]> = {},
  ) => {
    const files = connectProjectFiles({
      connect_url: address,
      project_id: PROJECT,
      token: pageToken({ write: false }),
      timeout_ms: 5000,
      ...opts,
    });
    open.push(files);
    return files;
  };

  it("lists, reads (as Uint8Array) and versions over the wire", async () => {
    const statuses: string[] = [];
    const files = connectFiles({ onStatus: (s) => statuses.push(s) });
    const { entries } = await files.list("");
    expect(entries.map((e) => e.name)).toEqual(["a.ipynb"]);
    const r = await files.read("a.ipynb");
    expect(r.bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(r.bytes)).toBe('{"cells":[]}');
    expect(r.sha256).toBe(
      createHash("sha256").update('{"cells":[]}').digest("hex"),
    );
    const [v] = await files.versions(["a.ipynb"]);
    expect((v as any).version).toBe(r.version);
    expect(statuses.slice(0, 2)).toEqual(["connecting", "connected"]);
  });

  it("splits a long versions() list into batches, keeping input order", async () => {
    const files = connectFiles();
    const paths = Array.from({ length: 130 }, (_, i) =>
      i === 77 ? "a.ipynb" : `missing-${i}`,
    );
    const out = await files.versions(paths);
    expect(out.map((x) => x.path)).toEqual(paths);
    expect((out[77] as any).version).toMatch(/^12:/);
    expect(out[0]).toEqual({ path: "missing-0", missing: true });
  });

  it("carries the facade's codes as FilesError with sent=true", async () => {
    const files = connectFiles();
    const err = await files.read("nope").catch((e) => e);
    expect(err).toBeInstanceOf(FilesError);
    expect(err).toMatchObject({ code: "ENOENT", sent: true });
    await expect(files.read("../x")).rejects.toMatchObject({
      code: "EACCES",
      sent: true,
    });
  });

  it("throws READ_ONLY at once (sent=false) when the token has no write cap, and TOO_LARGE before sending", async () => {
    const files = connectFiles();
    expect(files.caps()).toEqual({ write: false });
    await expect(files.mkdir("d")).rejects.toMatchObject({
      code: "READ_ONLY",
      sent: false,
    });
    const writer = connectFiles({ token: pageToken({ write: true }) });
    expect(writer.caps()).toEqual({ write: true });
    // the M1 facade still refuses writes itself
    await expect(writer.mkdir("d")).rejects.toMatchObject({
      code: "READ_ONLY",
      sent: true,
    });
    await expect(
      writer.create("big", new Uint8Array(MAX_FILE_BYTES + 1)),
    ).rejects.toMatchObject({ code: "TOO_LARGE", sent: false });
  });

  it("refuses another protocol id with PROTOCOL_MISMATCH", async () => {
    const raw = connect({ address, noCache: true, auth: { bearer: "t" } });
    await raw.waitUntilSignedIn({ timeout: 5000 });
    await expect(
      raw.fastRpcRequest(`files.project-${PROJECT}`, {
        p: "sagebrush-files-v0",
        m: "list",
        a: [""],
      }),
    ).rejects.toMatchObject({ code: "PROTOCOL_MISMATCH" });
    expect(SAGEBRUSH_FILES_PROTOCOL).toBe("sagebrush-files-v1");
  });

  it("is OFFLINE (sent=false) when no connection comes before the deadline", async () => {
    const files = connectFiles({
      connect_url: "http://127.0.0.1:9",
      timeout_ms: 300,
    });
    await expect(files.list("")).rejects.toMatchObject({
      code: "OFFLINE",
      sent: false,
    });
  });

  it("reports a refused token without retrying, unless onTokenNeeded is given", async () => {
    const stale = pageToken({ write: false }) + "-stale";
    refuseTokens.add(stale);
    const plain = connectFiles({ token: stale });
    await expect(plain.list("")).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
      sent: false,
    });
    const fresh = pageToken({ write: false }) + "-fresh";
    let asked = 0;
    const renewing = connectFiles({
      token: stale,
      onTokenNeeded: async () => {
        asked += 1;
        return fresh;
      },
    });
    await expect(renewing.list("")).resolves.toMatchObject({
      entries: [expect.objectContaining({ name: "a.ipynb" })],
    });
    expect(asked).toBe(1);
    expect(tokensSeen).toContain(fresh);
    // a rejecting onTokenNeeded rejects the call with that same error
    const giveUp = new Error("signed out");
    const failing = connectFiles({
      token: stale,
      onTokenNeeded: async () => {
        throw giveUp;
      },
    });
    await expect(failing.list("")).rejects.toBe(giveUp);
  });

  it("close() fails pending calls, is idempotent, and later calls are OFFLINE", async () => {
    const files = connectProjectFiles({
      connect_url: "http://127.0.0.1:9",
      project_id: PROJECT,
      token: pageToken({ write: false }),
      timeout_ms: 5000,
    });
    const pending = files.list("");
    files.close();
    await expect(pending).rejects.toMatchObject({
      code: "OFFLINE",
      sent: false,
    });
    expect(() => files.close()).not.toThrow();
    expect(() => files.close()).not.toThrow();
    await expect(files.read("a.ipynb")).rejects.toMatchObject({
      code: "OFFLINE",
      sent: false,
    });
  });
});
