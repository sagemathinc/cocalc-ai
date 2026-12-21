/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Alert, Button, Modal, Space, Tag, Table, Typography } from "antd";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { defineMessage } from "react-intl";

import { useActions, useTypedRedux } from "@cocalc/frontend/app-framework";
import { Loading, Tooltip } from "@cocalc/frontend/components";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import { labels } from "@cocalc/frontend/i18n";
import {
  getSiteLicenseAffiliationReverificationStatus,
  refreshSiteLicenseAffiliationVerification,
} from "@cocalc/frontend/purchases/api";
import type { BillingInterval } from "./membership-pricing-chooser";
import type {
  MembershipCandidate,
  MembershipResolution,
  SiteLicenseAffiliationReverificationUserSeat,
  SiteLicenseAffiliationReverificationUserStatus,
} from "@cocalc/conat/hub/api/purchases";
import { capitalize, currency } from "@cocalc/util/misc";
import { buildMembershipTierPresentation } from "@cocalc/util/membership-tier-presentation";
import {
  type MembershipCandidateRow,
  type MembershipTier,
  useMembershipSettingsData,
} from "./membership-settings-data";
import MembershipPurchaseModal from "./membership-purchase-modal";
import { MembershipTierDetails } from "./membership-tier-details";
import { NavbarMembershipSetting } from "./navbar-membership-setting";
import { SettingsCard } from "./settings-card";
import type { SettingsPageDefinition } from "./settings-page";
import { openAccountSettings } from "./settings-routing";
import {
  normalizeSiteLicenseReminderDismissals,
  SITE_LICENSE_REMINDER_DISMISSALS,
} from "./site-license-reminder-preferences";
import {
  MEMBERSHIPS_CARD_ID,
  SITE_LICENSE_OFFERS_ID,
  summarizeClaimableOffers,
} from "./site-license-offers";
import { UseBalance } from "./balance-toward-subs";
import { useIncludedAiEnabled } from "@cocalc/frontend/misc/use-included-ai";

const { Paragraph, Text } = Typography;

const EducatorOffersCard = lazy(async () => ({
  default: (await import("./educator-offers")).EducatorOffersCard,
}));

const ClaimableMembershipPackagesPanel = lazy(async () => ({
  default: (await import("./membership-package-manager"))
    .ClaimableMembershipPackagesPanel,
}));

export const MEMBERSHIP_SETTINGS_PAGE = {
  component: MembershipPage,
  description: defineMessage({
    id: "account.settings.overview.membership",
    defaultMessage:
      "Review your current membership, its source, and available changes.",
  }),
  icon: "user",
  key: "membership",
  label: labels.membership,
} satisfies SettingsPageDefinition;

export function MembershipPage() {
  return (
    <>
      <Paragraph type="secondary">
        Your membership determines your account limits.{" "}
        <a
          onClick={(event) => {
            event.preventDefault();
            openAccountSettings({ page: "usage-limits" });
          }}
        >
          Check current usage and limits.
        </a>
      </Paragraph>
      <SettingsCard title="Navigation">
        <NavbarMembershipSetting />
      </SettingsCard>
      <MembershipSettingsContent />
    </>
  );
}

function MembershipSettingsContent() {
  const accountActions = useActions("account");
  const {
    account_id,
    candidateRows,
    claimablePackages,
    dataVersion,
    details,
    error,
    loading,
    membership,
    refresh,
    tierById,
  } = useMembershipSettingsData();
  const planChooserRequested = useTypedRedux(
    "account",
    "membership_plan_chooser_requested",
  );
  const otherSettings = useTypedRedux("account", "other_settings");
  const siteLicenseReminderDismissals = normalizeSiteLicenseReminderDismissals(
    otherSettings?.get?.(SITE_LICENSE_REMINDER_DISMISSALS),
  );
  const hiddenSiteLicenseReminderCount = Object.keys(
    siteLicenseReminderDismissals,
  ).length;
  const stripeEnabled = !!useTypedRedux("customize", "stripe_enabled");
  const includedAi = useIncludedAiEnabled();
  const [purchaseOpen, setPurchaseOpen] = useState<boolean>(false);
  const [purchaseCurrentClass, setPurchaseCurrentClass] = useState<
    string | undefined
  >(undefined);
  const [purchaseCurrentInterval, setPurchaseCurrentInterval] = useState<
    BillingInterval | undefined
  >(undefined);
  const [tierDetailsOpen, setTierDetailsOpen] = useState<boolean>(false);
  const [siteLicenseManageOpen, setSiteLicenseManageOpen] =
    useState<boolean>(false);
  const [siteLicenseManageSource, setSiteLicenseManageSource] =
    useState<string>("site-license");
  const [siteLicenseRefreshToken, setSiteLicenseRefreshToken] =
    useState<number>(0);
  const impersonation = useTypedRedux("account", "impersonation");
  const offers = useMemo(
    () => summarizeClaimableOffers(claimablePackages),
    [claimablePackages],
  );
  // Unsolicited offers stay hidden while an admin impersonates, like the app
  // banners; the manual button below still opens the full dialog.
  const hasOffers = impersonation == null && offers.count > 0;
  // The inline panel reloads whenever the page data does, including after a
  // claim or request made from an app banner (cocalc:membership-changed).
  const siteLicensePanelRefreshToken = siteLicenseRefreshToken + dataVersion;
  const hadOffersRef = useRef(hasOffers);
  const [reverificationStatus, setReverificationStatus] =
    useState<SiteLicenseAffiliationReverificationUserStatus | null>(null);
  const [reverificationError, setReverificationError] = useState<string>("");
  const [reverifyingSiteLicenseId, setReverifyingSiteLicenseId] =
    useState<string>("");
  const siteLicenseReverificationKey = candidateRows
    .filter(
      (row) =>
        row.action === "site-license" &&
        row.sourceKind === "grant" &&
        row.grantPackageId,
    )
    .map((row) => `${row.siteLicenseId ?? ""}:${row.grantPackageId}`)
    .sort()
    .join("|");
  const personalMembership = details?.candidates.find(
    (candidate) => candidate.source === "subscription",
  );
  const personalMembershipRenewing =
    personalMembership?.subscription_renewal_state != null;
  const currentPersonalRow = candidateRows.find(
    (row) =>
      row.sourceKind === "subscription" &&
      row.subscriptionStatus !== "canceled",
  );

  useEffect(() => {
    if (!planChooserRequested || loading || !membership) return;
    accountActions.setState({ membership_plan_chooser_requested: false });
    if (personalMembershipRenewing) return;
    setPurchaseCurrentClass(currentPersonalRow?.class ?? "free");
    setPurchaseCurrentInterval(currentPersonalRow?.subscriptionInterval);
    setPurchaseOpen(true);
  }, [
    accountActions,
    currentPersonalRow?.class,
    currentPersonalRow?.subscriptionInterval,
    loading,
    membership,
    personalMembershipRenewing,
    planChooserRequested,
  ]);

  useEffect(() => {
    let canceled = false;
    async function loadReverificationStatus() {
      if (!account_id || !siteLicenseReverificationKey) {
        setReverificationStatus(null);
        setReverificationError("");
        return;
      }
      setReverificationError("");
      try {
        const next = await getSiteLicenseAffiliationReverificationStatus();
        if (!canceled) {
          setReverificationStatus(next);
        }
      } catch (err) {
        if (!canceled) {
          setReverificationError(`${err}`);
        }
      }
    }
    void loadReverificationStatus();
    return () => {
      canceled = true;
    };
  }, [account_id, siteLicenseReverificationKey, siteLicenseRefreshToken]);

  useEffect(() => {
    const hadOffers = hadOffersRef.current;
    hadOffersRef.current = hasOffers;
    if (!hadOffers || hasOffers) return;
    // The offers card just went away (the last offer was claimed or
    // requested). Don't leave keyboard focus on the removed card.
    const active = document.activeElement;
    if (active == null || active === document.body || !active.isConnected) {
      document.getElementById(MEMBERSHIPS_CARD_ID)?.focus();
    }
  }, [hasOffers]);

  if (!account_id) return null;
  if (loading && !membership) return <Loading />;
  if (error) return <Alert type="error" title={error} />;
  if (!membership) return null;

  const tier = tierById[membership.class];
  const selectedSourceRow = candidateRows.find((row) => row.selected);
  const effectiveSummary = effectiveMembershipSummary({
    membership,
    selectedSourceRow,
    tier,
  });
  const hasSiteLicenseRow = candidateRows.some(
    (row) => row.action === "site-license",
  );
  const offersTitle = offers.institution
    ? `Available through ${offers.institution}`
    : "Memberships available to you";
  const showOffers = () => {
    const element = document.getElementById(SITE_LICENSE_OFFERS_ID);
    element?.scrollIntoView?.({ block: "start" });
    element?.focus?.({ preventScroll: true });
  };
  const refreshMembership = () => {
    window.dispatchEvent(new Event("cocalc:membership-changed"));
    refresh();
    setSiteLicenseRefreshToken((value) => value + 1);
  };
  const openPurchase = (
    currentClassOverride?: string,
    currentIntervalOverride?: BillingInterval,
  ) => {
    setPurchaseCurrentClass(currentClassOverride);
    setPurchaseCurrentInterval(currentIntervalOverride);
    setPurchaseOpen(true);
  };
  const closePurchase = () => {
    setPurchaseOpen(false);
    setPurchaseCurrentClass(undefined);
    setPurchaseCurrentInterval(undefined);
    refreshMembership();
  };
  const openSiteLicenseManage = (source = "site license") => {
    setSiteLicenseManageSource(source);
    setSiteLicenseManageOpen(true);
  };
  const openPersonalMembershipManage = () => {
    if (personalMembershipRenewing) return;
    openPurchase(
      currentPersonalRow?.class ?? "free",
      currentPersonalRow?.subscriptionInterval,
    );
  };
  const reverifySiteLicense = async (siteLicenseId: string) => {
    setReverifyingSiteLicenseId(siteLicenseId);
    setReverificationError("");
    try {
      const refreshed = await refreshSiteLicenseAffiliationVerification({
        site_license_id: siteLicenseId,
      });
      const nextDueDate = refreshed
        .map((seat) => seat.reverification_due_at)
        .filter((date) => date != null)
        .map((date) => new Date(date as Date | string))
        .filter((date) => Number.isFinite(date.valueOf()))
        .sort((left, right) => left.getTime() - right.getTime())[0];
      Modal.success({
        title: "Affiliation reverified",
        content:
          nextDueDate == null
            ? "Your site-license membership affiliation was reverified."
            : `Your site-license membership affiliation was reverified. Reverify by ${formatLongDate(nextDueDate)}.`,
      });
      refreshMembership();
    } catch (err) {
      const message = `${err}`;
      setReverificationError(message);
      Modal.error({
        title: "Reverification failed",
        content: message,
      });
    } finally {
      setReverifyingSiteLicenseId("");
    }
  };

  return (
    <Space vertical size="middle" style={{ width: "100%" }}>
      <SettingsCard title={`Effective: ${effectiveSummary}`}>
        <Space vertical style={{ width: "100%" }}>
          <EffectiveMembershipDescription
            membership={membership}
            selectedSourceRow={selectedSourceRow}
            tier={tier}
          />
          {details?.admin_override ? (
            <Alert
              type="info"
              showIcon
              title="Support override active"
              description={
                <>
                  {details.admin_override.effects?.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {details.admin_override.effects.map((effect) => (
                        <li key={effect}>{effect}</li>
                      ))}
                    </ul>
                  ) : (
                    "Account-specific support limits are reflected in the values below."
                  )}
                  {details.admin_override.expires_at ? (
                    <>
                      {" "}
                      This override expires{" "}
                      <TimeAgo date={details.admin_override.expires_at} />.
                    </>
                  ) : null}
                </>
              }
            />
          ) : null}
          <Space wrap>
            <Tooltip
              title={
                personalMembershipRenewing
                  ? "Your membership renewal is being processed. Membership changes will be available when it finishes."
                  : undefined
              }
            >
              <span>
                <Button
                  disabled={personalMembershipRenewing}
                  onClick={openPersonalMembershipManage}
                  type="primary"
                >
                  Compare or change personal membership
                </Button>
              </span>
            </Tooltip>
            {tier ? (
              <Button onClick={() => setTierDetailsOpen(true)}>
                View full {tier.label ?? tier.id} details
              </Button>
            ) : null}
          </Space>
        </Space>
      </SettingsCard>

      {hasOffers ? (
        <div
          id={SITE_LICENSE_OFFERS_ID}
          tabIndex={-1}
          role="region"
          aria-label={offersTitle}
        >
          <SettingsCard title={offersTitle}>
            <Space vertical size="small" style={{ width: "100%" }}>
              <Text type="secondary">
                {offers.institution
                  ? `${offers.institution} provides these memberships to accounts with your verified email address.`
                  : "These memberships are available to your account."}
              </Text>
              <Suspense fallback={<Loading />}>
                <ClaimableMembershipPackagesPanel
                  onChanged={refreshMembership}
                  refreshToken={siteLicensePanelRefreshToken}
                />
              </Suspense>
            </Space>
          </SettingsCard>
        </div>
      ) : null}

      {isPaidPersonalMembership(personalMembership) ? (
        <SettingsCard title="Personal membership billing">
          <PersonalMembershipDetails
            effective={selectedSourceRow?.sourceKind === "subscription"}
            membership={personalMembership}
            showBalanceControl={
              stripeEnabled &&
              personalMembership.subscription_status !== "canceled" &&
              !personalMembershipRenewing
            }
            tier={tierById[personalMembership.class]}
          />
        </SettingsCard>
      ) : null}

      <div
        id={MEMBERSHIPS_CARD_ID}
        tabIndex={-1}
        role="region"
        aria-label="Memberships"
      >
        <SettingsCard title="Memberships">
          <Space vertical style={{ width: "100%" }}>
            {candidateRows.length === 0 ? (
              <Text type="secondary">No active memberships.</Text>
            ) : (
              <Table
                size="small"
                pagination={false}
                dataSource={candidateRows}
                columns={[
                  {
                    title: "Source",
                    dataIndex: "source",
                  },
                  {
                    title: "Membership",
                    dataIndex: "membership",
                  },
                  {
                    title: "State",
                    dataIndex: "state",
                    render: (value) => (
                      <Tag color={membershipStateColor(value)}>{value}</Tag>
                    ),
                  },
                  {
                    title: "Note",
                    dataIndex: "note",
                    render: (value, row) =>
                      siteLicenseReverificationNote(
                        reverificationSeatForRow(reverificationStatus, row),
                      ) ?? value,
                  },
                  {
                    title: "Action",
                    key: "action",
                    render: (_, row) => {
                      if (row.action === "personal") {
                        if (row.subscriptionRenewalState) {
                          return (
                            <Tooltip title="Your membership renewal is being processed. Membership changes will be available when it finishes.">
                              <span>
                                <Button disabled>Manage</Button>
                              </span>
                            </Tooltip>
                          );
                        }
                        return (
                          <Button onClick={openPersonalMembershipManage}>
                            Manage
                          </Button>
                        );
                      }
                      if (row.action === "site-license") {
                        const seat = reverificationSeatForRow(
                          reverificationStatus,
                          row,
                        );
                        return (
                          <Space wrap size="small">
                            <Button
                              onClick={() => openSiteLicenseManage(row.source)}
                            >
                              Manage
                            </Button>
                            {seat != null ? (
                              <Button
                                disabled={!seat.can_refresh_with_verified_email}
                                loading={
                                  reverifyingSiteLicenseId ===
                                  seat.site_license_id
                                }
                                onClick={() =>
                                  void reverifySiteLicense(seat.site_license_id)
                                }
                              >
                                Reverify
                              </Button>
                            ) : null}
                          </Space>
                        );
                      }
                      return <Text type="secondary">-</Text>;
                    },
                  },
                ]}
              />
            )}
            {!hasSiteLicenseRow && !hasOffers ? (
              <div>
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 0 }}
                  onClick={() => openSiteLicenseManage()}
                >
                  Manage site license and reserved seats
                </Button>
              </div>
            ) : null}
            {hiddenSiteLicenseReminderCount > 0 ? (
              <Alert
                showIcon
                type="info"
                title={`Site-license reminders are hidden for ${hiddenSiteLicenseReminderCount} ${
                  hiddenSiteLicenseReminderCount === 1 ? "license" : "licenses"
                }`}
                description="You previously chose not to show claim reminders for these licenses."
                action={
                  <Button
                    onClick={() =>
                      accountActions.set_other_settings(
                        SITE_LICENSE_REMINDER_DISMISSALS,
                        {},
                      )
                    }
                  >
                    Show reminders again
                  </Button>
                }
              />
            ) : null}
            {reverificationError ? (
              <Alert type="error" title={reverificationError} />
            ) : null}
          </Space>
        </SettingsCard>
      </div>

      <Modal
        open={siteLicenseManageOpen}
        title={`Manage ${siteLicenseManageSource} membership`}
        footer={null}
        onCancel={() => setSiteLicenseManageOpen(false)}
        destroyOnHidden
      >
        <Suspense fallback={<Loading />}>
          <ClaimableMembershipPackagesPanel
            onChanged={refreshMembership}
            onSiteLicenseTitleChange={(source) => {
              if (source) {
                setSiteLicenseManageSource(source);
              }
            }}
            refreshToken={siteLicensePanelRefreshToken}
          />
        </Suspense>
      </Modal>

      <Suspense fallback={null}>
        <EducatorOffersCard
          onChanged={refreshMembership}
          siteLicenseOffers={
            hasOffers
              ? { institution: offers.institution, onShow: showOffers }
              : undefined
          }
        />
      </Suspense>

      <MembershipPurchaseModal
        currentClassOverride={purchaseCurrentClass}
        currentIntervalOverride={purchaseCurrentInterval}
        open={purchaseOpen}
        onClose={closePurchase}
        onChanged={refreshMembership}
      />
      {tier ? (
        <Modal
          destroyOnHidden
          footer={null}
          onCancel={() => setTierDetailsOpen(false)}
          open={tierDetailsOpen}
          title={`${tier.label ?? tier.id} membership details`}
          width={960}
        >
          <MembershipTierDetails includedAi={includedAi} tier={tier} />
        </Modal>
      ) : null}
    </Space>
  );
}

function EffectiveTierDescription({ tier }: { tier: MembershipTier }) {
  const presentation = buildMembershipTierPresentation(tier, {
    includedAi: useIncludedAiEnabled(),
  });
  const description = tier.store_description?.trim() || presentation.tagline;
  const highlights = effectiveTierHighlights(tier, presentation);

  return (
    <Space vertical size="small" style={{ width: "100%" }}>
      {description ? <Text type="secondary">{description}</Text> : null}
      {highlights.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: 20 }}>
          {highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
      ) : null}
    </Space>
  );
}

function EffectiveMembershipDescription({
  membership,
  selectedSourceRow,
  tier,
}: {
  membership: MembershipResolution;
  selectedSourceRow?: MembershipCandidateRow;
  tier?: MembershipTier;
}) {
  const poolDescription = `${
    membership.grant_source === "site-license"
      ? (membership.pool_description ??
        selectedSourceRow?.poolDescription ??
        "")
      : ""
  }`.trim();
  if (poolDescription) {
    return <Paragraph>{poolDescription}</Paragraph>;
  }
  return tier != null ? <EffectiveTierDescription tier={tier} /> : null;
}

function effectiveTierHighlights(
  tier: MembershipTier,
  presentation: ReturnType<typeof buildMembershipTierPresentation>,
): string[] {
  if (tier.store_highlights != null) {
    return tier.store_highlights
      .map((highlight) => highlight.trim())
      .filter((highlight) => highlight.length > 0);
  }
  return presentation.summaryBenefits;
}

function effectiveMembershipSummary({
  membership,
  selectedSourceRow,
  tier,
}: {
  membership: MembershipResolution;
  selectedSourceRow?: MembershipCandidateRow;
  tier?: MembershipTier;
}): string {
  const tierLabel =
    selectedSourceRow?.membership ??
    tier?.label ??
    capitalize(membership.class);
  const source = effectiveMembershipSourceLabel(membership, selectedSourceRow);
  return `${source} - ${tierLabel}`;
}

function PersonalMembershipDetails({
  effective,
  membership,
  showBalanceControl,
  tier,
}: {
  effective: boolean;
  membership: MembershipCandidate;
  showBalanceControl: boolean;
  tier?: MembershipTier;
}) {
  const name = tier?.label ?? capitalize(membership.class);
  const price = personalMembershipPriceLabel(membership);
  const charge = personalMembershipChargeLabel(membership);
  const canceled = membership.subscription_status === "canceled";
  const renewing = membership.subscription_renewal_state != null;
  const endDate = formatOptionalLongDate(membership.expires);

  return (
    <Space vertical style={{ width: "100%" }}>
      <Text>{price ? `${name}: ${price}.` : name}</Text>
      {renewing ? (
        <Text>Renewal payment is being processed.</Text>
      ) : canceled ? (
        <Text>
          {endDate
            ? `Ends ${endDate}. Renewal is canceled.`
            : "Renewal is canceled."}
        </Text>
      ) : (
        <Text>
          {charge
            ? `Next charge: ${charge}.`
            : "Next charge date is not available."}
        </Text>
      )}
      {!effective ? (
        <Text>
          This personal membership is not currently used because another
          membership has higher priority.
        </Text>
      ) : null}
      {showBalanceControl ? <UseBalance /> : null}
    </Space>
  );
}

function isPaidPersonalMembership(
  membership: MembershipCandidate | undefined,
): membership is MembershipCandidate {
  return (
    membership?.source === "subscription" &&
    (numberValue(membership.subscription_cost) ?? 0) > 0
  );
}

function reverificationSeatForRow(
  status: SiteLicenseAffiliationReverificationUserStatus | null,
  row: MembershipCandidateRow,
): SiteLicenseAffiliationReverificationUserSeat | undefined {
  if (
    status == null ||
    row.action !== "site-license" ||
    row.sourceKind !== "grant" ||
    !row.grantPackageId
  ) {
    return;
  }
  return status.seats.find((seat) => {
    if (seat.package_id !== row.grantPackageId) return false;
    return !row.siteLicenseId || seat.site_license_id === row.siteLicenseId;
  });
}

function siteLicenseReverificationNote(
  seat: SiteLicenseAffiliationReverificationUserSeat | undefined,
): string | undefined {
  if (seat?.reverification_due_at == null) return;
  const due = new Date(seat.reverification_due_at);
  if (!Number.isFinite(due.valueOf())) return;
  if (due.getTime() <= Date.now()) {
    return "Reverify now";
  }
  return `Reverify by ${formatLongDate(due)}`;
}

function formatLongDate(value: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(value);
}

function effectiveMembershipSourceLabel(
  membership: MembershipResolution,
  selectedSourceRow?: MembershipCandidateRow,
): string {
  if (selectedSourceRow?.source) {
    return selectedSourceRow.source;
  }
  if (membership.source === "free") {
    return "Personal";
  }
  if (membership.source === "subscription") {
    return "Personal";
  }
  if (membership.source === "admin") {
    return "Admin assigned";
  }
  if (membership.grant_source === "team-seat") {
    return "Team license";
  }
  if (membership.grant_source === "site-license") {
    return (
      siteLicenseDisplayName(
        membership.site_license_name,
        membership.organization_name,
      ) ?? "Site license"
    );
  }
  if (membership.grant_source?.includes("course")) {
    return "Course membership";
  }
  return "Granted";
}

function siteLicenseDisplayName(
  siteLicenseName?: string | null,
  organizationName?: string | null,
): string | undefined {
  const title = `${siteLicenseName ?? ""}`.trim();
  const organization = `${organizationName ?? ""}`.trim();
  return title || organization || undefined;
}

function personalMembershipPriceLabel(
  membership: Pick<
    MembershipCandidate | MembershipResolution,
    "source" | "subscription_cost" | "subscription_interval"
  >,
): string | undefined {
  if (membership.source !== "subscription") {
    return;
  }
  const cost = numberValue(membership.subscription_cost);
  if (cost == null || cost <= 0) {
    return;
  }
  if (membership.subscription_interval === "month") {
    return `${formatMonthlyPrice(cost)}/month`;
  }
  if (membership.subscription_interval === "year") {
    return `${formatMonthlyPrice(cost / 12)}/month, billed annually`;
  }
}

function personalMembershipChargeLabel(
  membership: MembershipCandidate,
): string | undefined {
  const cost = numberValue(membership.subscription_cost);
  if (cost == null || cost <= 0) return;
  const date = formatOptionalLongDate(membership.expires);
  const amount = formatCurrencyAmount(cost);
  return date ? `${amount} on ${date}` : amount;
}

function formatOptionalLongDate(
  value?: Date | string | null,
): string | undefined {
  if (value == null) return;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return;
  return formatLongDate(date);
}

function formatCurrencyAmount(value: number): string {
  return Number.isInteger(value) ? currency(value, 0) : currency(value);
}

function formatMonthlyPrice(value: number): string {
  const rounded = Math.round(value);
  if (Math.abs(value - rounded) < 0.005) {
    return currency(rounded, 0);
  }
  return currency(value);
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  return undefined;
}

function membershipStateColor(state: string) {
  switch (state) {
    case "Active":
      return "green";
    case "Pending":
    case "Pending approval":
      return "gold";
    case "Renewing":
      return "blue";
    case "Renewal canceled":
      return "orange";
  }
}
