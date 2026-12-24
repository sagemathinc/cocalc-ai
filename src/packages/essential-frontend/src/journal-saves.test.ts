/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import {
  isRefusedSave,
  JournalSaves,
  wasSavedBeforeConflict,
} from "./journal-saves";

const error = (message: string, code?: string | number) =>
  Object.assign(new Error(message), { code });

describe("whether a failed save may have been carried out", () => {
  it.each([
    error("file changed on the server", "ETAG_MISMATCH"),
    error("edit journal patch is too large"),
    error("notebook is too large for the edit journal"),
    error("account 'a' is not a collaborator on project 'p'"),
    error("Error: path must be a nonempty filesystem path"),
  ])("no, it was refused: %s", (err) => {
    expect(isRefusedSave(err)).toBe(true);
  });

  it.each([
    error("timeout", 408),
    error("no subscribers matching", 503),
    error("closed"),
    error("ENOSPC: no space left on device, write"),
  ])("that isn't known: %s", (err) => {
    expect(isRefusedSave(err)).toBe(false);
  });

  it("yes, and then the file changed", () => {
    expect(
      wasSavedBeforeConflict(
        error("file changed after the journal commit", "ETAG_MISMATCH"),
      ),
    ).toBe(true);
    expect(
      wasSavedBeforeConflict(
        error("file changed on the server", "ETAG_MISMATCH"),
      ),
    ).toBe(false);
  });
});

describe("the number of a save", () => {
  const make = (saves: JournalSaves<any>, sent: string) => ({
    request: { ...saves.nextBatch(), sent },
    sent,
  });

  it("stays with a request until that has a definite answer", async () => {
    const saves = new JournalSaves<any>();
    const first = make(saves, "a");
    await expect(
      saves.send(first, async () => {
        throw error("timeout", 408);
      }),
    ).rejects.toThrow("timeout");
    expect(saves.unconfirmed).toBe(first);
    await expect(
      saves.send(make(saves, "b"), async () => undefined),
    ).rejects.toThrow("no definite answer");
    const call = jest.fn(async () => "ok");
    expect(await saves.send(first, call)).toBe("ok");
    expect(call).toHaveBeenCalledWith(first.request);
    expect(saves.unconfirmed).toBeUndefined();
    expect(saves.nextBatch()).toEqual({
      journal_id: first.request.journal_id,
      sequence: 1,
    });
  });

  it("is not used again after a refusal or for another base", async () => {
    const saves = new JournalSaves<any>();
    const refuse = async () => {
      throw error("edit journal patch is too large");
    };
    await expect(saves.send(make(saves, "a"), refuse)).rejects.toThrow();
    expect(saves.unconfirmed).toBeUndefined();
    expect(saves.nextBatch().sequence).toBe(1);
    saves.abandon();
    expect(saves.nextBatch().sequence).toBe(1);
    const lose = async () => {
      throw error("timeout", 408);
    };
    await expect(saves.send(make(saves, "a"), lose)).rejects.toThrow();
    saves.abandon();
    expect(saves.nextBatch().sequence).toBe(2);
  });
});
