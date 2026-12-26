/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const schedulingMock = jest.fn();
const listMock = jest.fn();
const settingsMock = jest.fn();

jest.mock("@cocalc/server/membership/project-defaults", () => ({
  getMembershipRuntimeSchedulingForAccount: (...args: any[]) =>
    schedulingMock(...args),
}));
jest.mock("@cocalc/server/rootfs/catalog", () => ({
  listVisibleRootfsImages: (...args: any[]) => listMock(...args),
}));
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: (...args: any[]) => settingsMock(...args),
}));

import { getDefaultRootfsWithoutNetwork } from "./default-rootfs";

const OWNER = "6e22d250-68d4-46fb-9851-80fbeaa2d6b6";
const STUDENT = "bdd948ab-8b7c-46d1-8094-35e9c73f84e5";
const IMAGE = { image: "cocalc.local/rootfs/a", image_id: "a" };
const owned = { users: { [OWNER]: { group: "owner" as const } }, course: null };
const course = (type: string, account_id?: string) =>
  ({
    project_id: "18a627d6-a92e-4dde-a71d-8c1d522f7f79",
    path: "a.course",
    type,
    account_id,
  }) as any;

beforeEach(() => {
  schedulingMock.mockReset().mockResolvedValue({ shared_compute_priority: 0 });
  listMock.mockReset().mockResolvedValue({
    images: [
      {
        id: "a",
        image: IMAGE.image,
        label: "a",
        official: true,
        release_id: "r",
      },
    ],
  });
  settingsMock.mockReset().mockResolvedValue({});
});

describe("the default image of a project without internet access", () => {
  it("is chosen if the owner's membership has no internet access", async () => {
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toEqual(IMAGE);
    expect(schedulingMock).toHaveBeenCalledWith(OWNER);
  });

  it.each([
    ["a paid membership", { shared_compute_priority: 1 }],
    [
      "a tier that allows it",
      { shared_compute_priority: 0, project_network: true },
    ],
  ])("isn't touched with %s", async (_, scheduling) => {
    schedulingMock.mockResolvedValue(scheduling);
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toBeNull();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("is chosen if a paid tier forbids internet access", async () => {
    schedulingMock.mockResolvedValue({
      shared_compute_priority: 2,
      project_network: false,
    });
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toEqual(IMAGE);
  });

  it("is chosen for every student project, without asking about the student", async () => {
    schedulingMock.mockResolvedValue({ shared_compute_priority: 3 });
    for (const student of [STUDENT, undefined]) {
      await expect(
        getDefaultRootfsWithoutNetwork({
          ...owned,
          course: course("student", student),
        }),
      ).resolves.toEqual(IMAGE);
    }
    expect(schedulingMock).not.toHaveBeenCalled();
  });

  it("follows the owner for a course's shared project", async () => {
    schedulingMock.mockResolvedValue({ shared_compute_priority: 3 });
    await expect(
      getDefaultRootfsWithoutNetwork({ ...owned, course: course("shared") }),
    ).resolves.toBeNull();
  });

  it("is left alone if there's no answer", async () => {
    listMock.mockResolvedValueOnce({ images: [] });
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toBeNull();
    listMock.mockRejectedValueOnce(new Error("no catalog"));
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toBeNull();
    schedulingMock.mockRejectedValueOnce(new Error("no membership"));
    await expect(getDefaultRootfsWithoutNetwork(owned)).resolves.toBeNull();
  });
});
