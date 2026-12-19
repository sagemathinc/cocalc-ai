/*
Send an internal message via cocalc's internal messaging system.
*/

import { join } from "path";
import { getLogger } from "@cocalc/backend/logger";
import getPool from "@cocalc/database/pool";
import type { PoolClient } from "@cocalc/database/pool";
import { updateUnreadMessageCount } from "@cocalc/database/postgres/changefeed/messages";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import isValidAccount from "@cocalc/server/accounts/is-valid-account";
import { getUser } from "@cocalc/server/purchases/statements/email-statement";
import type { Message } from "@cocalc/util/db-schema/messages";
import {
  mirrorSystemMessageToAccountNotice,
  mirrorSystemMessageToAccountNoticeBestEffort,
  mirrorSystemMessageToAccountNoticeInTransaction,
} from "./account-notice";
import { getSupportAccountId } from "./support-account";
import siteUrl from "@cocalc/server/hub/site-url";

const logger = getLogger("server:messages:send");

export async function name(account_id: string) {
  const { name: name0, email_address } = await getUser(account_id);
  return `${name0} <${email_address}>`;
}

export default async function send({
  to_ids,
  from_id,
  subject,
  body,
  reply_id,
  dedupMinutes,
  dedupBySubject,
  requireAccountNoticeDelivery,
  operationalIncident,
  client,
}: {
  // account_id's of user (or users) to send the message to.
  to_ids: string[];
  // message comes from this -- if not set, then the support_account_id in server settings
  // is used and dedupMinutes is set to 60 (if not given).  If support account is not setup
  // then it gets automatically created.
  from_id?: string;
  // short plain text formatted subject
  subject: string;
  // longer markdown formatted body
  body: string;
  // optional message id to reply to.  We do NOT enforce any consistency on the subject
  // being the same as what is being replied to, to avoid subtle security model issues.
  reply_id?: number;
  // if given and nonzero, attempts to send an identical message (with identical from and to)
  // within this interval of time is ignored.  Very useful for system notifications.
  dedupMinutes?: number;
  // Ignore body differences when checking for a recent duplicate. This is
  // useful for alerts whose diagnostics vary across control-plane workers.
  dedupBySubject?: boolean;
  // Wait for the durable notification event to be created. Use this for
  // required operational notices whose delivery failure must be observable.
  requireAccountNoticeDelivery?: boolean;
  // Classify a named operator's incident for immediate critical-lane email.
  // Only internal system messages may set this flag.
  operationalIncident?: boolean;
  // Store the message in this client's open transaction, so it exists only
  // if the caller's transaction commits (e.g. with the caller's own record
  // that it was sent, for exactly-once delivery). The dedup lookup uses it
  // too, and a system message's account notice is written in it as well
  // (durably, with the message). After the commit the caller calls
  // afterMessageCommitted(id) (unread counts).
  client?: PoolClient;
}) {
  logger.debug("send a message");
  const isInternalSystemMessage = !from_id;
  if (operationalIncident && !isInternalSystemMessage) {
    throw Error("operational incidents must be internal system messages");
  }
  if (client && requireAccountNoticeDelivery) {
    throw Error(
      "requireAccountNoticeDelivery doesn't apply to a message stored in the caller's transaction: its account notice is written in that transaction",
    );
  }
  if (operationalIncident && !requireAccountNoticeDelivery) {
    throw Error(
      "operational incidents require durable account notice delivery",
    );
  }
  if (to_ids?.length == 0) {
    // nothing to do
    return;
  }
  for (const account_id of to_ids) {
    // validate targets
    if (!(await isValidAccount(account_id))) {
      throw Error(`invalid account_id -- ${account_id}`);
    }
  }
  // validate sender -- if not given, assumed internal and tries to send
  // from support or an admin
  if (!from_id) {
    from_id = await getSupportAccountId();
    dedupMinutes = dedupMinutes ?? 5 * 60;
  }
  if (!from_id) {
    // this should be impossible, but just in case.
    from_id = to_ids[0];
  }
  if (!(await isValidAccount(from_id))) {
    throw Error(`invalid from_id account_id -- ${from_id}`);
  }

  const pool = getPool();
  let thread_id;
  if (reply_id) {
    const { rows: replyRows } = await pool.query(
      "SELECT thread_id FROM messages WHERE id=$1",
      [reply_id],
    );
    if (replyRows.length == 0) {
      // no-op: message no longer exists; maybe deleted
      thread_id = null;
    } else {
      thread_id = replyRows[0].thread_id ?? reply_id;
    }
  }

  if (dedupMinutes) {
    const id = await getRecentMessage({
      to_ids,
      from_id,
      subject,
      body,
      thread_id,
      maxAgeMinutes: dedupMinutes,
      dedupBySubject,
      client,
    });
    if (id != null) {
      logger.debug(`message is duplicate of id=${id}`);
      if (isInternalSystemMessage && requireAccountNoticeDelivery) {
        await mirrorSystemMessageToAccountNotice({
          from_id,
          to_ids,
          subject,
          body,
          message_id: id,
          operationalIncident,
        });
      }
      return id;
    }
  }

  // create the message
  const { rows } = await (client ?? pool).query(
    "INSERT INTO messages(from_id,to_ids,subject,body,system_notice,sent,thread_id) VALUES($1,$2,$3,$4,$5,NOW(),$6) RETURNING id",
    [from_id, to_ids, subject, body, isInternalSystemMessage, thread_id],
  );
  const { id } = rows[0];
  if (client) {
    // (a new message only: a duplicate already has its notice)
    if (isInternalSystemMessage) {
      await mirrorSystemMessageToAccountNoticeInTransaction(client, {
        from_id,
        to_ids,
        subject,
        body,
        message_id: id,
      });
    }
    return id;
  }
  if (process.env.COCALC_TEST_MODE) {
    // In testing mode, we also push emails into an in-memory list.  The test framework can then check to see
    // what happened, reset it, etc.  Testing could alternatively look in the database, but this is simpler,
    // synchronous (instead of async) and much faster.
    testMessages.push({ id, from_id, to_ids, subject, body, thread_id });
  }

  updateUnread(to_ids); // don't block on this...
  if (isInternalSystemMessage) {
    const mirror = {
      from_id,
      to_ids,
      subject,
      body,
      message_id: id,
      operationalIncident,
    };
    if (requireAccountNoticeDelivery) {
      await mirrorSystemMessageToAccountNotice(mirror);
    } else {
      void mirrorSystemMessageToAccountNoticeBestEffort(mirror);
    }
  }
  return id;
}

/** For a message stored in the caller's transaction (send's `client`),
 * after the commit: the unread counts (its account notice was written in
 * the transaction). Never throws. */
export async function afterMessageCommitted(id: number): Promise<void> {
  try {
    const { rows } = await getPool().query(
      "SELECT from_id, to_ids, subject, body, thread_id FROM messages WHERE id=$1",
      [id],
    );
    const message = rows[0];
    if (!message) return;
    if (process.env.COCALC_TEST_MODE) {
      testMessages.push({ id, ...message });
    }
    updateUnread(message.to_ids ?? []);
  } catch (err) {
    logger.debug(`after a committed message: ${err}`);
  }
}

async function updateUnread(account_ids) {
  for (const account_id of account_ids) {
    try {
      await updateUnreadMessageCount({ account_id });
    } catch (err) {
      logger.debug(`issue updating unread message count: ${err}`);
    }
  }
}

export async function support() {
  const { help_email, site_name } = await getServerSettings();
  const help = help_email
    ? ` email us at [${help_email}](mailto:${help_email}), `
    : "";
  return `\n\n---\n\nThank you for using and supporting ${site_name}! If you have questions, reply to this message, ${help}
or [create a support ticket](${await url("support", "new")}).\n\n---\n\n`;
}

// Given a URL like /support/new, this returns something like https://cocalc.ai/support/new,
// but for this site.   url("support", "new")
export async function url(...args) {
  return await siteUrl(join(...args.map((x) => `${x}`)));
}

export const testMessages: Message[] = [];
export async function resetTestMessages() {
  testMessages.length = 0;
}

// We implement this as a database query instead of in memory TTL cache,
// since we need it to work across potentially many servers.
export async function getRecentMessage({
  to_ids,
  from_id,
  subject,
  body,
  thread_id,
  maxAgeMinutes,
  dedupBySubject = false,
  client,
}: {
  to_ids: string[];
  from_id: string;
  subject: string;
  body: string;
  thread_id?: number | null;
  maxAgeMinutes: number;
  dedupBySubject?: boolean;
  client?: PoolClient;
}): Promise<number | undefined> {
  const pool = client ?? getPool();
  const query = `
  SELECT id FROM messages where
      to_ids=$1 AND from_id=$2 AND subject=$3 AND
      ($6::boolean OR body=$4) AND coalesce(thread_id,0)=$5 AND
      sent >= NOW()-($7::double precision * interval '1 minute')
      LIMIT 1`;
  const { rows } = await pool.query(query, [
    to_ids,
    from_id,
    subject,
    body,
    thread_id ?? 0,
    dedupBySubject,
    maxAgeMinutes,
  ]);
  return rows[0]?.id;
}
