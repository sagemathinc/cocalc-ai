/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import type { ProjectCryptominingEvidence } from "@cocalc/conat/hub/api/system";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  banClusterAccountAndEquivalentEmails,
  getClusterAccountById,
} from "@cocalc/server/inter-bay/accounts";
import {
  getProjectOwnerAccountId,
  getProjectUserAccountIds,
} from "./project-usage";
import { resolveRuntimeMembership } from "./runtime-resolution";

const logger = getLogger("server:membership:cryptomining-abuse");
const DEFAULT_NEW_ACCOUNT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProjectCryptominingAbuseSettings {
  enforcement_enabled: boolean;
  auto_ban_enabled: boolean;
}

export interface ProjectCryptominingAbuseDecision {
  should_stop_project: boolean;
  auto_banned: boolean;
  abuse_kind?: "cryptomining" | "prohibited_qemu";
  membership_class?: string;
  membership_source?: string;
  account_age_ms?: number;
  account_owns_project?: boolean;
  account_is_sole_project_user?: boolean;
  account_exempt?: boolean;
  ban_error?: string;
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = `${process.env[name] ?? ""}`.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function settingEnabled(value: unknown): boolean {
  return value === true || value === "yes" || value === "true";
}

export async function getProjectCryptominingAbuseSettings(): Promise<ProjectCryptominingAbuseSettings> {
  const settings = await getServerSettings();
  return {
    enforcement_enabled: settingEnabled(
      settings.cryptomining_abuse_enforcement_enabled,
    ),
    auto_ban_enabled: settingEnabled(
      settings.cryptomining_abuse_auto_ban_enabled,
    ),
  };
}

export function sanitizeCryptominingEvidenceMetadata({
  metadata,
  enforcement_enabled,
}: {
  metadata?: Record<string, unknown>;
  enforcement_enabled: boolean;
}): Record<string, unknown> | undefined {
  if (
    enforcement_enabled ||
    !metadata ||
    !("cryptomining_evidence" in metadata)
  ) {
    return metadata;
  }
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => key !== "cryptomining_evidence"),
  );
}

export function isHighConfidenceCryptominingEvidence(
  evidence: ProjectCryptominingEvidence | undefined,
): evidence is ProjectCryptominingEvidence {
  return evidence?.confidence === "high" && (evidence.signals?.length ?? 0) > 0;
}

function abuseKind(
  evidence: ProjectCryptominingEvidence,
): "cryptomining" | "prohibited_qemu" {
  return evidence.signals.some((signal) => signal.kind === "qemu_execution")
    ? "prohibited_qemu"
    : "cryptomining";
}

function createdTimeMs(created: unknown): number | undefined {
  if (created instanceof Date) return created.getTime();
  if (typeof created === "number" && Number.isFinite(created)) return created;
  if (typeof created === "string") {
    const value = Date.parse(created);
    return Number.isFinite(value) ? value : undefined;
  }
}

export async function handleProjectCryptominingEvidence({
  account_id,
  project_id,
  evidence,
  now = new Date(),
  settings,
}: {
  account_id: string;
  project_id?: string;
  evidence?: ProjectCryptominingEvidence;
  now?: Date;
  settings?: ProjectCryptominingAbuseSettings;
}): Promise<ProjectCryptominingAbuseDecision> {
  if (!isHighConfidenceCryptominingEvidence(evidence)) {
    return { should_stop_project: false, auto_banned: false };
  }
  const resolvedSettings =
    settings ?? (await getProjectCryptominingAbuseSettings());
  if (!resolvedSettings.enforcement_enabled) {
    return { should_stop_project: false, auto_banned: false };
  }

  const [account, membership, ownerAccountId, projectUserAccountIds] =
    await Promise.all([
      getClusterAccountById(account_id),
      resolveRuntimeMembership(account_id),
      project_id ? getProjectOwnerAccountId(project_id) : undefined,
      project_id ? getProjectUserAccountIds(project_id) : [],
    ]);
  const createdMs = createdTimeMs(account?.created);
  const accountAgeMs =
    createdMs == null ? undefined : Math.max(0, now.getTime() - createdMs);
  const isNew =
    accountAgeMs != null &&
    accountAgeMs <=
      positiveIntEnv(
        "COCALC_CRYPTOMINING_AUTO_BAN_ACCOUNT_MAX_AGE_MS",
        DEFAULT_NEW_ACCOUNT_MAX_AGE_MS,
      );
  const isFree = membership.class === "free" && membership.source === "free";
  const detectedAbuseKind = abuseKind(evidence);
  const accountOwnsProject = ownerAccountId === account_id;
  const accountIsSoleProjectUser =
    projectUserAccountIds.length === 1 &&
    projectUserAccountIds[0] === account_id;
  const accountExempt =
    membership.entitlements.features?.cryptomining_abuse_exempt === true;
  if (accountExempt) {
    logger.info("compute abuse enforcement exempted by account override", {
      account_id,
      project_id,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
    });
    return {
      should_stop_project: false,
      auto_banned: false,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_exempt: true,
    };
  }
  const shouldAutoBan =
    resolvedSettings.auto_ban_enabled &&
    !account?.banned &&
    isFree &&
    (isNew || detectedAbuseKind === "prohibited_qemu") &&
    accountOwnsProject &&
    accountIsSoleProjectUser;

  if (!shouldAutoBan) {
    logger.warn("high-confidence project abuse detected; stopping project", {
      account_id,
      project_id,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_age_ms: accountAgeMs,
      account_owns_project: accountOwnsProject,
      account_is_sole_project_user: accountIsSoleProjectUser,
      already_banned: account?.banned === true,
      signal_count: evidence?.signals?.length ?? 0,
      auto_banned: false,
    });
    return {
      should_stop_project: true,
      auto_banned: false,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_age_ms: accountAgeMs,
      account_owns_project: accountOwnsProject,
      account_is_sole_project_user: accountIsSoleProjectUser,
    };
  }

  try {
    const banReason =
      detectedAbuseKind === "prohibited_qemu"
        ? "automatic prohibited QEMU execution detection"
        : "automatic high-confidence cryptomining detection";
    await banClusterAccountAndEquivalentEmails({
      account_id,
      actor_account_id: null,
      reason: banReason,
      metadata: {
        automatic: true,
        detector: "project-abuse-policy-v4",
        abuse_kind: detectedAbuseKind,
        project_id: project_id ?? null,
        evidence,
        membership_class: membership.class,
        membership_source: membership.source,
        account_age_ms: accountAgeMs ?? null,
        account_owns_project: accountOwnsProject,
        account_is_sole_project_user: accountIsSoleProjectUser,
      },
    });
    logger.warn("auto-banned free account for high-confidence project abuse", {
      account_id,
      project_id,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_age_ms: accountAgeMs,
      account_owns_project: accountOwnsProject,
      account_is_sole_project_user: accountIsSoleProjectUser,
      signal_count: evidence?.signals?.length ?? 0,
    });
    return {
      should_stop_project: true,
      auto_banned: true,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_age_ms: accountAgeMs,
    };
  } catch (err) {
    logger.warn("failed to auto-ban account for project abuse", {
      account_id,
      project_id,
      abuse_kind: detectedAbuseKind,
      err: `${err}`,
    });
    return {
      should_stop_project: true,
      auto_banned: false,
      abuse_kind: detectedAbuseKind,
      membership_class: membership.class,
      membership_source: membership.source,
      account_age_ms: accountAgeMs,
      account_owns_project: accountOwnsProject,
      account_is_sole_project_user: accountIsSoleProjectUser,
      ban_error: `${err}`,
    };
  }
}

export const __test__ = {
  createdTimeMs,
};
