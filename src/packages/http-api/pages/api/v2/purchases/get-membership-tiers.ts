/*
Return membership tier configuration for the store UI.
*/

import getAccountId from "@cocalc/http-api/lib/account/get-account";
import userIsInGroup from "@cocalc/server/accounts/is-in-group";
import { getSeedMembershipTiers } from "@cocalc/server/membership/tiers";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { isIncludedAiEnabled } from "@cocalc/util/ai/included-ai";
import { buildMembershipTierPresentation } from "@cocalc/util/membership-tier-presentation";

export default async function handle(req, res) {
  try {
    res.json(await get(req));
  } catch (err) {
    res.json({ error: `${err.message}` });
    return;
  }
}

async function get(req) {
  const account_id = await getAccountId(req);
  const isAdmin =
    account_id != null ? await userIsInGroup(account_id, "admin") : false;
  const tiers = await getSeedMembershipTiers({ includeDisabled: isAdmin });
  const visibleTiers =
    account_id != null
      ? tiers
      : tiers.filter(
          (tier) =>
            tier.store_visible ||
            tier.team_visible ||
            tier.course_store_visible,
        );
  // AI is presented as included only while the site funds it.
  const includedAi = isIncludedAiEnabled(
    (await getServerSettings()).site_funded_codex_enabled,
  );
  return {
    tiers: visibleTiers.map((tier) => ({
      ...tier,
      presentation: buildMembershipTierPresentation(tier, { includedAi }),
    })),
  };
}
