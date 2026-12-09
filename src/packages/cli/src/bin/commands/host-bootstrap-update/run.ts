/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The host bootstrap-update state machine. All I/O is injected (RunApi), so
// every path is unit-tested without a bay. Hosts are handled strictly one after
// another; a STOP means no further prod write.
//
// Forward mode:
//   Phase A (read-only, all hosts, also in a dry run): resolve every host via
//   the admin host list, step-0 reads, gates G1-G4 (with the G3b pre-state),
//   then G0 over EVERY sha the run can write (the target and each rollback
//   sha). Nothing is written unless all of Phase A passes.
//   Phase B (with --apply, per host): fresh reads and gates, W1 (host-scope
//   bootstrap-environment set), W2 (helpers-scope forced reconcile), C (the
//   lifecycle check with re-reads), and P (the main-service pid check) on every
//   path after a write, BEFORE any automatic rollback decision.
// Rollback mode: restore hosts from a verified earlier record directory, with a
//   fresh G1/G3/G4 and a compare-and-set read before any write.

import type {
  HostBootstrapLifecycle,
  HostRuntimeDeploymentStatus,
} from "@cocalc/conat/hub/api/hosts";

import {
  artifactRecord,
  verifyBootstrapArtifact,
  type ArtifactCheck,
  type FetchLike,
} from "./artifact";
import { checkWithRereads, type CheckOutcome } from "./check";
import { classifyError, errorMessage, OpFailedError } from "./errors";
import {
  gateActiveOps,
  gateLifecycle,
  gateProjectHost,
  isFullSha,
  lifecycleItems,
  mainServicePids,
  rollbackSha,
  samePids,
  shortSha,
  SKIP_REASONS,
  type GateResult,
  type ProjectHostRequirement,
  type SkipReason,
} from "./gates";
import type { HelperVerdict } from "./ssh-read";

export const EXIT = {
  OK: 0,
  REFUSED: 2,
  STOPPED_NO_WRITE: 3,
  FAIL_ROLLBACK_OK: 4,
  STOP_AFTER_WRITE: 5,
  RECORD_INTEGRITY: 6,
  ROLLBACK_APPLIED_NOT_OBSERVABLE: 7,
  HELPER_NOT_OBSERVED: 8,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const EXIT_MEANING: Record<number, string> = {
  0: "every host passed (or, in a dry run, would pass)",
  2: "refused before any write",
  3: "stopped with no write on the stopping host",
  4: "FAIL with ROLLBACK OK (the forward change still failed)",
  5: "ROLLBACK FAILED, a stop after a write, a main-service restart, or an internal error (writes may have happened)",
  6: "record-integrity failure",
  7: "ROLLBACK APPLIED, NOT OBSERVABLE (the restore was written; its result could not be read)",
  8: "every host passed, but the requested helper read was not observed",
};

export interface HostRow {
  id: string;
  name?: string;
  bootstrap_lifecycle?: HostBootstrapLifecycle | null;
}

export interface OpWait {
  status: string;
  timedOut: boolean;
  error?: string;
}

export interface RunApi {
  // listHosts with admin_view; the ONLY source of host rows and lifecycles
  listHostsAdmin: () => Promise<HostRow[]>;
  deployStatus: (hostId: string) => Promise<HostRuntimeDeploymentStatus>;
  hostOps: (hostId: string) => Promise<Array<{ status?: string }>>;
  setBootstrapEnvironment: (
    hostId: string,
    sha: string,
    reason: string,
  ) => Promise<unknown>;
  reconcileHelpers: (hostId: string) => Promise<{ op_id: string }>;
  waitOp: (hostId: string, opId: string) => Promise<OpWait>;
  fetchArtifact: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  // the helper read's pin checks for one host, run before any write;
  // returns null when every pin holds, else the reason
  preflightHelper?: (hostId: string) => string | null;
  // optional single-host helper read (section 3); undefined when not requested
  verifyHelper?: (hostId: string, bootstrapPy: Buffer) => Promise<HelperRead>;
}

// The verdict goes into the report; the raw ssh result (exit code, stdout,
// stderr; never the config or keys) goes only into the private records.
export interface HelperRead {
  verdict: HelperVerdict;
  raw?: { exit_code: number | null; stdout: string; stderr: string };
}

export interface Recorder {
  write: (name: string, data: unknown) => void;
}

const NULL_RECORDER: Recorder = { write: () => {} };

export interface CommonOptions {
  production: boolean;
  apply: boolean;
  requireProjectHost?: ProjectHostRequirement;
  rereadIntervalMs: number;
  rereadTimeoutMs: number;
  reason: string;
  recorder?: Recorder;
}

export interface ForwardOptions extends CommonOptions {
  hosts: string[];
  desiredVersion: string;
  expectHelperSchema: string;
  // host identifier -> reason, as given on the command line
  expectSkips: Array<{ host: string; reason: string }>;
}

export interface PreState {
  bootstrap12: string;
  helper_schema: string;
}

export interface HostReport {
  host_id: string;
  name?: string;
  outcome:
    | "pass"
    | "would-pass"
    | "expected-skip"
    | "skip"
    | "not-started"
    | "stop"
    | "fail-rollback-ok"
    | "rollback-applied-not-observable"
    | "rollback-failed"
    | "rolled-back";
  skip_reason?: SkipReason;
  detail?: string;
  rollback_sha?: string;
  pre_state?: PreState;
  w1_attempted?: boolean;
  helper?: HelperVerdict;
  pid_checks?: Array<{ label: string; ok: boolean; detail?: string }>;
  steps: string[];
}

export interface RunReport {
  mode: "forward" | "rollback";
  apply: boolean;
  production: boolean;
  desired_version?: string;
  exit_code: ExitCode;
  exit_meaning: string;
  stop?: string;
  artifacts: Array<Omit<ArtifactCheck, "body">>;
  hosts: HostReport[];
  unused_expectations?: string[];
  warnings?: string[];
  record_failure?: string;
}

class Refused extends Error {}

type GatesOutcome =
  | {
      kind: "ok";
      status: HostRuntimeDeploymentStatus;
      rollback: string;
      preState?: PreState;
    }
  | { kind: "skip"; reason: SkipReason; detail: string }
  | { kind: "read-error"; detail: string };

// Full ids, so two hosts that share a prefix never share a record name.
function hostLabel(hostId: string): string {
  return hostId.toLowerCase();
}

function resolveHosts(rows: HostRow[], identifiers: string[]): HostRow[] {
  const resolved: HostRow[] = [];
  for (const identifier of identifiers) {
    const byId = rows.filter((row) => row.id === identifier);
    const matches = byId.length
      ? byId
      : rows.filter((row) => row.name === identifier);
    if (matches.length !== 1) {
      // Never a stub: an unknown or ambiguous host is a refusal.
      throw new Refused(
        matches.length === 0
          ? `host '${identifier}' not found in the admin host list`
          : `host name '${identifier}' is ambiguous`,
      );
    }
    resolved.push(matches[0]);
  }
  const ids = resolved.map((row) => row.id);
  if (new Set(ids).size !== ids.length) {
    throw new Refused("the same host is listed more than once");
  }
  return resolved;
}

// One engine for both modes: reads, gates, writes and the P check, with records.
class Engine {
  readonly api: RunApi;
  readonly opts: CommonOptions;
  readonly rec: Recorder;

  constructor(api: RunApi, opts: CommonOptions) {
    this.api = api;
    this.opts = opts;
    this.rec = opts.recorder ?? NULL_RECORDER;
  }

  // The first record failure, latched. Recording never throws: a failed
  // record must not skip the P read or a stop; it only forbids further writes.
  recordFailure?: string;

  record(name: string, data: unknown) {
    try {
      this.rec.write(name, data);
    } catch (error) {
      this.recordFailure ??= `record ${name}: ${errorMessage(error)}`;
    }
  }

  async lifecycle(hostId: string): Promise<HostBootstrapLifecycle | null> {
    const rows = await this.api.listHostsAdmin();
    const row = rows.find((r) => r.id === hostId);
    if (!row) {
      throw new Error(`host ${hostId} is no longer in the admin host list`);
    }
    return row.bootstrap_lifecycle ?? null;
  }

  checkDeps(hostId: string) {
    return {
      readLifecycle: () => this.lifecycle(hostId),
      sleep: this.api.sleep,
      now: this.api.now,
      record: (name: string, data: unknown) => this.record(name, data),
    };
  }

  check(
    hostId: string,
    label: string,
    want: { bootstrap12: string; helperSchema?: string },
  ) {
    return checkWithRereads({
      deps: this.checkDeps(hostId),
      want,
      intervalMs: this.opts.rereadIntervalMs,
      timeoutMs: this.opts.rereadTimeoutMs,
      label: `${hostLabel(hostId)}-${label}`,
    });
  }

  // P: a deploy status read compared with the baseline pids.
  async pidCheck(
    hostId: string,
    baseline: Record<string, number[]>,
    label: string,
    report?: HostReport,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    const result = await this.pidCheckInner(hostId, baseline, label);
    report?.pid_checks?.push({
      label,
      ok: result.ok,
      ...(result.ok ? {} : { detail: result.detail }),
    });
    return result;
  }

  async pidCheckInner(
    hostId: string,
    baseline: Record<string, number[]>,
    label: string,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      const status = await this.api.deployStatus(hostId);
      this.record(`${hostLabel(hostId)}-${label}`, status);
      const pids = mainServicePids(status);
      if (!samePids(baseline, pids)) {
        return {
          ok: false,
          detail: `main-service pids changed: ${JSON.stringify(baseline)} -> ${JSON.stringify(pids)}`,
        };
      }
      return { ok: true };
    } catch (error) {
      // A failure of P itself is unclassified: STOP, never a rollback.
      this.record(`${hostLabel(hostId)}-${label}-error`, {
        error: errorMessage(error),
        error_class: classifyError(error),
      });
      return {
        ok: false,
        detail: `pid check read failed: ${errorMessage(error)}`,
      };
    }
  }

  async reconcile(hostId: string, label: string): Promise<void> {
    const op = await this.api.reconcileHelpers(hostId);
    this.record(`${hostLabel(hostId)}-${label}`, op);
    const waited = await this.api.waitOp(hostId, op.op_id);
    this.record(`${hostLabel(hostId)}-${label}-wait`, waited);
    if (waited.timedOut) {
      throw new Error(
        `reconcile ${op.op_id} timed out (last status ${waited.status})`,
      );
    }
    if (waited.status === "failed") {
      throw new OpFailedError(op.op_id, waited.status, waited.error);
    }
    if (waited.status !== "succeeded") {
      throw new Error(
        `reconcile ${op.op_id} ended with status ${waited.status}`,
      );
    }
  }

  // Step-0 reads and gates for one host (read-only).
  async gates(
    host: HostRow,
    label: string,
    {
      lifecycle,
      expectedRollback,
      casDesired,
    }: {
      lifecycle?: HostBootstrapLifecycle | null;
      expectedRollback?: string;
      // rollback mode: the host-scope value must still equal this run's target
      casDesired?: string;
    },
  ): Promise<GatesOutcome> {
    const L = `${hostLabel(host.id)}-${label}`;
    let status: HostRuntimeDeploymentStatus;
    let ops: Array<{ status?: string }>;
    let lc: HostBootstrapLifecycle | null;
    try {
      status = await this.api.deployStatus(host.id);
      this.record(`${L}-ds`, status);
      lc = lifecycle !== undefined ? lifecycle : await this.lifecycle(host.id);
      this.record(`${L}-bs`, { bootstrap_lifecycle: lc });
      ops = await this.api.hostOps(host.id);
      this.record(`${L}-ops`, ops);
    } catch (error) {
      this.record(`${L}-read-error`, { error: errorMessage(error) });
      return { kind: "read-error", detail: errorMessage(error) };
    }
    const skip = (gate: GateResult): GatesOutcome =>
      gate.ok
        ? { kind: "read-error", detail: "internal: skip on a passing gate" }
        : { kind: "skip", reason: gate.reason, detail: gate.detail };
    if (this.opts.requireProjectHost) {
      const g1 = gateProjectHost(status, this.opts.requireProjectHost);
      if (!g1.ok) return skip(g1);
    }
    let rollback: string;
    if (casDesired !== undefined) {
      const current = rollbackSha(status);
      if (!current.ok || current.sha !== casDesired) {
        return skip({
          ok: false,
          reason: "changed-since-run",
          detail: current.ok
            ? "the host-scope bootstrap-environment value changed since the run"
            : current.detail,
        });
      }
      rollback = expectedRollback!;
    } else {
      const g2 = rollbackSha(status);
      if (!g2.ok) return skip(g2);
      rollback = g2.sha;
      if (expectedRollback !== undefined && rollback !== expectedRollback) {
        return {
          kind: "read-error",
          detail:
            "the fresh rollback sha differs from the one verified in Phase A",
        };
      }
    }
    const g3 = gateLifecycle(lc);
    if (!g3.ok) return skip(g3);
    let preState: PreState | undefined;
    if (casDesired === undefined) {
      // G3b: a stable in_sync pre-state that matches the rollback sha.
      const pre = await this.check(host.id, `${label}-pre`, {
        bootstrap12: shortSha(rollback),
      });
      if (pre.kind === "read-error") {
        return { kind: "read-error", detail: pre.message };
      }
      if (pre.kind !== "pass") {
        return skip({
          ok: false,
          reason: "pre-state-unstable",
          detail:
            pre.kind === "fail"
              ? pre.detail
              : "the lifecycle became unobservable while reading the pre-state",
        });
      }
      const items = lifecycleItems(pre.lifecycle)!;
      preState = {
        bootstrap12: `${items.bootstrap.installed}`,
        helper_schema: `${items.helperSchema.installed}`,
      };
    }
    const g4 = gateActiveOps(ops);
    if (!g4.ok) return skip(g4);
    return { kind: "ok", status, rollback, preState };
  }

  // R1-R3 with P; returns the host outcome. Called only after P passed.
  async rollback(
    host: HostRow,
    report: HostReport,
    rollbackShaValue: string,
    preState: PreState,
    baseline: Record<string, number[]>,
  ): Promise<{
    exit: ExitCode;
    outcome: HostReport["outcome"];
    detail: string;
  }> {
    const L = hostLabel(host.id);
    try {
      if (this.recordFailure) {
        return {
          exit: EXIT.STOP_AFTER_WRITE,
          outcome: "rollback-failed",
          detail: `ROLLBACK FAILED: not attempted after a record failure (${this.recordFailure})`,
        };
      }
      report.steps.push("R1");
      const r1 = await this.api.setBootstrapEnvironment(
        host.id,
        rollbackShaValue,
        `${this.opts.reason} (rollback)`,
      );
      this.record(`${L}-r1-set`, r1);
    } catch (error) {
      this.record(`${L}-r1-set-error`, {
        error: errorMessage(error),
        error_class: classifyError(error),
      });
      await this.pidCheck(host.id, baseline, "p-after-r1", report);
      return {
        exit: EXIT.STOP_AFTER_WRITE,
        outcome: "rollback-failed",
        detail: `ROLLBACK FAILED: R1 failed (${classifyError(error)}): ${errorMessage(error)}`,
      };
    }
    try {
      if (this.recordFailure) {
        await this.pidCheck(host.id, baseline, "p-before-r2", report);
        return {
          exit: EXIT.STOP_AFTER_WRITE,
          outcome: "rollback-failed",
          detail: `ROLLBACK FAILED: R2 not attempted after a record failure (${this.recordFailure})`,
        };
      }
      report.steps.push("R2");
      await this.reconcile(host.id, "r2-rec");
    } catch (error) {
      this.record(`${L}-r2-rec-error`, {
        error: errorMessage(error),
        error_class: classifyError(error),
      });
      try {
        this.record(`${L}-r2-bs`, {
          bootstrap_lifecycle: await this.lifecycle(host.id),
        });
      } catch (readError) {
        this.record(`${L}-r2-bs-error`, { error: errorMessage(readError) });
      }
      await this.pidCheck(host.id, baseline, "p-after-r2", report);
      return {
        exit: EXIT.STOP_AFTER_WRITE,
        outcome: "rollback-failed",
        detail: `ROLLBACK FAILED: R2 failed (${classifyError(error)}): ${errorMessage(error)}`,
      };
    }
    report.steps.push("R3");
    const r3 = await this.check(host.id, "r3", {
      bootstrap12: preState.bootstrap12,
      helperSchema: preState.helper_schema,
    });
    const p = await this.pidCheck(host.id, baseline, "p-after-r3", report);
    if (!p.ok) {
      return {
        exit: EXIT.STOP_AFTER_WRITE,
        outcome: "rollback-failed",
        detail: p.detail,
      };
    }
    if (r3.kind === "pass") {
      return {
        exit: EXIT.FAIL_ROLLBACK_OK,
        outcome: "fail-rollback-ok",
        detail: "FAIL; ROLLBACK OK",
      };
    }
    if (r3.kind === "unobservable") {
      return {
        exit: EXIT.ROLLBACK_APPLIED_NOT_OBSERVABLE,
        outcome: "rollback-applied-not-observable",
        detail: "ROLLBACK APPLIED, NOT OBSERVABLE",
      };
    }
    return {
      exit: EXIT.STOP_AFTER_WRITE,
      outcome: "rollback-failed",
      detail: `ROLLBACK FAILED: R3 ${r3.kind === "fail" ? r3.detail : r3.message}`,
    };
  }
}

// Exit precedence with record problems: after a host write, the safety outcome
// (4, 5 or 7) stands and the record problem is reported with it; otherwise
// (no write, or a successful run) a record problem is exit 6.
export function exitWithRecordProblems(
  exit: ExitCode,
  recordsOk: boolean,
): ExitCode {
  if (recordsOk) return exit;
  if (
    exit === EXIT.FAIL_ROLLBACK_OK ||
    exit === EXIT.STOP_AFTER_WRITE ||
    exit === EXIT.ROLLBACK_APPLIED_NOT_OBSERVABLE
  ) {
    return exit;
  }
  return EXIT.RECORD_INTEGRITY;
}

function finishWithRecords(
  report: RunReport,
  engine: Engine,
  exit: ExitCode,
  stop?: string,
): RunReport {
  if (engine.recordFailure) {
    report.record_failure = engine.recordFailure;
  }
  return finish(
    report,
    exitWithRecordProblems(exit, !engine.recordFailure),
    stop,
  );
}

function finish(report: RunReport, exit: ExitCode, stop?: string): RunReport {
  report.exit_code = exit;
  report.exit_meaning =
    report.mode === "rollback" && exit === EXIT.OK
      ? "every host was rolled back and its pre-state restored (or, in a dry run, would be)"
      : EXIT_MEANING[exit];
  if (stop) report.stop = stop;
  return report;
}

function validateCommon(opts: CommonOptions) {
  if (opts.production && opts.apply && !opts.requireProjectHost) {
    throw new Refused(
      "on production, --apply requires --require-project-host and --require-project-host-running",
    );
  }
}

export async function runForward(
  api: RunApi,
  opts: ForwardOptions,
): Promise<RunReport> {
  const report: RunReport = {
    mode: "forward",
    apply: opts.apply,
    production: opts.production,
    desired_version: opts.desiredVersion,
    exit_code: EXIT.OK,
    exit_meaning: "",
    artifacts: [],
    hosts: [],
  };
  const engine = new Engine(api, opts);
  const done = (exit: ExitCode, stop?: string) =>
    finishWithRecords(report, engine, exit, stop);
  if (!opts.requireProjectHost) {
    report.warnings = [
      "NO PH GATE: --require-project-host was not given, so the project-host gate is NOT evaluated",
    ];
  }
  // ---- validation and R0 (refusals: exit 2, before any write)
  let hosts: HostRow[];
  const expectations = new Map<string, { reason: SkipReason; used: boolean }>();
  try {
    validateCommon(opts);
    if (!isFullSha(opts.desiredVersion)) {
      throw new Refused(
        "--desired-version must be the full 64-hex bootstrap.py sha256",
      );
    }
    if (!opts.expectHelperSchema) {
      throw new Refused("--expect-helper-schema is required");
    }
    if (opts.hosts.length === 0) throw new Refused("no hosts given");
    if (api.verifyHelper && opts.hosts.length !== 1) {
      throw new Refused("--verify-helper-ssh takes exactly one host");
    }
    let rows: HostRow[];
    try {
      rows = await api.listHostsAdmin();
    } catch (error) {
      throw new Refused(
        `the admin host list could not be read: ${errorMessage(error)}`,
      );
    }
    hosts = resolveHosts(rows, opts.hosts);
    if (api.verifyHelper) {
      const reason = api.preflightHelper
        ? api.preflightHelper(hosts[0].id)
        : "no helper preflight";
      if (reason) {
        throw new Refused(`--verify-helper-ssh preflight failed: ${reason}`);
      }
    }
    engine.record(
      "r0-hosts",
      hosts.map((h) => ({ id: h.id, name: h.name })),
    );
    for (const { host, reason } of opts.expectSkips) {
      if (
        !(SKIP_REASONS as readonly string[]).includes(reason) ||
        reason === "changed-since-run"
      ) {
        throw new Refused(`unknown --expect-skip reason '${reason}'`);
      }
      const [row] = resolveHosts(rows, [host]);
      if (!hosts.some((h) => h.id === row.id)) {
        throw new Refused(
          `--expect-skip host '${host}' is not one of the hosts`,
        );
      }
      if (expectations.has(row.id)) {
        throw new Refused(`--expect-skip lists host '${host}' more than once`);
      }
      expectations.set(row.id, { reason: reason as SkipReason, used: false });
    }
  } catch (error) {
    if (error instanceof Refused) return done(EXIT.REFUSED, error.message);
    throw error;
  }

  // ---- Phase A: read-only, every host
  const passed: Array<{ host: HostRow; report: HostReport; rollback: string }> =
    [];
  for (const host of hosts) {
    const hostReport: HostReport = {
      host_id: host.id,
      name: host.name,
      outcome: "not-started",
      steps: ["A"],
      pid_checks: [],
    };
    report.hosts.push(hostReport);
    const result = await engine.gates(host, "a", {
      lifecycle: host.bootstrap_lifecycle ?? null,
    });
    if (result.kind === "read-error") {
      hostReport.outcome = "stop";
      hostReport.detail = result.detail;
      return done(
        EXIT.STOPPED_NO_WRITE,
        `Phase A read failed on ${host.id}: ${result.detail}`,
      );
    }
    if (result.kind === "skip") {
      hostReport.skip_reason = result.reason;
      hostReport.detail = result.detail;
      const expected = expectations.get(host.id);
      if (expected && expected.reason === result.reason) {
        expected.used = true;
        hostReport.outcome = "expected-skip";
        continue;
      }
      hostReport.outcome = "skip";
      return done(
        EXIT.STOPPED_NO_WRITE,
        `unexpected SKIP (${result.reason}) on ${host.id}`,
      );
    }
    hostReport.rollback_sha = result.rollback;
    hostReport.pre_state = result.preState;
    passed.push({ host, report: hostReport, rollback: result.rollback });
  }
  const unused = [...expectations.entries()]
    .filter(([, e]) => !e.used)
    .map(([id]) => id);
  if (unused.length > 0) {
    report.unused_expectations = unused;
    return done(
      EXIT.STOPPED_NO_WRITE,
      "an --expect-skip expectation was not used",
    );
  }
  // ---- G0 over every sha this run can write
  const shas = [opts.desiredVersion, ...new Set(passed.map((p) => p.rollback))];
  let targetBody: Buffer | undefined;
  for (const sha of [...new Set(shas)]) {
    const check = await verifyBootstrapArtifact(sha, api.fetchArtifact);
    report.artifacts.push(artifactRecord(check));
    engine.record(`g0-${sha}`, artifactRecord(check));
    if (!check.ok) {
      return done(
        EXIT.REFUSED,
        `G0: artifact ${sha} unavailable: ${check.reason}`,
      );
    }
    if (sha === opts.desiredVersion) targetBody = check.body;
  }
  if (!opts.apply) {
    for (const p of passed) p.report.outcome = "would-pass";
    return done(EXIT.OK);
  }

  // ---- Phase B: per host, fresh gates, then writes
  if (engine.recordFailure) {
    return done(EXIT.RECORD_INTEGRITY, "a record failed before any write");
  }
  let helperNotObserved = false;
  for (const p of passed) {
    const { host, report: hostReport } = p;
    const L = hostLabel(host.id);
    hostReport.steps.push("B");
    const fresh = await engine.gates(host, "b", {
      expectedRollback: p.rollback,
    });
    if (fresh.kind !== "ok") {
      hostReport.outcome = "stop";
      hostReport.detail = fresh.detail;
      if (fresh.kind === "skip") hostReport.skip_reason = fresh.reason;
      return done(
        EXIT.STOPPED_NO_WRITE,
        `Phase B gate on ${host.id}: ${fresh.detail}`,
      );
    }
    const baseline = mainServicePids(fresh.status);
    const preState = fresh.preState!;
    hostReport.pre_state = preState;
    // W1
    if (engine.recordFailure) {
      hostReport.outcome = "stop";
      hostReport.detail = `record failure before W1: ${engine.recordFailure}`;
      return done(EXIT.RECORD_INTEGRITY, hostReport.detail);
    }
    hostReport.w1_attempted = true;
    hostReport.steps.push("W1");
    try {
      engine.record(
        `${L}-w1-set`,
        await api.setBootstrapEnvironment(
          host.id,
          opts.desiredVersion,
          opts.reason,
        ),
      );
    } catch (error) {
      engine.record(`${L}-w1-set-error`, {
        error: errorMessage(error),
        error_class: classifyError(error),
      });
      // P's deploy status read is the one read after an ambiguous W1 failure.
      await engine.pidCheck(host.id, baseline, "p-after-w1", hostReport);
      hostReport.outcome = "stop";
      hostReport.detail = `W1 failed (${classifyError(error)}): ${errorMessage(error)}`;
      return done(EXIT.STOP_AFTER_WRITE, hostReport.detail);
    }
    // W2
    if (engine.recordFailure) {
      await engine.pidCheck(host.id, baseline, "p-before-w2", hostReport);
      hostReport.outcome = "stop";
      hostReport.detail = `record failure after W1, W2 not attempted: ${engine.recordFailure}`;
      return done(EXIT.STOP_AFTER_WRITE, hostReport.detail);
    }
    let w2OpFailed = false;
    hostReport.steps.push("W2");
    try {
      await engine.reconcile(host.id, "w2-rec");
    } catch (error) {
      const cls = classifyError(error);
      engine.record(`${L}-w2-rec-error`, {
        error: errorMessage(error),
        error_class: cls,
      });
      if (cls !== "op-failed") {
        await engine.pidCheck(host.id, baseline, "p-after-w2", hostReport);
        hostReport.outcome = "stop";
        hostReport.detail = `W2 failed (${cls}): ${errorMessage(error)}`;
        return done(EXIT.STOP_AFTER_WRITE, hostReport.detail);
      }
      w2OpFailed = true;
    }
    // C
    let check: CheckOutcome | undefined;
    if (!w2OpFailed) {
      hostReport.steps.push("C");
      check = await engine.check(host.id, "c", {
        bootstrap12: shortSha(opts.desiredVersion),
        helperSchema: opts.expectHelperSchema,
      });
      if (check.kind === "read-error") {
        await engine.pidCheck(host.id, baseline, "p-after-c", hostReport);
        hostReport.outcome = "stop";
        hostReport.detail = `C read failed (${check.errorClass}): ${check.message}`;
        return done(EXIT.STOP_AFTER_WRITE, hostReport.detail);
      }
    }
    let failed = w2OpFailed || check?.kind !== "pass";
    let failDetail = w2OpFailed
      ? "W2 operation failed"
      : check?.kind === "fail"
        ? check.detail
        : check?.kind === "unobservable"
          ? "the lifecycle was not observable after the change"
          : "";
    // optional helper read after a passing check (single host only)
    if (!failed && api.verifyHelper && targetBody) {
      hostReport.steps.push("SSH");
      let read: HelperRead;
      try {
        read = await api.verifyHelper(host.id, targetBody);
      } catch (error) {
        read = {
          verdict: { result: "not-observed", reason: errorMessage(error) },
        };
      }
      hostReport.helper = read.verdict;
      engine.record(`${L}-ssh-post`, read);
      if (hostReport.helper.result === "mismatch") {
        failed = true;
        failDetail = "the installed helper does not match the expected sha";
      } else if (hostReport.helper.result === "not-observed") {
        helperNotObserved = true;
      }
    }
    // P, before any rollback decision
    hostReport.steps.push("P");
    const pAfter = await engine.pidCheck(host.id, baseline, "p", hostReport);
    if (!pAfter.ok) {
      hostReport.outcome = "stop";
      hostReport.detail = pAfter.detail;
      return done(
        EXIT.STOP_AFTER_WRITE,
        `${host.id}: ${pAfter.detail} (no rollback)`,
      );
    }
    if (!failed) {
      hostReport.outcome = "pass";
      continue;
    }
    // ROLLBACK
    const rb = await engine.rollback(
      host,
      hostReport,
      p.rollback,
      preState,
      baseline,
    );
    hostReport.outcome = rb.outcome;
    hostReport.detail = `${failDetail}; ${rb.detail}`;
    return done(rb.exit, `${host.id}: ${hostReport.detail}`);
  }
  return done(helperNotObserved ? EXIT.HELPER_NOT_OBSERVED : EXIT.OK);
}

// ---- rollback mode

export interface RollbackManifestHost {
  host_id: string;
  w1_attempted?: boolean;
  rollback_sha?: string;
  pre_state?: PreState;
}

export interface RollbackOptions extends CommonOptions {
  manifest: {
    mode?: string;
    desired_version?: string;
    hosts?: RollbackManifestHost[];
  };
}

export async function runRollback(
  api: RunApi,
  opts: RollbackOptions,
): Promise<RunReport> {
  const report: RunReport = {
    mode: "rollback",
    apply: opts.apply,
    production: opts.production,
    desired_version: opts.manifest?.desired_version,
    exit_code: EXIT.OK,
    exit_meaning: "",
    artifacts: [],
    hosts: [],
  };
  const engine = new Engine(api, opts);
  const done = (exit: ExitCode, stop?: string) =>
    finishWithRecords(report, engine, exit, stop);
  if (!opts.requireProjectHost) {
    report.warnings = [
      "NO PH GATE: --require-project-host was not given, so the project-host gate is NOT evaluated",
    ];
  }
  const targets: Array<{
    host: HostRow;
    m: RollbackManifestHost;
    report: HostReport;
  }> = [];
  try {
    validateCommon(opts);
    const m = opts.manifest;
    if (m?.mode !== "forward" || !isFullSha(m.desired_version)) {
      throw new Refused(
        "the input records are not a forward run with a full desired sha",
      );
    }
    const wanted = (m.hosts ?? []).filter((h) => h.w1_attempted === true);
    if (wanted.length === 0)
      throw new Refused("the input records show no attempted write");
    for (const h of wanted) {
      if (
        !isFullSha(h.rollback_sha) ||
        !h.pre_state?.bootstrap12 ||
        !h.pre_state?.helper_schema
      ) {
        throw new Refused(
          `the input records lack a rollback sha or pre-state for ${h.host_id}`,
        );
      }
    }
    let rows: HostRow[];
    try {
      rows = await api.listHostsAdmin();
    } catch (error) {
      throw new Refused(
        `the admin host list could not be read: ${errorMessage(error)}`,
      );
    }
    const resolved = resolveHosts(
      rows,
      wanted.map((h) => h.host_id),
    );
    resolved.forEach((host, i) =>
      targets.push({
        host,
        m: wanted[i],
        report: {
          host_id: host.id,
          name: host.name,
          outcome: "not-started",
          steps: [],
          pid_checks: [],
        },
      }),
    );
  } catch (error) {
    if (error instanceof Refused) return done(EXIT.REFUSED, error.message);
    throw error;
  }
  report.hosts = targets.map((t) => t.report);
  const desired = opts.manifest.desired_version!;
  // Phase A: fresh G1/G3/G4 and the compare-and-set read, all hosts
  for (const t of targets) {
    t.report.steps.push("A");
    const g = await engine.gates(t.host, "a", {
      expectedRollback: t.m.rollback_sha,
      casDesired: desired,
    });
    if (g.kind !== "ok") {
      t.report.outcome = g.kind === "skip" ? "skip" : "stop";
      t.report.detail = g.detail;
      if (g.kind === "skip") t.report.skip_reason = g.reason;
      return done(EXIT.STOPPED_NO_WRITE, `${t.host.id}: ${g.detail}`);
    }
  }
  for (const sha of new Set(targets.map((t) => t.m.rollback_sha!))) {
    const check = await verifyBootstrapArtifact(sha, api.fetchArtifact);
    report.artifacts.push(artifactRecord(check));
    engine.record(`g0-${sha}`, artifactRecord(check));
    if (!check.ok) {
      return done(
        EXIT.REFUSED,
        `G0: artifact ${sha} unavailable: ${check.reason}`,
      );
    }
  }
  if (!opts.apply) {
    for (const t of targets) t.report.outcome = "would-pass";
    return done(EXIT.OK);
  }
  // Phase B
  for (const t of targets) {
    t.report.steps.push("B");
    const g = await engine.gates(t.host, "b", {
      expectedRollback: t.m.rollback_sha,
      casDesired: desired,
    });
    if (g.kind !== "ok") {
      t.report.outcome = "stop";
      t.report.detail = g.detail;
      if (g.kind === "skip") t.report.skip_reason = g.reason;
      return done(EXIT.STOPPED_NO_WRITE, `${t.host.id}: ${g.detail}`);
    }
    const baseline = mainServicePids(g.status);
    if (engine.recordFailure) {
      t.report.outcome = "stop";
      t.report.detail = `record failure before R1: ${engine.recordFailure}`;
      return done(EXIT.RECORD_INTEGRITY, t.report.detail);
    }
    t.report.w1_attempted = true;
    const rb = await engine.rollback(
      t.host,
      t.report,
      t.m.rollback_sha!,
      t.m.pre_state!,
      baseline,
    );
    if (rb.exit === EXIT.FAIL_ROLLBACK_OK) {
      t.report.outcome = "rolled-back";
      t.report.detail = "ROLLED BACK";
      continue;
    }
    t.report.outcome = rb.outcome;
    t.report.detail = rb.detail;
    return done(rb.exit, `${t.host.id}: ${rb.detail}`);
  }
  return done(EXIT.OK);
}

// The forward manifest that a later --rollback reads.
export function manifestFor(report: RunReport) {
  return {
    mode: report.mode,
    apply: report.apply,
    production: report.production,
    desired_version: report.desired_version,
    exit_code: report.exit_code,
    stop: report.stop,
    hosts: report.hosts.map((h) => ({
      host_id: h.host_id,
      outcome: h.outcome,
      w1_attempted: h.w1_attempted === true,
      rollback_sha: h.rollback_sha,
      pre_state: h.pre_state,
    })),
  };
}
