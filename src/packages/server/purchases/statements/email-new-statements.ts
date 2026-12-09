/*
Send email for each new statement that we have not yet sent: one whose cutoff
time is in the last 24 hours, or a month statement created in the last week.  A
month statement can be created days after its cutoff (an account the 1st's
bounded runs didn't reach), and a bounded number are sent per round, so its
creation time decides.  Day statements keep the 24 hour rule: those of accounts
with daily emails off are never marked sent, and must not hold up the queue for
a week.  Statements from before "created" existed (null) keep only the 24 hour
cutoff rule.  The week is a retention limit, not a queue guarantee: a long
enough outage can still age out an unsent month statement, and collection does
not wait for the email.

- For monthly statements we always try to send them out.
- For daily statements, we check whether or not the account has daily statements disabled.
*/

import getPool from "@cocalc/database/pool";
import getLogger from "@cocalc/backend/logger";
import emailStatement from "./email-statement";
import { getBillingAccountPreferences } from "../billing-account";

const logger = getLogger("purchases:email-new-statements");

export default async function emailNewStatements({
  limit = Number.POSITIVE_INFINITY,
}: { limit?: number } = {}) {
  logger.debug("emailNewStatements");
  const statements = await getRecentStatements(limit);
  logger.debug("considering ", statements.length, " new statements");
  const emailDaily: { [account_id: string]: boolean } = {};
  for (const statement of statements) {
    try {
      if (statement.interval == "month") {
        // always send monthly statement
        await emailStatement({
          statement_id: statement.id,
          account_id: statement.account_id,
          dryRun: false,
          force: false,
        });
      } else if (statement.interval == "day") {
        // only send day if user doesn't have sending daily statements disabled
        if (emailDaily[statement.account_id] == null) {
          emailDaily[statement.account_id] = await getEmailDaily(
            statement.account_id,
          );
        }
        if (emailDaily[statement.account_id]) {
          await emailStatement({
            statement_id: statement.id,
            account_id: statement.account_id,
            dryRun: false,
            force: false,
          });
        }
      }
    } catch (err) {
      // it is possible that we can't send some statements via email, e.g., if the
      // user has no email address, then emailStatement would throw.  Or maybe
      // there is just a temporary network issue.
      logger.debug(
        `WARNING: Nonfatal error emailing out one new statement -- ${err}`,
      );
    }
  }
}

async function getRecentStatements(limit: number) {
  const pool = getPool();
  const bounded = Number.isFinite(limit);
  const { rows } = await pool.query(
    `SELECT id, interval, account_id
       FROM statements
      WHERE last_sent IS NULL
        AND (time >= NOW() - interval '1 day'
             OR (interval = 'month' AND created >= NOW() - interval '7 days'))
      ORDER BY COALESCE(created, time), id
      ${bounded ? "LIMIT $1" : ""}`,
    bounded ? [Math.max(0, Math.floor(limit))] : [],
  );
  return rows;
}
export const _TEST_ = { getRecentStatements };

// email_daily_statements
async function getEmailDaily(account_id: string): Promise<boolean> {
  return (await getBillingAccountPreferences(account_id))
    .email_daily_statements;
}
