/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's cloud /home readiness: sb-cloud runs on the hub, retention is
// on (else new cloud /home VMs are refused unless overridden), secrets on
// tmpfs.

import {
  assertNewCloudHomeVmAllowed,
  cloudHomeHealth,
  RETENTION_GATE_MESSAGE,
  type CloudHomeHealthDeps,
} from "./health";

jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({ info() {}, warn() {}, debug() {}, error() {} });
  return { __esModule: true, default: logger, getLogger: logger };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));

function deps(
  opts: {
    settings?: Record<string, unknown>;
    configured?: boolean;
    runs?: boolean;
    pinned?: boolean;
    supports?: boolean;
    tmpfs?: boolean;
    unsandboxed?: boolean;
  } = {},
): Partial<CloudHomeHealthDeps> {
  return {
    settings: async () => ({
      managed_vm_home_retention_enabled: true,
      ...opts.settings,
    }),
    configured: async () => opts.configured ?? true,
    binaryPath: async () => "/data/sb-cloud/sb-cloud",
    check: async () =>
      opts.runs === false
        ? { ok: false, error: "`sb-cloud --help` failed on the hub" }
        : {
            ok: true,
            sandbox: opts.unsandboxed
              ? { mode: "unsandboxed-allowed" as const }
              : {
                  mode: "sandboxed" as const,
                  command: "/usr/local/bin/sb-sandbox",
                },
          },
    binary: async () => {
      if (opts.pinned === false) throw new Error("not the pinned one");
      return { path: "/data/sb-cloud/sb-cloud", sha256: "a".repeat(64) };
    },
    supportsRetention: async () => opts.supports ?? true,
    secretsOnTmpfs: async () => opts.tmpfs ?? true,
  };
}

test("ready: healthy, new VMs allowed", async () => {
  const h = await cloudHomeHealth(deps());
  expect(h).toMatchObject({ level: "healthy", newVmsAllowed: true });
  expect(h.details).toContain("Hub sb-cloud: pinned build aaaaaaaaaaaa");
  await expect(assertNewCloudHomeVmAllowed(deps())).resolves.toBeUndefined();
});

test("not configured: nothing to report", async () => {
  expect(await cloudHomeHealth(deps({ configured: false }))).toMatchObject({
    level: "healthy",
    configured: false,
    newVmsAllowed: true,
  });
});

test("sb-cloud that doesn't run on the hub is critical", async () => {
  const h = await cloudHomeHealth(deps({ runs: false }));
  expect(h.level).toBe("critical");
  expect(h.details.join("\n")).toMatch(/--help` failed on the hub/);
  // (and retention can't be confirmed either)
  expect(h.newVmsAllowed).toBe(false);
});

test("retention off, or a binary without forget: warned, new VMs refused unless overridden", async () => {
  for (const d of [
    deps({ settings: { managed_vm_home_retention_enabled: false } }),
    deps({ supports: false }),
  ]) {
    const h = await cloudHomeHealth(d);
    expect(h).toMatchObject({ level: "warning", newVmsAllowed: false });
    expect(h.refusal).toBe(RETENTION_GATE_MESSAGE);
    await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
      /allow without retention/,
    );
  }
  const overridden = deps({
    settings: {
      managed_vm_home_retention_enabled: false,
      managed_vm_home_allow_without_retention: "yes",
    },
  });
  const h = await cloudHomeHealth(overridden);
  expect(h).toMatchObject({ level: "warning", newVmsAllowed: true });
  expect(h.details.join("\n")).toMatch(/allowed anyway/);
});

test("secrets on disk are a warning", async () => {
  const h = await cloudHomeHealth(deps({ tmpfs: false }));
  expect(h.level).toBe("warning");
  expect(h.details.join("\n")).toMatch(/no private tmpfs/i);
});

test("the hub's sandbox is named; running without one is a development-only warning", async () => {
  const h = await cloudHomeHealth(deps());
  expect(h.details).toContain(
    "Hub sb-cloud sandbox (COCALC_SB_CLOUD_SANDBOX): /usr/local/bin/sb-sandbox",
  );
  const u = await cloudHomeHealth(deps({ unsandboxed: true }));
  expect(u.level).toBe("warning");
  expect(u.details.join("\n")).toMatch(
    /WITHOUT a sandbox \(COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1\)/,
  );
  expect(u.newVmsAllowed).toBe(true);
});

test("a hub that can't run its sb-cloud (no sandbox, no override) refuses new cloud /home VMs, even with the retention override", async () => {
  const d = {
    ...deps({ settings: { managed_vm_home_allow_without_retention: true } }),
    check: async () => ({
      ok: false,
      error:
        "The hub runs sb-cloud only inside a sandbox: set COCALC_SB_CLOUD_SANDBOX",
    }),
  };
  const h = await cloudHomeHealth(d);
  expect(h.level).toBe("critical");
  expect(h.newVmsAllowed).toBe(false);
  expect(h.refusal).toMatch(/only inside a sandbox/);
  await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
    /only inside a sandbox/,
  );
});

test("a binary that isn't the pinned build is never run, and refuses new VMs even with the retention override", async () => {
  let probed = 0;
  const d = {
    ...deps({
      pinned: false,
      settings: { managed_vm_home_allow_without_retention: true },
    }),
    check: async () => {
      probed += 1;
      return { ok: true };
    },
  };
  const h = await cloudHomeHealth(d);
  expect(probed).toBe(0);
  expect(h.level).toBe("critical");
  expect(h.newVmsAllowed).toBe(false);
  expect(h.refusal).toMatch(/not the pinned one/);
  await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
    /not the pinned one/,
  );
  // (and the details never say new VMs are allowed anyway, on a pin or a
  //  probe failure)
  expect(h.details.join("\n")).not.toMatch(/allowed anyway/);
  const failing = deps({
    runs: false,
    settings: { managed_vm_home_allow_without_retention: true },
  });
  expect((await cloudHomeHealth(failing)).details.join("\n")).not.toMatch(
    /allowed anyway/,
  );
});
