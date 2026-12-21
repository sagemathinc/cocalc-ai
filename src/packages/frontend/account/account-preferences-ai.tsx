/*
 *  This file is part of CoCalc: Copyright © 2025 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { AgentMemoryPanel } from "./agent-memory-settings";
import {
  AGENT_LOCATION_LABEL,
  AgentLocationSetting,
} from "./agent-location-setting";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { Alert, Button, Modal, Typography } from "antd";
import { useState } from "react";
import { defineMessage } from "react-intl";
import AIAvatar from "@cocalc/frontend/components/ai-avatar";
import { labels } from "@cocalc/frontend/i18n";
import { lite } from "@cocalc/frontend/lite";
import { OtherSettings } from "./other-settings";
import { CodexCredentialsPanel } from "./codex-credentials-panel";
import { CodexDefaultsPanel } from "./codex-defaults-panel";
import {
  CODEX_CREDENTIALS_LABELS,
  CODEX_DEFAULTS_LABELS,
  CODEX_SUBAGENTS_LABEL,
} from "./codex-labels";
import { CodexSubagentConcurrencyField } from "./codex-subagent-concurrency";
import CodexSessionsPanel from "./codex-sessions-panel";
import LiteAISettings from "./lite-ai-settings";
import { AIUsageStatus } from "@cocalc/frontend/misc/ai-usage-status";
import { useIncludedAiEnabled } from "@cocalc/frontend/misc/use-included-ai";
import type { SettingsPageDefinition } from "./settings-page";
import { Panel } from "@cocalc/frontend/antd-bootstrap";

const CODEX_SESSIONS_TITLE = "Codex sessions";

export const ACCOUNT_PREFERENCES_AI_PAGE = {
  component: AccountPreferencesAI,
  description: defineMessage({
    id: "account.settings.overview.ai",
    defaultMessage: "Configure AI assistant settings and integrations.",
  }),
  controls: [
    CODEX_SESSIONS_TITLE,
    CODEX_SUBAGENTS_LABEL,
    ...Object.values(CODEX_DEFAULTS_LABELS),
    ...Object.values(CODEX_CREDENTIALS_LABELS),
    "Agent memory",
    AGENT_LOCATION_LABEL,
  ],
  icon: ({ context }) => (
    <AIAvatar
      size={context === "overview" ? 24 : 16}
      style={context === "menu" ? { top: "-5px" } : undefined}
    />
  ),
  key: "ai",
  label: labels.ai,
} satisfies SettingsPageDefinition;

export function AccountPreferencesAI() {
  const other_settings = useTypedRedux("account", "other_settings");
  const stripe_customer = useTypedRedux("account", "stripe_customer");
  // whether the site funds AI (site-funded Codex on)
  const includedAi = useIncludedAiEnabled();
  const [codexSessionsOpen, setCodexSessionsOpen] = useState(false);
  const codexSessionsSection = (
    <Panel header={CODEX_SESSIONS_TITLE}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 10 }}>
        Review current and recent Codex sessions, jump back to their chat files,
        and stop any turns that might still be using AI resources.
      </Typography.Paragraph>
      <Button onClick={() => setCodexSessionsOpen(true)}>
        View Codex sessions
      </Button>
      <Modal
        title={CODEX_SESSIONS_TITLE}
        open={codexSessionsOpen}
        onCancel={() => setCodexSessionsOpen(false)}
        footer={null}
        width={1200}
      >
        <CodexSessionsPanel />
      </Modal>
    </Panel>
  );

  if (lite) {
    return (
      <>
        {codexSessionsSection}
        <Typography.Title level={4} style={{ marginBottom: 8 }}>
          Choose one: ChatGPT Plan or OpenAI API key
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          Configure one Codex payment method for Lite.
        </Typography.Paragraph>
        <Alert
          type="info"
          showIcon
          title="If both are configured, ChatGPT Plan is used."
          style={{ marginBottom: 12 }}
        />
        <CodexCredentialsPanel />
        <CodexSubagentConcurrencyField />
        <CodexDefaultsPanel other_settings={other_settings} />
        <LiteAISettings />
        <Panel header="Your time and location for agents">
          <AgentLocationSetting />
        </Panel>
      </>
    );
  }

  return (
    <>
      {codexSessionsSection}
      <OtherSettings
        other_settings={other_settings}
        is_stripe_customer={
          !!stripe_customer?.getIn(["subscriptions", "total_count"])
        }
        mode="ai"
      />
      <Panel header={includedAi ? "AI usage" : "Your AI subscription"}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {includedAi
            ? "Current 5-hour and 7-day AI usage included with your membership. You can also use your own subscription or API key: "
            : "AI in CoCalc uses your own subscription or API key. "}
          Connect a ChatGPT plan or an OpenAI API key below to use Codex. To use
          Claude Code, connect your Claude Pro or Max subscription with
          &ldquo;Configure Claude Code&rdquo; when you set up a Claude Code
          agent.
        </Typography.Paragraph>
        <AIUsageStatus variant="full" showHelp />
      </Panel>
      <CodexCredentialsPanel />
      <CodexSubagentConcurrencyField />
      <CodexDefaultsPanel other_settings={other_settings} />
      <Panel header="Agent memory">
        <AgentMemoryPanel />
      </Panel>
      <Panel header="Your time and location for agents">
        <AgentLocationSetting />
      </Panel>
    </>
  );
}
