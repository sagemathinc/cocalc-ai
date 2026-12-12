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
} from "./provider";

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

  it("keeps the SSH keys from the root disk", () => {
    expect(script).toContain('cat /home/user/.ssh/authorized_keys >"$keys"');
    expect(script).toContain('cat /home/user/.ssh/authorized_keys "$keys"');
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
