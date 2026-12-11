/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { validSaveCondition } from "./fs";

const hash = "a".repeat(64);

describe("validSaveCondition", () => {
  it("only an absent condition means an unconditional save", () => {
    expect(validSaveCondition(undefined)).toBeUndefined();
    expect(validSaveCondition(null)).toBeUndefined();
  });

  it("accepts exactly createOnly: true, or 1 to 4 sha256 hashes", () => {
    expect(validSaveCondition({ createOnly: true })).toEqual({
      createOnly: true,
    });
    expect(validSaveCondition({ ifDiskSha256: [hash] })).toEqual({
      ifDiskSha256: [hash],
    });
    expect(
      validSaveCondition({ ifDiskSha256: [hash, hash, hash, hash] }),
    ).toEqual({ ifDiskSha256: [hash, hash, hash, hash] });
  });

  it.each([
    ["an empty object", {}],
    ["createOnly false", { createOnly: false }],
    ["createOnly not a boolean", { createOnly: 1 }],
    ["both fields", { createOnly: true, ifDiskSha256: [hash] }],
    ["no hashes", { ifDiskSha256: [] }],
    ["five hashes", { ifDiskSha256: [hash, hash, hash, hash, hash] }],
    ["a bad hash", { ifDiskSha256: ["A".repeat(64)] }],
    ["hashes not a list", { ifDiskSha256: hash }],
    ["an unknown field", { ifDiskSha256: [hash], force: true }],
    ["a list", [hash]],
    ["a string", "createOnly"],
    ["false", false],
  ])("refuses %s", (_name, condition) => {
    expect(() => validSaveCondition(condition)).toThrow(
      expect.objectContaining({ code: "EINVAL" }),
    );
  });
});
