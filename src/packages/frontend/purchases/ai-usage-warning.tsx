/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button, Modal, Progress, Space, Typography } from "antd";
import { useEffect, useMemo, useState } from "react";

import {
  getWarningAIUsage,
  shouldPollUsageWarnings,
  warningPollInterval,
} from "@cocalc/frontend/account/membership-usage-cache";
import {
  React,
  useActions,
  useTypedRedux,
} from "@cocalc/frontend/app-framework";
import { Tooltip } from "@cocalc/frontend/components";
import { openAccountSettings } from "@cocalc/frontend/account/settings-routing";
import { Icon } from "@cocalc/frontend/components/icon";
import type { PageStyle } from "@cocalc/frontend/app/top-nav-consts";
import { TOP_BAR_ELEMENT_CLASS } from "@cocalc/frontend/app/top-nav-consts";
import type { AIUsageStatus as AIUsageStatusResponse } from "@cocalc/conat/hub/api/purchases";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { useIncludedAiEnabled } from "@cocalc/frontend/misc/use-included-ai";
import { SITE_FUNDED_USAGE_WARNING_THRESHOLDS } from "@cocalc/util/ai/site-funded-codex";

const { Text } = Typography;

const AI_USAGE_WARNING_POLL_MS = 60_000;
// The same levels as the usage warning shown on agent turns: 80% and 95%.
export const [AI_USAGE_SEVERE_THRESHOLD, AI_USAGE_WARNING_THRESHOLD] =
  SITE_FUNDED_USAGE_WARNING_THRESHOLDS.map((percent) => percent / 100);

type WarningSeverity = "warning" | "severe" | "blocked";

export interface AIWindowWarning {
  window: "5h" | "7d";
  used: number;
  limit: number;
  remaining?: number;
  reset_at?: Date | string;
  reset_in?: string;
  ratio: number;
  percent: number;
  severity: WarningSeverity;
}

function formatResetAt(resetAt?: Date | string): string | undefined {
  if (!resetAt) return;
  const date = new Date(resetAt);
  if (!Number.isFinite(date.getTime())) return;
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function getAIWindowWarnings(
  status: AIUsageStatusResponse | null | undefined,
  threshold = AI_USAGE_WARNING_THRESHOLD,
): AIWindowWarning[] {
  const warnings: AIWindowWarning[] = [];
  for (const window of status?.windows ?? []) {
    if (
      typeof window.limit !== "number" ||
      !Number.isFinite(window.limit) ||
      !(window.limit > 0)
    ) {
      continue;
    }
    const ratio = window.used / window.limit;
    if (!(ratio >= threshold)) continue;
    warnings.push({
      ...window,
      limit: window.limit,
      ratio,
      percent: Math.round(ratio * 100),
      severity:
        ratio >= 1
          ? "blocked"
          : ratio >= AI_USAGE_SEVERE_THRESHOLD
            ? "severe"
            : "warning",
    });
  }
  warnings.sort((a, b) => {
    const order: Record<WarningSeverity, number> = {
      blocked: 0,
      severe: 1,
      warning: 2,
    };
    if (a.severity !== b.severity) return order[a.severity] - order[b.severity];
    return b.ratio - a.ratio;
  });
  return warnings;
}

function getSummaryLabel(warning: AIWindowWarning, isNarrow: boolean): string {
  if (warning.severity === "blocked") {
    return isNarrow ? "AI blocked" : "AI blocked";
  }
  if (isNarrow) {
    return `AI ${warning.window} ${warning.percent}%`;
  }
  return `AI ${warning.window} ${warning.percent}%`;
}

function getSummaryTooltip(warnings: AIWindowWarning[]): string {
  if (warnings.length === 0) return "";
  return warnings
    .map(
      (warning) =>
        `${warning.window}: ${warning.used} of ${warning.limit} units (${warning.percent}%)`,
    )
    .join(" • ");
}

// The dialog's explanation. With site-funded Codex off no membership includes
// AI for Codex or Claude Code, so the windows only limit AI that CoCalc pays
// for.
export function aiUsageWarningText(includedAi: boolean): string {
  return includedAi
    ? "Included AI usage is limited by both a 5-hour window and a 7-day window. When a limit is hit, AI features and agent turns that use included AI usage stop until usage rolls out of the window. To keep going, connect your own ChatGPT plan or OpenAI API key in AI settings."
    : "These 5-hour and 7-day limits apply only to AI usage that CoCalc pays for. When a limit is hit, that usage stops until it rolls out of the window. Codex and Claude Code use your own subscription or API key, which these limits do not affect.";
}

export const AIUsageWarning: React.FC<{
  pageStyle: PageStyle;
}> = React.memo(({ pageStyle }: { pageStyle: PageStyle }) => {
  const account_id = useTypedRedux("account", "account_id");
  const is_logged_in = useTypedRedux("account", "is_logged_in");
  const page_actions = useActions("page");
  const includedAi = useIncludedAiEnabled();
  const [status, setStatus] = useState<AIUsageStatusResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [dismissedWarningKey, setDismissedWarningKey] = useState<
    string | undefined
  >();

  useEffect(() => {
    if (!account_id || !is_logged_in) {
      setStatus(null);
      return;
    }
    let mounted = true;
    const load = async () => {
      if (!shouldPollUsageWarnings()) return;
      try {
        const next = await getWarningAIUsage(account_id);
        if (mounted) {
          setStatus(next ?? null);
        }
      } catch {
        if (mounted) {
          setStatus(null);
        }
      }
    };
    void load();
    const interval = setInterval(
      () => void load(),
      warningPollInterval(AI_USAGE_WARNING_POLL_MS),
    );
    const refresh = () => void load();
    window.addEventListener("cocalc:membership-changed", refresh);
    return () => {
      mounted = false;
      clearInterval(interval);
      window.removeEventListener("cocalc:membership-changed", refresh);
    };
  }, [account_id, is_logged_in]);

  const warnings = useMemo(() => getAIWindowWarnings(status), [status]);
  const primary = warnings[0];
  const primaryWarningKey =
    primary?.severity === "warning"
      ? `${primary.window}:${primary.severity}`
      : undefined;
  const dismissed =
    primaryWarningKey != null && dismissedWarningKey === primaryWarningKey;
  if (!account_id || !is_logged_in || primary == null || dismissed) {
    return null;
  }

  const severe =
    primary.severity === "blocked" || primary.severity === "severe";
  const outerStyle = {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    cursor: "pointer",
    border: "none",
    background: "transparent",
    font: "inherit",
    padding: `${pageStyle.topPaddingIcons} ${pageStyle.sidePaddingIcons}`,
    height: `${pageStyle.height}px`,
  };

  const pillStyle = {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    borderRadius: "999px",
    padding: pageStyle.isNarrow ? "4px 8px" : "5px 10px",
    background: severe ? UI_COLORS.dangerBg : UI_COLORS.warningBg,
    color: severe ? UI_COLORS.danger : UI_COLORS.warning,
    border: `1px solid ${severe ? UI_COLORS.danger : UI_COLORS.warning}`,
    fontSize: pageStyle.isNarrow ? "11px" : "12px",
    fontWeight: 600,
    lineHeight: 1,
    whiteSpace: "nowrap",
  } as const;

  const modalTitle =
    primary.severity === "blocked"
      ? "AI usage limit reached"
      : primary.severity === "severe"
        ? "AI usage warning"
        : "AI usage nearing limit";

  return (
    <>
      <Tooltip
        title={getSummaryTooltip(warnings)}
        mouseEnterDelay={0.4}
        mouseLeaveDelay={0}
        placement="bottom"
      >
        <button
          type="button"
          style={outerStyle}
          onClick={() => setOpen(true)}
          className={TOP_BAR_ELEMENT_CLASS}
          aria-haspopup="dialog"
          // The visible label comes first, so speech input can name it.
          aria-label={`${getSummaryLabel(primary, pageStyle.isNarrow)}: ${modalTitle}. ${getSummaryTooltip(warnings)}`}
          data-cocalc-ai-usage-warning
        >
          <span style={pillStyle}>
            <Icon name="robot" />
            <span>{getSummaryLabel(primary, pageStyle.isNarrow)}</span>
          </span>
        </button>
      </Tooltip>
      <Modal
        title={modalTitle}
        open={open}
        onCancel={() => setOpen(false)}
        footer={[
          ...(primary.severity === "warning"
            ? [
                <Button
                  key="dismiss"
                  onClick={() => {
                    setDismissedWarningKey(primaryWarningKey);
                    setOpen(false);
                  }}
                >
                  Dismiss for now
                </Button>,
              ]
            : []),
          <Button
            key="details"
            onClick={() => {
              setOpen(false);
              page_actions.set_active_tab("account");
            }}
          >
            Open usage details
          </Button>,
          <Button
            key="pricing"
            href="https://chatgpt.com/pricing"
            target="_blank"
            rel="noreferrer"
          >
            View ChatGPT plans
          </Button>,
          <Button
            key="settings"
            type="primary"
            onClick={() => {
              setOpen(false);
              openAccountSettings({ page: "ai" });
            }}
          >
            Open AI settings
          </Button>,
        ]}
        width={720}
      >
        <Space vertical size="middle" style={{ width: "100%" }}>
          <Text>{aiUsageWarningText(includedAi)}</Text>
          {warnings.map((warning) => (
            <div key={warning.window}>
              <Space
                align="center"
                style={{ width: "100%", justifyContent: "space-between" }}
              >
                <Text strong>{warning.window} window</Text>
                <Text
                  type={warning.severity === "blocked" ? "danger" : undefined}
                >
                  {warning.used} of {warning.limit} units ({warning.percent}%)
                </Text>
              </Space>
              {(warning.reset_at || warning.reset_in) && (
                <div style={{ marginTop: "4px" }}>
                  <Text type="secondary">
                    {warning.reset_at
                      ? `Next reset ${formatResetAt(warning.reset_at)}`
                      : ""}
                    {warning.reset_in ? ` · in ${warning.reset_in}` : ""}
                  </Text>
                </div>
              )}
              <div style={{ marginTop: "6px" }}>
                <Progress
                  percent={Math.min(100, warning.percent)}
                  status={
                    warning.severity === "blocked" ||
                    warning.severity === "severe"
                      ? "exception"
                      : "active"
                  }
                />
              </div>
            </div>
          ))}
        </Space>
      </Modal>
    </>
  );
});
