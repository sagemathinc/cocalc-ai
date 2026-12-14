import { PROVIDERS } from "../registry";

describe("cloud registry", () => {
  it("has no Hyperstack project-host provider (managed compute VMs only)", () => {
    expect(PROVIDERS.hyperstack).toBeUndefined();
  });

  it("advertises shared scratch disk support only for implemented providers", () => {
    expect(PROVIDERS.gcp?.capabilities.sharedScratchDisk).toMatchObject({
      supported: true,
      growable: true,
      autoGrowable: true,
    });
    expect(
      PROVIDERS.gcp?.capabilities.sharedScratchDisk?.disk_types.find(
        (entry) => entry.value === "balanced",
      )?.durability,
    ).toBe("replicated");
    expect(
      PROVIDERS.gcp?.capabilities.sharedScratchDisk?.disk_types.map(
        (entry) => entry.value,
      ),
    ).not.toContain("standard");
    expect(PROVIDERS.nebius?.capabilities.sharedScratchDisk).toMatchObject({
      supported: true,
      growable: true,
      autoGrowable: false,
    });
    expect(
      PROVIDERS.nebius?.capabilities.sharedScratchDisk?.disk_types.find(
        (entry) => entry.value === "balanced",
      )?.durability,
    ).toBe("single-copy");
    expect(PROVIDERS.lambda?.capabilities.sharedScratchDisk).toBeUndefined();
  });
});
