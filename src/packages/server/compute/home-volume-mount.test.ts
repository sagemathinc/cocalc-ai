/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Mounting /home on providers that attach the volume after the instance
// runs: the exact device the provider reports, never a guess, and a disk is
// formatted only if it has no filesystem.

const mockAttach = jest.fn();
jest.mock("./providers", () => {
  const actual = jest.requireActual("./providers");
  return {
    ...actual,
    getComputeProviderAdapter: (id: string) => ({
      ...actual.getComputeProviderAdapter(id),
      volumes: { attachToRunningVm: (...a: any[]) => mockAttach(...a) },
      getContext: async () => ({ config: {}, creds: {} }),
    }),
  };
});

import {
  assertManagedVmDevicePath,
  attachProviderComputeHomeVolume,
  managedVmHomeMountScript,
  managedVmHomeMountSshArgs,
  managedVmHomeSshHostKeysPersist,
  managedVmHomeSshKeysRestore,
} from "./provider";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEVICE = "/dev/disk/by-id/virtio-809f4224-1ec3-458c-9";
const vm = { id: "v", provider: "gcp", region: "r" } as any;
const volume = { id: "vol", name: "home" } as any;

describe("assertManagedVmDevicePath", () => {
  it.each([
    DEVICE,
    "/dev/disk/by-id/google-cocalc-vm-0123-home",
    "/dev/disk/by-id/virtio-home",
  ])("accepts %s", (path) => {
    expect(assertManagedVmDevicePath(path)).toBe(path);
  });

  it.each([
    undefined,
    "",
    "/dev/vdb",
    "/dev/disk/by-id/x; rm -rf /",
    "/dev/disk/by-id/$(reboot)",
    "/dev/disk/by-id/../../sda",
    "/dev/disk/by-id/a b",
  ])("rejects %p", (path) => {
    expect(() => assertManagedVmDevicePath(path)).toThrow(
      "invalid managed VM volume device path",
    );
  });
});

describe("managedVmHomeMountScript", () => {
  const script = managedVmHomeMountScript(DEVICE);

  it("formats only a disk without a filesystem, and mounts by UUID", () => {
    expect(script).toContain(`device=${DEVICE}`);
    const mkfs = script.indexOf("mkfs.ext4");
    const guard = script.indexOf('if ! blkid "$device"');
    expect(guard).toBeGreaterThan(-1);
    expect(mkfs).toBeGreaterThan(guard);
    expect(script.match(/mkfs/g)).toHaveLength(1);
    expect(script).toContain("UUID=$uuid /home/user ext4");
  });

  it("leaves a correctly mounted /home alone and refuses a different one", () => {
    expect(script).toMatch(/mountpoint -q \/home\/user; then[\s\S]*exit 0/);
    expect(script).toContain("/home/user is already mounted from");
  });

  it("replaces, never merges, the SSH keys in the mounted home", () => {
    expect(script).toContain(managedVmHomeSshKeysRestore());
    expect(script).not.toContain("!seen");
    expect(script).not.toMatch(
      /cat \/home\/user\/\.ssh\/authorized_keys "\$keys"/,
    );
  });

  it("keeps the server's SSH host identity on /home", () => {
    expect(script).toContain(managedVmHomeSshHostKeysPersist());
    // after the mount, which it needs
    expect(script.indexOf(managedVmHomeSshHostKeysPersist())).toBeGreaterThan(
      script.indexOf("mount /home/user"),
    );
  });

  it("runs only as base64 through sudo bash", () => {
    const encoded = Buffer.from(script).toString("base64");
    const args = managedVmHomeMountSshArgs({
      privateKeyPath: "/k",
      destination: "user@1.2.3.4",
      encoded,
    });
    expect(args.at(-1)).toBe(`echo ${encoded} | base64 -d | sudo bash`);
    expect(args).toContain("--");
    expect(() =>
      managedVmHomeMountSshArgs({
        privateKeyPath: "/k",
        destination: "user@1.2.3.4",
        encoded: "x; reboot",
      }),
    ).toThrow("must be base64");
  });
});

describe("attachProviderComputeHomeVolume", () => {
  beforeEach(() => mockAttach.mockReset());

  it("returns the device the provider reported", async () => {
    mockAttach.mockResolvedValue({ device: DEVICE });
    await expect(attachProviderComputeHomeVolume(vm, volume)).resolves.toBe(
      DEVICE,
    );
  });

  it("fails, never guesses, when the provider reports no device", async () => {
    mockAttach.mockResolvedValue({});
    await expect(attachProviderComputeHomeVolume(vm, volume)).rejects.toThrow(
      "without reporting its device path",
    );
  });

  it("refuses an unsafe device path", async () => {
    mockAttach.mockResolvedValue({ device: "/dev/disk/by-id/x;reboot" });
    await expect(attachProviderComputeHomeVolume(vm, volume)).rejects.toThrow(
      "invalid managed VM volume device path",
    );
  });
});

describe("managedVmHomeSshKeysRestore (run in a sandbox)", () => {
  // the snippet, pointed at a temporary directory and without chown
  function run(dir: string, opts: { restoreScript?: boolean }) {
    const restore = join(dir, "restore-keys");
    if (opts.restoreScript) {
      writeFileSync(
        restore,
        `#!/bin/bash\ncp ${dir}/authoritative ${dir}/home/.ssh/authorized_keys\n`,
        { mode: 0o755 },
      );
    }
    const snippet = managedVmHomeSshKeysRestore()
      .replaceAll("/usr/local/sbin/cocalc-restore-managed-ssh-keys", restore)
      .replaceAll("/home/user", `${dir}/home`)
      .replaceAll(' -o "$user_uid" -g "$user_gid"', "");
    return execFileSync("bash", ["-c", `set -euo pipefail\n${snippet}`], {
      env: { ...process.env, keys: join(dir, "rootdisk-keys") },
      stdio: "pipe",
    });
  }
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "home-keys-"));
    mkdirSync(join(dir, "home", ".ssh"), { recursive: true });
    // the persistent volume still holds a key revoked since the last start
    writeFileSync(
      join(dir, "home", ".ssh", "authorized_keys"),
      "ssh-ed25519 AAAAstale revoked\nssh-ed25519 AAAAcurrent user\n",
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const homeKeys = () =>
    readFileSync(join(dir, "home", ".ssh", "authorized_keys"), "utf8");

  it("installs the root disk's list, dropping a stale key", () => {
    writeFileSync(
      join(dir, "rootdisk-keys"),
      "ssh-ed25519 AAAAcurrent user\nssh-ed25519 AAAAworker controller\n",
    );
    run(dir, {});
    expect(homeKeys()).toBe(
      "ssh-ed25519 AAAAcurrent user\nssh-ed25519 AAAAworker controller\n",
    );
  });

  it("prefers the managed key restore when installed", () => {
    writeFileSync(join(dir, "authoritative"), "ssh-ed25519 AAAAsynced\n");
    writeFileSync(join(dir, "rootdisk-keys"), "ssh-ed25519 AAAAboot\n");
    run(dir, { restoreScript: true });
    expect(homeKeys()).toBe("ssh-ed25519 AAAAsynced\n");
  });

  it("fails rather than leave no keys", () => {
    expect(() => run(dir, {})).toThrow();
    expect(homeKeys()).toContain("AAAAstale");
  });
});

describe("managedVmHomeSshHostKeysPersist (run in a sandbox)", () => {
  // the snippet, pointed at a temporary directory, never reloading sshd
  function run(dir: string) {
    const snippet = managedVmHomeSshHostKeysPersist()
      .replaceAll("/home/user", `${dir}/home`)
      .replaceAll("/var/lib/cocalc-managed-vm", `${dir}/var`)
      .replaceAll("/usr/sbin/sshd -t", "false");
    execFileSync("bash", ["-c", `set -euo pipefail\n${snippet}`], {
      stdio: "pipe",
    });
  }
  function newKey(path: string) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
  }
  const live = (dir: string) =>
    readFileSync(join(dir, "var", "ssh-host-keys", "ssh_host_ed25519_key"));
  const saved = (dir: string) =>
    join(
      dir,
      "home",
      ".cocalc-managed-vm",
      "ssh-host-keys",
      "ssh_host_ed25519_key",
    );
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "host-keys-"));
    mkdirSync(join(dir, "home"), { recursive: true });
    mkdirSync(join(dir, "var", "ssh-host-keys"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("saves the first server's keys, and gives them to the next server", () => {
    newKey(join(dir, "var", "ssh-host-keys", "ssh_host_ed25519_key"));
    const first = live(dir);
    run(dir);
    expect(readFileSync(saved(dir))).toEqual(first);
    // the next start: a new server with new keys, the same /home
    rmSync(join(dir, "var", "ssh-host-keys"), { recursive: true });
    mkdirSync(join(dir, "var", "ssh-host-keys"));
    newKey(join(dir, "var", "ssh-host-keys", "ssh_host_ed25519_key"));
    expect(live(dir)).not.toEqual(first);
    run(dir);
    expect(live(dir)).toEqual(first);
  });

  it("succeeds when the server has no key of some type", () => {
    // no live keys at all: nothing to save, and no failure
    expect(() => run(dir)).not.toThrow();
  });

  it("skips a damaged saved key and saves the server's own instead", () => {
    newKey(join(dir, "var", "ssh-host-keys", "ssh_host_ed25519_key"));
    const own = live(dir);
    mkdirSync(join(dir, "home", ".cocalc-managed-vm", "ssh-host-keys"), {
      recursive: true,
    });
    writeFileSync(saved(dir), "not a key\n");
    run(dir);
    expect(live(dir)).toEqual(own);
    expect(readFileSync(saved(dir))).toEqual(own);
  });
});
