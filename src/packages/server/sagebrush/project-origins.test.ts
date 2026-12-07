let setting: string | undefined;

jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: async () => ({ sagebrush_origins: setting }),
}));

import {
  assertSagebrushInProjectsEnabled,
  expectedSagebrushOrigin,
  SAGEBRUSH_OFF,
} from "./project-origins";
import { sagebrushProjectLabel } from "@cocalc/util/sagebrush-project-origin";

const PROJECT = "252d2640-3c43-49b0-bc34-7aa215908f38";

describe("Sagebrush in projects: allowlist and kill switch", () => {
  it("refuses with SAGEBRUSH_OFF while the setting is blank", async () => {
    for (const value of [undefined, "", "   "]) {
      setting = value;
      await expect(assertSagebrushInProjectsEnabled()).rejects.toMatchObject({
        code: SAGEBRUSH_OFF,
      });
      await expect(expectedSagebrushOrigin(PROJECT)).rejects.toMatchObject({
        code: SAGEBRUSH_OFF,
      });
    }
  });

  it("refuses a malformed setting the same way, rather than deriving a wrong origin", async () => {
    setting = "https://sagebrushusercontent.com";
    await expect(assertSagebrushInProjectsEnabled()).rejects.toMatchObject({
      code: SAGEBRUSH_OFF,
    });
  });

  it("derives the project's exact origin when the setting is on", async () => {
    setting = "sagebrushusercontent.com";
    await expect(assertSagebrushInProjectsEnabled()).resolves.toBe(
      "sagebrushusercontent.com",
    );
    await expect(expectedSagebrushOrigin(PROJECT)).resolves.toBe(
      `https://${sagebrushProjectLabel(PROJECT)}.sagebrushusercontent.com`,
    );
  });
});
