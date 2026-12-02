/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { projectNetworkPolicyFromRunQuota } from "../network-policy-quota";
import {
  RestrictedEgressProxy,
  type RestrictedEgressProxySession,
} from "../restricted-egress-proxy";
import { getProject } from "../sqlite/projects";

// Hosts Claude Code needs for model traffic and subscription (OAuth) access,
// taken from Claude Code 2.1.x: the Messages API and OAuth profile/usage
// (api.anthropic.com), OAuth token refresh (platform.claude.com), sign-in client
// metadata (claude.ai). Only connector-enabled subscription sessions also get
// the claude.ai connector endpoint (mcp-proxy.anthropic.com).
// Telemetry, error reporting and self-update hosts are deliberately absent;
// Claude Code treats those failures as non-fatal.
const ALLOWED_ANTHROPIC_HOSTS = new Set([
  "api.anthropic.com",
  "platform.claude.com",
  "claude.ai",
]);
const CONNECTOR_HOST = "mcp-proxy.anthropic.com";
const CONNECTOR_HOSTS = new Set([...ALLOWED_ANTHROPIC_HOSTS, CONNECTOR_HOST]);

const proxy = new RestrictedEgressProxy({
  name: "Claude",
  username: "cocalc-claude",
  allowedHosts: CONNECTOR_HOSTS,
});

// Local names must never go through the proxy (e.g. COCALC_API_URL).
const NO_PROXY = "localhost,127.0.0.1,::1,host.containers.internal";

export interface ClaudeRestrictedEgress {
  env: Record<string, string>;
  close: () => void;
}

export function isAllowedClaudeEgressTarget(
  rawTarget: string,
  claudeAiConnectors = false,
): boolean {
  if (!proxy.isAllowedTarget(rawTarget)) return false;
  return (
    claudeAiConnectors ||
    new URL(`http://${rawTarget}`).hostname.toLowerCase().replace(/\.$/, "") !==
      CONNECTOR_HOST
  );
}

export function projectNeedsRestrictedClaudeEgress(projectId: string): boolean {
  return (
    projectNetworkPolicyFromRunQuota(getProject(projectId)?.run_quota) ===
    "disabled"
  );
}

/**
 * For a project without internet access, start a proxy session that lets
 * Claude Code (run in the project with the project's own API key) reach
 * Anthropic, and return the environment that selects it. Only Anthropic's
 * hosts: Claude's commands inherit the proxy, and must not regain general
 * internet access through it.
 */
export async function startClaudeRestrictedEgress({
  projectId,
  claudeAiConnectors = false,
}: {
  projectId: string;
  claudeAiConnectors?: boolean;
}): Promise<ClaudeRestrictedEgress | undefined> {
  if (!projectNeedsRestrictedClaudeEgress(projectId)) return;
  const session: RestrictedEgressProxySession = await proxy.startSession({
    allowedHosts: claudeAiConnectors
      ? CONNECTOR_HOSTS
      : ALLOWED_ANTHROPIC_HOSTS,
    deniedHosts: claudeAiConnectors ? new Set() : new Set([CONNECTOR_HOST]),
  });
  return {
    env: {
      HTTPS_PROXY: session.proxyUrl,
      https_proxy: session.proxyUrl,
      NO_PROXY,
      no_proxy: NO_PROXY,
    },
    close: session.close,
  };
}

export function shutdownClaudeRestrictedEgressForTesting(): Promise<void> {
  return proxy.shutdown();
}
