/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import {
  siteFundedClaudeAvailable,
  useSiteFundedClaudeAvailable,
} from "./site-funded-claude";

test("CoCalc-funded Claude is never offered", async () => {
  expect(await siteFundedClaudeAvailable("account-a")).toBe(false);
  expect(await siteFundedClaudeAvailable(undefined)).toBe(false);
  expect(useSiteFundedClaudeAvailable()).toBe(false);
});
