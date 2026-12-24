/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { isProjectCollaboratorGroup } from "@cocalc/conat/auth/subject-policy";
import callHub from "@cocalc/conat/hub/call-hub";
import { setAcpProjectMembershipChecker } from "@cocalc/lite/hub/acp/agent-delivery-authorization";
import { getRow } from "@cocalc/lite/hub/sqlite/database";
import { isValidUUID } from "@cocalc/util/misc";
import { getMasterConatClient } from "../master-conat-client";
import { getLocalHostId } from "../sqlite/hosts";
import { upsertProject } from "../sqlite/projects";

const logger = getLogger("project-host:acp:project-membership");

const OWNING_BAY_TIMEOUT_MS = 15_000;

function isMember(users: unknown, account_id: string): boolean {
  const entry = (users as Record<string, any> | undefined)?.[account_id];
  const group = typeof entry === "string" ? entry : entry?.group;
  return isProjectCollaboratorGroup(group);
}

function localProjectRow(project_id: string): any {
  return getRow("projects", JSON.stringify({ project_id }));
}

/** Owner or collaborator on the host's local project record, the same test
 * the host applies to conat access. Unknown projects and accounts fail. */
export function isLocalAcpProjectMember({
  account_id,
  project_id,
}: {
  account_id: string;
  project_id: string;
}): boolean {
  if (!isValidUUID(account_id) || !isValidUUID(project_id)) return false;
  return isMember(localProjectRow(project_id)?.users, account_id);
}

/** The owning bay's collaborator list for a project assigned to this host;
 * the hub refuses projects that are not. */
async function loadUsersFromOwningBay(
  project_id: string,
  timeout: number,
): Promise<{ users?: unknown; users_revision?: number } | undefined> {
  const client = getMasterConatClient();
  const host_id = getLocalHostId();
  if (!client || !host_id) return undefined;
  return await callHub({
    client,
    host_id,
    name: "hosts.getProjectStartMetadata",
    args: [{ project_id }],
    timeout,
  });
}

/**
 * Whether an account may still have agent work run in a project. The host's
 * copy of the collaborator list is checked first. That copy can lag behind
 * the owning bay, so a miss is confirmed with the bay before refusing, and
 * the bay's (versioned) list is stored. Malformed ids and accounts the bay
 * does not list fail. Throws if the bay gave no answer (not reachable, or it
 * refused the lookup): the caller must not run the work, but the account was
 * not found to be removed either.
 */
export async function isAcpProjectMember({
  account_id,
  project_id,
}: {
  account_id: string;
  project_id: string;
}): Promise<boolean> {
  if (!isValidUUID(account_id) || !isValidUUID(project_id)) return false;
  if (isLocalAcpProjectMember({ account_id, project_id })) return true;
  const { member, unanswered } = await confirmProjectMemberWithOwningBay({
    account_id,
    project_id,
  });
  if (unanswered) {
    throw new Error("the owning bay did not answer the membership check");
  }
  return member;
}

/**
 * Whether the owning bay lists the account as an owner or collaborator, and
 * the collaborator revision that answer is about. Use it after the host's own
 * copy refused the account: when the bay disagrees, its (versioned) list is
 * stored on the host. Unknown projects and accounts fail, and so does a bay
 * that cannot be reached; `unanswered` is set when the refusal is only for
 * lack of an answer.
 */
export async function confirmProjectMemberWithOwningBay({
  account_id,
  project_id,
  timeout = OWNING_BAY_TIMEOUT_MS,
}: {
  account_id: string;
  project_id: string;
  timeout?: number;
}): Promise<{
  member: boolean;
  users_revision: number | null;
  unanswered?: true;
}> {
  const refused = { member: false, users_revision: null };
  if (!isValidUUID(account_id) || !isValidUUID(project_id)) return refused;
  let authoritative: Awaited<ReturnType<typeof loadUsersFromOwningBay>>;
  try {
    authoritative = await loadUsersFromOwningBay(project_id, timeout);
  } catch (err) {
    logger.warn("could not confirm project membership with the owning bay", {
      project_id,
      account_id,
      err: `${err}`,
    });
    return { ...refused, unanswered: true };
  }
  if (authoritative?.users == null) return { ...refused, unanswered: true };
  const users_revision = Number.isFinite(authoritative.users_revision)
    ? Number(authoritative.users_revision)
    : null;
  const member = isMember(authoritative.users, account_id);
  if (!member) return { member: false, users_revision };
  // The local copy wrongly refused a member: record how it differed.
  const local = localProjectRow(project_id);
  logger.warn("host collaborator list was missing a member", {
    project_id,
    account_id,
    local_row: local != null,
    local_users: Object.keys(local?.users ?? {}).length,
    local_users_revision: local?.users_revision ?? null,
    bay_users_revision: authoritative.users_revision ?? null,
  });
  if (local != null && authoritative.users_revision != null) {
    try {
      upsertProject({
        project_id,
        users: authoritative.users as Record<string, any>,
        users_revision: authoritative.users_revision,
      });
    } catch (err) {
      logger.warn("could not store the owning bay's collaborator list", {
        project_id,
        err: `${err}`,
      });
    }
  }
  // A collaborator sync may have stored a newer list while the bay was being
  // asked (the upsert above refuses to replace it). The newer list decides,
  // so an account removed since the bay's reply cannot run a turn.
  const newer = localProjectRow(project_id);
  if (
    newer?.users_revision != null &&
    authoritative.users_revision != null &&
    newer.users_revision > authoritative.users_revision
  )
    return {
      member: isMember(newer.users, account_id),
      users_revision: newer.users_revision,
    };
  return { member: true, users_revision };
}

/** Agent work runs only for senders who may still use the project. */
export function initAcpProjectMembership(): void {
  setAcpProjectMembershipChecker(isAcpProjectMember);
}
