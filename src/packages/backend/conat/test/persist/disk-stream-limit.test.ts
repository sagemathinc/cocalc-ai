/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
CoCalc Lite's limit on the number of databases that are open at the same time
(maxDiskStreams): what counts is the open files, not the clients.

pnpm test ./disk-stream-limit.test.ts
*/

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pstream } from "@cocalc/backend/conat/persist";
import {
  after,
  before,
  connect,
  persistServer,
  wait,
} from "@cocalc/backend/conat/test/setup";
import { messageData } from "@cocalc/conat/core/client";
import { stream } from "@cocalc/conat/persist/client";
import * as context from "@cocalc/conat/persist/context";
import { PersistStreamReleaseQueue } from "@cocalc/conat/persist/release-queue";
import {
  drainPersistStreamReleaseQueue,
  getPersistStreamReleaseQueueDiagnostics,
} from "@cocalc/conat/persist/server";
import {
  getPersistentStreamDiagnostics,
  parkedStreamPaths,
  retryParkedStreams,
} from "@cocalc/conat/persist/storage";

beforeAll(before);
afterAll(after);
jest.setTimeout(20000);

const FULL = "too many documents are open";
const ctx = context as any;
const { startupCheck, openBarrier } = ctx;
const connections = () =>
  getPersistentStreamDiagnostics().pragma_check.disk_connections;

// n more than those that are open now
function allowMore(n: number) {
  const maxDiskStreams = connections() + n;
  ctx.startupCheck = () => ({ ...startupCheck(), maxDiskStreams });
}

afterEach(() => {
  jest.restoreAllMocks();
  ctx.startupCheck = startupCheck;
  ctx.openBarrier = openBarrier;
});

describe("storage", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "persist-limit-"));
  });
  afterEach(async () => {
    retryParkedStreams(() => true);
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a new database at the limit, not one that is open", () => {
    allowMore(1);
    const a = pstream({ path: join(dir, "a") });
    expect(() => pstream({ path: join(dir, "b") })).toThrow(FULL);
    const again = pstream({ path: join(dir, "a") });
    expect(again).toBe(a);
    // needs no file
    pstream({ path: join(dir, "c"), ephemeral: true }).close();
    again.close();
    expect(() => pstream({ path: join(dir, "b") })).toThrow(FULL);
    a.close();
    pstream({ path: join(dir, "b") }).close();
  });

  it("counts a parked one, which can be used again", () => {
    allowMore(1);
    const path = join(dir, "parked");
    const a = pstream({ path });
    jest.spyOn(a, "checkpointOutcome").mockReturnValue("error");
    a.close();
    expect(parkedStreamPaths()).toContain(path);
    expect(() => pstream({ path: join(dir, "b") })).toThrow(FULL);
    jest.restoreAllMocks();
    expect(pstream({ path })).toBe(a);
    a.close();
    pstream({ path: join(dir, "b") }).close();
  });

  it("has no limit by default", () => {
    expect(startupCheck().maxDiskStreams).toBeUndefined();
  });
});

describe("the persist server, while closed streams wait for their release", () => {
  const open = (path: string) => {
    const s = stream({
      client: connect(),
      user: { hub_id: "x" },
      storage: { path: `hub/${path}` },
      noCache: true,
    });
    s.on("error", () => {});
    return s;
  };
  const set = (s, value: string) =>
    s.set({ key: "a", messageData: messageData(value) });
  const pending = () => getPersistStreamReleaseQueueDiagnostics().pending;

  beforeEach(async () => {
    await drainPersistStreamReleaseQueue();
    // nothing is released before the test says so
    jest
      .spyOn(PersistStreamReleaseQueue.prototype as any, "arm")
      .mockImplementation(() => {});
  });
  afterEach(drainPersistStreamReleaseQueue);

  it("counts them until they are closed", async () => {
    allowMore(1);
    const before = connections();
    const a = open("limit-a");
    await set(a, "one");
    a.close();
    await wait({ until: () => pending() == 1 });
    expect(connections()).toBe(before + 1);

    const b = open("limit-b");
    await expect(set(b, "two")).rejects.toThrow(FULL);
    // the one that waits is used again
    const again = open("limit-a");
    expect((await again.get({ key: "a" })).data).toBe("one");
    again.close();
    await wait({ until: () => pending() == 2 });
    expect(connections()).toBe(before + 1);

    await drainPersistStreamReleaseQueue();
    expect(connections()).toBe(before);
    // the same client goes on, without a new connection
    await wait({
      until: async () => {
        try {
          await set(b, "two");
          return true;
        } catch {
          return false;
        }
      },
    });
    b.close();
    await wait({ until: () => pending() == 1 });
  });

  it("also one whose client left while it was opened", async () => {
    allowMore(1);
    const before = connections();
    let go = () => {};
    const gate = new Promise<void>((resolve) => (go = resolve));
    const run = jest.fn(async (...args: [string, string]) => {
      await gate;
      return await openBarrier.run(...args);
    });
    ctx.openBarrier = { ...openBarrier, run };
    const left = new Promise<void>((resolve) =>
      persistServer.once("connection", (socket) =>
        socket.once("closed", () => resolve()),
      ),
    );
    const a = open("limit-c");
    const result = set(a, "one").catch(() => {});
    await wait({ until: () => run.mock.calls.length == 1 });
    a.close();
    await left;
    expect(pending()).toBe(0);
    go();
    // (the server answers only now, when the stream is open)
    await result;
    await wait({ until: () => pending() == 1 });
    expect(connections()).toBe(before + 1);
    const b = open("limit-d");
    await expect(set(b, "two")).rejects.toThrow(FULL);
    b.close();
    await drainPersistStreamReleaseQueue();
    expect(connections()).toBe(before);
  });
});
