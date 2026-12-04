/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  reconcileHostRuntimeDeploymentsInternalHelper,
  rollbackHostRuntimeDeploymentsInternalHelper,
} from "./hosts-runtime-deployment-execution";

describe("reconcileHostRuntimeDeploymentsInternalHelper", () => {
  it("does not persist inherited desired state as a host override", async () => {
    const rolloutHostManagedComponentsInternal = jest.fn(async () => ({
      results: [],
    }));
    const getHostRuntimeDeploymentStatus = jest.fn(async (_opts: any) => ({}));

    const result = await reconcileHostRuntimeDeploymentsInternalHelper({
      account_id: "account-1",
      id: "host-1",
      components: ["project-host"],
      reason: "automatic_runtime_deployment_reconcile",
      loadHostForStartStop: async () => ({
        id: "host-1",
        status: "running",
      }),
      assertHostRunningForUpgrade: () => undefined,
      getHostRuntimeDeploymentStatus,
      computeHostRuntimeDeploymentReconcilePlan: () => ({
        requested_components: ["project-host"],
        reconciled_components: ["project-host"],
        decisions: [],
      }),
      rolloutHostManagedComponentsInternal,
    });

    // status reads here never ask the host for (slow) artifact sizes
    expect(getHostRuntimeDeploymentStatus.mock.calls).toEqual([
      [{ account_id: "account-1", id: "host-1" }],
    ]);
    expect(getHostRuntimeDeploymentStatus.mock.calls[0][0]).not.toHaveProperty(
      "include_sizes",
    );
    expect(rolloutHostManagedComponentsInternal).toHaveBeenCalledWith({
      account_id: "account-1",
      id: "host-1",
      components: ["project-host"],
      reason: "automatic_runtime_deployment_reconcile",
      record_runtime_deployments: false,
      onProgress: undefined,
    });
    expect(result).toEqual({
      host_id: "host-1",
      requested_components: ["project-host"],
      reconciled_components: ["project-host"],
      decisions: [],
      rollout_results: [],
    });
  });
});

describe("rollbackHostRuntimeDeploymentsInternalHelper", () => {
  const targetKeyForRuntimeDeployment = ({ target_type, target }) =>
    `${target_type}:${target}`;
  const resolveRollbackVersion = ({ rollbackTarget, last_known_good }) => ({
    rollback_version: last_known_good
      ? rollbackTarget.last_known_good_version
      : (rollbackTarget.previous_version ?? "project-host-v1"),
    rollback_source: last_known_good ? "last_known_good" : "previous_version",
  });

  it("rolls back bootstrap-environment by reconciling bootstrap over ssh", async () => {
    const row = {
      id: "host-1",
      status: "running",
      metadata: {
        machine: {
          cloud: "gcp",
          metadata: {
            public_ip: "1.2.3.4",
            ssh_user: "ubuntu",
          },
        },
      },
    };
    const setProjectHostRuntimeDeployments = jest.fn(async () => [
      {
        target_type: "artifact",
        target: "bootstrap-environment",
        desired_version: "bootstrap-v1",
      },
    ]);
    const assertCloudHostBootstrapReconcileSupported = jest.fn();
    const reconcileCloudHostBootstrapOverSsh = jest.fn(async () => undefined);
    const upgradeHostSoftwareInternal = jest.fn();
    const reconcileProjectHostComponent = jest.fn();
    const rolloutProjectHostArtifact = jest.fn();
    const rollbackProjectHostOverSsh = jest.fn();
    let getRollbackStatus: jest.Mock | undefined;

    const result = await rollbackHostRuntimeDeploymentsInternalHelper({
      account_id: "account-1",
      id: "host-1",
      target_type: "artifact",
      target: "bootstrap-environment",
      last_known_good: true,
      reason: "test bootstrap rollback",
      loadHostForStartStop: async () => row,
      assertHostRunningForUpgrade: () => undefined,
      getHostRuntimeDeploymentStatus: (getRollbackStatus = jest.fn(
        async (_opts: any) => ({
          effective: [
            {
              target_type: "artifact",
              target: "bootstrap-environment",
              desired_version: "bootstrap-v2",
            },
          ],
          rollback_targets: [
            {
              target_type: "artifact",
              target: "bootstrap-environment",
              artifact: "bootstrap-environment",
              desired_version: "bootstrap-v2",
              last_known_good_version: "bootstrap-v1",
              retained_versions: [],
            },
          ],
        }),
      )),
      targetKeyForRuntimeDeployment,
      resolveRollbackVersion,
      requestedByForRuntimeDeployments: () => "tester",
      setProjectHostRuntimeDeployments,
      upgradeHostSoftwareInternal,
      reconcileProjectHostComponent,
      rolloutProjectHostArtifact,
      rollbackProjectHostOverSsh,
      assertCloudHostBootstrapReconcileSupported,
      reconcileCloudHostBootstrapOverSsh,
    });

    expect(result).toEqual({
      host_id: "host-1",
      target_type: "artifact",
      target: "bootstrap-environment",
      artifact: "bootstrap-environment",
      rollback_version: "bootstrap-v1",
      rollback_source: "last_known_good",
      deployment: {
        target_type: "artifact",
        target: "bootstrap-environment",
        desired_version: "bootstrap-v1",
      },
    });
    expect(setProjectHostRuntimeDeployments).toHaveBeenCalledWith(
      expect.objectContaining({
        scope_type: "host",
        host_id: "host-1",
        deployments: [
          expect.objectContaining({
            target_type: "artifact",
            target: "bootstrap-environment",
            desired_version: "bootstrap-v1",
            rollout_reason: "test bootstrap rollback",
          }),
        ],
      }),
    );
    expect(assertCloudHostBootstrapReconcileSupported).toHaveBeenCalledWith(
      row,
    );
    expect(reconcileCloudHostBootstrapOverSsh).toHaveBeenCalledWith({
      host_id: "host-1",
      row,
    });
    expect(upgradeHostSoftwareInternal).not.toHaveBeenCalled();
    expect(reconcileProjectHostComponent).not.toHaveBeenCalled();
    expect(rolloutProjectHostArtifact).not.toHaveBeenCalled();
    expect(rollbackProjectHostOverSsh).not.toHaveBeenCalled();
    expect(getRollbackStatus?.mock.calls).toEqual([
      [{ account_id: "account-1", id: "host-1" }],
    ]);
    expect(getRollbackStatus?.mock.calls[0][0]).not.toHaveProperty(
      "include_sizes",
    );
  });

  it("does not rewrite component desired state when artifact preflight fails", async () => {
    const setProjectHostRuntimeDeployments = jest.fn();
    const upgradeHostSoftwareInternal = jest.fn(async () => {
      throw new Error("artifact unavailable");
    });

    await expect(
      rollbackHostRuntimeDeploymentsInternalHelper({
        account_id: "account-1",
        id: "host-1",
        target_type: "component",
        target: "project-host",
        reason: "test failed rollback",
        loadHostForStartStop: async () => ({ id: "host-1", status: "running" }),
        assertHostRunningForUpgrade: () => undefined,
        getHostRuntimeDeploymentStatus: async () => ({
          effective: [
            {
              target_type: "component",
              target: "project-host",
              desired_version: "project-host-v2",
              rollout_policy: "restart_now",
            },
          ],
          rollback_targets: [
            {
              target_type: "component",
              target: "project-host",
              artifact: "project-host",
              current_version: "project-host-v2",
              previous_version: "project-host-v1",
            },
          ],
        }),
        targetKeyForRuntimeDeployment,
        resolveRollbackVersion,
        requestedByForRuntimeDeployments: () => "tester",
        setProjectHostRuntimeDeployments,
        upgradeHostSoftwareInternal,
        reconcileProjectHostComponent: jest.fn(),
        rolloutProjectHostArtifact: jest.fn(),
        rollbackProjectHostOverSsh: jest.fn(),
        assertCloudHostBootstrapReconcileSupported: jest.fn(),
        reconcileCloudHostBootstrapOverSsh: jest.fn(),
      }),
    ).rejects.toThrow("artifact unavailable");

    expect(upgradeHostSoftwareInternal).toHaveBeenCalledWith({
      account_id: "account-1",
      id: "host-1",
      targets: [{ artifact: "project-host", version: "project-host-v1" }],
    });
    expect(setProjectHostRuntimeDeployments).not.toHaveBeenCalled();
  });

  it("rolls back project-host to an already retained artifact through the ssh rollback path", async () => {
    const setProjectHostRuntimeDeployments = jest.fn();
    const upgradeHostSoftwareInternal = jest.fn();
    const reconcileProjectHostComponent = jest.fn();
    const rollbackProjectHostOverSsh = jest.fn(async () => ({
      host_id: "host-1",
      rollback_version: "project-host-v1",
    }));

    const result = await rollbackHostRuntimeDeploymentsInternalHelper({
      account_id: "account-1",
      id: "host-1",
      target_type: "component",
      target: "project-host",
      reason: "test retained rollback",
      loadHostForStartStop: async () => ({ id: "host-1", status: "running" }),
      assertHostRunningForUpgrade: () => undefined,
      getHostRuntimeDeploymentStatus: async () => ({
        effective: [
          {
            target_type: "component",
            target: "project-host",
            desired_version: "project-host-v2",
            rollout_policy: "restart_now",
          },
        ],
        rollback_targets: [
          {
            target_type: "component",
            target: "project-host",
            artifact: "project-host",
            current_version: "project-host-v2",
            previous_version: "project-host-v1",
            retained_versions: ["project-host-v2", "project-host-v1"],
          },
        ],
      }),
      targetKeyForRuntimeDeployment,
      resolveRollbackVersion,
      requestedByForRuntimeDeployments: () => "tester",
      setProjectHostRuntimeDeployments,
      upgradeHostSoftwareInternal,
      reconcileProjectHostComponent,
      rolloutProjectHostArtifact: jest.fn(),
      rollbackProjectHostOverSsh,
      assertCloudHostBootstrapReconcileSupported: jest.fn(),
      reconcileCloudHostBootstrapOverSsh: jest.fn(),
    });

    expect(upgradeHostSoftwareInternal).not.toHaveBeenCalled();
    expect(setProjectHostRuntimeDeployments).not.toHaveBeenCalled();
    expect(reconcileProjectHostComponent).not.toHaveBeenCalled();
    expect(rollbackProjectHostOverSsh).toHaveBeenCalledWith({
      account_id: "account-1",
      id: "host-1",
      version: "project-host-v1",
      reason: "test retained rollback",
    });
    expect(result.rollback_version).toBe("project-host-v1");
    expect(result.project_host_rollback).toEqual({
      host_id: "host-1",
      rollback_version: "project-host-v1",
    });
  });

  it("rolls back the project-host artifact to a retained version through the ssh rollback path", async () => {
    const setProjectHostRuntimeDeployments = jest.fn();
    const upgradeHostSoftwareInternal = jest.fn();
    const rollbackProjectHostOverSsh = jest.fn(async () => ({
      host_id: "host-1",
      rollback_version: "project-host-v1",
    }));

    const result = await rollbackHostRuntimeDeploymentsInternalHelper({
      account_id: "account-1",
      id: "host-1",
      target_type: "artifact",
      target: "project-host",
      reason: "test retained artifact rollback",
      loadHostForStartStop: async () => ({ id: "host-1", status: "running" }),
      assertHostRunningForUpgrade: () => undefined,
      getHostRuntimeDeploymentStatus: async () => ({
        effective: [
          {
            target_type: "artifact",
            target: "project-host",
            desired_version: "project-host-v2",
          },
        ],
        rollback_targets: [
          {
            target_type: "artifact",
            target: "project-host",
            artifact: "project-host",
            current_version: "project-host-v2",
            previous_version: "project-host-v1",
            retained_versions: ["project-host-v2", "project-host-v1"],
          },
        ],
      }),
      targetKeyForRuntimeDeployment,
      resolveRollbackVersion,
      requestedByForRuntimeDeployments: () => "tester",
      setProjectHostRuntimeDeployments,
      upgradeHostSoftwareInternal,
      reconcileProjectHostComponent: jest.fn(),
      rolloutProjectHostArtifact: jest.fn(),
      rollbackProjectHostOverSsh,
      assertCloudHostBootstrapReconcileSupported: jest.fn(),
      reconcileCloudHostBootstrapOverSsh: jest.fn(),
    });

    expect(upgradeHostSoftwareInternal).not.toHaveBeenCalled();
    expect(setProjectHostRuntimeDeployments).not.toHaveBeenCalled();
    expect(rollbackProjectHostOverSsh).toHaveBeenCalledWith({
      account_id: "account-1",
      id: "host-1",
      version: "project-host-v1",
      reason: "test retained artifact rollback",
    });
    expect(result).toMatchObject({
      target_type: "artifact",
      target: "project-host",
      rollback_version: "project-host-v1",
      project_host_rollback: {
        host_id: "host-1",
        rollback_version: "project-host-v1",
      },
    });
  });
});
