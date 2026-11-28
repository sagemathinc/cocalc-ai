/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Admin health and alerts for project host integrity: each running host's
// heartbeat carries the status of its root integrity watcher (process
// placement findings, host configuration changes) and since when a reboot has
// been pending to apply updates (project-host/host-integrity.ts).
//
// Alerts are report-only unless COCALC_HOST_INTEGRITY_ALERTS=alert: until then
// the conditions show in admin health and the bay log only.

import getLogger from "@cocalc/backend/logger";
import type {
  HostIntegrityDetection,
  HostIntegrityStatus,
} from "@cocalc/conat/hub/api/hosts";
import type { LaunchHealthLevel } from "@cocalc/conat/hub/api/system";
import getPool, { withSessionAdvisoryLock } from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import {
  byHostId,
  conditionAlert,
  conditionCleared,
} from "@cocalc/server/hosts/condition-alert";
import { runtimeUidModeLabel } from "@cocalc/project-runner/run/runtime-host";
import type { RuntimeUidModeStatus } from "@cocalc/project-runner/run/runtime-identity";
import type { RuntimeUidCheck } from "@cocalc/project-runner/run/runtime-uid-check";

const logger = getLogger("server:hosts:host-integrity-health");

const HOST_ONLINE_WINDOW_MS = 5 * 60 * 1000;
// A finding seen this recently is a current condition (alerted); older ones
// stay visible in health for a day.
const CURRENT_FINDING_MS = 10 * 60 * 1000;
const RECENT_FINDING_MS = 24 * 60 * 60 * 1000;
export const REBOOT_PENDING_ALERT_MS = 48 * 60 * 60 * 1000;
const ALERT_INTERVAL_MS = 60 * 1000;
const ALERT_REMINDER_MINUTES = 6 * 60;
const ALERT_SUBJECT_PREFIX = "Host integrity: ";
const LOCK_KEY = "project_host_integrity_alerts";
const MAX_DETAILS_PER_HOST = 5;

export type HostIntegrityRow = {
  id: string;
  name: string | null;
  integrity: HostIntegrityStatus | null;
  // the project runtime uid mode report from the heartbeat; untrusted
  runtime_uid_mode?: unknown;
  // the OCI runtime report from the heartbeat; untrusted
  oci_runtime?: unknown;
};

export type HostIntegrityCondition = {
  host_id: string;
  host_name: string | null;
  kind:
    | "processes"
    | "config"
    | "watcher"
    | "reboot"
    | "runtime-uid-fallback"
    | "runtime-uid-violation"
    | "daemon-state"
    | "watcher-mode"
    | "hardening"
    | "ranges"
    | "exec-monitor"
    | "oci-runtime";
  level: "critical" | "warning";
  subject: string;
  // stable facts only (the alert dedupe compares bodies)
  facts: string[];
  // shown in health, not in alerts (counts and times change every scan)
  details: string[];
};

export interface HostIntegritySummary {
  active_hosts: number;
  // hosts whose software predates the report
  unreported_hosts: number;
  conditions: HostIntegrityCondition[];
  // every alert subject of the hosts that report (whether raised or not)
  reporting_subjects: string[];
  // hosts per runtime uid mode label, without its counts and ages ("keep-id",
  // "separate (verified)", "separate (unverified)", "separate (violation)",
  // "transition", "mixed", "refused (reason)", "undecided", "unreported")
  runtime_uid_modes: Record<string, number>;
  // hosts per exec monitor state ("available", "off", ...; "unreported" for
  // watchers that predate it), and hosts with project data layout mismatches
  exec_monitor_states: Record<string, number>;
  layout_mismatch_hosts: number;
  // execs the exec monitors could not attribute, by program, over all hosts
  exec_unattributed: Record<string, number>;
}

const SUBJECTS: Record<HostIntegrityCondition["kind"], string> = {
  watcher: "watcher not reporting",
  processes: "unexpected process placement",
  config: "host configuration changed",
  reboot: "reboot pending for updates",
  "runtime-uid-fallback": "separate runtime uid not in effect",
  "runtime-uid-violation": "runtime uid self-check violation",
  "daemon-state": "daemon state not private",
  "watcher-mode": "integrity watcher mode differs",
  hardening: "project data layout",
  ranges: "subordinate uid ranges not current",
  "exec-monitor": "exec monitor not available",
  "oci-runtime": "OCI runtime refused",
};
// reported by the integrity watcher (the rest come from project-host)
const WATCHER_KINDS: HostIntegrityCondition["kind"][] = [
  "watcher",
  "processes",
  "hardening",
  "config",
  "reboot",
];
const RUNTIME_UID_KINDS: HostIntegrityCondition["kind"][] = [
  "runtime-uid-fallback",
  "runtime-uid-violation",
  "daemon-state",
  "oci-runtime",
];
const MAX_REPORT_TEXT = 200;

export interface RuntimeUidModeView {
  configured: string;
  effective: "keep-id" | "separate" | "undecided";
  reason?: string;
  detail?: string;
  label: string;
  reported_at: string;
  daemon_state?: { ok: boolean; problem?: string; restored?: boolean };
  // the host's self-check over its processes (runtime-uid-check.ts)
  check?: RuntimeUidCheck;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

/** The self-check's counts, if well-formed (its detail is not kept). */
function normalizeRuntimeUidCheck(raw: unknown): RuntimeUidCheck | undefined {
  if (raw == null || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const violations = value.violations === null ? null : count(value.violations);
  const unknown = count(value.unknown);
  const partial = count(value.partial);
  const old_mode_containers = count(value.old_mode_containers);
  const checked_at = text(value.checked_at);
  if (
    violations === undefined ||
    unknown == null ||
    partial == null ||
    old_mode_containers == null ||
    checked_at == null ||
    ms(checked_at) == null
  ) {
    return undefined;
  }
  return {
    invariant: text(value.invariant) ?? "",
    violations,
    unknown,
    partial,
    old_mode_containers,
    checked_at,
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, MAX_REPORT_TEXT)
    : undefined;
}

/** The heartbeat's runtime uid mode report, if well-formed. */
export function normalizeRuntimeUidMode(
  raw: unknown,
): RuntimeUidModeView | undefined {
  if (raw == null || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const effective = value.effective;
  if (
    effective !== "keep-id" &&
    effective !== "separate" &&
    effective !== "undecided"
  ) {
    return undefined;
  }
  const configured = text(value.configured);
  const label = text(value.label);
  const reported_at = text(value.reported_at);
  if (!configured || !label || !reported_at) return undefined;
  const state = value.daemon_state as Record<string, unknown> | undefined;
  const check = normalizeRuntimeUidCheck(value.runtime_uid_check);
  return {
    ...(check ? { check } : {}),
    configured,
    effective,
    ...(text(value.reason) ? { reason: text(value.reason) } : {}),
    ...(text(value.detail) ? { detail: text(value.detail) } : {}),
    label,
    reported_at,
    ...(state != null &&
    typeof state === "object" &&
    typeof state.ok === "boolean"
      ? {
          daemon_state: {
            ok: state.ok,
            ...(text(state.problem) ? { problem: text(state.problem) } : {}),
            ...(typeof state.restored === "boolean"
              ? { restored: state.restored }
              : {}),
          },
        }
      : {}),
  };
}

/** The label shown for a host: separate is verified only by a fresh
 * self-check with nothing wrong or unknown, and an undecided host is never
 * shown as either mode. Derived here from the reported fields with
 * project-runner's own labelling, never taken from the host's label. The
 * check's age is measured from the report (the host's clock), and counts and
 * ages are left out so hosts in the same state count together. */
function runtimeUidLabel(mode: RuntimeUidModeView): string {
  if (mode.effective === "undecided") {
    return mode.configured === "keep-id"
      ? "undecided"
      : `undecided (configured ${mode.configured})`;
  }
  const label = runtimeUidModeLabel(
    {
      configured: mode.configured,
      effective: mode.effective,
      reason: mode.reason as RuntimeUidModeStatus["reason"],
    },
    {
      check: mode.check,
      now: new Date(ms(mode.reported_at) ?? Date.now()),
    },
  );
  return label
    .replace(/^separate \(verified .*\)$/, "separate (verified)")
    .replace(/^(transition|mixed) \(.*\)$/, "$1");
}

// How long an exec monitor may still be "starting" after the watcher started
// before that counts as not available.
const EXEC_MONITOR_START_MS = 30 * 60_000;

/** The integrity watcher's configuration compared with how projects start:
 * a watcher weaker than the host's effective mode (or one that doesn't say)
 * leaves projects less watched than they should be. */
function watcherModeCondition(
  row: HostIntegrityRow,
  mode: RuntimeUidModeView,
  integrity: HostIntegrityStatus,
  now: number,
): HostIntegrityCondition | undefined {
  const detection = integrity.detection;
  const watcherMode = detection?.runtime_uid_mode ?? "unreported";
  const exec = detection?.exec_monitor?.state ?? "unreported";
  const inContainer = detection?.runtime_user_in_container ?? "unreported";
  const ranges = detection?.ranges_state ?? "unreported";
  const facts: string[] = [];
  const label = hostLabel(row);
  if (mode.effective === "separate") {
    if (watcherMode !== "separate") {
      facts.push(
        `${label}: projects start separate, but the integrity watcher runs in ${watcherMode} mode`,
      );
    } else {
      const started = ms(integrity.started_at);
      const stillStarting =
        exec === "starting" &&
        started != null &&
        now - started <= EXEC_MONITOR_START_MS;
      // degraded or unavailable warn on every host (execMonitorCondition)
      const reportedElsewhere = ![
        "available",
        "starting",
        "off",
        "unreported",
      ].includes(exec);
      if (exec !== "available" && !stillStarting && !reportedElsewhere) {
        facts.push(
          `${label}: projects start separate, but the exec monitor is ${exec}`,
        );
      }
      if (inContainer !== "partial" && inContainer !== "strict") {
        facts.push(
          `${label}: projects start separate, but the runtime user check in containers is ${inContainer}`,
        );
      }
      // stale or unavailable ranges warn on every host (rangesCondition)
      if (ranges === "unreported") {
        facts.push(
          `${label}: projects start separate, but the subordinate uid ranges are ${ranges}`,
        );
      }
    }
  } else if (watcherMode === "separate" && mode.configured === "keep-id") {
    facts.push(
      `${label}: the integrity watcher runs in separate mode, but keep-id is configured`,
    );
  }
  if (facts.length === 0) return undefined;
  return {
    host_id: row.id,
    host_name: row.name,
    kind: "watcher-mode",
    level: "warning",
    subject: subject(row, "watcher-mode"),
    facts,
    details: facts.map(
      (fact) =>
        `${fact} (runtime user in containers: ${inContainer}; exec monitor: ${exec}; subordinate ranges: ${ranges})`,
    ),
  };
}

/** The watcher classifies project uids with the subordinate ranges it read:
 * stale (the last good ones kept) or unavailable (none) weakens that on any
 * host, whatever the mode. Older watchers don't report it. */
function rangesCondition(
  row: HostIntegrityRow,
  integrity: HostIntegrityStatus,
): HostIntegrityCondition | undefined {
  const ranges = integrity.detection?.ranges_state;
  if (ranges == null || ranges === "ok") return undefined;
  const label = hostLabel(row);
  const fact = `${label}: the integrity watcher's subordinate uid ranges are ${ranges}`;
  return {
    host_id: row.id,
    host_name: row.name,
    kind: "ranges",
    level: "warning",
    subject: subject(row, "ranges"),
    facts: [fact],
    details: [
      `${fact} (${ranges === "stale" ? "it keeps the last ranges it could read" : "it has no ranges"})`,
    ],
  };
}

/** An exec monitor that runs but isn't available (degraded, or unavailable:
 * ...), on any host. Off, starting and older watchers say nothing here. */
function execMonitorCondition(
  row: HostIntegrityRow,
  integrity: HostIntegrityStatus,
): HostIntegrityCondition | undefined {
  const exec = integrity.detection?.exec_monitor;
  if (exec == null || ["available", "starting", "off"].includes(exec.state)) {
    return undefined;
  }
  const fact = `${hostLabel(row)}: the exec monitor is ${exec.state}`;
  return {
    host_id: row.id,
    host_name: row.name,
    kind: "exec-monitor",
    level: "warning",
    subject: subject(row, "exec-monitor"),
    facts: [fact],
    details: [
      `${fact} (watching ${exec.marked} programs; ${exec.lost} events lost)`,
    ],
  };
}

// The watcher's own checks that have a condition of their own above, each
// with the detection field that condition reads: their findings would only
// repeat it under process placement. Without that field they stay there.
const DETECTION_FINDINGS: [string, (d: HostIntegrityDetection) => unknown][] = [
  // only when that condition is raised from it: ranges not ok, an exec
  // monitor that runs but isn't available
  [
    "subuid-ranges-",
    (d) =>
      d.ranges_state && d.ranges_state !== "ok" ? d.ranges_state : undefined,
  ],
  [
    "exec-monitor-",
    (d) =>
      d.exec_monitor &&
      !["available", "starting", "off"].includes(d.exec_monitor.state)
        ? d.exec_monitor
        : undefined,
  ],
];

function describeFinding(
  f: HostIntegrityStatus["findings"] extends (infer F)[] | undefined
    ? F
    : never,
): string {
  if (!f.uids?.length) {
    // not a process: a check of the watcher's own (e.g. its uid ranges)
    return `${f.rule}: ${f.exe || f.comm}`;
  }
  const kind = f.uid_class ? ` [${f.uid_class}]` : "";
  const unreadable = f.unreadable?.length
    ? `; unreadable: ${f.unreadable.join(",")}`
    : "";
  return `${f.rule}: ${f.exe || f.comm} uid ${f.uids?.[0]}${kind} in the ${f.userns} user namespace (parents ${(f.parents ?? []).join(" < ") || "none"})${unreadable}`;
}

function runtimeUidConditions(
  row: HostIntegrityRow,
  mode: RuntimeUidModeView,
): HostIntegrityCondition[] {
  const label = hostLabel(row);
  const base = { host_id: row.id, host_name: row.name };
  const conditions: HostIntegrityCondition[] = [];
  // Configured separate (or invalid) but the separate identity isn't
  // available: project starts are refused, never only a label.
  if (mode.configured !== "keep-id" && mode.effective === "keep-id") {
    const reason =
      mode.configured === "separate"
        ? (mode.reason ?? "unknown")
        : "mode-invalid";
    conditions.push({
      ...base,
      kind: "runtime-uid-fallback",
      level: "critical",
      subject: subject(row, "runtime-uid-fallback"),
      facts: [
        `${label}: runtime uid mode ${mode.configured} is configured, but the separate identity is not available, so project starts are refused (reason: ${reason})`,
      ],
      details: [
        `${label}: runtime uid mode ${mode.configured} configured, project starts refused (reason: ${reason}${mode.detail ? `; ${mode.detail}` : ""})`,
      ],
    });
  }
  // Processes of the runtime uid outside the allowed set: project code may
  // run as the host-services uid. The facts stay stable while it lasts.
  const violations = mode.check?.violations ?? 0;
  if (mode.configured !== "keep-id" && violations > 0) {
    conditions.push({
      ...base,
      kind: "runtime-uid-violation",
      level: "critical",
      subject: subject(row, "runtime-uid-violation"),
      facts: [
        `${label}: the runtime uid self-check found processes of the host-services uid outside the allowed set`,
      ],
      details: [
        `${label}: runtime uid self-check: ${violations} violation${violations === 1 ? "" : "s"}, ${mode.check!.unknown} unknown, ${mode.check!.old_mode_containers} old-mode container${mode.check!.old_mode_containers === 1 ? "" : "s"} (checked ${mode.check!.checked_at})`,
      ],
    });
  }
  if (mode.daemon_state && !mode.daemon_state.ok) {
    const what = mode.daemon_state.problem ?? "unknown";
    conditions.push({
      ...base,
      kind: "daemon-state",
      level: "warning",
      subject: subject(row, "daemon-state"),
      facts: [
        `${label}: the daemon state directory was not private after a separate start (${what})${mode.daemon_state.restored ? "; its mode was restored" : ""}`,
      ],
      details: [
        `${label}: daemon state directory after a separate start: ${what}${mode.daemon_state.restored ? " (mode restored to 0700)" : ""}`,
      ],
    });
  }
  return conditions;
}

const OCI_REASON = /^[a-z][a-z-]{0,39}$/;

/** A separate host that refuses starts because its OCI runtime isn't the
 * pinned one (preflight), or because a started container's conmon ran
 * another runtime (that container was stopped). From a fresh report only. */
export function ociRuntimeCondition(
  row: HostIntegrityRow,
  now: number,
): HostIntegrityCondition | undefined {
  const raw = row.oci_runtime as any;
  if (raw == null || typeof raw !== "object" || raw.mode !== "separate") {
    return undefined;
  }
  const preflight = raw.preflight;
  if (
    preflight?.status !== "refused" ||
    !freshReport(preflight.checked_at, now)
  )
    return undefined;
  const reasons = (Array.isArray(preflight.reasons) ? preflight.reasons : [])
    .filter((r: unknown): r is string => typeof r === "string")
    .filter((r: string) => OCI_REASON.test(r));
  const reason = reasons.length ? reasons.join(",") : "unknown";
  const label = hostLabel(row);
  const stopped =
    reasons.includes("runtime-mismatch") &&
    ["yes", "unknown"].includes(raw.last_start?.container_stopped)
      ? `; container stopped: ${raw.last_start.container_stopped}`
      : "";
  // a hold that never reached disk: lost if the daemon restarts first
  const notPersisted = reasons.includes("hold-not-persisted")
    ? "; the quarantine was not persisted (a daemon restart would lose it): operator action is needed"
    : "";
  const fact = `${label}: the OCI runtime is not the pinned one, so project starts are refused (reason: ${reason})${stopped}${notPersisted}`;
  return {
    host_id: row.id,
    host_name: row.name,
    kind: "oci-runtime",
    level: "critical",
    subject: subject(row, "oci-runtime"),
    facts: [fact],
    details: [`${fact} (checked ${text(preflight.checked_at)})`],
  };
}

// Keyed on the host id, which never changes (a name can be renamed or
// shared): alerts dedupe and clear by subject. The name is in the facts.
function subject(
  row: HostIntegrityRow,
  kind: HostIntegrityCondition["kind"],
): string {
  return `${ALERT_SUBJECT_PREFIX}${row.id}: ${SUBJECTS[kind]}`;
}

function hostLabel(row: HostIntegrityRow): string {
  return row.name ? `${row.name} (${row.id})` : row.id;
}

function ms(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function seenWithin(value: unknown, window: number, now: number): boolean {
  const seen = ms(value);
  return seen != null && now - seen <= window;
}

// A runtime uid report stamped more than this far in the future is stale: a
// host clock running ahead must not keep an old report current forever.
const MAX_REPORT_CLOCK_AHEAD_MS = 5 * 60_000;

function freshReport(value: unknown, now: number): boolean {
  const seen = ms(value);
  return (
    seen != null &&
    seen - now <= MAX_REPORT_CLOCK_AHEAD_MS &&
    now - seen <= HOST_ONLINE_WINDOW_MS
  );
}

export function summarizeHostIntegrity(
  rows: HostIntegrityRow[],
  now = Date.now(),
): HostIntegritySummary {
  const conditions: HostIntegrityCondition[] = [];
  const reporting_subjects: string[] = [];
  const runtime_uid_modes: Record<string, number> = {};
  const exec_monitor_states: Record<string, number> = {};
  const exec_unattributed: Record<string, number> = {};
  let layout_mismatch_hosts = 0;
  let unreported = 0;
  for (const row of byHostId(rows)) {
    // The runtime uid report comes from project-host itself, independent of
    // the watcher's; only a fresh one counts (merged heartbeat metadata).
    const reported = normalizeRuntimeUidMode(row.runtime_uid_mode);
    const mode =
      reported != null && freshReport(reported.reported_at, now)
        ? reported
        : undefined;
    if (mode != null) {
      const modeLabel = runtimeUidLabel(mode);
      runtime_uid_modes[modeLabel] = (runtime_uid_modes[modeLabel] ?? 0) + 1;
      for (const kind of RUNTIME_UID_KINDS) {
        reporting_subjects.push(subject(row, kind));
      }
      conditions.push(...runtimeUidConditions(row, mode));
      const oci = ociRuntimeCondition(row, now);
      if (oci) conditions.push(oci);
    } else {
      runtime_uid_modes.unreported = (runtime_uid_modes.unreported ?? 0) + 1;
    }
    const integrity = row.integrity;
    // Heartbeat metadata is merged, so a host that went back to a build
    // without this report keeps the last one: only a fresh report counts.
    if (
      integrity == null ||
      typeof integrity !== "object" ||
      !seenWithin(integrity.observed_at, HOST_ONLINE_WINDOW_MS, now)
    ) {
      unreported += 1;
      continue;
    }
    const label = hostLabel(row);
    const base = { host_id: row.id, host_name: row.name };
    for (const kind of WATCHER_KINDS) {
      reporting_subjects.push(subject(row, kind));
    }
    const detection = integrity.detection;
    const execState = detection?.exec_monitor?.state ?? "unreported";
    exec_monitor_states[execState] = (exec_monitor_states[execState] ?? 0) + 1;
    if ((detection?.layout_problems ?? 0) > 0) layout_mismatch_hosts += 1;
    for (const [program, n] of Object.entries(
      detection?.exec_monitor?.unattributed_programs ?? {},
    )) {
      exec_unattributed[program] = (exec_unattributed[program] ?? 0) + n;
    }
    // only a running watcher's report is compared (a stale status must not
    // clear the alert)
    if (integrity.watcher === "running") {
      reporting_subjects.push(subject(row, "ranges"));
      const rangesNotCurrent = rangesCondition(row, integrity);
      if (rangesNotCurrent) conditions.push(rangesNotCurrent);
      reporting_subjects.push(subject(row, "exec-monitor"));
      const execNotAvailable = execMonitorCondition(row, integrity);
      if (execNotAvailable) conditions.push(execNotAvailable);
    }
    if (mode != null && integrity.watcher === "running") {
      // both sides report: compare them
      reporting_subjects.push(subject(row, "watcher-mode"));
      const differs = watcherModeCondition(row, mode, integrity, now);
      if (differs) conditions.push(differs);
    }
    if (integrity.watcher !== "running") {
      conditions.push({
        ...base,
        kind: "watcher",
        level: "warning",
        subject: subject(row, "watcher"),
        facts: [`${label}: integrity watcher ${integrity.watcher}`],
        details: [
          `${label}: integrity watcher ${integrity.watcher}${integrity.heartbeat_at ? ` (last status ${integrity.heartbeat_at})` : ""}`,
        ],
      });
    }
    const seen = (integrity.findings ?? []).filter((f) =>
      seenWithin(f.last_seen, RECENT_FINDING_MS, now),
    );
    // project data layout findings have their own condition
    const layout = seen.filter((f) => f.rule.startsWith("hardening-"));
    // the watcher's own checks are reported by their own conditions, but
    // only when the status carries the field that condition reads (an older
    // or partial status keeps them here)
    const detected = integrity.detection;
    const covered = (f: (typeof seen)[number]) =>
      detected != null &&
      DETECTION_FINDINGS.some(
        ([prefix, field]) =>
          f.rule.startsWith(prefix) && field(detected) != null,
      );
    const recent = seen.filter(
      (f) => !f.rule.startsWith("hardening-") && !covered(f),
    );
    if (layout.length > 0) {
      const current = layout.filter((f) =>
        seenWithin(f.last_seen, CURRENT_FINDING_MS, now),
      );
      const critical = (current.length > 0 ? current : layout).some(
        (f) => f.severity === "critical",
      );
      const describe = (f: (typeof layout)[number]) =>
        `${f.comm || f.rule.slice("hardening-".length)}: ${f.exe || "mismatch"}${f.affected ? ` (${f.affected} affected)` : ""}`;
      conditions.push({
        ...base,
        kind: "hardening",
        level: critical ? "critical" : "warning",
        subject: subject(row, "hardening"),
        facts: current.map((f) => `${label}: ${describe(f)}`).sort(),
        details: layout
          .slice(0, MAX_DETAILS_PER_HOST)
          .map(
            (f) =>
              `${label}: ${f.severity} project data layout ${describe(f)}; last ${f.last_seen}`,
          ),
      });
    }
    if (recent.length > 0) {
      const current = recent.filter((f) =>
        seenWithin(f.last_seen, CURRENT_FINDING_MS, now),
      );
      // The alert carries the current findings, so its level comes from
      // them; health shows the day's level once nothing is current.
      const critical = (current.length > 0 ? current : recent).some(
        (f) => f.severity === "critical",
      );
      const describe = describeFinding;
      conditions.push({
        ...base,
        kind: "processes",
        level: critical ? "critical" : "warning",
        subject: subject(row, "processes"),
        // Alerted only while a finding is current.
        facts: current.map((f) => `${label}: ${describe(f)}`).sort(),
        details: recent
          .slice(0, MAX_DETAILS_PER_HOST)
          .map(
            (f) =>
              `${label}: ${f.severity} ${describe(f)}; seen ${f.count}x, first ${f.first_seen}, last ${f.last_seen}`,
          ),
      });
    }
    // The watcher refreshes last_seen (every minute) while a file differs
    // from its baseline: a repaired file, or one bootstrap rebaselined, stops
    // alerting and stays in health for a day.
    const changes = (integrity.config_changes ?? []).filter((c) =>
      seenWithin(c.last_seen, RECENT_FINDING_MS, now),
    );
    if (changes.length > 0) {
      const more =
        (integrity.config_change_count ?? 0) > changes.length
          ? [`${label}: ${integrity.config_change_count} changed files in all`]
          : [];
      conditions.push({
        ...base,
        kind: "config",
        level: "warning",
        subject: subject(row, "config"),
        facts: changes
          .filter((c) => seenWithin(c.last_seen, CURRENT_FINDING_MS, now))
          .map((c) => `${label}: ${c.path} changed`)
          .sort(),
        details: [
          ...changes
            .slice(0, MAX_DETAILS_PER_HOST)
            .map(
              (c) =>
                `${label}: ${c.path} changed (first seen ${c.first_seen}, last ${c.last_seen})`,
            ),
          ...more,
        ],
      });
    }
    const since = ms(integrity.reboot_required_since);
    if (since != null && now - since > REBOOT_PENDING_ALERT_MS) {
      const days = Math.floor((now - since) / (24 * 60 * 60 * 1000));
      conditions.push({
        ...base,
        kind: "reboot",
        level: "warning",
        subject: subject(row, "reboot"),
        facts: [
          `${label}: a reboot has been pending since ${integrity.reboot_required_since} to apply updates (e.g. a kernel fix)`,
        ],
        details: [
          `${label}: reboot pending for updates for ${days} day${days === 1 ? "" : "s"} (since ${integrity.reboot_required_since})`,
        ],
      });
    }
  }
  return {
    active_hosts: rows.length,
    unreported_hosts: unreported,
    conditions,
    reporting_subjects,
    runtime_uid_modes,
    exec_monitor_states,
    layout_mismatch_hosts,
    exec_unattributed,
  };
}

export async function getHostIntegritySummary(): Promise<HostIntegritySummary> {
  const bayId = getConfiguredBayId();
  const { rows } = await getPool().query<HostIntegrityRow>(
    `SELECT id, name, metadata->'host_integrity' AS integrity,
            metadata->'runtime_uid_mode' AS runtime_uid_mode,
            metadata->'oci_runtime' AS oci_runtime
     FROM project_hosts
     WHERE deleted IS NULL
       AND status = 'running'
       AND last_seen >= NOW() - ($1::double precision * INTERVAL '1 millisecond')
       AND COALESCE(NULLIF(bay_id, ''), $2) = $2
     ORDER BY name, id`,
    [HOST_ONLINE_WINDOW_MS, bayId],
  );
  return summarizeHostIntegrity(rows);
}

export function hostIntegrityHealth(
  result: PromiseSettledResult<HostIntegritySummary>,
): { level: LaunchHealthLevel; summary: string; details: string[] } {
  if (result.status === "rejected") {
    return {
      level: "unknown",
      summary: "Unable to read project host integrity reports.",
      details: [`${result.reason}`],
    };
  }
  const {
    active_hosts,
    unreported_hosts,
    conditions,
    runtime_uid_modes,
    exec_monitor_states,
    layout_mismatch_hosts,
    exec_unattributed,
  } = result.value;
  const reporting = active_hosts - unreported_hosts;
  const unreported = unreported_hosts
    ? ` ${unreported_hosts} host${unreported_hosts === 1 ? " does" : "s do"} not report it yet.`
    : "";
  const level: LaunchHealthLevel = conditions.some(
    (c) => c.level === "critical",
  )
    ? "critical"
    : conditions.length > 0
      ? "warning"
      : "healthy";
  const hosts = new Set(conditions.map((c) => c.host_id)).size;
  return {
    level,
    summary:
      conditions.length > 0
        ? `${hosts}/${reporting} reporting hosts have integrity conditions (${alertMode() === "alert" ? "alerting" : "report-only"}).${unreported}`
        : `${reporting}/${active_hosts} active hosts report no integrity conditions.${unreported}`,
    details: [
      ...conditions.flatMap((c) => c.details),
      ...runtimeUidModeLine(runtime_uid_modes),
      ...detectionLines(
        exec_monitor_states,
        layout_mismatch_hosts,
        exec_unattributed,
      ),
    ],
  };
}

function detectionLines(
  states: Record<string, number> | undefined,
  layoutHosts: number | undefined,
  unattributed?: Record<string, number>,
): string[] {
  const programs = Object.entries(unattributed ?? {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10);
  const entries = Object.entries(states ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return [
    ...(entries.some(([state]) => state !== "unreported" && state !== "off")
      ? [
          `Exec monitor: ${entries.map(([state, n]) => `${n} ${state}`).join(", ")}`,
        ]
      : []),
    ...(programs.length > 0
      ? [
          `Exec monitor, execs it could not attribute: ${programs.map(([program, n]) => `${n} ${program}`).join(", ")}`,
        ]
      : []),
    ...(layoutHosts
      ? [
          `Project data layout: mismatches counted on ${layoutHosts} host${layoutHosts === 1 ? "" : "s"}`,
        ]
      : []),
  ];
}

function runtimeUidModeLine(
  modes: Record<string, number> | undefined,
): string[] {
  const entries = Object.entries(modes ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (entries.length === 0) return [];
  return [
    `Runtime uid mode: ${entries.map(([label, n]) => `${n} ${label}`).join(", ")}`,
    ...(entries.some(([label]) => label === "separate (unverified)")
      ? [
          "separate (unverified): the host's runtime uid self-check is missing, stale, or could not judge every process",
        ]
      : []),
    ...(entries.some(([label]) => label === "transition")
      ? [
          "transition: projects started before the switch to separate still run as the shared runtime uid until they are restarted",
        ]
      : []),
  ];
}

export function alertMode(): "alert" | "report" {
  return `${process.env.COCALC_HOST_INTEGRITY_ALERTS ?? ""}`.trim() === "alert"
    ? "alert"
    : "report";
}

async function activeAlertSubjects(): Promise<string[]> {
  const { rows } = await getPool().query<{ subject: string }>(
    `SELECT subject FROM admin_alert_state WHERE active AND subject LIKE $1`,
    [`${ALERT_SUBJECT_PREFIX}%`],
  );
  return rows.map((row) => row.subject);
}

export async function runHostIntegrityAlertPass(): Promise<number> {
  const summary = await getHostIntegritySummary();
  // Only current conditions alert (a finding last seen hours ago is history).
  const alerting = summary.conditions.filter((c) => c.facts.length > 0);
  const mode = alertMode();
  for (const condition of alerting) {
    if (mode !== "alert") {
      logger.warn("host integrity condition (report-only)", {
        host_id: condition.host_id,
        kind: condition.kind,
        level: condition.level,
        facts: condition.facts,
      });
      continue;
    }
    await conditionAlert({
      subject: condition.subject,
      body: [
        condition.level === "critical"
          ? "A project host reports a critical integrity finding."
          : "A project host reports an integrity condition.",
        "",
        ...condition.facts.map((fact) => `- ${fact}`),
      ].join("\n"),
      reminderMinutes: ALERT_REMINDER_MINUTES,
    });
  }
  if (mode !== "alert") return alerting.length;
  // Clear only what a reporting host no longer shows: a host that went
  // offline, or stopped reporting, keeps its alert until it reports again.
  const current = new Set(alerting.map((c) => c.subject));
  const clearable = new Set(summary.reporting_subjects);
  for (const subject of await activeAlertSubjects()) {
    if (!current.has(subject) && clearable.has(subject)) {
      await conditionCleared(subject);
    }
  }
  return alerting.length;
}

let started = false;

export function startHostIntegrityAlerts({
  interval_ms = ALERT_INTERVAL_MS,
}: { interval_ms?: number } = {}): void {
  if (started || process.env.COCALC_HOST_INTEGRITY_ALERTS === "off") return;
  started = true;
  const run = async () => {
    try {
      // One hub worker at a time.
      await withSessionAdvisoryLock({
        lockKey: LOCK_KEY,
        fn: runHostIntegrityAlertPass,
      });
    } catch (err) {
      logger.warn("host integrity alert pass failed", { err: `${err}` });
    }
  };
  const timer = setInterval(() => void run(), interval_ms);
  timer.unref?.();
  logger.info("host integrity alerts started", {
    interval_ms,
    mode: alertMode(),
  });
}
