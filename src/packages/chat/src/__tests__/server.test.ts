import { EventEmitter } from "node:events";

const mockImmerdb = jest.fn();

jest.mock("@cocalc/conat/sync-doc/immer-db", () => ({
  immerdb: (...args: any[]) => mockImmerdb(...args),
}));

jest.mock("@cocalc/conat/logger", () => ({
  getLogger: () => ({
    debug: jest.fn(),
    warn: jest.fn(),
  }),
}));

import {
  __test__,
  acquireChatSyncDB,
  canonicalChatPath,
  releaseChatSyncDB,
} from "../server";

class MockSyncDB extends EventEmitter {
  close = jest.fn(async () => {});

  constructor(private readonly ready: boolean) {
    super();
  }

  isReady(): boolean {
    return this.ready;
  }
}

describe("chat SyncDB pool", () => {
  beforeEach(() => {
    __test__.reset();
    mockImmerdb.mockReset();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("canonicalizes relative project chat paths under the project home", () => {
    expect(canonicalChatPath("thread.chat")).toBe("/home/user/thread.chat");
    expect(canonicalChatPath("./nested/../thread.chat")).toBe(
      "/home/user/thread.chat",
    );
    expect(canonicalChatPath("/tmp/thread.chat")).toBe("/tmp/thread.chat");
  });

  it("pools relative and absolute names for the same project chat", async () => {
    const ready = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(ready);
    const opts = {
      client: {} as any,
      project_id: "project-canonical",
      path: "nested/test.chat",
    };

    await expect(acquireChatSyncDB(opts)).resolves.toBe(ready);
    await expect(
      acquireChatSyncDB({
        ...opts,
        path: "/home/user/nested/test.chat",
      }),
    ).resolves.toBe(ready);
    expect(mockImmerdb).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/home/user/nested/test.chat" }),
    );

    await releaseChatSyncDB(opts.project_id, opts.path);
    await releaseChatSyncDB(opts.project_id, "/home/user/nested/test.chat");
  });

  it("times out a stalled open and releases its lease", async () => {
    const stalled = new MockSyncDB(false);
    const ready = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(stalled).mockReturnValueOnce(ready);
    const opts = {
      client: {} as any,
      project_id: "project-1",
      path: "/root/test.chat",
      readyTimeoutMs: 5,
    };

    await expect(acquireChatSyncDB(opts)).rejects.toThrow(
      "timed out waiting for chat SyncDB",
    );
    expect(stalled.close).toHaveBeenCalledTimes(1);

    await expect(acquireChatSyncDB(opts)).resolves.toBe(ready);
    await releaseChatSyncDB(opts.project_id, opts.path);
  });

  it("shares one open between concurrent acquires of the same chat", async () => {
    const opening = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(opening);
    const opts = {
      client: {} as any,
      project_id: "project-shared",
      path: "/root/shared.chat",
    };
    const first = acquireChatSyncDB(opts);
    const second = acquireChatSyncDB({ ...opts, readyTimeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mockImmerdb).toHaveBeenCalledTimes(1);
    opening.emit("ready");
    await expect(first).resolves.toBe(opening);
    await expect(second).resolves.toBe(opening);
    // Each caller holds its own lease.
    await releaseChatSyncDB(opts.project_id, opts.path);
    await releaseChatSyncDB(opts.project_id, opts.path);
    expect(opening.close).not.toHaveBeenCalled();
  });

  it("lets a caller give up on a shared open without failing the others", async () => {
    const opening = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(opening);
    const opts = {
      client: {} as any,
      project_id: "project-patient",
      path: "/root/patient.chat",
    };
    const patient = acquireChatSyncDB(opts);
    await expect(
      acquireChatSyncDB({ ...opts, readyTimeoutMs: 5 }),
    ).rejects.toThrow("timed out waiting for chat SyncDB");
    opening.emit("ready");
    await expect(patient).resolves.toBe(opening);
    expect(mockImmerdb).toHaveBeenCalledTimes(1);
    expect(opening.close).not.toHaveBeenCalled();
    await releaseChatSyncDB(opts.project_id, opts.path);
  });

  it("fails fast for a project whose chat SyncDBs keep failing to open, then tries again", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    mockImmerdb.mockImplementation(() => new MockSyncDB(false));
    const opts = (n: number) => ({
      client: {} as any,
      project_id: "project-stuck",
      path: `/root/stuck-${n}.chat`,
      readyTimeoutMs: 5,
    });
    for (let n = 0; n < __test__.OPEN_FAILURE_THRESHOLD; n++) {
      await expect(acquireChatSyncDB(opts(n))).rejects.toThrow(
        "timed out waiting for chat SyncDB",
      );
    }
    expect(mockImmerdb).toHaveBeenCalledTimes(__test__.OPEN_FAILURE_THRESHOLD);

    // During the backoff: an immediate, explicit error, and no new open.
    await expect(acquireChatSyncDB(opts(9))).rejects.toThrow(
      "chat SyncDBs of this project failed to open 3 times recently",
    );
    expect(mockImmerdb).toHaveBeenCalledTimes(__test__.OPEN_FAILURE_THRESHOLD);

    // Another project is not affected.
    const other = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(other);
    await expect(
      acquireChatSyncDB({ ...opts(0), project_id: "project-fine" }),
    ).resolves.toBe(other);
    await releaseChatSyncDB("project-fine", opts(0).path);

    // After the backoff an open is tried again, and a success clears it.
    now += __test__.OPEN_FAILURE_BACKOFF_MS;
    const ready = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(ready);
    await expect(acquireChatSyncDB(opts(10))).resolves.toBe(ready);
    await releaseChatSyncDB("project-stuck", opts(10).path);
    mockImmerdb.mockImplementation(() => new MockSyncDB(false));
    await expect(acquireChatSyncDB(opts(11))).rejects.toThrow(
      "timed out waiting for chat SyncDB",
    );
  });
});
