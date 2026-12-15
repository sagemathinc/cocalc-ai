/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Copying files between a project and one of its managed VMs: rsync runs in
// the project, over the project's SSH alias for the VM (the same one remote
// Jupyter kernels use). Nothing is ever copied automatically: data can be
// large, and moving it can cost money (egress) and time.

import { webapp_client } from "@cocalc/frontend/webapp-client";

export type VmCopyDirection = "to-vm" | "from-vm";

/** An SSH alias from the project's config: no options, no spaces. */
export function assertSafeAlias(alias: string): string {
  if (!alias || alias.startsWith("-") || /[\s\x00-\x1f:/]/.test(alias)) {
    throw Error("invalid VM alias");
  }
  return alias;
}

/** A path for rsync's argument list: never an option, no control chars. */
export function assertSafePath(path: string): string {
  if (!path || /[\x00-\x1f]/.test(path)) throw Error("invalid path");
  return path.startsWith("-") ? `./${path}` : path;
}

/** A remote directory relative to the VM user's home ("" is the home). */
export function remoteDirectory(dir: string): string {
  const d = dir.trim().replace(/^~\/?/, "");
  if (/[\x00-\x1f]/.test(d)) throw Error("invalid path");
  if (!d) return "";
  return d.endsWith("/") ? d : `${d}/`;
}

/** The rsync arguments for a copy (run in the project, from its home).
 * -s (protect args): paths reach the remote side verbatim, without its
 * shell, so spaces and quotes in names are safe. */
export function vmCopyRsyncArgs(opts: {
  direction: VmCopyDirection;
  alias: string;
  /** to-vm: project paths; from-vm: paths on the VM, relative to its home */
  sources: string[];
  /** to-vm: directory on the VM; from-vm: directory in the project */
  destination: string;
}): string[] {
  const alias = assertSafeAlias(opts.alias);
  if (!opts.sources.length) throw Error("nothing to copy");
  const base = [
    "-a",
    "-s",
    "--partial",
    "--info=progress2",
    "--no-inc-recursive",
    "-e",
    "ssh -o BatchMode=yes -o ConnectTimeout=15",
    "--",
  ];
  if (opts.direction === "to-vm") {
    return [
      ...base,
      ...opts.sources.map(assertSafePath),
      `${alias}:${remoteDirectory(opts.destination)}`,
    ];
  }
  const destination = opts.destination.trim() || ".";
  return [
    ...base,
    ...opts.sources.map((p) => `${alias}:${assertSafePath(p.trim())}`),
    `${assertSafePath(destination).replace(/\/?$/, "/")}`,
  ];
}

export interface RsyncProgress {
  bytes: number;
  percent: number;
  rate?: string;
  eta?: string;
}

/** The last progress record in rsync --info=progress2 output, e.g.
 * "  1,234,567  45%   10.52MB/s    0:00:03 (xfr#2, to-chk=0/3)". */
export function parseRsyncProgress(text: string): RsyncProgress | undefined {
  const re =
    /([\d,]+)\s+(\d{1,3})%\s+([\d.]+[kKMGT]?B\/s)\s+(\d+:\d{2}:\d{2})/g;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m != null; m = re.exec(text)) last = m;
  if (!last) return undefined;
  return {
    bytes: Number(last[1].replace(/,/g, "")),
    percent: Math.min(100, Number(last[2])),
    rate: last[3],
    eta: last[4],
  };
}

/** Sizes from `du -sb` output ("<bytes>\t<path>" per line). */
export function parseDuBytes(stdout: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of stdout.split("\n")) {
    const m = /^(\d+)\s+(.+)$/.exec(line.trim());
    if (m) sizes.set(m[2], Number(m[1]));
  }
  return sizes;
}

/** A path quoted for a POSIX shell (the remote side of ssh). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function exec(
  project_id: string,
  command: string,
  args: string[],
  timeout = 120,
): Promise<{ stdout: string; stderr: string; exit_code: number }> {
  const result = await webapp_client.project_client.exec({
    project_id,
    command,
    args,
    timeout,
    err_on_exit: false,
  });
  return {
    stdout: `${result.stdout ?? ""}`,
    stderr: `${result.stderr ?? ""}`,
    exit_code: Number(result.exit_code ?? 0),
  };
}

/** Total bytes of project paths (relative to the project's home). */
export async function projectPathsBytes(
  project_id: string,
  paths: string[],
): Promise<number> {
  const r = await exec(project_id, "du", [
    "-sb",
    "--",
    ...paths.map(assertSafePath),
  ]);
  if (r.exit_code && !r.stdout) throw Error(r.stderr || "du failed");
  return [...parseDuBytes(r.stdout).values()].reduce((a, b) => a + b, 0);
}

function sshArgs(alias: string, script: string): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    assertSafeAlias(alias),
    script,
  ];
}

/** Total bytes of paths on the VM (relative to its user's home). */
export async function vmPathsBytes(
  project_id: string,
  alias: string,
  paths: string[],
): Promise<number> {
  const quoted = paths.map((p) => shellQuote(assertSafePath(p.trim())));
  const r = await exec(
    project_id,
    "ssh",
    sshArgs(alias, `du -sb -- ${quoted.join(" ")}`),
  );
  if (r.exit_code && !r.stdout) {
    throw Error(r.stderr.trim() || "could not read sizes on the VM");
  }
  return [...parseDuBytes(r.stdout).values()].reduce((a, b) => a + b, 0);
}

/** Free bytes where the copy lands. */
export async function freeBytes(opts: {
  project_id: string;
  direction: VmCopyDirection;
  alias: string;
  destination: string;
}): Promise<number | undefined> {
  const dir =
    opts.direction === "to-vm"
      ? remoteDirectory(opts.destination) || "."
      : opts.destination.trim() || ".";
  const df = `df -B1 --output=avail -- ${shellQuote(dir)} 2>/dev/null || df -B1 --output=avail -- .`;
  const r =
    opts.direction === "to-vm"
      ? await exec(opts.project_id, "ssh", sshArgs(opts.alias, df))
      : await exec(opts.project_id, "bash", ["-c", df]);
  const n = Number(r.stdout.trim().split("\n").pop());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Start the copy; progress and the result arrive through the callbacks.
 * Returns a function that stops listening (the copy itself runs in the
 * project until it finishes). */
export function startVmCopy(opts: {
  project_id: string;
  args: string[];
  onProgress: (progress: RsyncProgress) => void;
  onDone: (result: { ok: boolean; error?: string }) => void;
}): () => void {
  // stopped: the caller stopped listening; finished: the copy ended (a
  // late progress chunk must not move the bar back from 100%)
  let stopped = false;
  let finished = false;
  let output = "";
  let stderr = "";
  const stream = webapp_client.project_client.execStream({
    project_id: opts.project_id,
    command: "rsync",
    args: opts.args,
    // large copies take long: up to 12 hours
    timeout: 12 * 60 * 60,
    err_on_exit: false,
  } as any);
  stream.on("stdout", (data: string) => {
    if (stopped || finished) return;
    // progress2 rewrites one line with carriage returns: keep the tail
    output = (output + data).slice(-4000);
    const progress = parseRsyncProgress(output);
    if (progress) opts.onProgress(progress);
  });
  stream.on("stderr", (data: string) => {
    stderr = (stderr + data).slice(-4000);
  });
  stream.on("done", (result: any) => {
    if (stopped || finished) return;
    finished = true;
    const code = Number(result?.exit_code ?? 0);
    opts.onDone(
      code === 0
        ? { ok: true }
        : {
            ok: false,
            error: (stderr || result?.stderr || `rsync exited with ${code}`)
              .toString()
              .trim(),
          },
    );
  });
  stream.on("error", (err: any) => {
    if (stopped || finished) return;
    finished = true;
    opts.onDone({ ok: false, error: `${err?.message ?? err}` });
  });
  return () => {
    stopped = true;
  };
}
