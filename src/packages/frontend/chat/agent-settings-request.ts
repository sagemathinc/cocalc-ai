/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

const AGENT_SETTINGS_EVENT = "cocalc:agent-settings-request";

/**
 * Open the settings dialog of a conversation's agent, as its settings button
 * does. False when no settings control of that conversation is shown.
 */
export function requestAgentSettings(
  projectId: string,
  threadKey: string,
): boolean {
  // dispatchEvent is false once a control has taken the request.
  return !window.dispatchEvent(
    new CustomEvent(AGENT_SETTINGS_EVENT, {
      cancelable: true,
      detail: { projectId, threadKey },
    }),
  );
}

/** Several controls may show one conversation: only the first one opens. */
export function onAgentSettingsRequest(
  projectId: string,
  threadKey: string,
  open: () => void,
): () => void {
  const listener = (event: Event) => {
    const { detail } = event as CustomEvent;
    if (
      event.defaultPrevented ||
      detail?.projectId !== projectId ||
      detail?.threadKey !== threadKey
    )
      return;
    event.preventDefault();
    open();
  };
  window.addEventListener(AGENT_SETTINGS_EVENT, listener);
  return () => window.removeEventListener(AGENT_SETTINGS_EVENT, listener);
}
