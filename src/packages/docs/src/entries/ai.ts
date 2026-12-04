/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { DocsEntry } from "../types";
import { CLAUDE_CODE_BODY } from "../content/claude-code";
import { CLAUDE_MEMBERSHIP_BODY } from "../content/claude-membership";
import { CLAUDE_SUBSCRIPTION_IN_PROJECT_BODY } from "../content/claude-subscription-in-project";
import { AGENT_FEATURES_BODY } from "../content/agent-features";
import { AGENT_MEMORY_BODY } from "../content/agent-memory";
import { COCALC_ACCESS_BODY } from "../content/cocalc-access";
import { docsIcon, projectActionParameters } from "../helpers";
import {
  AI_CREDENTIALS_BODY,
  CODEX_CHAT_BODY,
  CODEX_SETTINGS_BODY,
  CODEX_CONVERSATIONS_BODY,
  CODEX_GOALS_BODY,
  CODEX_AUTOMATION_BODY,
  CODEX_NOTIFICATIONS_BODY,
  EDITOR_AGENT_BODY,
  MY_AGENTS_BODY,
} from "../content/ai";

export const AI_ENTRIES: DocsEntry[] = [
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: AGENT_FEATURES_BODY.trim(),
    category: "AI",
    id: "ai.agent-features",
    lastReviewed: "2026-12-01",
    noActionReason:
      "This reference compares workflows; follow its linked guides to configure or start work.",
    slug: "ai/agent-features",
    status: "ready",
    searchKeywords:
      "Codex Claude Code feature comparison matrix parity Agent Networks agent-to-agent messaging cross-project workbench artifacts goals schedules subagents build applications results compute connectors browser APIs",
    summary:
      "Find a workflow, then compare Codex and Claude Code tools, access, coordination, and results.",
    title: "Agent features: Codex and Claude Code",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CLAUDE_CODE_BODY.trim(),
    category: "AI",
    id: "ai.claude-code",
    lastReviewed: "2026-12-01",
    noActionReason:
      "Claude Code availability and payment methods depend on the site and account.",
    slug: "ai/claude-code",
    status: "ready",
    summary:
      "Use Claude Code in CoCalc: subscription or API-key access, project tools, billing, and permissions.",
    title: "Claude Code in CoCalc",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CLAUDE_MEMBERSHIP_BODY.trim(),
    category: "AI",
    id: "ai.claude-membership",
    lastReviewed: "2026-12-01",
    noActionReason:
      "CoCalc-funded Claude is not available; choose your own Claude subscription or API key in Claude settings.",
    requiredFeatures: ["site-funded-claude"],
    searchKeywords:
      "Claude Code CoCalc Membership included Claude site-funded allowance relay Haiku",
    slug: "ai/claude-membership",
    status: "ready",
    summary:
      "CoCalc-funded Claude is not available: use your own Claude subscription or Anthropic API key.",
    title: "Included Claude with CoCalc Membership",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CLAUDE_SUBSCRIPTION_IN_PROJECT_BODY.trim(),
    category: "AI",
    id: "ai.claude-subscription-in-project",
    lastReviewed: "2026-12-01",
    noActionReason:
      "This explains how your subscription or account API key is kept out of the project when Claude Code runs in it; nothing to start here.",
    slug: "ai/claude-subscription-in-project",
    status: "ready",
    searchKeywords:
      "Claude Pro Max subscription in project relay token credential collaborators shared project terms of service security",
    summary:
      "How your Claude subscription or account API key is kept out of the project when Claude Code runs in it, when its relay token works, and what sharing the project means.",
    title: "Claude subscriptions when Claude Code runs in the project",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: AGENT_MEMORY_BODY.trim(),
    category: "AI",
    id: "ai.agent-memory",
    lastReviewed: "2026-10-01",
    noActionReason:
      "Turn agent memory on or off in Settings -> AI; agents manage notes with the CLI.",
    slug: "ai/agent-memory",
    status: "ready",
    searchKeywords:
      "memory remember forget notes saved notes index persistent preferences namespaces search export Codex Claude project chat memory",
    summary:
      "Let Codex and Claude Code keep short notes across sessions and projects: turn it on, see what agents see, and manage notes.",
    title: "Agent memory",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: COCALC_ACCESS_BODY.trim(),
    category: "AI",
    id: "ai.cocalc-access",
    lastReviewed: "2026-09-26",
    noActionReason:
      "Configure CoCalc access from an existing named agent's header or composer.",
    slug: "ai/cocalc-access",
    status: "ready",
    summary:
      "Give an agent temporary access to selected CoCalc projects or all your projects.",
    title: "Give an agent CoCalc access",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: MY_AGENTS_BODY.trim(),
    category: "AI",
    id: "ai.my-agents",
    lastReviewed: "2026-09-24",
    noActionReason:
      "Choose New agent, or select an agent, under Agents in the sidebar; creating an agent requires account and project context.",
    slug: "ai/my-agents",
    status: "ready",
    summary:
      "Start an agent with a request, review its results, and continue the work from one workspace.",
    title: "Use the Agents workspace",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: AI_CREDENTIALS_BODY.trim(),
    category: "AI",
    id: "ai.connect-credentials",
    image: docsIcon(
      "/public/docs/connect-ai-access-522e86e1.webp",
      "AI access connected securely to a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "Choose access for Codex or Claude Code in agent settings; project-code credentials are configured separately.",
    slug: "ai/connect-credentials",
    status: "ready",
    searchKeywords:
      "Codex Claude Code Anthropic OpenAI ChatGPT Pro Max membership subscription payment method API key credentials",
    summary:
      "Choose subscription or API-key access for Codex and Claude Code, membership access for Codex where available, and configure keys for project code.",
    title: "Connect AI access",
  },
  {
    actions: [
      {
        description: "Open Codex chat in the active project.",
        executable: true,
        id: "project.codex.open",
        label: "Open Codex",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_CHAT_BODY.trim(),
    category: "AI",
    id: "ai.codex-chat",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex chat working with project files, terminals, and notebooks",
    ),
    lastReviewed: "2026-09-07",
    slug: "ai/codex-chat",
    status: "ready",
    searchKeywords:
      "Codex agent task application analyze build artifact review results browser chat revise",
    summary:
      "Start a task with Codex, review its results beside the chat, and continue with changes.",
    title: "Open Codex chat",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_SETTINGS_BODY.trim(),
    category: "AI",
    id: "ai.codex-settings",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/codex-settings",
    status: "ready",
    summary:
      "Choose access, models, reasoning, speed, defaults, and parallel workers.",
    title: "Configure Codex chats",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_CONVERSATIONS_BODY.trim(),
    category: "AI",
    id: "ai.codex-conversations",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/codex-conversations",
    status: "ready",
    summary:
      "Steer running work, queue follow-ups, send to existing threads from the CLI, choose a working directory, and fork context.",
    title: "Guide and fork Codex conversations",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_GOALS_BODY.trim(),
    category: "AI",
    id: "ai.codex-goals",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/codex-goals",
    status: "ready",
    summary:
      "Manage continuing objectives and answer blocking or asynchronous questions.",
    title: "Goals and questions",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_AUTOMATION_BODY.trim(),
    category: "AI",
    id: "ai.codex-automation",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/codex-automation",
    status: "ready",
    searchKeywords:
      "sensor sensors schedule automation wake watch periodic approve script cron",
    summary:
      "Schedule prompts for an agent, and let it watch for events with one-shot watchers or approved scripts that wake it.",
    title: "Watch for events with sensors",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: CODEX_NOTIFICATIONS_BODY.trim(),
    category: "AI",
    id: "ai.codex-notifications",
    searchKeywords:
      "Stop all active or uncertain completion notifications inbox email toast browser activity sessions",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-11-23",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/codex-notifications",
    status: "ready",
    summary:
      "Choose how agents notify you when they need attention or a turn fails, and inspect or stop ongoing Codex sessions.",
    title: "Notifications and session activity",
  },
  {
    audiences: ["agents", "researchers", "students", "teams"],
    body: EDITOR_AGENT_BODY.trim(),
    category: "AI",
    id: "ai.editor-agent",
    image: docsIcon(
      "/public/docs/codex-chat-3008e11e.webp",
      "Codex working in a CoCalc project",
    ),
    lastReviewed: "2026-09-07",
    noActionReason:
      "This workflow uses controls in an existing chat or account; start from the linked Open Codex chat guide.",
    slug: "ai/editor-agent",
    status: "ready",
    summary:
      "Supply document context, select a conversation, review prepared prompts, and reuse generated images.",
    title: "Use Agent from an editor",
  },
];
