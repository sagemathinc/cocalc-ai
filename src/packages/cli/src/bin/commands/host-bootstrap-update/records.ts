/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Operator-private run records. Every read and write of a run is one JSON file,
// created exclusively (never overwritten) and made read-only. At the end, a
// manifest and SHA256SUMS (covering every file except SHA256SUMS itself) are
// written and verified. Records contain host ids and the account id from API
// metadata: keep the directory private and never commit it.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RECORD_SCHEMA_VERSION = 1;
export const TOOL_NAME = "host bootstrap-update";
const SUMS = "SHA256SUMS";
const MANIFEST = "manifest.json";
const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// True if dir or any parent contains a .git entry (a worktree or a clone).
export function insideGitWorktree(dir: string): boolean {
  let current = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export class RecordDir {
  readonly dir: string;
  private readonly names = new Set<string>();

  private constructor(dir: string) {
    this.dir = dir;
  }

  static create(dir: string): RecordDir {
    const target = path.resolve(dir);
    let exists = true;
    try {
      fs.lstatSync(target);
    } catch {
      exists = false;
    }
    if (exists) {
      throw new Error(
        `--record-dir ${target} already exists (or is a symlink); it must be a new directory`,
      );
    }
    if (insideGitWorktree(path.dirname(target))) {
      throw new Error(
        `--record-dir ${target} is inside a git worktree; records are operator-private and must not be committed`,
      );
    }
    fs.mkdirSync(target, { mode: 0o700 });
    fs.chmodSync(target, 0o700);
    return new RecordDir(target);
  }

  write(name: string, data: unknown): string {
    if (!NAME_RE.test(name) || name === MANIFEST.replace(/\.json$/, "")) {
      throw new Error(`invalid record name '${name}'`);
    }
    const file = `${name}.json`;
    if (this.names.has(file)) {
      throw new Error(`record '${file}' was already written`);
    }
    const full = path.join(this.dir, file);
    fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, {
      flag: "wx",
      mode: 0o444,
    });
    fs.chmodSync(full, 0o444);
    this.names.add(file);
    return full;
  }

  // Write the manifest and SHA256SUMS, then verify the directory.
  finalize(manifest: Record<string, unknown>): VerifyResult {
    const full = path.join(this.dir, MANIFEST);
    fs.writeFileSync(
      full,
      `${JSON.stringify(
        {
          schema_version: RECORD_SCHEMA_VERSION,
          tool: TOOL_NAME,
          ...manifest,
        },
        null,
        2,
      )}\n`,
      { flag: "wx", mode: 0o444 },
    );
    fs.chmodSync(full, 0o444);
    const files = fs
      .readdirSync(this.dir)
      .filter((name) => name !== SUMS)
      .sort();
    const lines = files.map(
      (name) =>
        `${sha256(fs.readFileSync(path.join(this.dir, name)))}  ${name}\n`,
    );
    const sums = path.join(this.dir, SUMS);
    fs.writeFileSync(sums, lines.join(""), { flag: "wx", mode: 0o444 });
    fs.chmodSync(sums, 0o444);
    return verifyRecordDir(this.dir);
  }
}

export interface VerifyResult {
  ok: boolean;
  problems: string[];
  manifest?: any;
}

// Verify a finished record directory: SHA256SUMS lists every other file with the
// right hash, every file is a regular 0444 file, and the manifest schema is
// known.
export function verifyRecordDir(dir: string): VerifyResult {
  const problems: string[] = [];
  let sumsText: string;
  try {
    sumsText = fs.readFileSync(path.join(dir, SUMS), "utf8");
  } catch {
    return { ok: false, problems: [`${SUMS} missing`] };
  }
  const listed = new Map<string, string>();
  for (const line of sumsText.split("\n")) {
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{64}) {2}(.+)$/);
    if (!match || match[2].includes("/") || listed.has(match[2])) {
      problems.push(`bad ${SUMS} line: ${line.slice(0, 80)}`);
      continue;
    }
    listed.set(match[2], match[1]);
  }
  const files = fs.readdirSync(dir);
  for (const name of files) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) {
      problems.push(`${name} is not a regular file`);
      continue;
    }
    if ((stat.mode & 0o777) !== 0o444) {
      problems.push(`${name} mode is ${(stat.mode & 0o777).toString(8)}`);
    }
    if (name === SUMS) continue;
    const want = listed.get(name);
    if (!want) {
      problems.push(`${name} is not listed in ${SUMS}`);
    } else if (sha256(fs.readFileSync(full)) !== want) {
      problems.push(`${name} does not match ${SUMS}`);
    }
  }
  for (const name of listed.keys()) {
    if (!files.includes(name)) problems.push(`${name} is listed but missing`);
  }
  let manifest: any;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
    if (
      manifest?.schema_version !== RECORD_SCHEMA_VERSION ||
      manifest?.tool !== TOOL_NAME
    ) {
      problems.push("unknown manifest schema");
    }
  } catch {
    problems.push(`${MANIFEST} missing or not JSON`);
  }
  return { ok: problems.length === 0, problems, manifest };
}
