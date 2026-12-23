/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import callHub from "@cocalc/conat/hub/call-hub";
import { isValidUUID } from "@cocalc/util/misc";
import {
  ACCOUNT_CREDENTIAL_IDENTITY_METADATA_KEY,
  ACCOUNT_CREDENTIAL_PROFILE_METADATA_KEY,
  ANTHROPIC_API_PROVIDER,
  CLAUDE_OAUTH_TOKEN_AUTHENTICATION,
  CLAUDE_SUBSCRIPTION_KIND,
  CLAUDE_SUBSCRIPTION_PROFILE_ID,
} from "@cocalc/util/ai/external-credential-profiles";
import { getMasterConatClient } from "../master-conat-client";
import { getLocalHostId } from "../sqlite/hosts";
import {
  CredentialRevokedError,
  credentialLookupError,
} from "./credential-http-relay";
import { packClaudeSubscriptionToken } from "./claude-subscription-token";

// Connected Claude subscriptions per account. A token cannot reveal its Claude
// account, so each Connect adds one; Reconnect replaces one in place.
export const CLAUDE_SUBSCRIPTION_MAX_ACTIVE = 15;

function caller() {
  const client = getMasterConatClient();
  const host_id = getLocalHostId();
  // Say which part is missing: this process may have no hub connection (not
  // set up, or already closed while the ACP worker stops) even though the
  // host itself is connected.
  if (!client)
    throw Error(
      "Claude account credentials are unavailable: this ACP worker has no hub connection",
    );
  if (!host_id)
    throw Error(
      "Claude account credentials are unavailable: this host's id is not known",
    );
  return { client, host_id };
}

function selector(accountId: string) {
  if (!isValidUUID(accountId)) throw Error("Invalid Claude credential owner");
  return {
    provider: ANTHROPIC_API_PROVIDER,
    kind: CLAUDE_SUBSCRIPTION_KIND,
    scope: "account" as const,
    owner_account_id: accountId,
  };
}

export async function getClaudeSubscriptionCredential(options: {
  projectId: string;
  accountId: string;
  credentialId: string;
}): Promise<{ payload: string; identity?: string; plan?: string }> {
  const { projectId, accountId, credentialId } = options;
  if (!isValidUUID(projectId) || !isValidUUID(credentialId))
    throw Error("Invalid Claude credential binding");
  const credential = await callHub({
    ...caller(),
    name: "hosts.getExternalCredential",
    args: [
      {
        project_id: projectId,
        selector: selector(accountId),
        credential_id: credentialId,
      },
    ],
    timeout: 15_000,
  }).catch((err) => {
    throw credentialLookupError(err);
  });
  if (
    credential?.id !== credentialId ||
    credential.metadata?.[ACCOUNT_CREDENTIAL_PROFILE_METADATA_KEY] !==
      CLAUDE_SUBSCRIPTION_PROFILE_ID ||
    typeof credential.payload !== "string"
  )
    throw new CredentialRevokedError(
      "Claude subscription credential is unavailable or revoked",
    );
  // A long-lived token cannot read its account's email or plan.
  const identity =
    credential.metadata[ACCOUNT_CREDENTIAL_IDENTITY_METADATA_KEY];
  const plan = credential.metadata.plan;
  return {
    payload: credential.payload,
    ...(typeof identity === "string" ? { identity } : {}),
    ...(typeof plan === "string" ? { plan } : {}),
  };
}

/**
 * Store a long-lived inference token. Reconnecting replaces the credential's
 * payload in place, converting a home snapshot to a token. The token cannot
 * reveal its Claude account, so reconnect cannot check that it is the same.
 */
export async function publishClaudeSubscriptionToken(options: {
  projectId: string;
  accountId: string;
  token: string;
  expiresAt?: string;
  credentialId?: string;
}): Promise<string> {
  const { projectId, accountId, token, expiresAt, credentialId } = options;
  if (!isValidUUID(projectId) || (credentialId && !isValidUUID(credentialId)))
    throw Error("Invalid Claude credential binding");
  if (credentialId)
    await getClaudeSubscriptionCredential({
      projectId,
      accountId,
      credentialId,
    });
  const result = await callHub({
    ...caller(),
    name: "hosts.upsertExternalCredential",
    args: [
      {
        project_id: projectId,
        selector: selector(accountId),
        payload: packClaudeSubscriptionToken(token),
        metadata: {
          [ACCOUNT_CREDENTIAL_PROFILE_METADATA_KEY]:
            CLAUDE_SUBSCRIPTION_PROFILE_ID,
          // Updates merge metadata: clear a replaced snapshot's identity.
          [ACCOUNT_CREDENTIAL_IDENTITY_METADATA_KEY]: null,
          plan: null,
          authentication: CLAUDE_OAUTH_TOKEN_AUTHENTICATION,
          billing: "claude-plan",
          ...(expiresAt ? { expires_at: expiresAt } : {}),
          verified_at: new Date().toISOString(),
        },
        credential_id: credentialId,
        create: !credentialId,
        max_active: credentialId ? undefined : CLAUDE_SUBSCRIPTION_MAX_ACTIVE,
      },
    ],
    timeout: 15_000,
  });
  if (!result?.id || !isValidUUID(result.id))
    throw Error("Claude subscription credential was not published");
  return result.id;
}
