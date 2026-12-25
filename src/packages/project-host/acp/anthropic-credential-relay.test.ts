/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import callHub from "@cocalc/conat/hub/call-hub";
import {
  getAnthropicAccountCredential,
  touchAnthropicAccountCredential,
} from "./anthropic-credential-relay";
import {
  CredentialAccessError,
  CredentialRevokedError,
} from "./credential-http-relay";

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("../master-conat-client", () => ({
  getMasterConatClient: () => ({ id: "client" }),
}));
jest.mock("../sqlite/hosts", () => ({
  getLocalHostId: () => "host-a",
}));

const PROJECT_ID = "1892b11a-6c63-4a92-988d-01dcddc0bc79";
const ACCOUNT_ID = "8a52c640-079f-496d-85cb-0147bdf9fd6d";
const CREDENTIAL_ID = "2413dc6d-028a-471f-a3b4-6ddc59fe6cc6";
const mockCallHub = callHub as jest.MockedFunction<typeof callHub>;
const binding = {
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  credentialId: CREDENTIAL_ID,
};
const selector = {
  provider: "anthropic",
  kind: "anthropic-api-key",
  scope: "account",
  owner_account_id: ACCOUNT_ID,
};

beforeEach(() => {
  jest.clearAllMocks();
});

test("resolves one exact account credential", async () => {
  mockCallHub.mockResolvedValueOnce({
    id: CREDENTIAL_ID,
    payload: " sk-ant-account-secret\n",
    metadata: { cocalc_credential_profile: "anthropic-api-key-v1" },
  });
  await expect(getAnthropicAccountCredential(binding)).resolves.toBe(
    "sk-ant-account-secret",
  );
  expect(mockCallHub.mock.calls[0][0]).toMatchObject({
    host_id: "host-a",
    name: "hosts.getExternalCredential",
    args: [
      {
        project_id: PROJECT_ID,
        selector,
        credential_id: CREDENTIAL_ID,
      },
    ],
  });
});

test("fails closed on malformed IDs and wrong provider profiles", async () => {
  await expect(
    getAnthropicAccountCredential({ ...binding, credentialId: ".." }),
  ).rejects.toThrow("Invalid");
  expect(mockCallHub).not.toHaveBeenCalled();

  mockCallHub.mockResolvedValueOnce({
    id: CREDENTIAL_ID,
    payload: "other-secret",
    metadata: { cocalc_credential_profile: "some-other-profile" },
  });
  await expect(getAnthropicAccountCredential(binding)).rejects.toThrow(
    "unavailable or revoked",
  );
});

test("tells a revoked key from a lookup that failed", async () => {
  mockCallHub.mockResolvedValueOnce(undefined);
  await expect(getAnthropicAccountCredential(binding)).rejects.toBeInstanceOf(
    CredentialRevokedError,
  );
  mockCallHub.mockRejectedValueOnce(Error("timeout"));
  await expect(
    getAnthropicAccountCredential(binding),
  ).rejects.not.toBeInstanceOf(CredentialRevokedError);
});

test("tells the hub's refusal for this project from a lookup that failed", async () => {
  mockCallHub.mockRejectedValueOnce(
    Error(
      "host is not authorized for this credential project - callHub: name='n'",
    ),
  );
  await expect(getAnthropicAccountCredential(binding)).rejects.toBeInstanceOf(
    CredentialAccessError,
  );
});

test("touching records use of the exact credential, and fails when it changed", async () => {
  mockCallHub.mockResolvedValueOnce(true);
  await expect(touchAnthropicAccountCredential(binding)).resolves.toBe(
    undefined,
  );
  expect(mockCallHub.mock.calls[0][0]).toMatchObject({
    name: "hosts.touchExternalCredential",
    args: [{ project_id: PROJECT_ID, selector, credential_id: CREDENTIAL_ID }],
  });
  mockCallHub.mockResolvedValueOnce(false);
  await expect(touchAnthropicAccountCredential(binding)).rejects.toBeInstanceOf(
    CredentialRevokedError,
  );
});

test("touching never calls a key revoked because the call failed", async () => {
  mockCallHub.mockRejectedValueOnce(Error("hub detail"));
  const failed = await touchAnthropicAccountCredential(binding).catch(
    (err) => err,
  );
  expect(failed).not.toBeInstanceOf(CredentialRevokedError);
  expect(failed.message).toMatch(/could not be checked just now/);
  expect(failed.message).not.toMatch(/revoked|reconnect|hub detail/i);
  mockCallHub.mockRejectedValueOnce(
    Error(
      "host is not authorized for this credential project - callHub: name='n'",
    ),
  );
  await expect(touchAnthropicAccountCredential(binding)).rejects.toBeInstanceOf(
    CredentialAccessError,
  );
});
