/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { claudeSignInRefusal } from "./claude-sign-in";

const failed = (message: string, errorKind = "authentication_failed") => ({
  code: -32603,
  message: `Internal error: ${message}`,
  data: { errorKind },
});

describe("claudeSignInRefusal", () => {
  it.each([
    failed("Failed to authenticate: OAuth token revoked. Log in again."),
    failed("Failed to authenticate. API Error: 401 invalid bearer token"),
    failed("API Error: 403 OAuth token revoked"),
    failed("not allowed", "oauth_org_not_allowed"),
    { code: -32000, message: "Authentication required" },
  ])("counts a refused sign-in: %j", (error) => {
    expect(claudeSignInRefusal(error)).toBe(true);
  });

  it.each([
    // A gateway, or this project may not use it: reconnecting cannot help.
    failed("Failed to authenticate. API Error: 403 Request not allowed"),
    // CoCalc's own relay, about its session on the host.
    failed("API Error: 401 Relay session is suspended"),
    failed("API Error: 401 invalid or expired funded proxy credential"),
    failed("API Error: 529", "overloaded"),
    failed("limit", "rate_limit"),
    { code: -32603, message: "Failed to authenticate" },
    new Error("Failed to authenticate"),
    undefined,
  ])("does not count another failure: %j", (error) => {
    expect(claudeSignInRefusal(error)).toBe(false);
  });
});
