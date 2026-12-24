/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { NamedAgent } from "@cocalc/conat/agents/personal";
import {
  copyPaymentSelection,
  requireSavedPaymentSelectionToCopy,
} from "@cocalc/frontend/chat/payment-selection-store";
import { personalAgentApi } from "./api";

/** A new thread for a named agent, paid the way its thread is now. */
export async function startFreshConversation(
  agent: Pick<NamedAgent, "endpoint" | "thread_id" | "path">,
  accountId?: string,
): Promise<void> {
  const { project_id, agent_id } = agent.endpoint;
  // The server copies the choice it has, and never changes that copy later.
  await requireSavedPaymentSelectionToCopy({
    accountId,
    projectId: project_id,
    threadKey: agent.thread_id,
  });
  const next = await personalAgentApi().startFreshConversation({
    project_id,
    agent_id,
    expected_thread_id: agent.thread_id,
  });
  // The server keeps the payment choice; refresh the cached copy.
  await copyPaymentSelection({
    accountId,
    from: { project_id, thread_id: agent.thread_id },
    to: { project_id, thread_id: next.thread_id, path: agent.path },
  });
}
