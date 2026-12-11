/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Only the host serves the Sagebrush file facade (files.*), end to end: real
project-host tokens (signed and verified), the project host's conat
authorization, and real clients trying to subscribe to the facade or register
a service on it, on queue "0", on a queue of their own, and with none.  Only
the host's sqlite facts are faked.
*/

import { generateKeyPairSync } from "node:crypto";

const keys = generateKeyPairSync("ed25519");
const mockPublicKey = keys.publicKey
  .export({ format: "pem", type: "spki" })
  .toString();
const privateKey = keys.privateKey
  .export({ format: "pem", type: "pkcs8" })
  .toString();

const ACCOUNT_ID = "00000000-1000-4000-8000-000000000001";
const PROJECT_ID = "00000000-1000-4000-8000-000000000000";
const HOST_ID = "00000000-1000-4000-8000-000000000099";
const SESSION_ID = "00000000-1000-4000-8000-000000000003";

const mockUsers = { [ACCOUNT_ID]: { group: "owner" } };

jest.mock("./auth-public-key", () => ({
  getProjectHostAuthPublicKey: () => mockPublicKey,
}));
jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: () => ({ users: mockUsers }),
}));
jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("./sqlite/projects", () => ({
  getProject: (id: string) =>
    id === PROJECT_ID
      ? { project_id: id, runtime_lifecycle_revision: 1, users: mockUsers }
      : undefined,
  projectUsersGeneration: () => 0,
}));
jest.mock("./sqlite/account-revocations", () => ({
  getAccountRevokedBeforeMs: () => undefined,
}));
jest.mock("./master-status", () => ({
  getMasterConatClient: () => undefined,
}));
jest.mock("./managed-egress-runtime", () => ({
  getProjectHostManagedEgressBlockedMessage: () => undefined,
}));

import { issueProjectHostAuthToken } from "@cocalc/conat/auth/project-host-token";
import { Client, connect } from "@cocalc/conat/core/client";
import { ConatServer, init } from "@cocalc/conat/core/server";
import { createProjectHostConatAuth } from "./conat-auth";

jest.setTimeout(30_000);

const FACADE = `files.project-${PROJECT_ID}`;

describe("only the host serves files.*", () => {
  let address: string;

  beforeEach(async () => {
    const hostAuth = createProjectHostConatAuth({ host_id: HOST_ID });
    const server = init({
      port: 0,
      getUser: async (socket, ...rest) =>
        socket.handshake.auth?.service
          ? { hub_id: "system" }
          : await hostAuth.getUser(socket, ...rest),
      isAllowed: async (opts) =>
        (opts.user as any)?.hub_id === "system" || hostAuth.isAllowed(opts),
    });
    address = server.address();
  });

  afterEach(async () => {
    Client.closeAllForTests();
    await ConatServer.closeAllForTests();
  });

  const signedIn = async (auth: object) => {
    const client = connect({ address, noCache: true, auth });
    await client.waitUntilSignedIn({ timeout: 5000 });
    return client;
  };

  const tokens = () => ({
    collaborator: issueProjectHostAuthToken({
      host_id: HOST_ID,
      private_key: privateKey,
      account_id: ACCOUNT_ID,
    }).token,
    agent: issueProjectHostAuthToken({
      host_id: HOST_ID,
      private_key: privateKey,
      account_id: ACCOUNT_ID,
      auth_actor: "agent",
      project_id: PROJECT_ID,
      session_id: SESSION_ID,
    }).token,
  });

  it("refuses a collaborator's and an agent's subscriptions and service registrations on the facade", async () => {
    for (const [who, token] of Object.entries(tokens())) {
      const client = await signedIn({ bearer: token });
      for (const subject of [FACADE, "files.*", `*.project-${PROJECT_ID}`]) {
        for (const queue of ["0", "mine", undefined]) {
          const label = `${who} ${subject} queue=${queue}`;
          await expect(
            client.subscribe(subject, queue ? { queue } : undefined),
          ).rejects.toThrow();
          await expect(
            client.rpcService(subject, { x: async () => 1 }, { queue }),
          ).rejects.toThrow();
          await expect(
            client.fastRpcService(subject, async () => ({ r: label }), {
              queue,
            }),
          ).rejects.toThrow();
        }
      }
    }
  });

  it("lets the host serve it, and a collaborator's call reaches the host's service", async () => {
    const host = await signedIn({ service: true });
    await host.fastRpcService("files.*", async () => ({ r: "the host" }));
    const client = await signedIn({ bearer: tokens().collaborator });
    await expect(client.fastRpcRequest(FACADE, {})).resolves.toMatchObject({
      r: "the host",
    });
  });
});
