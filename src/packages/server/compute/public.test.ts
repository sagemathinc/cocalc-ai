/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { publicComputeVmMetadata, publicDeletesAt } from "./public";

describe("managed compute public metadata", () => {
  it("does not expose the worker's alert queue, provider creates or conflicting instances", () => {
    expect(
      publicComputeVmMetadata({
        pending_alerts: [{ key: "k", subject: "s", body: "an error" }],
        delivered_alerts: ["k"],
        provider_create: { state: "pending", account: "project-1" },
        conflicting_instances: [{ instance_id: "i-1", account: "project-1" }],
        machine: { cpu: 2 },
      }),
    ).toEqual({ machine: { cpu: 2 } });
  });
  it("does not expose the internal sponsor reservation or payer routing reference", () => {
    expect(
      publicComputeVmMetadata({
        billing: {
          funding_mode: "account-prepaid",
          course_funding: {
            source: { payer_account_id: "payer" },
            binding: { payer_authority_epoch: "private" },
          },
          past_course_funding: { source: { payer_account_id: "payer" } },
        },
      }),
    ).toEqual({ billing: { funding_mode: "account-prepaid" } });
  });
  it("has the date of a deletion, but not why, nor what its owner was told", () => {
    const metadata = {
      billing: {
        funding_mode: "account-prepaid",
        enforcement: {
          state: "stopped_billing_blocked",
          deletion: { delete_at: "2030-01-04T00:00:00.000Z", notices: {} },
        },
      },
    };
    expect(publicComputeVmMetadata(metadata)).toEqual({
      billing: { funding_mode: "account-prepaid" },
    });
    const vm = { desired_state: "stopped", metadata };
    const date = "2030-01-04T00:00:00.000Z";
    expect(publicDeletesAt(vm)).toBe(date);
    for (const [expires_at, first] of [
      ["2030-01-03T00:00:00.000Z", "2030-01-03T00:00:00.000Z"],
      ["2030-01-05T00:00:00.000Z", date],
    ])
      expect(publicDeletesAt({ ...vm, expires_at: new Date(expires_at) })).toBe(
        first,
      );
    expect(publicDeletesAt({ ...vm, desired_state: "deleted" })).toBeNull();
    expect(publicDeletesAt({ desired_state: "stopped" })).toBeNull();
  });
  it("removes every authorized-key snapshot without hiding runtime state", () => {
    expect(
      publicComputeVmMetadata({
        ssh_public_keys: ["top-level-account-key"],
        project_ssh_public_keys: ["top-level-project-key"],
        provider_observation: { state: "running" },
        runtime: {
          private_ip: "10.0.0.2",
          ssh_public_key: "runtime-primary-key",
          ssh_public_keys: ["runtime-account-key"],
          project_ssh_public_keys: ["runtime-project-key"],
        },
        billing: { funding_mode: "account-prepaid" },
      }),
    ).toEqual({
      runtime: { private_ip: "10.0.0.2" },
      billing: { funding_mode: "account-prepaid" },
    });
  });
});
