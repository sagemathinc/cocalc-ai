/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { FALLBACK_ACCOUNT_UUID, isValidUUID } from "@cocalc/util/misc";
import { readApiKeyFile } from "./api-key-file";

export interface ManagedConnectorCredential {
  keyFile: string;
  sourceProjectId: string;
  // Daemon-only admission snapshot. null denies connector access without
  // removing the agent's independent source-project authority.
  keySnapshot?: string | null;
}

export function prepareManagedConnectorDaemonGlobals<
  T extends { managedConnector?: ManagedConnectorCredential },
>(globals: T): T {
  if (!globals.managedConnector) return globals;
  const managed = managedConnectorCredentialFromEnv({
    COCALC_CONNECTOR_API_KEY_FILE: globals.managedConnector.keyFile,
    COCALC_PROJECT_ID: globals.managedConnector.sourceProjectId,
  });
  if (!managed)
    throw new Error("managed CoCalc connector has no credential provider");
  let keySnapshot: string | null;
  try {
    keySnapshot = readManagedConnectorKey(managed.keyFile);
  } catch {
    keySnapshot = null;
  }
  return { ...globals, managedConnector: { ...managed, keySnapshot } };
}

export function managedConnectorCredentialFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ManagedConnectorCredential | undefined {
  const keyFile = `${env.COCALC_CONNECTOR_API_KEY_FILE ?? ""}`.trim();
  if (!keyFile) return;
  const sourceProjectId = `${env.COCALC_PROJECT_ID ?? ""}`.trim();
  if (!isValidUUID(sourceProjectId)) {
    throw new Error("managed CoCalc connector has no valid source project");
  }
  return { keyFile, sourceProjectId };
}

export function readManagedConnectorKey(keyFile: string): string {
  try {
    return readApiKeyFile(keyFile);
  } catch {
    throw new Error(
      "managed CoCalc connector credential is unavailable or file is invalid",
    );
  }
}

export function defaultApiKey({
  explicitKey,
  envKey,
  managedConnector,
}: {
  explicitKey?: string;
  envKey?: string;
  managedConnector?: ManagedConnectorCredential;
}): string | undefined {
  return (
    explicitKey?.trim() || (!managedConnector ? envKey?.trim() : undefined)
  );
}

// Whether the connection is not an account principal, so account-level hub
// RPCs (such as the hub's copy between projects) are refused for it: managed
// connector keys, agent tokens, and project-scoped keys or sessions.
// Account sessions and account-level API keys (account id on the remote) are
// account principals, and so is a hub-password session acting for a resolved
// account (ctx.accountId, with no project-scoped remote).
export function usesScopedCredential(ctx: {
  accountId?: string;
  managedConnector?: ManagedConnectorCredential;
  remote?: {
    user?: {
      account_id?: string | null;
      project_id?: string | null;
      auth_actor?: string;
    } | null;
  } | null;
}): boolean {
  if (ctx.managedConnector || ctx.remote?.user?.auth_actor === "agent") {
    return true;
  }
  // as hub calls do (core/context.ts), a project-scoped remote acts as the
  // project even if it also names an account
  if (`${ctx.remote?.user?.project_id ?? ""}`.trim()) return true;
  if (isValidUUID(`${ctx.remote?.user?.account_id ?? ""}`)) return false;
  const accountId = `${ctx.accountId ?? ""}`;
  return !isValidUUID(accountId) || accountId === FALLBACK_ACCOUNT_UUID;
}

export function apiKeyForProject(
  ctx: {
    apiKey?: string;
    managedConnector?: ManagedConnectorCredential;
  },
  projectId?: string,
): string | undefined {
  if (ctx.apiKey) return ctx.apiKey;
  const managed = ctx.managedConnector;
  if (!managed || projectId === managed.sourceProjectId) return;
  if (managed.keySnapshot === null)
    throw new Error("managed CoCalc connector credential is unavailable");
  if (managed.keySnapshot !== undefined) return managed.keySnapshot;
  return readManagedConnectorKey(managed.keyFile);
}
