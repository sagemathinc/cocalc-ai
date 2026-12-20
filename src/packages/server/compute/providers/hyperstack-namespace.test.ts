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
};

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ ...mockSettings }),
}));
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
    mockAccount.imports.push(key);
    mockAccount.keypairs.push(key);
    return key;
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

function reset(namespace = "abcdef", site = "cocalc.example") {
  for (const k of Object.keys(mockSettings)) delete mockSettings[k];
  Object.assign(mockSettings, {
    compute_vm_hyperstack_namespace: namespace,
    dns: site,
  });
  mockBay = "bay-0";
  mockRows.clear();
  mockAccount.keypairs = [];
  mockAccount.environments = [];
  mockAccount.vms = [];
  mockAccount.volumes = [];
  mockAccount.imports = [];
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
      site: "cocalc.example",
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
      public_key: `ssh-ed25519 AAAA cocalc-hs-claim:${"0".repeat(64)}`,
    });
    await expect(requireHyperstackNamespace()).rejects.toThrow(
      "another site's claim",
    );
    expect(mockRows.size).toBe(0);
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
      "the site name (e.g. a staging hub restored from production)",
      () => (mockSettings.dns = "staging.example"),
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
