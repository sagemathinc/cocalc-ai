import type { HarnessBinding, HarnessProcess } from "@cocalc/ai/acp/harness";
import { parseAcpHarnessProfile } from "@cocalc/util/ai/runtime";
import { isValidUUID } from "@cocalc/util/misc";
import { getProject } from "../sqlite/projects";
import { claudeCodeToolsDir } from "./claude-code-tools";
import { launchClaudeInProject } from "./claude-subscription-in-project";
import {
  CUSTOM_ACP_HARNESS_UNAVAILABLE,
  SITE_FUNDED_CLAUDE_UNAVAILABLE,
} from "./harness-authority";

/**
 * Internal worker launcher. Admission must authorize the principal before
 * calling. Claude Code is the only agent run this way, and only in the
 * project's own container (claude-subscription-in-project.ts).
 */
export async function launchHarnessInProject(
  binding: HarnessBinding,
  conversation: { path: string; threadId: string; sessionId?: string },
): Promise<HarnessProcess> {
  const { projectId, accountId } = binding;
  const profile = parseAcpHarnessProfile(binding.profile);
  // Threads made before these were removed: say so, never crash.
  if (profile.version === 1) throw Error(CUSTOM_ACP_HARNESS_UNAVAILABLE);
  if (binding.credential.mode === "site-funded")
    throw Error(SITE_FUNDED_CLAUDE_UNAVAILABLE);
  if (
    !isValidUUID(projectId) ||
    !isValidUUID(accountId) ||
    !getProject(projectId)
  )
    throw Error("ACP project is not available on this host");
  // Claude Code comes from the host's tools (under /opt/cocalc/bin2 in the
  // project): say so plainly when they lack it, before starting anything.
  await claudeCodeToolsDir();
  return await launchClaudeInProject(
    { ...binding, profile },
    {
      path: conversation?.path,
      threadId: conversation?.threadId,
      ...(conversation?.sessionId ? { sessionId: conversation.sessionId } : {}),
    },
  );
}
