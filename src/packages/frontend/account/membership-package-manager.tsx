/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  Alert,
  Button,
  Card,
  Checkbox,
  Collapse,
  DatePicker,
  Divider,
  Drawer,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Radio,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
} from "antd";
import dayjs, { type Dayjs } from "dayjs";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useTypedRedux } from "@cocalc/frontend/app-framework";
import {
  BulkSeatEmailAssign,
  type BulkSeatAssignResult,
} from "./bulk-seat-assign";
import { CustomerSelector } from "@cocalc/frontend/admin/customers/selector";
import {
  FreshAuthModal,
  isFreshAuthRequiredError,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { Icon, Loading, Tooltip } from "@cocalc/frontend/components";
import type { IconName } from "@cocalc/frontend/components/icon";
import { appBasePath } from "@cocalc/frontend/customize/app-base-path";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import { MembershipTierBenefits } from "./membership-tier-benefits";
import type { MembershipTierLike } from "./membership-tiers";
import {
  addSiteLicensePool,
  adminProvisionSiteLicense,
  archiveSiteLicensePool,
  assignMembershipPackageSeat,
  assignSiteLicensePoolSeat,
  cancelSiteLicensePoolRequest,
  claimMembershipPackageSeat,
  getClaimableMembershipPackages,
  getMembershipPackages,
  getTeamLicense,
  getTeamLicenseQuote,
  listSiteLicenseOverviews,
  processPaymentIntents,
  purchaseTeamLicenseChange,
  releaseSiteLicensePoolSeat,
  removeSiteLicenseManager,
  requestSiteLicensePool,
  reviewSiteLicensePoolRequest,
  revokeMembershipPackageSeat,
  searchSiteLicensePoolAccounts,
  setSiteLicenseManager,
  updateMembershipPackage,
  updateSiteLicense,
} from "@cocalc/frontend/purchases/api";
import StripePayment from "@cocalc/frontend/purchases/stripe-payment";
import openSupportTab from "@cocalc/frontend/support/open";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { UseTeamLicenseBalance } from "./balance-toward-subs";
import type {
  ClaimableMembershipPackage,
  MembershipClass,
  MembershipPackageAssignment,
  MembershipPackageDetails,
  MembershipPackageKind,
  SiteLicenseManagerRole,
  SiteLicenseOverview,
  SiteLicensePoolAccountSearchResult,
  SiteLicensePoolConfig,
  SiteLicensePoolRequest,
  SiteLicenseVerificationPolicy,
  TeamLicenseOverview,
  TeamLicenseQuote,
} from "@cocalc/conat/hub/api/purchases";
import { TEAM_LICENSE_CHANGE } from "@cocalc/util/db-schema/purchases";
import { formatTeamLicenseCreditPurchaseDescription } from "@cocalc/util/purchases/descriptions";
import {
  capitalize,
  currency,
  is_valid_email_address as isValidEmailAddress,
} from "@cocalc/util/misc";
import { moneyRound2Up, toDecimal } from "@cocalc/util/money";
import { sortMembershipTiersByDisplayOrder } from "@cocalc/util/membership-tier-order";
import { displayNameFromAccount } from "@cocalc/util/accounts/display-name";
import type { CrmMutationResult } from "@cocalc/util/crm";
import { COLORS } from "@cocalc/util/theme";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { joinUrlPath } from "@cocalc/util/url-path";
import type { LineItem } from "@cocalc/util/stripe/types";

const { Paragraph, Text, Title } = Typography;
const TEAM_LICENSE_FINALIZATION_TIMEOUT_MS = 75_000;
const TEAM_LICENSE_FINALIZATION_POLL_MS = 6_000;
const SITE_LICENSE_ADMIN_DRAWER_WIDTH_KEY =
  "cocalc-site-license-admin-dashboard-width";
const DEFAULT_SITE_LICENSE_ADMIN_DRAWER_WIDTH =
  "min(calc(100vw - 32px), max(720px, calc(100vw - 280px)))";
const MIN_SITE_LICENSE_ADMIN_DRAWER_WIDTH = 720;
const SITE_LICENSE_USERS_DRAWER_WIDTH_KEY = "cocalc-site-license-users-width";
const DEFAULT_SITE_LICENSE_USERS_DRAWER_WIDTH =
  DEFAULT_SITE_LICENSE_ADMIN_DRAWER_WIDTH;
const MIN_SITE_LICENSE_USERS_DRAWER_WIDTH = 520;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayFromError(err: unknown, fallbackMs: number): number {
  const match = `${err}`.match(/try again in (\d+) seconds/i);
  if (match?.[1]) {
    return (Number(match[1]) + 1) * 1000;
  }
  return fallbackMs;
}

function clampDrawerWidth(value: number, minimumWidth: number): number {
  if (typeof window === "undefined") {
    return Math.max(minimumWidth, Math.round(value));
  }
  const maximum = Math.max(320, window.innerWidth - 32);
  const minimum = Math.min(minimumWidth, maximum);
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function readDrawerWidth(
  key: string,
  minimumWidth: number,
): number | undefined {
  if (typeof window === "undefined") return;
  try {
    const stored = localStorage.getItem(key);
    if (stored == null) return;
    const value = Number(stored);
    return Number.isFinite(value) && value > 0
      ? clampDrawerWidth(value, minimumWidth)
      : undefined;
  } catch {
    return;
  }
}

function persistDrawerWidth(
  key: string,
  value: number,
  minimumWidth: number,
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(key, `${clampDrawerWidth(value, minimumWidth)}`);
  } catch {}
}

function readSiteLicenseAdminDrawerWidth(): number | undefined {
  return readDrawerWidth(
    SITE_LICENSE_ADMIN_DRAWER_WIDTH_KEY,
    MIN_SITE_LICENSE_ADMIN_DRAWER_WIDTH,
  );
}

function readSiteLicenseUsersDrawerWidth(): number | undefined {
  return readDrawerWidth(
    SITE_LICENSE_USERS_DRAWER_WIDTH_KEY,
    MIN_SITE_LICENSE_USERS_DRAWER_WIDTH,
  );
}

interface Props {
  tiers: MembershipTierLike[];
  onChanged?: () => void;
  user_account_id?: string;
}

interface TeamSeatAssignmentTarget {
  membershipPackage: MembershipPackageDetails;
  seatLabel: string;
}

interface PackageUserSearchResult {
  account_id: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  email_address?: string;
}

interface AccountNameInfo {
  display_name?: string;
  first_name?: string;
  last_name?: string;
  email_address?: string;
  profile?: { color?: string; image?: string };
}

type AccountNames = Record<string, AccountNameInfo | undefined>;
type SiteLicenseRecentAuditEvent = NonNullable<
  SiteLicenseOverview["recent_audit_events"]
>[number];

function packageUserSearchLabel(user: PackageUserSearchResult): ReactNode {
  const displayName = displayNameFromAccount(user);
  return (
    <Text>
      {[displayName, user.email_address].filter(Boolean).join(" · ") ||
        user.account_id}
    </Text>
  );
}

interface ClaimableMembershipPackagesPanelProps {
  onChanged?: () => void;
  onSiteLicenseTitleChange?: (title?: string) => void;
  refreshToken?: number;
  siteOnly?: boolean;
}

function CompactField({
  children,
  help,
  label,
  style,
}: {
  children: ReactNode;
  help?: ReactNode;
  label: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        minWidth: 0,
        ...style,
      }}
    >
      <Text strong>{label}</Text>
      {children}
      {help ? <Text type="secondary">{help}</Text> : null}
    </div>
  );
}

function getProvisionPoolTheme(
  pool: SiteLicensePoolConfig,
  index: number,
): {
  accent: string;
  background: string;
  description: string;
  icon: IconName;
} {
  const name = `${pool.pool_name ?? ""}`.toLowerCase();
  const membershipClass = `${pool.membership_class ?? ""}`.toLowerCase();
  if (name.includes("instructor") || membershipClass.includes("instructor")) {
    return {
      accent: UI_COLORS.info,
      background: UI_COLORS.infoBg,
      description: "Higher-trust teaching access with manager review.",
      icon: "graduation-cap",
    };
  }
  if (name.includes("research") || membershipClass.includes("research")) {
    return {
      accent: UI_COLORS.warning,
      background: UI_COLORS.warningBg,
      description: "Research access can coexist with teaching access.",
      icon: "atom",
    };
  }
  if (name.includes("student") || membershipClass.includes("student")) {
    return {
      accent: UI_COLORS.success,
      background: UI_COLORS.successBg,
      description: "Baseline campus access for verified-domain users.",
      icon: "users",
    };
  }
  return {
    accent: UI_COLORS.info,
    background: index % 2 === 0 ? UI_COLORS.infoBg : UI_COLORS.inset,
    description: "Custom seat pool for this site license.",
    icon: "users",
  };
}

function isActiveAssignment(
  assignment?: MembershipPackageAssignment | null,
): boolean {
  return !!assignment && !assignment.revoked_at;
}

function getPackageKindLabel(kind: MembershipPackageKind): string {
  switch (kind) {
    case "team":
      return "Team package";
    case "site":
      return "Site license";
    case "course":
      return "Course package";
  }
}

function getTeamSeatTiers(tiers: MembershipTierLike[]): MembershipTierLike[] {
  return sortMembershipTiersByDisplayOrder(
    tiers.filter((tier) => !tier.disabled && tier.team_visible === true),
  );
}

function getSiteLicenseProvisioningTiers(
  tiers: MembershipTierLike[],
): MembershipTierLike[] {
  return sortMembershipTiersByDisplayOrder(
    tiers.filter(
      (tier) => !tier.disabled && tier.id !== "free" && tier.id !== "admin",
    ),
  );
}

function findSiteLicenseTier({
  tiers,
  used,
  preferredIds,
  keywords,
  fallbackIndex,
}: {
  tiers: MembershipTierLike[];
  used: Set<string>;
  preferredIds: string[];
  keywords: string[];
  fallbackIndex: number;
}): MembershipTierLike | undefined {
  const available = tiers.filter((tier) => !used.has(tier.id));
  for (const preferredId of preferredIds) {
    const preferredMatch = available.find(
      (tier) => tier.id.toLowerCase() === preferredId.toLowerCase(),
    );
    if (preferredMatch) return preferredMatch;
  }
  const keywordMatch = available.find((tier) => {
    const text = `${tier.id} ${tier.label ?? ""}`.toLowerCase();
    return keywords.some((keyword) => text.includes(keyword));
  });
  return keywordMatch ?? available[fallbackIndex] ?? available[0];
}

function makeDefaultSiteLicensePool({
  tiers,
  index,
}: {
  tiers: MembershipTierLike[];
  index: number;
}): SiteLicensePoolConfig {
  const tier = tiers[0];
  return {
    pool_name: `Pool ${index + 1}`,
    pool_description: getTierSiteLicensePoolDescription(tier),
    membership_class: (tier?.id ?? "standard") as MembershipClass,
    seat_count: 25,
    requires_approval: true,
    verification_policy: "email-domain",
    exclusive_group: `group-${index + 1}`,
    affiliation_reverification_days: 365,
    affiliation_reverification_grace_days: 30,
  };
}

function getTierSiteLicensePoolDescription(tier?: MembershipTierLike): string {
  return `${tier?.site_license_pool_description ?? ""}`.trim();
}

function getPoolDescriptionPatchForTierChange({
  currentPool,
  currentTier,
  nextTier,
}: {
  currentPool: SiteLicensePoolConfig;
  currentTier?: MembershipTierLike;
  nextTier?: MembershipTierLike;
}): Pick<SiteLicensePoolConfig, "pool_description"> | undefined {
  const currentDescription = `${currentPool.pool_description ?? ""}`.trim();
  const currentTierDescription = getTierSiteLicensePoolDescription(currentTier);
  if (currentDescription && currentDescription !== currentTierDescription) {
    return;
  }
  return {
    pool_description: getTierSiteLicensePoolDescription(nextTier) || null,
  };
}

function getPackageDomains(
  membershipPackage: MembershipPackageDetails,
): string[] {
  const candidates = [
    membershipPackage.metadata?.allowed_domains,
    membershipPackage.metadata?.domains,
    membershipPackage.metadata?.email_domains,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (value): value is string =>
          typeof value === "string" && value.trim().length > 0,
      );
    }
  }
  return [];
}

function normalizeDomainList(values: string[]): string[] {
  return Array.from(
    new Set(
      values
        .flatMap((value) => `${value ?? ""}`.split(/[\s,;]+/))
        .map((domain) => domain.trim().toLowerCase().replace(/^@+/, ""))
        .filter((domain) => domain.length > 0),
    ),
  ).sort();
}

function DomainTags({ domains }: { domains: string[] }) {
  const normalized = normalizeDomainList(domains);
  if (normalized.length === 0) {
    return <Text type="secondary">None</Text>;
  }
  return (
    <Space wrap size={4}>
      {normalized.map((domain) => (
        <Tag key={domain}>{domain}</Tag>
      ))}
    </Space>
  );
}

function AdditionalDomainsByPool({
  pools,
}: {
  pools: Array<{ name: string; domains: string[] }>;
}) {
  const configuredPools = pools
    .map((pool) => ({
      ...pool,
      domains: normalizeDomainList(pool.domains),
    }))
    .filter((pool) => pool.domains.length > 0);
  return (
    <CompactField label="Additional domains by pool">
      {configuredPools.length === 0 ? (
        <Text type="secondary">None</Text>
      ) : (
        <Space orientation="vertical" size="small">
          {configuredPools.map((pool) => (
            <Space key={pool.name} wrap size="small">
              <Text>{pool.name}:</Text>
              <DomainTags domains={pool.domains} />
            </Space>
          ))}
        </Space>
      )}
    </CompactField>
  );
}

const SITE_LICENSE_VERIFICATION_OPTIONS: {
  label: string;
  value: SiteLicenseVerificationPolicy;
}[] = [
  { label: "Email domain", value: "email-domain" },
  { label: "Manager approval", value: "manager-approval" },
  { label: "SSO affiliation", value: "sso-affiliation" },
];

function normalizeSiteLicenseVerificationPolicy(
  value: unknown,
): SiteLicenseVerificationPolicy {
  const policy = `${value ?? ""}`.trim();
  if (
    policy === "email-domain" ||
    policy === "manager-approval" ||
    policy === "sso-affiliation"
  ) {
    return policy;
  }
  return "email-domain";
}

function normalizeOptionalPositiveInteger(value: unknown): number | null {
  if (value == null) return null;
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized <= 0) {
    return null;
  }
  return normalized;
}

function siteLicensePoolConfigFromPackage(
  membershipPackage: MembershipPackageDetails,
): SiteLicensePoolConfig {
  const metadata = membershipPackage.metadata ?? {};
  return {
    pool_name:
      `${metadata.pool_name ?? ""}`.trim() ||
      capitalize(membershipPackage.membership_class),
    pool_description: `${metadata.pool_description ?? ""}`.trim() || null,
    membership_class: membershipPackage.membership_class,
    seat_count: membershipPackage.seat_count,
    requires_approval: metadata.requires_approval === true,
    verification_policy: normalizeSiteLicenseVerificationPolicy(
      metadata.verification_policy,
    ),
    exclusive_group:
      `${metadata.exclusive_group ?? ""}`.trim() ||
      membershipPackage.membership_class,
    affiliation_reverification_days: normalizeOptionalPositiveInteger(
      metadata.affiliation_reverification_days,
    ),
    affiliation_reverification_grace_days: normalizeOptionalPositiveInteger(
      metadata.affiliation_reverification_grace_days,
    ),
    allowed_domains: normalizeDomainList(getPackageDomains(membershipPackage)),
  };
}

function getAccountDisplayName(
  assignment: MembershipPackageAssignment,
  names: AccountNames,
): string {
  if (!assignment.account_id) {
    return assignment.email_address ?? "Pending email claim";
  }
  const name = names[assignment.account_id];
  const fullName = displayNameFromAccount(name);
  return fullName || assignment.account_id;
}

function getAccountSecondaryLabel(
  assignment: MembershipPackageAssignment,
  names: AccountNames,
): string | undefined {
  if (!assignment.account_id) {
    return "Reserved by email";
  }
  const name = names[assignment.account_id];
  const fullName = displayNameFromAccount(name);
  const email =
    `${assignment.email_address ?? ""}`.trim() ||
    `${assignment.account_email_address ?? ""}`.trim() ||
    `${name?.email_address ?? ""}`.trim();
  if (email) return email;
  if (!fullName) return;
  return assignment.account_id;
}

function getAccountIdentity(
  accountId: string | null | undefined,
  names: AccountNames,
): {
  email?: string;
  name: string;
  secondary?: string;
} {
  const normalizedAccountId = `${accountId ?? ""}`.trim();
  if (!normalizedAccountId) {
    return { name: "Unknown account" };
  }
  const info = names[normalizedAccountId];
  const fullName = displayNameFromAccount(info);
  const email = `${info?.email_address ?? ""}`.trim() || undefined;
  return {
    email,
    name: fullName || email || normalizedAccountId,
    secondary: email || (fullName ? normalizedAccountId : undefined),
  };
}

function accountIdentityText(
  accountId: string | null | undefined,
  names: AccountNames,
): string {
  const identity = getAccountIdentity(accountId, names);
  return identity.secondary
    ? `${identity.name} (${identity.secondary})`
    : identity.name;
}

function getAssignmentEmail(
  assignment: MembershipPackageAssignment,
  names?: AccountNames,
): string | undefined {
  const email = `${assignment.email_address ?? ""}`.trim();
  if (email) return email;
  const accountEmail = `${assignment.account_email_address ?? ""}`.trim();
  if (accountEmail) return accountEmail;
  if (!assignment.account_id) return;
  return (
    `${names?.[assignment.account_id]?.email_address ?? ""}`.trim() || undefined
  );
}

function getRequestAccountDisplay({
  names,
  request,
}: {
  names: AccountNames;
  request: SiteLicensePoolRequest;
}): {
  email?: string;
  name: string;
} {
  const name = names[request.account_id];
  const fullName = displayNameFromAccount(name);
  const email = `${request.matched_email_address ?? ""}`.trim();
  return {
    email: fullName && email ? email : undefined,
    name: fullName || email || request.account_id,
  };
}

function assignmentSearchText({
  assignment,
  names,
}: {
  assignment: MembershipPackageAssignment;
  names: AccountNames;
}): string {
  return [
    getAccountDisplayName(assignment, names),
    getAssignmentEmail(assignment, names),
    assignment.account_id,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function formatSeatGivenOn(value?: Date | string | null): string {
  const date = siteLicenseDate(value);
  return date == null ? "-" : formatSiteLicenseDate(date);
}

function getAssignmentExpiresAt(
  assignment: MembershipPackageAssignment,
): Dayjs | undefined {
  const grantExpiresAt = siteLicenseDate(assignment.grant_expires_at);
  if (grantExpiresAt != null) {
    return grantExpiresAt;
  }
  const metadataExpiresAt = siteLicenseDate(
    assignment.metadata?.grant_expires_at as Date | string | null | undefined,
  );
  return metadataExpiresAt ?? undefined;
}

function formatSeatExpiresAt(assignment: MembershipPackageAssignment): string {
  const expiresAt = getAssignmentExpiresAt(assignment);
  return expiresAt == null ? "Never" : formatSiteLicenseDate(expiresAt);
}

function siteLicenseAuditPoolLabel(
  event: SiteLicenseRecentAuditEvent,
  overview: SiteLicenseOverview,
): string | undefined {
  const pool = overview.pools.find((item) => item.id === event.package_id);
  const poolName = `${pool?.pool_name ?? ""}`.trim();
  return poolName ? `${poolName} pool` : undefined;
}

function formatSiteLicenseAuditAction({
  event,
  overview,
}: {
  event: SiteLicenseRecentAuditEvent;
  overview: SiteLicenseOverview;
}): string {
  const pool = siteLicenseAuditPoolLabel(event, overview);
  switch (event.action) {
    case "pool-created":
      return pool ? `${pool} created` : "Pool created";
    case "pool-updated":
      return pool ? `${pool} updated` : "Pool updated";
    case "pool-archived":
      return pool ? `${pool} archived` : "Pool archived";
    case "pool-request-created":
      return pool ? `${pool} request created` : "Seat request created";
    case "pool-request-canceled":
      return pool ? `${pool} request canceled` : "Seat request canceled";
    case "pool-request-approved":
      return pool ? `${pool} request approved` : "Seat request approved";
    case "pool-request-rejected":
      return pool ? `${pool} request rejected` : "Seat request rejected";
    case "seat-manually-assigned":
      return pool ? `${pool} seat manually assigned` : "Seat manually assigned";
    case "seat-released-by-user":
      return pool ? `${pool} seat released` : "Seat released";
    case "seat-released-for-upgrade":
      return pool
        ? `${pool} seat released for replacement`
        : "Seat released for replacement";
    case "seat-affiliation-reverified":
      return pool ? `${pool} seat reverified` : "Seat reverified";
    case "seat-released-after-reverification-grace":
      return pool
        ? `${pool} seat released after reverification grace`
        : "Seat released after reverification grace";
    case "manager-added":
      return "Manager added";
    case "manager-updated":
      return "Manager updated";
    case "manager-removed":
      return "Manager removed";
    case "site-license-updated":
      return "Site license updated";
    case "site-license-owner-transferred":
      return "Site license owner transferred";
    case "site-license-provisioned":
      return "Site license created";
    default:
      return `${event.action}`;
  }
}

function revokeSeatConfirmationTitle({
  assignment,
  names,
  pool,
}: {
  assignment: MembershipPackageAssignment;
  names: AccountNames;
  pool: SiteLicenseOverview["pools"][number];
}): string {
  return `Revoke the ${pool.pool_name} seat for ${getAccountDisplayName(
    assignment,
    names,
  )} (${getAssignmentEmail(assignment, names) ?? "email not recorded"})?`;
}

async function revokeSeatOrThrow({
  package_id,
  assignment,
}: {
  package_id: string;
  assignment: MembershipPackageAssignment;
}): Promise<void> {
  const targetAccountId = assignment.account_id ?? undefined;
  const result = await revokeMembershipPackageSeat({
    package_id,
    target_account_id: targetAccountId,
    target_email_address: targetAccountId
      ? undefined
      : (assignment.email_address ?? undefined),
  });
  if (!result.revoked) {
    throw Error("Seat was not revoked. Refresh the page and try again.");
  }
}

function ClaimablePoolSummary({
  claimablePackage,
}: {
  claimablePackage: ClaimableMembershipPackage;
}) {
  const description = `${claimablePackage.pool_description ?? ""}`.trim();
  if (!description) {
    return null;
  }
  return <Text type="secondary">{description}</Text>;
}

function getClaimablePoolDisplayName(
  claimablePackage: ClaimableMembershipPackage,
): string {
  return (
    `${claimablePackage.pool_name ?? ""}`.trim() || "Site license membership"
  );
}

function getClaimableSiteLicenseDisplayName(
  claimablePackage?: ClaimableMembershipPackage,
): string | undefined {
  const title = `${claimablePackage?.site_license_name ?? ""}`.trim();
  const organization = `${claimablePackage?.organization_name ?? ""}`.trim();
  return title || organization || undefined;
}

function getClaimableSeatStatus(
  claimablePackage: ClaimableMembershipPackage,
): NonNullable<ClaimableMembershipPackage["seat_status"]> {
  return (
    claimablePackage.seat_status ??
    (claimablePackage.pending_request_id ? "pending" : "claimable")
  );
}

function dateLabel(value?: Date | string | null): string {
  if (!value) return "none";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return `${value}`;
  return date.toISOString().slice(0, 10);
}

function dateSortValue(value?: Date | string | null): number {
  if (!value) return Number.MAX_SAFE_INTEGER;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
}

function getSiteLicenseDisplayTitle(
  siteLicense: SiteLicenseOverview["site_license"],
): string {
  const name = `${siteLicense.name ?? ""}`.trim();
  const organizationName = `${siteLicense.organization_name ?? ""}`.trim();
  const normalizedName = name.toLowerCase();
  const normalizedOrganizationName = organizationName.toLowerCase();
  if (
    name &&
    organizationName &&
    normalizedName !== normalizedOrganizationName
  ) {
    return `${name} - ${organizationName}`;
  }
  return name || organizationName || "Site license";
}

function siteLicenseDate(value?: Date | string | null): Dayjs | undefined {
  if (!value) return undefined;
  const date = dayjs(value);
  return date.isValid() ? date : undefined;
}

function formatSiteLicenseDate(value: Dayjs): string {
  return value.format("MMMM D, YYYY");
}

function getSiteLicenseLifecycleInfo(
  siteLicense: SiteLicenseOverview["site_license"],
): {
  expired: boolean;
  expires?: string;
  starts?: string;
} {
  const today = dayjs().startOf("day");
  const startsAt = siteLicenseDate(siteLicense.starts_at);
  const expiresAt = siteLicenseDate(siteLicense.expires_at);
  const starts =
    startsAt != null && startsAt.startOf("day").isAfter(today)
      ? `Starts on ${formatSiteLicenseDate(startsAt)}`
      : undefined;
  if (expiresAt == null) {
    return { expired: false, starts };
  }
  const expired = expiresAt.startOf("day").isBefore(today);
  return {
    expired,
    expires: `${expired ? "Expired on" : "Valid until"} ${formatSiteLicenseDate(
      expiresAt,
    )}`,
    starts,
  };
}

function countPendingRequests(overview: SiteLicenseOverview): number {
  return overview.pending_requests.filter(
    (request) => request.state === "pending",
  ).length;
}

function getPoolActiveSeats(
  pool: SiteLicenseOverview["pools"][number],
): number {
  return pool.assignments.filter(isActiveAssignment).length;
}

function getPoolAvailableSeats(
  pool: SiteLicenseOverview["pools"][number],
): number {
  return Math.max(0, pool.seat_count - getPoolActiveSeats(pool));
}

function getPoolUtilizationPercent(
  pool: SiteLicenseOverview["pools"][number],
): number {
  if (pool.seat_count <= 0) return 0;
  return Math.min(
    100,
    Math.round((getPoolActiveSeats(pool) / pool.seat_count) * 100),
  );
}

function getOverviewSeatTotals(overview: SiteLicenseOverview): {
  activeSeats: number;
  availableSeats: number;
  pendingRequests: number;
  totalSeats: number;
} {
  const seatTotals = overview.pools.reduce(
    (totals, pool) => ({
      activeSeats: totals.activeSeats + getPoolActiveSeats(pool),
      availableSeats: totals.availableSeats + getPoolAvailableSeats(pool),
      totalSeats: totals.totalSeats + pool.seat_count,
    }),
    { activeSeats: 0, availableSeats: 0, totalSeats: 0 },
  );
  return {
    ...seatTotals,
    pendingRequests: countPendingRequests(overview),
  };
}

function getSiteLicensePeriodLabel(overview: SiteLicenseOverview): string {
  const starts = dateLabel(overview.site_license.starts_at);
  const expires = dateLabel(overview.site_license.expires_at);
  if (starts === "none" && expires === "none") {
    return "no dates";
  }
  if (starts === "none") {
    return `until ${expires}`;
  }
  if (expires === "none") {
    return `from ${starts}`;
  }
  return `${starts} to ${expires}`;
}

function getSiteLicenseSearchText(overview: SiteLicenseOverview): string {
  return [
    overview.site_license.id,
    overview.site_license.name,
    overview.site_license.organization_name,
    overview.site_license.bay_id,
    ...(overview.site_license.allowed_domains ?? []),
    ...overview.pools.map((pool) => pool.pool_name),
    ...overview.pools.flatMap((pool) => getPackageDomains(pool)),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function canManageSiteLicenseOverview({
  isAdmin,
  overview,
}: {
  isAdmin: boolean;
  overview: SiteLicenseOverview;
}): boolean {
  return (
    isAdmin ||
    overview.viewer_role === "admin" ||
    overview.viewer_role === "manager"
  );
}

function canReviewSiteLicenseRequests({
  accountId,
  isAdmin,
  overview,
}: {
  accountId?: string;
  isAdmin: boolean;
  overview: SiteLicenseOverview;
}): boolean {
  return (
    canManageSiteLicenseOverview({ isAdmin, overview }) ||
    (!!accountId && overview.site_license.owner_account_id === accountId)
  );
}

export function ClaimableMembershipPackagesPanel({
  onChanged,
  onSiteLicenseTitleChange,
  refreshToken,
  siteOnly = false,
}: ClaimableMembershipPackagesPanelProps) {
  const account_id = useTypedRedux("account", "account_id");
  const email_address = useTypedRedux("account", "email_address");
  const email_address_verified = useTypedRedux(
    "account",
    "email_address_verified",
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [claimingPackageId, setClaimingPackageId] = useState<string>("");
  const [requestingPackageId, setRequestingPackageId] = useState<string>("");
  const [releasingPackageId, setReleasingPackageId] = useState<string>("");
  const [cancelingRequestId, setCancelingRequestId] = useState<string>("");
  const [sendingVerification, setSendingVerification] =
    useState<boolean>(false);
  const [verificationSent, setVerificationSent] = useState<boolean>(false);
  const [replacementClaimTarget, setReplacementClaimTarget] = useState<{
    claimablePackage: ClaimableMembershipPackage;
    accepted_terms: boolean;
  } | null>(null);
  const [termsTarget, setTermsTarget] =
    useState<ClaimableMembershipPackage | null>(null);
  const [termsAccepted, setTermsAccepted] = useState<boolean>(false);
  const [claimables, setClaimables] = useState<ClaimableMembershipPackage[]>(
    [],
  );
  // Each load gets a generation; only the newest one may update the panel,
  // so a slow earlier response can't bring back actions that a later load
  // (e.g. after a request made elsewhere) already replaced.
  const claimablesGenerationRef = useRef(0);
  async function refreshClaimables() {
    const generation = ++claimablesGenerationRef.current;
    const isLatest = () => generation === claimablesGenerationRef.current;
    if (!account_id) {
      setClaimables([]);
      setLoading(false);
      setError("");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const nextClaimables = await getClaimableMembershipPackages({
        include_claimed_site_license_pools: true,
        ...(siteOnly ? { site_only: true } : {}),
      });
      if (!isLatest()) return;
      setClaimables(nextClaimables);
      onSiteLicenseTitleChange?.(
        getClaimableSiteLicenseDisplayName(nextClaimables[0]),
      );
    } catch (err) {
      if (!isLatest()) return;
      // don't keep offering actions from an older, possibly stale load
      setClaimables([]);
      setError(`${err}`);
    } finally {
      if (isLatest()) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    void refreshClaimables();
  }, [account_id, refreshToken, siteOnly]);

  async function resendVerificationEmail(): Promise<void> {
    setError("");
    setSendingVerification(true);
    try {
      await webapp_client.account_client.send_verification_email();
      setVerificationSent(true);
    } catch (err) {
      setVerificationSent(false);
      setError(`Problem sending email verification: ${err}`);
    } finally {
      setSendingVerification(false);
    }
  }

  async function claimPackage(
    claimablePackage: ClaimableMembershipPackage,
    accepted_terms = false,
  ) {
    setClaimingPackageId(claimablePackage.package_id);
    setError("");
    try {
      await claimMembershipPackageSeat({
        package_id: claimablePackage.package_id,
        ...(accepted_terms ? { accepted_terms: true } : {}),
      });
      await refreshClaimables();
      onChanged?.();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setClaimingPackageId("");
    }
  }

  async function requestPool(
    claimablePackage: ClaimableMembershipPackage,
    accepted_terms = false,
  ) {
    setRequestingPackageId(claimablePackage.package_id);
    setError("");
    try {
      await requestSiteLicensePool({
        owner_account_id: claimablePackage.owner_account_id,
        package_id: claimablePackage.package_id,
        ...(accepted_terms ? { accepted_terms: true } : {}),
      });
      await refreshClaimables();
      onChanged?.();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setRequestingPackageId("");
    }
  }

  async function releaseSeat(claimablePackage: ClaimableMembershipPackage) {
    setReleasingPackageId(claimablePackage.package_id);
    setError("");
    try {
      const result = await releaseSiteLicensePoolSeat({
        package_id: claimablePackage.package_id,
      });
      if (!result.revoked) {
        throw Error("Seat was not released. Refresh the page and try again.");
      }
      await refreshClaimables();
      onChanged?.();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setReleasingPackageId("");
    }
  }

  async function cancelRequest(claimablePackage: ClaimableMembershipPackage) {
    const requestId = `${claimablePackage.pending_request_id ?? ""}`.trim();
    if (!requestId) {
      setError("Request was not canceled. Refresh the page and try again.");
      return;
    }
    setCancelingRequestId(requestId);
    setError("");
    try {
      await cancelSiteLicensePoolRequest({ request_id: requestId });
      await refreshClaimables();
      onChanged?.();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setCancelingRequestId("");
    }
  }

  function isSameSiteLicense(
    left: ClaimableMembershipPackage,
    right: ClaimableMembershipPackage,
  ): boolean {
    const leftSiteLicenseId = `${left.site_license_id ?? ""}`.trim();
    const rightSiteLicenseId = `${right.site_license_id ?? ""}`.trim();
    return (
      leftSiteLicenseId !== "" &&
      rightSiteLicenseId !== "" &&
      leftSiteLicenseId === rightSiteLicenseId
    );
  }

  function claimWouldReleaseActiveSeat(
    claimablePackage: ClaimableMembershipPackage,
  ): boolean {
    return claimables.some(
      (otherPackage) =>
        otherPackage.package_id !== claimablePackage.package_id &&
        getClaimableSeatStatus(otherPackage) === "claimed" &&
        isSameSiteLicense(otherPackage, claimablePackage),
    );
  }

  async function claimOrConfirmReplacement(
    claimablePackage: ClaimableMembershipPackage,
    accepted_terms = false,
  ) {
    if (claimWouldReleaseActiveSeat(claimablePackage)) {
      setReplacementClaimTarget({
        claimablePackage,
        accepted_terms,
      });
      return;
    }
    await claimPackage(claimablePackage, accepted_terms);
  }

  function handlePrimaryAction(claimablePackage: ClaimableMembershipPackage) {
    if (claimablePackage.requires_terms_acceptance) {
      setTermsTarget(claimablePackage);
      setTermsAccepted(false);
      return;
    }
    if (claimablePackage.requires_approval) {
      void requestPool(claimablePackage);
    } else {
      void claimOrConfirmReplacement(claimablePackage);
    }
  }

  if (!account_id) {
    return null;
  }
  const emailVerified =
    !!email_address && !!email_address_verified?.get?.(email_address);

  function renderVerifyEmailClaimCallout() {
    return (
      <Alert
        type="warning"
        showIcon
        title="Verify your email to claim site-license memberships"
        description={
          <Space vertical size="small">
            <span>
              Verify your signed-in email address{" "}
              <Text code>{email_address}</Text> to claim reserved seats or
              matching site-license memberships.
            </span>
            {verificationSent ? (
              <Text type="success">
                Verification email sent to {email_address}.
              </Text>
            ) : null}
            <Space wrap>
              <Button
                type="primary"
                size="small"
                loading={sendingVerification}
                disabled={verificationSent}
                onClick={() => void resendVerificationEmail()}
              >
                {verificationSent ? "Verification sent" : "Resend verification"}
              </Button>
            </Space>
          </Space>
        }
        style={{ marginBottom: 12 }}
      />
    );
  }

  function renderClaimablePackages() {
    return (
      <Space vertical size="middle" style={{ width: "100%" }}>
        {claimables.map((claimablePackage) => {
          const seatStatus = getClaimableSeatStatus(claimablePackage);
          const title = getClaimablePoolDisplayName(claimablePackage);
          return (
            <Card
              key={`${claimablePackage.package_id}-${claimablePackage.reason}-${claimablePackage.assignment_id ?? "open"}`}
              size="small"
              title={<Text strong>{title}</Text>}
            >
              <Space vertical size="small" style={{ width: "100%" }}>
                <ClaimablePoolSummary claimablePackage={claimablePackage} />
                {claimablePackage.requires_terms_acceptance ? (
                  <Text type="secondary">
                    Review institution terms before claiming this membership.
                  </Text>
                ) : null}
                {claimablePackage.expires_at ? (
                  <Text type="secondary">
                    Expires <TimeAgo date={claimablePackage.expires_at} />.
                  </Text>
                ) : null}
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  {seatStatus === "claimed" ? (
                    <Popconfirm
                      title={`Release ${title} seat?`}
                      description="This will remove this site-license membership from your account."
                      okText="Release seat"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void releaseSeat(claimablePackage)}
                    >
                      <Button
                        danger
                        loading={
                          releasingPackageId === claimablePackage.package_id
                        }
                      >
                        Release seat
                      </Button>
                    </Popconfirm>
                  ) : claimablePackage.requires_approval ? (
                    seatStatus === "pending" ? (
                      <Popconfirm
                        title={`Withdraw ${title} request?`}
                        description="This will remove your pending request for this site-license membership."
                        okText="Withdraw request"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void cancelRequest(claimablePackage)}
                      >
                        <Button
                          danger
                          loading={
                            cancelingRequestId ===
                            claimablePackage.pending_request_id
                          }
                        >
                          Cancel request
                        </Button>
                      </Popconfirm>
                    ) : (
                      <Button
                        loading={
                          requestingPackageId === claimablePackage.package_id
                        }
                        onClick={() => handlePrimaryAction(claimablePackage)}
                      >
                        Request access
                      </Button>
                    )
                  ) : (
                    <Button
                      loading={
                        claimingPackageId === claimablePackage.package_id
                      }
                      onClick={() => handlePrimaryAction(claimablePackage)}
                    >
                      Claim seat
                    </Button>
                  )}
                </div>
              </Space>
            </Card>
          );
        })}
      </Space>
    );
  }

  const termsModal = (
    <Modal
      open={termsTarget != null}
      title="Review institution terms"
      okText={termsTarget?.requires_approval ? "Request access" : "Claim seat"}
      okButtonProps={{ disabled: !termsAccepted }}
      onCancel={() => {
        setTermsTarget(null);
        setTermsAccepted(false);
      }}
      onOk={async () => {
        const target = termsTarget;
        if (!target) return;
        setTermsTarget(null);
        setTermsAccepted(false);
        if (target.requires_approval) {
          await requestPool(target, true);
        } else {
          await claimOrConfirmReplacement(target, true);
        }
      }}
      destroyOnHidden
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        <Alert
          type="info"
          showIcon
          title="Your institution requires custom terms or policies"
          description="Review the configured links before using this institution-funded CoCalc membership."
        />
        {termsTarget?.custom_terms_url ? (
          <a
            href={termsTarget.custom_terms_url}
            target="_blank"
            rel="noreferrer"
          >
            Custom terms of service
          </a>
        ) : null}
        {termsTarget?.custom_policy_url ? (
          <a
            href={termsTarget.custom_policy_url}
            target="_blank"
            rel="noreferrer"
          >
            Institution policy
          </a>
        ) : null}
        {termsTarget?.terms_version_label ? (
          <Text type="secondary">
            Terms version: {termsTarget.terms_version_label}
          </Text>
        ) : null}
        <Checkbox
          checked={termsAccepted}
          onChange={(event) => setTermsAccepted(event.target.checked)}
        >
          I have reviewed the institution terms and policies for this
          membership.
        </Checkbox>
      </Space>
    </Modal>
  );
  const replacementClaimModal = (
    <Modal
      open={replacementClaimTarget != null}
      title="Replace current site-license seat?"
      okText="Claim seat"
      okButtonProps={{
        loading:
          replacementClaimTarget != null &&
          claimingPackageId ===
            replacementClaimTarget.claimablePackage.package_id,
      }}
      onCancel={() => setReplacementClaimTarget(null)}
      onOk={async () => {
        const target = replacementClaimTarget;
        if (!target) return;
        setReplacementClaimTarget(null);
        await claimPackage(target.claimablePackage, target.accepted_terms);
      }}
      destroyOnHidden
    >
      Claiming this seat will release your current site-license membership and
      cancel any pending requests for this site license.
    </Modal>
  );

  return (
    <div>
      {loading ? <Loading /> : null}
      {error ? (
        <Alert type="error" title={error} style={{ marginBottom: 12 }} />
      ) : null}
      {!loading && !error && claimables.length === 0 ? (
        emailVerified ? (
          <Alert
            type="info"
            showIcon
            title="No claimable memberships right now"
            description={
              <span>
                Your signed-in email address <Text code>{email_address}</Text>{" "}
                is verified, but no reserved seats or matching site-license
                pools are available for it right now.
              </span>
            }
          />
        ) : (
          renderVerifyEmailClaimCallout()
        )
      ) : null}
      {!loading && claimables.length > 0 ? renderClaimablePackages() : null}
      {termsModal}
      {replacementClaimModal}
    </div>
  );
}

export function TeamPackageManager({
  tiers,
  onChanged,
  user_account_id,
}: Props) {
  const account_id = useTypedRedux("account", "account_id");
  const ownerAccountId = user_account_id ?? account_id;
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [teamLicense, setTeamLicense] = useState<TeamLicenseOverview | null>(
    null,
  );
  const [fixedTermPackages, setFixedTermPackages] = useState<
    MembershipPackageDetails[]
  >([]);
  const [purchaseTarget, setPurchaseTarget] = useState<
    MembershipPackageDetails | null | undefined
  >(undefined);
  const [assignmentTarget, setAssignmentTarget] =
    useState<TeamSeatAssignmentTarget | null>(null);
  const [accountNames, setAccountNames] = useState<AccountNames>({});
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const refreshPackages = async () => {
    setLoading(true);
    setError("");
    try {
      if (user_account_id) {
        throw Error("team-license user lookup is not supported here");
      }
      const license = await getTeamLicense();
      // During a rolling upgrade, an older home bay may not include the
      // server-filtered field yet. Keep that window functional without making
      // the duplicate request once the bay has the new response shape.
      const packages =
        license?.standalone_packages ?? (await getMembershipPackages());
      setTeamLicense(license);
      const renewingPackageIds = new Set(
        license?.seat_lines.map((line) => line.package_id) ?? [],
      );
      setFixedTermPackages(
        packages.filter(
          (pkg) =>
            pkg.kind === "team" &&
            !pkg.metadata?.team_license_id &&
            !renewingPackageIds.has(pkg.id) &&
            pkg.expires_at != null &&
            new Date(pkg.expires_at).valueOf() > Date.now(),
        ),
      );
    } catch (err) {
      setError(`${err}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!ownerAccountId) {
      setTeamLicense(null);
      setFixedTermPackages([]);
      setAccountNames({});
      setError("");
      setLoading(false);
      return;
    }
    void refreshPackages();
  }, [ownerAccountId, user_account_id]);

  const teamSeatLines = useMemo(
    () => (teamLicense?.seat_lines ?? []).filter((line) => line.seat_count > 0),
    [teamLicense],
  );

  const assignedAccountIds = useMemo(() => {
    return Array.from(
      new Set(
        [
          ...teamSeatLines.flatMap((line) =>
            (line.package?.assignments ?? [])
              .filter(isActiveAssignment)
              .map((assignment) => assignment.account_id),
          ),
          ...fixedTermPackages.flatMap((pkg) =>
            pkg.assignments
              .filter(isActiveAssignment)
              .map((assignment) => assignment.account_id),
          ),
        ].filter((value): value is string => !!value),
      ),
    );
  }, [teamSeatLines, fixedTermPackages]);

  useEffect(() => {
    let canceled = false;
    async function loadNames() {
      if (assignedAccountIds.length === 0) {
        setAccountNames({});
        return;
      }
      try {
        const next =
          await webapp_client.users_client.getNames(assignedAccountIds);
        if (!canceled) {
          setAccountNames(next ?? {});
        }
      } catch (_err) {
        if (!canceled) {
          setAccountNames({});
        }
      }
    }
    void loadNames();
    return () => {
      canceled = true;
    };
  }, [assignedAccountIds]);

  const handleChanged = async () => {
    await refreshPackages();
    onChanged?.();
  };

  if (!ownerAccountId) {
    return null;
  }

  return (
    <div>
      {error && (
        <Alert type="error" title={error} style={{ marginBottom: 12 }} />
      )}
      {loading ? (
        <Loading />
      ) : teamLicense == null ? (
        <Space vertical>
          <Text>
            {fixedTermPackages.length > 0 ? (
              "Your fixed-term seats are ready to assign below. Setting up a separate annual team license is optional."
            ) : (
              <>
                Create a team license to give membership seats to other CoCalc
                accounts.
                <br />
                After setup, you can assign seats to the people who should
                receive membership access.
              </>
            )}
          </Text>
          <Button type="primary" onClick={() => setPurchaseTarget(null)}>
            <Icon name="shopping-cart" /> Set up team license
          </Button>
        </Space>
      ) : (
        <Space vertical size="middle" style={{ width: "100%" }}>
          {teamLicense.status === "past_due" ? (
            <Alert
              showIcon
              type="warning"
              title="Team license renewal is past due"
              description={`The existing seats are still active, but this license was paid through ${formatTeamLicenseRenewalDate(
                teamLicense.current_period_end,
              )}.`}
            />
          ) : null}
          <Space vertical>
            <Text>
              Renews on{" "}
              {formatTeamLicenseRenewalDate(teamLicense.current_period_end)},{" "}
              {currency(teamLicenseAnnualTotal(teamLicense))}/year.
            </Text>
            <UseTeamLicenseBalance />
          </Space>
          <div>
            <Button onClick={() => setPurchaseTarget(null)}>
              <Icon name="shopping-cart" /> Add seats
            </Button>
          </div>
          {teamSeatLines.length === 0 ? (
            <Alert
              showIcon
              type="info"
              title="No team seats configured yet"
              description="Add seats to start assigning memberships."
            />
          ) : (
            <Space vertical size="middle" style={{ width: "100%" }}>
              {teamSeatLines.map((line) => {
                const tierLabel = teamLicenseSeatLineLabel(line, tiers);
                return (
                  <TeamLicenseSeatCard
                    key={line.id}
                    accountNames={accountNames}
                    line={line}
                    onAssignSeat={(membershipPackage) =>
                      setAssignmentTarget({
                        membershipPackage,
                        seatLabel: tierLabel,
                      })
                    }
                    onRevokeSeat={async (membershipPackage, assignment) => {
                      setError("");
                      try {
                        await runFreshAuthAction(async () => {
                          await revokeSeatOrThrow({
                            package_id: membershipPackage.id,
                            assignment,
                          });
                          await handleChanged();
                        });
                      } catch (err) {
                        setError(`${err}`);
                      }
                    }}
                    tierLabel={tierLabel}
                  />
                );
              })}
            </Space>
          )}
        </Space>
      )}
      {!loading && fixedTermPackages.length > 0 ? (
        <section
          aria-label="Fixed-term team packages"
          style={{ marginTop: 20 }}
        >
          <Title level={4}>Fixed-term team packages</Title>
          <Paragraph>
            These seats are separate from an annual team license. They expire on
            the dates below and do not renew automatically.
          </Paragraph>
          <Space vertical size="middle" style={{ width: "100%" }}>
            {fixedTermPackages.map((pkg) => {
              const tierLabel =
                tiers.find((tier) => tier.id === pkg.membership_class)?.label ??
                pkg.membership_class;
              return (
                <TeamLicenseSeatCard
                  key={pkg.id}
                  line={{
                    id: pkg.id,
                    seat_count: pkg.seat_count,
                    package: pkg,
                  }}
                  tierLabel={tierLabel}
                  description={`Expires ${formatTeamLicenseRenewalDate(pkg.expires_at!)}. No automatic renewal.`}
                  accountNames={accountNames}
                  onAssignSeat={(membershipPackage) =>
                    setAssignmentTarget({
                      membershipPackage,
                      seatLabel: tierLabel,
                    })
                  }
                  onRevokeSeat={async (membershipPackage, assignment) => {
                    setError("");
                    try {
                      await runFreshAuthAction(async () => {
                        await revokeSeatOrThrow({
                          package_id: membershipPackage.id,
                          assignment,
                        });
                        await handleChanged();
                      });
                    } catch (err) {
                      setError(`${err}`);
                    }
                  }}
                />
              );
            })}
          </Space>
        </section>
      ) : null}
      <TeamPackagePurchaseModal
        open={purchaseTarget !== undefined}
        teamLicense={teamLicense}
        tiers={tiers}
        onClose={() => setPurchaseTarget(undefined)}
        onPurchased={handleChanged}
      />
      <AssignMembershipSeatModal
        open={assignmentTarget != null}
        membershipPackage={assignmentTarget?.membershipPackage ?? null}
        seatLabel={assignmentTarget?.seatLabel}
        onClose={() => setAssignmentTarget(null)}
        onAssigned={async () => {
          setAssignmentTarget(null);
          await handleChanged();
        }}
      />
      <FreshAuthModal {...freshAuthModalProps} />
    </div>
  );
}

export function SiteLicenseManager({
  tiers,
  onChanged,
}: {
  tiers: MembershipTierLike[];
  onChanged?: () => void;
}) {
  const account_id = useTypedRedux("account", "account_id");
  const zendesk = !!useTypedRedux("customize", "zendesk");
  const [error, setError] = useState<string>("");
  const [siteLicenseOverviews, setSiteLicenseOverviews] = useState<
    SiteLicenseOverview[]
  >([]);
  const [siteLicenseReviewLoadingId, setSiteLicenseReviewLoadingId] =
    useState<string>("");
  const [siteLicenseOverviewLoading, setSiteLicenseOverviewLoading] =
    useState<boolean>(true);
  const [siteLicenseOverviewError, setSiteLicenseOverviewError] =
    useState<string>("");
  const [accountNames, setAccountNames] = useState<AccountNames>({});
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const refreshSiteLicenseOverviews = async () => {
    if (!account_id) {
      setSiteLicenseOverviews([]);
      setSiteLicenseOverviewError("");
      setSiteLicenseOverviewLoading(false);
      return;
    }
    setSiteLicenseOverviewLoading(true);
    setSiteLicenseOverviewError("");
    try {
      setSiteLicenseOverviews(await listSiteLicenseOverviews());
    } catch (err) {
      setSiteLicenseOverviews([]);
      setSiteLicenseOverviewError(`${err}`);
    } finally {
      setSiteLicenseOverviewLoading(false);
    }
  };

  useEffect(() => {
    void refreshSiteLicenseOverviews();
  }, [account_id]);

  const dashboardAccountIds = useMemo(() => {
    return Array.from(
      new Set(
        siteLicenseOverviews
          .flatMap((overview) => [
            ...overview.pools.flatMap((pool) =>
              pool.assignments
                .filter(isActiveAssignment)
                .map((assignment) => assignment.account_id),
            ),
            ...overview.pending_requests.map((request) => request.account_id),
            ...overview.managers.map((manager) => manager.account_id),
            ...(overview.recent_audit_events ?? []).flatMap((event) => [
              event.actor_account_id,
              event.target_account_id,
            ]),
          ])
          .filter((value): value is string => !!value),
      ),
    );
  }, [siteLicenseOverviews]);

  useEffect(() => {
    let canceled = false;
    async function loadNames() {
      if (dashboardAccountIds.length === 0) {
        setAccountNames({});
        return;
      }
      try {
        const next =
          await webapp_client.users_client.getNames(dashboardAccountIds);
        if (!canceled) {
          setAccountNames(next ?? {});
        }
      } catch (_err) {
        if (!canceled) {
          setAccountNames({});
        }
      }
    }
    void loadNames();
    return () => {
      canceled = true;
    };
  }, [dashboardAccountIds]);

  const handleChanged = async () => {
    await refreshSiteLicenseOverviews();
    onChanged?.();
  };

  if (!account_id) {
    return null;
  }

  return (
    <div>
      {error && (
        <Alert type="error" title={error} style={{ marginBottom: 12 }} />
      )}
      {!siteLicenseOverviewLoading &&
      !siteLicenseOverviewError &&
      siteLicenseOverviews.length === 0 ? (
        <Alert
          type="info"
          showIcon
          title="No site licenses to manage"
          description={
            <Space orientation="vertical">
              <Text>
                Site-license owners and managers see their license dashboards
                here after an admin attaches them.
              </Text>
              {zendesk ? (
                <Button
                  type="primary"
                  onClick={() =>
                    openSupportTab({
                      body: "I would like to discuss setting up or managing a CoCalc site license.",
                      subject: "Site license request",
                      type: "purchase",
                    })
                  }
                >
                  File a support ticket
                </Button>
              ) : null}
            </Space>
          }
        />
      ) : null}
      <SiteLicenseDashboard
        accountId={account_id}
        overviews={siteLicenseOverviews}
        loading={siteLicenseOverviewLoading}
        error={siteLicenseOverviewError}
        tiers={tiers}
        accountNames={accountNames}
        isAdmin={false}
        reviewingRequestId={siteLicenseReviewLoadingId}
        onReview={async (_overview, request, action) => {
          setSiteLicenseReviewLoadingId(request.id);
          setError("");
          try {
            await runFreshAuthAction(async () => {
              await reviewSiteLicensePoolRequest({
                request_id: request.id,
                action,
              });
              await handleChanged();
            });
          } catch (err) {
            setError(`${err}`);
          } finally {
            setSiteLicenseReviewLoadingId("");
          }
        }}
        onRevokeSeat={async (pool, assignment) => {
          setError("");
          try {
            await runFreshAuthAction(async () => {
              await revokeSeatOrThrow({
                package_id: pool.id,
                assignment,
              });
              await handleChanged();
            });
          } catch (err) {
            setError(`${err}`);
          }
        }}
        onAssignSeat={async (pool, target_account_ids, grant_expires_at) => {
          setError("");
          try {
            await runFreshAuthAction(async () => {
              for (const target_account_id of target_account_ids) {
                await assignSiteLicensePoolSeat({
                  package_id: pool.id,
                  target_account_id,
                  grant_expires_at,
                });
              }
              await handleChanged();
            });
          } catch (err) {
            setError(`${err}`);
          }
        }}
        onSetManager={async (site_license_id, target_account_id, role) => {
          await runFreshAuthAction(async () => {
            await setSiteLicenseManager({
              site_license_id,
              target_account_id,
              role,
            });
            await handleChanged();
          });
        }}
        onRemoveManager={async (site_license_id, target_account_id) => {
          await runFreshAuthAction(async () => {
            await removeSiteLicenseManager({
              site_license_id,
              target_account_id,
            });
            await handleChanged();
          });
        }}
      />
      <FreshAuthModal {...freshAuthModalProps} />
    </div>
  );
}

export function SiteLicenseAdminPanel({
  tiers,
  onChanged,
  siteLicenseId,
  onSiteLicenseIdChange,
}: {
  tiers: MembershipTierLike[];
  onChanged?: () => void;
  siteLicenseId?: string;
  onSiteLicenseIdChange?: (id: string | undefined) => void;
}) {
  const dashboardDrawerTitleId = useId();
  const account_id = useTypedRedux("account", "account_id");
  const [overviews, setOverviews] = useState<SiteLicenseOverview[]>([]);
  const [loading, setLoading] = useState(false);
  const [overviewsLoaded, setOverviewsLoaded] = useState(false);
  const [error, setError] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);
  const [provisionOpen, setProvisionOpen] = useState(false);
  const [licenseSearch, setLicenseSearch] = useState("");
  const [localSiteLicenseId, setLocalSiteLicenseId] = useState("");
  const [editTarget, setEditTarget] = useState<MembershipPackageDetails | null>(
    null,
  );
  const [dashboardDrawerWidth, setDashboardDrawerWidth] = useState<
    number | undefined
  >(readSiteLicenseAdminDrawerWidth);
  const dashboardTriggerRef = useRef<HTMLElement | null>(null);
  const [accountNames, setAccountNames] = useState<AccountNames>({});
  const [reviewingRequestId, setReviewingRequestId] = useState("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const selectedSiteLicenseId = onSiteLicenseIdChange
    ? (siteLicenseId ?? "")
    : localSiteLicenseId;

  function selectSiteLicense(id: string | undefined) {
    if (onSiteLicenseIdChange) {
      onSiteLicenseIdChange(id);
    } else {
      setLocalSiteLicenseId(id ?? "");
    }
  }

  async function refreshOverviews() {
    if (!account_id) {
      setOverviews([]);
      setError("");
      setLoading(false);
      setOverviewsLoaded(true);
      return;
    }
    setLoading(true);
    setError("");
    try {
      setOverviews(await listSiteLicenseOverviews({ admin: true }));
    } catch (err) {
      setOverviews([]);
      setError(`${err}`);
    } finally {
      setLoading(false);
      setOverviewsLoaded(true);
    }
  }

  useEffect(() => {
    void refreshOverviews();
  }, [account_id, refreshToken]);

  const dashboardAccountIds = useMemo(
    () =>
      Array.from(
        new Set(
          overviews
            .flatMap((overview) => [
              ...overview.pools.flatMap((pool) =>
                pool.assignments
                  .filter(isActiveAssignment)
                  .map((assignment) => assignment.account_id),
              ),
              ...overview.pending_requests.map((request) => request.account_id),
              ...overview.managers.map((manager) => manager.account_id),
              ...(overview.recent_audit_events ?? []).flatMap((event) => [
                event.actor_account_id,
                event.target_account_id,
              ]),
            ])
            .filter((value): value is string => !!value),
        ),
      ),
    [overviews],
  );

  useEffect(() => {
    let canceled = false;
    async function loadNames() {
      if (dashboardAccountIds.length === 0) {
        setAccountNames({});
        return;
      }
      try {
        const next =
          await webapp_client.users_client.getNames(dashboardAccountIds);
        if (!canceled) {
          setAccountNames(next ?? {});
        }
      } catch (_err) {
        if (!canceled) {
          setAccountNames({});
        }
      }
    }
    void loadNames();
    return () => {
      canceled = true;
    };
  }, [dashboardAccountIds]);

  async function handleChanged() {
    await refreshOverviews();
    onChanged?.();
  }

  const filteredOverviews = useMemo(() => {
    const needle = licenseSearch.trim().toLowerCase();
    if (!needle) {
      return overviews;
    }
    return overviews.filter((overview) =>
      getSiteLicenseSearchText(overview).includes(needle),
    );
  }, [licenseSearch, overviews]);
  const editTargetSiteLicenseId = `${
    editTarget?.metadata?.site_license_id ?? ""
  }`.trim();
  const editTargetLicenseDomains =
    overviews.find(
      (overview) => overview.site_license.id === editTargetSiteLicenseId,
    )?.site_license.allowed_domains ?? [];
  const selectedOverview = overviews.find(
    (overview) => overview.site_license.id === selectedSiteLicenseId,
  );

  useEffect(() => {
    const clampSavedWidth = () =>
      setDashboardDrawerWidth((width) =>
        width == null
          ? undefined
          : clampDrawerWidth(width, MIN_SITE_LICENSE_ADMIN_DRAWER_WIDTH),
      );
    window.addEventListener("resize", clampSavedWidth);
    return () => window.removeEventListener("resize", clampSavedWidth);
  }, []);

  const renderAdminDashboard = (dashboardOverviews: SiteLicenseOverview[]) => (
    <SiteLicenseDashboard
      accountId={account_id}
      overviews={dashboardOverviews}
      loading={false}
      error=""
      tiers={tiers}
      accountNames={accountNames}
      isAdmin={true}
      reviewingRequestId={reviewingRequestId}
      onEditPool={(pool) => setEditTarget(pool)}
      onAddPool={async (site_license_id, pool) => {
        await runFreshAuthAction(async () => {
          await addSiteLicensePool({ site_license_id, pool });
          await handleChanged();
        });
      }}
      onArchivePool={async (pool) => {
        setError("");
        try {
          await runFreshAuthAction(async () => {
            await archiveSiteLicensePool({ package_id: pool.id });
            await handleChanged();
          });
        } catch (err) {
          setError(`${err}`);
        }
      }}
      onReview={async (_overview, request, action) => {
        setReviewingRequestId(request.id);
        setError("");
        try {
          await runFreshAuthAction(async () => {
            await reviewSiteLicensePoolRequest({
              request_id: request.id,
              action,
            });
            await handleChanged();
          });
        } catch (err) {
          setError(`${err}`);
        } finally {
          setReviewingRequestId("");
        }
      }}
      onRevokeSeat={async (pool, assignment) => {
        setError("");
        try {
          await runFreshAuthAction(async () => {
            await revokeSeatOrThrow({
              package_id: pool.id,
              assignment,
            });
            await handleChanged();
          });
        } catch (err) {
          setError(`${err}`);
        }
      }}
      onAssignSeat={async (pool, target_account_ids, grant_expires_at) => {
        setError("");
        try {
          await runFreshAuthAction(async () => {
            for (const target_account_id of target_account_ids) {
              await assignSiteLicensePoolSeat({
                package_id: pool.id,
                target_account_id,
                grant_expires_at,
              });
            }
            await handleChanged();
          });
        } catch (err) {
          setError(`${err}`);
        }
      }}
      onUpdateLicense={async (site_license_id, updates) => {
        await runFreshAuthAction(async () => {
          await updateSiteLicense({ site_license_id, ...updates });
          await handleChanged();
        });
      }}
      onSetManager={async (site_license_id, target_account_id, role) => {
        await runFreshAuthAction(async () => {
          await setSiteLicenseManager({
            site_license_id,
            target_account_id,
            role,
          });
          await handleChanged();
        });
      }}
      onRemoveManager={async (site_license_id, target_account_id) => {
        await runFreshAuthAction(async () => {
          await removeSiteLicenseManager({
            site_license_id,
            target_account_id,
          });
          await handleChanged();
        });
      }}
    />
  );

  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      <Space wrap>
        <Button type="primary" onClick={() => setProvisionOpen(true)}>
          <Icon name="plus-circle" /> Provision site license
        </Button>
        <Button onClick={() => setRefreshToken((value) => value + 1)}>
          <Icon name="refresh" /> Refresh list
        </Button>
        <Input.Search
          aria-label="Search site licenses"
          allowClear
          placeholder="Find by license, organization, domain, or bay"
          style={{ width: 360 }}
          value={licenseSearch}
          onChange={(event) => setLicenseSearch(event.target.value)}
          onSearch={setLicenseSearch}
        />
      </Space>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {!loading && overviews.length === 0 && !error ? (
        <Alert
          type="info"
          showIcon
          title="No site licenses configured"
          description="Provision a site license here, then add customer owners or managers after the license has been checked."
        />
      ) : null}
      {overviews.length > 0 ? (
        <SiteLicenseSummaryTable
          overviews={filteredOverviews}
          selectedSiteLicenseId={selectedSiteLicenseId}
          totalCount={overviews.length}
          onCustomerChanged={handleChanged}
          onToggle={(id) =>
            selectSiteLicense(selectedSiteLicenseId === id ? undefined : id)
          }
          onTrigger={(trigger) => {
            dashboardTriggerRef.current = trigger;
          }}
        />
      ) : null}
      {overviews.length > 0 && filteredOverviews.length === 0 ? (
        <Alert
          type="info"
          showIcon
          title="No matching site licenses"
          description="Clear the search to show all configured site licenses."
        />
      ) : null}
      {overviewsLoaded &&
      !loading &&
      selectedSiteLicenseId &&
      !selectedOverview ? (
        <Alert
          type="warning"
          showIcon
          title="Site license not found"
          description={`No site license with id ${selectedSiteLicenseId} is available on this deployment.`}
        />
      ) : null}
      <Drawer
        aria-labelledby={dashboardDrawerTitleId}
        afterOpenChange={(open) => {
          if (!open) dashboardTriggerRef.current?.focus();
        }}
        destroyOnHidden
        onClose={() => {
          selectSiteLicense(undefined);
          setEditTarget(null);
        }}
        open={selectedOverview != null}
        placement="right"
        resizable={{
          onResize: (value) => {
            const next = clampDrawerWidth(
              value,
              MIN_SITE_LICENSE_ADMIN_DRAWER_WIDTH,
            );
            setDashboardDrawerWidth(next);
            persistDrawerWidth(
              SITE_LICENSE_ADMIN_DRAWER_WIDTH_KEY,
              next,
              MIN_SITE_LICENSE_ADMIN_DRAWER_WIDTH,
            );
          },
        }}
        size={dashboardDrawerWidth ?? DEFAULT_SITE_LICENSE_ADMIN_DRAWER_WIDTH}
        styles={{ body: { padding: 16 } }}
        title={
          <Space id={dashboardDrawerTitleId}>
            <Icon name="users" />
            <span>
              {selectedOverview
                ? `Manage ${getSiteLicenseDisplayTitle(
                    selectedOverview.site_license,
                  )} site license`
                : "Manage site license"}
            </span>
          </Space>
        }
      >
        {selectedOverview ? renderAdminDashboard([selectedOverview]) : null}
        <EditSiteLicenseModal
          open={editTarget != null}
          membershipPackage={editTarget}
          inheritedDomains={editTargetLicenseDomains}
          tiers={tiers}
          onClose={() => setEditTarget(null)}
          onUpdated={async () => {
            setEditTarget(null);
            await handleChanged();
          }}
        />
        <FreshAuthModal {...freshAuthModalProps} />
      </Drawer>
      <ProvisionSiteLicenseModal
        open={provisionOpen}
        tiers={tiers}
        onClose={() => setProvisionOpen(false)}
        onProvisioned={async () => {
          setProvisionOpen(false);
          await handleChanged();
        }}
      />
    </Space>
  );
}

function SiteLicenseSummaryTable({
  overviews,
  selectedSiteLicenseId,
  totalCount,
  onCustomerChanged,
  onToggle,
  onTrigger,
}: {
  overviews: SiteLicenseOverview[];
  selectedSiteLicenseId: string;
  totalCount: number;
  onCustomerChanged: () => void | Promise<void>;
  onToggle: (siteLicenseId: string) => void;
  onTrigger: (trigger: HTMLElement) => void;
}) {
  return (
    <Card size="small">
      <Space orientation="vertical" size="small" style={{ width: "100%" }}>
        <Space wrap style={{ justifyContent: "space-between", width: "100%" }}>
          <Text strong>Site licenses</Text>
          <Text type="secondary">
            Showing {overviews.length} of {totalCount}
          </Text>
        </Space>
        <Table<SiteLicenseOverview>
          dataSource={overviews}
          pagination={false}
          rowKey={(overview) => overview.site_license.id}
          onRow={(overview) => ({
            "aria-expanded": selectedSiteLicenseId === overview.site_license.id,
            "aria-haspopup": "dialog",
            "aria-label": `Manage ${getSiteLicenseDisplayTitle(
              overview.site_license,
            )}`,
            "data-site-license-id": overview.site_license.id,
            onClick: (event) => {
              if (
                event.target instanceof Element &&
                event.target.closest(
                  "a, button, input, select, textarea, [role='button'], [role='combobox'], [role='link']",
                )
              ) {
                return;
              }
              onTrigger(event.currentTarget);
              onToggle(overview.site_license.id);
            },
            onKeyDown: (event) => {
              if (
                event.target !== event.currentTarget ||
                (event.key !== "Enter" && event.key !== " ")
              ) {
                return;
              }
              event.preventDefault();
              onTrigger(event.currentTarget);
              onToggle(overview.site_license.id);
            },
            style: { cursor: "pointer" },
            tabIndex: 0,
          })}
          scroll={{ x: true }}
          size="small"
        >
          <Table.Column<SiteLicenseOverview>
            title="License"
            render={(_, overview) => (
              <Space orientation="vertical" size={0}>
                <Text strong>{overview.site_license.name}</Text>
                <Text type="secondary">
                  {overview.site_license.organization_name}
                </Text>
              </Space>
            )}
          />
          <Table.Column<SiteLicenseOverview>
            title="Seats"
            render={(_, overview) => {
              const totals = getOverviewSeatTotals(overview);
              return (
                <Space orientation="vertical" size={0}>
                  <Text strong>
                    {totals.activeSeats} / {totals.totalSeats}
                  </Text>
                  <Text type="secondary">
                    {totals.availableSeats} available
                  </Text>
                </Space>
              );
            }}
          />
          <Table.Column<SiteLicenseOverview>
            title="Requests"
            render={(_, overview) => {
              const pending = getOverviewSeatTotals(overview).pendingRequests;
              return pending ? (
                <Tag color="gold">{pending} pending</Tag>
              ) : (
                <Text type="secondary">none</Text>
              );
            }}
          />
          <Table.Column<SiteLicenseOverview>
            title="Pools"
            render={(_, overview) => overview.pools.length}
          />
          <Table.Column<SiteLicenseOverview>
            title="All-pool domains"
            render={(_, overview) => {
              const domains = overview.site_license.allowed_domains ?? [];
              if (domains.length === 0) {
                return <Text type="secondary">none</Text>;
              }
              return (
                <Space wrap size={4}>
                  {domains.slice(0, 2).map((domain) => (
                    <Tag key={domain}>{domain}</Tag>
                  ))}
                  {domains.length > 2 ? <Tag>+{domains.length - 2}</Tag> : null}
                </Space>
              );
            }}
          />
          <Table.Column<SiteLicenseOverview>
            title="Customer"
            width={300}
            render={(_, overview) => (
              <SiteLicenseCustomerLink
                overview={overview}
                onChanged={onCustomerChanged}
              />
            )}
          />
          <Table.Column<SiteLicenseOverview>
            title="Period"
            render={(_, overview) => (
              <Text type="secondary">
                {getSiteLicensePeriodLabel(overview)}
              </Text>
            )}
          />
          <Table.Column<SiteLicenseOverview>
            title="Seed bay"
            render={(_, overview) => (
              <Text type="secondary">{overview.site_license.bay_id}</Text>
            )}
          />
        </Table>
      </Space>
    </Card>
  );
}

type SiteLicenseLinkPreview = Extract<
  CrmMutationResult<unknown>,
  { preview: true }
>;

function SiteLicenseCustomerLink({
  overview,
  onChanged,
}: {
  overview: SiteLicenseOverview;
  onChanged: () => void | Promise<void>;
}) {
  const current = overview.site_license.crm_organization_id ?? undefined;
  const [selected, setSelected] = useState<string | undefined>(current);
  const [preview, setPreview] = useState<SiteLicenseLinkPreview>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  useEffect(() => setSelected(current), [current]);

  const action = current ? "remove" : "verify";
  const organization = current ?? selected;

  async function prepare() {
    if (!organization || selected === current) return;
    setWorking(true);
    setError("");
    try {
      const result =
        await webapp_client.conat_client.hub.adminCrm.mutateExternalReference({
          browser_id: webapp_client.browser_id,
          organization,
          action,
          provider: "cocalc",
          object_kind: "site_license",
          external_id: overview.site_license.id,
          reason: current
            ? "Remove reviewed site-license customer link"
            : "Link site license to reviewed CRM customer",
        });
      if (!result.preview) throw Error("expected a CRM link preview");
      setPreview(result);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setWorking(false);
    }
  }

  async function commit() {
    if (!organization || !preview) return;
    setWorking(true);
    setError("");
    try {
      await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.adminCrm.mutateExternalReference({
          browser_id: webapp_client.browser_id,
          organization,
          action,
          provider: "cocalc",
          object_kind: "site_license",
          external_id: overview.site_license.id,
          reason: current
            ? "Remove reviewed site-license customer link"
            : "Link site license to reviewed CRM customer",
          commit: true,
          expected_version: preview.expected_version,
          idempotency_key: preview.idempotency_key,
        });
      });
      setPreview(undefined);
      await onChanged();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setWorking(false);
    }
  }

  return (
    <div onClick={(event) => event.stopPropagation()}>
      <Space orientation="vertical" size={6} style={{ width: "100%" }}>
        <CustomerSelector
          disabled={!!current || working}
          onChange={setSelected}
          value={selected}
        />
        <Space wrap size={4}>
          {current ? (
            <Button
              href={joinUrlPath(
                appBasePath,
                "admin",
                "customers",
                encodeURIComponent(current),
              )}
              size="small"
              type="link"
            >
              Customer 360
            </Button>
          ) : null}
          <Button
            danger={!!current}
            disabled={!organization || (!current && selected === current)}
            loading={working}
            onClick={() => void prepare()}
            size="small"
          >
            {current ? "Unlink" : "Review link"}
          </Button>
        </Space>
        {error ? (
          <Alert
            closable
            onClose={() => setError("")}
            showIcon
            title={error}
            type="error"
          />
        ) : null}
      </Space>
      <Modal
        cancelButtonProps={{ disabled: working }}
        destroyOnHidden
        okButtonProps={{ loading: working }}
        okText={current ? "Unlink customer" : "Link customer"}
        onCancel={() => setPreview(undefined)}
        onOk={() => void commit()}
        open={!!preview}
        title={current ? "Review customer unlink" : "Review customer link"}
      >
        <Alert
          description="Nothing has changed yet. Confirming uses fresh authentication and records an immutable CRM audit event."
          showIcon
          title={
            current
              ? "Remove this license from its current Customer 360 record?"
              : "Associate this license with the selected Customer 360 record?"
          }
          type="info"
        />
      </Modal>
      <FreshAuthModal {...freshAuthModalProps} />
    </div>
  );
}

function SiteLicenseDashboard({
  accountId,
  overviews,
  loading,
  error,
  tiers,
  accountNames,
  isAdmin,
  reviewingRequestId,
  onEditPool,
  onAddPool,
  onArchivePool,
  onReview,
  onRevokeSeat,
  onAssignSeat,
  onUpdateLicense,
  onSetManager,
  onRemoveManager,
}: {
  accountId?: string;
  overviews: SiteLicenseOverview[];
  loading: boolean;
  error: string;
  tiers: MembershipTierLike[];
  accountNames: AccountNames;
  isAdmin: boolean;
  reviewingRequestId: string;
  onEditPool?: (pool: SiteLicenseOverview["pools"][number]) => void;
  onAddPool?: (
    site_license_id: string,
    pool: SiteLicensePoolConfig,
  ) => Promise<void>;
  onArchivePool?: (pool: SiteLicenseOverview["pools"][number]) => Promise<void>;
  onReview: (
    overview: SiteLicenseOverview,
    request: SiteLicensePoolRequest,
    action: "approve" | "reject",
  ) => Promise<void>;
  onRevokeSeat: (
    pool: SiteLicenseOverview["pools"][number],
    assignment: MembershipPackageAssignment,
  ) => Promise<void>;
  onAssignSeat: (
    pool: SiteLicenseOverview["pools"][number],
    target_account_ids: string[],
    grant_expires_at?: Date | string | null,
  ) => Promise<void>;
  onUpdateLicense?: (
    site_license_id: string,
    updates: {
      name?: string;
      organization_name?: string;
      allowed_domains?: string[];
      custom_terms_url?: string | null;
      custom_policy_url?: string | null;
      terms_version_label?: string | null;
      renewal_policy?: string | null;
      overage_policy?: string | null;
      starts_at?: Date | string | null;
      expires_at?: Date | string | null;
    },
  ) => Promise<void>;
  onSetManager: (
    site_license_id: string,
    target_account_id: string,
    role: SiteLicenseManagerRole,
  ) => Promise<void>;
  onRemoveManager: (
    site_license_id: string,
    target_account_id: string,
  ) => Promise<void>;
}) {
  const [revokingSeat, setRevokingSeat] = useState<string>("");
  const [archivingPoolId, setArchivingPoolId] = useState<string>("");
  const [editingLicense, setEditingLicense] =
    useState<SiteLicenseOverview | null>(null);
  const [addingPool, setAddingPool] = useState<{
    overview: SiteLicenseOverview;
    pool: SiteLicensePoolConfig;
  } | null>(null);
  const [addingPoolSubmitting, setAddingPoolSubmitting] = useState(false);
  const [addingPoolError, setAddingPoolError] = useState("");
  const [rosterPoolId, setRosterPoolId] = useState("");
  const [rosterSearch, setRosterSearch] = useState("");
  const [assigningSiteLicensePool, setAssigningSiteLicensePool] = useState<{
    overview: SiteLicenseOverview;
    pool: SiteLicenseOverview["pools"][number];
  } | null>(null);
  const siteLicenseTierOptions = useMemo(
    () => getSiteLicenseProvisioningTiers(tiers),
    [tiers],
  );
  const requests = overviews
    .flatMap((overview) =>
      overview.pending_requests.map((request) => ({
        overview,
        request,
        pool: overview.pools.find((pool) => pool.id === request.package_id),
      })),
    )
    .sort(
      (left, right) =>
        dateSortValue(left.request.requested_at) -
        dateSortValue(right.request.requested_at),
    );
  const selectedRoster = useMemo(() => {
    if (!rosterPoolId) return;
    for (const overview of overviews) {
      const pool = overview.pools.find((pool) => pool.id === rosterPoolId);
      if (pool != null) {
        return { overview, pool };
      }
    }
  }, [overviews, rosterPoolId]);
  if (loading) {
    return (
      <Card size="small">
        <Spin /> <Text type="secondary">Loading site-license dashboard...</Text>
      </Card>
    );
  }
  if (error) {
    return (
      <Alert
        type="warning"
        showIcon
        title="Could not load site-license dashboard"
        description={error}
      />
    );
  }
  if (overviews.length === 0) {
    return null;
  }
  return (
    <Space orientation="vertical" size="large" style={{ width: "100%" }}>
      {overviews.map((overview) => {
        const overviewAccountNames: AccountNames = {
          ...accountNames,
          ...(overview.account_details ?? {}),
        };
        const overviewRequests = requests.filter(
          ({ overview: requestOverview, request }) =>
            requestOverview.site_license.id === overview.site_license.id &&
            request.state === "pending",
        );
        const canEditManagers = isAdmin;
        const canManageLicense = canManageSiteLicenseOverview({
          isAdmin,
          overview,
        });
        const canReviewRequests = canReviewSiteLicenseRequests({
          accountId,
          isAdmin,
          overview,
        });
        const lifecycleInfo = getSiteLicenseLifecycleInfo(
          overview.site_license,
        );
        const lifecycleItems = [
          lifecycleInfo.starts,
          lifecycleInfo.expired ? undefined : lifecycleInfo.expires,
        ].filter((item): item is string => !!item);
        const domains = overview.site_license.allowed_domains ?? [];
        const hasDocuments =
          !!overview.site_license.terms_version_label ||
          !!overview.site_license.custom_terms_url ||
          !!overview.site_license.custom_policy_url;
        return (
          <Card
            key={overview.site_license.id}
            style={{
              border: `1px solid ${UI_COLORS.border}`,
              borderRadius: 18,
              boxShadow: `0 14px 32px ${UI_COLORS.shadow}`,
              overflow: "hidden",
            }}
            styles={{ body: { padding: 0 } }}
          >
            <div
              style={{
                background: `linear-gradient(135deg, ${COLORS.BLUE_DDD}, ${COLORS.BLUE_D})`,
                color: "white",
                padding: 22,
              }}
            >
              <Space
                wrap
                align="start"
                style={{ justifyContent: "space-between", width: "100%" }}
              >
                <Space
                  orientation="vertical"
                  size={8}
                  style={{ maxWidth: 720 }}
                >
                  <Title level={3} style={{ color: "white", margin: 0 }}>
                    {getSiteLicenseDisplayTitle(overview.site_license)}
                  </Title>
                  {lifecycleInfo.expired && lifecycleInfo.expires ? (
                    <Alert
                      type="error"
                      showIcon
                      title={lifecycleInfo.expires}
                      style={{ maxWidth: 520 }}
                    />
                  ) : lifecycleItems.length > 0 ? (
                    <Paragraph style={{ color: "white", marginBottom: 0 }}>
                      {lifecycleItems.join(" · ")}
                    </Paragraph>
                  ) : null}
                  <Space wrap>
                    <Text strong style={{ color: "white" }}>
                      Email domains eligible for all pools:
                    </Text>
                    {domains.length > 0 ? (
                      domains.map((domain) => <Tag key={domain}>{domain}</Tag>)
                    ) : (
                      <Text style={{ color: "white" }}>none configured</Text>
                    )}
                  </Space>
                  {hasDocuments ? (
                    <Space wrap>
                      <Text strong style={{ color: "white" }}>
                        Documents:
                      </Text>
                      {overview.site_license.terms_version_label ? (
                        <Tag>{overview.site_license.terms_version_label}</Tag>
                      ) : null}
                      {overview.site_license.custom_terms_url ? (
                        <a
                          href={overview.site_license.custom_terms_url}
                          target="_blank"
                          rel="noreferrer"
                          style={{
                            color: "white",
                            textDecoration: "underline",
                          }}
                        >
                          terms
                        </a>
                      ) : null}
                      {overview.site_license.custom_policy_url ? (
                        <a
                          href={overview.site_license.custom_policy_url}
                          target="_blank"
                          rel="noreferrer"
                          style={{
                            color: "white",
                            textDecoration: "underline",
                          }}
                        >
                          policy
                        </a>
                      ) : null}
                    </Space>
                  ) : null}
                </Space>
                <Space wrap>
                  {onUpdateLicense ? (
                    <Button ghost onClick={() => setEditingLicense(overview)}>
                      <Icon name="edit" /> Edit license
                    </Button>
                  ) : null}
                </Space>
              </Space>
            </div>

            <div style={{ background: UI_COLORS.warningBg, padding: 22 }}>
              <Space
                orientation="vertical"
                size="large"
                style={{ width: "100%" }}
              >
                {overviewRequests.length ? (
                  <Card
                    size="small"
                    title={
                      <Space>
                        <Icon name="bell" />
                        <span>Approval queue</span>
                        <Tag color="gold">{overviewRequests.length}</Tag>
                      </Space>
                    }
                  >
                    <Space
                      orientation="vertical"
                      size="small"
                      style={{ width: "100%" }}
                    >
                      {overviewRequests.map(({ request, pool }) => {
                        const accountDisplay = getRequestAccountDisplay({
                          names: overviewAccountNames,
                          request,
                        });
                        return (
                          <div
                            key={request.id}
                            style={{
                              alignItems: "flex-start",
                              background: UI_COLORS.surface,
                              border: `1px solid ${UI_COLORS.border}`,
                              borderRadius: 12,
                              display: "flex",
                              gap: 16,
                              justifyContent: "space-between",
                              padding: 12,
                            }}
                          >
                            <Space orientation="vertical" size={2}>
                              <Text>
                                <Text strong>{accountDisplay.name}</Text>
                                {accountDisplay.email ? (
                                  <Text type="secondary">
                                    {" "}
                                    ({accountDisplay.email})
                                  </Text>
                                ) : null}
                                {" requested "}
                                <Text strong>
                                  {pool?.pool_name ?? "site-license"}
                                </Text>
                                {" seat "}
                                <TimeAgo date={request.requested_at} />
                              </Text>
                              {request.requester_note ? (
                                <Text>{request.requester_note}</Text>
                              ) : null}
                            </Space>
                            {canReviewRequests ? (
                              <Space>
                                <Button
                                  type="primary"
                                  loading={reviewingRequestId === request.id}
                                  onClick={() =>
                                    void onReview(overview, request, "approve")
                                  }
                                >
                                  Approve
                                </Button>
                                <Button
                                  danger
                                  loading={reviewingRequestId === request.id}
                                  onClick={() =>
                                    void onReview(overview, request, "reject")
                                  }
                                >
                                  Reject
                                </Button>
                              </Space>
                            ) : null}
                          </div>
                        );
                      })}
                    </Space>
                  </Card>
                ) : null}

                <div>
                  {onAddPool ? (
                    <Space
                      style={{
                        justifyContent: "flex-end",
                        marginBottom: 12,
                        width: "100%",
                      }}
                    >
                      <Button
                        onClick={() =>
                          setAddingPool({
                            overview,
                            pool: makeDefaultSiteLicensePool({
                              tiers: siteLicenseTierOptions,
                              index: overview.pools.length,
                            }),
                          })
                        }
                      >
                        <Icon name="plus-circle" /> Add pool
                      </Button>
                    </Space>
                  ) : null}
                  <div
                    style={{
                      display: "grid",
                      gap: 14,
                      gridTemplateColumns:
                        "repeat(auto-fit, minmax(280px, 1fr))",
                    }}
                  >
                    {overview.pools.map((pool) => {
                      const activeSeats = getPoolActiveSeats(pool);
                      const description =
                        `${pool.pool_description ?? ""}`.trim();
                      const utilizationPercent =
                        getPoolUtilizationPercent(pool);
                      const canArchivePool =
                        onArchivePool != null &&
                        activeSeats === 0 &&
                        pool.pending_request_count === 0;
                      return (
                        <Card
                          size="small"
                          key={pool.id}
                          style={{
                            border: `1px solid ${UI_COLORS.border}`,
                            borderRadius: 14,
                          }}
                          styles={{ body: { padding: 14 } }}
                        >
                          <Space
                            orientation="vertical"
                            size="middle"
                            style={{ width: "100%" }}
                          >
                            <Space
                              wrap
                              align="start"
                              style={{
                                justifyContent: "space-between",
                                width: "100%",
                              }}
                            >
                              <Text strong style={{ fontSize: 16 }}>
                                {pool.pool_name}
                              </Text>
                              {pool.requires_approval ? (
                                <Tag color="gold">Approval required</Tag>
                              ) : (
                                <Tag color="green">Self claim</Tag>
                              )}
                            </Space>

                            <div>
                              <Space
                                wrap
                                style={{
                                  justifyContent: "space-between",
                                  marginBottom: 6,
                                  width: "100%",
                                }}
                              >
                                <Text type="secondary">
                                  {activeSeats} of {pool.seat_count} seats used
                                </Text>
                                <Text strong>{utilizationPercent}%</Text>
                              </Space>
                              <Progress
                                percent={utilizationPercent}
                                showInfo={false}
                                strokeColor={
                                  utilizationPercent >= 90
                                    ? UI_COLORS.warning
                                    : UI_COLORS.success
                                }
                              />
                            </div>
                            <Space wrap>
                              <Tooltip
                                title={
                                  activeSeats === 0
                                    ? "No active users"
                                    : undefined
                                }
                              >
                                <span>
                                  <Button
                                    size="small"
                                    disabled={activeSeats === 0}
                                    onClick={() => {
                                      setRosterPoolId(pool.id);
                                      setRosterSearch("");
                                    }}
                                  >
                                    <Icon name="users" /> Manage users
                                  </Button>
                                </span>
                              </Tooltip>
                              {canManageLicense ? (
                                <Tooltip
                                  title={
                                    activeSeats >= pool.seat_count
                                      ? "No available seats"
                                      : undefined
                                  }
                                >
                                  <span>
                                    <Button
                                      size="small"
                                      type="primary"
                                      ghost
                                      disabled={activeSeats >= pool.seat_count}
                                      onClick={() =>
                                        setAssigningSiteLicensePool({
                                          overview,
                                          pool,
                                        })
                                      }
                                    >
                                      <Icon name="plus-circle" /> Add users
                                    </Button>
                                  </span>
                                </Tooltip>
                              ) : null}
                            </Space>
                            {description ? (
                              <Text type="secondary">{description}</Text>
                            ) : null}

                            {onEditPool || canArchivePool ? (
                              <Space wrap>
                                {onEditPool ? (
                                  <Button
                                    size="small"
                                    onClick={() => onEditPool(pool)}
                                  >
                                    <Icon name="edit" /> Edit pool
                                  </Button>
                                ) : null}
                                {canArchivePool ? (
                                  <Popconfirm
                                    title={`Archive ${pool.pool_name}?`}
                                    description="This removes the pool from active site-license use. Audit history and past seat records will be preserved."
                                    okButtonProps={{
                                      danger: true,
                                      loading: archivingPoolId === pool.id,
                                    }}
                                    okText="Archive pool"
                                    cancelText="Cancel"
                                    onConfirm={async () => {
                                      setArchivingPoolId(pool.id);
                                      try {
                                        await onArchivePool?.(pool);
                                      } finally {
                                        setArchivingPoolId("");
                                      }
                                    }}
                                  >
                                    <Button
                                      danger
                                      size="small"
                                      loading={archivingPoolId === pool.id}
                                    >
                                      <Icon name="trash" /> Archive pool
                                    </Button>
                                  </Popconfirm>
                                ) : null}
                              </Space>
                            ) : null}
                          </Space>
                        </Card>
                      );
                    })}
                  </div>
                </div>

                <Card
                  size="small"
                  title={
                    <Space>
                      <Icon name="users" />
                      <span>Managers</span>
                    </Space>
                  }
                  style={{ borderRadius: 14 }}
                >
                  <SiteLicenseManagersEditor
                    accountNames={overviewAccountNames}
                    overview={overview}
                    canEdit={canEditManagers}
                    onSetManager={onSetManager}
                    onRemoveManager={onRemoveManager}
                  />
                </Card>

                {overview.recent_audit_events?.length ? (
                  <Card
                    size="small"
                    title={
                      <Space>
                        <Icon name="history" />
                        <span>Recent activity</span>
                      </Space>
                    }
                    style={{ borderRadius: 14 }}
                  >
                    <Space
                      orientation="vertical"
                      size={4}
                      style={{ width: "100%" }}
                    >
                      {overview.recent_audit_events.map((event) => (
                        <Text key={event.id} type="secondary">
                          {dateLabel(event.created)}:{" "}
                          {formatSiteLicenseAuditAction({ event, overview })}
                          {event.target_account_id ? (
                            <>
                              {" for "}
                              <Text strong>
                                {accountIdentityText(
                                  event.target_account_id,
                                  overviewAccountNames,
                                )}
                              </Text>
                            </>
                          ) : null}
                          {event.actor_account_id ? (
                            <>
                              {" by "}
                              <Text strong>
                                {accountIdentityText(
                                  event.actor_account_id,
                                  overviewAccountNames,
                                )}
                              </Text>
                            </>
                          ) : null}
                        </Text>
                      ))}
                    </Space>
                  </Card>
                ) : null}

                {isAdmin ? (
                  <Space wrap>
                    <Text type="secondary">
                      License id {overview.site_license.id}; seed bay{" "}
                      {overview.site_license.bay_id}
                    </Text>
                    {overview.site_license.owner_account_id ? (
                      <Text type="secondary">
                        owner account {overview.site_license.owner_account_id}
                      </Text>
                    ) : null}
                  </Space>
                ) : null}
              </Space>
            </div>
          </Card>
        );
      })}
      <PoolUsersDrawer
        accountNames={
          selectedRoster == null
            ? accountNames
            : {
                ...accountNames,
                ...(selectedRoster.overview.account_details ?? {}),
              }
        }
        canManageLicense={
          selectedRoster
            ? canManageSiteLicenseOverview({
                isAdmin,
                overview: selectedRoster.overview,
              })
            : false
        }
        onClose={() => setRosterPoolId("")}
        onRevokeSeat={onRevokeSeat}
        open={selectedRoster != null}
        pool={selectedRoster?.pool}
        revokingSeat={revokingSeat}
        search={rosterSearch}
        setRevokingSeat={setRevokingSeat}
        setSearch={setRosterSearch}
      />
      <AssignSiteLicensePoolSeatModal
        adminSearch={isAdmin}
        open={assigningSiteLicensePool != null}
        pool={assigningSiteLicensePool?.pool}
        siteLicenseId={assigningSiteLicensePool?.overview.site_license.id}
        onClose={() => setAssigningSiteLicensePool(null)}
        onAssigned={async (targetAccountIds, grantExpiresAt) => {
          const pool = assigningSiteLicensePool?.pool;
          if (pool == null) return;
          await onAssignSeat(pool, targetAccountIds, grantExpiresAt);
          setAssigningSiteLicensePool(null);
        }}
      />
      <EditSiteLicenseSettingsModal
        overview={editingLicense}
        onClose={() => setEditingLicense(null)}
        onSave={async (updates) => {
          if (!editingLicense || !onUpdateLicense) return;
          await onUpdateLicense(editingLicense.site_license.id, updates);
          setEditingLicense(null);
        }}
      />
      <ProvisionPoolEditModal
        open={addingPool != null}
        pool={addingPool?.pool}
        poolIndex={addingPool?.overview.pools.length ?? 0}
        siteLicenseTierOptions={siteLicenseTierOptions}
        onChange={(patch) =>
          setAddingPool((current) =>
            current == null
              ? null
              : { ...current, pool: { ...current.pool, ...patch } },
          )
        }
        onClose={() => {
          setAddingPool(null);
          setAddingPoolError("");
        }}
        mode="add"
        inheritedDomains={
          addingPool?.overview.site_license.allowed_domains ?? []
        }
        error={addingPoolError}
        submitting={addingPoolSubmitting}
        onSubmit={async () => {
          if (addingPool == null || onAddPool == null) return;
          setAddingPoolSubmitting(true);
          setAddingPoolError("");
          try {
            await onAddPool(
              addingPool.overview.site_license.id,
              addingPool.pool,
            );
            setAddingPool(null);
          } catch (err) {
            setAddingPoolError(`${err}`);
          } finally {
            setAddingPoolSubmitting(false);
          }
        }}
      />
    </Space>
  );
}

function SeatAssignmentsTable({
  accountNames,
  canManage,
  emptyText,
  onRevokeSeat,
  revokeConfirmationTitle,
  revokeDescription,
  revokingSeat,
  revokeKeyPrefix,
  scrollY,
  setRevokingSeat,
  shownAssignments,
  tableWidth = canManage ? 850 : 730,
}: {
  accountNames: AccountNames;
  canManage: boolean;
  emptyText: string;
  onRevokeSeat?: (assignment: MembershipPackageAssignment) => Promise<void>;
  revokeConfirmationTitle?: (assignment: MembershipPackageAssignment) => string;
  revokeDescription?: string;
  revokingSeat: string;
  revokeKeyPrefix: string;
  scrollY?: string | number;
  setRevokingSeat: (value: string) => void;
  shownAssignments: MembershipPackageAssignment[];
  tableWidth?: number;
}) {
  return (
    <Table<MembershipPackageAssignment>
      dataSource={shownAssignments}
      locale={{ emptyText }}
      pagination={false}
      rowKey={(assignment) => assignment.id}
      scroll={{ x: tableWidth, ...(scrollY == null ? {} : { y: scrollY }) }}
      size="small"
      tableLayout="fixed"
    >
      <Table.Column<MembershipPackageAssignment>
        title="User"
        width={220}
        render={(_, assignment) => {
          const name = getAccountDisplayName(assignment, accountNames);
          return (
            <Tooltip title={name}>
              <Text ellipsis style={{ display: "block", maxWidth: 200 }}>
                {name}
              </Text>
            </Tooltip>
          );
        }}
      />
      <Table.Column<MembershipPackageAssignment>
        title="Email"
        width={240}
        render={(_, assignment) => {
          const email = getAssignmentEmail(assignment, accountNames);
          if (!email) {
            return <Text type="secondary">-</Text>;
          }
          return (
            <Tooltip title={email}>
              <Text ellipsis style={{ display: "block", maxWidth: 220 }}>
                {email}
              </Text>
            </Tooltip>
          );
        }}
      />
      <Table.Column<MembershipPackageAssignment>
        title="Seat given on"
        width={140}
        render={(_, assignment) => formatSeatGivenOn(assignment.assigned_at)}
      />
      <Table.Column<MembershipPackageAssignment>
        title="Expires"
        width={150}
        sorter={(left, right) =>
          dateSortValue(getAssignmentExpiresAt(left)?.toDate()) -
          dateSortValue(getAssignmentExpiresAt(right)?.toDate())
        }
        render={(_, assignment) => {
          const expiresAt = getAssignmentExpiresAt(assignment);
          return expiresAt == null ? (
            <Text type="secondary">Never</Text>
          ) : (
            <Tooltip title={formatSeatExpiresAt(assignment)}>
              <span>
                <TimeAgo date={expiresAt.toDate()} />
              </span>
            </Tooltip>
          );
        }}
      />
      {canManage ? (
        <Table.Column<MembershipPackageAssignment>
          align="right"
          title=""
          width={90}
          render={(_, assignment) => {
            const key = `${revokeKeyPrefix}-${assignment.id}`;
            return (
              <Popconfirm
                title={revokeConfirmationTitle?.(assignment)}
                description={revokeDescription}
                okButtonProps={{
                  danger: true,
                  loading: revokingSeat === key,
                }}
                okText="Revoke seat"
                onConfirm={async () => {
                  if (!onRevokeSeat) return;
                  setRevokingSeat(key);
                  try {
                    await onRevokeSeat(assignment);
                  } finally {
                    setRevokingSeat("");
                  }
                }}
              >
                <Button danger size="small" loading={revokingSeat === key}>
                  Revoke
                </Button>
              </Popconfirm>
            );
          }}
        />
      ) : null}
    </Table>
  );
}

function AssignSiteLicensePoolSeatModal({
  adminSearch,
  open,
  pool,
  siteLicenseId,
  onClose,
  onAssigned,
}: {
  adminSearch: boolean;
  open: boolean;
  pool?: SiteLicenseOverview["pools"][number];
  siteLicenseId?: string;
  onClose: () => void;
  onAssigned: (
    target_account_ids: string[],
    grant_expires_at?: Date | string | null,
  ) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [lastSearchQuery, setLastSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<PackageUserSearchResult[]>([]);
  const [queryKind, setQueryKind] =
    useState<SiteLicensePoolAccountSearchResult["query_kind"]>("text");
  const [assignedMatchCount, setAssignedMatchCount] = useState(0);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [grantExpiresAt, setGrantExpiresAt] = useState<Dayjs | null>(null);
  const [assigning, setAssigning] = useState(false);
  const [error, setError] = useState("");
  const searchRunRef = useRef(0);
  const activeAccountIds = useMemo(
    () =>
      new Set(
        pool?.assignments
          .filter(isActiveAssignment)
          .map((assignment) => assignment.account_id)
          .filter((value): value is string => !!value) ?? [],
      ),
    [pool],
  );
  const allowedDomains = useMemo(
    () => normalizeDomainList(pool == null ? [] : getPackageDomains(pool)),
    [pool],
  );

  useEffect(() => {
    ++searchRunRef.current;
    if (!open) return;
    setQuery("");
    setLastSearchQuery("");
    setSearching(false);
    setResults([]);
    setQueryKind("text");
    setAssignedMatchCount(0);
    setSelectedAccountIds([]);
    setGrantExpiresAt(null);
    setAssigning(false);
    setError("");
  }, [open, pool?.id, siteLicenseId]);

  async function runSearch(searchQuery = query) {
    const trimmed = searchQuery.trim();
    const run = ++searchRunRef.current;
    if (!trimmed) {
      setLastSearchQuery("");
      setResults([]);
      setAssignedMatchCount(0);
      setSelectedAccountIds([]);
      return;
    }
    if (!siteLicenseId || !pool?.id) {
      setError("Site-license pool is not available.");
      return;
    }
    setSearching(true);
    setError("");
    try {
      const response = await searchSiteLicensePoolAccounts({
        site_license_id: siteLicenseId,
        package_id: pool.id,
        query: trimmed,
        limit: 20,
      });
      if (run !== searchRunRef.current) return;
      const rawResults = response.accounts ?? [];
      const next = rawResults
        .filter(
          (result): result is PackageUserSearchResult =>
            typeof result?.account_id === "string" &&
            result.account_id.length > 0 &&
            !activeAccountIds.has(result.account_id),
        )
        .slice(0, 20);
      setQueryKind(response.query_kind);
      setAssignedMatchCount(
        rawResults.filter((result) => activeAccountIds.has(result.account_id))
          .length,
      );
      setResults(next);
      setLastSearchQuery(trimmed);
      setSelectedAccountIds((selected) =>
        selected.filter((accountId) =>
          next.some((result) => result.account_id === accountId),
        ),
      );
    } catch (err) {
      if (run === searchRunRef.current) {
        setError(`${err}`);
        setResults([]);
        setSelectedAccountIds([]);
      }
    } finally {
      if (run === searchRunRef.current) {
        setSearching(false);
      }
    }
  }

  async function assign() {
    if (selectedAccountIds.length === 0) return;
    setAssigning(true);
    setError("");
    try {
      await onAssigned(
        selectedAccountIds,
        grantExpiresAt?.endOf("day").toISOString() ?? null,
      );
    } catch (err) {
      setError(`${err}`);
    } finally {
      setAssigning(false);
    }
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={assign}
      okText="Grant access"
      okButtonProps={{
        disabled: selectedAccountIds.length === 0,
        loading: assigning,
      }}
      destroyOnHidden
      title={pool ? `Add users to ${pool.pool_name}` : "Add users"}
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        <Paragraph type="secondary" style={{ marginBottom: 0 }}>
          Search for an existing CoCalc account and grant immediate access to
          this site-license pool. Leave the expiration blank to use the pool or
          site-license package expiration.
        </Paragraph>
        {error ? (
          <Alert
            type="error"
            title={error}
            closable
            onClose={() => setError("")}
          />
        ) : null}
        {adminSearch ? (
          <Text type="secondary">
            Search any existing CoCalc account by name, email, or account ID.
          </Text>
        ) : allowedDomains.length > 0 ? (
          <Space orientation="vertical" size="small">
            <Text type="secondary">
              Search includes your collaborators and accounts with a verified
              email in these domains:
            </Text>
            <Space wrap size={[4, 4]}>
              {allowedDomains.map((domain) => (
                <Tag key={domain}>{domain}</Tag>
              ))}
            </Space>
          </Space>
        ) : (
          <Alert
            type="warning"
            showIcon
            title="Search is limited"
            description="This pool has no allowed email domains. Search is limited to accounts that already collaborate with you."
          />
        )}
        <Input.Search
          placeholder="Name, email, or account ID"
          value={query}
          enterButton="Search"
          loading={searching}
          onChange={(e) => {
            setQuery(e.target.value);
            setLastSearchQuery("");
            setResults([]);
            setAssignedMatchCount(0);
            setSelectedAccountIds([]);
          }}
          onSearch={(value) => {
            setQuery(value);
            void runSearch(value);
          }}
        />
        {searching ? <Spin /> : null}
        {results.length > 0 ? (
          <Checkbox.Group
            value={selectedAccountIds}
            onChange={(values) =>
              setSelectedAccountIds(values.map((value) => `${value}`))
            }
            style={{ width: "100%" }}
          >
            <Space
              orientation="vertical"
              size="small"
              style={{ width: "100%" }}
            >
              {results.map((result) => (
                <Checkbox
                  key={result.account_id}
                  value={result.account_id}
                  style={{ width: "100%" }}
                >
                  {packageUserSearchLabel(result)}
                </Checkbox>
              ))}
            </Space>
          </Checkbox.Group>
        ) : null}
        {!searching && lastSearchQuery && results.length === 0 && !error ? (
          <SiteLicenseSearchEmptyAlert
            adminSearch={adminSearch}
            allowedDomains={allowedDomains}
            assignedMatchCount={assignedMatchCount}
            query={lastSearchQuery}
            queryKind={queryKind}
          />
        ) : null}
        <div>
          <Text strong>Access expires at</Text>
          <DatePicker
            value={grantExpiresAt}
            onChange={setGrantExpiresAt}
            style={{ display: "block", marginTop: 6, width: "100%" }}
            placeholder="Optional expiration date"
          />
        </div>
      </Space>
    </Modal>
  );
}

function SiteLicenseSearchEmptyAlert({
  adminSearch,
  allowedDomains,
  assignedMatchCount,
  query,
  queryKind,
}: {
  adminSearch: boolean;
  allowedDomains: string[];
  assignedMatchCount: number;
  query: string;
  queryKind: SiteLicensePoolAccountSearchResult["query_kind"];
}) {
  if (assignedMatchCount > 0) {
    return (
      <Alert
        type="info"
        showIcon
        title={
          assignedMatchCount === 1
            ? "Account already has access"
            : "Accounts already have access"
        }
        description="The matching accounts are already assigned to this pool."
      />
    );
  }
  if (adminSearch) {
    return <Alert type="info" showIcon title="No matching account found" />;
  }
  if (queryKind === "email") {
    const domain = query.trim().toLowerCase().split("@")[1] ?? "";
    if (!allowedDomains.includes(domain)) {
      return (
        <Alert
          type="info"
          showIcon
          title="No matching account found"
          description="This email is outside the pool's allowed domains. The account can only be found if it already collaborates with you."
        />
      );
    }
    return (
      <Alert
        type="info"
        showIcon
        title="No matching account found"
        description="No existing account uses this as its verified account email."
      />
    );
  }
  return (
    <Alert
      type="info"
      showIcon
      title="No matching account found"
      description="No matching collaborator or account in the allowed domains was found."
    />
  );
}

function PoolUsersDrawer({
  accountNames,
  canManageLicense,
  onClose,
  onRevokeSeat,
  open,
  pool,
  revokingSeat,
  search,
  setRevokingSeat,
  setSearch,
}: {
  accountNames: AccountNames;
  canManageLicense: boolean;
  onClose: () => void;
  onRevokeSeat: (
    pool: SiteLicenseOverview["pools"][number],
    assignment: MembershipPackageAssignment,
  ) => Promise<void>;
  open: boolean;
  pool?: SiteLicenseOverview["pools"][number];
  revokingSeat: string;
  search: string;
  setRevokingSeat: (value: string) => void;
  setSearch: (value: string) => void;
}) {
  const drawerTitleId = useId();
  const [drawerWidth, setDrawerWidth] = useState<number | undefined>(
    readSiteLicenseUsersDrawerWidth,
  );
  const activeAssignments = useMemo(
    () => pool?.assignments.filter(isActiveAssignment) ?? [],
    [pool],
  );
  const filteredAssignments = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return activeAssignments;
    return activeAssignments.filter((assignment) =>
      assignmentSearchText({ assignment, names: accountNames }).includes(
        needle,
      ),
    );
  }, [accountNames, activeAssignments, search]);
  const tableWidth = canManageLicense ? 850 : 730;
  const emptyText =
    activeAssignments.length === 0
      ? "No active users."
      : search.trim()
        ? "No users match this search."
        : "No active users.";

  useEffect(() => {
    const clampSavedWidth = () =>
      setDrawerWidth((width) =>
        width == null
          ? undefined
          : clampDrawerWidth(width, MIN_SITE_LICENSE_USERS_DRAWER_WIDTH),
      );
    window.addEventListener("resize", clampSavedWidth);
    return () => window.removeEventListener("resize", clampSavedWidth);
  }, []);

  return (
    <Drawer
      aria-labelledby={drawerTitleId}
      destroyOnHidden
      onClose={onClose}
      open={open}
      title={
        <Space id={drawerTitleId}>
          <Icon name="users" />
          <span>{pool ? `${pool.pool_name} users` : "Users"}</span>
        </Space>
      }
      size={drawerWidth ?? DEFAULT_SITE_LICENSE_USERS_DRAWER_WIDTH}
      resizable={{
        onResize: (value) => {
          const next = clampDrawerWidth(
            value,
            MIN_SITE_LICENSE_USERS_DRAWER_WIDTH,
          );
          setDrawerWidth(next);
          persistDrawerWidth(
            SITE_LICENSE_USERS_DRAWER_WIDTH_KEY,
            next,
            MIN_SITE_LICENSE_USERS_DRAWER_WIDTH,
          );
        },
      }}
      styles={{ body: { padding: 16 } }}
    >
      {pool ? (
        <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
          <Input.Search
            allowClear
            placeholder="Search by name or email"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <SeatAssignmentsTable
            accountNames={accountNames}
            canManage={canManageLicense}
            emptyText={emptyText}
            onRevokeSeat={(assignment) => onRevokeSeat(pool, assignment)}
            revokeConfirmationTitle={(assignment) =>
              revokeSeatConfirmationTitle({
                assignment,
                names: accountNames,
                pool,
              })
            }
            revokeDescription="This removes the active seat from this pool."
            revokingSeat={revokingSeat}
            revokeKeyPrefix={pool.id}
            scrollY="calc(100vh - 240px)"
            setRevokingSeat={setRevokingSeat}
            shownAssignments={filteredAssignments}
            tableWidth={tableWidth}
          />
        </Space>
      ) : null}
    </Drawer>
  );
}

function EditSiteLicenseSettingsModal({
  overview,
  onClose,
  onSave,
}: {
  overview: SiteLicenseOverview | null;
  onClose: () => void;
  onSave: (updates: Parameters<typeof updateSiteLicense>[0]) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [domains, setDomains] = useState<string[]>([]);
  const [termsUrl, setTermsUrl] = useState("");
  const [policyUrl, setPolicyUrl] = useState("");
  const [termsVersion, setTermsVersion] = useState("");
  const [renewalPolicy, setRenewalPolicy] = useState("");
  const [overagePolicy, setOveragePolicy] = useState("");
  const [startsAt, setStartsAt] = useState<Dayjs | null>(null);
  const [expiresAt, setExpiresAt] = useState<Dayjs | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!overview) return;
    const license = overview.site_license;
    setName(license.name);
    setOrganizationName(license.organization_name);
    setDomains(normalizeDomainList(license.allowed_domains));
    setTermsUrl(license.custom_terms_url ?? "");
    setPolicyUrl(license.custom_policy_url ?? "");
    setTermsVersion(license.terms_version_label ?? "");
    setRenewalPolicy(license.renewal_policy ?? "");
    setOveragePolicy(license.overage_policy ?? "");
    setStartsAt(license.starts_at ? dayjs(license.starts_at) : null);
    setExpiresAt(license.expires_at ? dayjs(license.expires_at) : null);
    setSubmitting(false);
    setError("");
  }, [overview]);

  async function save() {
    if (!overview) return;
    setSubmitting(true);
    setError("");
    try {
      const allowed_domains = normalizeDomainList(domains);
      await onSave({
        site_license_id: overview.site_license.id,
        name,
        organization_name: organizationName,
        allowed_domains,
        custom_terms_url: termsUrl || null,
        custom_policy_url: policyUrl || null,
        terms_version_label: termsVersion || null,
        renewal_policy: renewalPolicy || null,
        overage_policy: overagePolicy || null,
        starts_at: startsAt?.startOf("day").toDate() ?? null,
        expires_at: expiresAt?.endOf("day").toDate() ?? null,
      });
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={overview != null}
      onCancel={onClose}
      onOk={save}
      okButtonProps={{ loading: submitting }}
      okText="Save license"
      title="Edit site-license settings"
      destroyOnHidden
      width={760}
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <div
          style={{
            display: "grid",
            gap: 12,
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          }}
        >
          <CompactField label="License name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </CompactField>
          <CompactField label="Organization">
            <Input
              value={organizationName}
              onChange={(e) => setOrganizationName(e.target.value)}
            />
          </CompactField>
        </div>
        <CompactField label="Email domains eligible for all pools">
          <Select
            mode="tags"
            tokenSeparators={[",", " ", "\n", ";"]}
            value={domains}
            onChange={(values) => setDomains(normalizeDomainList(values))}
            style={{ width: "100%" }}
          />
        </CompactField>
        <AdditionalDomainsByPool
          pools={
            overview?.pools.map((pool) => ({
              name: pool.pool_name,
              domains: getPackageDomains(pool),
            })) ?? []
          }
        />
        <div
          style={{
            display: "grid",
            gap: 12,
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          }}
        >
          <CompactField label="Starts">
            <DatePicker
              value={startsAt}
              onChange={setStartsAt}
              style={{ width: "100%" }}
            />
          </CompactField>
          <CompactField label="Expires">
            <DatePicker
              value={expiresAt}
              onChange={setExpiresAt}
              style={{ width: "100%" }}
            />
          </CompactField>
        </div>
        <div
          style={{
            display: "grid",
            gap: 12,
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          }}
        >
          <CompactField label="Terms URL">
            <Input
              value={termsUrl}
              onChange={(e) => setTermsUrl(e.target.value)}
            />
          </CompactField>
          <CompactField label="Policy URL">
            <Input
              value={policyUrl}
              onChange={(e) => setPolicyUrl(e.target.value)}
            />
          </CompactField>
          <CompactField label="Terms version">
            <Input
              value={termsVersion}
              onChange={(e) => setTermsVersion(e.target.value)}
            />
          </CompactField>
          <CompactField label="Renewal policy">
            <Input
              value={renewalPolicy}
              onChange={(e) => setRenewalPolicy(e.target.value)}
            />
          </CompactField>
          <CompactField label="Overage policy">
            <Input
              value={overagePolicy}
              onChange={(e) => setOveragePolicy(e.target.value)}
            />
          </CompactField>
        </div>
      </Space>
    </Modal>
  );
}

function SiteLicenseManagersEditor({
  accountNames,
  overview,
  canEdit,
  onSetManager,
  onRemoveManager,
}: {
  accountNames: AccountNames;
  overview: SiteLicenseOverview;
  canEdit: boolean;
  onSetManager: (
    site_license_id: string,
    target_account_id: string,
    role: SiteLicenseManagerRole,
  ) => Promise<void>;
  onRemoveManager: (
    site_license_id: string,
    target_account_id: string,
  ) => Promise<void>;
}) {
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<PackageUserSearchResult[]>(
    [],
  );
  const searchRunRef = useRef(0);
  const [role, setRole] = useState<SiteLicenseManagerRole>("manager");
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");

  async function searchAccounts(query: string) {
    const trimmed = query.trim();
    const run = ++searchRunRef.current;
    if (!trimmed) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    setError("");
    try {
      const rawResults = await webapp_client.users_client.user_search({
        query: trimmed,
        limit: 20,
        admin: true,
      });
      if (run !== searchRunRef.current) return;
      const existingAccountIds = new Set(
        overview.managers.map((manager) => manager.account_id),
      );
      setSearchResults(
        (rawResults ?? [])
          .filter(
            (result): result is PackageUserSearchResult =>
              typeof result?.account_id === "string" &&
              result.account_id.length > 0 &&
              !existingAccountIds.has(result.account_id),
          )
          .slice(0, 20),
      );
    } catch (err) {
      if (run === searchRunRef.current) {
        setError(`${err}`);
        setSearchResults([]);
      }
    } finally {
      if (run === searchRunRef.current) {
        setSearching(false);
      }
    }
  }

  async function addOrUpdateManager() {
    const target = selectedAccountId.trim();
    if (!target) return;
    const ok = await updateManagerRole(target, role);
    if (!ok) {
      return;
    }
    setSelectedAccountId("");
    setSearchResults([]);
  }

  async function updateManagerRole(
    target: string,
    nextRole: SiteLicenseManagerRole,
  ) {
    setWorking(`set-${target}`);
    setError("");
    try {
      await onSetManager(overview.site_license.id, target, nextRole);
      return true;
    } catch (err) {
      setError(`${err}`);
      return false;
    } finally {
      setWorking("");
    }
  }

  async function removeManager(target: string) {
    setWorking(`remove-${target}`);
    setError("");
    try {
      await onRemoveManager(overview.site_license.id, target);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setWorking("");
    }
  }

  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {overview.managers.length ? (
        <Space orientation="vertical" size="small" style={{ width: "100%" }}>
          {overview.managers.map((manager) => {
            const identity = getAccountIdentity(
              manager.account_id,
              accountNames,
            );
            return (
              <div
                key={manager.id}
                style={{
                  alignItems: "center",
                  display: "flex",
                  gap: 10,
                  justifyContent: "space-between",
                }}
              >
                <Space align="center" wrap>
                  <Text>{identity.name}</Text>
                  {identity.secondary ? (
                    <Text type="secondary">({identity.secondary})</Text>
                  ) : null}
                  <Tag>{manager.role}</Tag>
                </Space>
                <Space>
                  {canEdit ? (
                    <>
                      <Select
                        size="small"
                        value={manager.role}
                        style={{ width: 110 }}
                        options={[
                          { label: "Manager", value: "manager" },
                          { label: "Viewer", value: "viewer" },
                        ]}
                        onChange={(nextRole) =>
                          void updateManagerRole(manager.account_id, nextRole)
                        }
                      />
                      <Popconfirm
                        title={`Remove ${identity.name} as a manager?`}
                        description="This removes their delegated site-license management access."
                        okText="Remove manager"
                        cancelText="Cancel"
                        okButtonProps={{
                          danger: true,
                          loading: working === `remove-${manager.account_id}`,
                        }}
                        onConfirm={() => void removeManager(manager.account_id)}
                      >
                        <Button
                          size="small"
                          danger
                          loading={working === `remove-${manager.account_id}`}
                        >
                          Remove
                        </Button>
                      </Popconfirm>
                    </>
                  ) : null}
                </Space>
              </div>
            );
          })}
        </Space>
      ) : (
        <Text type="secondary">No delegated managers listed.</Text>
      )}
      {canEdit ? (
        <>
          <Divider style={{ margin: "4px 0" }} />
          <Text type="secondary">
            Owner is the billing/responsible account. Managers are delegated
            operational users who can review requests; viewers can inspect only.
          </Text>
          <Space wrap>
            <Select
              aria-label="Search site-license delegates"
              showSearch
              filterOption={false}
              value={selectedAccountId || undefined}
              loading={searching}
              notFoundContent={searching ? <Spin size="small" /> : null}
              placeholder="Search by name, email, or account id"
              style={{ minWidth: 360 }}
              options={searchResults.map((user) => ({
                value: user.account_id,
                label: packageUserSearchLabel(user),
              }))}
              onSearch={(query) => void searchAccounts(query)}
              onChange={(value) => setSelectedAccountId(value)}
              onClear={() => {
                setSelectedAccountId("");
                setSearchResults([]);
              }}
              allowClear
            />
            <Select
              value={role}
              style={{ width: 130 }}
              options={[
                { label: "Manager", value: "manager" },
                { label: "Viewer", value: "viewer" },
              ]}
              onChange={setRole}
            />
            <Button
              type="primary"
              disabled={!selectedAccountId}
              loading={working === `set-${selectedAccountId.trim()}`}
              onClick={() => void addOrUpdateManager()}
            >
              Add delegate
            </Button>
          </Space>
        </>
      ) : null}
    </Space>
  );
}

function TeamLicenseSeatCard({
  line,
  tierLabel,
  description,
  accountNames,
  onAssignSeat,
  onRevokeSeat,
}: {
  line: Pick<
    TeamLicenseOverview["seat_lines"][number],
    "id" | "seat_count" | "package"
  >;
  tierLabel: string;
  description?: string;
  accountNames: AccountNames;
  onAssignSeat: (membershipPackage: MembershipPackageDetails) => void;
  onRevokeSeat: (
    membershipPackage: MembershipPackageDetails,
    assignment: MembershipPackageAssignment,
  ) => Promise<void>;
}) {
  const [revokingAccountId, setRevokingAccountId] = useState<string>("");
  const membershipPackage = line.package;
  const activeAssignments =
    membershipPackage?.assignments.filter(isActiveAssignment) ?? [];
  const assignedCount =
    membershipPackage?.active_assignment_count ?? activeAssignments.length;
  const availableCount =
    membershipPackage?.available_seat_count ??
    Math.max(0, line.seat_count - assignedCount);
  const canManageSeats = membershipPackage != null;

  return (
    <Card
      size="small"
      title={`${tierLabel} - ${assignedCount} of ${line.seat_count} seats assigned`}
    >
      <Space vertical size="middle" style={{ width: "100%" }}>
        {description ? <Text>{description}</Text> : null}
        <SeatAssignmentsTable
          accountNames={accountNames}
          canManage={canManageSeats}
          emptyText="No seats assigned yet."
          onRevokeSeat={async (assignment) => {
            if (!membershipPackage) return;
            await onRevokeSeat(membershipPackage, assignment);
          }}
          revokeConfirmationTitle={(assignment) =>
            `Revoke the ${tierLabel} seat for ${assignmentConfirmationName(
              assignment,
              accountNames,
            )}?`
          }
          revokeDescription="This removes the active seat from this team license."
          revokingSeat={revokingAccountId}
          revokeKeyPrefix={line.id}
          setRevokingSeat={setRevokingAccountId}
          shownAssignments={activeAssignments}
          tableWidth={canManageSeats ? 690 : 570}
        />
        <div>
          <Button
            onClick={() => membershipPackage && onAssignSeat(membershipPackage)}
            disabled={!membershipPackage || availableCount <= 0}
          >
            Assign seat
          </Button>
        </div>
      </Space>
    </Card>
  );
}

function teamLicenseSeatLineLabel(
  line: TeamLicenseOverview["seat_lines"][number],
  tiers: MembershipTierLike[],
): string {
  return (
    tiers.find((tier) => tier.id === line.membership_class)?.label ??
    capitalize(line.membership_class)
  );
}

function teamLicenseAnnualTotal(teamLicense: TeamLicenseOverview): number {
  return moneyRound2Up(
    teamLicense.seat_lines.reduce(
      (sum, line) =>
        sum.add(toDecimal(line.annual_price_per_seat).mul(line.seat_count)),
      toDecimal(0),
    ),
  ).toNumber();
}

function assignmentConfirmationName(
  assignment: MembershipPackageAssignment,
  names: AccountNames,
): string {
  const displayName = getAccountDisplayName(assignment, names);
  const secondary = getAccountSecondaryLabel(assignment, names);
  if (
    !secondary ||
    secondary === displayName ||
    secondary === "Reserved by email"
  ) {
    return displayName;
  }
  return `${displayName} (${secondary})`;
}

function ProvisionSiteLicenseModal({
  open,
  owner_account_id,
  tiers,
  onClose,
  onProvisioned,
}: {
  open: boolean;
  owner_account_id?: string;
  tiers: MembershipTierLike[];
  onClose: () => void;
  onProvisioned: () => Promise<void>;
}) {
  const provisionableTiers = useMemo(() => getTeamSeatTiers(tiers), [tiers]);
  const siteLicenseTierOptions = useMemo(
    () => getSiteLicenseProvisioningTiers(tiers),
    [tiers],
  );
  const [name, setName] = useState<string>("Campus site license");
  const [organizationName, setOrganizationName] =
    useState<string>("Example University");
  const [domains, setDomains] = useState<string[]>([]);
  const [domainSearch, setDomainSearch] = useState<string>("");
  const [customTermsUrl, setCustomTermsUrl] = useState<string>("");
  const [customPolicyUrl, setCustomPolicyUrl] = useState<string>("");
  const [termsVersionLabel, setTermsVersionLabel] = useState<string>("");
  const [renewalPolicy, setRenewalPolicy] = useState<string>("annual");
  const [overagePolicy, setOveragePolicy] = useState<string>("hard-cap");
  const [startsAt, setStartsAt] = useState<Dayjs | null>(null);
  const [expiresAt, setExpiresAt] = useState<Dayjs | null>(null);
  const [pools, setPools] = useState<SiteLicensePoolConfig[]>([]);
  const [editingPoolIndex, setEditingPoolIndex] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  useEffect(() => {
    if (!open) return;
    const usedTierIds = new Set<string>();
    const studentTier = findSiteLicenseTier({
      tiers: siteLicenseTierOptions,
      used: usedTierIds,
      preferredIds: ["student"],
      keywords: ["student"],
      fallbackIndex: 0,
    });
    if (studentTier) usedTierIds.add(studentTier.id);
    const instructorTier = findSiteLicenseTier({
      tiers: siteLicenseTierOptions,
      used: usedTierIds,
      preferredIds: ["instructor"],
      keywords: ["instructor", "teacher", "faculty", "pro"],
      fallbackIndex: 0,
    });
    if (instructorTier) usedTierIds.add(instructorTier.id);
    const researcherTier = findSiteLicenseTier({
      tiers: siteLicenseTierOptions,
      used: usedTierIds,
      preferredIds: ["researcher"],
      keywords: ["research"],
      fallbackIndex: 0,
    });
    setName("Campus site license");
    setOrganizationName("Example University");
    setDomains([]);
    setDomainSearch("");
    setCustomTermsUrl("");
    setCustomPolicyUrl("");
    setTermsVersionLabel("");
    setRenewalPolicy("annual");
    setOveragePolicy("hard-cap");
    setStartsAt(null);
    setExpiresAt(null);
    const defaultPools: SiteLicensePoolConfig[] = [];
    if (studentTier) {
      defaultPools.push({
        pool_name: "Student",
        pool_description: getTierSiteLicensePoolDescription(studentTier),
        membership_class: studentTier.id as MembershipClass,
        seat_count: 5000,
        requires_approval: false,
        verification_policy: "email-domain",
        exclusive_group: "teaching",
        affiliation_reverification_days: 180,
        affiliation_reverification_grace_days: 30,
      });
    }
    if (instructorTier) {
      defaultPools.push({
        pool_name: "Instructor",
        pool_description: getTierSiteLicensePoolDescription(instructorTier),
        membership_class: instructorTier.id as MembershipClass,
        seat_count: 200,
        requires_approval: true,
        verification_policy: "email-domain",
        exclusive_group: "teaching",
        affiliation_reverification_days: 365,
        affiliation_reverification_grace_days: 45,
      });
    }
    if (researcherTier) {
      defaultPools.push({
        pool_name: "Researcher",
        pool_description: getTierSiteLicensePoolDescription(researcherTier),
        membership_class: researcherTier.id as MembershipClass,
        seat_count: 500,
        requires_approval: true,
        verification_policy: "email-domain",
        exclusive_group: "research",
        affiliation_reverification_days: 365,
        affiliation_reverification_grace_days: 45,
      });
    }
    setPools(defaultPools);
    setEditingPoolIndex(null);
    setSubmitting(false);
    setError("");
  }, [open, siteLicenseTierOptions]);

  function updatePool(index: number, patch: Partial<SiteLicensePoolConfig>) {
    setPools((current) =>
      current.map((pool, i) => (i === index ? { ...pool, ...patch } : pool)),
    );
  }

  function addPool() {
    const newPoolIndex = pools.length;
    setPools((current) => [
      ...current,
      makeDefaultSiteLicensePool({
        tiers: provisionableTiers,
        index: current.length,
      }),
    ]);
    setEditingPoolIndex(newPoolIndex);
  }

  async function provision() {
    setSubmitting(true);
    setError("");
    try {
      const allowed_domains = normalizeDomainList([...domains, domainSearch]);
      const cleanName = name.trim();
      const cleanOrganizationName = organizationName.trim();
      if (!cleanName) {
        throw Error("Enter a site license name.");
      }
      if (!cleanOrganizationName) {
        throw Error("Enter an organization name.");
      }
      const cleanPools = pools.map((pool) => {
        const poolDomains = normalizeDomainList(pool.allowed_domains ?? []);
        return {
          ...pool,
          pool_name: `${pool.pool_name ?? ""}`.trim(),
          pool_description: `${pool.pool_description ?? ""}`.trim() || null,
          exclusive_group: `${pool.exclusive_group ?? ""}`.trim() || null,
          seat_count: Math.max(1, Math.trunc(Number(pool.seat_count) || 1)),
          allowed_domains: poolDomains,
          affiliation_reverification_days:
            pool.affiliation_reverification_days == null
              ? null
              : Math.max(
                  1,
                  Math.trunc(Number(pool.affiliation_reverification_days) || 1),
                ),
          affiliation_reverification_grace_days:
            pool.affiliation_reverification_grace_days == null
              ? null
              : Math.max(
                  1,
                  Math.trunc(
                    Number(pool.affiliation_reverification_grace_days) || 1,
                  ),
                ),
        };
      });
      if (cleanPools.length === 0) {
        throw Error("Add at least one pool.");
      }
      if (cleanPools.some((pool) => !pool.pool_name)) {
        throw Error("Every pool needs a name.");
      }
      await runFreshAuthAction(async () => {
        await adminProvisionSiteLicense({
          owner_account_id,
          name: cleanName,
          organization_name: cleanOrganizationName,
          allowed_domains,
          pools: cleanPools,
          custom_terms_url: customTermsUrl.trim() || null,
          custom_policy_url: customPolicyUrl.trim() || null,
          terms_version_label: termsVersionLabel.trim() || null,
          renewal_policy: renewalPolicy.trim() || null,
          overage_policy: overagePolicy.trim() || null,
          starts_at: startsAt?.startOf("day").toDate() ?? undefined,
          expires_at: expiresAt?.endOf("day").toDate() ?? undefined,
        });
        await onProvisioned();
      });
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  }
  const editingPool =
    editingPoolIndex == null ? undefined : pools[editingPoolIndex];

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={provision}
      okButtonProps={{ loading: submitting }}
      okText="Provision license"
      width={1000}
      destroyOnHidden
      styles={{ body: { maxHeight: "calc(100vh - 220px)", overflowY: "auto" } }}
      title={
        <>
          <Icon name="plus-circle" style={{ marginRight: 10 }} />
          Provision site license
        </>
      }
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        {error ? (
          <Alert
            type="error"
            title={error}
            closable
            onClose={() => setError("")}
          />
        ) : null}
        <Card
          style={{
            background: `linear-gradient(135deg, ${UI_COLORS.infoBg}, ${UI_COLORS.successBg})`,
            border: `1px solid ${UI_COLORS.border}`,
            borderRadius: 16,
          }}
          styles={{ body: { padding: 18 } }}
        >
          <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
            <Space orientation="vertical" size={2}>
              <Text strong style={{ fontSize: 16 }}>
                Create one customer-facing license with multiple seat pools
              </Text>
              <Paragraph style={{ marginBottom: 0 }}>
                This creates a real site license. The organization sees one
                license; CoCalc enforces the individual pools underneath it.
              </Paragraph>
            </Space>
            <Space wrap>
              <Tag color="blue">1. Identity</Tag>
              <Tag color="green">2. Domains</Tag>
              <Tag color="gold">3. Pools</Tag>
            </Space>
          </Space>
        </Card>

        <Card
          title="License identity"
          size="small"
          style={{ borderRadius: 14 }}
          styles={{ body: { padding: 14 } }}
        >
          <div
            style={{
              display: "grid",
              gap: 14,
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
            }}
          >
            <CompactField
              label="License name"
              help="Internal and manager-facing name."
            >
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Campus site license"
              />
            </CompactField>
            <CompactField
              label="Organization"
              help="The customer or institution name."
            >
              <Input
                value={organizationName}
                onChange={(event) => setOrganizationName(event.target.value)}
                placeholder="Example University"
              />
            </CompactField>
          </div>
        </Card>

        <Card
          title="Email domains eligible for all pools (optional)"
          size="small"
          style={{ borderRadius: 14 }}
        >
          <Text type="secondary">
            Users with verified emails at these domains can claim a self-serve
            seat or request an approval-required seat. Leave blank for licenses
            managed only through external claim links or manager assignment.
          </Text>
          <Select
            aria-label="Allowed email domains"
            mode="tags"
            tokenSeparators={[",", " ", ";", "\n"]}
            value={domains}
            searchValue={domainSearch}
            onSearch={setDomainSearch}
            onChange={(values) => {
              setDomains(normalizeDomainList(values));
              setDomainSearch("");
            }}
            onBlur={() => {
              const next = normalizeDomainList([...domains, domainSearch]);
              setDomains(next);
              setDomainSearch("");
            }}
            placeholder="example.edu, department.example.edu"
            style={{ width: "100%", marginTop: 10 }}
          />
          <Text type="secondary">
            Separate domains with commas, spaces, or new lines. Do not include
            full email addresses.
          </Text>
          <AdditionalDomainsByPool
            pools={pools.map((pool) => ({
              name: pool.pool_name,
              domains: pool.allowed_domains ?? [],
            }))}
          />
        </Card>

        <Collapse
          items={[
            {
              key: "contract",
              label: "Optional contract terms, dates, and policy links",
              children: (
                <Space
                  orientation="vertical"
                  size="middle"
                  style={{ width: "100%" }}
                >
                  <Alert
                    type="info"
                    showIcon
                    title="These fields are visible context, not a billing engine."
                    description="Use them to record negotiated policy links, renewal language, overage handling, and term dates for the site-license dashboard."
                  />
                  <Space wrap style={{ width: "100%" }}>
                    <div style={{ flex: "1 1 260px" }}>
                      <Text strong>Custom terms URL</Text>
                      <Input
                        placeholder="https://example.edu/cocalc-terms"
                        value={customTermsUrl}
                        onChange={(event) =>
                          setCustomTermsUrl(event.target.value)
                        }
                        style={{ marginTop: 6 }}
                      />
                    </div>
                    <div style={{ flex: "1 1 260px" }}>
                      <Text strong>Custom policy URL</Text>
                      <Input
                        placeholder="https://example.edu/acceptable-use"
                        value={customPolicyUrl}
                        onChange={(event) =>
                          setCustomPolicyUrl(event.target.value)
                        }
                        style={{ marginTop: 6 }}
                      />
                    </div>
                    <div style={{ flex: "1 1 190px" }}>
                      <Text strong>Terms version</Text>
                      <Input
                        placeholder="2026 pilot"
                        value={termsVersionLabel}
                        onChange={(event) =>
                          setTermsVersionLabel(event.target.value)
                        }
                        style={{ marginTop: 6 }}
                      />
                    </div>
                  </Space>
                  <Space wrap style={{ width: "100%" }}>
                    <div style={{ flex: "1 1 180px" }}>
                      <Text strong>Renewal policy</Text>
                      <Input
                        value={renewalPolicy}
                        onChange={(event) =>
                          setRenewalPolicy(event.target.value)
                        }
                        style={{ marginTop: 6 }}
                      />
                    </div>
                    <div style={{ flex: "1 1 180px" }}>
                      <Text strong>Overage policy</Text>
                      <Input
                        value={overagePolicy}
                        onChange={(event) =>
                          setOveragePolicy(event.target.value)
                        }
                        style={{ marginTop: 6 }}
                      />
                    </div>
                    <div style={{ flex: "1 1 180px" }}>
                      <Text strong>Starts at</Text>
                      <DatePicker
                        value={startsAt}
                        onChange={setStartsAt}
                        style={{ width: "100%", marginTop: 6 }}
                      />
                    </div>
                    <div style={{ flex: "1 1 180px" }}>
                      <Text strong>Expires at</Text>
                      <DatePicker
                        value={expiresAt}
                        onChange={setExpiresAt}
                        style={{ width: "100%", marginTop: 6 }}
                      />
                    </div>
                  </Space>
                </Space>
              ),
            },
          ]}
        />

        <Divider style={{ margin: "4px 0" }} />

        <Space
          wrap
          align="start"
          style={{ width: "100%", justifyContent: "space-between" }}
        >
          <Space orientation="vertical" size={2}>
            <Text strong style={{ fontSize: 16 }}>
              Seat pools
            </Text>
            <Text type="secondary">
              Start with the default academic pools. Expand advanced settings
              only when a deal needs different identity or reverification rules.
            </Text>
          </Space>
          <Button onClick={addPool}>Add pool</Button>
        </Space>
        <div
          style={{
            display: "grid",
            gap: 14,
            gridTemplateColumns:
              "repeat(auto-fit, minmax(min(100%, 285px), 300px))",
            justifyContent: "start",
          }}
        >
          {pools.map((pool, index) => {
            const theme = getProvisionPoolTheme(pool, index);
            return (
              <Card
                key={index}
                style={{
                  border: `1px solid ${UI_COLORS.border}`,
                  borderRadius: 18,
                  boxShadow: `0 10px 24px ${UI_COLORS.shadow}`,
                  maxWidth: 300,
                  overflow: "hidden",
                  width: "100%",
                }}
                styles={{ body: { padding: 0 } }}
              >
                <div
                  style={{
                    background: theme.background,
                    borderBottom: `1px solid ${UI_COLORS.border}`,
                    padding: 14,
                  }}
                >
                  <Space
                    align="start"
                    style={{
                      justifyContent: "space-between",
                      width: "100%",
                    }}
                  >
                    <Space align="start">
                      <div
                        style={{
                          alignItems: "center",
                          background: UI_COLORS.surface,
                          borderRadius: 14,
                          color: theme.accent,
                          display: "flex",
                          fontSize: 20,
                          height: 42,
                          justifyContent: "center",
                          width: 42,
                        }}
                      >
                        <Icon name={theme.icon} />
                      </div>
                      <Space orientation="vertical" size={2}>
                        <Text strong style={{ fontSize: 16 }}>
                          {pool.pool_name || `Pool ${index + 1}`}
                        </Text>
                        <Text type="secondary">{theme.description}</Text>
                      </Space>
                    </Space>
                    <Popconfirm
                      title={`Remove ${pool.pool_name || `Pool ${index + 1}`}?`}
                      description="This removes the draft pool from this site license before provisioning."
                      okText="Remove"
                      okButtonProps={{ danger: true }}
                      disabled={pools.length <= 1}
                      onConfirm={() =>
                        setPools((current) =>
                          current.filter((_pool, i) => i !== index),
                        )
                      }
                    >
                      <Button danger size="small" disabled={pools.length <= 1}>
                        Remove
                      </Button>
                    </Popconfirm>
                  </Space>
                  <Space wrap style={{ marginTop: 12 }}>
                    <Tag>{capitalize(pool.membership_class)}</Tag>
                    <Tag>{pool.seat_count} seats</Tag>
                    {pool.requires_approval ? (
                      <Tag color="gold">Approval required</Tag>
                    ) : (
                      <Tag color="green">Self-claim</Tag>
                    )}
                  </Space>
                </div>
                <div style={{ padding: 14 }}>
                  <Space
                    orientation="vertical"
                    size="middle"
                    style={{ width: "100%" }}
                  >
                    <div
                      style={{
                        background: UI_COLORS.inset,
                        border: `1px solid ${UI_COLORS.border}`,
                        borderRadius: 12,
                        padding: 10,
                      }}
                    >
                      <Space
                        wrap
                        style={{
                          justifyContent: "space-between",
                          width: "100%",
                        }}
                      >
                        <Space orientation="vertical" size={0}>
                          <Text strong>{pool.seat_count} seats</Text>
                          <Text type="secondary">
                            {pool.requires_approval
                              ? "Manager approval required"
                              : "Eligible users can self-claim"}
                          </Text>
                        </Space>
                        <Text type="secondary">
                          {pool.verification_policy}; group{" "}
                          {pool.exclusive_group || "none"}
                        </Text>
                      </Space>
                    </div>
                    <Button
                      block
                      onClick={() => setEditingPoolIndex(index)}
                      type="primary"
                    >
                      Edit pool
                    </Button>
                  </Space>
                </div>
              </Card>
            );
          })}
        </div>
        <ProvisionPoolEditModal
          open={editingPool != null}
          pool={editingPool}
          poolIndex={editingPoolIndex ?? 0}
          siteLicenseTierOptions={siteLicenseTierOptions}
          onChange={(patch) => {
            if (editingPoolIndex != null) {
              updatePool(editingPoolIndex, patch);
            }
          }}
          onClose={() => setEditingPoolIndex(null)}
          inheritedDomains={domains}
        />
        <FreshAuthModal {...freshAuthModalProps} />
      </Space>
    </Modal>
  );
}

function ProvisionPoolEditModal({
  open,
  pool,
  poolIndex,
  siteLicenseTierOptions,
  onChange,
  onClose,
  mode = "edit",
  activeSeatCount = 0,
  inheritedDomains = [],
  expiresAt,
  onExpiresAtChange,
  error,
  submitting,
  onSubmit,
}: {
  open: boolean;
  pool?: SiteLicensePoolConfig;
  poolIndex: number;
  siteLicenseTierOptions: MembershipTierLike[];
  onChange: (patch: Partial<SiteLicensePoolConfig>) => void;
  onClose: () => void;
  mode?: "edit" | "add" | "persisted";
  activeSeatCount?: number;
  inheritedDomains?: string[];
  expiresAt?: Dayjs | null;
  onExpiresAtChange?: (value: Dayjs | null) => void;
  error?: string;
  submitting?: boolean;
  onSubmit?: () => Promise<void>;
}) {
  const [domainSearch, setDomainSearch] = useState<string>("");
  useEffect(() => {
    if (open) {
      setDomainSearch("");
    }
  }, [open, pool?.pool_name]);
  if (pool == null) return null;
  const theme = getProvisionPoolTheme(pool, poolIndex);
  const selectedTier = siteLicenseTierOptions.find(
    (tier) => tier.id === pool.membership_class,
  );
  const isAdd = mode === "add";
  const isPersisted = mode === "persisted";
  const seatMin = Math.max(1, activeSeatCount);
  const setDomains = (values: string[]) => {
    const next = normalizeDomainList(values);
    onChange({ allowed_domains: next });
    setDomainSearch("");
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={onSubmit ?? onClose}
      okButtonProps={{ loading: submitting }}
      okText={isAdd ? "Add pool" : isPersisted ? "Save pool" : "Done"}
      width={760}
      destroyOnHidden
      title={
        <Space>
          <Icon name={theme.icon} style={{ color: theme.accent }} />
          <span>
            {isAdd ? "Add" : "Edit"} {pool.pool_name || `Pool ${poolIndex + 1}`}
          </span>
        </Space>
      }
    >
      <Space orientation="vertical" size="large" style={{ width: "100%" }}>
        {error ? <Alert type="error" showIcon title={error} /> : null}
        <Alert
          type="info"
          showIcon
          title={theme.description}
          description={
            isAdd
              ? "This creates a new seed/global site-license pool after fresh auth. Existing pools and assignments are unchanged."
              : isPersisted
                ? "Pool name, description, seats, access mode, domains, expiration, and reverification timing can be updated. Internal tier, verification policy, and exclusive group are read-only after creation."
                : "Changes are applied immediately to the provisioning draft. They are not saved until you provision the site license."
          }
        />
        <div
          style={{
            display: "grid",
            gap: 14,
            gridTemplateColumns: "minmax(220px, 1fr) minmax(180px, 0.8fr)",
          }}
        >
          <CompactField label="Pool name">
            <Input
              value={pool.pool_name}
              onChange={(event) => onChange({ pool_name: event.target.value })}
              style={{ width: "100%" }}
            />
          </CompactField>
          <CompactField
            label="Tier"
            help={
              isPersisted
                ? "Internal entitlement tier; create a new pool to change it."
                : undefined
            }
          >
            <Select
              disabled={isPersisted}
              value={pool.membership_class}
              onChange={(value) => {
                const nextTier = siteLicenseTierOptions.find(
                  (tier) => tier.id === value,
                );
                onChange({
                  membership_class: value as MembershipClass,
                  ...getPoolDescriptionPatchForTierChange({
                    currentPool: pool,
                    currentTier: selectedTier,
                    nextTier,
                  }),
                });
              }}
              options={siteLicenseTierOptions.map((tier) => ({
                label: tier.label ?? capitalize(tier.id),
                value: tier.id,
              }))}
              style={{ width: "100%" }}
            />
            {selectedTier != null ? (
              <div style={{ marginTop: 8 }}>
                <MembershipTierBenefits
                  compact
                  showBilling={false}
                  tier={selectedTier}
                />
              </div>
            ) : null}
          </CompactField>
        </div>
        <CompactField
          label="Description"
          help="Plain-language text shown to eligible users before they claim or request this pool."
        >
          <Input.TextArea
            rows={3}
            value={pool.pool_description ?? ""}
            onChange={(event) =>
              onChange({ pool_description: event.target.value })
            }
          />
        </CompactField>
        <CompactField
          label="Additional email domains for this pool"
          help="These domains are combined with the inherited license domains for future claims and requests. Existing claimed seats stay assigned unless they fail normal reverification."
        >
          <Select
            mode="tags"
            tokenSeparators={[",", " ", "\n", ";"]}
            value={pool.allowed_domains ?? []}
            onSearch={setDomainSearch}
            onChange={(values) => setDomains(values)}
            onBlur={() =>
              setDomains([...(pool.allowed_domains ?? []), domainSearch])
            }
            placeholder="example.edu, department.example.edu"
            style={{ width: "100%" }}
          />
        </CompactField>
        <CompactField label="Inherited license domains">
          <DomainTags domains={inheritedDomains} />
        </CompactField>
        <div
          style={{
            display: "grid",
            gap: 14,
            gridTemplateColumns: "minmax(150px, 0.55fr) minmax(260px, 1fr)",
          }}
        >
          <CompactField label="Seats">
            <InputNumber
              min={seatMin}
              precision={0}
              value={pool.seat_count}
              onChange={(value) =>
                onChange({ seat_count: Number(value ?? seatMin) })
              }
              style={{ width: "100%" }}
            />
            {isPersisted ? (
              <Text type="secondary">
                Must be at least the current active assignment count (
                {activeSeatCount}).
              </Text>
            ) : null}
          </CompactField>
          <CompactField
            label="Access mode"
            help={
              isPersisted
                ? "Changing this affects future claims and requests only."
                : pool.requires_approval
                  ? "Users submit a request and a site-license manager approves it."
                  : "Eligible users with a verified matching email can claim directly."
            }
          >
            <Radio.Group
              buttonStyle="solid"
              value={pool.requires_approval ? "yes" : "no"}
              onChange={(event) =>
                onChange({ requires_approval: event.target.value === "yes" })
              }
              style={{ display: "flex", width: "100%" }}
            >
              <Radio.Button style={{ flex: 1, textAlign: "center" }} value="no">
                Self-claim
              </Radio.Button>
              <Radio.Button
                style={{ flex: 1, textAlign: "center" }}
                value="yes"
              >
                Approval
              </Radio.Button>
            </Radio.Group>
          </CompactField>
        </div>
        {onExpiresAtChange ? (
          <CompactField
            label="Expires at"
            help="Changing this updates active membership grants for assigned or claimed seats."
          >
            <DatePicker
              allowClear
              value={expiresAt}
              onChange={onExpiresAtChange}
              style={{ width: "100%" }}
            />
          </CompactField>
        ) : null}
        <Divider style={{ margin: "0" }} />
        <Space orientation="vertical" size={2}>
          <Text strong>Advanced policy</Text>
          <Text type="secondary">
            {isPersisted
              ? "Verification and exclusive-group policy are fixed for existing pools. Reverification timing remains editable."
              : "Exclusive groups avoid double-counting seats. Pools in the same group replace each other; pools in different groups can coexist."}
          </Text>
        </Space>
        <div
          style={{
            display: "grid",
            gap: 14,
            gridTemplateColumns:
              "minmax(190px, 1fr) minmax(160px, 0.8fr) minmax(130px, 0.65fr) minmax(130px, 0.65fr)",
          }}
        >
          <CompactField
            label="Verification"
            help="Proof required for this pool."
          >
            <Select
              disabled={isPersisted}
              value={pool.verification_policy}
              onChange={(value) =>
                onChange({
                  verification_policy: value as SiteLicenseVerificationPolicy,
                })
              }
              options={SITE_LICENSE_VERIFICATION_OPTIONS}
              style={{ width: "100%" }}
            />
          </CompactField>
          <CompactField
            label="Exclusive group"
            help="Same group seats replace each other."
          >
            <Input
              disabled={isPersisted}
              value={`${pool.exclusive_group ?? ""}`}
              onChange={(event) =>
                onChange({ exclusive_group: event.target.value })
              }
              style={{ width: "100%" }}
            />
          </CompactField>
          <CompactField
            label="Reverify days"
            help="Eligibility refresh interval."
          >
            <InputNumber
              min={1}
              precision={0}
              value={pool.affiliation_reverification_days ?? undefined}
              onChange={(value) =>
                onChange({
                  affiliation_reverification_days:
                    value == null ? null : Number(value),
                })
              }
              style={{ width: "100%" }}
            />
          </CompactField>
          <CompactField label="Grace days" help="Before seat release.">
            <InputNumber
              min={1}
              precision={0}
              value={pool.affiliation_reverification_grace_days ?? undefined}
              onChange={(value) =>
                onChange({
                  affiliation_reverification_grace_days:
                    value == null ? null : Number(value),
                })
              }
              style={{ width: "100%" }}
            />
          </CompactField>
        </div>
      </Space>
    </Modal>
  );
}

function EditSiteLicenseModal({
  open,
  membershipPackage,
  inheritedDomains,
  tiers,
  onClose,
  onUpdated,
}: {
  open: boolean;
  membershipPackage: MembershipPackageDetails | null;
  inheritedDomains: string[];
  tiers: MembershipTierLike[];
  onClose: () => void;
  onUpdated: () => Promise<void>;
}) {
  const [pool, setPool] = useState<SiteLicensePoolConfig | undefined>();
  const [expiresAt, setExpiresAt] = useState<Dayjs | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const siteLicenseTierOptions = useMemo(() => {
    const options = getSiteLicenseProvisioningTiers(tiers);
    const membershipClass = membershipPackage?.membership_class;
    if (
      membershipClass == null ||
      options.some((tier) => tier.id === membershipClass)
    ) {
      return options;
    }
    return [
      {
        id: membershipClass,
        label: capitalize(membershipClass),
      },
      ...options,
    ];
  }, [membershipPackage?.membership_class, tiers]);

  useEffect(() => {
    if (!open || !membershipPackage) {
      setPool(undefined);
      return;
    }
    setPool(siteLicensePoolConfigFromPackage(membershipPackage));
    setExpiresAt(
      membershipPackage.expires_at ? dayjs(membershipPackage.expires_at) : null,
    );
    setSubmitting(false);
    setError("");
  }, [open, membershipPackage]);

  async function save() {
    if (!membershipPackage) return;
    setSubmitting(true);
    setError("");
    try {
      if (pool == null) return;
      const allowed_domains = normalizeDomainList(pool.allowed_domains ?? []);
      const siteLicenseId =
        `${membershipPackage.metadata?.site_license_id ?? ""}`.trim();
      await updateMembershipPackage({
        package_id: membershipPackage.id,
        owner_account_id: membershipPackage.owner_account_id,
        ...(siteLicenseId ? { site_license_id: siteLicenseId } : {}),
        pool_name: pool.pool_name.trim(),
        seat_count: pool.seat_count,
        pool_description: `${pool.pool_description ?? ""}`.trim() || null,
        requires_approval: pool.requires_approval === true,
        affiliation_reverification_days:
          pool.affiliation_reverification_days ?? null,
        affiliation_reverification_grace_days:
          pool.affiliation_reverification_grace_days ?? null,
        allowed_domains,
        expires_at: expiresAt?.endOf("day").toDate() ?? null,
      });
      await onUpdated();
    } catch (err) {
      setError(`${err}`);
    } finally {
      setSubmitting(false);
    }
  }

  const activeSeats = membershipPackage?.active_assignment_count ?? 0;
  return (
    <ProvisionPoolEditModal
      open={open}
      pool={pool}
      poolIndex={0}
      siteLicenseTierOptions={siteLicenseTierOptions}
      onChange={(patch) =>
        setPool((current) => (current ? { ...current, ...patch } : current))
      }
      onClose={onClose}
      mode="persisted"
      activeSeatCount={activeSeats}
      inheritedDomains={inheritedDomains}
      expiresAt={expiresAt}
      onExpiresAtChange={setExpiresAt}
      error={error}
      submitting={submitting}
      onSubmit={save}
    />
  );
}

function TeamPackagePurchaseModal({
  open,
  teamLicense,
  tiers,
  onClose,
  onPurchased,
}: {
  open: boolean;
  teamLicense: TeamLicenseOverview | null;
  tiers: MembershipTierLike[];
  onClose: () => void;
  onPurchased: () => Promise<void>;
}) {
  const purchaseableTiers = useMemo(() => getTeamSeatTiers(tiers), [tiers]);
  const [seatTargets, setSeatTargets] = useState<Record<string, number>>({});
  const [quote, setQuote] = useState<TeamLicenseQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState<boolean>(false);
  const [quoteError, setQuoteError] = useState<string>("");
  const [actionError, setActionError] = useState<string>("");
  const [disabled, setDisabled] = useState<boolean>(false);
  const [place, setPlace] = useState<
    "choose" | "review" | "processing" | "done"
  >("choose");
  const modalWasOpenRef = useRef(false);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const hasExistingLicense = teamLicense != null;

  const initialSeatCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const tier of purchaseableTiers) {
      counts[tier.id] =
        teamLicense?.seat_lines.find(
          (line) => line.membership_class === tier.id,
        )?.seat_count ?? 0;
    }
    return counts;
  }, [purchaseableTiers, teamLicense]);

  const assignedSeatCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const tier of purchaseableTiers) {
      counts[tier.id] =
        teamLicense?.seat_lines.find(
          (line) => line.membership_class === tier.id,
        )?.package?.active_assignment_count ?? 0;
    }
    return counts;
  }, [purchaseableTiers, teamLicense]);

  useEffect(() => {
    if (!open) {
      modalWasOpenRef.current = false;
      return;
    }
    if (modalWasOpenRef.current) return;
    modalWasOpenRef.current = true;
    setPlace("choose");
    setQuote(null);
    setQuoteError("");
    setActionError("");
    setDisabled(false);
    setSeatTargets(initialSeatCounts);
  }, [open, initialSeatCounts]);

  const hasSeatIncrease = useMemo(
    () =>
      purchaseableTiers.some((tier) => {
        const initial = initialSeatCounts[tier.id] ?? 0;
        const target = seatTargets[tier.id] ?? initial;
        return target > initial;
      }),
    [initialSeatCounts, purchaseableTiers, seatTargets],
  );

  const lineItems: LineItem[] = (quote?.line_items ?? []).map((item) => ({
    description: item.description,
    amount: moneyRound2Up(toDecimal(item.amount)).toNumber(),
  }));

  function setTargetSeatCount(tierId: string, value: number) {
    const initial = initialSeatCounts[tierId] ?? 0;
    const next = Number.isFinite(value)
      ? Math.max(initial, Math.floor(value))
      : initial;
    setSeatTargets((current) => ({
      ...current,
      [tierId]: next,
    }));
    setQuote(null);
    setQuoteError("");
    setActionError("");
  }

  async function loadQuotes() {
    if (!hasSeatIncrease) {
      setQuoteError("Increase at least one team seat count to continue.");
      return;
    }
    setQuoteLoading(true);
    setQuoteError("");
    setActionError("");
    try {
      setQuote(await getTeamLicenseQuote({ target_seats: seatTargets }));
      setPlace("review");
    } catch (err) {
      setQuoteError(`${err}`);
      setQuote(null);
    } finally {
      setQuoteLoading(false);
    }
  }

  async function completePurchase() {
    setActionError("");
    setDisabled(true);
    try {
      const completed = await runFreshAuthAction(async () => {
        await purchaseTeamLicenseChange({ target_seats: seatTargets });
        await onPurchased();
        setPlace("done");
      });
      if (!completed) {
        return;
      }
    } catch (err) {
      setActionError(`${err}`);
    } finally {
      setDisabled(false);
    }
  }

  async function refreshProcessing() {
    setActionError("");
    try {
      const deadline = Date.now() + TEAM_LICENSE_FINALIZATION_TIMEOUT_MS;
      while (Date.now() <= deadline) {
        try {
          await processPaymentIntents({ strict: true });
        } catch (err) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            throw err;
          }
          await delay(
            Math.min(
              retryDelayFromError(err, TEAM_LICENSE_FINALIZATION_POLL_MS),
              remainingMs,
            ),
          );
          continue;
        }
        const updated = await getTeamLicense();
        await onPurchased();
        if (
          teamLicenseMatchesTargets(updated, seatTargets, purchaseableTiers)
        ) {
          setPlace("done");
          return;
        }
        await delay(TEAM_LICENSE_FINALIZATION_POLL_MS);
      }
      setActionError(
        "Payment was submitted, but CoCalc could not confirm the team license update yet. Please check again shortly or contact support if the license does not update.",
      );
    } catch (err) {
      setActionError(`${err}`);
    }
  }

  function renderChooseStep() {
    return (
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        <Text>Choose annual team seats.</Text>
        {purchaseableTiers.length === 0 ? (
          <Alert
            showIcon
            type="info"
            title="No team-license tiers are currently available."
          />
        ) : (
          <Table
            columns={[
              {
                title: "Tier",
                render: (_, { tier }) => tier.label ?? capitalize(tier.id),
              },
              {
                title: "Seats",
                render: (_, { tier, initial, target }) => (
                  <InputNumber
                    min={initial}
                    precision={0}
                    style={{ width: 80 }}
                    value={target}
                    onChange={(value) =>
                      setTargetSeatCount(
                        tier.id,
                        typeof value === "number" ? value : initial,
                      )
                    }
                    onBlur={(event) =>
                      setTargetSeatCount(
                        tier.id,
                        Number(event.currentTarget.value),
                      )
                    }
                  />
                ),
              },
              {
                title: "Assigned",
                render: (_, { assigned }) => `${assigned} used`,
              },
            ]}
            dataSource={purchaseableTiers.map((tier) => ({
              tier,
              assigned: assignedSeatCounts[tier.id] ?? 0,
              initial: initialSeatCounts[tier.id] ?? 0,
              target: seatTargets[tier.id] ?? initialSeatCounts[tier.id] ?? 0,
            }))}
            pagination={false}
            rowKey={({ tier }) => tier.id}
            size="small"
          />
        )}
        <Space wrap>
          <Button
            href={joinUrlPath(appBasePath, "pricing")}
            rel="noreferrer"
            target="_blank"
          >
            Compare membership details <Icon name="external-link" />
          </Button>
          <Button
            disabled={!hasSeatIncrease || quoteLoading}
            loading={quoteLoading}
            onClick={loadQuotes}
            type="primary"
          >
            Continue
          </Button>
        </Space>
      </Space>
    );
  }

  function renderReviewStep() {
    return (
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        <Alert
          showIcon={false}
          type="info"
          title={`These seats will become available now and renew on ${formatTeamLicenseRenewalDate(
            quote?.current_period_end,
          )}.`}
        />
        <Button disabled={disabled} onClick={() => setPlace("choose")}>
          Change selection
        </Button>
        <StripePayment
          disabled={disabled}
          description={formatTeamLicenseCreditPurchaseDescription(
            TEAM_LICENSE_CHANGE,
          )}
          lineItems={lineItems}
          purpose={TEAM_LICENSE_CHANGE}
          title={null}
          metadata={{
            team_license_target_seats: JSON.stringify(seatTargets),
          }}
          onFinished={async (total) => {
            if (!total) {
              await completePurchase();
              return;
            }
            setPlace("processing");
            await refreshProcessing();
          }}
        />
      </Space>
    );
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={onClose}
      footer={null}
      width={820}
      destroyOnHidden
      title={
        <>
          <Icon name="shopping-cart" style={{ marginRight: 10 }} />
          {hasExistingLicense ? "Update team license" : "Set up team license"}
        </>
      }
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        {quoteError || actionError ? (
          <Alert
            type="error"
            title={quoteError || actionError}
            closable
            onClose={() => {
              setQuoteError("");
              setActionError("");
            }}
          />
        ) : null}
        {place === "choose" ? renderChooseStep() : null}
        {place === "review" ? renderReviewStep() : null}
        {place === "processing" ? (
          <>
            <Alert
              type="info"
              showIcon
              title="Payment submitted"
              description="CoCalc is updating your team license. This can take a few seconds."
            />
            <Button onClick={refreshProcessing}>
              <Icon name="refresh" /> Refresh status
            </Button>
          </>
        ) : null}
        {place === "done" ? (
          <Space orientation="vertical" style={{ width: "100%" }}>
            <Alert
              type="success"
              showIcon
              title="Team license updated"
              description="The seat counts have been updated. You can assign seats immediately."
            />
            <Button onClick={onClose}>Close</Button>
          </Space>
        ) : null}
        <FreshAuthModal {...freshAuthModalProps} />
      </Space>
    </Modal>
  );
}

function teamLicenseMatchesTargets(
  teamLicense: TeamLicenseOverview | null,
  targets: Record<string, number>,
  tiers: MembershipTierLike[],
): boolean {
  if (!teamLicense) return false;
  return tiers.every((tier) => {
    const target = targets[tier.id] ?? 0;
    const actual =
      teamLicense.seat_lines.find((line) => line.membership_class === tier.id)
        ?.seat_count ?? 0;
    return actual >= target;
  });
}

function formatTeamLicenseRenewalDate(value?: Date | string): string {
  return new Date(value ?? Date.now()).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function AssignMembershipSeatModal({
  open,
  membershipPackage,
  seatLabel,
  onClose,
  onAssigned,
}: {
  open: boolean;
  membershipPackage: MembershipPackageDetails | null;
  seatLabel?: string;
  onClose: () => void;
  onAssigned: () => Promise<void>;
}) {
  const [query, setQuery] = useState<string>("");
  const [searching, setSearching] = useState<boolean>(false);
  const [results, setResults] = useState<PackageUserSearchResult[]>([]);
  const [searchError, setSearchError] = useState<string>("");
  const [selectedTarget, setSelectedTarget] = useState<string>("");
  const [assigning, setAssigning] = useState<boolean>(false);
  const [mode, setMode] = useState<"one" | "list">("one");
  // Addresses assigned from the email list while this dialog is open. The
  // package snapshot is only refreshed on close, so later batches are planned
  // against the snapshot plus these.
  const [listAssigned, setListAssigned] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const assignedFromList = listAssigned.size > 0;
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const seatName =
    seatLabel ??
    (membershipPackage
      ? getPackageKindLabel(membershipPackage.kind).toLowerCase()
      : "membership");
  const activeAccountIds = useMemo(
    () =>
      new Set(
        membershipPackage?.assignments
          .filter(isActiveAssignment)
          .map((assignment) => assignment.account_id) ?? [],
      ),
    [membershipPackage],
  );
  const activeEmailAddresses = useMemo(
    () =>
      new Set(
        membershipPackage?.assignments
          .filter(isActiveAssignment)
          .map((assignment) => assignment.email_address?.toLowerCase())
          .filter((value): value is string => !!value) ?? [],
      ),
    [membershipPackage],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSearching(false);
    setResults([]);
    setSearchError("");
    setSelectedTarget("");
    setAssigning(false);
    setMode("one");
    setListAssigned(new Set());
  }, [open, membershipPackage?.id]);
  const listAlreadyAssigned = useMemo(
    () => new Set([...activeEmailAddresses, ...listAssigned]),
    [activeEmailAddresses, listAssigned],
  );

  async function assignEmails(emails: string[]): Promise<BulkSeatAssignResult> {
    const result: BulkSeatAssignResult = { assigned: [], failed: [] };
    if (!membershipPackage) return result;
    // A fresh-auth prompt re-runs the whole action, so remember what was
    // already attempted and never assign the same address twice.
    const attempted = new Set<string>();
    const completed = await runFreshAuthAction(async () => {
      for (const email of emails) {
        if (attempted.has(email)) continue;
        try {
          await assignMembershipPackageSeat({
            package_id: membershipPackage.id,
            target_email_address: email,
          });
          result.assigned.push(email);
        } catch (err) {
          if (isFreshAuthRequiredError(err)) throw err;
          result.failed.push({ email, error: `${err}` });
        }
        attempted.add(email);
      }
    });
    if (!completed) {
      for (const email of emails) {
        if (!attempted.has(email)) {
          result.failed.push({ email, error: "not attempted" });
        }
      }
    }
    if (result.assigned.length > 0) {
      setListAssigned(
        (current) =>
          new Set([
            ...current,
            ...result.assigned.map((email) => email.toLowerCase()),
          ]),
      );
    }
    return result;
  }

  function close() {
    if (assignedFromList) {
      void onAssigned();
    } else {
      onClose();
    }
  }

  async function runSearch() {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchError("Enter a name to search or an email address to reserve.");
      setResults([]);
      return;
    }
    setSearching(true);
    setSearchError("");
    try {
      const rawResults = await webapp_client.users_client.user_search({
        query: trimmed,
        limit: 20,
      });
      const next = (rawResults ?? [])
        .filter(
          (result): result is PackageUserSearchResult =>
            typeof result?.account_id === "string" &&
            result.account_id.length > 0 &&
            !activeAccountIds.has(result.account_id) &&
            !activeEmailAddresses.has(
              result.email_address?.toLowerCase() ?? "",
            ),
        )
        .slice(0, 20);
      setResults(next);
      if (next.length === 0) {
        const normalizedEmail = query.trim().toLowerCase();
        if (
          isValidEmailAddress(normalizedEmail) &&
          !activeEmailAddresses.has(normalizedEmail)
        ) {
          setSelectedTarget(`email:${normalizedEmail}`);
        } else {
          setSelectedTarget("");
        }
      } else if (
        !next.some(
          (result) => `account:${result.account_id}` === selectedTarget,
        )
      ) {
        setSelectedTarget(`account:${next[0].account_id}`);
      }
    } catch (err) {
      setSearchError(`${err}`);
      setResults([]);
    } finally {
      setSearching(false);
    }
  }

  async function assign() {
    if (!membershipPackage || !selectedTarget) return;
    setAssigning(true);
    setSearchError("");
    try {
      await runFreshAuthAction(async () => {
        if (selectedTarget.startsWith("account:")) {
          await assignMembershipPackageSeat({
            package_id: membershipPackage.id,
            target_account_id: selectedTarget.slice("account:".length),
          });
        } else if (selectedTarget.startsWith("email:")) {
          await assignMembershipPackageSeat({
            package_id: membershipPackage.id,
            target_email_address: selectedTarget.slice("email:".length),
          });
        }
        await onAssigned();
      });
    } catch (err) {
      setSearchError(`${err}`);
    } finally {
      setAssigning(false);
    }
  }

  return (
    <Modal
      open={open}
      onCancel={close}
      onOk={assign}
      okText="Assign seat"
      okButtonProps={{ disabled: !selectedTarget, loading: assigning }}
      {...(mode === "list"
        ? {
            footer: (
              <Button onClick={close}>
                {assignedFromList ? "Done" : "Close"}
              </Button>
            ),
          }
        : {})}
      destroyOnHidden
      title={
        mode === "list" ? `Assign ${seatName} seats` : `Assign ${seatName} seat`
      }
    >
      <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
        <Segmented
          aria-label="How to choose people"
          value={mode}
          onChange={(value) => setMode(value as "one" | "list")}
          options={[
            { label: "One person", value: "one" },
            { label: "Email list", value: "list" },
          ]}
        />
        {mode === "list" && membershipPackage ? (
          <BulkSeatEmailAssign
            seatName={seatName}
            availableSeats={Math.max(
              0,
              membershipPackage.available_seat_count - listAssigned.size,
            )}
            alreadyAssigned={listAlreadyAssigned}
            assignEmails={assignEmails}
          />
        ) : null}
        {mode === "one" ? (
          <>
            {membershipPackage ? (
              <Paragraph type="secondary" style={{ marginBottom: 0 }}>
                Search related existing accounts or enter an email address to
                reserve a {seatName} seat. Reserved email seats appear as
                claimable memberships once that user verifies the address on
                their account.
              </Paragraph>
            ) : null}
            {searchError ? (
              <Alert
                type="error"
                title={searchError}
                closable
                onClose={() => setSearchError("")}
              />
            ) : null}
            <Input.Search
              placeholder="Search by name or enter an email address"
              value={query}
              enterButton="Search"
              loading={searching}
              onChange={(e) => setQuery(e.target.value)}
              onSearch={() => {
                void runSearch();
              }}
            />
            {searching ? <Spin /> : null}
            {results.length > 0 ? (
              <Radio.Group
                value={selectedTarget}
                onChange={(e) => setSelectedTarget(e.target.value)}
                style={{ width: "100%" }}
              >
                <Space
                  orientation="vertical"
                  size="small"
                  style={{ width: "100%" }}
                >
                  {results.map((result) => {
                    const fullName = displayNameFromAccount(result);
                    return (
                      <Radio
                        key={result.account_id}
                        value={`account:${result.account_id}`}
                        style={{ width: "100%" }}
                      >
                        <Space orientation="vertical" size={0}>
                          <Text>{fullName || result.account_id}</Text>
                          <Text type="secondary">
                            {result.email_address || result.account_id}
                          </Text>
                        </Space>
                      </Radio>
                    );
                  })}
                </Space>
              </Radio.Group>
            ) : null}
            {!searching &&
            query.trim() &&
            results.length === 0 &&
            !searchError &&
            isValidEmailAddress(query.trim().toLowerCase()) &&
            !activeEmailAddresses.has(query.trim().toLowerCase()) ? (
              <Radio.Group
                value={selectedTarget}
                onChange={(e) => setSelectedTarget(e.target.value)}
                style={{ width: "100%" }}
              >
                <Radio value={`email:${query.trim().toLowerCase()}`}>
                  <Space orientation="vertical" size={0}>
                    <Text>{query.trim().toLowerCase()}</Text>
                    <Text type="secondary">
                      Reserve this seat by email until the user verifies it
                    </Text>
                  </Space>
                </Radio>
              </Radio.Group>
            ) : null}
            {!searching &&
            query.trim() &&
            results.length === 0 &&
            !searchError ? (
              <Alert
                type="info"
                showIcon
                title="No matching existing account found"
                description={
                  isValidEmailAddress(query.trim().toLowerCase())
                    ? "You can still reserve the seat by email above."
                    : "Search by name or enter an email address."
                }
              />
            ) : null}
          </>
        ) : null}
      </Space>
      <FreshAuthModal {...freshAuthModalProps} />
    </Modal>
  );
}

export default TeamPackageManager;
