/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The home bay's answers to other bays' questions about its accounts.

import type { InterBayAccountFactsApi } from "@cocalc/conat/inter-bay/account-facts";
import getPool from "@cocalc/database/pool";
import { isValidUUID } from "@cocalc/util/misc";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { assertAccountHomedHere } from "./home-bay";
import userIsInGroup from "./is-in-group";
import { getAccountProductAccessTrustLocal } from "./trusted-product-access";
import {
  mintSagebrushAdminGrantLocal,
  sagebrushAdminAnswerLocal,
} from "@cocalc/server/sagebrush/admin-grant";

async function assertHomedHere(account_id: string): Promise<void> {
  if (!isValidUUID(account_id)) {
    throw new Error("invalid account_id");
  }
  // Never forward a second time: only the home bay answers.
  await assertAccountHomedHere(account_id);
}

export const accountFactsHome: InterBayAccountFactsApi = {
  async isAdmin({ account_id }) {
    await assertHomedHere(account_id);
    return await userIsInGroup(account_id, "admin");
  },
  async productAccessTrust({ account_id }) {
    await assertHomedHere(account_id);
    return await getAccountProductAccessTrustLocal(account_id);
  },
  async sagebrushAdminMint(opts) {
    await assertHomedHere(opts.account_id);
    return await mintSagebrushAdminGrantLocal(opts);
  },
  async sagebrushAdminAnswer(opts) {
    await assertHomedHere(opts.account_id);
    return await sagebrushAdminAnswerLocal(opts);
  },
  // From this bay's own row, whether or not the account is homed here: a
  // deleted account is homed nowhere, and its home bay's row is the record.
  async accountDeletionState({ account_id }) {
    if (!isValidUUID(account_id)) {
      throw new Error("invalid account_id");
    }
    const { rows } = await getPool().query<{
      deleted: boolean | null;
      home_bay_id: string | null;
      deleted_at: Date | null;
    }>(
      "SELECT deleted, home_bay_id, deleted_at FROM accounts WHERE account_id=$1",
      [account_id],
    );
    if (!rows[0]) return { deleted: false, home_bay_id: null };
    return {
      deleted: rows[0].deleted === true,
      home_bay_id:
        `${rows[0].home_bay_id ?? ""}`.trim() || getConfiguredBayId(),
      deleted_at:
        rows[0].deleted === true && rows[0].deleted_at
          ? new Date(rows[0].deleted_at).toISOString()
          : null,
    };
  },
};
