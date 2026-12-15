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
import { useEffect, useRef, useState } from "react";

import type { ClaimableMembershipPackage } from "@cocalc/conat/hub/api/purchases";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import {
  claimMembershipPackageSeat,
  getClaimableMembershipPackages,
} from "@cocalc/frontend/purchases/api";

// Like the site-license claim banner: at most one load per REFRESH_MS, unless
// membership changed.
export const RESERVED_SEAT_REFRESH_MS = 10 * 60 * 1000;

export function isReservedTeamSeat(row: ClaimableMembershipPackage): boolean {
  return (
    row.kind === "team" &&
    row.reason === "email-assignment" &&
    (row.seat_status ?? "claimable") === "claimable"
  );
}

function errorText(err: unknown): string {
  return `${(err as Error)?.message ?? err}`.replace(/^Error:\s*/, "");
}

export function ReservedSeatBanner() {
  const accountId = useTypedRedux("account", "account_id");
  const isLoggedIn = useTypedRedux("account", "is_logged_in");
  const impersonation = useTypedRedux("account", "impersonation");
  // Everything below belongs to one account: shown only for that account,
  // so nothing of a previous account (logout, switch, impersonation) shows.
  const [data, setData] = useState<{
    accountId: string;
    rows: ClaimableMembershipPackage[];
  }>();
  const [local, setLocal] = useState<{
    accountId: string;
    hidden: string[];
    claiming: string;
    error: string;
  }>();
  const requestRef = useRef(0);

  const active = !!isLoggedIn && !!accountId && impersonation == null;

  useEffect(() => {
    if (!active) return;
    let canceled = false;
    let inFlight = false;
    let forceAfterFlight = false;
    let loadedAt = 0;
    const load = async (force = false) => {
      if (canceled) return;
      if (inFlight) {
        forceAfterFlight ||= force;
        return;
      }
      if (!force && Date.now() < loadedAt + RESERVED_SEAT_REFRESH_MS) return;
      inFlight = true;
      const request = ++requestRef.current;
      try {
        const rows = await getClaimableMembershipPackages({});
        if (!canceled && request === requestRef.current) {
          setData({ accountId, rows: rows.filter(isReservedTeamSeat) });
        }
      } catch {
        // best effort: the seat can still be claimed under Settings
      } finally {
        loadedAt = Date.now();
        inFlight = false;
        if (forceAfterFlight) {
          forceAfterFlight = false;
          void load(true);
        }
      }
    };
    const onMembershipChanged = () => void load(true);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    const tick = () => {
      // no work in a background tab; the next visibility change catches up
      if (!document.hidden) void load();
    };
    void load(true);
    const interval = setInterval(tick, RESERVED_SEAT_REFRESH_MS);
    window.addEventListener("cocalc:membership-changed", onMembershipChanged);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      canceled = true;
      clearInterval(interval);
      window.removeEventListener(
        "cocalc:membership-changed",
        onMembershipChanged,
      );
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, accountId]);

  // Where focus goes after Claim seat or Later removes the focused button:
  // the next reserved seat's Claim button, or else a status line that stays.
  const claimRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const [afterAction, setAfterAction] = useState<{
    accountId: string;
    message: string;
  }>();

  const loaded = active && data?.accountId === accountId;
  const mine =
    local?.accountId === accountId
      ? local
      : { accountId: accountId ?? "", hidden: [], claiming: "", error: "" };
  const seat = loaded
    ? data!.rows.find((row) => !mine.hidden.includes(row.package_id))
    : undefined;

  // A one-shot focus request, made by Claim or Later and consumed by the next
  // render: a later reload or an account switch never moves focus.
  const pendingFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (pendingFocusRef.current !== accountId) {
      pendingFocusRef.current = null;
      return;
    }
    pendingFocusRef.current = null;
    if (seat != null) {
      claimRef.current?.focus();
    } else {
      statusRef.current?.focus();
    }
  }, [afterAction, seat?.package_id, accountId]);

  if (!loaded) return null;
  // Every change starts from the CURRENT state of this account, so an action
  // finishing later (a claim) never drops another one (a Later).
  const update = (change: (current: typeof mine) => Partial<typeof mine>) =>
    setLocal((current) => {
      const base = current?.accountId === accountId ? current : mine;
      return { ...base, ...change(base) };
    });
  const hide = (package_id: string, message: string) => {
    update((current) => ({
      hidden: current.hidden.includes(package_id)
        ? current.hidden
        : [...current.hidden, package_id],
    }));
    pendingFocusRef.current = accountId!;
    setAfterAction({ accountId: accountId!, message });
  };

  if (seat == null) {
    return afterAction?.accountId === accountId ? (
      <div
        ref={statusRef}
        role="status"
        tabIndex={-1}
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          overflow: "hidden",
          clip: "rect(0 0 0 0)",
        }}
      >
        {afterAction.message}
      </div>
    ) : null;
  }
  const tier = `${seat.membership_class ?? ""}`.trim();

  async function claim(seat: ClaimableMembershipPackage) {
    update(() => ({ claiming: seat.package_id, error: "" }));
    try {
      await claimMembershipPackageSeat({ package_id: seat.package_id });
      update(() => ({ claiming: "" }));
      hide(seat.package_id, "Membership seat claimed.");
      window.dispatchEvent(new Event("cocalc:membership-changed"));
    } catch (err) {
      update(() => ({ claiming: "", error: errorText(err) }));
    }
  }

  return (
    <Alert
      type="info"
      showIcon
      banner
      style={{ marginBottom: "10px", paddingBlock: "6px" }}
      title={`A${tier ? ` ${tier}` : ""} membership seat is reserved for ${seat.matched_email_address}. Claim it to start using it.`}
      description={mine.error || undefined}
      action={
        <Space>
          <Button
            ref={claimRef}
            size="small"
            type="primary"
            loading={mine.claiming === seat.package_id}
            onClick={() => void claim(seat)}
          >
            Claim seat
          </Button>
          <Button
            size="small"
            onClick={() =>
              hide(seat.package_id, "Reserved seat hidden until later.")
            }
          >
            Later
          </Button>
        </Space>
      }
    />
  );
}
