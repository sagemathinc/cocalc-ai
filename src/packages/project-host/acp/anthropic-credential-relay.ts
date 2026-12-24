/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import callHub from "@cocalc/conat/hub/call-hub";
import getLogger from "@cocalc/backend/logger";
import { isValidUUID } from "@cocalc/util/misc";
import {
  ACCOUNT_CREDENTIAL_PROFILE_METADATA_KEY,
  ANTHROPIC_API_KEY_KIND,
  ANTHROPIC_API_KEY_PROFILE_ID,
  ANTHROPIC_API_PROVIDER,
} from "@cocalc/util/ai/external-credential-profiles";
import { getMasterConatClient } from "../master-conat-client";
import { getLocalHostId } from "../sqlite/hosts";
import {
  CredentialAccessError,
  CredentialRevokedError,
  credentialLookupError,
} from "./credential-http-relay";

const logger = getLogger("project-host:acp:anthropic-credential-relay");

const KEY_CHECK_FAILED =
  "Your Anthropic key could not be checked just now. Nothing was sent to Claude. Wait a minute, then send your message again. If this keeps happening, report it to the site administrator.";

/**
 * The account's Anthropic API key, resolved now from the hub. It stays on the
 * host: Claude Code in the project reaches it only through a relay session
 * (claude-subscription-in-project.ts).
 */
export async function getAnthropicAccountCredential({
  projectId,
  accountId,
  credentialId,
}: {
  projectId: string;
  accountId: string;
  credentialId: string;
}): Promise<string> {
  if (
    !isValidUUID(projectId) ||
    !isValidUUID(accountId) ||
    !isValidUUID(credentialId)
  ) {
    throw Error("Invalid Anthropic credential relay binding");
  }
  const client = getMasterConatClient();
  const host_id = getLocalHostId();
  // Say which part is missing: this process may have no hub connection (not
  // set up, or already closed while the ACP worker stops) even though the
  // host itself is connected.
  if (!client)
    throw Error(
      "Anthropic credentials are unavailable: this ACP worker has no hub connection",
    );
  if (!host_id)
    throw Error(
      "Anthropic credentials are unavailable: this host's id is not known",
    );
  const credential = await callHub({
    client,
    host_id,
    name: "hosts.getExternalCredential",
    args: [
      {
        project_id: projectId,
        selector: {
          provider: ANTHROPIC_API_PROVIDER,
          kind: ANTHROPIC_API_KEY_KIND,
          scope: "account" as const,
          owner_account_id: accountId,
        },
        credential_id: credentialId,
      },
    ],
    timeout: 15_000,
  }).catch((err) => {
    throw credentialLookupError(err);
  });
  if (
    credential?.id !== credentialId ||
    credential?.metadata?.[ACCOUNT_CREDENTIAL_PROFILE_METADATA_KEY] !==
      ANTHROPIC_API_KEY_PROFILE_ID ||
    typeof credential?.payload !== "string" ||
    !credential.payload.trim()
  ) {
    throw new CredentialRevokedError(
      "Anthropic credential is unavailable or revoked",
    );
  }
  return credential.payload.trim();
}

export async function validateAnthropicAccountCredentialAuthority(args: {
  projectId: string;
  accountId: string;
  credentialId: string;
}): Promise<void> {
  await getAnthropicAccountCredential(args);
}

/**
 * Records the credential's use. Throws CredentialRevokedError when the hub
 * answers that it is no longer this account's; a call that failed says nothing
 * about the credential itself.
 */
export async function touchAnthropicAccountCredential({
  projectId,
  accountId,
  credentialId,
}: {
  projectId: string;
  accountId: string;
  credentialId: string;
}): Promise<void> {
  const client = getMasterConatClient();
  const host_id = getLocalHostId();
  if (!client || !host_id) throw Error(KEY_CHECK_FAILED);
  let touched: unknown;
  try {
    touched = await callHub({
      client,
      host_id,
      name: "hosts.touchExternalCredential",
      args: [
        {
          project_id: projectId,
          selector: {
            provider: ANTHROPIC_API_PROVIDER,
            kind: ANTHROPIC_API_KEY_KIND,
            scope: "account" as const,
            owner_account_id: accountId,
          },
          credential_id: credentialId,
        },
      ],
      timeout: 15_000,
    });
  } catch (err) {
    const known = credentialLookupError(err);
    if (known instanceof CredentialAccessError) throw known;
    logger.warn("could not record the use of an Anthropic API key", `${err}`);
    throw Error(KEY_CHECK_FAILED);
  }
  if (!touched)
    throw new CredentialRevokedError(
      "Anthropic credential is unavailable or revoked",
    );
}
