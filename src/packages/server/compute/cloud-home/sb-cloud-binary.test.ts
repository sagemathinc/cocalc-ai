/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub installs sb-cloud on a VM only if its binary's sha256 is the
// pinned one (in code, or the site setting's override).

import { createHash } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let settings: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => settings,
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => {
    throw new Error("no database in this test");
  },
}));
jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

import {
  ensureSbCloudInstalled,
  expectedSbCloudSha256,
  SB_CLOUD_SHA256,
  SbCloudBinaryPinError,
  sbCloudFailsOnEmpty,
} from "./sb-cloud-binary";
import type { VmShell } from "./vm-ssh";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function recordingShell(): VmShell & { commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    async run(command) {
      commands.push(command);
      // sb-cloud isn't installed yet: the check fails, the rest succeeds
      return {
        exit_code: command.startsWith("test ") ? 1 : 0,
        stdout: "",
        stderr: "",
      };
    },
  };
}

describe("pinning the sb-cloud binary", () => {
  let dir: string;
  let path: string;
  const binary = Buffer.from("#!/bin/sh\necho fake sb-cloud\n");
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-cloud-pin-"));
    path = join(dir, "sb-cloud");
    await writeFile(path, binary, { mode: 0o755 });
    process.env.COCALC_SB_CLOUD_BINARY = path;
    settings = {};
  });
  afterEach(async () => {
    delete process.env.COCALC_SB_CLOUD_BINARY;
    await rm(dir, { recursive: true, force: true });
  });

  test("the built-in pin is the current release's sha256", async () => {
    expect(SB_CLOUD_SHA256).toBe(
      "5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c",
    );
    expect(await expectedSbCloudSha256()).toBe(SB_CLOUD_SHA256);
  });

  test("only the build from before --fail-on-empty is run without it", () => {
    expect(
      sbCloudFailsOnEmpty(
        "5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c",
      ),
    ).toBe(false);
    expect(sbCloudFailsOnEmpty(sha(binary))).toBe(true);
  });

  test("a binary that isn't pinned is refused before anything runs on the VM", async () => {
    const shell = recordingShell();
    const err = await ensureSbCloudInstalled(shell).catch((e) => e);
    expect(err).toBeInstanceOf(SbCloudBinaryPinError);
    expect(err.message).toContain("is not the pinned one");
    expect(err.message).toContain("managed_vm_home_sb_cloud_sha256");
    expect(shell.commands).toEqual([]);
  });

  test("the site setting pins another binary (any case), which is then installed", async () => {
    settings = { managed_vm_home_sb_cloud_sha256: sha(binary).toUpperCase() };
    const shell = recordingShell();
    // (a newly pinned binary must know --fail-on-empty)
    expect(await ensureSbCloudInstalled(shell)).toEqual({ failOnEmpty: true });
    expect(shell.commands).toHaveLength(3);
    // the VM checks the same sha256 again before moving it into place
    expect(shell.commands[1]).toContain(`${sha(binary)}  $t`);
  });

  test("a setting that isn't a sha256 is an error, not ignored", async () => {
    settings = { managed_vm_home_sb_cloud_sha256: "not-a-sha" };
    const shell = recordingShell();
    await expect(ensureSbCloudInstalled(shell)).rejects.toThrow(
      /is not a sha256/,
    );
    expect(shell.commands).toEqual([]);
  });

  test("a binary replaced on disk is checked again (the cache is keyed by path, size and mtime)", async () => {
    settings = { managed_vm_home_sb_cloud_sha256: sha(binary) };
    await ensureSbCloudInstalled(recordingShell());
    const other = Buffer.from("#!/bin/sh\necho another sb-cloud!\n");
    await writeFile(path, other, { mode: 0o755 });
    const later = new Date(Date.now() + 5_000);
    await utimes(path, later, later);
    const shell = recordingShell();
    await expect(ensureSbCloudInstalled(shell)).rejects.toBeInstanceOf(
      SbCloudBinaryPinError,
    );
    expect(shell.commands).toEqual([]);
  });
});
