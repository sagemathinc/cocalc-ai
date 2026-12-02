/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import type { HarnessBinding } from "@cocalc/ai/acp/harness";
import { validateAnthropicAccountCredentialAuthority } from "./anthropic-credential-relay";
import { getClaudeSubscriptionCredential } from "./claude-subscription-registry";

/** For a thread whose agent is a custom (project-configured) ACP harness. */
export const CUSTOM_ACP_HARNESS_UNAVAILABLE =
  "Custom ACP agents are no longer available. Start a new Claude Code or Codex agent instead.";

/** For a thread that chose CoCalc-funded (included) Claude. */
export const SITE_FUNDED_CLAUDE_UNAVAILABLE =
  "CoCalc-funded Claude is not available; use your own Claude subscription or API key.";

export async function validateHarnessAuthority(
  binding: HarnessBinding,
): Promise<void> {
  if (binding.profile.version === 1)
    throw Error(CUSTOM_ACP_HARNESS_UNAVAILABLE);
  if (binding.credential.mode === "site-funded")
    throw Error(SITE_FUNDED_CLAUDE_UNAVAILABLE);
  if (
    binding.credential.mode !== "account-api-key" &&
    binding.credential.mode !== "account-subscription"
  )
    return;
  if (
    binding.profile.version !== 2 ||
    binding.profile.id !== "claude-code" ||
    binding.credential.provider !== "anthropic"
  ) {
    throw Error("Unsupported account credential binding");
  }
  const args = {
    projectId: binding.projectId,
    accountId: binding.accountId,
    credentialId: binding.credential.credentialId,
  };
  if (binding.credential.mode === "account-subscription") {
    await getClaudeSubscriptionCredential(args);
  } else {
    await validateAnthropicAccountCredentialAuthority(args);
  }
}
