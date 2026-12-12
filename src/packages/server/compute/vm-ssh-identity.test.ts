/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The worker's SSH identity for a managed VM: the bay key for "bay"
// providers, and for "per-vm" providers a real key pair whose private half
// is stored encrypted, bound to its VM, and on disk only during one operation.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mockSecrets = mkdtempSync(join(tmpdir(), "vm-ssh-identity-test-"));
let mockCapabilityOverrides: Record<string, unknown> = {};
const mockRows = new Map<
  string,
  { public_key: string; private_key_encrypted: string }
>();
const mockQueries: string[] = [];
const mockBayIdentity = {
  publicKey: "ssh-ed25519 AAAAbay bay",
  privateKeyPath: "/bay/id_ed25519",
};

jest.mock("@cocalc/backend/data", () => ({
  ...jest.requireActual("@cocalc/backend/data"),
  secrets: mockSecrets,
}));
jest.mock("@cocalc/database/settings/secret-settings", () =>
  require("@cocalc/database/settings/secret-settings-test-mock").secretSettingsMock(
    Buffer.alloc(32, 7),
  ),
);
jest.mock("@cocalc/server/cloud/ssh-key", () => ({
  getHostOwnerBaySshIdentity: async () => mockBayIdentity,
}));
jest.mock("@cocalc/util/compute-vm-providers", () => {
  const actual = jest.requireActual("@cocalc/util/compute-vm-providers");
  return {
    ...actual,
    getManagedComputeProviderCapabilities: (id: any) => ({
      ...actual.getManagedComputeProviderCapabilities(id),
      ...mockCapabilityOverrides,
    }),
  };
});
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    query: async (sql: string, params: any[] = []) => {
      mockQueries.push(sql);
      if (/^\s*SELECT/.test(sql)) {
        const row = mockRows.get(params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/^\s*INSERT/.test(sql)) {
        if (mockRows.has(params[0])) return { rows: [], rowCount: 0 };
        mockRows.set(params[0], {
          public_key: params[1],
          private_key_encrypted: params[2],
        });
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*DELETE FROM compute_vm_ssh_identities WHERE/.test(sql)) {
        const had = mockRows.delete(params[0]);
        return { rows: [], rowCount: had ? 1 : 0 };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  }),
}));

import { existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import {
  computeVmSshIdentityTempRoot,
  deleteComputeVmSshIdentity,
  ensureComputeVmControllerPublicKey,
  sweepComputeVmSshIdentityTempDirs,
  withComputeVmControllerIdentity,
} from "./vm-ssh-identity";

const VM_A = { id: "aaaaaaaa-1111-4111-8111-111111111111", provider: "gcp" };
const VM_B = { id: "bbbbbbbb-2222-4222-8222-222222222222", provider: "gcp" };

afterAll(() => rmSync(mockSecrets, { recursive: true, force: true }));
beforeEach(() => {
  mockCapabilityOverrides = {};
  mockRows.clear();
  mockQueries.length = 0;
});

describe("bay identity", () => {
  it("(control) GCP and Nebius use the bay key and store nothing", async () => {
    for (const provider of ["gcp", "nebius"] as any[]) {
      const vm = { ...VM_A, provider };
      expect(await ensureComputeVmControllerPublicKey(vm)).toBe(
        mockBayIdentity.publicKey,
      );
      expect(
        await withComputeVmControllerIdentity(vm, async (identity) => identity),
      ).toBe(mockBayIdentity);
    }
    expect(mockQueries).toEqual([]);
  });
});

describe("per-VM identity", () => {
  beforeEach(() => {
    mockCapabilityOverrides = { controllerSshIdentity: "per-vm" };
  });

  it("creates a key pair once and stores only the encrypted private key", async () => {
    const publicKey = await ensureComputeVmControllerPublicKey(VM_A);
    expect(publicKey).toMatch(/^ssh-ed25519 \S+ cocalc-compute-vm:aaaaaaaa$/);
    expect(publicKey).not.toBe(mockBayIdentity.publicKey);
    const row = mockRows.get(VM_A.id)!;
    expect(row.public_key).toBe(publicKey);
    expect(row.private_key_encrypted).toMatch(/^enc:v1:/);
    expect(row.private_key_encrypted).not.toContain("PRIVATE KEY");
    // a second use reuses the stored pair
    expect(await ensureComputeVmControllerPublicKey(VM_A)).toBe(publicKey);
    expect(mockRows.size).toBe(1);
    // and each VM gets its own
    expect(await ensureComputeVmControllerPublicKey(VM_B)).not.toBe(publicKey);
    // the key generation directory is gone
    expect(readdirSync(computeVmSshIdentityTempRoot())).toEqual([]);
  });

  it("writes the private key only for the operation, privately", async () => {
    const publicKey = await ensureComputeVmControllerPublicKey(VM_A);
    let seenPath = "";
    await withComputeVmControllerIdentity(VM_A, async (identity) => {
      seenPath = identity.privateKeyPath;
      expect(identity.publicKey).toBe(publicKey);
      expect(readFileSync(identity.privateKeyPath, "utf8")).toMatch(
        /^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n$/,
      );
      expect(statSync(identity.privateKeyPath).mode & 0o777).toBe(0o600);
      expect(statSync(computeVmSshIdentityTempRoot()).mode & 0o777).toBe(0o700);
    });
    expect(existsSync(seenPath)).toBe(false);

    await expect(
      withComputeVmControllerIdentity(VM_A, async (identity) => {
        seenPath = identity.privateKeyPath;
        throw new Error("ssh failed");
      }),
    ).rejects.toThrow("ssh failed");
    expect(existsSync(seenPath)).toBe(false);
    expect(readdirSync(computeVmSshIdentityTempRoot())).toEqual([]);
  });

  it("a ciphertext is bound to its VM", async () => {
    await ensureComputeVmControllerPublicKey(VM_A);
    mockRows.set(VM_B.id, mockRows.get(VM_A.id)!);
    await expect(
      withComputeVmControllerIdentity(VM_B, async () => "used"),
    ).rejects.toThrow();
  });

  it("refuses a missing or unencrypted identity", async () => {
    await expect(
      withComputeVmControllerIdentity(VM_A, async () => "used"),
    ).rejects.toThrow("has no stored SSH identity");
    mockRows.set(VM_A.id, {
      public_key: "ssh-ed25519 AAAA x",
      private_key_encrypted: "-----BEGIN OPENSSH PRIVATE KEY-----\n",
    });
    await expect(
      withComputeVmControllerIdentity(VM_A, async () => "used"),
    ).rejects.toThrow("SSH identity is not encrypted");
  });

  it("is forgotten on delete", async () => {
    await ensureComputeVmControllerPublicKey(VM_A);
    await deleteComputeVmSshIdentity(VM_A.id);
    expect(mockRows.has(VM_A.id)).toBe(false);
  });
});

describe("sweepComputeVmSshIdentityTempDirs", () => {
  it("removes directories of exited processes only", async () => {
    const root = computeVmSshIdentityTempRoot();
    // a pid far above any real one, so the process does not exist
    await mkdir(join(root, "999999999-dead"), { recursive: true });
    await mkdir(join(root, "not-a-pid"), { recursive: true });
    await mkdir(join(root, `${process.pid}-live`), { recursive: true });
    expect(await sweepComputeVmSshIdentityTempDirs()).toBe(2);
    expect(readdirSync(root)).toEqual([`${process.pid}-live`]);
    rmSync(join(root, `${process.pid}-live`), { recursive: true });
  });
});
