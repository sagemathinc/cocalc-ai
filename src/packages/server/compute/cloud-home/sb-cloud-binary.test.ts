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
  SbCloudBinaryPinError,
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
        stdout_cut: false,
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

  test("without the setting no build is allowed", async () => {
    for (const value of [undefined, "", "  "]) {
      settings = { managed_vm_home_sb_cloud_sha256: value };
      const shell = recordingShell();
      await expect(expectedSbCloudSha256()).rejects.toThrow(/is empty/);
      await expect(ensureSbCloudInstalled(shell)).rejects.toBeInstanceOf(
        SbCloudBinaryPinError,
      );
      expect(shell.commands).toEqual([]);
    }
  });

  test("nor one that isn't on the hub", async () => {
    settings = { managed_vm_home_sb_cloud_sha256: sha(binary) };
    await rm(path);
    await expect(
      ensureSbCloudInstalled(recordingShell()),
    ).rejects.toBeInstanceOf(SbCloudBinaryPinError);
  });

  test("a binary that isn't pinned is refused before anything runs on the VM", async () => {
    settings = { managed_vm_home_sb_cloud_sha256: "ab".repeat(32) };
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
    await ensureSbCloudInstalled(shell);
    expect(shell.commands).toHaveLength(3);
    // its state directory, and no other
    expect(shell.commands[2]).toMatch(
      / \/var\/lib\/sb-cloud \/var\/lib\/sb-cloud\/home$/,
    );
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
