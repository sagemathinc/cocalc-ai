/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Command } from "commander";
import type { ComputeCloudVolume } from "@cocalc/conat/hub/api/compute";
import type { CourseVmFundingSource } from "@cocalc/util/compute-vm-funding";
import {
  cloudHomeRepairHoldText,
  cloudHomeSaveRequestOutcome,
} from "@cocalc/util/compute/cloud-home-save";
import {
  requireSponsoredHomeVolumes,
  requireVolumeFundingVersion,
} from "@cocalc/util/compute-volume-funding";
import { isValidUUID } from "@cocalc/util/misc";
import { findManagedComputeProviderCapabilities } from "@cocalc/util/compute-vm-providers";
import type { ManagedComputeProviderId } from "@cocalc/util/compute-vm-providers";
import { registerVmPersonalFundingCommand } from "./vm-personal-funding";

export type VmCommandDeps = {
  withContext: any;
  progress?: (message: string) => void;
  runSsh?: (args: string[]) => void;
  runRsync?: (args: string[]) => void;
  resolvePublicKey?: (path?: string) => { path?: string; key: string };
  resolveProjectId?: () => string | undefined;
};

function projectIdFromEnvironment() {
  const projectId = `${process.env.COCALC_PROJECT_ID ?? ""}`.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    projectId,
  )
    ? projectId
    : undefined;
}

function expandHome(path: string) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

function readPublicKey(path?: string) {
  const candidates = path
    ? [expandHome(path)]
    : [
        resolve(homedir(), ".ssh/id_ed25519.pub"),
        resolve(homedir(), ".ssh/id_rsa.pub"),
        resolve(homedir(), ".ssh/id_ecdsa.pub"),
      ];
  const selected = candidates.find(existsSync);
  if (!selected) {
    throw new Error(
      "no SSH public key found; create ~/.ssh/id_ed25519.pub or pass --ssh-public-key",
    );
  }
  return { path: selected, key: readFileSync(selected, "utf8").trim() };
}

function normalizeSshConfigAlias(value: string) {
  const alias = `${value ?? ""}`.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(alias)) {
    throw new Error(`ssh config alias '${alias}' must match [a-zA-Z0-9._-]+`);
  }
  return alias;
}

function sshConfigPath(path?: string) {
  return path ? expandHome(path) : resolve(homedir(), ".ssh/config");
}

function defaultIdentityPath(path?: string) {
  if (path) {
    const selected = expandHome(path);
    if (!existsSync(selected))
      throw new Error(`SSH identity not found: ${selected}`);
    return selected;
  }
  return ["id_ed25519", "id_rsa", "id_ecdsa"]
    .map((name) => resolve(homedir(), `.ssh/${name}`))
    .find(existsSync);
}

function sshConfigMarkers(alias: string) {
  return {
    start: `# >>> cocalc vm ssh ${alias} >>>`,
    end: `# <<< cocalc vm ssh ${alias} <<<`,
  };
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function removeVmSshConfigBlock(content: string, alias: string) {
  const { start, end } = sshConfigMarkers(alias);
  const pattern = new RegExp(
    `(?:^|\\n)${escapeRegExp(start)}\\n[\\s\\S]*?\\n${escapeRegExp(end)}(?:\\n|$)`,
    "g",
  );
  const next = content.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
  return { content: next, removed: next !== content };
}

export function buildVmSshConfigBlock(opts: {
  alias: string;
  hostname: string;
  username: string;
  identity?: string;
  /** if not 22 */
  port?: number;
}) {
  const markers = sshConfigMarkers(opts.alias);
  const lines = [
    markers.start,
    `Host ${opts.alias}`,
    `  HostName ${opts.hostname}`,
    ...(opts.port != null && opts.port !== 22 ? [`  Port ${opts.port}`] : []),
    `  User ${opts.username}`,
    "  ForwardAgent no",
    "  StrictHostKeyChecking accept-new",
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 2",
  ];
  if (opts.identity) {
    lines.push(`  IdentityFile ${opts.identity}`, "  IdentitiesOnly yes");
  }
  lines.push(
    "  BatchMode yes",
    "  PreferredAuthentications publickey",
    "  PasswordAuthentication no",
    "  KbdInteractiveAuthentication no",
    markers.end,
  );
  return `${lines.join("\n")}\n`;
}

export function parseTtlMinutes(value: string) {
  const match = `${value ?? ""}`.trim().match(/^(\d+)(m|h|d)$/i);
  if (!match)
    throw new Error("--ttl must use minutes, hours, or days, e.g. 30m or 8h");
  const count = Number(match[1]);
  const multiplier =
    match[2].toLowerCase() === "m"
      ? 1
      : match[2].toLowerCase() === "h"
        ? 60
        : 1440;
  return count * multiplier;
}

export function scheduledStopOptions(opts: {
  stopAfter?: string;
  scheduledStop?: boolean;
}): { stop_after_minutes?: number | null } {
  if (opts.stopAfter !== undefined && opts.scheduledStop === false) {
    throw new Error("--stop-after and --no-scheduled-stop cannot be combined");
  }
  if (opts.scheduledStop === false) return { stop_after_minutes: null };
  if (opts.stopAfter === undefined) return {};
  if (!/^\d+[mhd]$/i.test(opts.stopAfter.trim()))
    throw new Error(
      "--stop-after must use minutes, hours, or days, e.g. 30m or 6h",
    );
  const minutes = parseTtlMinutes(opts.stopAfter);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600)
    throw new Error("--stop-after must be between 1 minute and 365 days");
  return { stop_after_minutes: minutes };
}

export function courseFundingSource(opts: {
  fundingPayer?: string;
  fundingPool?: string;
  fundingGrant?: string;
}): CourseVmFundingSource | undefined {
  const ids = [opts.fundingPayer, opts.fundingPool, opts.fundingGrant];
  if (ids.every((id) => id === undefined)) return undefined;
  if (ids.some((id) => id === undefined)) {
    throw new Error(
      "--funding-payer, --funding-pool, and --funding-grant are all required together",
    );
  }
  if (!ids.every((id) => isValidUUID(id)))
    throw new Error("funding payer, pool, and grant must be UUIDs");
  return {
    kind: "course",
    payer_account_id: opts.fundingPayer!,
    pool_id: opts.fundingPool!,
    grant_id: opts.fundingGrant!,
  };
}

async function waitForState(
  getVm: (idOrName: string) => Promise<any>,
  idOrName: string,
  desired: Set<string>,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  let last: any;
  let lastProgress = "";
  let transientPollFailures = 0;
  while (Date.now() < deadline) {
    try {
      last = await getVm(idOrName);
      transientPollFailures = 0;
    } catch (err) {
      if (!isTransientVmPollError(err)) throw err;
      transientPollFailures += 1;
      await new Promise((resolvePromise) =>
        setTimeout(
          resolvePromise,
          Math.min(10_000, 1000 * transientPollFailures),
        ),
      );
      continue;
    }
    if (desired.has(last.state)) return last;
    if (last.state === "failed") {
      throw new Error(last.error || `compute VM '${idOrName}' failed`);
    }
    const progress = vmWaitProgress(last);
    if (progress && progress !== lastProgress) {
      process.stderr.write(`[vm wait] ${progress}\n`);
      lastProgress = progress;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
  }
  throw new Error(
    `timed out waiting for compute VM '${idOrName}'; last state=${last?.state ?? "unknown"}`,
  );
}

export function isTransientVmPollError(err: unknown) {
  const code = `${(err as any)?.code ?? ""}`;
  if (code === "503" || code === "408") return true;
  const message = `${err ?? ""}`.toLowerCase();
  return (
    message.includes("server is busy") ||
    message.includes("api server is busy") ||
    message.includes("timeout") ||
    message.includes("socket has been disconnected") ||
    message.includes("socket is disconnected") ||
    message.includes("connection closed") ||
    /once: .* not emitted before "closed"/i.test(message)
  );
}

/** The cloud /home part of a VM, for `vm save`. */
export function cloudHomeSaveSummary(row: any) {
  const status = row?.cloud_home_status ?? {};
  return {
    id: row?.id,
    name: row?.name,
    saving: !!status.saving,
    last_save_at: status.last_save_at ?? null,
    last_save_ms: status.last_save_ms ?? null,
    last_save_bytes: status.last_save_bytes ?? null,
    ...(status.error ? { error: status.error } : {}),
    ...(status.save_held
      ? {
          save_held: cloudHomeRepairHoldText(status.save_held, (t) =>
            new Date(t).toISOString(),
          ),
        }
      : {}),
  };
}

function saveTime(row: any): string | null {
  const at = row?.cloud_home_status?.last_save_at;
  if (at == null) return null;
  const date = new Date(at);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

/** Poll until the VM's last cloud /home save is newer than `before`. Fails
 * as soon as the save is over without one (it failed), or at the timeout. */
export async function waitForCloudHomeSave(
  getVm: (idOrName: string) => Promise<any>,
  idOrName: string,
  before: string | null,
  timeoutMs: number,
  pollMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
    let row: any;
    try {
      row = await getVm(idOrName);
    } catch (err) {
      if (!isTransientVmPollError(err)) throw err;
      continue;
    }
    const at = saveTime(row);
    if (at != null && at !== before) return row;
    const status = row?.cloud_home_status;
    if (!status || !status.saving) {
      throw new Error(
        status?.error
          ? `saving /home failed: ${status.error}`
          : "the save ended without recording a new save of /home",
      );
    }
  }
  throw new Error(
    `timed out after ${Math.round(timeoutMs / 60_000)} min waiting for /home of '${idOrName}' to be saved; it may still be saving`,
  );
}

/** Whether the save request `seq` is done on `row`: undefined while not,
 * else the row (the save that first covered it succeeded) or an error (it
 * failed; while saving is held for a repair, with the owner's text). A
 * later save doesn't change a request's outcome. */
function cloudHomeSaveSeqOutcome(row: any, seq: number): any | Error {
  const status = row?.cloud_home_status;
  const outcome = cloudHomeSaveRequestOutcome(status, seq);
  if (outcome === undefined) return undefined;
  if (outcome.ok === true) return row;
  const held = status?.save_held
    ? cloudHomeRepairHoldText(status.save_held, (t) =>
        new Date(t).toISOString(),
      )
    : undefined;
  if (outcome.ok == null) {
    // (unknown: the request's own outcome, never the current hold's)
    return new Error(
      `the outcome of this save request is no longer recorded; check \`vm get\` for the last save${held ? `. Currently: ${held}` : ""}`,
    );
  }
  if (held) return new Error(`saving /home failed: ${held}`);
  return new Error(
    status.error
      ? `saving /home failed: ${status.error}`
      : "saving /home failed: the save failed",
  );
}

/** Poll until a finished save covers the save request `seq`
 * (cloud_home_status.save_done_seq >= seq), then succeed or fail as that
 * save did. A timer save that was already running when the request was made
 * doesn't cover it, so it doesn't end the wait. */
export async function waitForCloudHomeSaveSeq(
  getVm: (idOrName: string) => Promise<any>,
  idOrName: string,
  seq: number,
  timeoutMs: number,
  pollMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollMs));
    let row: any;
    try {
      row = await getVm(idOrName);
    } catch (err) {
      if (!isTransientVmPollError(err)) throw err;
      continue;
    }
    if (row?.cloud_home_status == null) {
      throw new Error(`'${idOrName}' no longer reports a cloud /home status`);
    }
    const outcome = cloudHomeSaveSeqOutcome(row, seq);
    if (outcome instanceof Error) throw outcome;
    if (outcome !== undefined) return outcome;
  }
  throw new Error(
    `timed out after ${Math.round(timeoutMs / 60_000)} min waiting for /home of '${idOrName}' to be saved; it may still be saving`,
  );
}

/** `vm save --wait`: waits for the save request's own sequence number
 * (saveCloudHome's cloud_home_save_seq). Against a hub that doesn't return
 * one, falls back to waiting for a new last save: the VM's last save is read
 * BEFORE the save is requested, so a save that finishes before the request
 * returns still counts as this save (not as the baseline, and then a false
 * failure). */
export async function saveCloudHomeAndWait({
  getVm,
  save,
  idOrName,
  timeoutMs,
  pollMs = 5000,
  onSaving,
}: {
  getVm: (idOrName: string) => Promise<any>;
  save: () => Promise<any>;
  idOrName: string;
  timeoutMs: number;
  pollMs?: number;
  onSaving?: (name: string) => void;
}) {
  const before = await getVm(idOrName);
  const baseline = saveTime(before);
  const result = await save();
  onSaving?.(result?.name ?? before?.name ?? idOrName);
  const seq = result?.cloud_home_save_seq;
  if (typeof seq === "number") {
    const outcome = cloudHomeSaveSeqOutcome(result, seq);
    if (outcome instanceof Error) throw outcome;
    if (outcome !== undefined) return outcome;
    return await waitForCloudHomeSaveSeq(
      getVm,
      result?.id ?? before?.id ?? idOrName,
      seq,
      timeoutMs,
      pollMs,
    );
  }
  return await waitForCloudHomeSave(
    getVm,
    result?.id ?? before?.id ?? idOrName,
    baseline,
    timeoutMs,
    pollMs,
  );
}

/** `vm delete`'s cloud /home decision: a cloud-drive VM needs --delete-home
 * with --confirm repeating its name or id (deleting the VM deletes its
 * drive; --keep-home was removed and is refused); any other VM neither. */
export function vmDeleteCloudHomeChoice(
  vm: any,
  opts: { deleteHome?: boolean; keepHome?: boolean; confirm?: string },
): "delete" | undefined {
  const label = vm?.name || vm?.id;
  if (vm?.metadata?.cloud_home !== true) {
    if (opts.deleteHome || opts.keepHome) {
      throw new Error(
        `'${label}' has no cloud /home; omit --delete-home and --keep-home`,
      );
    }
    return undefined;
  }
  if (opts.keepHome) {
    // (William, Dec 18 2026: no Keep for cloud drives)
    throw new Error(
      `--keep-home was removed: deleting '${label}' deletes its cloud drive (/home), permanently. To keep /home, stop the VM instead (vm stop); to delete both, use --delete-home --confirm <name|id>`,
    );
  }
  if (!opts.deleteHome) {
    throw new Error(
      `'${label}' has a cloud drive (/home): deleting the VM deletes the drive, permanently and it can't be undone. To confirm, give --delete-home --confirm <name|id>; to keep /home, stop the VM instead (vm stop)`,
    );
  }
  const confirm = `${opts.confirm ?? ""}`.trim();
  const names = [vm?.name, vm?.id]
    .filter((x) => x != null && `${x}`.trim() !== "")
    .map((x) => `${x}`.trim());
  if (!confirm || !names.includes(confirm)) {
    throw new Error(
      "--delete-home needs --confirm repeating the VM's name or id exactly",
    );
  }
  return "delete";
}

/** A `--boot-disk-gb` value: a positive whole number of GB, or an error
 * (not silently ignored). */
export function parseBootDiskGb(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = `${value}`.trim();
  const gb = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(gb) || gb <= 0) {
    throw new Error(
      `--boot-disk-gb must be a positive whole number of GB, not '${value}'`,
    );
  }
  return gb;
}

/** `vm save`: the hub's refusal (e.g. its 60 s cooldown after the last
 * save) as a plain message, with no "Error: " wrapper. */
export function cloudHomeSaveError(err: unknown): Error {
  const message = `${(err as any)?.message ?? err ?? ""}`
    .replace(/^(Error:\s*)+/, "")
    .trim();
  const cooldown = /saved less than a minute ago/i.test(message);
  return Object.assign(new Error(message || "saving /home failed"), {
    ...(cooldown
      ? { code: "cloud_home_save_cooldown" }
      : (err as any)?.code != null
        ? { code: (err as any).code }
        : {}),
  });
}

/** `vm stop --discard-unsaved` is the owner's own decision, behind fresh
 * auth: a cookie-backed human session, never an API key or an agent. */
export function requireDiscardUnsavedSession(ctx: any) {
  if (
    ctx?.apiKey ||
    ctx?.managedConnector ||
    ctx?.remote?.user?.auth_actor === "agent" ||
    projectScopedAuthId(ctx)
  ) {
    throw Object.assign(
      new Error(
        "vm stop --discard-unsaved requires the VM owner's cookie-backed session with fresh auth (`cocalc auth elevate`); API keys, project credentials and agents cannot discard unsaved /home changes",
      ),
      { code: "fresh_auth_required" },
    );
  }
}

function projectScopedAuthId(ctx: any): string | undefined {
  const projectId = `${
    ctx?.remote?.user?.project_id ?? ctx?.remote?.user?.auth_project_id ?? ""
  }`.trim();
  return projectId || undefined;
}

function requireAccountAuth(ctx: any, action: string) {
  if (ctx?.remote?.user?.auth_actor === "agent") return;
  if (projectScopedAuthId(ctx)) {
    throw Object.assign(
      new Error(
        `${action} requires account authentication instead of the ambient project credential`,
      ),
      { code: "account_auth_required" },
    );
  }
}

async function getVmForContext(ctx: any, idOrName: string) {
  return projectScopedAuthId(ctx)
    ? await ctx.hub.compute.getProjectVm({ id_or_name: idOrName })
    : await ctx.hub.compute.getVm({ id_or_name: idOrName });
}

async function getVolumeForContext(ctx: any, idOrName: string) {
  return projectScopedAuthId(ctx)
    ? await ctx.hub.compute.getProjectVolume({ id_or_name: idOrName })
    : await ctx.hub.compute.getVolume({ id_or_name: idOrName });
}

export function vmWaitProgress(vm: any): string | undefined {
  if (vm?.state !== "recovering") return;
  const error = `${vm?.error ?? ""}`.toUpperCase();
  const retryAt = vm?.spot_recovery_state?.next_retry_at;
  if (
    error.includes("ZONE_RESOURCE_POOL_EXHAUSTED") ||
    error.includes("RESOURCE_POOL_EXHAUSTED") ||
    error.includes("INSUFFICIENT CAPACITY")
  ) {
    const when = retryAt
      ? `; next attempt ${new Date(retryAt).toLocaleTimeString()}`
      : "";
    return `Spot capacity is unavailable in ${vm.zone}; retrying automatically${when}`;
  }
  return "VM recovery is in progress; waiting for SSH readiness";
}

async function waitForVolumeState(
  getVolume: (idOrName: string) => Promise<any>,
  idOrName: string,
  desired: Set<string>,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  let last: any;
  let transientPollFailures = 0;
  while (Date.now() < deadline) {
    try {
      last = await getVolume(idOrName);
      transientPollFailures = 0;
    } catch (err) {
      if (!isTransientVmPollError(err)) throw err;
      transientPollFailures += 1;
      await new Promise((resolvePromise) =>
        setTimeout(
          resolvePromise,
          Math.min(10_000, 1000 * transientPollFailures),
        ),
      );
      continue;
    }
    if (desired.has(last.state)) return last;
    if (last.state === "failed") {
      throw new Error(last.error || `compute volume '${idOrName}' failed`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
  }
  throw new Error(
    `timed out waiting for compute volume '${idOrName}'; last state=${last?.state ?? "unknown"}`,
  );
}

/** The VM's SSH port: 22 unless the provider mapped it elsewhere (e.g. a
 * RunPod pod's random public port). */
export function vmSshPort(vm: { public_ssh_port?: number | null }): number {
  const port = Number(vm.public_ssh_port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 22;
}

function sshArgs(vm: any, opts: { identity?: string }, command?: string[]) {
  if (!vm.public_ip || vm.state !== "ready") {
    throw new Error(
      `compute VM '${vm.name}' is not SSH-ready (state=${vm.state})`,
    );
  }
  const args = [
    "-o",
    "ForwardAgent=no",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];
  if (opts.identity) args.push("-i", expandHome(opts.identity));
  if (vmSshPort(vm) !== 22) args.push("-p", `${vmSshPort(vm)}`);
  args.push(`${vm.ssh_user || "user"}@${vm.public_hostname || vm.public_ip}`);
  if (command?.length) args.push(...command);
  return args;
}

function defaultRunSsh(args: string[]) {
  const result = spawnSync("ssh", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if ((result.status ?? 0) !== 0) {
    throw new Error(`ssh exited with code ${result.status}`);
  }
}

function defaultRunRsync(args: string[]) {
  const result = spawnSync("rsync", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if ((result.status ?? 0) !== 0) {
    throw new Error(`rsync exited with code ${result.status}`);
  }
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveVmRsyncEndpoint(args: string[]) {
  const candidates = args.flatMap((arg, index) => {
    if (arg.startsWith("-")) return [];
    const match = arg.match(/^([a-z][a-z0-9-]{0,31}):(.*)$/);
    return match ? [{ index, vm: match[1], path: match[2] }] : [];
  });
  if (candidates.length !== 1) {
    throw new Error(
      "rsync requires exactly one VM endpoint, e.g. vm-name:/home/user/data",
    );
  }
  return candidates[0];
}

export function vmRsyncArgs(
  vm: any,
  args: string[],
  opts: { identity?: string },
) {
  if (!vm.public_ip || vm.state !== "ready") {
    throw new Error(
      `compute VM '${vm.name}' is not SSH-ready (state=${vm.state})`,
    );
  }
  if (args.some((arg) => arg === "-e" || arg.startsWith("--rsh"))) {
    throw new Error(
      "use --identity instead of overriding rsync's SSH transport",
    );
  }
  const endpoint = resolveVmRsyncEndpoint(args);
  if (endpoint.vm !== vm.name && endpoint.vm !== vm.id) {
    throw new Error(`resolved VM '${vm.name}' does not match '${endpoint.vm}'`);
  }
  const ssh = [
    "ssh",
    "-o",
    "ForwardAgent=no",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];
  if (opts.identity) ssh.push("-i", expandHome(opts.identity));
  if (vmSshPort(vm) !== 22) ssh.push("-p", `${vmSshPort(vm)}`);
  const next = [...args];
  next[endpoint.index] =
    `${vm.ssh_user || "user"}@${vm.public_hostname || vm.public_ip}:${endpoint.path}`;
  return ["-e", ssh.map(shellQuote).join(" "), ...next];
}

export function vmListSummary(rows: any[]) {
  return rows.map((row) => ({
    name: row.name,
    state: row.state,
    machine: row.machine_type,
    os:
      (row.operating_system ?? "linux") === "windows"
        ? "Windows 2022"
        : "Linux",
    pricing: row.effective_pricing_model === "spot" ? "Spot" : "Standard",
    zone: row.zone,
    ip: row.public_ip ?? "",
    expires: row.expires_at ?? "never",
    stops: row.stop_at ?? "never",
    project: row.project_id,
  }));
}

export function vmLifecycleSummary(row: any) {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    desired_state: row.desired_state,
    provider: row.provider,
    machine: row.machine_type,
    os:
      (row.operating_system ?? "linux") === "windows"
        ? "Windows 2022"
        : "Linux",
    pricing: row.effective_pricing_model === "spot" ? "Spot" : "Standard",
    zone: row.zone,
    hostname: row.public_hostname ?? "",
    ip: row.public_ip ?? "",
    ssh_alias: row.ssh_alias ?? "",
    expires: row.expires_at ?? "never",
    stops: row.stop_at ?? "never",
    stop_after_minutes: row.stop_after_minutes ?? null,
    ...(row.error ? { error: row.error } : {}),
  };
}

/** A kept cloud /home volume by id, or by an unambiguous id prefix of at
 * least 8 characters. */
export function resolveCloudVolume(
  rows: ComputeCloudVolume[],
  id: string,
): ComputeCloudVolume {
  const wanted = `${id ?? ""}`.trim().toLowerCase();
  const exact = rows.find((v) => v.id === wanted);
  if (exact) return exact;
  const matches =
    wanted.length >= 8 ? rows.filter((v) => v.id.startsWith(wanted)) : [];
  if (matches.length === 1) return matches[0];
  throw Error(
    matches.length > 1
      ? `cloud volume id '${id}' is ambiguous`
      : `cloud volume '${id}' not found (see vm volume cloud list)`,
  );
}

/** One page of listCloudVolumes is at most this many. */
const CLOUD_VOLUME_PAGE = 500;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type CloudVolumeLister = {
  listCloudVolumes: (opts: {
    id?: string;
    after?: string;
    limit?: number;
  }) => Promise<ComputeCloudVolume[]>;
};

/** Every page of the caller's cloud /home volumes without a live VM (kept
 * volumes never expire, so the list can be long). */
export async function listAllCloudVolumes(
  compute: CloudVolumeLister,
): Promise<ComputeCloudVolume[]> {
  const all: ComputeCloudVolume[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await compute.listCloudVolumes(after ? { after } : {});
    for (const v of page) {
      // a page that doesn't move past the previous one would loop forever
      if (seen.has(v.id)) throw Error("the cloud volume list didn't advance");
      seen.add(v.id);
    }
    all.push(...page);
    const last = page[page.length - 1];
    if (page.length < CLOUD_VOLUME_PAGE || !last?.cursor) return all;
    if (last.cursor === after)
      throw Error("the cloud volume list didn't advance");
    after = last.cursor;
  }
}

/** What a renew or delete did to the volume: the returned list is only the
 * first page, so the volume is looked up if it isn't in it; one already
 * removed (purged) is reported as deleted. */
export async function cloudVolumeOutcome(
  compute: CloudVolumeLister,
  id: string,
  returned: ComputeCloudVolume[],
) {
  let rows = returned.filter((v) => v.id === id);
  if (!rows.length) {
    rows = (await compute.listCloudVolumes({ id })).filter((v) => v.id === id);
  }
  return rows.length
    ? cloudVolumeListSummary(rows)
    : [{ id, state: "deleted" as const }];
}

/** A volume by its full id (looked up directly) or an unambiguous prefix
 * of at least 8 characters (searched in every page). */
export async function findCloudVolume(
  compute: CloudVolumeLister,
  id: string,
): Promise<ComputeCloudVolume> {
  const wanted = `${id ?? ""}`.trim().toLowerCase();
  if (UUID_RE.test(wanted)) {
    const volume = (await compute.listCloudVolumes({ id: wanted })).find(
      (v) => v.id === wanted,
    );
    if (volume) return volume;
    throw Error(`cloud volume '${id}' not found (see vm volume cloud list)`);
  }
  return resolveCloudVolume(await listAllCloudVolumes(compute), id);
}

export function cloudVolumeListSummary(rows: ComputeCloudVolume[]) {
  return rows.map((v) => ({
    id: v.id,
    role: v.role,
    state:
      v.state === "deleting"
        ? v.cleanup_waiting
          ? "deleting (key deleted; removing the stored bytes, cleanup will retry)"
          : "deleting (key deleted)"
        : "kept",
    vm: v.vm_name ?? v.vm_id ?? null,
    last_saved: v.last_save_at ?? null,
    detached: v.detached_at ?? null,
    // legacy: kept volumes no longer expire (always null; see docs: Deletion)
    expires: v.state === "deleting" ? null : (v.expires_at ?? null),
    renew_days: v.state === "deleting" ? null : (v.renew_days ?? null),
    bay: v.owning_bay_id,
  }));
}

export function volumeListSummary(rows: any[]) {
  return rows.map((row) => ({
    name: row.name,
    state: row.state,
    size_gb: row.size_gb,
    zone: row.zone,
    attachment: row.attachment_state,
    vm: row.attached_vm_id ?? "",
    monthly_usd: Number(row.size_gb) * Number(row.monthly_price_per_gb),
  }));
}

export function registerVmCommand(program: Command, deps: VmCommandDeps) {
  const {
    withContext,
    progress = (message) => process.stderr.write(`${message}\n`),
    runSsh = defaultRunSsh,
    runRsync = defaultRunRsync,
    resolvePublicKey = readPublicKey,
    resolveProjectId = projectIdFromEnvironment,
  } = deps;
  const authorizeSsh = async (
    ctx: any,
    idOrName: string,
    opts: { identity?: string; sshPublicKey?: string },
  ) => {
    const publicKeyPath =
      opts.sshPublicKey ??
      (opts.identity ? `${expandHome(opts.identity)}.pub` : undefined);
    const key = resolvePublicKey(publicKeyPath);
    const projectId = projectScopedAuthId(ctx);
    const authorize = projectId
      ? ctx.hub.compute.authorizeProjectSshKey
      : ctx.hub.compute.authorizeSshKey;
    return await authorize({
      ...(projectId ? { project_id: projectId } : {}),
      id_or_name: idOrName,
      ssh_public_key: key.key,
      idempotency_key: randomUUID(),
    });
  };
  const vm = program
    .command("vm")
    .description("account-owned managed compute VMs");
  registerVmPersonalFundingCommand(vm, { withContext });

  vm.command("catalog")
    .description("show the live managed-compute provider catalog")
    .option("--provider <provider>", "limit output to gcp or nebius")
    .action(async (opts: { provider?: string }, command: Command) => {
      await withContext(command, "vm catalog", async (ctx) => {
        requireAccountAuth(ctx, "vm catalog");
        const catalog = await ctx.hub.compute.getCatalog({});
        if (!opts.provider) return catalog;
        if (opts.provider !== "gcp" && opts.provider !== "nebius") {
          throw new Error("provider must be gcp or nebius");
        }
        return {
          provider: opts.provider,
          catalog: catalog.provider_catalogs[opts.provider],
          defaults: catalog.defaults,
          limits: catalog.limits,
          funding_modes: catalog.funding_modes,
        };
      });
    });

  vm.command("list")
    .description("list managed compute VMs in project or account scope")
    .option("--project <project_id>", "filter by attached project")
    .option("--include-deleted", "include deleted lease records", false)
    .option("--all", "list all VMs owned by the authenticated account", false)
    .option("--long", "show the full durable VM records", false)
    .action(
      async (
        opts: {
          project?: string;
          includeDeleted?: boolean;
          long?: boolean;
          all?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "vm list", async (ctx) => {
          const ambientProjectId = resolveProjectId();
          const authProjectId = projectScopedAuthId(ctx);
          if (opts.all && opts.project) {
            throw new Error("use only one of --all or --project");
          }
          if (opts.all) requireAccountAuth(ctx, "vm list --all");
          const requestedProjectId = opts.all
            ? undefined
            : (opts.project ?? ambientProjectId);
          if (
            authProjectId &&
            requestedProjectId &&
            requestedProjectId !== authProjectId
          ) {
            throw new Error(
              `project-scoped authentication can only list VMs for ${authProjectId}`,
            );
          }
          const rows = authProjectId
            ? await ctx.hub.compute.listProjectVms({
                include_deleted: opts.includeDeleted === true,
              })
            : requestedProjectId
              ? await ctx.hub.compute.listProjectVms({
                  project_id: requestedProjectId,
                  include_deleted: opts.includeDeleted === true,
                })
              : await ctx.hub.compute.listVms({
                  include_deleted: opts.includeDeleted === true,
                });
          return opts.long ? rows : vmListSummary(rows);
        });
      },
    );

  vm.command("get <vm>")
    .description("inspect an owned compute VM")
    .action(async (idOrName: string, command: Command) => {
      await withContext(command, "vm get", async (ctx) => {
        return await getVmForContext(ctx, idOrName);
      });
    });

  const access = vm
    .command("access")
    .description("manage project SSH access to account-owned VMs");

  access
    .command("list [vm]")
    .description("list active or pending project access grants")
    .option("--include-revoked", "include fully revoked grants", false)
    .action(
      async (
        idOrName: string | undefined,
        opts: { includeRevoked?: boolean },
        command: Command,
      ) => {
        await withContext(command, "vm access list", async (ctx) => {
          requireAccountAuth(ctx, "vm access list");
          return await ctx.hub.compute.listVmProjectAccess({
            id_or_name: idOrName,
            include_revoked: opts.includeRevoked === true,
          });
        });
      },
    );

  access
    .command("grant <vm>")
    .description("grant a project SSH access to an account-owned VM")
    .requiredOption("--project <project_id>", "project to grant access")
    .action(
      async (idOrName: string, opts: { project: string }, command: Command) => {
        await withContext(command, "vm access grant", async (ctx) => {
          requireAccountAuth(ctx, "vm access grant");
          return await ctx.hub.compute.grantVmProjectAccess({
            id_or_name: idOrName,
            project_id: opts.project,
            idempotency_key: randomUUID(),
          });
        });
      },
    );

  access
    .command("revoke <vm>")
    .description("revoke a project's SSH access to an account-owned VM")
    .requiredOption("--project <project_id>", "project to revoke access")
    .action(
      async (idOrName: string, opts: { project: string }, command: Command) => {
        await withContext(command, "vm access revoke", async (ctx) => {
          requireAccountAuth(ctx, "vm access revoke");
          return await ctx.hub.compute.revokeVmProjectAccess({
            id_or_name: idOrName,
            project_id: opts.project,
            idempotency_key: randomUUID(),
          });
        });
      },
    );

  vm.command("orphans")
    .description("list managed-compute provider orphans (admin only)")
    .option("--include-resolved", "include resolved orphan observations", false)
    .action(async (opts: { includeResolved?: boolean }, command: Command) => {
      await withContext(command, "vm orphans", async (ctx) => {
        requireAccountAuth(ctx, "vm orphans");
        return await ctx.hub.compute.listOrphans({
          include_resolved: opts.includeResolved === true,
        });
      });
    });

  vm.command("quotas")
    .description(
      "list the provider's quota allowances per region: name, limit, usage (admin only)",
    )
    .option("--provider <provider>", "provider (nebius)", "nebius")
    .option("--region <region>", "only this region")
    .option("--name <prefix>", "only quotas whose name starts with this")
    .action(
      async (
        opts: { provider: string; region?: string; name?: string },
        command: Command,
      ) => {
        await withContext(command, "vm quotas", async (ctx) => {
          requireAccountAuth(ctx, "vm quotas");
          if (opts.provider !== "nebius") {
            throw new Error("quotas can be listed for nebius only");
          }
          const quotas = await ctx.hub.compute.listProviderQuotas({
            provider: "nebius",
          });
          return quotas.filter(
            (quota) =>
              (!opts.region || quota.region === opts.region) &&
              (!opts.name || quota.name.startsWith(opts.name)),
          );
        });
      },
    );

  vm.command("orphan-resolve <orphan-id>")
    .description(
      "stop, delete, or ignore a managed-compute orphan (admin only)",
    )
    .requiredOption("--action <action>", "stop, delete, or ignore")
    .action(
      async (
        orphanId: string,
        opts: { action: "stop" | "delete" | "ignore" },
        command: Command,
      ) => {
        await withContext(command, "vm orphan-resolve", async (ctx) => {
          requireAccountAuth(ctx, "vm orphan-resolve");
          return await ctx.hub.compute.resolveOrphan({
            orphan_id: orphanId,
            action: opts.action,
          });
        });
      },
    );

  vm.command("create <name>")
    .description("create a managed compute VM")
    .addHelpText(
      "after",
      "\nOn providers whose stop deletes the server (Hyperstack), a /home volume is required (--home-volume or --home-size-gb): stopping keeps only /home, the system disk is fresh on each start, and the boot disk is the machine's. Hyperstack volumes can't be enlarged later.",
    )
    .option(
      "--project <project_id>",
      "grant the project SSH access after creation",
    )
    .option(
      "--provider <provider>",
      "gcp, nebius, hyperstack or runpod (default: the first provider this site has turned on)",
    )
    .option("--os <operating_system>", "linux or windows", "linux")
    .option(
      "--region <region>",
      "provider region (default us-central1 for GCP; required otherwise)",
    )
    .option("--zone <zone>", "provider zone")
    .option("--architecture <arch>", "x86_64 or arm64", "x86_64")
    .option(
      "--machine <machine_type>",
      "allowlisted machine type (default: e2-standard-2 on GCP, or the site's default machine for its default provider; required otherwise)",
    )
    .option(
      "--provider-platform <platform>",
      "provider platform when a machine preset is reused, e.g. gpu-h200-sxm",
    )
    .option("--spot", "use interruptible Spot capacity", false)
    .option(
      "--allow-standard-fallback",
      "authorize 24-hour Standard fallback when Spot is unavailable",
      false,
    )
    .option("--ttl <duration>", "optional deletion deadline, e.g. 30m or 8h")
    .option(
      "--stop-after <duration>",
      "stop without deleting disks (default: 6h)",
    )
    .option("--no-scheduled-stop", "explicitly disable scheduled stop")
    .option(
      "--funding-payer <uuid>",
      "course funding payer (requires pool and grant)",
    )
    .option(
      "--funding-pool <uuid>",
      "course funding pool (requires payer and grant)",
    )
    .option(
      "--funding-grant <uuid>",
      "course funding grant (requires payer and pool)",
    )
    .option(
      "--boot-disk-gb <gb>",
      "persistent root disk size (machine-fixed on Hyperstack)",
    )
    .option(
      "--home-volume <name>",
      "existing persistent volume mounted at /home/user",
    )
    .option(
      "--home-size-gb <gb>",
      "create a new persistent /home/user volume of this size for the VM",
    )
    .option(
      "--home-volume-funding-version <version>",
      "reviewed independent home-volume funding version",
    )
    .option(
      "--temporary-home",
      "no /home volume where a stop deletes the VM's disk (Hyperstack, RunPod): /home is ERASED every time the VM stops",
    )
    .option(
      "--cloud-home",
      "no /home volume: /home is kept in the site's cloud storage, restored at start and saved every 15 minutes and before every stop (where the site offers it)",
    )
    .option("--gpu-type <type>", "provider GPU type")
    .option("--gpu-count <count>", "number of GPUs")
    .option(
      "--funding-mode <mode>",
      "site-funded, account-postpaid, or account-prepaid",
    )
    .option(
      "--no-configure-project-ssh",
      "do not maintain this VM's alias in the attached project's SSH config",
    )
    .option("--ssh-public-key <path>", "OpenSSH public key file")
    .option("--ssh-public-key-value <key>", "literal OpenSSH public key")
    .option(
      "--no-ssh-key",
      "create without an initial key; cocalc vm ssh can authorize one later",
    )
    .option("--wait", "wait until SSH-ready", false)
    .action(async (name: string, opts: any, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm create", async (ctx) => {
        requireAccountAuth(ctx, "vm create");
        opts.provider = await resolveCliProvider(ctx, opts.provider);
        opts.region = await resolveCliRegion(ctx, opts.provider, opts.region);
        // (before anything is created, e.g. a /home volume below)
        opts.machine = await resolveCliMachine(
          ctx,
          opts.provider,
          opts.machine,
        );
        const fundingSource = courseFundingSource(opts);
        // before anything is created (a /home volume, below)
        const bootDiskGb = parseBootDiskGb(opts.bootDiskGb);
        if (opts.homeVolumeFundingVersion && !opts.homeVolume)
          throw Error("--home-volume-funding-version requires --home-volume");
        if (opts.homeVolume && opts.homeSizeGb != null)
          throw Error("use only one of --home-volume and --home-size-gb");
        if (opts.temporaryHome && (opts.homeVolume || opts.homeSizeGb != null))
          throw Error(
            "--temporary-home means no /home volume: drop --home-volume/--home-size-gb",
          );
        if (
          opts.cloudHome &&
          (opts.temporaryHome || opts.homeVolume || opts.homeSizeGb != null)
        )
          throw Error(
            "--cloud-home means /home in cloud storage: drop --temporary-home/--home-volume/--home-size-gb",
          );
        if (opts.homeSizeGb != null && fundingSource)
          throw Error(
            "--home-size-gb is for personally funded VMs; create course storage with vm volume create",
          );
        if (opts.homeVolume) {
          const volume = await getVolumeForContext(ctx, opts.homeVolume);
          if (fundingSource || volume.funding_source || volume.funding_status)
            requireSponsoredHomeVolumes(await ctx.hub.compute.getCatalog({}));
          if (volume.funding_source || volume.funding_status) {
            const version = requireVolumeFundingVersion(volume.funding_status);
            if (opts.homeVolumeFundingVersion !== version)
              throw Error(
                "Review vm volume funding, then pass its current --home-volume-funding-version. Attachment keeps the volume's independent payer and retention.",
              );
          }
        }
        const keySources = [
          opts.sshPublicKey ? "path" : "",
          opts.sshPublicKeyValue ? "value" : "",
          opts.sshKey === false ? "none" : "",
        ].filter(Boolean);
        if (keySources.length > 1) {
          throw new Error(
            "use only one of --ssh-public-key, --ssh-public-key-value, or --no-ssh-key",
          );
        }
        const key =
          opts.sshKey === false
            ? { key: "", path: undefined }
            : opts.sshPublicKeyValue
              ? { key: `${opts.sshPublicKeyValue}`.trim(), path: undefined }
              : opts.sshPublicKey
                ? resolvePublicKey(opts.sshPublicKey)
                : { key: undefined, path: undefined };
        let homeVolume: string | undefined = opts.homeVolume;
        if (opts.homeSizeGb != null) {
          const volumeName = homeVolumeNameFor(name);
          progress(
            `[vm create] Creating a ${Number(opts.homeSizeGb)} GB /home volume '${volumeName}'...`,
          );
          const created = await ctx.hub.compute.createVolume({
            name: volumeName,
            provider: opts.provider,
            region: opts.region,
            zone: opts.zone,
            size_gb: Number(opts.homeSizeGb),
            funding_mode: opts.fundingMode,
            idempotency_key: `${idempotencyKey}:home`,
          });
          homeVolume = created.name;
        }
        progress(
          `[vm create] Submitting '${name}' (${opts.provider}, ${opts.os}, ${opts.machine}, ${opts.zone ?? opts.region})...`,
        );
        const createVm = () =>
          ctx.hub.compute.createVm({
            project_id: opts.project,
            name,
            provider: opts.provider,
            operating_system: opts.os,
            funding_mode: opts.fundingMode,
            ...(fundingSource ? { funding_source: fundingSource } : {}),
            architecture: opts.architecture,
            region: opts.region,
            zone: opts.zone,
            machine_type: opts.machine,
            provider_spec: opts.providerPlatform
              ? { platform: opts.providerPlatform }
              : undefined,
            gpu_type:
              opts.gpuType && opts.gpuType !== "none"
                ? opts.gpuType
                : undefined,
            gpu_count:
              opts.gpuCount == null ? undefined : Number(opts.gpuCount),
            pricing_model: opts.spot ? "spot" : "on_demand",
            allow_on_demand_fallback: opts.allowStandardFallback === true,
            ttl_minutes: opts.ttl ? parseTtlMinutes(opts.ttl) : null,
            ...scheduledStopOptions(opts),
            // a machine-fixed boot disk is the machine's (the server sets it)
            boot_disk_gb:
              bootDiskGb != null
                ? bootDiskGb
                : findManagedComputeProviderCapabilities(opts.provider)
                      ?.bootDiskFixedByMachine
                  ? undefined
                  : opts.os === "windows"
                    ? 80
                    : 20,
            home_volume: homeVolume,
            ...(opts.temporaryHome ? { temporary_home: true } : {}),
            ...(opts.cloudHome ? { cloud_home: true } : {}),
            expected_home_volume_funding_version: opts.homeVolumeFundingVersion,
            ssh_public_key: key.key,
            configure_project_ssh:
              !!opts.project &&
              opts.sshKey !== false &&
              opts.configureProjectSsh !== false,
            idempotency_key: idempotencyKey,
          });
        let created;
        try {
          created = await createVm();
        } catch (err) {
          // a /home volume made for this VM must not be left behind
          if (opts.homeSizeGb != null && homeVolume) {
            try {
              await ctx.hub.compute.deleteVolume({
                id_or_name: homeVolume,
                confirm_name: homeVolume,
                idempotency_key: `${idempotencyKey}:home-cleanup`,
              });
            } catch (cleanupErr) {
              throw Error(
                `${err}; the new /home volume '${homeVolume}' was not deleted (${cleanupErr}): delete it with cocalc vm volume delete ${homeVolume} --confirm ${homeVolume}`,
              );
            }
          }
          throw err;
        }
        progress(
          `[vm create] Provider provisioning queued for '${name}' (id ${created.id}).`,
        );
        if (!opts.wait) {
          return {
            ...created,
            ...(key.path ? { ssh_public_key_path: key.path } : {}),
          };
        }
        progress(`[vm create] Waiting for '${name}' to become SSH-ready...`);
        return {
          ...(await waitForState(
            (vm) => getVmForContext(ctx, vm),
            created.id,
            new Set(["ready"]),
            opts.os === "windows" ? 15 * 60_000 : 5 * 60_000,
          )),
          ...(key.path ? { ssh_public_key_path: key.path } : {}),
        };
      });
    });

  vm.command("wait <vm>")
    .description("wait for a VM to become SSH-ready")
    .option("--timeout <seconds>", "maximum wait", "300")
    .action(
      async (idOrName: string, opts: { timeout: string }, command: Command) => {
        await withContext(command, "vm wait", async (ctx) => {
          return await waitForState(
            (vm) => getVmForContext(ctx, vm),
            idOrName,
            new Set(["ready"]),
            Number(opts.timeout) * 1000,
          );
        });
      },
    );

  vm.command("ttl <vm>")
    .description("show, set, extend, or clear a VM deletion deadline")
    .option("--set <duration>", "set a deadline from now, e.g. 8h")
    .option("--extend <duration>", "extend the current deadline, e.g. 2h")
    .option("--clear", "remove the optional deletion deadline")
    .action(async (idOrName: string, opts: any, command: Command) => {
      await withContext(command, "vm ttl", async (ctx) => {
        const selected = [
          opts.set != null,
          opts.extend != null,
          opts.clear,
        ].filter(Boolean).length;
        if (selected === 0) {
          const current = await getVmForContext(ctx, idOrName);
          return {
            id: current.id,
            name: current.name,
            expires_at: current.expires_at ?? null,
          };
        }
        if (selected !== 1) {
          throw new Error("specify exactly one of --set, --extend, or --clear");
        }
        requireAccountAuth(ctx, "changing a VM deletion deadline");
        return await ctx.hub.compute.setVmTtl({
          id_or_name: idOrName,
          ...(opts.extend != null
            ? { extend_minutes: parseTtlMinutes(opts.extend) }
            : {
                ttl_minutes:
                  opts.set != null ? parseTtlMinutes(opts.set) : null,
              }),
          idempotency_key: randomUUID(),
        });
      });
    });

  vm.command("funding <vm>")
    .description(
      "show authorized funding context, prices and deadlines; --set changes only a legacy lane",
    )
    .option("--set <mode>", "site-funded, account-postpaid, or account-prepaid")
    .action(
      async (idOrName: string, opts: { set?: string }, command: Command) => {
        await withContext(command, "vm funding", async (ctx) => {
          const current = await getVmForContext(ctx, idOrName);
          if (!opts.set) {
            return {
              id: current.id,
              name: current.name,
              funding_mode: current.funding_mode,
              owner_account_id: current.owner_account_id,
              funding_status: current.funding_status ?? null,
              state: current.state,
              stop_at: current.stop_at ?? null,
              stop_after_minutes: current.stop_after_minutes,
              expires_at: current.expires_at ?? null,
              home_volume_id: current.home_volume_id ?? null,
              effective_pricing_model: current.effective_pricing_model,
              spot_hourly_price: current.spot_hourly_price,
              on_demand_hourly_price: current.on_demand_hourly_price,
              os_license_hourly_price: current.os_license_hourly_price,
              updated_at: current.updated_at,
            };
          }
          requireAccountAuth(ctx, "changing a VM funding lane");
          return await ctx.hub.compute.setVmFundingMode({
            id_or_name: idOrName,
            funding_mode: opts.set,
            idempotency_key: randomUUID(),
          });
        });
      },
    );

  vm.command("machine <vm> [machine_type]")
    .description("show or change the machine type of a stopped VM")
    .option(
      "--region <region>",
      "move to this region (only a VM whose /home is in cloud storage)",
    )
    .option(
      "--provider <provider>",
      "move to this provider, e.g. runpod, hyperstack or nebius (only a VM whose /home is in cloud storage; give the new provider's machine type and region)",
    )
    .option(
      "--platform <platform>",
      "the provider platform of the machine type, for a Nebius preset offered on several (only a VM whose /home is in cloud storage)",
    )
    .action(
      async (
        idOrName: string,
        machineType: string | undefined,
        opts: { region?: string; provider?: string; platform?: string },
        command: Command,
      ) => {
        await withContext(command, "vm machine", async (ctx) => {
          const current = await getVmForContext(ctx, idOrName);
          if (!machineType) {
            if (opts.region || opts.provider || opts.platform) {
              throw new Error(
                "give the machine type to change to with --region, --provider or --platform",
              );
            }
            return {
              id: current.id,
              name: current.name,
              state: current.state,
              machine_type: current.machine_type,
            };
          }
          requireAccountAuth(ctx, "changing a VM machine type");
          return await ctx.hub.compute.setVmMachineType({
            id_or_name: idOrName,
            machine_type: machineType,
            ...(opts.region ? { region: opts.region } : {}),
            ...(opts.provider
              ? { provider: opts.provider as ManagedComputeProviderId }
              : {}),
            ...(opts.platform ? { provider_platform: opts.platform } : {}),
            idempotency_key: randomUUID(),
          });
        });
      },
    );

  for (const action of ["start", "stop"] as const) {
    vm.command(`${action} <vm>`)
      .description(`${action} an owned compute VM inside its existing lease`)
      .option(
        "--wait",
        `wait for ${action === "start" ? "ready" : "stopped"}`,
        false,
      )
      .option("--long", "show the full durable VM record", false)
      .option(
        "--stop-after <duration>",
        "start with this stop duration, e.g. 6h; otherwise reuse saved choice",
      )
      .option(
        "--no-scheduled-stop",
        "start without a scheduled stop (owner approval required)",
      )
      .option(
        "--boot-disk-gb <gb>",
        "start with a boot disk of this size (only a cloud /home VM that gets a new boot disk at every start, e.g. on Nebius)",
      )
      .option(
        "--discard-unsaved",
        "vm stop only: stop a cloud /home VM whose stop waits for its owner (its final save of /home keeps failing) WITHOUT saving; changes to /home since the last save are lost (owner only, fresh auth required)",
        false,
      )
      .action(
        async (
          idOrName: string,
          opts: {
            wait?: boolean;
            long?: boolean;
            stopAfter?: string;
            scheduledStop?: boolean;
            bootDiskGb?: string;
            discardUnsaved?: boolean;
          },
          command: Command,
        ) => {
          const idempotencyKey = randomUUID();
          let requestAnnounced = false;
          await withContext(command, `vm ${action}`, async (ctx) => {
            if (
              action === "stop" &&
              (opts.stopAfter !== undefined || opts.scheduledStop === false)
            ) {
              throw new Error(
                "scheduled stop options apply only to vm create or vm start",
              );
            }
            if (action === "stop" && opts.bootDiskGb !== undefined) {
              throw new Error("--boot-disk-gb applies only to vm start");
            }
            const bootDiskGb = parseBootDiskGb(opts.bootDiskGb);
            if (action === "start" && opts.discardUnsaved) {
              throw new Error("--discard-unsaved applies only to vm stop");
            }
            if (opts.discardUnsaved) requireDiscardUnsavedSession(ctx);
            requireAccountAuth(ctx, `vm ${action}`);
            if (!requestAnnounced) {
              progress(
                `[vm ${action}] Requesting ${action} for '${idOrName}'...`,
              );
              requestAnnounced = true;
            }
            const result = opts.discardUnsaved
              ? await ctx.hub.compute.stopVmDiscardUnsaved({
                  id_or_name: idOrName,
                  idempotency_key: idempotencyKey,
                })
              : await ctx.hub.compute[`${action}Vm`]({
                  id_or_name: idOrName,
                  idempotency_key: idempotencyKey,
                  ...(action === "start" ? scheduledStopOptions(opts) : {}),
                  ...(action === "start" && bootDiskGb !== undefined
                    ? { boot_disk_gb: bootDiskGb }
                    : {}),
                });
            if (!opts.wait) {
              return opts.long ? result : vmLifecycleSummary(result);
            }
            progress(
              `[vm ${action}] Request accepted; waiting for '${result.name ?? idOrName}' to become ${action === "start" ? "SSH-ready" : "stopped"}...`,
            );
            const final = await waitForState(
              (vm) => getVmForContext(ctx, vm),
              result.id,
              new Set([action === "start" ? "ready" : "stopped"]),
              5 * 60_000,
            );
            return opts.long ? final : vmLifecycleSummary(final);
          });
        },
      );
  }

  vm.command("save <vm>")
    .description(
      "save a running cloud /home VM's /home to cloud storage now (it is also saved every 15 minutes and before every stop); refused within 60 s of the last save attempt",
    )
    .option("--wait", "wait until a save covering this request finishes", false)
    .option("--timeout <minutes>", "how long --wait waits", "60")
    .action(
      async (
        idOrName: string,
        opts: { wait?: boolean; timeout?: string },
        command: Command,
      ) => {
        const idempotencyKey = randomUUID();
        await withContext(command, "vm save", async (ctx) => {
          const timeoutMinutes = Number(opts.timeout ?? "60");
          if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
            throw new Error("--timeout must be a positive number of minutes");
          }
          requireAccountAuth(ctx, "vm save");
          // the hub's refusals (e.g. its cooldown) as plain messages
          const save = async () => {
            try {
              return await ctx.hub.compute.saveCloudHome({
                id_or_name: idOrName,
                idempotency_key: idempotencyKey,
              });
            } catch (err) {
              throw cloudHomeSaveError(err);
            }
          };
          if (!opts.wait) return cloudHomeSaveSummary(await save());
          const final = await saveCloudHomeAndWait({
            getVm: (vm) => getVmForContext(ctx, vm),
            save,
            idOrName,
            timeoutMs: timeoutMinutes * 60_000,
            onSaving: (name) =>
              progress(
                `[vm save] Saving /home of '${name}'; waiting for the save to be recorded...`,
              ),
          });
          return cloudHomeSaveSummary(final);
        });
      },
    );

  vm.command("delete <vm>")
    .description(
      "delete a VM lease and its persistent root disk. A VM with a cloud drive (/home) needs --delete-home --confirm <name|id>: deleting the VM deletes the drive, permanently (to keep /home, stop the VM instead)",
    )
    .option("--wait", "wait for provider deletion", false)
    .option(
      "--delete-home",
      "delete the VM's cloud /home (permanent): access ends now, the stored bytes are cleaned up afterward; needs --confirm",
      false,
    )
    .option(
      "--keep-home",
      "removed: a cloud drive can't be kept when its VM is deleted (refused with an explanation; stop the VM instead)",
      false,
    )
    .option(
      "--confirm <name|id>",
      "with --delete-home: repeat the VM's name or id",
    )
    .action(
      async (
        idOrName: string,
        opts: {
          wait?: boolean;
          deleteHome?: boolean;
          keepHome?: boolean;
          confirm?: string;
        },
        command: Command,
      ) => {
        const idempotencyKey = randomUUID();
        await withContext(command, "vm delete", async (ctx) => {
          requireAccountAuth(ctx, "vm delete");
          const cloudHome = vmDeleteCloudHomeChoice(
            await getVmForContext(ctx, idOrName),
            opts,
          );
          const result = await ctx.hub.compute.deleteVm({
            id_or_name: idOrName,
            idempotency_key: idempotencyKey,
            ...(cloudHome ? { cloud_home: cloudHome } : {}),
          });
          if (!opts.wait) return result;
          return await waitForState(
            (vm) => getVmForContext(ctx, vm),
            result.id,
            new Set(["deleted"]),
            5 * 60_000,
          );
        });
      },
    );

  vm.command("ssh <vm> [remote_command...]")
    .description(
      "connect directly to a compute VM, or run a remote command after the VM name",
    )
    .option("--identity <path>", "SSH private key")
    .option("--ssh-public-key <path>", "public key matching the SSH identity")
    .option("--print", "print the SSH command instead of running it", false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(
      async (
        idOrName: string,
        remoteCommand: string[],
        opts: { identity?: string; sshPublicKey?: string; print?: boolean },
        command: Command,
      ) => {
        await withContext(command, "vm ssh", async (ctx) => {
          const row = await authorizeSsh(ctx, idOrName, opts);
          const args = sshArgs(row, opts, remoteCommand);
          const rendered = `ssh ${args.map((arg) => JSON.stringify(arg)).join(" ")}`;
          if (opts.print || ctx.globals.json || ctx.globals.output === "json") {
            return { id: row.id, name: row.name, command: rendered };
          }
          runSsh(args);
          // SSH owns stdout/stderr. Returning data here would add a CLI result
          // table after the interactive session or remote command completes.
          return undefined;
        });
      },
    );

  vm.command("rdp <vm>")
    .description(
      "rotate a Windows login password and print a private RDP-over-SSH tunnel",
    )
    .option("--identity <path>", "SSH private key")
    .option("--ssh-public-key <path>", "public key matching the SSH identity")
    .option("--local-port <port>", "localhost port for the tunnel", "13389")
    .option("--tunnel", "run the SSH tunnel in the foreground", false)
    .action(async (idOrName: string, opts: any, command: Command) => {
      await withContext(command, "vm rdp", async (ctx) => {
        requireAccountAuth(ctx, "vm rdp");
        const row = await authorizeSsh(ctx, idOrName, opts);
        if ((row.operating_system ?? "linux") !== "windows") {
          throw new Error(`compute VM '${row.name}' is not a Windows VM`);
        }
        const localPort = Number(opts.localPort);
        if (
          !Number.isInteger(localPort) ||
          localPort < 1024 ||
          localPort > 65535
        ) {
          throw new Error("--local-port must be an integer from 1024 to 65535");
        }
        const prepared = await ctx.hub.compute.prepareWindowsRdp({
          id_or_name: row.id,
        });
        const tunnelArgs = sshArgs(row, opts);
        tunnelArgs.unshift(
          "-N",
          "-o",
          "ExitOnForwardFailure=yes",
          "-L",
          `${localPort}:127.0.0.1:${prepared.remote_port}`,
        );
        const tunnelCommand = `ssh ${tunnelArgs
          .map((arg) => JSON.stringify(arg))
          .join(" ")}`;
        const result = {
          id: row.id,
          name: row.name,
          rdp_address: `127.0.0.1:${localPort}`,
          username: prepared.windows_user,
          password: prepared.windows_password,
          tunnel_command: tunnelCommand,
          note: "TCP 3389 is not public. Keep the SSH tunnel open while using RDP.",
        };
        if (!opts.tunnel) return result;
        process.stderr.write(
          `[vm rdp] Connect your RDP client to ${result.rdp_address}\n` +
            `[vm rdp] Username: ${result.username}\n` +
            `[vm rdp] One-time displayed password: ${result.password}\n` +
            "[vm rdp] Starting the private SSH tunnel; press Ctrl-C to stop it.\n",
        );
        runSsh(tunnelArgs);
        return undefined;
      });
    });

  vm.command("rsync <rsync_args...>")
    .description(
      "copy files with rsync; exactly one endpoint must be vm-name:/path",
    )
    .option("--identity <path>", "SSH private key")
    .option("--ssh-public-key <path>", "public key matching the SSH identity")
    .option("--print", "print the rsync command instead of running it", false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(
      async (
        rsyncArgs: string[],
        opts: { identity?: string; sshPublicKey?: string; print?: boolean },
        command: Command,
      ) => {
        await withContext(command, "vm rsync", async (ctx) => {
          const endpoint = resolveVmRsyncEndpoint(rsyncArgs);
          const row = await authorizeSsh(ctx, endpoint.vm, opts);
          const args = vmRsyncArgs(row, rsyncArgs, opts);
          const rendered = `rsync ${args.map(shellQuote).join(" ")}`;
          if (opts.print || ctx.globals.json || ctx.globals.output === "json") {
            return { id: row.id, name: row.name, command: rendered };
          }
          runRsync(args);
          return undefined;
        });
      },
    );

  const volume = vm
    .command("volume")
    .description("manage persistent account-owned home volumes");

  volume
    .command("list")
    .description("list persistent compute volumes")
    .option("--include-deleted", "include deleted volume records", false)
    .option(
      "--all",
      "list all volumes owned by the authenticated account",
      false,
    )
    .option("--long", "show full durable volume records", false)
    .action(async (opts: any, command: Command) => {
      await withContext(command, "vm volume list", async (ctx) => {
        const ambientProjectId = resolveProjectId();
        const authProjectId = projectScopedAuthId(ctx);
        if (opts.all) requireAccountAuth(ctx, "vm volume list --all");
        const rows = authProjectId
          ? await ctx.hub.compute.listProjectVolumes({
              include_deleted: opts.includeDeleted === true,
            })
          : await ctx.hub.compute.listVolumes({
              project_id: opts.all ? undefined : ambientProjectId,
              include_deleted: opts.includeDeleted === true,
            });
        return opts.long ? rows : volumeListSummary(rows);
      });
    });

  volume
    .command("get <volume>")
    .description("inspect a persistent compute volume")
    .action(async (idOrName: string, command: Command) => {
      await withContext(command, "vm volume get", async (ctx) => {
        return await getVolumeForContext(ctx, idOrName);
      });
    });

  volume
    .command("create <name>")
    .description("create a persistent /home/user volume")
    .option("--project <project_id>", "legacy project association")
    .option(
      "--provider <provider>",
      "gcp, nebius, hyperstack or runpod (default: the first provider this site has turned on)",
    )
    .option(
      "--region <region>",
      "provider region (default us-central1 for GCP; required otherwise)",
    )
    .option("--zone <zone>", "provider zone")
    .option("--size-gb <gb>", "volume size", "50")
    .option(
      "--funding-payer <uuid>",
      "course storage payer (requires pool and grant)",
    )
    .option(
      "--funding-pool <uuid>",
      "course storage pool (requires payer and grant)",
    )
    .option(
      "--funding-grant <uuid>",
      "course storage grant (requires payer and pool)",
    )
    .option(
      "--accept-course-retention",
      "accept independent billable storage, funding/deletion deadlines, bounded cleanup grace and no automatic backup or personal fallback",
      false,
    )
    .option(
      "--funding-mode <mode>",
      "site-funded, account-postpaid, or account-prepaid",
    )
    .option("--wait", "wait until the volume is ready", false)
    .action(async (name: string, opts: any, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm volume create", async (ctx) => {
        requireAccountAuth(ctx, "vm volume create");
        opts.provider = await resolveCliProvider(ctx, opts.provider);
        opts.region = await resolveCliRegion(ctx, opts.provider, opts.region);
        const fundingSource = courseFundingSource(opts);
        if (fundingSource) {
          if (!opts.acceptCourseRetention)
            throw Error(
              "Course-funded storage requires --accept-course-retention. The volume keeps its own payer and deletion deadline after its VM stops or is deleted.",
            );
          requireSponsoredHomeVolumes(await ctx.hub.compute.getCatalog({}));
        } else if (opts.acceptCourseRetention) {
          throw Error(
            "--accept-course-retention requires the course funding payer, pool, and grant",
          );
        }
        const created = await ctx.hub.compute.createVolume({
          project_id: opts.project,
          name,
          provider: opts.provider,
          region: opts.region,
          zone: opts.zone,
          size_gb: Number(opts.sizeGb),
          funding_mode: opts.fundingMode,
          ...(fundingSource
            ? { funding_source: fundingSource, accept_course_retention: true }
            : {}),
          idempotency_key: idempotencyKey,
        });
        if (!opts.wait) return created;
        return await waitForVolumeState(
          (volume) => getVolumeForContext(ctx, volume),
          created.id,
          new Set(["ready"]),
          5 * 60_000,
        );
      });
    });

  volume
    .command("resize <volume>")
    .description(
      "grow a persistent compute volume (not every provider can: Hyperstack volumes can't be enlarged)",
    )
    .requiredOption("--size-gb <gb>", "new grow-only volume size")
    .option(
      "--expected-funding-version <version>",
      "reviewed course volume funding version; payer is unchanged",
    )
    .option(
      "--funding-mode <mode>",
      "site-funded, account-postpaid, or account-prepaid",
    )
    .option("--wait", "wait until provider resize completes", false)
    .action(async (idOrName: string, opts: any, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm volume resize", async (ctx) => {
        requireAccountAuth(ctx, "vm volume resize");
        const current = await getVolumeForContext(ctx, idOrName);
        if (current.funding_source || current.funding_status) {
          requireSponsoredHomeVolumes(await ctx.hub.compute.getCatalog({}));
          if (opts.fundingMode)
            throw Error(
              "A course volume keeps its independent funding lane and payer.",
            );
          if (
            requireVolumeFundingVersion(current.funding_status) !==
            opts.expectedFundingVersion
          )
            throw Error(
              "Review vm volume funding, then pass its current --expected-funding-version.",
            );
        }
        const resized = await ctx.hub.compute.resizeVolume({
          id_or_name: idOrName,
          size_gb: Number(opts.sizeGb),
          funding_mode: opts.fundingMode,
          expected_funding_version: opts.expectedFundingVersion,
          idempotency_key: idempotencyKey,
        });
        if (!opts.wait) return resized;
        return await waitForVolumeState(
          (volume) => getVolumeForContext(ctx, volume),
          resized.id,
          new Set(["ready"]),
          5 * 60_000,
        );
      });
    });

  volume
    .command("funding <volume>")
    .description("show or change a persistent home volume funding lane")
    .option("--set <mode>", "site-funded, account-postpaid, or account-prepaid")
    .option(
      "--version-only",
      "print only a current usable course funding version",
      false,
    )
    .action(
      async (
        idOrName: string,
        opts: { set?: string; versionOnly?: boolean },
        command: Command,
      ) => {
        const idempotencyKey = randomUUID();
        await withContext(command, "vm volume funding", async (ctx) => {
          if (opts.set && opts.versionOnly)
            throw Error("--set and --version-only cannot be combined");
          const current = await getVolumeForContext(ctx, idOrName);
          if (opts.versionOnly)
            return requireVolumeFundingVersion(current.funding_status);
          if (!opts.set) {
            return {
              id: current.id,
              name: current.name,
              funding_mode: current.funding_mode,
              owner_account_id: current.owner_account_id,
              funding_source:
                current.funding_source ?? current.funding_status?.source,
              funding_status: current.funding_status,
            };
          }
          requireAccountAuth(ctx, "changing a home volume funding lane");
          if (current.funding_source || current.funding_status)
            throw Error(
              "Course volume payer changes require a separate approved handoff; --set cannot change its funding.",
            );
          return await ctx.hub.compute.setVolumeFundingMode({
            id_or_name: idOrName,
            funding_mode: opts.set,
            idempotency_key: idempotencyKey,
          });
        });
      },
    );

  const cloudVolume = volume
    .command("cloud")
    .description(
      "cloud /home volumes kept from deleted VMs (and ones being deleted)",
    );

  cloudVolume
    .command("list")
    .description(
      "list your cloud /home volumes without a live VM: kept, or being deleted",
    )
    .action(async (_opts: unknown, command: Command) => {
      await withContext(command, "vm volume cloud list", async (ctx) => {
        requireAccountAuth(ctx, "vm volume cloud list");
        return cloudVolumeListSummary(
          await listAllCloudVolumes(ctx.hub.compute),
        );
      });
    });

  cloudVolume
    .command("renew <id>")
    .description(
      "legacy: kept cloud /home volumes no longer expire (they stay until you delete them); this clears an expiry set before that changed",
    )
    .action(async (id: string, _opts: unknown, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm volume cloud renew", async (ctx) => {
        requireAccountAuth(ctx, "vm volume cloud renew");
        const volume = await findCloudVolume(ctx.hub.compute, id);
        if (volume.state !== "kept") {
          throw Error(
            "this cloud volume is being deleted: it can't be renewed",
          );
        }
        return await cloudVolumeOutcome(
          ctx.hub.compute,
          volume.id,
          await ctx.hub.compute.renewCloudVolume({
            id: volume.id,
            idempotency_key: idempotencyKey,
          }),
        );
      });
    });

  cloudVolume
    .command("delete <id>")
    .description(
      "delete a kept cloud /home volume (permanent): access ends now, the stored bytes are cleaned up afterward",
    )
    .requiredOption("--confirm <id>", "repeat the volume id")
    .action(async (id: string, opts: { confirm: string }, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm volume cloud delete", async (ctx) => {
        requireAccountAuth(ctx, "vm volume cloud delete");
        if (`${opts.confirm ?? ""}`.trim() !== `${id}`.trim()) {
          throw Error("--confirm must repeat the volume id exactly");
        }
        const volume = await findCloudVolume(ctx.hub.compute, id);
        return await cloudVolumeOutcome(
          ctx.hub.compute,
          volume.id,
          await ctx.hub.compute.deleteCloudVolume({
            id: volume.id,
            idempotency_key: idempotencyKey,
          }),
        );
      });
    });

  volume
    .command("delete <volume>")
    .description("permanently delete a detached persistent volume")
    .requiredOption("--confirm <name>", "type the exact volume name")
    .option("--wait", "wait for provider deletion", false)
    .action(async (idOrName: string, opts: any, command: Command) => {
      const idempotencyKey = randomUUID();
      await withContext(command, "vm volume delete", async (ctx) => {
        requireAccountAuth(ctx, "vm volume delete");
        const deleted = await ctx.hub.compute.deleteVolume({
          id_or_name: idOrName,
          confirm_name: opts.confirm,
          idempotency_key: idempotencyKey,
        });
        if (!opts.wait) return deleted;
        return await waitForVolumeState(
          (volume) => getVolumeForContext(ctx, volume),
          deleted.id,
          new Set(["deleted"]),
          5 * 60_000,
        );
      });
    });

  const sshConfig = vm
    .command("ssh-config")
    .description("manage local OpenSSH config entries for compute VMs");

  sshConfig
    .command("add <vm>")
    .description("add or update a managed ~/.ssh/config entry")
    .option("--alias <alias>", "SSH Host alias (defaults to the VM name)")
    .option("--identity <path>", "SSH private key")
    .option("--ssh-public-key <path>", "public key matching the SSH identity")
    .option("--config <path>", "SSH config path (default: ~/.ssh/config)")
    .action(async (idOrName: string, opts: any, command: Command) => {
      await withContext(command, "vm ssh-config add", async (ctx) => {
        const row = await authorizeSsh(ctx, idOrName, opts);
        if (!row.public_ip || row.state !== "ready") {
          throw new Error(
            `compute VM '${row.name}' is not SSH-ready (state=${row.state})`,
          );
        }
        const alias = normalizeSshConfigAlias(opts.alias ?? row.name);
        const configPath = sshConfigPath(opts.config);
        const identity = defaultIdentityPath(opts.identity);
        const existing = existsSync(configPath)
          ? readFileSync(configPath, "utf8")
          : "";
        const stripped = removeVmSshConfigBlock(
          existing,
          alias,
        ).content.trimEnd();
        const block = buildVmSshConfigBlock({
          alias,
          hostname: row.public_hostname || row.public_ip,
          username: row.ssh_user || "user",
          identity,
          port: vmSshPort(row),
        });
        mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
        writeFileSync(
          configPath,
          stripped ? `${stripped}\n\n${block}` : block,
          {
            encoding: "utf8",
            mode: 0o600,
          },
        );
        return {
          id: row.id,
          name: row.name,
          alias,
          config_path: configPath,
          identity: identity ?? null,
          command: `ssh ${alias}`,
        };
      });
    });

  sshConfig
    .command("remove <alias>")
    .description("remove a managed compute VM entry from ~/.ssh/config")
    .option("--config <path>", "SSH config path (default: ~/.ssh/config)")
    .action(async (aliasValue: string, opts: any, command: Command) => {
      await withContext(command, "vm ssh-config remove", async () => {
        const alias = normalizeSshConfigAlias(aliasValue);
        const configPath = sshConfigPath(opts.config);
        if (!existsSync(configPath)) {
          return { alias, config_path: configPath, removed: false };
        }
        const stripped = removeVmSshConfigBlock(
          readFileSync(configPath, "utf8"),
          alias,
        );
        if (stripped.removed) {
          writeFileSync(configPath, `${stripped.content.trimEnd()}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
        }
        return { alias, config_path: configPath, removed: stripped.removed };
      });
    });

  return vm;
}

/** A volume name (lowercase letters, digits, hyphens; at most 32) for the
 * /home of a VM named vmName. */
/** The region to use: --region, else GCP's long-standing default for a
 * zoned provider; any other provider must be told, so the CLI never quietly
 * targets a region the provider doesn't have. */
/** --machine, or a default that belongs to the provider: e2-standard-2 on
 * GCP, else the site's default machine when the provider is the site's
 * default one. Otherwise --machine is required, before anything is created. */
export async function resolveCliMachine(
  ctx: { hub: { compute: { getCatalog: (opts: any) => Promise<any> } } },
  provider: string,
  machine: string | undefined,
): Promise<string> {
  if (machine) return machine;
  if (provider === "gcp") return "e2-standard-2";
  const catalog = await ctx.hub.compute.getCatalog({});
  const defaults = catalog?.defaults;
  if (defaults?.provider === provider && defaults?.machine_type) {
    return `${defaults.machine_type}`;
  }
  throw Error(`--machine is required for ${provider}`);
}

/** --provider, or the site's default: the first provider it has turned on. */
export async function resolveCliProvider(
  ctx: { hub: { compute: { getCatalog: (opts: any) => Promise<any> } } },
  provider: string | undefined,
): Promise<string> {
  if (provider) return provider;
  const catalog = await ctx.hub.compute.getCatalog({});
  const chosen = catalog?.defaults?.provider ?? catalog?.providers?.[0];
  if (!chosen) throw Error("no VM provider is turned on on this site");
  return `${chosen}`;
}

export async function resolveCliRegion(
  ctx: { hub: { compute: { getCatalog: (opts: any) => Promise<any> } } },
  provider: string,
  region: string | undefined,
): Promise<string> {
  if (region) return region;
  const capabilities = findManagedComputeProviderCapabilities(provider);
  if (!capabilities || capabilities.supportsZones) return "us-central1";
  const catalog = await ctx.hub.compute.getCatalog({});
  const regions: string[] = (
    catalog?.provider_catalogs?.[provider]?.entries?.find(
      (entry: any) => entry?.kind === "regions",
    )?.payload ?? []
  )
    .map((entry: any) => `${entry?.name ?? ""}`)
    .filter(Boolean);
  throw Error(
    `--region is required for ${capabilities.label}${
      regions.length ? `; available: ${regions.join(", ")}` : ""
    }`,
  );
}

export function homeVolumeNameFor(vmName: string): string {
  const base = `${vmName}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 26)
    .replace(/-+$/, "");
  return `${base || "vm"}-home`;
}
