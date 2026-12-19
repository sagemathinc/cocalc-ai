import getPool from "@cocalc/database/pool";
import { pii_expire } from "./account/pii";
import { uuid } from "@cocalc/util/misc";
import {
  PROJECT_MEMBERSHIP_AUDIT_EVENTS,
  PROJECT_MEMBERSHIP_AUDIT_RETENTION,
} from "./schema/project-membership-audit";

// Project membership audit rows have a fixed retention, whatever the PII
// retention setting (schema/project-membership-audit.ts).
const MEMBERSHIP_AUDIT_EVENTS = new Set<string>(
  PROJECT_MEMBERSHIP_AUDIT_EVENTS,
);

// log events, which contain personal information (email, account_id, ...)
const PII_EVENTS = new Set([
  "create_account",
  "project_collaborator_removed",
  "change_password",
  "change_email_address",
  "webapp-add_passport",
  "successful_sign_in",
  "webapp-email_sign_up",
  "create_account_registration_token",
  "signup_email_domain_policy_changed",
  "sso_domain_policy_changed",
  "sso_passport_linked",
  "sso_passport_unlink_blocked",
  "sso_passport_unlinked",
  "sso_provider_config_changed",
  "sso_sign_in_allowed",
  "sso_sign_in_denied",
  "sso_required_password_sign_in_blocked",
  "api_key_created",
  "api_key_deleted",
  "api_key_used",
  "api_key_denied",
  "browser_raw_exec_allowed",
  "browser_raw_exec_denied",
  "browser_async_exec_denied",
  "browser_quickjs_host_action_denied",
  "hub_api_principal_denied",
]);

export default async function centralLog({
  event,
  value,
  client,
}: {
  event: string;
  value: object;
  /** write within the caller's transaction (same database) */
  client?: { query: (sql: string, params?: any[]) => Promise<unknown> };
}) {
  const pool = client ?? getPool();

  let expire;
  if (MEMBERSHIP_AUDIT_EVENTS.has(event)) {
    expire = `NOW() + INTERVAL '${PROJECT_MEMBERSHIP_AUDIT_RETENTION}'`;
  } else if (
    value["ip_address"] ||
    value["email_address"] ||
    PII_EVENTS.has(event)
  ) {
    const date = await pii_expire();
    if (date == null) {
      expire = "NOW() + INTERVAL '6 MONTHS'";
    } else {
      expire = `NOW() + INTERVAL '${(date.valueOf() - Date.now()) / 1000} seconds'`;
    }
  } else if (event == "uncaught_exception") {
    expire = "NOW() + INTERVAL '1 MONTH'";
  } else {
    expire = "NOW() + INTERVAL '1 YEAR'";
  }
  await pool.query(
    `INSERT INTO central_log(id,event,value,time,expire) VALUES($1,$2,$3,NOW(),${expire})`,
    [uuid(), event, value],
  );
}
