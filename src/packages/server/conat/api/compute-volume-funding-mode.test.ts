/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

// Switching a volume's funding mode: a live volume switches (one write, one
// event, one queued transition); a deleted or deleting volume is refused
// before anything is written; and a delete that begins while the request is
// being authorized is caught by the write itself.

import { setVolumeFundingMode } from "./compute";
import {
  appendComputeVolumeEvent,
  beginComputeVolumeFundingTransition,
  resolveOwnedComputeVolume,
} from "@cocalc/server/compute/volume-db";
import { enqueueComputeWork } from "@cocalc/server/compute/db";
import { assertDedicatedHostAdmissionForAccount } from "@cocalc/server/project-host/admission";
import {
  requireComputeOwnerFreshAuth,
  routeComputeOwnerMutation,
} from "@cocalc/server/compute/owner-resource-mutation";

jest.mock("@cocalc/server/compute/config");
jest.mock("@cocalc/server/compute/provider");
jest.mock("@cocalc/server/compute/db");
jest.mock("@cocalc/server/compute/volume-db");
jest.mock("@cocalc/server/project-host/admission");
jest.mock("@cocalc/server/project-host/spend");
jest.mock("@cocalc/server/compute/owner-resource-mutation");
jest.mock("./dangerous-session-auth");
jest.mock("./hosts");
jest.mock("@cocalc/server/accounts/is-admin", () => ({
  __esModule: true,
  default: async () => false,
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));

const owner = "10000000-0000-4000-8000-000000000001";
const volumeId = "10000000-0000-4000-8000-000000000002";

function volume(patch: Record<string, unknown> = {}): any {
  return {
    id: volumeId,
    name: "home",
    owner_account_id: owner,
    project_id: null,
    provider: "nebius",
    region: "eu-north1",
    role: "home",
    funding_mode: "account-prepaid",
    state: "ready",
    desired_state: "ready",
    ready_at: new Date(Date.now() - 3_600_000),
    deleted_at: null,
    billing_state: "active",
    authorized_monthly_cost: "2.000000",
    metadata: { billing: { rate: { hourly_cost_usd: "0.01" } } },
    ...patch,
  };
}

const request = {
  account_id: owner,
  id_or_name: "home",
  funding_mode: "account-postpaid" as const,
  idempotency_key: "switch-1",
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(routeComputeOwnerMutation).mockResolvedValue(undefined);
  jest.mocked(requireComputeOwnerFreshAuth).mockResolvedValue(undefined);
  jest
    .mocked(assertDedicatedHostAdmissionForAccount)
    .mockResolvedValue(undefined as any);
  jest
    .mocked(beginComputeVolumeFundingTransition)
    .mockImplementation(async (_id, mode) =>
      volume({
        billing_state: "transitioning",
        metadata: { billing: { pending_funding_mode: mode } },
      }),
    );
});

it("control: a ready, live volume switches: one write, one event, one queued transition", async () => {
  jest.mocked(resolveOwnedComputeVolume).mockResolvedValue(volume());
  await setVolumeFundingMode(request);
  expect(beginComputeVolumeFundingTransition).toHaveBeenCalledTimes(1);
  expect(beginComputeVolumeFundingTransition).toHaveBeenCalledWith(
    volumeId,
    "account-postpaid",
  );
  expect(appendComputeVolumeEvent).toHaveBeenCalledTimes(1);
  expect(jest.mocked(appendComputeVolumeEvent).mock.calls[0][0]).toMatchObject({
    action: "funding-mode-change",
    details: { from: "account-prepaid", to: "account-postpaid" },
  });
  expect(enqueueComputeWork).toHaveBeenCalledTimes(1);
  expect(jest.mocked(enqueueComputeWork).mock.calls[0][0]).toMatchObject({
    resource_kind: "volume",
    resource_id: volumeId,
    action: "funding_transition",
    payload: { funding_mode: "account-postpaid" },
  });
});

it.each([
  ["deleted (deleted_at set)", { deleted_at: new Date() }],
  ["being deleted (desired_state 'deleted')", { desired_state: "deleted" }],
])("a volume %s is refused before any write", async (_what, patch) => {
  jest.mocked(resolveOwnedComputeVolume).mockResolvedValue(volume(patch));
  await expect(setVolumeFundingMode(request)).rejects.toThrow(
    "the volume is deleted or being deleted",
  );
  expect(beginComputeVolumeFundingTransition).not.toHaveBeenCalled();
  expect(appendComputeVolumeEvent).not.toHaveBeenCalled();
  expect(enqueueComputeWork).not.toHaveBeenCalled();
});

it("a delete that begins during authorization: the write misses, the switch is refused and nothing is queued", async () => {
  // (read as live; the delete is recorded while fresh auth is checked)
  jest.mocked(resolveOwnedComputeVolume).mockResolvedValue(volume());
  jest.mocked(beginComputeVolumeFundingTransition).mockResolvedValue(undefined);
  await expect(setVolumeFundingMode(request)).rejects.toThrow(
    "the volume is deleted or being deleted",
  );
  expect(beginComputeVolumeFundingTransition).toHaveBeenCalledTimes(1);
  expect(appendComputeVolumeEvent).not.toHaveBeenCalled();
  expect(enqueueComputeWork).not.toHaveBeenCalled();
});
