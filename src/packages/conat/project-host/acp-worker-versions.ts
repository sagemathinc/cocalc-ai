/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Classify the acp-worker versions a host reports against the desired version.
//
// The acp-worker uses a drain_then_replace policy: on an upgrade or rollout a
// new worker starts from the current project-host bundle and accepts new work,
// while each old worker keeps running, with no time bound, until it has no
// active work left (turns, jobs, turn leases, background terminals, active
// descendant agents; see the ACP worker in lite/hub/acp). Seeing the desired version
// plus one or more older versions right after an upgrade is therefore the
// normal, intended state, not a failure. Deploy tooling must treat the rollout
// as done as soon as the desired version is running and must never wait for
// the older workers to exit.
//
// The host status only carries the set of running versions, not the state of
// each worker. Versions other than the desired one are normally draining, but
// the status cannot prove it, so they are reported as "draining or other"
// and never fail a check.
// TODO: distinguishing a draining worker from an unexpected extra one needs
// the host to report per-worker state (active/draining) in its managed
// component status.

export type AcpWorkerVersionState =
  // only the desired version is running
  | "ok"
  // the desired version is running, plus older workers that are draining
  | "draining"
  // workers are running, but none at the desired version
  | "missing"
  // the desired version is running next to other versions, but the policy is
  // not drain_then_replace, so the other workers are not expected to linger
  | "mixed"
  // no worker is running
  | "none"
  // no desired version is known, so nothing can be judged
  | "unknown";

export interface AcpWorkerVersionClassification {
  state: AcpWorkerVersionState;
  // true when the desired version is running (state "ok" or "draining")
  done: boolean;
  desired_version?: string;
  running_versions: string[];
  // running versions other than the desired one (normally draining workers)
  other_versions: string[];
}

function cleanVersions(values: readonly (string | null | undefined)[]) {
  return [
    ...new Set(
      values
        .map((value) => `${value ?? ""}`.trim())
        .filter((value) => value.length > 0),
    ),
  ];
}

export function classifyAcpWorkerVersions({
  desired_version,
  running_versions,
  rollout_policy,
}: {
  desired_version?: string | null;
  running_versions?: readonly (string | null | undefined)[] | null;
  // The acp-worker rollout/upgrade policy, if known. Like the server checks,
  // only drain_then_replace lets older workers linger without blocking. When
  // it is not reported, drain_then_replace is assumed: it is the acp-worker
  // default (DEFAULT_RUNTIME_DEPLOYMENT_POLICY in
  // server/conat/api/hosts-runtime-deployment-planning.ts).
  rollout_policy?: string | null;
}): AcpWorkerVersionClassification {
  const desired = `${desired_version ?? ""}`.trim() || undefined;
  const running = cleanVersions(running_versions ?? []);
  const other_versions = running.filter((version) => version !== desired);
  const base = { desired_version: desired, running_versions: running };
  if (running.length === 0) {
    return { ...base, state: "none", done: false, other_versions };
  }
  if (!desired) {
    return { ...base, state: "unknown", done: false, other_versions };
  }
  if (!running.includes(desired)) {
    return { ...base, state: "missing", done: false, other_versions };
  }
  if (other_versions.length === 0) {
    return { ...base, state: "ok", done: true, other_versions };
  }
  const policy = `${rollout_policy ?? ""}`.trim();
  if (policy && policy !== "drain_then_replace") {
    return { ...base, state: "mixed", done: false, other_versions };
  }
  return { ...base, state: "draining", done: true, other_versions };
}

// A neutral, informational note about older acp-workers that are still
// running. Returns undefined when there is nothing to report.
export function acpWorkerDrainingNote(
  classification: AcpWorkerVersionClassification,
): string | undefined {
  if (classification.state !== "draining") {
    return undefined;
  }
  return `draining or other: ${classification.other_versions.join(", ")} (by design; old acp-workers exit when their active work finishes)`;
}

// One line describing the acp-worker rollout state for operators.
export function describeAcpWorkerVersions(
  classification: AcpWorkerVersionClassification,
): string {
  const { state, desired_version, other_versions } = classification;
  switch (state) {
    case "ok":
      return `done: ${desired_version} is running`;
    case "draining":
      return `done: ${desired_version} is running; ${acpWorkerDrainingNote(classification)}`;
    case "missing":
      return `replacement not running yet: desired ${desired_version}, running ${other_versions.join(", ")}`;
    case "mixed":
      return `${desired_version} is running, but so are ${other_versions.join(", ")} (policy is not drain_then_replace)`;
    case "none":
      return "no acp-worker is running";
    case "unknown":
      return "desired acp-worker version is unknown";
  }
}
