/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const createMock = jest.fn();

jest.mock("@cocalc/server/projects/create", () => ({
  __esModule: true,
  default: (...args: any[]) => createMock(...args),
}));
jest.mock("@cocalc/http-api/lib/account/get-account", () => ({
  __esModule: true,
  default: async () => "account-1",
}));
jest.mock("@cocalc/server/auth/api", () => ({
  getAccountFromApiKey: jest.fn(),
}));
jest.mock("@cocalc/server/api/http-api-key-policy", () => ({
  assertHttpHubApiKeyAllowed: jest.fn(),
}));

import handle from "./create";

async function post(body: Record<string, unknown>) {
  const json = jest.fn();
  await handle({ method: "POST", body, header: () => undefined }, { json });
  return json.mock.calls[0][0];
}

describe("api/v2/projects/create", () => {
  beforeEach(() => {
    createMock.mockReset().mockResolvedValue("project-1");
  });

  it("leaves the image to the server if none is named", async () => {
    await expect(post({ title: "a", rootfs_image: "" })).resolves.toEqual({
      project_id: "project-1",
    });
    expect(createMock).toHaveBeenCalledWith({
      account_id: "account-1",
      title: "a",
      description: undefined,
      rootfs_image: undefined,
      rootfs_image_id: undefined,
    });
  });

  it("passes on a named image", async () => {
    await post({ rootfs_image: " image ", rootfs_image_id: "id" });
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ rootfs_image: "image", rootfs_image_id: "id" }),
    );
  });

  it("refuses an image that isn't a string", async () => {
    await expect(post({ rootfs_image: { a: 1 } })).resolves.toEqual({
      error: "rootfs_image must be a string",
    });
    expect(createMock).not.toHaveBeenCalled();
  });
});
