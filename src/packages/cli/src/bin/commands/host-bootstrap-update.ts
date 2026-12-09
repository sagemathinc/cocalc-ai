/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// cocalc host bootstrap-update: move hosts' host-scope bootstrap-environment
// selector to a bootstrap.py sha and run a helpers-scope forced reconcile, with
// read-only gates first, a lifecycle check with re-reads, a main-service
// restart check, and an automatic rollback to the exact pre-read value. The
// state machine lives in ./host-bootstrap-update/run.ts.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";

import type { HostCommandDeps } from "./host";
import { decideProduction, isFullSha } from "./host-bootstrap-update/gates";
import { expectedHelperSha } from "./host-bootstrap-update/helper-sha";
import { RecordDir, verifyRecordDir } from "./host-bootstrap-update/records";
import {
  EXIT,
  EXIT_MEANING,
  manifestFor,
  runForward,
  runRollback,
  exitWithRecordProblems,
  type HelperRead,
  type RunApi,
  type RunReport,
} from "./host-bootstrap-update/run";
import {
  buildAlias,
  checkSshConfig,
  judgeHelper,
  parseSshOutput,
  sha256Hex,
  sshArgv,
} from "./host-bootstrap-update/ssh-read";

type Options = {
  desiredVersion?: string;
  expectHelperSchema?: string;
  requireProjectHost?: string;
  requireProjectHostRunning?: string;
  apply?: boolean;
  nonProduction?: boolean;
  recordDir?: string;
  batch?: string;
  expectSkip?: string[];
  rereadInterval?: string;
  rereadTimeout?: string;
  reason?: string;
  rollback?: string;
  verifyHelperSsh?: boolean;
  sshConfig?: string;
  sshConfigSha256?: string;
  knownHostsSha256?: string;
  sshAlias?: string;
};

const ROLLBACK_CONFLICTS: Array<[keyof Options, string]> = [
  ["batch", "--batch"],
  ["desiredVersion", "--desired-version"],
  ["expectHelperSchema", "--expect-helper-schema"],
  ["verifyHelperSsh", "--verify-helper-ssh"],
  ["sshConfig", "--ssh-config"],
  ["sshAlias", "--ssh-alias"],
  ["sshConfigSha256", "--ssh-config-sha256"],
  ["knownHostsSha256", "--known-hosts-sha256"],
];

class UsageError extends Error {}

// Secret-looking option values never reach the records: the value of any
// option whose name mentions a key, cookie, token, password, secret or bearer
// (except *-file options, which hold a path) is replaced, in both the
// "--opt value" and "--opt=value" forms.
const SECRET_OPTION_RE =
  /^--[a-z0-9-]*(api-key|apikey|cookie|token|password|passwd|secret|bearer|credential)[a-z0-9-]*$/i;

export function redactArgv(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (!SECRET_OPTION_RE.test(name) || name.endsWith("-file")) {
      out.push(arg);
      continue;
    }
    if (eq > 0) {
      out.push(`${name}=<redacted>`);
    } else {
      out.push(arg);
      if (i + 1 < argv.length) {
        out.push("<redacted>");
        i++;
      }
    }
  }
  return out;
}

// An absolute path: never an "ssh" found on PATH.
const SSH_BINARY = "/usr/bin/ssh";
// Waits for a reconcile use the CLI's --timeout; a helpers reconcile took
// about 2 minutes in practice, so a shorter timeout would only produce
// W2-timeout stops.
const MIN_APPLY_TIMEOUT_MS = 180_000;

function seconds(
  value: string | undefined,
  fallback: number,
  flag: string,
): number {
  if (value == null) return fallback * 1000;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 3600) {
    throw new UsageError(`${flag} must be a number of seconds in [1, 3600]`);
  }
  return Math.round(n * 1000);
}

function readBatch(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

function parseExpectSkips(values: string[] = []) {
  return values.map((value) => {
    const i = value.lastIndexOf("=");
    if (i <= 0 || i === value.length - 1) {
      throw new UsageError(
        `--expect-skip must be <host>=<reason>, got '${value}'`,
      );
    }
    return { host: value.slice(0, i), reason: value.slice(i + 1) };
  });
}

function refused(
  mode: "forward" | "rollback",
  apply: boolean,
  message: string,
): RunReport {
  return {
    mode,
    apply,
    production: true,
    exit_code: EXIT.REFUSED,
    exit_meaning: EXIT_MEANING[EXIT.REFUSED],
    stop: message,
    artifacts: [],
    hosts: [],
  };
}

// Validate the ssh pins before any write, and return the per-host read.
export type SshSpawn = (
  file: string,
  args: string[],
) => { status: number | null; stdout: string; stderr: string; error?: Error };

const defaultSshSpawn: SshSpawn = (file, args) => {
  const run = spawnSync(file, args, {
    shell: false,
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    status: run.status,
    stdout: `${run.stdout ?? ""}`,
    stderr: `${run.stderr ?? ""}`,
    error: run.error,
  };
};

// The helper read. The config and known_hosts bytes are read and sha-checked
// once, before any write; ssh only ever reads those checked bytes, staged as
// 0400 files in a private 0700 directory (passed with -F and
// -o UserKnownHostsFile=), never the operator's paths.
export function makeHelperVerifier(
  opts: Pick<
    Options,
    "sshConfig" | "sshConfigSha256" | "knownHostsSha256" | "sshAlias"
  >,
  spawn: SshSpawn = defaultSshSpawn,
) {
  if (
    !opts.sshConfig ||
    !opts.sshConfigSha256 ||
    !opts.knownHostsSha256 ||
    !opts.sshAlias
  ) {
    throw new UsageError(
      "--verify-helper-ssh needs --ssh-config, --ssh-config-sha256, --known-hosts-sha256 and --ssh-alias",
    );
  }
  const configBytes = fs.readFileSync(opts.sshConfig);
  if (sha256Hex(configBytes) !== opts.sshConfigSha256.toLowerCase()) {
    throw new UsageError("--ssh-config does not match --ssh-config-sha256");
  }
  try {
    // validates the template's charset and placeholder with a synthetic id
    buildAlias(opts.sshAlias, "00000000-0000-4000-8000-000000000000");
  } catch (error) {
    throw new UsageError(`${(error as any)?.message ?? error}`);
  }
  // the checked known_hosts bytes, read once (at preflight)
  let knownBytes: Buffer | undefined;
  // Every pin, for one resolved host: run before any write (preflight) and
  // again on the cached, checked bytes right before the read.
  const pins = (
    hostId: string,
  ): { ok: true; alias: string } | { ok: false; reason: string } => {
    let alias: string;
    try {
      alias = buildAlias(opts.sshAlias!, hostId);
    } catch (error) {
      return { ok: false, reason: `${(error as any)?.message ?? error}` };
    }
    const config = checkSshConfig(configBytes.toString("utf8"), alias);
    if (!config.ok) return { ok: false, reason: config.reason };
    if (knownBytes === undefined) {
      try {
        knownBytes = fs.readFileSync(config.knownHostsFile);
      } catch {
        return {
          ok: false,
          reason: "the pinned known_hosts file is unreadable",
        };
      }
    }
    if (sha256Hex(knownBytes) !== opts.knownHostsSha256!.toLowerCase()) {
      return {
        ok: false,
        reason: "known_hosts does not match --known-hosts-sha256",
      };
    }
    return { ok: true, alias };
  };
  const preflight = (hostId: string): string | null => {
    const checked = pins(hostId);
    return checked.ok ? null : checked.reason;
  };
  const verify = async (
    hostId: string,
    bootstrapPy: Buffer,
  ): Promise<HelperRead> => {
    const checked = pins(hostId);
    if (!checked.ok || knownBytes === undefined) {
      return {
        verdict: {
          result: "not-observed",
          reason: checked.ok ? "known_hosts was not read" : checked.reason,
        },
      };
    }
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "cocalc-bootstrap-update-ssh-"),
    );
    let run: ReturnType<SshSpawn>;
    try {
      fs.chmodSync(dir, 0o700);
      const stagedConfig = path.join(dir, "config");
      const stagedKnown = path.join(dir, "known_hosts");
      fs.writeFileSync(stagedConfig, configBytes, { mode: 0o400, flag: "wx" });
      fs.writeFileSync(stagedKnown, knownBytes, { mode: 0o400, flag: "wx" });
      run = spawn(
        SSH_BINARY,
        sshArgv(stagedConfig, checked.alias, stagedKnown),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const raw = {
      exit_code: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
    };
    if (run.error || run.status !== 0) {
      return {
        verdict: {
          result: "not-observed",
          reason: `ssh exited ${run.status ?? "?"}${run.error ? `: ${run.error.message}` : ""}`,
        },
        raw,
      };
    }
    const text = bootstrapPy.toString("utf8");
    return {
      verdict: judgeHelper(parseSshOutput(raw.stdout), (runtimeUser, allow) =>
        expectedHelperSha(text, {
          runtimeUser,
          allowLoopbackRusticRest: allow,
        }),
      ),
      raw,
    };
  };
  return { preflight, verify };
}

export function registerHostBootstrapUpdateCommand({
  hostCommand,
  deps,
}: {
  hostCommand: Command;
  deps: Pick<HostCommandDeps, "withContext" | "listHosts" | "waitForLro">;
}) {
  const { withContext, listHosts, waitForLro } = deps;
  hostCommand
    .command("bootstrap-update [hosts...]")
    .description(
      "set hosts' host-scope bootstrap-environment to a bootstrap.py sha and run a helpers reconcile, with gates, checks and automatic rollback (dry run unless --apply)",
    )
    .option(
      "--desired-version <sha256>",
      "full 64-hex sha256 of the target bootstrap.py",
    )
    .option(
      "--expect-helper-schema <version>",
      "helper_schema the post-check requires",
    )
    .option(
      "--require-project-host <version>",
      "PROJECT-HOST gate: required project-host artifact version",
    )
    .option(
      "--require-project-host-running <versions>",
      "PROJECT-HOST gate: the exact comma-separated running project-host versions",
    )
    .option("--apply", "perform the writes (default: dry run, no writes)")
    .option(
      "--non-production",
      "claim a non-production site (honored only for allowlisted API origins)",
    )
    .option(
      "--record-dir <dir>",
      "new private directory for the run records (required with --apply)",
    )
    .option("--batch <file>", "hosts, one per line ('#' comments)")
    .option(
      "--expect-skip <host=reason>",
      "a host allowed to SKIP for exactly this reason (repeatable)",
      (value: string, prev: string[] = []) => [...prev, value],
      [],
    )
    .option("--reread-interval <seconds>", "lifecycle re-read interval", "15")
    .option("--reread-timeout <seconds>", "lifecycle re-read timeout", "120")
    .option("--reason <text>", "rollout reason recorded with the change")
    .option(
      "--rollback <record-dir>",
      "restore the hosts of an earlier run from its verified records",
    )
    .option(
      "--verify-helper-ssh",
      "also read the installed helper over ssh (one host only; needs per-use approval)",
    )
    .option("--ssh-config <path>", "pinned ssh config for --verify-helper-ssh")
    .option("--ssh-config-sha256 <sha>", "sha256 of --ssh-config")
    .option(
      "--known-hosts-sha256 <sha>",
      "sha256 of the Host block's UserKnownHostsFile",
    )
    .option(
      "--ssh-alias <template>",
      "Host alias template containing {host_id}",
    )
    .addHelpText(
      "after",
      `
Exit status:
${Object.entries(EXIT_MEANING)
  .map(([code, meaning]) => `  ${code}  ${meaning}`)
  .join("\n")}
  1  CLI startup or login failure (before this command ran)

The command never calls host deploy rollback (a full reconcile that restarts
project-host), software deploy, or resume-default. A host without exactly one
host-scope bootstrap-environment row is skipped. Production is assumed unless
--non-production is given for an allowlisted API origin. Reconcile waits use
the global --timeout (default 10 minutes); --apply needs at least 180 seconds.
Records hold host ids and account ids: keep --record-dir private and never
commit it. See README.md next to the command's source for the full procedure.
`,
    )
    .action(async (positional: string[], opts: Options, command: Command) => {
      await withContext(command, "host bootstrap-update", async (ctx: any) => {
        // Every error is caught here: withContext re-runs this function after
        // some auth errors, which must never repeat a write.
        let report: RunReport;
        const mode = opts.rollback ? "rollback" : "forward";
        const apply = opts.apply === true;
        try {
          let root: Command = command;
          while (root.parent) root = root.parent;
          const toolVersion = `${root.version() ?? "unknown"}`;
          report = await runCommand(ctx, positional, opts, toolVersion);
        } catch (error) {
          report = refused(mode, apply, `${(error as any)?.message ?? error}`);
          if (!(error instanceof UsageError)) {
            report.exit_code = EXIT.STOP_AFTER_WRITE;
            report.exit_meaning = `internal error; writes may have happened, see the records: ${report.stop}`;
          }
        }
        process.exitCode = report.exit_code;
        return report;
      });
    });

  async function runCommand(
    ctx: any,
    positional: string[],
    opts: Options,
    toolVersion: string,
  ): Promise<RunReport> {
    const apply = opts.apply === true;
    const mode = opts.rollback ? "rollback" : "forward";
    if (apply && !opts.recordDir) {
      return refused(mode, apply, "--apply requires --record-dir");
    }
    if (apply && !(ctx.timeoutMs >= MIN_APPLY_TIMEOUT_MS)) {
      return refused(
        mode,
        apply,
        `--apply needs --timeout of at least ${MIN_APPLY_TIMEOUT_MS / 1000}s (reconcile waits use it)`,
      );
    }
    if (opts.rollback) {
      const conflicts = ROLLBACK_CONFLICTS.filter(
        ([key]) => opts[key] !== undefined,
      ).map(([, flag]) => flag);
      if (positional.length) conflicts.unshift("positional hosts");
      if (opts.expectSkip?.length) conflicts.push("--expect-skip");
      if (conflicts.length) {
        return refused(
          mode,
          apply,
          `--rollback takes hosts and targets from the records; refused: ${conflicts.join(", ")}`,
        );
      }
    }
    const production = decideProduction({
      apiUrl: ctx.apiBaseUrl,
      nonProductionFlag: opts.nonProduction === true,
    });
    const requireProjectHost =
      opts.requireProjectHost || opts.requireProjectHostRunning
        ? {
            version: `${opts.requireProjectHost ?? ""}`.trim(),
            running: `${opts.requireProjectHostRunning ?? ""}`
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean),
          }
        : undefined;
    if (
      requireProjectHost &&
      (!requireProjectHost.version || requireProjectHost.running.length === 0)
    ) {
      return refused(
        mode,
        apply,
        "--require-project-host and --require-project-host-running go together",
      );
    }
    // Parse everything that can fail before any API call or record write.
    let rereadIntervalMs: number;
    let rereadTimeoutMs: number;
    let hosts: string[] = [];
    let expectSkips: Array<{ host: string; reason: string }> = [];
    let verifyHelper: RunApi["verifyHelper"];
    let preflightHelper: RunApi["preflightHelper"];
    try {
      rereadIntervalMs = seconds(opts.rereadInterval, 15, "--reread-interval");
      rereadTimeoutMs = seconds(opts.rereadTimeout, 120, "--reread-timeout");
      if (!opts.rollback) {
        hosts = [...positional, ...(opts.batch ? readBatch(opts.batch) : [])];
        expectSkips = parseExpectSkips(opts.expectSkip);
        if (opts.verifyHelperSsh) {
          if (opts.batch || hosts.length !== 1) {
            throw new UsageError(
              "--verify-helper-ssh takes exactly one host and no --batch",
            );
          }
          const helper = makeHelperVerifier(opts);
          verifyHelper = helper.verify;
          preflightHelper = helper.preflight;
        }
      }
    } catch (error) {
      return refused(mode, apply, `${(error as any)?.message ?? error}`);
    }
    let recordDir: RecordDir | undefined;
    if (opts.recordDir) {
      try {
        recordDir = RecordDir.create(opts.recordDir);
      } catch (error) {
        return refused(mode, apply, `${(error as any)?.message ?? error}`);
      }
    }
    const startedAt = new Date().toISOString();
    const api: RunApi = {
      listHostsAdmin: () =>
        listHosts(ctx, { include_deleted: false, admin_view: true }),
      deployStatus: (id) =>
        ctx.hub.hosts.getHostRuntimeDeploymentStatus({ id }),
      hostOps: (id) =>
        ctx.hub.lro.list({
          scope_type: "host",
          scope_id: id,
          include_completed: false,
        }),
      setBootstrapEnvironment: (id, sha, reason) =>
        ctx.hub.hosts.setHostRuntimeDeployments({
          scope_type: "host",
          id,
          deployments: [
            {
              target_type: "artifact",
              target: "bootstrap-environment",
              desired_version: sha,
              rollout_reason: reason,
            },
          ],
          replace: false,
        }),
      reconcileHelpers: (id) =>
        ctx.hub.hosts.reconcileHostSoftware({
          id,
          force_bootstrap: true,
          bootstrap_scope: "helpers",
        }),
      waitOp: async (id, opId) => {
        const summary = await waitForLro(ctx, opId, {
          timeoutMs: ctx.timeoutMs,
          pollMs: ctx.pollMs,
          scope: { type: "host", id },
        });
        return {
          status: `${summary.status}`,
          timedOut: !!summary.timedOut,
          error: summary.error ?? undefined,
        };
      },
      fetchArtifact: (url, init) => fetch(url, init) as any,
      verifyHelper,
      preflightHelper,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    };
    const common = {
      production: production.production,
      apply,
      requireProjectHost,
      rereadIntervalMs,
      rereadTimeoutMs,
      recorder: recordDir,
    };
    let report: RunReport;
    if (opts.rollback) {
      const input = verifyRecordDir(opts.rollback);
      if (!input.ok) {
        report = refused(
          mode,
          apply,
          `input records failed verification: ${input.problems.join("; ")}`,
        );
        report.exit_code = EXIT.RECORD_INTEGRITY;
        report.exit_meaning = EXIT_MEANING[EXIT.RECORD_INTEGRITY];
      } else {
        report = await runRollback(api, {
          ...common,
          reason: `${opts.reason ?? ""}`.trim() || "bootstrap-update rollback",
          manifest: input.manifest,
        });
      }
    } else {
      const desired = `${opts.desiredVersion ?? ""}`.trim().toLowerCase();
      report = await runForward(api, {
        ...common,
        hosts,
        desiredVersion: desired,
        expectHelperSchema: `${opts.expectHelperSchema ?? ""}`.trim(),
        expectSkips,
        reason:
          `${opts.reason ?? ""}`.trim() ||
          `bootstrap-update ${isFullSha(desired) ? desired.slice(0, 12) : ""}`.trim(),
      });
    }
    (report as any).production_reason = production.reason;
    if (recordDir) {
      let problems: string[];
      try {
        problems = recordDir.finalize({
          ...manifestFor(report),
          tool_version: toolVersion,
          argv: redactArgv(process.argv),
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          rollback_input: opts.rollback,
        }).problems;
      } catch (error) {
        problems = [`finalize failed: ${(error as any)?.message ?? error}`];
      }
      (report as any).record_dir = recordDir.dir;
      if (problems.length > 0) {
        // keep the detailed report; apply the documented exit precedence
        (report as any).record_problems = problems;
        const exit = exitWithRecordProblems(report.exit_code, false);
        if (exit !== report.exit_code) {
          report.exit_code = exit;
          report.exit_meaning = EXIT_MEANING[exit];
        }
      }
    }
    return report;
  }
}
