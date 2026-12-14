/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A team membership seat reserved for this account's verified email address
(e.g. a course's TAs, assigned from a pasted email list) gives no membership
until it is claimed.  Without this banner the only way to claim it is a
dialog under Settings, Membership that its holder has no reason to open.
*/

import { Alert, Button, Space } from "antd";
import { useEffect, useState } from "react";

import type { ClaimableMembershipPackage } from "@cocalc/conat/hub/api/purchases";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import {
  claimMembershipPackageSeat,
  getClaimableMembershipPackages,
} from "@cocalc/frontend/purchases/api";

const REFRESH_MS = 10 * 60 * 1000;

export function isReservedTeamSeat(row: ClaimableMembershipPackage): boolean {
  return (
    row.kind === "team" &&
    row.reason === "email-assignment" &&
    (row.seat_status ?? "claimable") === "claimable"
  );
}

export function ReservedSeatBanner() {
  const accountId = useTypedRedux("account", "account_id");
  const isLoggedIn = useTypedRedux("account", "is_logged_in");
  const impersonation = useTypedRedux("account", "impersonation");
  const [seats, setSeats] = useState<ClaimableMembershipPackage[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [claiming, setClaiming] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setSeats([]);
    if (!isLoggedIn || !accountId || impersonation != null) return;
    let canceled = false;
    const load = async () => {
      try {
        const rows = await getClaimableMembershipPackages({});
        if (!canceled) setSeats(rows.filter(isReservedTeamSeat));
      } catch {
        // best effort: the seat can still be claimed under Settings
      }
    };
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    void load();
    const interval = setInterval(() => void load(), REFRESH_MS);
    window.addEventListener("cocalc:membership-changed", load);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      canceled = true;
      clearInterval(interval);
      window.removeEventListener("cocalc:membership-changed", load);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [accountId, isLoggedIn, impersonation]);

  const visible = seats.filter((seat) => !hidden.has(seat.package_id));
  if (visible.length === 0) return null;
  const seat = visible[0];
  const tier = `${seat.membership_class ?? ""}`.trim();

  async function claim() {
    setClaiming(seat.package_id);
    setError("");
    try {
      await claimMembershipPackageSeat({ package_id: seat.package_id });
      setHidden((current) => new Set([...current, seat.package_id]));
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    } catch (err) {
      setError(`${err}`);
    } finally {
      setClaiming("");
    }
  }

  return (
    <Alert
      type="info"
      showIcon
      banner
      style={{ marginBottom: "10px", paddingBlock: "6px" }}
      title={`A${tier ? ` ${tier}` : ""} membership seat is reserved for ${seat.matched_email_address}. Claim it to start using it.`}
      description={error || undefined}
      action={
        <Space>
          <Button
            size="small"
            type="primary"
            loading={claiming === seat.package_id}
            onClick={() => void claim()}
          >
            Claim seat
          </Button>
          <Button
            size="small"
            onClick={() =>
              setHidden((current) => new Set([...current, seat.package_id]))
            }
          >
            Later
          </Button>
        </Space>
      }
    />
  );
}
