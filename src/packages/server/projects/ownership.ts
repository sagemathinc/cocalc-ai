/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { setProjectMembershipAuditContext } from "@cocalc/database/postgres/schema/project-membership-audit";
import { publishAccountFeedEventBestEffort } from "@cocalc/server/account/feed";
import { publishProjectAccountFeedEventsBestEffort } from "@cocalc/server/account/project-feed";
import getLogger from "@cocalc/backend/logger";
import { appendProjectOutboxEventForProject } from "@cocalc/database/postgres/project-events-outbox";
import { assertProjectNotRehoming } from "@cocalc/database/postgres/project-rehome-fence";
import {
  createInterBayAccountLocalClient,
  type DisposedOwnedProject,
  type InterBayAccountLocalApi,
} from "@cocalc/conat/inter-bay/api";
import getPool from "@cocalc/database/pool";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import { listConfiguredBaysAuthoritative } from "@cocalc/server/bay-directory";
import { hardDeleteProject } from "@cocalc/server/projects/hard-delete";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { syncProjectUsersOnHost } from "@cocalc/server/project-host/control";
import { isValidUUID } from "@cocalc/util/misc";
import { v4 as uuid } from "uuid";
import {
  assertOwnershipRecipient,
  getOwnershipRecipientStatus,
} from "./ownership-recipient";

const log = getLogger("server:projects:ownership");

// Deleting a project can take minutes, and one bay may own many of them.
const REMOTE_DISPOSE_TIMEOUT_MS = 15 * 60 * 1000;

type Queryable = {
  query: <T = any>(
    sql: string,
    params?: any[],
  ) => Promise<{ rows: T[]; rowCount?: number | null }>;
};

type ProjectOwnershipRow = {
  project_id: string;
  owning_bay_id?: string | null;
  deleted?: boolean;
  course?: { type?: string; account_id?: string } | null;
  title: string | null;
  users: any;
  last_active: Record<string, unknown> | null;
  usage_account_id: string | null;
  runtime_sponsor_account_id: string | null;
};

export type ProjectOwnershipTransferResult = {
  project_id: string;
  from_account_id: string;
  to_account_id: string;
  usage_account_id: string | null;
  runtime_sponsor_account_id: string | null;
};

export type ProjectLeaveOrDeleteResult =
  | {
      project_id: string;
      action: "removed_self";
    }
  | {
      project_id: string;
      action: "transferred";
      new_owner_account_id: string;
    }
  | {
      project_id: string;
      action: "hard_deleted" | "hard_delete_queued";
      op_id?: string;
    }
  | {
      project_id: string;
      action: "error";
      error: string;
      // E.g. OUTCOME_UNKNOWN (the bay did not answer) or fresh_auth_required.
      code?: string | number;
    };

export type HardDeleteOwnedProject = (
  project_id: string,
) => Promise<{ op_id?: string } | void>;

function assertUuid(value: string, label: string): void {
  if (!isValidUUID(value)) {
    throw new Error(`${label} must be a valid uuid`);
  }
}

export function normalizeProjectUsers(usersRaw: any): Record<string, any> {
  if (!usersRaw) return {};
  if (typeof usersRaw === "object" && !Array.isArray(usersRaw)) {
    return usersRaw as Record<string, any>;
  }
  if (typeof usersRaw === "string") {
    try {
      const parsed = JSON.parse(usersRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export function getProjectOwnerAccountIdFromUsers(
  usersRaw: any,
): string | undefined {
  const users = normalizeProjectUsers(usersRaw);
  return Object.entries(users)
    .filter(
      ([account_id, info]) =>
        isValidUUID(account_id) &&
        info &&
        typeof info === "object" &&
        `${info.group ?? ""}` === "owner",
    )
    .map(([account_id]) => account_id)
    .sort()[0];
}

export function getProjectCollaboratorAccountIdsFromUsers(
  usersRaw: any,
): string[] {
  const users = normalizeProjectUsers(usersRaw);
  return Object.entries(users)
    .filter(
      ([account_id, info]) =>
        isValidUUID(account_id) &&
        info &&
        typeof info === "object" &&
        `${info.group ?? ""}` === "collaborator",
    )
    .map(([account_id]) => account_id)
    .sort();
}

function lastActiveTime(
  lastActive: Record<string, unknown> | null | undefined,
  account_id: string,
): number {
  const value = lastActive?.[account_id];
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return 0;
}

// The collaborators who could get the project, the best one first.
export function projectOwnershipTransferTargets(
  usersRaw: any,
  excluding_account_id: string,
  lastActive?: Record<string, unknown> | null,
): string[] {
  return getProjectCollaboratorAccountIdsFromUsers(usersRaw)
    .filter((account_id) => account_id !== excluding_account_id)
    .sort((a, b) => {
      const c = lastActiveTime(lastActive, b) - lastActiveTime(lastActive, a);
      return c || a.localeCompare(b);
    });
}

// Deleted accounts can never use the project, so they don't count. A ban can
// be lifted: a banned collaborator gets the project only if there is nobody
// else, since the alternative is to delete it.
export async function chooseProjectOwnershipTransferTarget(
  usersRaw: any,
  excluding_account_id: string,
  lastActive?: Record<string, unknown> | null,
): Promise<string | undefined> {
  const targets = projectOwnershipTransferTargets(
    usersRaw,
    excluding_account_id,
    lastActive,
  );
  // If an account's home bay can't be asked, this throws, and the project
  // stays as it is.
  let banned: string | undefined;
  for (const account_id of targets) {
    const status = await getOwnershipRecipientStatus(account_id);
    if (status === "active") return account_id;
    if (status === "banned") banned ??= account_id;
  }
  return banned;
}

async function publishOldOwnerRemoval({
  project_id,
  account_id,
}: {
  project_id: string;
  account_id: string;
}): Promise<void> {
  await publishAccountFeedEventBestEffort({
    account_id,
    event: {
      type: "project.remove",
      ts: Date.now(),
      account_id,
      project_id,
      reason: "membership_removed",
    },
  });
}

async function publishMembershipChanged({
  project_id,
  old_owner_account_id,
}: {
  project_id: string;
  old_owner_account_id?: string;
}): Promise<void> {
  await Promise.allSettled([
    old_owner_account_id
      ? publishOldOwnerRemoval({
          project_id,
          account_id: old_owner_account_id,
        })
      : undefined,
    publishProjectAccountFeedEventsBestEffort({
      project_id,
      default_bay_id: getConfiguredBayId(),
    }),
    syncProjectUsersOnHost({ project_id }),
  ]);
}

async function loadProjectForUpdate(
  client: Queryable,
  project_id: string,
): Promise<ProjectOwnershipRow | undefined> {
  const { rows } = await client.query<ProjectOwnershipRow>(
    `
      SELECT
        project_id,
        owning_bay_id,
        deleted,
        course,
        title,
        users,
        last_active,
        usage_account_id::text AS usage_account_id,
        runtime_sponsor_account_id::text AS runtime_sponsor_account_id
      FROM projects
      WHERE project_id=$1
      FOR UPDATE
    `,
    [project_id],
  );
  return rows[0];
}

async function removeProjectMember({
  project_id,
  account_id,
}: {
  project_id: string;
  account_id: string;
}): Promise<void> {
  assertUuid(project_id, "project_id");
  assertUuid(account_id, "account_id");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // The membership audit records the removal (project_collaborator_removed).
    await setProjectMembershipAuditContext(client, {
      actor_account_id: account_id,
      via: "self-leave",
    });
    await assertProjectNotRehoming({
      db: client,
      project_id,
      action: "remove project collaborator",
    });
    const row = await loadProjectForUpdate(client, project_id);
    if (!row) {
      throw new Error(`project ${project_id} not found`);
    }
    const users = normalizeProjectUsers(row.users);
    const group = `${users[account_id]?.group ?? ""}`;
    if (group !== "collaborator") {
      throw new Error("account is not a removable project collaborator");
    }
    delete users[account_id];
    await client.query(
      `
        UPDATE projects
        SET users=$2::jsonb
        WHERE project_id=$1
      `,
      [project_id, JSON.stringify(users)],
    );
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.membership_changed",
      project_id,
      default_bay_id: getConfiguredBayId(),
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  await publishMembershipChanged({
    project_id,
    old_owner_account_id: account_id,
  });
}

type TransferOptions = {
  project_id: string;
  from_account_id: string;
  to_account_id: string;
};

// Legacy leave/account-deletion callers intentionally remove the old owner.
export async function transferProjectOwnership(opts: TransferOptions) {
  return await transferOwnership(opts);
}

// Called only on the owning bay after fresh auth at the actor's home bay.
export async function transferProjectOwnershipExplicitly({
  account_id,
  trusted_admin = false,
  ...opts
}: TransferOptions & { account_id: string; trusted_admin?: boolean }) {
  assertUuid(account_id, "account_id");
  if (account_id !== opts.from_account_id && trusted_admin !== true) {
    throw Object.assign(
      new Error(
        "only the project owner or an administrator can transfer ownership",
      ),
      { status: 403, code: "forbidden" },
    );
  }
  return await transferOwnership(opts, { account_id, trusted_admin });
}

async function transferOwnership(
  { project_id, from_account_id, to_account_id }: TransferOptions,
  actor?: { account_id: string; trusted_admin: boolean },
): Promise<ProjectOwnershipTransferResult> {
  const preserveOldOwner = actor != null;
  assertUuid(project_id, "project_id");
  assertUuid(from_account_id, "from_account_id");
  assertUuid(to_account_id, "to_account_id");
  if (from_account_id === to_account_id) {
    throw new Error("from_account_id and to_account_id must be different");
  }

  let result: ProjectOwnershipTransferResult | undefined;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await setProjectMembershipAuditContext(client, {
      actor_account_id: actor?.account_id ?? null,
      // Without an actor: an owner leaving or deleting their account.
      via: actor
        ? actor.trusted_admin && actor.account_id !== from_account_id
          ? "admin-ownership-transfer"
          : "ownership-transfer"
        : "ownership-transfer-on-leave",
    });
    await assertProjectNotRehoming({
      db: client,
      project_id,
      action: "transfer project ownership",
    });
    const row = await loadProjectForUpdate(client, project_id);
    if (!row) {
      throw new Error(`project ${project_id} not found`);
    }
    const users = normalizeProjectUsers(row.users);
    if (`${users[from_account_id]?.group ?? ""}` !== "owner") {
      throw new Error("from_account_id must be the current project owner");
    }
    if (`${users[to_account_id]?.group ?? ""}` !== "collaborator") {
      throw new Error("to_account_id must be a project collaborator");
    }
    if (preserveOldOwner) {
      if (
        (row.owning_bay_id ?? getConfiguredBayId()) !== getConfiguredBayId()
      ) {
        throw new Error("project is not owned by this bay; refresh and retry");
      }
      if (row.deleted) {
        throw new Error("cannot transfer a deleted project");
      }
    }

    const newOwnerInfo = {
      ...users[to_account_id],
      group: "owner",
    };
    if (preserveOldOwner) {
      users[from_account_id] = {
        ...users[from_account_id],
        group: "collaborator",
      };
    } else {
      delete users[from_account_id];
    }
    users[to_account_id] = newOwnerInfo;

    const currentUsageAccountId =
      row.usage_account_id ??
      (row.course?.type === "student" ? row.course.account_id : undefined) ??
      from_account_id;
    const usageAccountId = preserveOldOwner
      ? currentUsageAccountId === from_account_id
        ? to_account_id
        : currentUsageAccountId
      : row.usage_account_id == null || row.usage_account_id === from_account_id
        ? to_account_id
        : row.usage_account_id;
    const runtimeSponsorAccountId =
      row.runtime_sponsor_account_id === from_account_id
        ? to_account_id
        : row.runtime_sponsor_account_id;

    if (preserveOldOwner) {
      await assertOwnershipRecipient({
        account_id: to_account_id,
        project_id,
        current_usage_account_id: currentUsageAccountId,
        resulting_usage_account_id: usageAccountId,
      });
    }

    await client.query(
      `
        UPDATE projects
        SET
          users=$2::jsonb,
          usage_account_id=$3::uuid,
          runtime_sponsor_account_id=$4::uuid
        WHERE project_id=$1
      `,
      [
        project_id,
        JSON.stringify(users),
        usageAccountId,
        runtimeSponsorAccountId,
      ],
    );
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.membership_changed",
      project_id,
      default_bay_id: getConfiguredBayId(),
    });
    if (actor) {
      await client.query(
        "INSERT INTO central_log(id, event, value, time) VALUES($1, $2, $3::jsonb, NOW())",
        [
          uuid(),
          "project-ownership-transfer",
          JSON.stringify({
            project_id,
            actor_account_id: actor.account_id,
            authorized_as_admin: actor.trusted_admin,
            from_account_id,
            to_account_id,
            old_owner_retained: true,
            previous_usage_account_id: row.usage_account_id,
            usage_account_id: usageAccountId,
            previous_runtime_sponsor_account_id: row.runtime_sponsor_account_id,
            runtime_sponsor_account_id: runtimeSponsorAccountId,
          }),
        ],
      );
    }
    await client.query("COMMIT");
    result = {
      project_id,
      from_account_id,
      to_account_id,
      usage_account_id: usageAccountId,
      runtime_sponsor_account_id: runtimeSponsorAccountId,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  await publishMembershipChanged({
    project_id,
    old_owner_account_id: preserveOldOwner ? undefined : from_account_id,
  });
  log.info("transferred project ownership", result);
  return result;
}

async function listOwnedProjectsForAccount(
  account_id: string,
): Promise<ProjectOwnershipRow[]> {
  const { rows } = await getPool().query<ProjectOwnershipRow>(
    `
      SELECT
        project_id,
        title,
        users,
        last_active,
        usage_account_id::text AS usage_account_id,
        runtime_sponsor_account_id::text AS runtime_sponsor_account_id
      FROM projects
      WHERE deleted IS NOT TRUE
        AND users #>> ARRAY[$1::text, 'group'] = 'owner'
        -- a project that moved to another bay leaves a row here
        AND COALESCE(NULLIF(BTRIM(owning_bay_id), ''), $2) = $2
      ORDER BY created, project_id
    `,
    [account_id, getConfiguredBayId()],
  );
  return rows;
}

// Every other bay, and not only those in the account's project list: that list
// is brought up to date a little later than the projects.
async function listOtherBays(): Promise<string[]> {
  const here = getConfiguredBayId();
  return (await listConfiguredBaysAuthoritative())
    .map(({ bay_id }) => bay_id)
    .filter((bay_id) => bay_id !== here);
}

// Runs `f` for every other bay at the same time.
async function onOtherBays<T>(
  f: (client: InterBayAccountLocalApi) => Promise<T>,
  timeout?: number,
): Promise<{ values: T[]; errors: string[] }> {
  const values: T[] = [];
  const errors: string[] = [];
  await Promise.all(
    (await listOtherBays()).map(async (dest_bay) => {
      try {
        values.push(
          await f(
            createInterBayAccountLocalClient({
              client: getInterBayFabricClient(),
              dest_bay,
              timeout,
            }),
          ),
        );
      } catch (err) {
        errors.push(`bay ${dest_bay}: ${err}`);
      }
    }),
  );
  return { values, errors };
}

// Before anything else of an account deletion: every bay answers and knows
// how to dispose of the account's projects. Changes nothing.
export async function assertCanDisposeOwnedProjects(
  account_id: string,
): Promise<void> {
  assertUuid(account_id, "account_id");
  const { errors } = await onOtherBays(
    async (client) =>
      await client.disposeOwnedProjects({ account_id, check_only: true }),
  );
  if (errors.length > 0) {
    throw new Error(
      `the account can't be deleted now, and nothing was changed: ${errors.join("; ")}`,
    );
  }
}

// Runs on the account's home bay. Each bay disposes of the projects it owns.
// Throws if anything may be left, so that the account isn't marked deleted
// yet. Projects that are done stay done, and another try does the others.
export async function disposeOwnedProjectsForAccountDeletion(
  account_id: string,
): Promise<DisposedOwnedProject[]> {
  assertUuid(account_id, "account_id");
  const results: DisposedOwnedProject[] = [];
  const failed: string[] = [];
  try {
    results.push(...(await disposeOwnedProjectsLocal(account_id)));
  } catch (err) {
    failed.push(`${err}`);
  }
  const { values, errors } = await onOtherBays(
    async (client) =>
      await client.disposeOwnedProjects({
        account_id,
        source_bay_id: getConfiguredBayId(),
      }),
    REMOTE_DISPOSE_TIMEOUT_MS,
  );
  failed.push(...errors);
  if (failed.length > 0) {
    throw new Error(failed.join("; "));
  }
  return [...results, ...values.flat()];
}

// The projects of the account that this bay owns.
export async function disposeOwnedProjectsLocal(
  account_id: string,
  source_bay_id: string = getConfiguredBayId(),
): Promise<DisposedOwnedProject[]> {
  assertUuid(account_id, "account_id");
  const rows = await listOwnedProjectsForAccount(account_id);
  const failed: string[] = [];
  const results: DisposedOwnedProject[] = [];
  for (const row of rows) {
    try {
      const newOwner = await chooseProjectOwnershipTransferTarget(
        row.users,
        account_id,
        row.last_active,
      );
      if (newOwner) {
        await transferProjectOwnership({
          project_id: row.project_id,
          from_account_id: account_id,
          to_account_id: newOwner,
        });
        results.push({
          project_id: row.project_id,
          action: "transferred",
          new_owner_account_id: newOwner,
        });
      } else {
        await hardDeleteProject({
          project_id: row.project_id,
          account_id,
        });
        results.push({
          project_id: row.project_id,
          action: "hard_deleted",
        });
      }
    } catch (err) {
      failed.push(`${row.project_id}: ${err}`);
    }
  }
  log.info("disposed of the projects of an account that is being deleted", {
    account_id,
    source_bay_id,
    transferred: results.filter(({ action }) => action === "transferred")
      .length,
    hard_deleted: results.filter(({ action }) => action === "hard_deleted")
      .length,
    failed: failed.length,
  });
  if (failed.length > 0) {
    throw new Error(
      `failed to dispose ${failed.length} project(s) owned by deleted account ${account_id}: ${failed.join("; ")}`,
    );
  }
  return results;
}

async function loadProject(
  project_id: string,
): Promise<ProjectOwnershipRow | undefined> {
  const { rows } = await getPool().query<ProjectOwnershipRow>(
    `
      SELECT
        project_id,
        title,
        users,
        last_active,
        usage_account_id::text AS usage_account_id,
        runtime_sponsor_account_id::text AS runtime_sponsor_account_id
      FROM projects
      WHERE project_id=$1
      LIMIT 1
    `,
    [project_id],
  );
  return rows[0];
}

export async function leaveOrDeleteProjectForAccount({
  account_id,
  project_id,
  hardDeleteOwnedProject,
}: {
  account_id: string;
  project_id: string;
  hardDeleteOwnedProject?: HardDeleteOwnedProject;
}): Promise<ProjectLeaveOrDeleteResult> {
  assertUuid(account_id, "account_id");
  assertUuid(project_id, "project_id");
  try {
    const row = await loadProject(project_id);
    if (!row) {
      throw new Error(`project ${project_id} not found`);
    }
    const users = normalizeProjectUsers(row.users);
    const group = `${users[account_id]?.group ?? ""}`;
    if (group === "owner") {
      const newOwner = await chooseProjectOwnershipTransferTarget(
        row.users,
        account_id,
        row.last_active,
      );
      if (newOwner) {
        await transferProjectOwnership({
          project_id,
          from_account_id: account_id,
          to_account_id: newOwner,
        });
        return {
          project_id,
          action: "transferred",
          new_owner_account_id: newOwner,
        };
      }
      if (projectOwnershipTransferTargets(row.users, account_id).length > 0) {
        // The person expects a transfer, not that the project is deleted.
        throw new Error(
          "the accounts of all collaborators of this project were deleted; remove them from the project to delete it",
        );
      }
      const result = await (
        hardDeleteOwnedProject ??
        (async (id) => {
          await hardDeleteProject({ project_id: id, account_id });
        })
      )(project_id);
      const opId =
        result && typeof result === "object" ? result.op_id : undefined;
      return {
        project_id,
        action: opId ? "hard_delete_queued" : "hard_deleted",
        op_id: opId,
      };
    }
    if (group === "collaborator") {
      await removeProjectMember({ project_id, account_id });
      return {
        project_id,
        action: "removed_self",
      };
    }
    throw new Error("account is not a project collaborator");
  } catch (err) {
    return {
      project_id,
      action: "error",
      error: `${err}`,
    };
  }
}

export async function leaveOrDeleteProjectsForAccount({
  account_id,
  project_ids,
  hardDeleteOwnedProject,
}: {
  account_id: string;
  project_ids: string[];
  hardDeleteOwnedProject?: HardDeleteOwnedProject;
}): Promise<ProjectLeaveOrDeleteResult[]> {
  const uniqueProjectIds = [...new Set(project_ids)];
  const results: ProjectLeaveOrDeleteResult[] = [];
  for (const project_id of uniqueProjectIds) {
    results.push(
      await leaveOrDeleteProjectForAccount({
        account_id,
        project_id,
        hardDeleteOwnedProject,
      }),
    );
  }
  return results;
}
