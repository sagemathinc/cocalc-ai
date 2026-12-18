/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const mockQuery = jest.fn(async (..._args: unknown[]) => ({
  rows: [],
  rowCount: 1,
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({ query: mockQuery }),
}));
let mockSettings: Record<string, unknown> = {};
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => mockSettings,
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay-0",
}));

import {
  bucketEvents,
  bucketResourceId,
  bucketUsable,
  cloudflareR2Api,
  recordBucketEvents,
  desiredLifecycleRules,
  desiredLockRules,
  ensureVmHomeBucket,
  ensureVmHomeBuckets,
  lifecycleRuleProblems,
  lockRuleProblems,
  parentKeyScope,
  parentKeyScopeProblems,
  readParentKeyPolicies,
  refreshVmHomeBuckets,
  regionUsable,
  usableVmHomeRegions,
  vmHomeBucketName,
  vmHomePlacement,
  type CloudflareR2Api,
  type R2LifecycleRule,
  type R2LockRule,
  type VmHomeBucketStatus,
} from "./buckets";
import { R2_REGIONS, type R2Region } from "@cocalc/util/consts/r2-regions";

/** The rule earlier versions set on every cloud /home bucket (removed Dec
 * 18 2026: a drive, not a backup). */
const OLD_LOCK_RULE: R2LockRule = {
  id: "cocalc-vmhome-lock",
  enabled: true,
  prefix: "lock/",
  condition: { type: "Age", maxAgeSeconds: 7 * 24 * 3600 },
};

/** An R2 account in memory; `locationFor` is where R2 actually puts a new
 * bucket (by default where it was asked to). */
function fakeR2(
  opts: {
    locationFor?: (hint: R2Region) => string;
    ignoreLockPut?: boolean;
    existing?: Record<
      string,
      {
        location: string;
        lock?: R2LockRule[];
        lifecycle?: R2LifecycleRule[];
        managedDomain?: boolean;
        customDomain?: boolean;
        sippy?: boolean;
      }
    >;
  } = {},
) {
  const buckets = new Map(
    Object.entries(opts.existing ?? {}).map(([name, b]) => [
      name,
      {
        lock: [],
        lifecycle: [],
        managedDomain: false,
        customDomain: false,
        sippy: false,
        ...b,
      },
    ]),
  );
  const calls: string[] = [];
  const get = (name: string) => {
    const b = buckets.get(name);
    if (!b) throw new Error(`no bucket ${name}`);
    return b;
  };
  const api: CloudflareR2Api = {
    getBucket: async (name) => {
      const b = buckets.get(name);
      return b
        ? {
            name,
            location: b.location.toUpperCase(),
            jurisdiction: (b as any).jurisdiction ?? "default",
          }
        : null;
    },
    createBucket: async (name, hint) => {
      calls.push(`create ${name} ${hint}`);
      buckets.set(name, {
        location: opts.locationFor?.(hint) ?? hint,
        lock: [],
        // R2's default rule on a new bucket
        lifecycle: [
          {
            id: "Default Multipart Abort Rule",
            enabled: true,
            conditions: {},
            abortMultipartUploadsTransition: {
              condition: { type: "Age", maxAge: 604800 },
            },
          },
        ],
        managedDomain: false,
        customDomain: false,
        sippy: false,
      });
    },
    getLockRules: async (name) => get(name).lock,
    putLockRules: async (name, rules) => {
      calls.push(`lock ${name}`);
      if (!opts.ignoreLockPut) get(name).lock = rules;
    },
    getLifecycleRules: async (name) => get(name).lifecycle,
    putLifecycleRules: async (name, rules) => {
      calls.push(`lifecycle ${name}`);
      get(name).lifecycle = rules;
    },
    getManagedDomainEnabled: async (name) => get(name).managedDomain,
    setManagedDomainEnabled: async (name, enabled) => {
      calls.push(`managed-domain ${name} ${enabled}`);
      get(name).managedDomain = enabled;
    },
    getCustomDomainsEnabled: async (name) => get(name).customDomain,
    getSippyEnabled: async (name) => get(name).sippy,
  };
  return { api, buckets, calls };
}

describe("the bucket configuration", () => {
  it("names one bucket per region from the site's prefix", () => {
    expect(vmHomeBucketName("lite2b", "enam")).toBe("lite2b-vmhome-enam");
    expect(() => vmHomeBucketName("Bad_Prefix", "enam")).toThrow(
      /invalid cloud \/home bucket name/,
    );
  });

  it("sets no Object Lock rule; any rule that may be in force is a problem", () => {
    expect(desiredLockRules()).toEqual([]);
    expect(lockRuleProblems([])).toEqual([]);
    expect(lockRuleProblems(undefined)).toEqual([]);
    // the 7-day rule on lock/ earlier versions set
    expect(lockRuleProblems([OLD_LOCK_RULE])).toHaveLength(1);
    // a disabled one is harmless
    expect(lockRuleProblems([{ ...OLD_LOCK_RULE, enabled: false }])).toEqual(
      [],
    );
  });

  it("only aborts incomplete uploads: no rule ever expires or moves objects", () => {
    const rules = desiredLifecycleRules();
    for (const rule of rules) {
      expect(rule.deleteObjectsTransition).toBeUndefined();
      expect(rule.storageClassTransitions ?? []).toEqual([]);
    }
    expect(rules.some((r) => r.abortMultipartUploadsTransition)).toBe(true);
    expect(lifecycleRuleProblems(rules)).toEqual([]);
    // an expiry anywhere (e.g. on vols/) is a problem, as is no abort rule
    expect(
      lifecycleRuleProblems([
        ...rules,
        {
          id: "expire",
          enabled: true,
          conditions: { prefix: "vols/" },
          deleteObjectsTransition: { condition: { type: "Age", maxAge: 1 } },
        },
      ]),
    ).toEqual(["lifecycle rule expire deletes objects"]);
    expect(lifecycleRuleProblems([])).toEqual([
      "no enabled lifecycle rule aborts incomplete multipart uploads in the whole bucket",
    ]);
  });
});

describe("ensureVmHomeBucket", () => {
  it("creates, configures and verifies a missing bucket in its region", async () => {
    const r2 = fakeR2();
    const status = await ensureVmHomeBucket(r2.api, "site", "weur");
    expect(r2.calls).toEqual(["create site-vmhome-weur weur"]);
    expect(status).toMatchObject({
      region: "weur",
      bucket: "site-vmhome-weur",
      location: "weur",
      location_verified: true,
      config_ok: true,
      problems: [],
    });
    expect(bucketUsable(status)).toBe(true);
  });

  it("a bucket R2 placed elsewhere is not usable, however well configured", async () => {
    const r2 = fakeR2({ locationFor: () => "enam" });
    const status = await ensureVmHomeBucket(r2.api, "site", "oc");
    expect(status.location_verified).toBe(false);
    expect(status.config_ok).toBe(true);
    expect(status.problems[0]).toMatch(/reports location enam.*not oc/);
    expect(bucketUsable(status)).toBe(false);
  });

  it("fixes an existing bucket: the old lock rule removed, a public URL off, expiry rules replaced", async () => {
    const r2 = fakeR2({
      existing: {
        "site-vmhome-enam": {
          location: "enam",
          lock: [OLD_LOCK_RULE],
          managedDomain: true,
          lifecycle: [
            {
              id: "expire-all",
              enabled: true,
              deleteObjectsTransition: {
                condition: { type: "Age", maxAge: 1 },
              },
            },
          ],
        },
      },
    });
    const status = await ensureVmHomeBucket(r2.api, "site", "enam");
    expect(r2.calls).toEqual([
      "lock site-vmhome-enam",
      "lifecycle site-vmhome-enam",
      "managed-domain site-vmhome-enam false",
    ]);
    expect(bucketUsable(status)).toBe(true);
    expect(r2.buckets.get("site-vmhome-enam")!.lock).toEqual([]);
    expect(r2.buckets.get("site-vmhome-enam")!.lifecycle).toEqual(
      desiredLifecycleRules(),
    );
  });

  it("what it can't fix makes the bucket unusable, with the reason", async () => {
    const r2 = fakeR2({
      ignoreLockPut: true,
      existing: {
        "site-vmhome-apac": {
          location: "apac",
          lock: [OLD_LOCK_RULE],
          customDomain: true,
          sippy: true,
        },
      },
    });
    const status = await ensureVmHomeBucket(r2.api, "site", "apac");
    expect(status.location_verified).toBe(true);
    expect(status.config_ok).toBe(false);
    expect(status.problems.join("\n")).toMatch(/Object Lock rule is set/);
    expect(status.problems.join("\n")).toMatch(/custom domain/);
    expect(status.problems.join("\n")).toMatch(/Sippy/);
    expect(bucketUsable(status)).toBe(false);
  });

  it("records the jurisdiction R2 reports; another than default is unusable", async () => {
    const ok = await ensureVmHomeBucket(fakeR2().api, "site", "weur");
    expect(ok.jurisdiction).toBe("default");
    const r2 = fakeR2({
      existing: {
        "site-vmhome-weur": { location: "weur", jurisdiction: "eu" } as any,
      },
    });
    const eu = await ensureVmHomeBucket(r2.api, "site", "weur");
    expect(eu.jurisdiction).toBe("eu");
    expect(eu.problems).toContain(
      "R2 reports jurisdiction eu for site-vmhome-weur, not default",
    );
    expect(bucketUsable(eu)).toBe(false);
  });

  it("never throws: an API failure is a problem", async () => {
    const r2 = fakeR2();
    r2.api.getBucket = async () => {
      throw new Error("cloudflare r2 GET /x: 403 forbidden");
    };
    const status = await ensureVmHomeBucket(r2.api, "site", "eeur");
    expect(bucketUsable(status)).toBe(false);
    expect(status.problems).toEqual(["cloudflare r2 GET /x: 403 forbidden"]);
  });

  it("covers every region", async () => {
    const statuses = await ensureVmHomeBuckets(fakeR2().api, "site");
    expect(statuses.map((s) => s.region)).toEqual([...R2_REGIONS]);
    expect(statuses.every(bucketUsable)).toBe(true);
  });
});

describe("placing a new volume", () => {
  const NOW = new Date("2026-12-18T07:00:00Z");
  const TARGET = { prefix: "site", accountId: "acct" };
  const status = (
    region: R2Region,
    over: Partial<VmHomeBucketStatus> = {},
  ): VmHomeBucketStatus => ({
    region,
    bucket: `site-vmhome-${region}`,
    location: region,
    location_verified: true,
    config_ok: true,
    problems: [],
    checked_at: new Date("2026-12-18T06:30:00Z"),
    account_id: "acct",
    ...over,
  });
  const deps = (missing: string[] = []) => ({
    load: async () => [
      status("enam"),
      status("weur", {
        location: "enam",
        location_verified: false,
        problems: ["R2 reports location enam for site-vmhome-weur, not weur"],
      }),
      // a bucket of another prefix (the setting changed): not this site's
      status("apac", { bucket: "old-vmhome-apac" }),
      // checked in another Cloudflare account
      status("eeur", { account_id: "old-account" }),
      // last checked over a day ago: the hourly check isn't running
      status("wnam", { checked_at: new Date("2026-12-17T04:00:00Z") }),
      status("oc"),
    ],
    missingGrants: async () => new Set(missing),
    now: () => NOW,
  });

  it("only verified, current buckets of this prefix and account take new volumes", async () => {
    expect(await usableVmHomeRegions(TARGET, deps())).toEqual(["enam", "oc"]);
    expect(await vmHomePlacement(TARGET, "enam", deps())).toEqual({
      bucket: "site-vmhome-enam",
      region: "enam",
    });
    await expect(vmHomePlacement(TARGET, "weur", deps())).rejects.toThrow(
      /Western Europe \(site-vmhome-weur\) isn't ready: R2 reports location enam/,
    );
    await expect(vmHomePlacement(TARGET, "apac", deps())).rejects.toThrow(
      /isn't ready: not checked yet/,
    );
    await expect(vmHomePlacement(TARGET, "eeur", deps())).rejects.toThrow(
      /another Cloudflare account/,
    );
    await expect(vmHomePlacement(TARGET, "wnam", deps())).rejects.toThrow(
      /not checked since 2026-12-17T04:00:00.000Z/,
    );
  });

  it("a bucket the parent key is known not to reach takes no new volume; the others still do", async () => {
    const d = deps(["site-vmhome-enam"]);
    expect(await usableVmHomeRegions(TARGET, d)).toEqual(["oc"]);
    await expect(vmHomePlacement(TARGET, "enam", d)).rejects.toThrow(
      /parent key isn't allowed this bucket/,
    );
    expect(regionUsable("oc", await d.load(), TARGET, { now: NOW })).toEqual({
      usable: true,
      bucket: "site-vmhome-oc",
    });
  });
});

describe("the parent key's scope", () => {
  const ACCT = "acct1";
  const BUCKETS = R2_REGIONS.map((r) => `site-vmhome-${r}`);
  const resource = (bucket: string) =>
    `com.cloudflare.edge.r2.bucket.${ACCT}_default_${bucket}`;
  const allow = (...resources: string[]) => ({
    effect: "allow",
    resources: Object.fromEntries(resources.map((r) => [r, "*"])),
  });

  it("exactly the cloud /home buckets is right", () => {
    expect(
      parentKeyScopeProblems([allow(...BUCKETS.map(resource))], ACCT, BUCKETS),
    ).toEqual([]);
  });

  it("another bucket, the whole account or a wildcard is too wide", () => {
    const problems = parentKeyScopeProblems(
      [
        allow(...BUCKETS.map(resource), resource("site-backups-wnam")),
        allow(`com.cloudflare.api.account.${ACCT}`),
        allow(`com.cloudflare.edge.r2.bucket.${ACCT}_default_*`),
      ],
      ACCT,
      BUCKETS,
    );
    expect(problems).toEqual([
      "the parent key is also allowed bucket site-backups-wnam, not a cloud /home bucket",
      `the parent key is also allowed com.cloudflare.api.account.${ACCT}`,
      `the parent key is also allowed com.cloudflare.edge.r2.bucket.${ACCT}_default_*`,
    ]);
  });

  it("a grant in another jurisdiction is another bucket", () => {
    const eu = (bucket: string) =>
      `com.cloudflare.edge.r2.bucket.${ACCT}_eu_${bucket}`;
    // only eu_ grants: nothing of the real (default) buckets
    const euOnly = parentKeyScopeProblems(
      [allow(...BUCKETS.map(eu))],
      ACCT,
      BUCKETS,
    );
    expect(euOnly[0]).toBe(
      "the parent key is also allowed bucket site-vmhome-wnam in jurisdiction eu, not a cloud /home bucket",
    );
    expect(euOnly[euOnly.length - 1]).toMatch(
      /the parent key isn't allowed site-vmhome-wnam, .*site-vmhome-oc: volumes there can't be saved/,
    );
    // default grants plus an eu_ one: wider
    expect(
      parentKeyScopeProblems(
        [
          allow(...BUCKETS.map(resource)),
          allow(
            `com.cloudflare.edge.r2.bucket.${ACCT}_fedramp_site-vmhome-enam`,
          ),
        ],
        ACCT,
        BUCKETS,
      ),
    ).toEqual([
      "the parent key is also allowed bucket site-vmhome-enam in jurisdiction fedramp, not a cloud /home bucket",
    ]);
  });

  it("a deny policy is never 'exactly the buckets'; the buckets it covers aren't reached", () => {
    const all = allow(...BUCKETS.map(resource));
    // allow and deny on the same six: nothing reached
    const both = parentKeyScope(
      [
        all,
        {
          effect: "deny",
          resources: Object.fromEntries(BUCKETS.map((b) => [resource(b), "*"])),
        },
      ],
      ACCT,
      BUCKETS,
    );
    expect(both.missing).toEqual(BUCKETS);
    expect(both.problems[0]).toMatch(
      /the parent key has a deny policy .*isn't exactly the cloud \/home buckets/,
    );
    // a deny elsewhere: still not verified, but the buckets are reached
    const elsewhere = parentKeyScope(
      [
        all,
        { effect: "deny", resources: { [resource("site-backups-wnam")]: "*" } },
      ],
      ACCT,
      BUCKETS,
    );
    expect(elsewhere.missing).toEqual([]);
    expect(elsewhere.problems).toHaveLength(1);
    // a deny on the whole account covers them all
    expect(
      parentKeyScope(
        [
          all,
          {
            effect: "deny",
            resources: { [`com.cloudflare.api.account.${ACCT}`]: "*" },
          },
        ],
        ACCT,
        BUCKETS,
      ).missing,
    ).toEqual(BUCKETS);
  });

  it("a missing region's bucket is a problem", () => {
    expect(
      parentKeyScopeProblems(
        [allow(...BUCKETS.slice(1).map(resource))],
        ACCT,
        BUCKETS,
      ),
    ).toEqual([
      "the parent key isn't allowed site-vmhome-wnam: volumes there can't be saved",
    ]);
  });

  it("reads an account token, else a user token, else says why not", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url.replace("https://api.cloudflare.com/client/v4/", ""));
      if (url.includes("/accounts/")) {
        return {
          ok: false,
          status: 404,
          json: async () => ({
            success: false,
            errors: [{ message: "not found" }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: { policies: [allow(resource("b"))] },
        }),
      };
    }) as unknown as typeof fetch;
    expect(
      await readParentKeyPolicies({
        accountId: ACCT,
        apiToken: "t",
        keyId: "k",
        fetchImpl,
      }),
    ).toEqual([allow(resource("b"))]);
    expect(seen).toEqual([`accounts/${ACCT}/tokens/k`, "user/tokens/k"]);
    const denied = (async () => ({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        errors: [{ message: "forbidden" }],
      }),
    })) as unknown as typeof fetch;
    await expect(
      readParentKeyPolicies({
        accountId: ACCT,
        apiToken: "t",
        keyId: "k",
        fetchImpl: denied,
      }),
    ).rejects.toThrow(
      "can't read the parent key's scope (accounts: forbidden; user: forbidden)",
    );
  });
});

describe("the durable record of the buckets", () => {
  const st = (
    region: R2Region,
    over: Partial<VmHomeBucketStatus> = {},
  ): VmHomeBucketStatus => ({
    region,
    bucket: `site-vmhome-${region}`,
    location: region,
    location_verified: true,
    config_ok: true,
    problems: [],
    checked_at: new Date("2026-12-18T05:00:00Z"),
    ...over,
  });
  const bad = {
    location: "enam",
    location_verified: false,
    problems: ["R2 reports location enam"],
  };

  it("records creation, first verification and each change, nothing when unchanged", () => {
    const events = bucketEvents(
      [
        st("enam"),
        st("weur"),
        st("apac", bad),
        st("oc", { bucket: "old-vmhome-oc" }),
      ],
      [
        st("wnam", { created: true }), // new: created and verified
        st("enam"), // unchanged
        st("weur", bad), // verified -> unusable
        st("apac"), // unusable -> verified
        st("oc"), // another name before: a first verification
        st("eeur", { ...bad, created: true }), // created, never verified
      ],
    );
    expect(
      events.map((e) => [e.status.region, e.action, e.old_state, e.new_state]),
    ).toEqual([
      ["wnam", "cloud_home_bucket_created", "unchecked", "created"],
      ["wnam", "cloud_home_bucket_verified", "unchecked", "verified"],
      ["weur", "cloud_home_bucket_unusable", "verified", "unusable"],
      ["apac", "cloud_home_bucket_verified", "unusable", "verified"],
      ["oc", "cloud_home_bucket_verified", "unchecked", "verified"],
      ["eeur", "cloud_home_bucket_created", "unchecked", "created"],
      ["eeur", "cloud_home_bucket_unusable", "unchecked", "unusable"],
    ]);
  });

  it("appends rows with the region requested and the location R2 reported", async () => {
    mockQuery.mockClear();
    await recordBucketEvents(bucketEvents([], [st("weur", bad)]));
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toMatch(/INSERT INTO compute_resource_events/);
    expect(sql).toMatch(/'cloud_home_bucket'/);
    expect(params[1]).toBe(bucketResourceId("site-vmhome-weur"));
    expect(params[2]).toBe("cloud_home_bucket_unusable");
    expect(JSON.parse(params[7] as string)).toEqual({
      bucket: "site-vmhome-weur",
      account_id: null,
      region_requested: "weur",
      location_reported: "enam",
      jurisdiction_reported: null,
      location_verified: false,
      config_ok: true,
      problems: "R2 reports location enam",
      checked_at: "2026-12-18T05:00:00.000Z",
      bay_id: "bay-0",
    });
  });

  it("a bucket recreated under a verified name is verified anew", () => {
    const events = bucketEvents(
      [st("enam", { account_id: "acct" })],
      [st("enam", { account_id: "acct", created: true })],
    );
    expect(events.map((e) => [e.action, e.old_state, e.new_state])).toEqual([
      ["cloud_home_bucket_created", "unchecked", "created"],
      ["cloud_home_bucket_verified", "unchecked", "verified"],
    ]);
  });

  it("a bucket recreated under a verified name that fails its read-back is created + unusable, never verified", () => {
    const events = bucketEvents(
      [st("enam", { account_id: "acct" })],
      [
        st("enam", {
          account_id: "acct",
          created: true,
          location: "weur",
          location_verified: false,
          problems: ["R2 reports location weur"],
        }),
      ],
    );
    expect(events.map((e) => [e.action, e.old_state, e.new_state])).toEqual([
      ["cloud_home_bucket_created", "unchecked", "created"],
      ["cloud_home_bucket_unusable", "unchecked", "unusable"],
    ]);
  });

  it("a verification in another account (or an unbound cache row) is not a prior one", () => {
    const events = bucketEvents(
      [st("enam", { account_id: "old-account" }), st("weur")],
      [st("enam", { account_id: "acct" }), st("weur", { account_id: "acct" })],
    );
    expect(events.map((e) => [e.status.region, e.action, e.old_state])).toEqual(
      [
        ["enam", "cloud_home_bucket_verified", "unchecked"],
        ["weur", "cloud_home_bucket_verified", "unchecked"],
      ],
    );
  });

  it("a bucket's id is a stable UUID of its name", () => {
    const id = bucketResourceId("site-vmhome-weur");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(bucketResourceId("site-vmhome-weur")).toBe(id);
    expect(bucketResourceId("site-vmhome-eeur")).not.toBe(id);
  });
});

describe("provisioning, before the parent key exists", () => {
  it("creates and verifies the buckets with the admin token, prefix and the setting alone", async () => {
    const { cloudHomeConfigFromSettings } = await import("./config");
    mockSettings = {
      managed_vm_home_provision_buckets: "yes",
      r2_account_id: "acct",
      r2_api_token: "admin-token",
      r2_bucket_prefix: "site",
      // no managed_vm_home_r2_access_key_id yet
    };
    mockQuery.mockClear();
    const r2 = fakeR2();
    const statuses = await refreshVmHomeBuckets({ api: r2.api });
    expect(r2.calls.filter((c) => c.startsWith("create"))).toHaveLength(6);
    expect(statuses.every(bucketUsable)).toBe(true);
    // ... recorded (events, then the cache)
    expect(
      mockQuery.mock.calls.some(([sql]) =>
        `${sql}`.includes("INSERT INTO compute_cloud_home_buckets"),
      ),
    ).toBe(true);
    // but cloud /home isn't usable yet: no parent key, no config, so no
    // credential is minted and no volume placed
    expect(cloudHomeConfigFromSettings(mockSettings)).toBeUndefined();
  });

  it("does nothing unless an admin turned provisioning on", async () => {
    mockSettings = {
      r2_account_id: "acct",
      r2_api_token: "admin-token",
      r2_bucket_prefix: "site",
      managed_vm_home_r2_access_key_id: "parent",
    };
    const r2 = fakeR2();
    expect(await refreshVmHomeBuckets({ api: r2.api })).toEqual([]);
    expect(r2.calls).toEqual([]);
  });
});

describe("the Cloudflare adapter: only an exact, explicit answer verifies", () => {
  const BUCKET = "site-vmhome-weur";
  /** R2's API for one healthy bucket, with `over` replacing results by
   * "METHOD path-suffix"; PUTs are recorded, and applied only if asked */
  function fakeFetch(
    over: Record<string, unknown> = {},
    opts: { applyPuts?: boolean } = {},
  ) {
    const state: Record<string, unknown> = {
      "GET ": { name: BUCKET, location: "WEUR", jurisdiction: "default" },
      "GET /lock": { rules: desiredLockRules() },
      "GET /lifecycle": { rules: desiredLifecycleRules() },
      "GET /domains/managed": { enabled: false, domain: "x.r2.dev" },
      "GET /domains/custom": { domains: [] },
      "GET /sippy": { enabled: false },
      ...over,
    };
    const puts: string[] = [];
    const impl = (async (
      url: string,
      init: { method: string; body?: string },
    ) => {
      const path = decodeURIComponent(
        url.replace(/^.*\/r2\/buckets\/?/, ""),
      ).replace(BUCKET, "");
      if (init.method === "PUT") {
        puts.push(path);
        if (opts.applyPuts) {
          state[`GET ${path}`] = JSON.parse(init.body ?? "{}");
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: {} }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: state[`${init.method} ${path}`],
        }),
      };
    }) as unknown as typeof fetch;
    return {
      api: cloudflareR2Api({ accountId: "a", apiToken: "t", fetchImpl: impl }),
      puts,
    };
  }

  it("(control) a healthy bucket verifies, with nothing to change", async () => {
    const { api, puts } = fakeFetch();
    const s = await ensureVmHomeBucket(api, "site", "weur");
    expect(s.problems).toEqual([]);
    expect(bucketUsable(s)).toBe(true);
    expect(puts).toEqual([]);
  });

  it("a GET naming another bucket isn't this bucket", async () => {
    const { api, puts } = fakeFetch({
      "GET ": {
        name: "site-vmhome-weur-old",
        location: "WEUR",
        jurisdiction: "default",
      },
    });
    const s = await ensureVmHomeBucket(api, "site", "weur");
    expect(bucketUsable(s)).toBe(false);
    expect(s.location_verified).toBe(false);
    expect(s.problems.join()).toMatch(
      /R2 did not return bucket site-vmhome-weur \(it returned site-vmhome-weur-old\)/,
    );
    expect(puts).toEqual([]); // nothing configured on it
  });

  it.each([
    [
      "GET /domains/managed",
      {},
      /didn't say whether the public r2.dev URL is off/,
    ],
    ["GET /domains/custom", {}, /didn't list the bucket's custom domains/],
    ["GET /sippy", {}, /didn't say whether Sippy is off/],
    ["GET /sippy", { enabled: "false" }, /didn't say whether Sippy is off/],
  ])(
    "an answer without the field (%s) is not off",
    async (key, result, problem) => {
      const { api } = fakeFetch({ [key]: result });
      const s = await ensureVmHomeBucket(api, "site", "weur");
      expect(bucketUsable(s)).toBe(false);
      expect(s.problems.join()).toMatch(problem);
    },
  );

  it("a jurisdiction R2 doesn't report is not assumed", async () => {
    const { api } = fakeFetch({ "GET ": { name: BUCKET, location: "WEUR" } });
    const s = await ensureVmHomeBucket(api, "site", "weur");
    expect(bucketUsable(s)).toBe(false);
    expect(s.problems).toContain(`R2 reports no jurisdiction for ${BUCKET}`);
  });

  it("an abort rule on an unrelated prefix only is repaired, and re-read", async () => {
    const unrelated = {
      rules: [
        {
          id: "abort-unrelated",
          enabled: true,
          conditions: { prefix: "unrelated/" },
          abortMultipartUploadsTransition: {
            condition: { type: "Age", maxAge: 86400 },
          },
        },
      ],
    };
    // R2 applies the repair: verified
    const fixed = fakeFetch(
      { "GET /lifecycle": unrelated },
      { applyPuts: true },
    );
    expect(
      bucketUsable(await ensureVmHomeBucket(fixed.api, "site", "weur")),
    ).toBe(true);
    expect(fixed.puts).toEqual(["/lifecycle"]);
    // R2 keeps the old rules: unusable, with the reason
    const stuck = fakeFetch({ "GET /lifecycle": unrelated });
    const bad = await ensureVmHomeBucket(stuck.api, "site", "weur");
    expect(bucketUsable(bad)).toBe(false);
    expect(bad.problems).toContain(
      "no enabled lifecycle rule aborts incomplete multipart uploads in the whole bucket",
    );
  });

  it("a disabled or ageless abort rule doesn't count; R2's default rule does", () => {
    const rule = desiredLifecycleRules()[0];
    expect(lifecycleRuleProblems([{ ...rule, enabled: false }])).toHaveLength(
      1,
    );
    expect(
      lifecycleRuleProblems([
        {
          ...rule,
          abortMultipartUploadsTransition: {
            condition: { type: "Age", maxAge: 0 },
          },
        },
      ]),
    ).toHaveLength(1);
    expect(
      lifecycleRuleProblems([
        {
          id: "Default Multipart Abort Rule",
          enabled: true,
          conditions: {},
          abortMultipartUploadsTransition: {
            condition: { type: "Age", maxAge: 604800 },
          },
        },
      ]),
    ).toEqual([]);
  });
});

describe("a lock rule counts unless it says it is disabled", () => {
  it.each([undefined, null, "false", 0])(
    "enabled: %p is removed, or unusable when R2 keeps it",
    async (enabled) => {
      const odd = { rules: [{ ...OLD_LOCK_RULE, enabled }] };
      expect(lockRuleProblems(odd.rules as any)).toHaveLength(1);
      // stuck: R2 keeps the odd rule
      const stuck = fakeR2({
        ignoreLockPut: true,
        existing: {
          "site-vmhome-enam": { location: "enam", lock: odd.rules as any },
        },
      });
      const bad = await ensureVmHomeBucket(stuck.api, "site", "enam");
      expect(stuck.calls).toContain("lock site-vmhome-enam");
      expect(bucketUsable(bad)).toBe(false);
      expect(bad.problems.join()).toMatch(/Object Lock rule is set/);
      // repaired: R2 removes it
      const fixed = fakeR2({
        existing: {
          "site-vmhome-enam": { location: "enam", lock: odd.rules as any },
        },
      });
      const ok = await ensureVmHomeBucket(fixed.api, "site", "enam");
      expect(fixed.calls).toContain("lock site-vmhome-enam");
      expect(fixed.buckets.get("site-vmhome-enam")!.lock).toEqual([]);
      expect(bucketUsable(ok)).toBe(true);
    },
  );
});
