/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { unfundedDeleteAt } from "@cocalc/util/compute-unfunded-deletion";

/** When CoCalc deletes a VM or home volume: at the deadline that was set for it, or
 * before, if its owner's account can't pay for it and they were told. Everybody who
 * sees the resource sees the date, but not why. */
export function publicDeletesAt(resource: {
  desired_state: string;
  expires_at?: Date | null;
  metadata?: Record<string, any> | null;
}): string | null {
  const dates = [
    resource.expires_at,
    resource.desired_state === "deleted"
      ? undefined
      : unfundedDeleteAt(resource),
  ]
    .filter((date) => date != null)
    .map((date) => new Date(date).toISOString());
  return dates.sort()[0] ?? null;
}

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
    cloud_home_server_scope: _cloudHomeServerScope,
    conflicting_instances: _conflictingInstances,
    pending_stop_settlement: _pendingStopSettlement,
    unconfirmed_stop: _unconfirmedStop,
    unconfirmed_delete: _unconfirmedDelete,
    delete_requested: _deleteRequested,
    delete_unsent: _deleteUnsent,
    provider_deleted_at: _providerDeletedAt,
    billing,
    runtime,
    ...publicMetadata
  } = metadata ?? {};
  if (billing != null && typeof billing === "object") {
    const {
      course_funding: _courseFunding,
      past_course_funding: _pastCourseFunding,
      // what its owner's account can't pay for, and what they were told about it
      enforcement: _enforcement,
      ...publicBilling
    } = billing;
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
