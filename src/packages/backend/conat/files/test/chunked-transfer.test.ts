/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Chunked transfer over a real Conat fs service: chunks travel as binary,
// bounds are enforced by the server, and a multi-chunk upload verified by the
// server's sha256 reads back identically in ranged chunks.

import { createHash, randomBytes } from "node:crypto";
import { fsClient } from "@cocalc/conat/files/fs";
import { FILE_CHUNK_MAX_BYTES } from "@cocalc/conat/files/chunked-transfer";
import { conat } from "@cocalc/conat/client";
import { before, after } from "@cocalc/backend/conat/test/setup";
import { uuid } from "@cocalc/util/misc";
import {
  createPathFileserver,
  cleanupFileservers,
} from "@cocalc/backend/conat/files/test/util";

beforeAll(async () => {
  await before();
});

afterAll(async () => {
  await after();
  await cleanupFileservers();
});

describe("chunked transfer over the fs service", () => {
  let server;
  let fs;
  const CHUNK = 64 * 1024;

  it("starts a file server and a client", async () => {
    server = await createPathFileserver();
    fs = fsClient({
      client: conat(),
      subject: `${server.service}.project-${uuid()}`,
    });
  });

  it("uploads in chunks, verifies by sha256, renames, and reads back in ranges", async () => {
    const content = randomBytes(CHUNK * 3 + 1234);
    const partial = "big.bin.partial-test";
    for (let offset = 0; offset < content.length; offset += CHUNK) {
      const { size } = await fs.writeFileChunk(partial, {
        offset,
        data: content.subarray(offset, offset + CHUNK),
      });
      expect(size).toBe(Math.min(offset + CHUNK, content.length));
    }
    expect(await fs.sha256File(partial)).toEqual({
      sha256: createHash("sha256").update(content).digest("hex"),
      size: content.length,
    });
    await fs.rename(partial, "big.bin");

    const parts: Buffer[] = [];
    for (let offset = 0; ; offset += CHUNK) {
      const { data, size, eof } = await fs.readFileRange("big.bin", {
        offset,
        length: CHUNK,
      });
      expect(size).toBe(content.length);
      parts.push(Buffer.from(data));
      if (eof) break;
    }
    expect(Buffer.concat(parts).equals(content)).toBe(true);
  });

  it("the server refuses oversized and invalid chunks", async () => {
    await expect(
      fs.readFileRange("big.bin", {
        offset: 0,
        length: FILE_CHUNK_MAX_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.readFileRange("big.bin", { offset: -1, length: 10 }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.writeFileChunk("x.bin", {
        offset: 0,
        data: Buffer.alloc(FILE_CHUNK_MAX_BYTES + 1),
      }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      fs.writeFileChunk("big.bin", {
        offset: 10 ** 9,
        data: Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    expect(await fs.exists("x.bin")).toBe(false);
  });

  it("closes the server", () => {
    server.close();
  });
});
