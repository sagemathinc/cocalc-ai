/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The host names a Claude subscription in the chat by the start of its id
// (claudeSubscriptionRef in lite/hub/acp/claude-pool.ts), since all
// collaborators read the chat and the owner's name for it is often an email
// address. Here its owner, and nobody else, sees that name instead.

import { useEffect, useState } from "react";
import type { ExternalCredentialInfo } from "@cocalc/conat/hub/api/system";
import {
  listClaudeCredentials,
  onClaudeCredentialsChanged,
} from "./claude-payment-status";

const REF = /\bClaude subscription ([0-9a-f]{8})\b/g;

// The text is markdown: the name is shown as it is.
const plain = (name: string) => name.replace(/[\\`*_[\]<>#~|$]/g, "\\$&");

export function nameClaudeSubscriptions(
  text: string,
  credentials: Pick<ExternalCredentialInfo, "id" | "metadata">[],
): string {
  return text.replace(REF, (ref, start) => {
    const found = credentials.filter(({ id }) => id.startsWith(start));
    const label =
      found.length === 1 ? `${found[0].metadata?.label ?? ""}`.trim() : "";
    return label ? plain(label) : ref;
  });
}

/** The text with the viewer's own names. Asks for them only if it has a
 * reference to replace. */
export function useNamedClaudeSubscriptions(text: string): string {
  const [credentials, setCredentials] = useState<ExternalCredentialInfo[]>([]);
  const needed = text.search(REF) >= 0;
  useEffect(() => {
    if (!needed) return;
    let active = true;
    const load = () =>
      void listClaudeCredentials()
        .then((rows) => {
          if (active) setCredentials(rows);
        })
        .catch(() => {});
    load();
    const off = onClaudeCredentialsChanged(load);
    return () => {
      active = false;
      off();
    };
  }, [needed]);
  return needed ? nameClaudeSubscriptions(text, credentials) : text;
}
