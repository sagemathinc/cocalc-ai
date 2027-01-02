/*
 *  This file is part of CoCalc: Copyright © 2025 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { validateOpts } from "./utils";
import getPool from "@cocalc/database/pool";
import { appendProjectOutboxEventForProject } from "../project-events-outbox";
import { assertProjectNotRehoming } from "../project-rehome-fence";
import type { PostgreSQL } from "../types";
import {
  setProjectMembershipAuditContext,
  type ProjectMembershipAuditContext,
} from "../schema/project-membership-audit";

export interface AddUserToProjectOptions {
  project_id: string;
  account_id: string;
  group?: string; // defaults to 'collaborator'
  // Who added the user and how, for the membership audit.
  audit?: ProjectMembershipAuditContext;
}

export async function addUserToProject(
  _db: PostgreSQL,
  opts: AddUserToProjectOptions,
): Promise<void> {
  // Validate inputs
  validateOpts(opts);

  const group = opts.group ?? "collaborator";
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (opts.audit != null) {
      await setProjectMembershipAuditContext(client, opts.audit);
    }
    await assertProjectNotRehoming({
      db: client,
      project_id: opts.project_id,
      action: "add project collaborator",
    });
    await client.query(
      `UPDATE projects
          SET users = COALESCE(users, '{}'::JSONB) || $2::JSONB
        WHERE project_id = $1::UUID`,
      [
        opts.project_id,
        JSON.stringify({
          [opts.account_id]: {
            group,
          },
        }),
      ],
    );
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.membership_changed",
      project_id: opts.project_id,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  await _db.publishProjectAccountFeedEventsBestEffort?.({
    project_id: opts.project_id,
  });
}

export interface RemoveCollaboratorFromProjectOptions {
  project_id: string;
  account_id: string;
  // Who removed the user and how, for the membership audit.
  audit?: ProjectMembershipAuditContext;
}

// Returns true if a (non-owner) member was actually removed.
export async function removeCollaboratorFromProject(
  _db: PostgreSQL,
  opts: RemoveCollaboratorFromProjectOptions,
): Promise<boolean> {
  return (await removeCollaboratorWithOutcome(_db, opts)) === "removed";
}

// The owner is never removed; "absent" means not a member.
export type RemoveCollaboratorOutcome = "removed" | "owner" | "absent";

export async function removeCollaboratorWithOutcome(
  _db: PostgreSQL,
  opts: RemoveCollaboratorFromProjectOptions,
): Promise<RemoveCollaboratorOutcome> {
  // Validate inputs
  validateOpts(opts);

  let outcome: RemoveCollaboratorOutcome = "absent";
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (opts.audit != null) {
      await setProjectMembershipAuditContext(client, opts.audit);
    }
    await assertProjectNotRehoming({
      db: client,
      project_id: opts.project_id,
      action: "remove project collaborator",
    });
    // Locked until the commit, so that the outcome is about this removal.
    const { rows } = await client.query<{ group: string | null }>(
      `SELECT users #>> ARRAY[$2::TEXT, 'group'] AS "group"
         FROM projects WHERE project_id = $1::UUID FOR UPDATE`,
      [opts.project_id, opts.account_id],
    );
    const { rowCount } = await client.query(
      `UPDATE projects
          SET users = COALESCE(users, '{}'::JSONB) - $2::TEXT
        WHERE project_id = $1::UUID
          AND users #>> ARRAY[$2::TEXT, 'group'] != $3::TEXT`,
      [opts.project_id, opts.account_id, "owner"],
    );
    if ((rowCount ?? 0) > 0) {
      outcome = "removed";
    } else if (rows[0]?.group === "owner") {
      outcome = "owner";
    }
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.membership_changed",
      project_id: opts.project_id,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  await _db.publishProjectAccountFeedEventsBestEffort?.({
    project_id: opts.project_id,
  });
  return outcome;
}

export interface RemoveUserFromProjectOptions {
  project_id: string;
  account_id: string;
  // Who removed the user and how, for the membership audit.
  audit?: ProjectMembershipAuditContext;
}

export async function removeUserFromProject(
  _db: PostgreSQL,
  opts: RemoveUserFromProjectOptions,
): Promise<void> {
  // Validate inputs
  validateOpts(opts);

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (opts.audit != null) {
      await setProjectMembershipAuditContext(client, opts.audit);
    }
    await assertProjectNotRehoming({
      db: client,
      project_id: opts.project_id,
      action: "remove project user",
    });
    await client.query(
      `UPDATE projects
          SET users = COALESCE(users, '{}'::JSONB) - $2::TEXT
        WHERE project_id = $1::UUID`,
      [opts.project_id, opts.account_id],
    );
    await appendProjectOutboxEventForProject({
      db: client,
      event_type: "project.membership_changed",
      project_id: opts.project_id,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  await _db.publishProjectAccountFeedEventsBestEffort?.({
    project_id: opts.project_id,
  });
}
