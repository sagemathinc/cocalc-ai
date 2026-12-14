/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Authorization shared by release approvals and release records.

- authorizeFreshAdmin: an admin whose own transport-bound session has fresh
  auth and a recent second factor. It returns evidence of that check for the
  audit trail: when the session authenticated and verified its second factor,
  the factor level and the primary method. It never returns or records the
  session hash, IP address or user agent.
- releaseSite / assertReleaseSite: the site a release binding names must be
  this site, i.e. the hostname of its configured DNS name. Refuses when the
  DNS name is not configured, so the check can never be skipped silently.
*/

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { requireUuid } from "@cocalc/conat/agents/protocol";
import type { ReleaseFreshAuthEvidence } from "@cocalc/conat/hub/api/release-approvals";
import { releaseSiteFromDns } from "@cocalc/util/release-plan";
import { authorizeAdmin } from "@cocalc/server/accounts/usernames";
import { getClusterAccountById } from "@cocalc/server/inter-bay/accounts";
import { requireDangerousSessionAuth } from "@cocalc/server/conat/api/dangerous-session-auth";

function iso(value: unknown): string | null {
  if (value == null) return null;
  const d = new Date(value as any);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function authorizeFreshAdmin(
  account_id: string,
  session_hash: string | null | undefined,
): Promise<ReleaseFreshAuthEvidence> {
  requireUuid(account_id, "account_id");
  // admin on the account's home bay, and not banned
  await authorizeAdmin(account_id);
  const before = await getClusterAccountById(account_id.toLowerCase());
  // Only the transport-bound session: never a caller-nominated browser.
  if (!session_hash) {
    throw Object.assign(Error("fresh auth is required"), {
      code: "fresh_auth_required",
    });
  }
  // Runs on the account's home bay (delegated there if needed) and returns
  // that bay's session row.
  const session = await requireDangerousSessionAuth({
    account_id,
    session_hash,
    require_second_factor: true,
    allow_actor_impersonation: false,
  });
  // As authorizeAdmin: refuse if the account was rehomed during the check.
  const after = await getClusterAccountById(account_id.toLowerCase());
  if (
    !after ||
    after.banned ||
    after.home_bay_id !== before?.home_bay_id
  ) {
    throw Error("Admin authority changed; retry the operation");
  }
  return {
    authenticated_at: iso(session?.authenticated_at),
    factor_verified_at: iso(session?.factor_verified_at),
    fresh_auth_until: iso(session?.fresh_auth_until),
    factor_level: session?.factor_level ?? null,
    primary_auth_method: session?.primary_auth_method ?? null,
  };
}

export async function releaseSite(): Promise<string> {
  const site = releaseSiteFromDns((await getServerSettings()).dns);
  if (!site) {
    throw Error(
      "this site's DNS name is not configured, so release approvals cannot check their site",
    );
  }
  return site;
}

export async function assertReleaseSite(site: unknown): Promise<void> {
  const here = await releaseSite();
  if (site !== here) {
    throw Object.assign(
      Error(
        `release binding is for site '${site}', but this site is '${here}'`,
      ),
      { code: "release_site_mismatch" },
    );
  }
}
