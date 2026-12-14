/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Release approvals: a human admin approves one exact release plan, and a release
runner consumes that approval once before it changes anything.

- The seed bay is the one site-wide authority. Any bay forwards calls there
  over the inter-bay service, carrying the authenticated actor and its bound
  session; the seed re-checks authorization itself.
- create and revoke need an admin with fresh auth and a second factor, from
  the caller's own browser-approved session. An API key or a bearer token can
  never create an approval (there is no session to be fresh). The audit event
  records evidence of that check (./authorize.ts), never the session itself.
- create and consume refuse a binding whose site is not this site (the
  hostname of its configured DNS name).
- consume, get and list need an admin. consume succeeds at most once, only for
  the exact binding, before expiry, and only for the named consumer if the
  approval names one.
- No secret is issued: nothing needs to be stored on disk, in argv or in the
  environment to use an approval.
*/

import type { InterBayReleaseApprovalsApi } from "@cocalc/conat/inter-bay/release-approvals";
import { createInterBayReleaseApprovalsClient } from "@cocalc/conat/inter-bay/release-approvals";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { authorizeAdmin } from "@cocalc/server/accounts/usernames";
import { assertReleaseSite, authorizeFreshAdmin } from "./authorize";
import {
  assertReleaseApprovalAuthority,
  consumeReleaseApprovalLocal,
  createReleaseApprovalLocal,
  getReleaseApprovalLocal,
  listReleaseApprovalsLocal,
  revokeReleaseApprovalLocal,
} from "./store";

export const releaseApprovalSeedControl: InterBayReleaseApprovalsApi = {
  async create({ account_id, session_hash, ...opts }) {
    assertReleaseApprovalAuthority();
    const fresh_auth = await authorizeFreshAdmin(account_id, session_hash);
    await assertReleaseSite(opts.binding?.site);
    return await createReleaseApprovalLocal({
      account_id,
      ...opts,
      fresh_auth,
    });
  },
  async consume({ account_id, approval_id, binding }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    await assertReleaseSite(binding?.site);
    return await consumeReleaseApprovalLocal({
      account_id,
      approval_id,
      binding,
    });
  },
  async revoke({ account_id, session_hash, approval_id, reason }) {
    assertReleaseApprovalAuthority();
    const fresh_auth = await authorizeFreshAdmin(account_id, session_hash);
    return await revokeReleaseApprovalLocal({
      account_id,
      approval_id,
      reason,
      fresh_auth,
    });
  },
  async get({ account_id, approval_id }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    return await getReleaseApprovalLocal({ approval_id });
  },
  async list({ account_id, state, limit }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    return await listReleaseApprovalsLocal({ state, limit });
  },
};

function authority(): InterBayReleaseApprovalsApi {
  const seed = getConfiguredClusterSeedBayId();
  return seed === getConfiguredBayId()
    ? releaseApprovalSeedControl
    : createInterBayReleaseApprovalsClient(getInterBayFabricClient(), seed);
}

export const releaseApprovalApi: InterBayReleaseApprovalsApi = {
  create: (opts) => authority().create(opts),
  consume: (opts) => authority().consume(opts),
  revoke: (opts) => authority().revoke(opts),
  get: (opts) => authority().get(opts),
  list: (opts) => authority().list(opts),
};
