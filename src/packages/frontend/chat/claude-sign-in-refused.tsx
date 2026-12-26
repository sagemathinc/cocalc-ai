/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// A subscription Auto flagged, because Claude refused its sign-in. The mark is
// on the credential, in the account's home bay, so this shows the same in
// every project and on every host.

import type { ExternalCredentialInfo } from "@cocalc/conat/hub/api/system";
import { Icon } from "@cocalc/frontend/components/icon";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import {
  CLAUDE_POOL_EXCLUDED_METADATA_KEY,
  claudeRefusedMark,
  claudeRefusedRetryAt,
} from "@cocalc/util/ai/claude-pool";
import { UI_COLORS } from "@cocalc/util/appearance-palette";

const flagged = {
  fontSize: 12,
  color: UI_COLORS.warning,
  background: UI_COLORS.warningBg,
  border: `1px solid ${UI_COLORS.warning}`,
  borderRadius: 4,
  padding: "4px 6px",
  margin: "4px 0",
} as const;

/** Nothing for a subscription that is not flagged. */
export function ClaudeSignInRefusedNote({
  row,
}: {
  row: Pick<ExternalCredentialInfo, "metadata"> | undefined;
}) {
  const mark = claudeRefusedMark(row?.metadata);
  if (!mark) return null;
  const now = Date.now();
  // No conversation has this name: when any of them may try it.
  const retryAt = claudeRefusedRetryAt(mark, "", now);
  const trying = !!mark.trial && Date.parse(mark.trial.until) > now;
  return (
    <div style={flagged}>
      <div style={{ fontWeight: 600 }}>
        <Icon name="warning" aria-hidden="true" /> Flagged: Claude refused its
        sign-in
      </div>
      <div>
        Since <TimeAgo date={mark.since} />.{" "}
        {row?.metadata?.[CLAUDE_POOL_EXCLUDED_METADATA_KEY] === true ? (
          "Auto does not use it."
        ) : trying ? (
          "Auto leaves it out; one conversation is trying it again now."
        ) : retryAt <= now ? (
          "Auto leaves it out, and tries it again with one of the next turns."
        ) : (
          <>
            Auto leaves it out, and tries it again <TimeAgo date={retryAt} />.
          </>
        )}{" "}
        Reconnecting it clears this.
      </div>
    </div>
  );
}

/** How many of Auto's subscriptions are left out, and which. */
export function ClaudeSignInRefusedCount({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div style={flagged}>
      <Icon name="warning" aria-hidden="true" />{" "}
      {names.length === 1
        ? "1 subscription is flagged and left out"
        : `${names.length} subscriptions are flagged and left out`}
      , because Claude refused the sign-in: {names.join(", ")}.
    </div>
  );
}
