/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import assert from "node:assert/strict";
import test from "node:test";

import { FALLBACK_ACCOUNT_UUID } from "@cocalc/util/misc";
import { resolveCurrentProjectConatClient } from "./current-project-client";
import { usesScopedCredential } from "./managed-connector-auth";

const OWN = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function setup({
  agentMode = true,
  apiKey,
  remoteUser,
}: {
  agentMode?: boolean;
  apiKey?: string;
  remoteUser?: Record<string, unknown>;
} = {}) {
  const opened: string[] = [];
  const resolve = (projectIdentifier?: string) =>
    resolveCurrentProjectConatClient<string>({
      ctx: {
        apiBaseUrl: "https://example.invalid",
        apiKey,
        timeoutMs: 1000,
        globals: {},
        remote: { client: "hub-client", user: remoteUser },
      },
      projectIdentifier,
      env: { COCALC_PROJECT_ID: OWN },
      agentMode,
      maxTransportTimeoutMs: 1000,
      openCurrentProjectConnection: async ({ projectId }) => {
        opened.push(projectId);
        return {
          client: "project-client",
          project: { project_id: projectId, title: projectId, host_id: null },
        };
      },
    });
  return { resolve, opened };
}

test("an agent reaches its own project directly, as project exec does", async () => {
  const { resolve, opened } = setup();
  for (const identifier of [undefined, OWN, ` ${OWN} `]) {
    const current = await resolve(identifier);
    assert.equal(current?.client, "project-client");
    assert.equal(current?.project.project_id, OWN);
  }
  assert.deepEqual(opened, [OWN, OWN, OWN]);
});

test("any other project takes the routed, per-project authorized path", async () => {
  const { resolve, opened } = setup();
  assert.equal(await resolve(OTHER), undefined);
  assert.equal(await resolve("some title"), undefined);
  assert.deepEqual(opened, []);
});

test("an explicit API key never borrows the agent runtime connection", async () => {
  const { resolve, opened } = setup({ apiKey: "scoped-key" });
  assert.equal(await resolve(OWN), undefined);
  assert.deepEqual(opened, []);
});

test("a project-scoped remote is used only for its own project", async () => {
  const { resolve } = setup({
    agentMode: false,
    remoteUser: { project_id: OWN },
  });
  assert.equal((await resolve())?.client, "hub-client");
  assert.equal(await resolve(OTHER), undefined);
});

test("an ordinary account session is unaffected", async () => {
  const { resolve, opened } = setup({
    agentMode: false,
    remoteUser: { account_id: OTHER },
  });
  assert.equal(await resolve(), undefined);
  assert.equal(await resolve(OWN), undefined);
  assert.deepEqual(opened, []);
  assert.equal(
    usesScopedCredential({
      remote: { user: { account_id: OTHER, auth_actor: "account" } },
    }),
    false,
  );
  // an account-level API key connects as the account: it keeps the hub copy
  assert.equal(
    usesScopedCredential({ remote: { user: { account_id: OTHER } } }),
    false,
  );
});

test("a hub-password session acting for an account keeps the hub copy", () => {
  // no account id on the remote; the account is resolved from --account-id
  // or the default admin account
  assert.equal(
    usesScopedCredential({ accountId: OTHER, remote: { user: {} } }),
    false,
  );
  assert.equal(usesScopedCredential({ accountId: OTHER, remote: {} }), false);
  // but not the project-scoped fallback, nor an account id next to a
  // project-scoped remote
  assert.equal(
    usesScopedCredential({
      accountId: FALLBACK_ACCOUNT_UUID,
      remote: { user: { project_id: OWN } },
    }),
    true,
  );
  assert.equal(
    usesScopedCredential({
      accountId: OTHER,
      remote: { user: { project_id: OWN } },
    }),
    true,
  );
  assert.equal(
    usesScopedCredential({
      accountId: OTHER,
      remote: { user: { auth_actor: "agent" } },
    }),
    true,
  );
});

test("a remote with both an account and a project acts as the project", () => {
  // as hub calls pick the project first (core/context.ts)
  assert.equal(
    usesScopedCredential({
      accountId: OTHER,
      remote: { user: { account_id: OTHER, project_id: OWN } },
    }),
    true,
  );
});

test("managed connector keys, agent tokens and project-scoped keys are scoped", () => {
  assert.equal(
    usesScopedCredential({
      managedConnector: { keyFile: "/k", sourceProjectId: OWN },
      remote: { user: { account_id: OTHER } },
    }),
    true,
  );
  assert.equal(
    usesScopedCredential({
      remote: { user: { account_id: OTHER, auth_actor: "agent" } },
    }),
    true,
  );
  assert.equal(
    usesScopedCredential({ remote: { user: { project_id: OWN } } }),
    true,
  );
  assert.equal(usesScopedCredential({ remote: { user: {} } }), true);
});
