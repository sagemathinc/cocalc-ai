/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { isIncludedAiEnabled } from "./included-ai";

describe("isIncludedAiEnabled", () => {
  it("is on only when the site turns site-funded Codex on", () => {
    expect(isIncludedAiEnabled(true)).toBe(true);
    expect(isIncludedAiEnabled("true")).toBe(true);
    for (const value of [false, "false", undefined, null, "", 0]) {
      expect(isIncludedAiEnabled(value)).toBe(false);
    }
  });
});
