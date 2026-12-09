/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Read-only gates for host bootstrap-update. Every function here is pure: it
// judges data that was already read and recorded, and never performs I/O.

import type {
  HostBootstrapLifecycle,
  HostBootstrapLifecycleItem,
  HostRuntimeDeploymentStatus,
} from "@cocalc/conat/hub/api/hosts";

export const SKIP_REASONS = [
  "project-host-gate",
  "no-rollback-row",
  "lifecycle-unobservable",
  "pre-state-unstable",
  "active-op",
  "changed-since-run",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export type GateResult =
  | { ok: true }
  | { ok: false; reason: SkipReason; detail: string };

const FULL_SHA_RE = /^[0-9a-f]{64}$/;

export function isFullSha(value: unknown): value is string {
  return typeof value === "string" && FULL_SHA_RE.test(value);
}

// The 12-hex prefix the host reports for the installed bootstrap.py
// (shortSha in project-host/bootstrap-lifecycle.ts).
export function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export interface ProjectHostRequirement {
  version: string;
  running: string[];
}

// G1: EVERY effective project-host entry (component and artifact) must have the
// required version, the observed artifact must be current at it, and the
// running versions must be exactly the required list, aligned. A gate that
// passed on whichever entry is read first would be fail-open.
export function gateProjectHost(
  status: HostRuntimeDeploymentStatus,
  req: ProjectHostRequirement,
): GateResult {
  const fail = (detail: string): GateResult => ({
    ok: false,
    reason: "project-host-gate",
    detail,
  });
  const effective = (status.effective ?? []).filter(
    (row) => row.target === "project-host",
  );
  if (effective.length === 0) {
    return fail("no effective project-host entry");
  }
  const wrong = effective.filter((row) => row.desired_version !== req.version);
  if (wrong.length > 0) {
    return fail(
      `effective project-host entries not at the required version: ${wrong
        .map((row) => `${row.target_type}=${row.desired_version}`)
        .join(", ")}`,
    );
  }
  const artifact = (status.observed_artifacts ?? []).find(
    (row) => row.artifact === "project-host",
  );
  if (artifact?.current_version !== req.version) {
    return fail(
      `observed project-host artifact is ${artifact?.current_version ?? "missing"}`,
    );
  }
  const component = (status.observed_components ?? []).find(
    (row) => row.component === "project-host",
  );
  if (!component) {
    return fail("no observed project-host component");
  }
  const running = component.running_versions ?? [];
  if (
    running.length !== req.running.length ||
    running.some((v, i) => v !== req.running[i])
  ) {
    return fail(`running project-host versions are [${running.join(", ")}]`);
  }
  if (component.version_state !== "aligned") {
    return fail(`project-host version_state is ${component.version_state}`);
  }
  return { ok: true };
}

// G2: the host-scope bootstrap-environment override is the rollback value. NONE,
// several rows, or a value that is not a full sha are refused in every
// environment; this command never calls resume-default.
export function rollbackSha(
  status: HostRuntimeDeploymentStatus,
):
  | { ok: true; sha: string }
  | { ok: false; reason: "no-rollback-row"; detail: string } {
  const rows = (status.configured ?? []).filter(
    (row) =>
      row.scope_type === "host" &&
      row.target_type === "artifact" &&
      row.target === "bootstrap-environment",
  );
  if (rows.length !== 1) {
    return {
      ok: false,
      reason: "no-rollback-row",
      detail: `${rows.length} host-scope bootstrap-environment rows`,
    };
  }
  const sha = rows[0].desired_version;
  if (!isFullSha(sha)) {
    return {
      ok: false,
      reason: "no-rollback-row",
      detail: "the host-scope bootstrap-environment value is not a full sha",
    };
  }
  return { ok: true, sha };
}

export interface LifecycleItems {
  bootstrap: HostBootstrapLifecycleItem;
  helperSchema: HostBootstrapLifecycleItem;
}

// G3: the lifecycle is observable only when both items exist and the installed
// helper schema is a non-empty string.
export function lifecycleItems(
  lifecycle: HostBootstrapLifecycle | null | undefined,
): LifecycleItems | null {
  if (!lifecycle || !Array.isArray(lifecycle.items)) return null;
  const bootstrap = lifecycle.items.find((item) => item?.key === "bootstrap");
  const helperSchema = lifecycle.items.find(
    (item) => item?.key === "helper_schema",
  );
  if (!bootstrap || !helperSchema) return null;
  if (typeof helperSchema.installed !== "string" || !helperSchema.installed) {
    return null;
  }
  return { bootstrap, helperSchema };
}

export function gateLifecycle(
  lifecycle: HostBootstrapLifecycle | null | undefined,
): GateResult {
  if (lifecycleItems(lifecycle)) return { ok: true };
  return {
    ok: false,
    reason: "lifecycle-unobservable",
    detail: lifecycle
      ? "bootstrap or helper_schema item missing, or helper_schema.installed empty"
      : "bootstrap_lifecycle is null",
  };
}

const TERMINAL_OP_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "expired",
]);

// G4: any non-terminal operation on the host.
export function gateActiveOps(ops: Array<{ status?: string }>): GateResult {
  const active = ops.filter((op) => !TERMINAL_OP_STATUSES.has(`${op?.status}`));
  if (active.length === 0) return { ok: true };
  return {
    ok: false,
    reason: "active-op",
    detail: `${active.length} active operation(s) on the host`,
  };
}

// The main-service pids of a deploy status read, for the D4 restart check.
export function mainServicePids(
  status: HostRuntimeDeploymentStatus,
): Record<string, number[]> {
  const pids: Record<string, number[]> = {};
  for (const row of status.observed_components ?? []) {
    pids[row.component] = [...(row.running_pids ?? [])].sort((a, b) => a - b);
  }
  return pids;
}

export function samePids(
  a: Record<string, number[]>,
  b: Record<string, number[]>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const x = a[key] ?? [];
    const y = b[key] ?? [];
    if (x.length !== y.length || x.some((v, i) => v !== y[i])) return false;
  }
  return true;
}

// What counts as production. There is no server-side environment signal for
// this (no site setting or hub API reports one), so a run is production unless
// the operator passes --non-production AND the API origin is on this explicit
// allowlist. Anything else, including any parse error, is production; there is
// deliberately no denylist of production origins.
export const NON_PRODUCTION_ORIGINS: readonly string[] = [
  "https://staging.cocalc.ai",
];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function normalizeOrigin(apiUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // URL already lowercases the host, applies IDNA and drops default ports.
  const host = url.host.replace(/\.(?=(:\d+)?$)/, "");
  return `${url.protocol}//${host}`;
}

export function decideProduction({
  apiUrl,
  nonProductionFlag,
}: {
  apiUrl: string | undefined;
  nonProductionFlag: boolean;
}): { production: boolean; reason: string } {
  if (!nonProductionFlag) {
    return { production: true, reason: "--non-production was not given" };
  }
  const origin = apiUrl ? normalizeOrigin(apiUrl) : null;
  if (!origin) {
    return { production: true, reason: "the API origin could not be parsed" };
  }
  const host = new URL(origin).hostname;
  if (LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(`[${host}]`)) {
    return { production: false, reason: `loopback origin ${origin}` };
  }
  if (NON_PRODUCTION_ORIGINS.includes(origin)) {
    return { production: false, reason: `allowlisted origin ${origin}` };
  }
  return {
    production: true,
    reason: `origin ${origin} is not on the non-production allowlist`,
  };
}
