/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import type { LroSummary } from "@cocalc/conat/hub/api/lro";
import { publishLroSummary } from "./stream";

const log = getLogger("server:lro:publish-stored");

/**
 * Tell whoever is watching about a state that is already in the database.
 *
 * Never rejects: a lost message is not a failed operation. Without this, a
 * worker that stores "succeeded" and then cannot send the message would take
 * the error for its own and store "failed" over it.
 *
 * Await this only to send the messages of an operation one after the other. If
 * the other side does not answer, that can take about 30 seconds.
 */
export async function publishStoredLroSummary(
  summary?: LroSummary,
): Promise<void> {
  if (!summary) return;
  try {
    await publishLroSummary({
      scope_type: summary.scope_type,
      scope_id: summary.scope_id,
      summary,
    });
  } catch (err) {
    log.warn("failed to publish operation summary", {
      op_id: summary.op_id,
      kind: summary.kind,
      status: summary.status,
      err: `${err}`,
    });
  }
}
