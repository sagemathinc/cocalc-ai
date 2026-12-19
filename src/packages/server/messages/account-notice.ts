/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import {
  createNotificationEventGraph,
  createNotificationEventGraphInTransaction,
  resolveNotificationTargetHomeBays,
} from "@cocalc/database/postgres/notifications-core";
import { getConfiguredBayId } from "@cocalc/server/bay-config";

const logger = getLogger("server:messages:account-notice");

const DEFAULT_ORIGIN_LABEL = "Messages";

interface SystemMessageNotice {
  from_id: string;
  to_ids: string[];
  subject: string;
  body: string;
  message_id: number;
  operationalIncident?: boolean;
}

type Db = Parameters<typeof createNotificationEventGraphInTransaction>[0]["db"];

/** The account notice of a system message; undefined without targets. */
async function systemMessageNoticeInput(
  opts: SystemMessageNotice,
  db?: Db,
): Promise<
  | Parameters<typeof createNotificationEventGraphInTransaction>[0]["input"]
  | undefined
> {
  const target_account_ids = Array.from(
    new Set(
      (Array.isArray(opts.to_ids) ? opts.to_ids : []).filter(
        (account_id) => `${account_id ?? ""}`.trim() !== "",
      ),
    ),
  );
  if (target_account_ids.length === 0) {
    return undefined;
  }
  const source_bay_id = getConfiguredBayId();
  // (one local SELECT, on `db` when given: it throws for a target without a
  // local, non-deleted account row. Admin alerts draw their recipients from
  // exactly those rows (accounts/admins.ts), so only an account removed
  // concurrently can fail it, and then only that pass: the caller rolls
  // back, backs off and selects the recipients again.)
  const target_home_bays = await resolveNotificationTargetHomeBays({
    account_ids: target_account_ids,
    default_bay_id: source_bay_id,
    db,
  });
  return {
    kind: "account_notice",
    source_bay_id,
    source_project_id: null,
    actor_account_id: opts.from_id,
    origin_kind: "system",
    payload_json: {
      title: opts.subject,
      body_markdown: opts.body,
      severity: opts.operationalIncident ? "error" : "info",
      notice_type: opts.operationalIncident ? "operator_incident" : undefined,
      origin_label: opts.operationalIncident
        ? "Operations"
        : DEFAULT_ORIGIN_LABEL,
      message_id: opts.message_id,
    },
    targets: target_account_ids.map((target_account_id) => ({
      target_account_id,
      target_home_bay_id: target_home_bays[target_account_id],
      dedupe_key: `system-message:${opts.message_id}:${target_account_id}`,
      summary_json: {
        title: opts.subject,
        body_markdown: opts.body,
        severity: opts.operationalIncident ? "error" : "info",
        notice_type: opts.operationalIncident ? "operator_incident" : undefined,
        origin_label: opts.operationalIncident
          ? "Operations"
          : DEFAULT_ORIGIN_LABEL,
        message_id: opts.message_id,
      },
    })),
  };
}

export async function mirrorSystemMessageToAccountNotice(
  opts: SystemMessageNotice,
) {
  const input = await systemMessageNoticeInput(opts);
  if (input == null) return;
  await createNotificationEventGraph(input);
}

/** The account notice of a system message stored in the caller's open
 * transaction (send's `client`): written in that transaction, so the
 * message, its notice and whatever the caller records commit together or
 * not at all. Throws on failure (the caller rolls back). */
export async function mirrorSystemMessageToAccountNoticeInTransaction(
  db: Db,
  opts: SystemMessageNotice,
) {
  const input = await systemMessageNoticeInput(opts, db);
  if (input == null) return;
  await createNotificationEventGraphInTransaction({ db, input });
}

export async function mirrorSystemMessageToAccountNoticeBestEffort(opts: {
  from_id: string;
  to_ids: string[];
  subject: string;
  body: string;
  message_id: number;
  operationalIncident?: boolean;
}) {
  try {
    await mirrorSystemMessageToAccountNotice(opts);
  } catch (err) {
    logger.warn("failed to mirror system message into account notices", {
      from_id: opts.from_id,
      to_ids: opts.to_ids,
      message_id: opts.message_id,
      err: `${err}`,
    });
  }
}
