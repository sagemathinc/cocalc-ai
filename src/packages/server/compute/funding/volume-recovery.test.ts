/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";
import * as personalStopped from "./personal-stopped";
import * as volumeFunding from "./volume-funding";
import { recoverTerminalCourseVolumeFunding } from "./volume-recovery";

jest.mock("@cocalc/database/pool", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("@cocalc/server/bay-config", () => ({
  getConfiguredBayId: () => "bay",
}));

const getComputeVolumeById = jest.fn();
jest.mock("../volume-db", () => ({
  getComputeVolumeById: (id: string) => getComputeVolumeById(id),
}));

afterEach(() => jest.restoreAllMocks());

/** a deleted volume whose funding isn't settled yet */
const deleted = (binding: object | undefined) =>
  ({
    id: "volume",
    owner_account_id: "owner",
    owning_bay_id: "bay",
    deleted_at: new Date(),
    metadata: {
      billing: {
        course_funding: {
          source: { payer_account_id: "payer" },
          funding_epoch: "epoch",
          binding,
        },
      },
    },
  }) as any;

describe("the settlement of a deleted volume's funding", () => {
  const recover = async (row: any, ended = false) => {
    getComputeVolumeById.mockResolvedValue(row);
    jest.mocked(getPool).mockReturnValue({
      query: jest.fn(async () => ({ rows: [row] })),
    } as any);
    const end = jest
      .spyOn(personalStopped, "endPersonalVolumeFunding")
      .mockResolvedValue(ended);
    const meter = jest
      .spyOn(volumeFunding, "meterCourseVolume")
      .mockResolvedValue(undefined);
    await recoverTerminalCourseVolumeFunding();
    return { end, meter };
  };
  const binding = (kind: string) => ({
    payer_account_id: "payer",
    source: { kind },
  });

  it("a course's: settled without asking whether its owner's agreement ends", async () => {
    const row = deleted(binding("course"));
    const { end, meter } = await recover(row);
    expect(end).not.toHaveBeenCalled();
    expect(meter.mock.calls).toEqual([[row]]);
  });

  it.each([true, false])(
    "its owner's: settled only if the agreement couldn't be ended (%s)",
    async (ended) => {
      const row = deleted(binding("personal"));
      const { end, meter } = await recover(row, ended);
      expect(end.mock.calls).toEqual([["volume"]]);
      expect(meter.mock.calls).toEqual(ended ? [] : [[row]]);
    },
  );
});
