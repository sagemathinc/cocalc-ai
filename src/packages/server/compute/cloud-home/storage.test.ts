/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The measurement's deadline also bounds minting its credential: a mint
// that hangs is abandoned at the deadline (and retired if it completes
// later), and the signal reaches the mint's request.

const mockMint = jest.fn();
const mockRetire = jest.fn(async () => {});

jest.mock("@cocalc/backend/logger", () => ({
  __esModule: true,
  default: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({}),
}));
jest.mock("./config", () => ({
  getCloudHomeConfig: async () => ({
    r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
    bucketPrefix: "site",
  }),
}));
jest.mock("./credentials", () => ({
  cloudVolumePrefixes: (id: string) => [`vols/${id}/`, `lock/vols/${id}/`],
  mintCloudVolumeCredentials: (opts: any) => mockMint(opts),
  retireCloudVolumeCredentials: (opts: any) => mockRetire(opts),
}));

import { sizeVolumeInR2, untilAborted } from "./storage";

const volume = {
  id: "11111111-1111-4111-8111-111111111111",
  bucket: "site-vmhome-weur",
  role: "home" as const,
  vm_id: null,
  owner_account_id: "22222222-2222-4222-8222-222222222222",
};

it("a hanging mint is abandoned at the deadline, gets the signal, and is retired when it completes", async () => {
  let release!: (creds: any) => void;
  mockMint.mockImplementation(
    () => new Promise((resolve) => (release = resolve)),
  );
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("deadline")), 80);
  const started = Date.now();
  await expect(
    sizeVolumeInR2(volume, {
      deadline: Date.now() + 80,
      signal: controller.signal,
    }),
  ).rejects.toThrow("deadline");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(mockMint.mock.calls[0][0].signal).toBe(controller.signal);
  // the mint completes after all: its credential is retired
  release({ access_key_id: "A", secret_access_key: "S", session_token: "T" });
  await new Promise((r) => setTimeout(r, 10));
  expect(mockRetire).toHaveBeenCalledTimes(1);
});

it("untilAborted: the value, the error, or the abort, whichever comes first", async () => {
  const c = new AbortController();
  await expect(untilAborted(Promise.resolve(1), c.signal)).resolves.toBe(1);
  await expect(
    untilAborted(Promise.reject(new Error("x")), c.signal),
  ).rejects.toThrow("x");
  const never = new Promise(() => {});
  setTimeout(() => c.abort(new Error("stop")), 10);
  await expect(untilAborted(never, c.signal)).rejects.toThrow("stop");
  await expect(untilAborted(never, c.signal)).rejects.toThrow("stop");
});
