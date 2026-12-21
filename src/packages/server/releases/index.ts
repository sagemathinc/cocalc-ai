/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Release records: each release's immutable resolved plan and its event
timeline, on the seed bay (the one site-wide authority, as for release
approvals). Other bays forward calls over the inter-bay service; the seed
authorizes every call itself.

- create, get, list and appendEvent need an admin; run events are further
  restricted to the release approval's consumer account (./store.ts).
- approve needs an admin with fresh auth and a second factor from the caller's
  own session. The hub computes the binding from its stored plan, so the
  approver signs exactly the plan hash they were shown, and the approval audit
  records fresh-auth evidence.
- A release must be for this site (the hostname of its configured DNS name).
*/

import type { InterBayReleasesApi } from "@cocalc/conat/inter-bay/releases";
import { createInterBayReleasesClient } from "@cocalc/conat/inter-bay/releases";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { getConfiguredClusterSeedBayId } from "@cocalc/server/cluster-config";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { authorizeAdmin } from "@cocalc/server/accounts/usernames";
import { assertReleaseApprovalAuthority } from "@cocalc/server/release-approvals/store";
import {
  assertReleaseSite,
  authorizeFreshAdmin,
} from "@cocalc/server/release-approvals/authorize";
import {
  appendReleaseEventLocal,
  approveReleaseLocal,
  createReleaseLocal,
  getReleaseLocal,
  listReleasesLocal,
} from "./store";

export const releaseSeedControl: InterBayReleasesApi = {
  async create({ account_id, session_hash: _s, ...opts }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    await assertReleaseSite(opts.site);
    return await createReleaseLocal({ account_id, ...opts });
  },
  async get({ account_id, number }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    return await getReleaseLocal({ number });
  },
  async list({ account_id, limit }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    return await listReleasesLocal({ limit });
  },
  async approve({ account_id, session_hash, ...opts }) {
    assertReleaseApprovalAuthority();
    const fresh_auth = await authorizeFreshAdmin(account_id, session_hash);
    const { release } = await getReleaseLocal({ number: opts.number });
    await assertReleaseSite(release.site);
    const result = await approveReleaseLocal({
      account_id,
      ...opts,
      fresh_auth,
    });
    return { ...result, fresh_auth };
  },
  async appendEvent({ account_id, number, kind, detail }) {
    assertReleaseApprovalAuthority();
    await authorizeAdmin(account_id);
    return await appendReleaseEventLocal({ account_id, number, kind, detail });
  },
};

function authority(): InterBayReleasesApi {
  const seed = getConfiguredClusterSeedBayId();
  return seed === getConfiguredBayId()
    ? releaseSeedControl
    : createInterBayReleasesClient(getInterBayFabricClient(), seed);
}

export const releaseApi: InterBayReleasesApi = {
  create: (opts) => authority().create(opts),
  get: (opts) => authority().get(opts),
  list: (opts) => authority().list(opts),
  approve: (opts) => authority().approve(opts),
  appendEvent: (opts) => authority().appendEvent(opts),
};
