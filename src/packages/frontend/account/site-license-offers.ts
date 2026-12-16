/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { useEffect, useState } from "react";

import type { ClaimableMembershipPackage } from "@cocalc/conat/hub/api/purchases";
import { getClaimableMembershipPackages } from "@cocalc/frontend/purchases/api";

export const SITE_LICENSE_OFFERS_ID = "membership-site-license-offers";

export interface ClaimableOfferSummary {
  // memberships the account can claim or request right now
  count: number;
  // the institution offering them, when they all come from one site license
  institution?: string;
}

function seatStatus(
  row: ClaimableMembershipPackage,
): NonNullable<ClaimableMembershipPackage["seat_status"]> {
  return row.seat_status ?? (row.pending_request_id ? "pending" : "claimable");
}

function institutionName(row: ClaimableMembershipPackage): string | undefined {
  const title = `${row.site_license_name ?? ""}`.trim();
  const organization = `${row.organization_name ?? ""}`.trim();
  return title || organization || undefined;
}

export function summarizeClaimableOffers(
  rows: readonly ClaimableMembershipPackage[],
): ClaimableOfferSummary {
  const open = rows.filter((row) => seatStatus(row) === "claimable");
  const institutions = new Set<string>();
  let unnamed = false;
  for (const row of open) {
    const name = row.kind === "site" ? institutionName(row) : undefined;
    if (name) {
      institutions.add(name);
    } else {
      unnamed = true;
    }
  }
  return {
    count: open.length,
    institution:
      institutions.size === 1 && !unnamed ? [...institutions][0] : undefined,
  };
}

// Loads the memberships this account can claim or request, so the Membership
// page can show them inline instead of behind a button. Keeps the previous
// summary while a refresh is in flight, so the card doesn't flicker.
export function useClaimableOfferSummary(
  accountId: string | undefined,
  refreshToken: number,
): ClaimableOfferSummary {
  const [summary, setSummary] = useState<ClaimableOfferSummary>({ count: 0 });
  useEffect(() => {
    if (!accountId) {
      setSummary({ count: 0 });
      return;
    }
    let canceled = false;
    void (async () => {
      try {
        const rows = await getClaimableMembershipPackages({
          include_claimed_site_license_pools: true,
        });
        if (!canceled) setSummary(summarizeClaimableOffers(rows ?? []));
      } catch {
        // The fallback button still opens the full claim dialog, which
        // reports the error.
        if (!canceled) setSummary({ count: 0 });
      }
    })();
    return () => {
      canceled = true;
    };
  }, [accountId, refreshToken]);
  return summary;
}
