/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub's cloud /home readiness: sb-cloud runs on the hub, retention is
// on (else new cloud /home VMs are refused unless overridden), secrets on
// tmpfs.

import type { StorageMeterStatus } from "./meter";
import {
  assertNewCloudHomeVmAllowed,
  CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
  cloudHomeHealth,
  NO_STORAGE_MESSAGE,
  RETENTION_GATE_MESSAGE,
  type CloudHomeHealthDeps,
} from "./health";
import type { VmHomeBucketStatus } from "./buckets";
import { R2_REGIONS, type R2Region } from "@cocalc/util/consts/r2-regions";

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
}));

/** every region's bucket verified, except as given */
function bucketStatuses(
  over: Partial<Record<R2Region, Partial<VmHomeBucketStatus> | null>> = {},
): VmHomeBucketStatus[] {
  return R2_REGIONS.filter((r) => over[r] !== null).map((region) => ({
    region,
    bucket: `site-vmhome-${region}`,
    location: region,
    location_verified: true,
    config_ok: true,
    problems: [],
    checked_at: new Date("2026-12-18T00:00:00Z"),
    account_id: "acct",
    ...over[region],
  }));
}

jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({ info() {}, warn() {}, debug() {}, error() {} });
  return { __esModule: true, default: logger, getLogger: logger };
});
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({}),
}));

function deps(
  opts: {
    meter?: Partial<StorageMeterStatus> | Error;
    settings?: Record<string, unknown>;
    configured?: boolean;
    runs?: boolean;
    pinned?: boolean;
    supports?: boolean;
    tmpfs?: boolean;
    diesWithHub?: boolean;
    unsandboxed?: boolean;
    buckets?: VmHomeBucketStatus[];
    scope?: { problems: string[]; missing?: string[] } | { error: string };
    provisioning?: boolean;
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
    diesWithHub: () => opts.diesWithHub ?? true,
    target: async () => ({ prefix: "site", accountId: "acct" }),
    now: () => new Date("2026-12-18T00:30:00Z"),
    buckets: async () => opts.buckets ?? bucketStatuses(),
    parentKeyScope: async () => {
      const scope = opts.scope ?? { problems: [] };
      return "error" in scope ? scope : { missing: [], ...scope };
    },
    provisioning: async () => opts.provisioning ?? true,
    meter: async () => {
      if (opts.meter instanceof Error) throw opts.meter;
      return {
        live: 3,
        overdue: 0,
        oldest_overdue_ms: null,
        failing: 0,
        pending: 0,
        uncovered: 0,
        ...opts.meter,
      };
    },
  };
}

test("retention runs are refused (and new cloud /home VMs with them) when a run could outlive a hub killed outright (SA W4 r11 SHOULD-1)", async () => {
  const h = await cloudHomeHealth(deps({ diesWithHub: false }));
  expect(h.level).toBe("warning");
  expect(h.newVmsAllowed).toBe(false);
  expect(h.details.join("\n")).toMatch(
    /Retention runs are refused: a run could outlive a hub killed outright/,
  );
  // a user sees a plain sentence, not the hub's internals (vanta)
  expect(h.refusal).toBe(CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
  expect((await cloudHomeHealth(deps())).newVmsAllowed).toBe(true);
});

describe("the per-region buckets", () => {
  test("each verified region is a line; all verified is healthy", async () => {
    const h = await cloudHomeHealth(deps());
    expect(h.level).toBe("healthy");
    expect(h.details).toContain(
      "Storage Western Europe (weur): site-vmhome-weur, location weur verified 2026-12-18T00:00:00.000Z.",
    );
  });

  test("a bucket in the wrong location is critical, and not used", async () => {
    const h = await cloudHomeHealth(
      deps({
        buckets: bucketStatuses({
          oc: {
            location: "apac",
            location_verified: false,
            problems: ["R2 reports location apac for site-vmhome-oc, not oc"],
          },
        }),
      }),
    );
    expect(h.level).toBe("critical");
    expect(h.summary).toMatch(/a bucket or the parent key isn't as required/);
    expect(h.details.join("\n")).toMatch(
      /Storage Oceania \(oc\): site-vmhome-oc NOT USABLE.*reports location apac/,
    );
    // the other regions still take new VMs
    expect(h.newVmsAllowed).toBe(true);
  });

  test("a bucket not checked yet (or of an old prefix) is a warning", async () => {
    const h = await cloudHomeHealth(
      deps({
        buckets: bucketStatuses({
          eeur: null,
          apac: { bucket: "old-vmhome-apac" },
        }),
      }),
    );
    expect(h.level).toBe("warning");
    expect(h.details.join("\n")).toMatch(/site-vmhome-eeur not checked yet/);
    expect(h.details.join("\n")).toMatch(/site-vmhome-apac not checked yet/);
  });

  test("the parent key's scope: verified, wrong (critical), or unreadable (warning)", async () => {
    expect((await cloudHomeHealth(deps())).details).toContain(
      "Parent key scope: exactly the cloud /home buckets, verified.",
    );
    const wide = await cloudHomeHealth(
      deps({
        scope: {
          problems: ["the parent key is also allowed bucket site-backups-wnam"],
        },
      }),
    );
    expect(wide.level).toBe("critical");
    expect(wide.details.join("\n")).toMatch(
      /Parent key scope is wrong.*site-backups-wnam/,
    );
    const unread = await cloudHomeHealth(
      deps({ scope: { error: "can't read the parent key's scope (403)" } }),
    );
    expect(unread.level).toBe("warning");
    expect(unread.details.join("\n")).toMatch(/Parent key scope not verified/);
  });

  test("bootstrapping: buckets provisioned before the parent key exists", async () => {
    const h = await cloudHomeHealth(deps({ configured: false }));
    expect(h).toMatchObject({ level: "warning", configured: false });
    expect(h.summary).toMatch(/being provisioned/);
    expect(h.details).toContain(
      "Storage Western Europe (weur): site-vmhome-weur, location weur verified 2026-12-18T00:00:00.000Z.",
    );
    expect(h.details.join("\n")).toMatch(/No VM \/home parent key yet/);
    // nothing provisioned, nothing configured: not shown
    expect(
      await cloudHomeHealth(deps({ configured: false, provisioning: false })),
    ).toMatchObject({ level: "healthy", details: [] });
  });

  test("configured without provisioning: said, and nothing is checked", async () => {
    const h = await cloudHomeHealth(deps({ provisioning: false, buckets: [] }));
    expect(h.details.join("\n")).toMatch(/Bucket provisioning is off/);
    expect(h.newVmsAllowed).toBe(false);
  });

  test("a bucket the parent key doesn't reach is excluded; the others still admit VMs", async () => {
    const one = await cloudHomeHealth(
      deps({
        scope: {
          problems: ["the parent key isn't allowed site-vmhome-enam"],
          missing: ["site-vmhome-enam"],
        },
      }),
    );
    expect(one.level).toBe("critical");
    expect(one.details.join("\n")).toMatch(
      /Storage Eastern North America \(enam\): site-vmhome-enam NOT USABLE.*parent key isn't allowed this bucket/,
    );
    expect(one.newVmsAllowed).toBe(true);
    // none reachable: refused
    const none = deps({
      scope: {
        problems: ["the parent key isn't allowed any"],
        missing: R2_REGIONS.map((r) => `site-vmhome-${r}`),
      },
    });
    expect((await cloudHomeHealth(none)).newVmsAllowed).toBe(false);
    await expect(assertNewCloudHomeVmAllowed(none)).rejects.toThrow(
      CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
    );
  });

  test("missed hourly checks: a warning after hours, unusable after a day", async () => {
    const at = (iso: string) =>
      cloudHomeHealth({
        ...deps(),
        now: () => new Date(iso),
      });
    const late = await at("2026-12-18T05:00:00Z");
    expect(late.level).toBe("warning");
    expect(late.details.join("\n")).toMatch(
      /last checked 5 h ago; hourly checks are being missed/,
    );
    expect(late.newVmsAllowed).toBe(true);
    const dead = await at("2026-12-19T03:00:00Z");
    expect(dead.level).toBe("critical");
    expect(dead.details.join("\n")).toMatch(/the hourly check isn't running/);
    expect(dead.newVmsAllowed).toBe(false);
  });

  test("a result from another Cloudflare account is not this account's", async () => {
    const h = await cloudHomeHealth(
      deps({ buckets: bucketStatuses({ weur: { account_id: "old" } }) }),
    );
    expect(h.level).toBe("warning");
    expect(h.details.join("\n")).toMatch(
      /site-vmhome-weur last checked in another Cloudflare account/,
    );
  });

  test("the retention override's sentence follows the final admission", async () => {
    const d = (buckets: VmHomeBucketStatus[]) =>
      deps({
        settings: {
          managed_vm_home_retention_enabled: false,
          managed_vm_home_allow_without_retention: true,
        },
        buckets,
      });
    const allowed = await cloudHomeHealth(d(bucketStatuses()));
    expect(allowed.newVmsAllowed).toBe(true);
    expect(allowed.details).toContain(
      "New cloud /home VMs are allowed anyway (Managed VM /home: allow without retention).",
    );
    const blocked = await cloudHomeHealth(d([]));
    expect(blocked.newVmsAllowed).toBe(false);
    expect(blocked.details.join("\n")).not.toMatch(/allowed anyway/);
    expect(blocked.details).toContain(
      "Managed VM /home: allow without retention is on, but new cloud /home VMs are still refused: no region's storage is usable.",
    );
  });

  test("the summary says so when no region admits new VMs", async () => {
    const h = await cloudHomeHealth(deps({ buckets: [] }));
    expect(h.newVmsAllowed).toBe(false);
    expect(h.summary).toBe(
      "New cloud /home VMs are refused: no region's storage is usable right now.",
    );
    // provisioning off with a warm cache: said truthfully, still admitting
    const warm = await cloudHomeHealth(deps({ provisioning: false }));
    expect(warm.newVmsAllowed).toBe(true);
    expect(warm.details.join("\n")).toMatch(
      /aren't re-checked\. A region's last result counts until it is 26 hours old/,
    );
  });

  test("no verified region: new VMs are refused", async () => {
    const d = deps({ buckets: [] });
    const h = await cloudHomeHealth(d);
    expect(h.newVmsAllowed).toBe(false);
    expect(h.refusal).toBe(CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
    expect(h.details).toContain(`Why users are refused: ${NO_STORAGE_MESSAGE}`);
    await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
      CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
    );
  });
});

test("ready: healthy, new VMs allowed", async () => {
  const h = await cloudHomeHealth(deps());
  expect(h).toMatchObject({ level: "healthy", newVmsAllowed: true });
  expect(h.details).toContain("Hub sb-cloud: pinned build aaaaaaaaaaaa");
  await expect(assertNewCloudHomeVmAllowed(deps())).resolves.toBeUndefined();
});

test("the storage meter: a line; a warning when a volume is a day overdue, a day row is missing, or events aren't written", async () => {
  const ok = await cloudHomeHealth(deps());
  expect(ok.level).toBe("healthy");
  expect(ok.details).toContain("Storage meter: 3 live volumes.");
  // an hour or two overdue, or a failure being retried: still healthy
  const late = await cloudHomeHealth(
    deps({
      meter: { overdue: 1, oldest_overdue_ms: 2 * 3600_000, failing: 1 },
    }),
  );
  expect(late.level).toBe("healthy");
  expect(late.details).toContain(
    "Storage meter: 3 live volumes; 1 overdue for a measurement (oldest 2 h); 1 whose last measurement failed.",
  );
  for (const meter of [
    { overdue: 1, oldest_overdue_ms: 25 * 3600_000 },
    { uncovered: 1 },
    { pending: 2 },
    // nothing overdue by its schedule, but unmeasured for over two days
    { oldest_measurement_age_ms: 49 * 3600_000 },
  ]) {
    expect((await cloudHomeHealth(deps({ meter }))).level).toBe("warning");
  }
  const unread = await cloudHomeHealth(deps({ meter: new Error("db down") }));
  expect(unread.level).toBe("warning");
  expect(unread.details).toContain("Storage meter status not read: db down");
});

test("not configured: nothing to report", async () => {
  expect(
    await cloudHomeHealth(deps({ configured: false, provisioning: false })),
  ).toMatchObject({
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
    expect(h.refusal).toBe(CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
    expect(h.details).toContain(
      `Why users are refused: ${RETENTION_GATE_MESSAGE}`,
    );
    await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
      CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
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
  // a user sees the plain sentence; the reason is for admins
  expect(h.refusal).toBe(CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
  expect(h.details.join("\n")).toMatch(
    /Why users are refused: .*only inside a sandbox/,
  );
  await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
    CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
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
  expect(h.refusal).toBe(CLOUD_DRIVE_UNAVAILABLE_MESSAGE);
  expect(h.details.join("\n")).toMatch(
    /Why users are refused: .*not the pinned one/,
  );
  await expect(assertNewCloudHomeVmAllowed(d)).rejects.toThrow(
    CLOUD_DRIVE_UNAVAILABLE_MESSAGE,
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
