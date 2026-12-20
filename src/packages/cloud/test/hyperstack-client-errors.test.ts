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

describe("complete lists: every page, the count checked", () => {
  const client = () => jest.requireActual("../hyperstack/client");
  const items = (n: number, from: number) =>
    Array.from({ length: n }, (_, k) => ({
      id: from + k,
      name: `r${from + k}`,
    }));
  const reply = (field: string, list: any[], count: number) => ({
    data: { status: true, [field]: list, count },
  });
  const lists = [
    ["getVirtualMachines", "instances", () => client().getVirtualMachines()],
    ["getEnvironments", "environments", () => client().getEnvironments(false)],
    ["getKeyPairs", "keypairs", () => client().getKeyPairs(false)],
    ["searchVolumes", "volumes", () => client().searchVolumes("r")],
  ] as const;

  describe.each(lists)("%s", (_name, field, list) => {
    it("reads every page, asking for each by number", async () => {
      fake.get
        .mockResolvedValueOnce(reply(field, items(100, 0), 103))
        .mockResolvedValueOnce(reply(field, items(3, 100), 103));
      const got = await list();
      expect(got).toHaveLength(103);
      // (the second page is where an item past the first 100 lives: a
      //  conflict there is seen)
      expect(got.map((x: any) => x.id)).toContain(102);
      expect(fake.get.mock.calls.map((c) => c[1]?.params?.page)).toEqual([
        1, 2,
      ]);
    });

    it("an empty list is complete only when the count says so", async () => {
      fake.get.mockResolvedValueOnce(reply(field, [], 0));
      expect(await list()).toEqual([]);
    });

    it.each([
      [
        "a page without its list",
        { data: { status: true, count: 3 } },
        "incomplete",
      ],
      [
        "a page without its count",
        { data: { status: true, [field]: items(3, 0) } },
        "incomplete",
      ],
      [
        "a page whose list isn't a list",
        { data: { status: true, [field]: {}, count: 0 } },
        "incomplete",
      ],
    ])(
      "%s: refused, never taken as empty or complete",
      async (_what, data, message) => {
        fake.get.mockResolvedValueOnce(data);
        await expect(list()).rejects.toThrow(message);
      },
    );

    it("the count changing between pages: refused", async () => {
      fake.get
        .mockResolvedValueOnce(reply(field, items(100, 0), 103))
        .mockResolvedValueOnce(reply(field, items(4, 100), 104));
      await expect(list()).rejects.toThrow("changed while it was read");
    });

    it("an empty page before the count is reached: refused", async () => {
      fake.get
        .mockResolvedValueOnce(reply(field, items(100, 0), 150))
        .mockResolvedValueOnce(reply(field, [], 150));
      await expect(list()).rejects.toThrow("inconsistent");
    });

    it("the same id on two pages (paging ignored or shifted): refused", async () => {
      fake.get
        .mockResolvedValueOnce(reply(field, items(100, 0), 200))
        .mockResolvedValueOnce(reply(field, items(100, 50), 200));
      await expect(list()).rejects.toThrow("twice");
    });

    it("more than the count: refused", async () => {
      fake.get.mockResolvedValueOnce(reply(field, items(5, 0), 3));
      await expect(list()).rejects.toThrow("inconsistent");
    });

    it("an entry without an id: refused", async () => {
      fake.get.mockResolvedValueOnce(reply(field, [{ name: "x" }], 1));
      await expect(list()).rejects.toThrow("without an id");
    });
  });
});
