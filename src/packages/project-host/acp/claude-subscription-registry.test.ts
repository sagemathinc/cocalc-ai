/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import callHub from "@cocalc/conat/hub/call-hub";
import { getClaudeSubscriptionCredential } from "./claude-subscription-registry";
import {
  CredentialAccessError,
  CredentialRevokedError,
} from "./credential-http-relay";

jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(),
}));
let mockClient: unknown = { id: "client" };
jest.mock("../master-conat-client", () => ({
  getMasterConatClient: () => mockClient,
}));
jest.mock("../sqlite/hosts", () => ({ getLocalHostId: () => "host-a" }));

const mockCallHub = callHub as jest.MockedFunction<typeof callHub>;
const binding = {
  projectId: "1892b11a-6c63-4a92-988d-01dcddc0bc79",
  accountId: "8a52c640-079f-496d-85cb-0147bdf9fd6d",
  credentialId: "2413dc6d-028a-471f-a3b4-6ddc59fe6cc6",
};
const record = {
  id: binding.credentialId,
  payload: "token",
  metadata: { cocalc_credential_profile: "claude-subscription-v1" },
};

async function failure(): Promise<unknown> {
  return await getClaudeSubscriptionCredential(binding).then(
    () => {
      throw Error("expected a failure");
    },
    (err) => err,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockClient = { id: "client" };
});

test("resolves the credential", async () => {
  mockCallHub.mockResolvedValueOnce(record);
  expect(await getClaudeSubscriptionCredential(binding)).toEqual({
    payload: "token",
  });
});

test.each([
  ["no such credential (or revoked)", undefined],
  ["another credential", { ...record, id: binding.projectId }],
  ["another kind of credential", { ...record, metadata: {} }],
])("the hub answers %s: the credential is gone", async (_case, answer) => {
  mockCallHub.mockResolvedValueOnce(answer);
  expect(await failure()).toBeInstanceOf(CredentialRevokedError);
});

test("a hub call that fails does not count as a revoked credential", async () => {
  mockCallHub.mockRejectedValueOnce(Error("timeout"));
  const err = await failure();
  expect(err).not.toBeInstanceOf(CredentialRevokedError);
  expect(`${err}`).toMatch("timeout");
});

test("no hub connection does not count as a revoked credential", async () => {
  mockClient = undefined;
  const err = await failure();
  expect(err).not.toBeInstanceOf(CredentialRevokedError);
  expect(`${err}`).toMatch("no hub connection");
  expect(mockCallHub).not.toHaveBeenCalled();
});

test.each([
  "host is not authorized for this credential project",
  "Error: host is not authorized for this credential project - callHub: subject='s', name='n', code='unknown'",
])("the hub refuses the credential to this project: %s", async (text) => {
  mockCallHub.mockRejectedValueOnce(Error(text));
  const err = await failure();
  expect(err).toBeInstanceOf(CredentialAccessError);
  expect(err).not.toBeInstanceOf(CredentialRevokedError);
});

test("the refusal's text inside another failure stays a failed lookup", async () => {
  mockCallHub.mockRejectedValueOnce(
    Error("timeout: host is not authorized for this credential project"),
  );
  expect(await failure()).not.toBeInstanceOf(CredentialAccessError);
});
