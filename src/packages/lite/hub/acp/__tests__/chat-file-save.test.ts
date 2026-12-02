import { saveChatFileToDiskBestEffort } from "../chat-file-save";

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

describe("saveChatFileToDiskBestEffort", () => {
  it("saves the document to disk", async () => {
    const save_to_disk = jest.fn(async () => {});
    await expect(
      saveChatFileToDiskBestEffort({ syncdb: { save_to_disk }, reason: "t" }),
    ).resolves.toBe("saved");
    expect(save_to_disk).toHaveBeenCalledTimes(1);
  });

  it("skips a missing document or one without save_to_disk", async () => {
    await expect(
      saveChatFileToDiskBestEffort({ syncdb: undefined, reason: "t" }),
    ).resolves.toBe("skipped");
    await expect(
      saveChatFileToDiskBestEffort({ syncdb: {} as any, reason: "t" }),
    ).resolves.toBe("skipped");
  });

  it("with onlyIfUnsaved, writes only when the file is behind", async () => {
    const save_to_disk = jest.fn(async () => {});
    await expect(
      saveChatFileToDiskBestEffort({
        syncdb: { save_to_disk, has_unsaved_changes: () => false },
        reason: "t",
        onlyIfUnsaved: true,
      }),
    ).resolves.toBe("unchanged");
    expect(save_to_disk).not.toHaveBeenCalled();
    // undefined means "not known yet": save rather than guess
    for (const unsaved of [true, undefined]) {
      await expect(
        saveChatFileToDiskBestEffort({
          syncdb: { save_to_disk, has_unsaved_changes: () => unsaved },
          reason: "t",
          onlyIfUnsaved: true,
        }),
      ).resolves.toBe("saved");
    }
    expect(save_to_disk).toHaveBeenCalledTimes(2);
  });

  it("never throws when the save fails", async () => {
    await expect(
      saveChatFileToDiskBestEffort({
        syncdb: {
          save_to_disk: async () => {
            throw new Error("EACCES");
          },
        },
        reason: "t",
      }),
    ).resolves.toBe("failed");
  });

  it("gives up on a save that does not finish within the timeout", async () => {
    const started = Date.now();
    await expect(
      saveChatFileToDiskBestEffort({
        syncdb: { save_to_disk: () => new Promise<void>(() => {}) },
        reason: "t",
        timeoutMs: 50,
      }),
    ).resolves.toBe("failed");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
