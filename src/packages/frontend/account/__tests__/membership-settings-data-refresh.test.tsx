/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { act, renderHook, waitFor } from "@testing-library/react";

import { useMembershipSettingsData } from "../membership-settings-data";

const api = jest.fn();
const getClaimableMembershipPackages = jest.fn();
const getMembershipDetails = jest.fn();
let accountId = "account-1";

jest.mock("@cocalc/frontend/app-framework", () => {
  const React = jest.requireActual("react");
  return {
    useTypedRedux: () => accountId,
    useAsyncEffect: (effect: any, dependencies: unknown[]) => {
      React.useEffect(() => {
        let mounted = true;
        void effect(() => mounted);
        return () => {
          mounted = false;
        };
      }, dependencies);
    },
  };
});

jest.mock("@cocalc/frontend/client/api", () => ({
  __esModule: true,
  default: (...args: unknown[]) => api(...args),
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        purchases: {
          getMembershipDetails: (...args: unknown[]) =>
            getMembershipDetails(...args),
        },
      },
    },
  },
}));

jest.mock("@cocalc/frontend/purchases/api", () => ({
  getClaimableMembershipPackages: (...args: unknown[]) =>
    getClaimableMembershipPackages(...args),
}));

jest.mock("../membership-usage-events", () => ({
  dispatchMembershipDetailsRefreshed: jest.fn(),
}));

describe("useMembershipSettingsData refresh events", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.mockImplementation(async (endpoint: string) => {
      if (endpoint === "purchases/get-membership-tiers") {
        return { tiers: [] };
      }
      return { class: "free", source: "free" };
    });
    getMembershipDetails.mockResolvedValue({
      candidates: [],
      selected: { class: "free", source: "free" },
    });
    getClaimableMembershipPackages.mockResolvedValue([]);
    accountId = "account-1";
  });

  it("reloads membership details when membership changes elsewhere", async () => {
    renderHook(() => useMembershipSettingsData());
    await waitFor(() => expect(getMembershipDetails).toHaveBeenCalledTimes(1));

    act(() => {
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    });

    await waitFor(() => expect(getMembershipDetails).toHaveBeenCalledTimes(2));
  });

  it("reloads claimable packages on cocalc:membership-changed", async () => {
    getClaimableMembershipPackages.mockResolvedValueOnce([
      { kind: "site", package_id: "pool-1", seat_status: "claimable" },
    ]);
    const { result } = renderHook(() => useMembershipSettingsData());
    await waitFor(() =>
      expect(result.current.claimablePackages[0]?.seat_status).toBe(
        "claimable",
      ),
    );
    const version = result.current.dataVersion;

    getClaimableMembershipPackages.mockResolvedValueOnce([
      { kind: "site", package_id: "pool-1", seat_status: "pending" },
    ]);
    act(() => {
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    });

    await waitFor(() =>
      expect(result.current.claimablePackages[0]?.seat_status).toBe("pending"),
    );
    expect(result.current.dataVersion).toBeGreaterThan(version);
  });

  it("never exposes one account's claimables for another account", async () => {
    getClaimableMembershipPackages.mockResolvedValueOnce([
      { kind: "site", package_id: "pool-a", seat_status: "claimable" },
    ]);
    const { result, rerender } = renderHook(() => useMembershipSettingsData());
    await waitFor(() =>
      expect(result.current.claimablePackages).toHaveLength(1),
    );

    let resolveB: (rows: unknown[]) => void = () => {};
    getClaimableMembershipPackages.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveB = resolve;
      }),
    );
    accountId = "account-2";
    rerender();

    expect(result.current.account_id).toBe("account-2");
    expect(result.current.claimablePackages).toEqual([]);

    await act(async () => {
      resolveB([
        { kind: "site", package_id: "pool-b", seat_status: "claimable" },
      ]);
    });
    await waitFor(() =>
      expect(result.current.claimablePackages[0]?.package_id).toBe("pool-b"),
    );
  });
});
