/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { RootfsImageEntry } from "./rootfs-images";
import { site_settings_conf } from "./db-schema/site-defaults";
import { chooseServerProjectRootfs } from "./rootfs-project-default";

function official(
  id: string,
  opts: Partial<RootfsImageEntry> = {},
): RootfsImageEntry {
  return {
    id,
    image: `cocalc.local/rootfs/${id}`,
    label: id,
    official: true,
    release_id: `release-${id}`,
    ...opts,
  };
}

const TAG = { tags: ["onboarding:default"] };

describe("the image a server fills in for a new project", () => {
  const plain = official("plain", { created: "2026-01-01T00:00:00Z" });
  const newer = official("newer", { created: "2026-06-01T00:00:00Z" });
  const standard = official("other", { tags: ["standard"] });

  it("is the site's tagged image, even if another one is configured", () => {
    expect(
      chooseServerProjectRootfs({
        images: [standard, newer, official("tagged", TAG)],
        siteDefault: newer.image,
      })?.id,
    ).toBe("tagged");
  });

  it("is else the configured default", () => {
    expect(
      chooseServerProjectRootfs({
        images: [standard, newer, plain],
        siteDefault: plain.image,
      })?.id,
    ).toBe("plain");
  });

  it("is else the first in the order of the pages", () => {
    expect(
      chooseServerProjectRootfs({ images: [plain, newer, standard] })?.id,
    ).toBe("other");
    expect(chooseServerProjectRootfs({ images: [plain, newer] })?.id).toBe(
      "newer",
    );
  });

  it.each<[string, Partial<RootfsImageEntry>]>([
    ["not official", { official: false }],
    ["not released", { release_id: undefined }],
    ["hidden", { hidden: true }],
    ["blocked", { blocked: true }],
    ["deprecated", { deprecated: true }],
    ["for GPUs", { gpu: true }],
  ])("is never one that is %s, tagged or configured", (_, opts) => {
    const bad = official("bad", { ...TAG, ...opts });
    expect(
      chooseServerProjectRootfs({ images: [bad], siteDefault: bad.image }),
    ).toBeUndefined();
    expect(
      chooseServerProjectRootfs({
        images: [bad, plain],
        siteDefault: bad.image,
      })?.id,
    ).toBe("plain");
  });

  describe("with the site setting at its own default, the plain base image", () => {
    const siteDefault = site_settings_conf.project_rootfs_default_image.default;
    const base = official("base", {
      image: siteDefault,
      release_id: undefined,
      priority: 1000,
    });

    it("is the next one in the order, not the plain image", () => {
      expect(siteDefault).toBe("buildpack-deps:26.04");
      expect(
        chooseServerProjectRootfs({
          images: [base, plain, standard],
          siteDefault,
        })?.id,
      ).toBe("other");
    });

    it("is nothing if there is no other image", () => {
      expect(
        chooseServerProjectRootfs({ images: [base], siteDefault }),
      ).toBeUndefined();
    });
  });
});
