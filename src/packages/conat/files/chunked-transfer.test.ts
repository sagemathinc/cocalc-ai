/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  FILE_CHUNK_BUSY_CODE,
  FILE_CHUNK_MAX_BYTES,
  FileChunkLimiter,
  isFileChunkBusyError,
  validateFileChunkWrite,
  validateFileRange,
} from "./chunked-transfer";

const PROJECT = "00000000-0000-4000-8000-000000000000";
const SUBJECT = `fs-test.project-${PROJECT}`;

const testJupyter = {
  async importIpynb({ ipynb }) {
    return { ipynb };
  },
  async saveIpynb({ ipynb }) {
    return { ipynb, bytes: 0, converted: false };
  },
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("chunk bounds", () => {
  it("accepts ranges up to the hard maximum", () => {
    expect(validateFileRange({ offset: 0, length: 0 })).toEqual({
      offset: 0,
      length: 0,
    });
    expect(
      validateFileRange({ offset: 5, length: FILE_CHUNK_MAX_BYTES }),
    ).toEqual({ offset: 5, length: FILE_CHUNK_MAX_BYTES });
  });

  it.each([
    [
      "length above the hard max",
      { offset: 0, length: FILE_CHUNK_MAX_BYTES + 1 },
    ],
    ["negative offset", { offset: -1, length: 1 }],
    ["negative length", { offset: 0, length: -1 }],
    ["NaN offset", { offset: NaN, length: 1 }],
    ["NaN length", { offset: 0, length: NaN }],
    ["Infinity length", { offset: 0, length: Infinity }],
    ["fractional offset", { offset: 1.5, length: 1 }],
    ["string offset", { offset: "0", length: 1 }],
    ["string length", { offset: 0, length: "1" }],
    ["unsafe offset", { offset: 2 ** 53, length: 1 }],
    ["overflowing end", { offset: Number.MAX_SAFE_INTEGER, length: 1 }],
    ["missing fields", {}],
  ])("rejects a range with %s", (_label, range) => {
    expect(() => validateFileRange(range)).toThrow(/EINVAL/);
  });

  it("rejects a non-object range", () => {
    expect(() => validateFileRange(null)).toThrow(/EINVAL/);
    expect(() => validateFileRange("0-10")).toThrow(/EINVAL/);
  });

  it("bounds chunk write payloads and offsets", () => {
    expect(
      validateFileChunkWrite({ offset: 3, data: Buffer.from("abc") }),
    ).toEqual({ offset: 3, data: Buffer.from("abc") });
    // a plain Uint8Array (as msgpack may decode) is accepted as a Buffer
    const decoded = validateFileChunkWrite({
      offset: 0,
      data: new Uint8Array([1, 2]),
    });
    expect(Buffer.isBuffer(decoded.data)).toBe(true);
    expect([...decoded.data]).toEqual([1, 2]);

    for (const bad of [
      { offset: 0, data: Buffer.alloc(FILE_CHUNK_MAX_BYTES + 1) },
      { offset: 0, data: "text" },
      { offset: 0, data: [1, 2, 3] },
      { offset: -1, data: Buffer.from("a") },
      { offset: NaN, data: Buffer.from("a") },
      { offset: "0", data: Buffer.from("a") },
      { offset: Number.MAX_SAFE_INTEGER, data: Buffer.from("a") },
      { offset: 0 },
    ]) {
      expect(() => validateFileChunkWrite(bad)).toThrow(/EINVAL/);
    }
  });
});

describe("chunk concurrency limit", () => {
  it("refuses the call over the per-project limit with a busy error, then admits it after the others finish", async () => {
    const limiter = new FileChunkLimiter({ maxPerProject: 2, maxPerCaller: 2 });
    const gates = [deferred(), deferred()];
    const running = gates.map((gate, i) =>
      limiter.run({ subject: SUBJECT, caller: `k${i}` }, () => gate.promise),
    );
    const refused = limiter.run(
      { subject: SUBJECT, caller: "k2" },
      async () => "ok",
    );
    await expect(refused).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    await refused.catch((err) => expect(isFileChunkBusyError(err)).toBe(true));
    // other projects are not affected
    await expect(
      limiter.run(
        { subject: "fs-test.project-11111111-1111-4111-8111-111111111111" },
        async () => "other",
      ),
    ).resolves.toBe("other");
    for (const gate of gates) gate.resolve();
    await Promise.all(running);
    await expect(
      limiter.run({ subject: SUBJECT, caller: "k2" }, async () => "ok"),
    ).resolves.toBe("ok");
    expect(limiter.activeFor(`project\0writable\0${PROJECT}`)).toBe(0);
  });

  it("limits one caller below the project limit", async () => {
    const limiter = new FileChunkLimiter({ maxPerProject: 4, maxPerCaller: 1 });
    const gate = deferred();
    const running = limiter.run(
      { subject: SUBJECT, caller: "a" },
      () => gate.promise,
    );
    await expect(
      limiter.run({ subject: SUBJECT, caller: "a" }, async () => 1),
    ).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    await expect(
      limiter.run({ subject: SUBJECT, caller: "b" }, async () => 2),
    ).resolves.toBe(2);
    gate.resolve();
    await running;
  });

  it("releases the slot when the operation fails", async () => {
    const limiter = new FileChunkLimiter({ maxPerProject: 1, maxPerCaller: 1 });
    await expect(
      limiter.run({ subject: SUBJECT }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(
      limiter.run({ subject: SUBJECT }, async () => "ok"),
    ).resolves.toBe("ok");
  });
});

describe("fs services: chunk methods", () => {
  function writableServer(fs: any, chunkLimiter?: FileChunkLimiter) {
    let handlers: any;
    const client = {
      service: jest.fn(async (_subject, svc) => {
        handlers = svc;
        return { close: jest.fn() };
      }),
    } as any;
    return (async () => {
      const { fsServer } = await import("./fs");
      const server = await fsServer({
        service: "fs-test",
        client,
        fs: async () => ({ watch: jest.fn(), ...fs }),
        jupyter: testJupyter,
        chunkLimiter,
      });
      return { handlers, server };
    })();
  }

  it("rejects oversized and invalid chunks before the filesystem sees them", async () => {
    const fs = {
      readFileRange: jest.fn(async () => ({
        data: Buffer.alloc(0),
        size: 0,
        eof: true,
      })),
      writeFileChunk: jest.fn(async () => ({ size: 0 })),
    };
    const { handlers, server } = await writableServer(fs);
    const ctx = { subject: SUBJECT };
    await expect(
      handlers.readFileRange.call(ctx, "a", {
        offset: 0,
        length: FILE_CHUNK_MAX_BYTES + 1,
      }),
    ).rejects.toThrow(/EINVAL/);
    await expect(
      handlers.readFileRange.call(ctx, "a", { offset: -5, length: 1 }),
    ).rejects.toThrow(/EINVAL/);
    await expect(
      handlers.writeFileChunk.call(ctx, "a", {
        offset: 0,
        data: Buffer.alloc(FILE_CHUNK_MAX_BYTES + 1),
      }),
    ).rejects.toThrow(/EINVAL/);
    await expect(
      handlers.writeFileChunk.call(ctx, "a", {
        offset: NaN,
        data: Buffer.from("x"),
      }),
    ).rejects.toThrow(/EINVAL/);
    expect(fs.readFileRange).not.toHaveBeenCalled();
    expect(fs.writeFileChunk).not.toHaveBeenCalled();
    server.close();
  });

  it("refuses N+1 concurrent ranged reads and chunk writes with a busy error, then serves it", async () => {
    const gates: ReturnType<typeof deferred>[] = [];
    const fs = {
      readFileRange: jest.fn(async () => {
        const gate = deferred();
        gates.push(gate);
        await gate.promise;
        return { data: Buffer.from("x"), size: 1, eof: true };
      }),
      writeFileChunk: jest.fn(async () => {
        const gate = deferred();
        gates.push(gate);
        await gate.promise;
        return { size: 1 };
      }),
    };
    const limiter = new FileChunkLimiter({ maxPerProject: 3, maxPerCaller: 3 });
    const { handlers, server } = await writableServer(fs, limiter);
    const ctx = { subject: SUBJECT };
    const running = [
      handlers.readFileRange.call(ctx, "a", { offset: 0, length: 1 }),
      handlers.writeFileChunk.call(ctx, "b", {
        offset: 0,
        data: Buffer.from("x"),
      }),
      handlers.readFileRange.call(ctx, "a", { offset: 0, length: 1 }),
    ];
    // let the three reach the filesystem
    while (gates.length < 3) await new Promise((r) => setImmediate(r));
    await expect(
      handlers.writeFileChunk.call(ctx, "b", {
        offset: 0,
        data: Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    await expect(
      handlers.readFileRange.call(ctx, "a", { offset: 0, length: 1 }),
    ).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    for (const gate of gates) gate.resolve();
    await Promise.all(running);
    const retry = handlers.readFileRange.call(ctx, "a", {
      offset: 0,
      length: 1,
    });
    while (gates.length < 4) await new Promise((r) => setImmediate(r));
    gates[3].resolve();
    await expect(retry).resolves.toMatchObject({ size: 1, eof: true });
    server.close();
  });

  it("the read-only service exposes ranged reads, bounded, and no chunk writes or hashes", async () => {
    const { fsReadOnlyServer } = await import("./fs");
    let handlers: any;
    const client = {
      service: jest.fn(async (_subject, svc) => {
        handlers = svc;
        return { close: jest.fn() };
      }),
    } as any;
    const readFileRange = jest.fn(async () => ({
      data: Buffer.from("abc"),
      size: 3,
      eof: true,
    }));
    const server = await fsReadOnlyServer({
      service: "fs-viewer-test",
      client,
      fs: async () => ({ readFileRange }) as any,
      chunkLimiter: new FileChunkLimiter(),
    });
    expect(handlers.writeFileChunk).toBeUndefined();
    expect(handlers.sha256File).toBeUndefined();
    expect(handlers.writeFile).toBeUndefined();
    const ctx = { subject: `fs-viewer-test.project-${PROJECT}.account-x` };
    await expect(
      handlers.readFileRange.call(ctx, "a", { offset: 0, length: 3 }),
    ).resolves.toMatchObject({ size: 3 });
    await expect(
      handlers.readFileRange.call(ctx, "a", {
        offset: 0,
        length: FILE_CHUNK_MAX_BYTES + 1,
      }),
    ).rejects.toThrow(/EINVAL/);
    expect(readFileRange).toHaveBeenCalledTimes(1);
    server.close();
  });

  it("reports ENOSYS when the filesystem has no chunk support", async () => {
    const { handlers, server } = await writableServer({});
    const ctx = { subject: SUBJECT };
    await expect(
      handlers.readFileRange.call(ctx, "a", { offset: 0, length: 1 }),
    ).rejects.toMatchObject({ code: "ENOSYS" });
    await expect(
      handlers.writeFileChunk.call(ctx, "a", {
        offset: 0,
        data: Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: "ENOSYS" });
    await expect(handlers.sha256File.call(ctx, "a")).rejects.toMatchObject({
      code: "ENOSYS",
    });
    server.close();
  });
});

describe("service classes and timeouts", () => {
  it("read-only callers at their cap never make writable chunk ops busy", async () => {
    const limiter = new FileChunkLimiter();
    const { fsServer, fsReadOnlyServer } = await import("./fs");
    const gates: ReturnType<typeof deferred>[] = [];
    const hang = async () => {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      return { data: Buffer.from("x"), size: 1, eof: true };
    };
    let viewer: any;
    let writable: any;
    const client = (set: (svc: any) => void) =>
      ({
        service: jest.fn(async (_subject, svc) => {
          set(svc);
          return { close: jest.fn() };
        }),
      }) as any;
    const ro = await fsReadOnlyServer({
      service: "fs-viewer-test",
      client: client((svc) => (viewer = svc)),
      fs: async () => ({ readFileRange: hang }) as any,
      chunkLimiter: limiter,
    });
    const rw = await fsServer({
      service: "fs-test",
      client: client((svc) => (writable = svc)),
      fs: async () =>
        ({
          watch: jest.fn(),
          readFileRange: async () => ({
            data: Buffer.from("y"),
            size: 1,
            eof: true,
          }),
          writeFileChunk: async () => ({ size: 1 }),
        }) as any,
      jupyter: testJupyter,
      chunkLimiter: limiter,
    });
    // two viewer accounts, each looping ranged reads
    const running = [1, 2].map((n) =>
      viewer.readFileRange.call(
        { subject: `fs-viewer-test.project-${PROJECT}.account-${n}` },
        "a",
        { offset: 0, length: 1 },
      ),
    );
    while (gates.length < 2) await new Promise((r) => setImmediate(r));
    // the read-only budget is full
    await expect(
      viewer.readFileRange.call(
        { subject: `fs-viewer-test.project-${PROJECT}.account-3` },
        "a",
        { offset: 0, length: 1 },
      ),
    ).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    // the owner's chunk operations still run
    const ctx = { subject: SUBJECT };
    await expect(
      writable.writeFileChunk.call(ctx, "b", {
        offset: 0,
        data: Buffer.from("x"),
      }),
    ).resolves.toEqual({ size: 1 });
    await expect(
      writable.readFileRange.call(ctx, "b", { offset: 0, length: 1 }),
    ).resolves.toMatchObject({ size: 1 });
    for (const gate of gates) gate.resolve();
    await Promise.all(running);
    ro.close();
    rw.close();
  });

  it("a hung operation times out but keeps its slots until it settles", async () => {
    const limiter = new FileChunkLimiter({ maxPerProject: 2, maxPerCaller: 2 });
    const hung: Array<() => void> = [];
    const hang = () =>
      new Promise<string>((resolve) => hung.push(() => resolve("late")));
    // (a) the callers get a timely, retryable ETIMEDOUT
    for (let i = 0; i < 2; i++) {
      await expect(
        limiter.run({ subject: SUBJECT, timeoutMs: 10 }, hang),
      ).rejects.toMatchObject({ code: "ETIMEDOUT" });
    }
    // (b) while the operations are still pending, further calls past the cap
    // are refused with EBUSY and never start
    let started = 0;
    for (let i = 0; i < 3; i++) {
      await expect(
        limiter.run({ subject: SUBJECT, timeoutMs: 10 }, async () => {
          started += 1;
          return "ok";
        }),
      ).rejects.toMatchObject({ code: FILE_CHUNK_BUSY_CODE });
    }
    expect(started).toBe(0);
    // (c) once the hung operations settle, their slots are free again
    for (const settle of hung) settle();
    await new Promise((r) => setTimeout(r, 0));
    await expect(
      limiter.run({ subject: SUBJECT }, async () => "ok"),
    ).resolves.toBe("ok");
  });

  it("a failed operation frees its slots", async () => {
    const limiter = new FileChunkLimiter({ maxPerProject: 1, maxPerCaller: 1 });
    await expect(
      limiter.run({ subject: SUBJECT }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(
      limiter.run({ subject: SUBJECT }, () => {
        throw new Error("sync boom");
      }),
    ).rejects.toThrow("sync boom");
    await expect(
      limiter.run({ subject: SUBJECT }, async () => "ok"),
    ).resolves.toBe("ok");
  });
});
