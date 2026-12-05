/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

const warnMock = jest.fn();

jest.mock("@cocalc/backend/logger", () => {
  const log = () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args) => warnMock(...args),
    error: jest.fn(),
    silly: jest.fn(),
    extend: () => log(),
  });
  return { __esModule: true, default: log, getLogger: log };
});

import { upsertExternalCredential } from "./hosts";

describe("hosts.upsertExternalCredential refusals", () => {
  it("are logged at the hub with the reason, never the payload or metadata", async () => {
    await expect(
      upsertExternalCredential({
        project_id: "00000000-0000-4000-8000-000000000002",
        selector: {
          provider: "openai",
          kind: "codex-subscription-auth-json",
          scope: "account",
          owner_account_id: "00000000-0000-4000-8000-000000000001",
        },
        payload: "secret-auth-json",
        metadata: { email: "person@example.com" },
      }),
    ).rejects.toThrow("host_id must be specified");
    const calls = warnMock.mock.calls.filter(
      ([message]) => message === "hosts.upsertExternalCredential refused",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      project_id: "00000000-0000-4000-8000-000000000002",
      provider: "openai",
      scope: "account",
      err: "host_id must be specified",
    });
    const logged = JSON.stringify(calls);
    expect(logged).not.toContain("secret-auth-json");
    expect(logged).not.toContain("person@example.com");
  });
});
