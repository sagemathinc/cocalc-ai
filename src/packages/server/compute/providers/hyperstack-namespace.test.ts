/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// This site's own namespace on a shared Hyperstack account: the hub binding,
// the account claim, the first-use scan, delimiter-exact names.

const mockSettings: Record<string, any> = {};
let mockBay = "bay-0";
// server_settings rows (the binding)
const mockRows = new Map<string, string>();
// the fake Hyperstack account
const mockAccount = {
  keypairs: [] as any[],
  environments: [] as any[],
  vms: [] as any[],
  volumes: [] as any[],
  imports: [] as any[],
  // how the account treats a second key pair of the same name (both are
  // tested: see "a race to claim")
  duplicates: "reject" as "reject" | "allow",
  // runs once, just before the next import: a competing claim lands
  // between this hub's checks and its import
  race: undefined as undefined | (() => void),
};

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSettings }),
}));
// what the module logs at error level (the stray-key report)
const mockErrors: any[] = [];
jest.mock("@cocalc/backend/logger", () => {
  const actual = jest.requireActual("@cocalc/backend/logger");
  return {
    ...actual,
    __esModule: true,
    default: (name: string) => ({
      ...actual.default(name),
      error: (_message: string, details: any) => mockErrors.push(details),
    }),
  };
});
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => mockBay,
}));
jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: () => ({
    query: async (sql: string, params: any[]) => {
      if (sql.startsWith("SELECT")) {
        const value = mockRows.get(params[0]);
        return { rows: value == null ? [] : [{ value }] };
      }
      if (sql.startsWith("INSERT")) {
        if (mockRows.has(params[0])) return { rowCount: 0 };
        mockRows.set(params[0], params[1]);
        return { rowCount: 1 };
      }
      throw new Error(`unexpected query ${sql}`);
    },
  }),
}));
jest.mock("@cocalc/cloud/hyperstack/client", () => ({
  getKeyPairs: async () => mockAccount.keypairs,
  getEnvironments: async () => mockAccount.environments,
  getVirtualMachines: async () => mockAccount.vms,
  searchVolumes: async (search: string) =>
    mockAccount.volumes.filter((v) => `${v.name}`.includes(search ?? "")),
  importKeyPair: async (key: any) => {
    const race = mockAccount.race;
    mockAccount.race = undefined;
    race?.();
    const stored = {
      ...key,
      environment: { name: key.environment_name },
    };
    if (
      mockAccount.duplicates === "reject" &&
      mockAccount.keypairs.some(
        (k) =>
          `${k.name}`.toLowerCase() === `${key.name}`.toLowerCase() &&
          k.environment?.name === key.environment_name,
      )
    ) {
      throw Object.assign(new Error("key pair name already exists"), {
        status: 409,
      });
    }
    mockAccount.imports.push(key);
    mockAccount.keypairs.push(stored);
    return stored;
  },
}));
jest.mock("@cocalc/cloud/hyperstack/shared", () => ({
  ...jest.requireActual("@cocalc/cloud/hyperstack/shared"),
  ensureEnvironmentNamed: async (name: string) => {
    mockAccount.environments.push({ name });
    return name;
  },
}));

import {
  HYPERSTACK_NAMESPACE_BINDING,
  hyperstackPrefix,
  isUnderHyperstackPrefix,
  requireHyperstackNamespace,
} from "./hyperstack-namespace";
import {
  managedComputeVmProviderName,
  managedComputeVolumeProviderName,
} from "../resource-names";

const savedIdentity = process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
afterAll(() => {
  if (savedIdentity == null) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
  else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = savedIdentity;
});

function reset(namespace = "abcdef", identity = "site-prod") {
  for (const k of Object.keys(mockSettings)) delete mockSettings[k];
  Object.assign(mockSettings, {
    compute_vm_hyperstack_namespace: namespace,
    dns: "cocalc.example",
    hyperstack_api_key: "synthetic-key",
  });
  process.env.COCALC_HYPERSTACK_SITE_IDENTITY = identity;
  mockBay = "bay-0";
  mockRows.clear();
  mockAccount.keypairs = [];
  mockAccount.environments = [];
  mockAccount.vms = [];
  mockAccount.volumes = [];
  mockAccount.imports = [];
  mockErrors.length = 0;
  mockAccount.duplicates = "reject";
  mockAccount.race = undefined;
}

beforeEach(() => reset());

describe("the Hyperstack namespace setting", () => {
  it.each(["", "abc", "ABCDEF", "abc-def", "abcdefghijklm"])(
    "'%s' is refused: nothing is done",
    async (namespace) => {
      reset(namespace);
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        "Hyperstack needs this site's own namespace",
      );
      expect(mockAccount.imports).toEqual([]);
      expect(mockRows.size).toBe(0);
    },
  );

  it("no Hyperstack path needs COCALC_COMPUTE_DEPLOYMENT_ID", async () => {
    const saved = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    try {
      await expect(requireHyperstackNamespace()).resolves.toEqual({
        namespace: "abcdef",
        prefix: "cocalc-hs-abcdef",
      });
    } finally {
      if (saved != null) process.env.COCALC_COMPUTE_DEPLOYMENT_ID = saved;
    }
  });
});

describe("the site identity comes from the hub's environment, never the database", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["malformed", "Site Prod"],
  ])("%s: every operation is refused, nothing done", async (_what, value) => {
    if (value === undefined) delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
    else process.env.COCALC_HYPERSTACK_SITE_IDENTITY = value;
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "COCALC_HYPERSTACK_SITE_IDENTITY",
    );
    expect(mockAccount.imports).toEqual([]);
    expect(mockRows.size).toBe(0);
  });

  it("unset on a hub already bound: refused too", async () => {
    await requireHyperstackNamespace();
    delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "COCALC_HYPERSTACK_SITE_IDENTITY",
    );
  });

  it("a staging hub restored from production (binding, namespace, dns and API key all copied) with its own identity: refused, nothing done", async () => {
    // production's first use: the account claim and the hub binding
    await requireHyperstackNamespace();
    const claim = mockAccount.keypairs[0].public_key;
    const copied = {
      settings: { ...mockSettings },
      rows: new Map(mockRows),
    };
    // the restored copy: every database value is production's
    reset("abcdef", "site-staging");
    Object.assign(mockSettings, copied.settings);
    for (const [k, v] of copied.rows) mockRows.set(k, v);
    mockAccount.keypairs = [
      {
        name: "cocalc-hs-abcdef-owner",
        environment: { name: "cocalc-hs-abcdef-claim" },
        public_key: claim,
      },
    ];
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "is bound to (abcdef, bay-0, site-prod), not (abcdef, bay-0, site-staging)",
    );
    expect(mockAccount.imports).toEqual([]);
    expect(mockRows.get(HYPERSTACK_NAMESPACE_BINDING)).toBe(
      copied.rows.get(HYPERSTACK_NAMESPACE_BINDING),
    );
  });

  it("the same copy without the binding (deleted by hand): the account claim is production's, refused", async () => {
    await requireHyperstackNamespace();
    const claim = mockAccount.keypairs[0].public_key;
    reset("abcdef", "site-staging");
    mockAccount.keypairs = [
      {
        name: "cocalc-hs-abcdef-owner",
        environment: { name: "cocalc-hs-abcdef-claim" },
        public_key: claim,
      },
    ];
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "another site's claim",
    );
    expect(mockAccount.imports).toEqual([]);
    expect(mockRows.size).toBe(0);
  });

  it("(control) production itself, the same values and its own identity: it proceeds", async () => {
    await requireHyperstackNamespace();
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
  });
});

describe("first use", () => {
  it("claims the account and binds the hub, once", async () => {
    await requireHyperstackNamespace();
    expect(mockAccount.imports).toHaveLength(1);
    expect(mockAccount.imports[0]).toMatchObject({
      name: "cocalc-hs-abcdef-owner",
      environment_name: "cocalc-hs-abcdef-claim",
    });
    expect(mockAccount.imports[0].public_key).toMatch(
      /^ssh-ed25519 \S+ cocalc-hs-claim:[0-9a-f]{64}$/,
    );
    expect(JSON.parse(mockRows.get(HYPERSTACK_NAMESPACE_BINDING)!)).toEqual({
      namespace: "abcdef",
      bay_id: "bay-0",
      identity: "site-prod",
    });
    // (later operations check, they don't claim again)
    await requireHyperstackNamespace();
    expect(mockAccount.imports).toHaveLength(1);
  });

  it.each([
    [
      "an environment",
      () =>
        mockAccount.environments.push({ name: "cocalc-hs-abcdef-canada-1" }),
    ],
    [
      "a VM",
      () =>
        mockAccount.vms.push({
          name: "x",
          environment: { name: "cocalc-hs-abcdef-norway-1" },
        }),
    ],
    [
      "a volume",
      () =>
        mockAccount.volumes.push({
          name: "cocalc-hs-abcdef-vol",
          environment: { name: "e" },
        }),
    ],
    [
      "a generically named volume (cocalc-vol-...) in an environment under the prefix",
      () =>
        mockAccount.volumes.push({
          name: "cocalc-vol-0123456789abcdef01234567",
          environment: { name: "cocalc-hs-abcdef-canada-1" },
        }),
    ],
  ])(
    "is refused when the account already holds %s under the prefix: no claim, no binding",
    async (_what, add) => {
      add();
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        "already holds",
      );
      expect(mockAccount.imports).toEqual([]);
      expect(mockRows.size).toBe(0);
    },
  );

  it("is refused when the account has another site's claim", async () => {
    mockAccount.keypairs.push({
      name: "cocalc-hs-abcdef-owner",
      environment: { name: "cocalc-hs-abcdef-claim" },
      public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${"0".repeat(64)}`,
    });
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "another site's claim",
    );
    expect(mockRows.size).toBe(0);
  });
});

describe("a race to claim (both ways Hyperstack may treat a duplicate key pair name)", () => {
  const claimOf = (hash: string, environment = "cocalc-hs-abcdef-claim") => ({
    name: "cocalc-hs-abcdef-owner",
    environment: { name: environment },
    public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${hash}`,
  });
  // this site's claim hash, as its own first use writes it
  async function ownHash(): Promise<string> {
    await requireHyperstackNamespace();
    const hash = mockAccount.keypairs[0].public_key.split(":").pop();
    reset();
    return hash;
  }

  describe.each(["reject", "allow"] as const)("duplicates %s", (duplicates) => {
    beforeEach(() => {
      mockAccount.duplicates = duplicates;
    });

    it("another site claims the same namespace first: refused, no binding, and refused again later", async () => {
      mockAccount.race = () =>
        mockAccount.keypairs.push(claimOf("2".repeat(64)));
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        "nothing was done",
      );
      expect(mockRows.size).toBe(0);
      // (the account is left with the other site's claim, or both: never
      //  this site's alone)
      await expect(requireHyperstackNamespace()).rejects.toThrow(
        /another site's claim/,
      );
      expect(mockRows.size).toBe(0);
    });

    it("another process of this same hub claims first: it proceeds, bound once", async () => {
      const hash = await ownHash();
      mockAccount.duplicates = duplicates;
      mockAccount.race = () => mockAccount.keypairs.push(claimOf(hash));
      await expect(requireHyperstackNamespace()).resolves.toMatchObject({
        prefix: "cocalc-hs-abcdef",
      });
      expect(
        JSON.parse(mockRows.get(HYPERSTACK_NAMESPACE_BINDING)!),
      ).toMatchObject({ identity: "site-prod" });
      // later operations still pass the claim check
      await expect(requireHyperstackNamespace()).resolves.toMatchObject({
        prefix: "cocalc-hs-abcdef",
      });
    });
  });

  it("an import that fails for another reason, with no claim left: refused with the reason", async () => {
    mockAccount.race = () => {
      throw new Error("Hyperstack unavailable");
    };
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      /none found; the claim's import failed: Error: Hyperstack unavailable/,
    );
    expect(mockRows.size).toBe(0);
  });
});

describe("a key named like the claim in ANOTHER environment (Hyperstack accepts it there)", () => {
  const stray = (hash: string) => ({
    id: 4242,
    name: "cocalc-hs-abcdef-owner",
    environment: { name: "someone-elses-env" },
    public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${hash}`,
  });

  it("isn't a claim: first use still claims in the claim environment, and the stray is logged", async () => {
    mockAccount.keypairs.push(stray("3".repeat(64)));
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
    expect(mockAccount.imports).toHaveLength(1);
    expect(mockErrors).toContainEqual(
      expect.objectContaining({
        key_pair_id: 4242,
        environment: "someone-elses-env",
        claim_environment: "cocalc-hs-abcdef-claim",
      }),
    );
  });

  it("added after the claim: later operations proceed (no denial of service), the stray is logged", async () => {
    await requireHyperstackNamespace();
    mockAccount.keypairs.push(stray("3".repeat(64)));
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
    expect(mockErrors.length).toBeGreaterThan(0);
  });

  it("carrying THIS site's hash, it still isn't the claim: a hub whose claim is missing refuses", async () => {
    const hash = await (async () => {
      await requireHyperstackNamespace();
      return mockAccount.keypairs[0].public_key.split(":").pop();
    })();
    mockAccount.keypairs = [stray(hash)];
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "claim on cocalc-hs-abcdef is missing",
    );
  });
});

describe("every later operation", () => {
  beforeEach(async () => {
    await requireHyperstackNamespace();
  });

  it("(control) our binding and our claim: it proceeds", async () => {
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
  });

  it("a missing claim on a hub with recorded use refuses", async () => {
    mockAccount.keypairs = [];
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "claim on cocalc-hs-abcdef is missing",
    );
  });

  it("a claim that isn't this site's refuses", async () => {
    mockAccount.keypairs[0] = {
      ...mockAccount.keypairs[0],
      public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${"1".repeat(64)}`,
    };
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "not this site's",
    );
  });

  it.each([
    [
      "the namespace",
      () => (mockSettings.compute_vm_hyperstack_namespace = "ghijkl"),
    ],
    ["the bay", () => (mockBay = "bay-1")],
    [
      "the site identity in the environment",
      () => (process.env.COCALC_HYPERSTACK_SITE_IDENTITY = "site-other"),
    ],
  ])("a change of %s refuses: nothing is done", async (_what, change) => {
    change();
    await expect(requireHyperstackNamespace()).rejects.toThrow("is bound to");
    expect(mockAccount.imports).toHaveLength(1);
  });
});

describe("delimiter-exact names", () => {
  it("cocalc-hs-abcdef- is not under cocalc-hs-abcdefg, nor the other way", () => {
    expect(
      isUnderHyperstackPrefix(
        "cocalc-hs-abcdefg-canada-1",
        hyperstackPrefix("abcdef"),
      ),
    ).toBe(false);
    expect(
      isUnderHyperstackPrefix(
        "cocalc-hs-abcdef-canada-1",
        hyperstackPrefix("abcdefg"),
      ),
    ).toBe(false);
    expect(
      isUnderHyperstackPrefix(
        "cocalc-hs-abcdef-canada-1",
        hyperstackPrefix("abcdef"),
      ),
    ).toBe(true);
  });

  it("another site's resources under a longer namespace don't block or count as this site's", async () => {
    reset("abcdef");
    mockAccount.environments.push({ name: "cocalc-hs-abcdefg-canada-1" });
    mockAccount.volumes.push({
      name: "cocalc-hs-abcdefg-vol",
      environment: { name: "cocalc-hs-abcdefg-canada-1" },
    });
    await expect(requireHyperstackNamespace()).resolves.toMatchObject({
      prefix: "cocalc-hs-abcdef",
    });
  });
});

describe("GCP and Nebius names don't depend on the Hyperstack namespace", () => {
  const savedDeployment = process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
  afterEach(() => {
    if (savedDeployment == null)
      delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
    else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = savedDeployment;
  });

  it.each([
    ["unset", undefined],
    ["set", "deployment-1"],
  ])(
    "with COCALC_COMPUTE_DEPLOYMENT_ID %s: the same ids give the same names whatever the Hyperstack namespace and identity",
    async (_what, deployment) => {
      if (deployment === undefined)
        delete process.env.COCALC_COMPUTE_DEPLOYMENT_ID;
      else process.env.COCALC_COMPUTE_DEPLOYMENT_ID = deployment;
      const id = "0123456789abcdef0123456789abcdef";
      const names = () => [
        managedComputeVmProviderName(id, "production"),
        managedComputeVolumeProviderName(id, "production"),
        managedComputeVmProviderName(id, "staging"),
        managedComputeVolumeProviderName(id, "staging"),
      ];
      const before = names();
      // (and they are what the deployment setting alone makes them)
      expect(before[0].startsWith("cocalc-vm-")).toBe(deployment === undefined);
      await requireHyperstackNamespace();
      reset("zzzzzz", "site-other");
      expect(names()).toEqual(before);
      delete mockSettings.compute_vm_hyperstack_namespace;
      delete process.env.COCALC_HYPERSTACK_SITE_IDENTITY;
      expect(names()).toEqual(before);
    },
  );

  it("the same ids give the same names with or without it set", async () => {
    const id = "0123456789abcdef0123456789abcdef";
    const names = () => [
      managedComputeVmProviderName(id, "production"),
      managedComputeVolumeProviderName(id, "production"),
      managedComputeVmProviderName(id, "staging"),
      managedComputeVolumeProviderName(id, "staging"),
    ];
    const before = names();
    await requireHyperstackNamespace();
    reset("zzzzzz");
    expect(names()).toEqual(before);
  });
});
