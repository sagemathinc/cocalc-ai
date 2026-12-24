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
  CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS,
  canonicalChatPath,
  getChatSyncDBCounts,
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

    const { open } = getChatSyncDBCounts();
    expect(getChatSyncDBCounts().inUse).toBe(1);
    await releaseChatSyncDB(opts.project_id, opts.path);
    await releaseChatSyncDB(opts.project_id, "/home/user/nested/test.chat");
    // released, but still open for a while
    expect(getChatSyncDBCounts()).toEqual({ open, inUse: 0 });
    expect(open).toBeGreaterThan(0);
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

  const chat = (project_id: string, path: string, readyTimeoutMs?: number) => ({
    client: {} as any,
    project_id,
    path,
    ...(readyTimeoutMs != null ? { readyTimeoutMs } : {}),
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("shares one open between concurrent acquires of the same chat", async () => {
    const opening = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(opening);
    const first = acquireChatSyncDB(chat("p-shared", "/root/a.chat"));
    const second = acquireChatSyncDB(chat("p-shared", "/root/a.chat", 60_000));
    await tick();
    expect(mockImmerdb).toHaveBeenCalledTimes(1);
    opening.emit("ready");
    await expect(first).resolves.toBe(opening);
    await expect(second).resolves.toBe(opening);
    // Each caller holds its own lease.
    await releaseChatSyncDB("p-shared", "/root/a.chat");
    await releaseChatSyncDB("p-shared", "/root/a.chat");
    expect(opening.close).not.toHaveBeenCalled();
  });

  it("gives each caller its own deadline: a patient caller outlasts an impatient first one", async () => {
    const opening = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(opening);
    const impatient = acquireChatSyncDB(chat("p-order", "/root/b.chat", 5));
    const patient = acquireChatSyncDB(chat("p-order", "/root/b.chat", 5_000));
    await expect(impatient).rejects.toThrow(
      "timed out waiting for chat SyncDB",
    );
    // Ready after the first caller's deadline: the patient one still gets it.
    opening.emit("ready");
    await expect(patient).resolves.toBe(opening);
    expect(mockImmerdb).toHaveBeenCalledTimes(1);
    expect(opening.close).not.toHaveBeenCalled();
    expect(__test__.failures("p-order", "/root/b.chat")).toBe(0);
    await releaseChatSyncDB("p-order", "/root/b.chat");
  });

  it("lets an impatient caller that joins later give up without failing the patient first one", async () => {
    const opening = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(opening);
    const patient = acquireChatSyncDB(chat("p-order2", "/root/c.chat", 5_000));
    await expect(
      acquireChatSyncDB(chat("p-order2", "/root/c.chat", 5)),
    ).rejects.toThrow("timed out waiting for chat SyncDB");
    opening.emit("ready");
    await expect(patient).resolves.toBe(opening);
    expect(opening.close).not.toHaveBeenCalled();
    await releaseChatSyncDB("p-order2", "/root/c.chat");
  });

  it("bounds a caller that passes no timeout, counts the failure, and retries with a fresh open", async () => {
    jest.useFakeTimers();
    try {
      const stuck = new MockSyncDB(false);
      const fresh = new MockSyncDB(true);
      mockImmerdb.mockReturnValueOnce(stuck).mockReturnValueOnce(fresh);
      const waiting = acquireChatSyncDB(chat("p-default", "/root/d.chat"));
      const outcome = expect(waiting).rejects.toThrow(
        `after ${CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS}ms`,
      );
      await jest.advanceTimersByTimeAsync(CHAT_SYNCDB_DEFAULT_READY_TIMEOUT_MS);
      await outcome;
      // The last caller left: the open failed, was closed once and counted.
      expect(stuck.close).toHaveBeenCalledTimes(1);
      expect(__test__.failures("p-default", "/root/d.chat")).toBe(1);
      expect(__test__.pendingOpens()).toBe(0);
      // A late ready of the abandoned open changes nothing.
      stuck.emit("ready");
      await expect(
        acquireChatSyncDB(chat("p-default", "/root/d.chat")),
      ).resolves.toBe(fresh);
      expect(mockImmerdb).toHaveBeenCalledTimes(2);
      expect(__test__.failures("p-default", "/root/d.chat")).toBe(0);
      await releaseChatSyncDB("p-default", "/root/d.chat");
    } finally {
      jest.useRealTimers();
    }
  });

  it("rejects every waiting caller on an error, closes once, and stops listening", async () => {
    const failing = new MockSyncDB(false);
    mockImmerdb.mockReturnValue(failing);
    const a = acquireChatSyncDB(chat("p-error", "/root/e.chat", 5_000));
    const b = acquireChatSyncDB(chat("p-error", "/root/e.chat", 5_000));
    await tick();
    failing.emit("error", new Error("SQLITE_BUSY"));
    await expect(a).rejects.toThrow("SQLITE_BUSY");
    await expect(b).rejects.toThrow("SQLITE_BUSY");
    expect(failing.close).toHaveBeenCalledTimes(1);
    expect(__test__.failures("p-error", "/root/e.chat")).toBe(1);
    expect(failing.listenerCount("ready")).toBe(0);
    expect(failing.listenerCount("error")).toBe(0);
    expect(__test__.pendingOpens()).toBe(0);
  });

  it("does not count short timeouts of a slow chat toward the backoff", async () => {
    mockImmerdb.mockImplementation(() => new MockSyncDB(false));
    // Short (recovery-length) waits give up on a slow but healthy chat.
    for (let n = 0; n < __test__.OPEN_FAILURE_THRESHOLD + 1; n++) {
      await expect(
        acquireChatSyncDB(chat("p-slow", "/root/slow.chat", 5)),
      ).rejects.toThrow("timed out waiting for chat SyncDB");
    }
    expect(__test__.failures("p-slow", "/root/slow.chat")).toBe(0);
    // A turn with its full deadline still gets to try, and succeeds.
    const ready = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(ready);
    await expect(
      acquireChatSyncDB(chat("p-slow", "/root/slow.chat", 60_000)),
    ).resolves.toBe(ready);
    await releaseChatSyncDB("p-slow", "/root/slow.chat");
  });

  it("backs off one chat that keeps failing, without stopping the project's other chats", async () => {
    __test__.setMinCountedTimeoutMs(5);
    mockImmerdb.mockImplementation(() => new MockSyncDB(false));
    for (let n = 0; n < __test__.OPEN_FAILURE_THRESHOLD; n++) {
      await expect(
        acquireChatSyncDB(chat("p-one", "/root/broken.chat", 5)),
      ).rejects.toThrow("timed out waiting for chat SyncDB");
    }
    const opens = mockImmerdb.mock.calls.length;
    await expect(
      acquireChatSyncDB(chat("p-one", "/root/broken.chat", 5)),
    ).rejects.toThrow("failed to open 3 times recently");
    expect(mockImmerdb).toHaveBeenCalledTimes(opens);
    const healthy = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(healthy);
    await expect(
      acquireChatSyncDB(chat("p-one", "/root/healthy.chat", 5)),
    ).resolves.toBe(healthy);
    await releaseChatSyncDB("p-one", "/root/healthy.chat");
  });

  it("backs off a whole project when two of its chats keep failing, then tries again", async () => {
    __test__.setMinCountedTimeoutMs(5);
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    mockImmerdb.mockImplementation(() => new MockSyncDB(false));
    for (const path of ["/root/x.chat", "/root/y.chat"]) {
      for (let n = 0; n < __test__.OPEN_FAILURE_THRESHOLD; n++) {
        await expect(
          acquireChatSyncDB(chat("p-many", path, 5)),
        ).rejects.toThrow("timed out waiting for chat SyncDB");
      }
    }
    const opens = mockImmerdb.mock.calls.length;
    await expect(
      acquireChatSyncDB(chat("p-many", "/root/z.chat", 5)),
    ).rejects.toThrow(
      "chat SyncDBs of this project keep failing to open (2 chats)",
    );
    expect(mockImmerdb).toHaveBeenCalledTimes(opens);

    // Another project is not affected.
    const other = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(other);
    await expect(
      acquireChatSyncDB(chat("p-fine", "/root/z.chat", 5)),
    ).resolves.toBe(other);
    await releaseChatSyncDB("p-fine", "/root/z.chat");

    // After the backoff, opens are tried again; expired records are pruned.
    now += __test__.OPEN_FAILURE_BACKOFF_MS + __test__.OPEN_FAILURE_WINDOW_MS;
    const ready = new MockSyncDB(true);
    mockImmerdb.mockReturnValueOnce(ready);
    await expect(
      acquireChatSyncDB(chat("p-many", "/root/z.chat", 5)),
    ).resolves.toBe(ready);
    expect(__test__.failures("p-many", "/root/x.chat")).toBe(0);
    await releaseChatSyncDB("p-many", "/root/z.chat");
  });
});
