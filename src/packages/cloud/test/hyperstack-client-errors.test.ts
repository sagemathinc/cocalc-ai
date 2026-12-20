/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  getVolumes,
  createVirtualMachines,
  HyperstackApiError,
} from "../hyperstack/client";
import { setHyperstackConfig } from "../hyperstack/config";
import { isAlreadyExists, isHyperstackNotFound } from "../hyperstack/shared";

const fake = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
};
jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => fake },
}));

// axios rejects a non-2xx response with the body in err.response.data
function rejected(status: number, data: object) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });
}

beforeAll(() => setHyperstackConfig({ apiKey: "test-key-not-a-secret" }));
beforeEach(() => jest.clearAllMocks());

describe("Hyperstack API errors", () => {
  it("say plainly that a rejected API key needs replacing, not raw JSON", async () => {
    fake.get.mockRejectedValueOnce(
      rejected(401, {
        status: false,
        message: "Invalid API Key",
        error_reason: "unauthorized",
      }),
    );
    const err = await getVolumes().catch((e) => e);
    expect(err).toBeInstanceOf(HyperstackApiError);
    expect(err.message).toBe(
      "the API key was rejected (Invalid API Key): it may have been revoked or mistyped, so an admin needs to enter a valid Hyperstack API key in the site settings",
    );
    expect(err.message).not.toContain("{");
    expect(err).toMatchObject({ status: 401, error_reason: "unauthorized" });
  });

  it("keep Hyperstack's own message, so not-found and already-exists are still recognized", async () => {
    fake.get.mockRejectedValueOnce(
      rejected(404, {
        status: false,
        message: "Volume not found",
        error_reason: "not_found",
      }),
    );
    const notFound = await getVolumes().catch((e) => e);
    expect(notFound.message).toBe("Volume not found");
    expect(isHyperstackNotFound(notFound)).toBe(true);
    // error_reason is kept on the error: isAlreadyExists checks it
    fake.get.mockRejectedValueOnce(
      rejected(409, {
        status: false,
        message: "Conflict",
        error_reason: "already_exist",
      }),
    );
    expect(isAlreadyExists(await getVolumes().catch((e) => e))).toBe(true);
  });

  it("never put the request's parameters (e.g. a VM's bootstrap data) into the error", async () => {
    fake.post.mockResolvedValueOnce({
      status: 200,
      data: { status: false, message: "Flavor is not available" },
    });
    const err = await createVirtualMachines({
      name: "vm",
      environment_name: "env",
      image_name: "img",
      flavor_name: "n3-RTX-A6000x1",
      key_name: "k",
      user_data: "#!/bin/bash\necho bootstrap-data-marker",
    } as any).catch((e) => e);
    expect(err.message).toBe("Flavor is not available");
    expect(err.message).not.toContain("bootstrap-data-marker");
  });

  it("(control) pass other failures through unchanged", async () => {
    const network = new Error("socket hang up");
    fake.get.mockRejectedValueOnce(network);
    await expect(getVolumes()).rejects.toBe(network);
  });
});

describe("volume list pages", () => {
  it("a page without its volumes list is an error, never an empty page", async () => {
    const { searchVolumes } = jest.requireActual("../hyperstack/client");
    fake.get.mockResolvedValueOnce({ data: { status: true, message: "ok" } });
    await expect(searchVolumes("cocalc-vol-x")).rejects.toThrow(
      "page without volumes",
    );
  });

  it("(control) every page is read until a short one", async () => {
    const { searchVolumes } = jest.requireActual("../hyperstack/client");
    const page = (n: number, from: number) =>
      Array.from({ length: n }, (_, k) => ({ id: from + k, name: "v" }));
    fake.get
      .mockResolvedValueOnce({ data: { status: true, volumes: page(100, 0) } })
      .mockResolvedValueOnce({ data: { status: true, volumes: page(3, 100) } });
    expect(await searchVolumes("v")).toHaveLength(103);
  });
});
