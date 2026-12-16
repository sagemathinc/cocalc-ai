/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ClaimableMembershipPackage } from "@cocalc/conat/hub/api/purchases";

export const SITE_LICENSE_OFFERS_ID = "membership-site-license-offers";
export const MEMBERSHIPS_CARD_ID = "membership-memberships";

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
