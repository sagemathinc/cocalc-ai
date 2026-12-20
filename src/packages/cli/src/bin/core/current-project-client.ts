/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { isValidUUID } from "@cocalc/util/misc";
import { isProjectScopedRemoteForProject } from "./remote-scope";

type CurrentProjectRow = {
  project_id: string;
  title: string;
  host_id: string | null;
};

type CurrentProjectConnection<C> = {
  client: C;
  project: CurrentProjectRow;
};

/**
 * The connection to the credential's own project, if the target is that
 * project: the project-only context connection, the agent runtime's current
 * project connection, or a project-scoped remote. These need no account-level
 * routing lookup (system.getProjectBay), which agent and project credentials
 * may not call. Every other project returns undefined and goes through the
 * routed path, authorized per project by its own grant.
 */
export async function resolveCurrentProjectConatClient<C>({
  ctx,
  projectIdentifier,
  env = process.env,
  agentMode,
  openCurrentProjectConnection,
  maxTransportTimeoutMs,
}: {
  ctx: {
    apiBaseUrl: string;
    apiKey?: string;
    timeoutMs: number;
    globals: { disableEnvAuthDefaults?: boolean };
    currentProjectId?: string;
    currentProjectClient?: C;
    remote: { client: C; user?: unknown };
  };
  projectIdentifier?: string;
  env?: NodeJS.ProcessEnv;
  agentMode: boolean;
  openCurrentProjectConnection: (opts: {
    apiBaseUrl: string;
    projectId: string;
    timeoutMs: number;
  }) => Promise<CurrentProjectConnection<C>>;
  maxTransportTimeoutMs: number;
}): Promise<CurrentProjectConnection<C> | undefined> {
  const explicitIdentifier = `${projectIdentifier ?? ""}`.trim();
  const envProjectId = `${env.COCALC_PROJECT_ID ?? ""}`.trim();
  if (
    ctx.currentProjectId &&
    ctx.currentProjectClient &&
    (!explicitIdentifier || explicitIdentifier === ctx.currentProjectId)
  ) {
    return {
      project: {
        project_id: ctx.currentProjectId,
        title: ctx.currentProjectId,
        host_id: null,
      },
      client: ctx.currentProjectClient,
    };
  }
  if (!isValidUUID(envProjectId)) return undefined;
  if (explicitIdentifier && explicitIdentifier !== envProjectId) {
    return undefined;
  }
  if (agentMode && !ctx.apiKey && !ctx.globals.disableEnvAuthDefaults) {
    const current = await openCurrentProjectConnection({
      apiBaseUrl: ctx.apiBaseUrl,
      projectId: envProjectId,
      timeoutMs: Math.min(ctx.timeoutMs, maxTransportTimeoutMs),
    });
    return {
      project: {
        project_id: current.project.project_id,
        title: current.project.title,
        host_id: current.project.host_id,
      },
      client: current.client,
    };
  }
  if (isProjectScopedRemoteForProject(ctx.remote as any, envProjectId)) {
    return {
      project: { project_id: envProjectId, title: envProjectId, host_id: null },
      client: ctx.remote.client,
    };
  }
  return undefined;
}
