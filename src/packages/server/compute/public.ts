/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export function publicComputeVmMetadata(
  metadata: Record<string, any> | null | undefined,
): Record<string, any> {
  const {
    ssh_public_keys: _sshPublicKeys,
    project_ssh_public_keys: _projectSshPublicKeys,
    provider_observation: _providerObservation,
    // the worker's own bookkeeping (admin alerts with their errors, provider
    // creates and instances, provider accounts): never shown to clients
    pending_alerts: _pendingAlerts,
    delivered_alerts: _deliveredAlerts,
    provider_create: _providerCreate,
    conflicting_instances: _conflictingInstances,
    pending_stop_settlement: _pendingStopSettlement,
    unconfirmed_stop: _unconfirmedStop,
    unconfirmed_delete: _unconfirmedDelete,
    delete_requested: _deleteRequested,
    provider_deleted_at: _providerDeletedAt,
    billing,
    runtime,
    ...publicMetadata
  } = metadata ?? {};
  if (billing != null && typeof billing === "object") {
    const { course_funding: _courseFunding, ...publicBilling } = billing;
    publicMetadata.billing = publicBilling;
  }
  if (runtime == null || typeof runtime !== "object") return publicMetadata;
  const {
    ssh_public_key: _runtimeSshPublicKey,
    ssh_public_keys: _runtimeSshPublicKeys,
    project_ssh_public_keys: _runtimeProjectSshPublicKeys,
    ...publicRuntime
  } = runtime;
  return { ...publicMetadata, runtime: publicRuntime };
}
