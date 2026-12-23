/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A create's pending mark records the provider account of the very
// credentials the create is sent with: a settings change between reading
// them and sending the create does not change it (a later lookup in the new
// account would otherwise answer "none" for an instance made in the old).

let account = "project-A";
const getContext = jest.fn(async () => ({
  config: {},
  creds: { account },
}));
const createHost = jest.fn(
  async (
    _spec: any,
    _creds: any,
    opts?: { beforeSend?: () => Promise<void> },
  ) => {
    // the configured account changes after the credentials were read
    account = "project-B";
    await opts?.beforeSend?.();
    return { provider: "nebius", instance_id: "i-1", ssh_user: "user" };
  },
);

jest.mock("./providers", () => ({
  ...jest.requireActual("./providers"),
  getComputeProviderAdapter: () => ({
    capabilities: { provisionalInstanceIds: false },
    getContext,
    scopeAccount: (creds: any) => creds.account,
    resolveSubnetwork: async () => undefined,
    assertNetworkSecurity: async () => {},
    specTags: () => undefined,
    specMetadata: () => ({}),
    resolveSpec: async (_vm: any, managed: any) => managed,
    cloud: { createHost },
  }),
}));
jest.mock("./vm-ssh-identity", () => ({
  ...jest.requireActual("./vm-ssh-identity"),
  ensureComputeVmControllerPublicKey: async () => "ssh-ed25519 AAAA",
}));

import { createProviderComputeVm } from "./provider";
import type { ComputeVmRow } from "./types";

it("beforeSend gets the account of the credentials the create is sent with", async () => {
  const sent: any[] = [];
  const runtime = await createProviderComputeVm(
    {
      id: "11111111-1111-4111-8111-111111111111",
      provider: "nebius",
      region: "eu-north1",
      machine_type: "m",
      cpu: 2,
      ram_gb: 8,
      operating_system: "windows",
      provider_instance_id: "box",
      owner_account_id: "22222222-2222-4222-8222-222222222222",
      metadata: {},
    } as unknown as ComputeVmRow,
    undefined,
    { beforeSend: async (info) => void sent.push(info) },
  );
  expect(sent).toEqual([{ account: "project-A" }]);
  expect(runtime.scope_account).toBe("project-A");
  expect(getContext).toHaveBeenCalledTimes(1);
});
