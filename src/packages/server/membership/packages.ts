/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { notifyReservedSeatBestEffort } from "./reserved-seat-notice";
import dayjs from "dayjs";
import { assertProjectCollaboratorAccessAllowRemote } from "@cocalc/server/conat/project-remote-access";

import getPool, { type PoolClient } from "@cocalc/database/pool";
import {
  assertAccountNotRehoming,
  assertAccountWriteOnHomeBay,
  withAccountRehomeWriteFence,
} from "@cocalc/server/accounts/rehome-fence";
import { getVerifiedEmailAddressForAccount } from "@cocalc/server/accounts/verified-email-address";
import { getConfiguredBayId } from "@cocalc/server/bay-config";
import type {
  ClaimableMembershipPackage,
  MembershipClass,
  MembershipPackageAssignment,
  MembershipPackageDetails,
  MembershipPackageKind,
  MembershipPackageQuote,
  MembershipPackageRecord,
} from "@cocalc/conat/hub/api/purchases";
import type { CourseInfo } from "@cocalc/util/db-schema/projects";
import type { MembershipPackageProduct } from "@cocalc/util/membership-package-product";
import { membershipPackageCoversCourseProject } from "@cocalc/util/membership-package-product";
import { moneyRound2Up, toDecimal } from "@cocalc/util/money";
import {
  is_valid_email_address as isValidEmailAddress,
  isValidUUID,
  uuid,
} from "@cocalc/util/misc";
import { getClusterAccountById } from "@cocalc/server/inter-bay/accounts";
import {
  canonicalizeInstitutionalClaimEmail,
  getMembershipClaimIdentity,
  reserveMembershipClaimIdentity,
  revokeMembershipClaimIdentity,
} from "./claim-directory";
import { createMembershipGrant, revokeMembershipGrantById } from "./grants";
import { assertMembershipRecipientNotDeleting } from "./recipient-deletion";
import { setProjectUsageAccountId } from "./project-usage";
import {
  queueMembershipClaimIdentitySyncEffect,
  queueMembershipGrantSyncEffect,
  queueMembershipProjectUsageSyncEffect,
} from "./side-effects";
import { recordMembershipPackageAssignmentMonth } from "./package-assignment-analytics";
import {
  getMembershipPrice,
  getSeedMembershipTierById,
  type MembershipTierRecord,
} from "./tiers";
import {
  resolveProjectBayAcrossCluster,
  resolveProjectBayDirect,
} from "@cocalc/server/inter-bay/directory";
import {
  getConfiguredClusterBayIdsForStaticEnumerationOnly,
  getConfiguredClusterSeedBayId,
} from "@cocalc/server/cluster-config";
import { createInterBayAccountLocalClient } from "@cocalc/conat/inter-bay/api";
import { getInterBayFabricClient } from "@cocalc/server/inter-bay/fabric";
import { getInterBayBridge } from "@cocalc/server/inter-bay/bridge";

type Queryable = PoolClient | ReturnType<typeof getPool>;
type ClaimableMembershipPackageWithBay = ClaimableMembershipPackage & {
  owner_bay_id: string;
};
export type SiteLicenseAccountSeatChange = {
  package_id: string;
  assignment_id: string;
};
export type SiteLicenseCanceledPoolRequest = {
  id: string;
  package_id: string;
};
type InstitutionalClaimDescriptor = {
  scope_key: string;
  scope_kind: string;
  canonical_identity: string;
  matched_email_address: string;
  claimed_domain: string;
};
type CourseSeatProjectValidation = {
  course_project_id: string;
  email_address?: string;
};

export interface TrustedCourseProjectQuoteContext {
  project_id: string;
  owning_bay_id: string;
  ownership_epoch: number;
  course_path?: string;
  course_title?: string;
}

interface RawMembershipPackageRecord {
  id: string;
  owner_account_id: string;
  kind: string;
  membership_class: MembershipClass;
  seat_count: number;
  purchase_id?: number | null;
  starts_at?: Date | string | null;
  expires_at?: Date | string | null;
  metadata?: Record<string, unknown> | null;
  created?: Date | string;
  updated?: Date | string;
}

interface RawMembershipPackageAssignment {
  id: string;
  package_id: string;
  account_id?: string | null;
  email_address?: string | null;
  account_email_address?: string | null;
  assigned_by_account_id?: string | null;
  assigned_at?: Date | string;
  revoked_at?: Date | string | null;
  metadata?: Record<string, unknown> | null;
  grant_id?: string | null;
  grant_source?: string | null;
  grant_expires_at?: Date | string | null;
  grant_purchase_id?: number | null;
}

interface RawSiteLicensePoolRequestSummary {
  id: string;
  state: string;
}

interface RawSiteLicenseTerms {
  id?: string | null;
  name?: string | null;
  organization_name?: string | null;
  owner_account_id?: string | null;
  allowed_domains?: string[] | null;
  custom_terms_url?: string | null;
  custom_policy_url?: string | null;
  terms_version_label?: string | null;
}

export type SiteLicensePoolDomainPolicy = {
  site_license_id?: string;
  license_domains: string[];
  pool_domains: string[];
  effective_domains: string[];
};

export type SiteLicensePoolEmailEligibility = SiteLicensePoolDomainPolicy & {
  matched_email_address?: string;
  action: "claim" | "request" | "ineligible";
};

const MEMBERSHIP_PACKAGE_KINDS = new Set<MembershipPackageKind>([
  "course",
  "team",
  "site",
]);

function getQueryClient(client?: PoolClient): Queryable {
  return client ?? getPool();
}

function getSeedBayId(): string {
  return getConfiguredClusterSeedBayId();
}

function isSeedBay(): boolean {
  return getConfiguredBayId() === getSeedBayId();
}

function isSeedAuthoritativeSitePackage(
  pkg: Pick<MembershipPackageRecord, "kind" | "metadata">,
): boolean {
  return pkg.kind === "site" && getSiteLicenseId(pkg.metadata) != null;
}

async function assertAccountPackageWriteAllowed({
  account_id,
  action,
  client,
}: {
  account_id: string;
  action: string;
  client: PoolClient;
}): Promise<void> {
  await assertAccountNotRehoming({
    db: client,
    account_id,
    action,
  });
  await assertAccountWriteOnHomeBay({
    db: client,
    account_id,
    action,
  });
}

function normalizePackageKind(kind?: string): MembershipPackageKind {
  if (!kind || !MEMBERSHIP_PACKAGE_KINDS.has(kind as MembershipPackageKind)) {
    throw Error(`unsupported membership package kind '${kind}'`);
  }
  return kind as MembershipPackageKind;
}

function isMembershipTierVisibleForPackageKind({
  kind,
  tier,
}: {
  kind: MembershipPackageKind;
  tier: MembershipTierRecord;
}): boolean {
  switch (kind) {
    case "course":
      return tier.course_store_visible === true;
    case "team":
      return tier.team_visible === true;
    case "site":
      return false;
  }
}

async function getPurchasableMembershipTierForPackageKind({
  kind,
  membership_class,
  client,
  allow_course_tier_for_team = false,
  allow_instructor_tier_for_team = false,
}: {
  kind: MembershipPackageKind;
  membership_class: MembershipClass;
  client?: PoolClient;
  allow_course_tier_for_team?: boolean;
  allow_instructor_tier_for_team?: boolean;
}): Promise<MembershipTierRecord> {
  if (kind === "site") {
    throw Error(
      "site membership packages must be managed through site licenses",
    );
  }
  const tier = await getSeedMembershipTierById({
    id: membership_class,
    client,
  });
  if (
    !tier ||
    tier.disabled ||
    (!isMembershipTierVisibleForPackageKind({ kind, tier }) &&
      !(
        allow_course_tier_for_team &&
        kind === "team" &&
        tier.course_store_visible === true
      ) &&
      !(
        allow_instructor_tier_for_team &&
        kind === "team" &&
        tier.id === "instructor"
      ))
  ) {
    throw Error(
      `membership tier "${membership_class}" is not available for ${kind} packages`,
    );
  }
  return tier;
}

function normalizeStoredPackageKind(kind?: string): MembershipPackageKind {
  // "domain" was an older name for the same product. Keep existing rows
  // readable, but do not expose or create a separate package kind.
  if (kind === "domain") {
    return "site";
  }
  return normalizePackageKind(kind);
}

function normalizeSeatCount(seat_count: number): number {
  if (!Number.isInteger(seat_count) || seat_count <= 0) {
    throw Error("seat_count must be a positive integer");
  }
  return seat_count;
}

function normalizeMetadata(
  metadata?: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (metadata == null) return null;
  return { ...metadata };
}

function getCourseAssignmentContext(
  metadata?: Record<string, unknown> | null,
): ClaimableMembershipPackage["course_assignment_context"] | undefined {
  const course_project_id = `${metadata?.course_project_id ?? ""}`.trim();
  const project_id = `${metadata?.project_id ?? ""}`.trim();
  const student_id = `${metadata?.student_id ?? ""}`.trim();
  if (
    !isValidUUID(course_project_id) ||
    !isValidUUID(project_id) ||
    !isValidUUID(student_id)
  ) {
    return;
  }
  return { course_project_id, project_id, student_id };
}

function normalizeEmailAddress(
  email_address?: string | null,
): string | undefined {
  const value = `${email_address ?? ""}`.trim().toLowerCase();
  if (!value) return;
  if (!isValidEmailAddress(value)) {
    throw Error("invalid email address");
  }
  return value;
}

function asDate(value?: Date | string | null): Date | undefined {
  if (value == null) return;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) {
    throw Error(`invalid date '${value}'`);
  }
  return date;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
}

function normalizePackageRecord(
  row: RawMembershipPackageRecord | undefined,
): MembershipPackageRecord | undefined {
  if (!row) return;
  return {
    ...row,
    kind: normalizeStoredPackageKind(row.kind),
    seat_count: Number(row.seat_count),
    starts_at: asDate(row.starts_at),
    expires_at: asDate(row.expires_at),
    metadata: normalizeMetadata(row.metadata),
    created: asDate(row.created),
    updated: asDate(row.updated),
  };
}

function assertMembershipPackageCanExpand(pkg: MembershipPackageRecord): void {
  if (pkg.expires_at != null && pkg.expires_at.valueOf() <= Date.now()) {
    throw Error("cannot add seats to an expired membership package");
  }
}

function normalizeAssignmentRecord(
  row: RawMembershipPackageAssignment,
): MembershipPackageAssignment {
  const metadata = normalizeMetadata(row.metadata);
  const metadataGrantId = `${metadata?.grant_id ?? ""}`.trim() || undefined;
  const metadataGrantSource =
    `${metadata?.grant_source ?? ""}`.trim() || undefined;
  const metadataGrantPurchaseId = toNumber(metadata?.grant_purchase_id);
  return {
    ...row,
    account_id: row.account_id ?? undefined,
    email_address: row.email_address ?? undefined,
    account_email_address: row.account_email_address ?? undefined,
    assigned_at: asDate(row.assigned_at),
    revoked_at: asDate(row.revoked_at),
    metadata,
    grant_id: row.grant_id ?? metadataGrantId,
    grant_source: row.grant_source ?? metadataGrantSource,
    grant_expires_at: asDate(row.grant_expires_at),
    grant_purchase_id: row.grant_purchase_id ?? metadataGrantPurchaseId,
  };
}

function grantSourceForKind(kind: MembershipPackageKind): string {
  switch (kind) {
    case "course":
      return "course-seat";
    case "team":
      return "team-seat";
    case "site":
      return "site-license";
  }
}

const SITE_LICENSE_GRANT_OVERRIDE_SOURCES = new Set([
  "site-license-external-claim",
  "site-license-manual-assignment",
]);

function grantSourceForAssignment(
  pkg: MembershipPackageRecord,
  metadata?: Record<string, unknown> | null,
): string {
  if (
    pkg.kind === "course" &&
    metadata?.grant_source === "student-course-purchase"
  ) {
    return "student-course-purchase";
  }
  if (
    pkg.kind === "site" &&
    metadata?.grant_source === "site-license-external-claim"
  ) {
    return "site-license-external-claim";
  }
  if (
    pkg.kind === "site" &&
    metadata?.grant_source === "site-license-manual-assignment"
  ) {
    return "site-license-manual-assignment";
  }
  return grantSourceForKind(pkg.kind);
}

function siteLicenseGrantOverride<T extends string | Date | null>({
  pkg,
  metadata,
  key,
  fallback,
}: {
  pkg: MembershipPackageRecord;
  metadata?: Record<string, unknown> | null;
  key: string;
  fallback: T;
}): T {
  if (
    pkg.kind !== "site" ||
    !SITE_LICENSE_GRANT_OVERRIDE_SOURCES.has(`${metadata?.grant_source ?? ""}`)
  ) {
    return fallback;
  }
  const sourceMetadata = metadata ?? {};
  const value = sourceMetadata[key];
  if (value == null || value === "") {
    return fallback;
  }
  if (fallback instanceof Date || key.endsWith("_at")) {
    return asDate(value as string) as T;
  }
  return `${value}` as T;
}

// What a pool's update gives an existing seat. A seat that was given its own
// tier or end date keeps them, but never outlasts its pool: ending or
// shortening a pool ends every seat in it.
function updatedGrantTerms(
  pkg: MembershipPackageRecord,
  metadata?: Record<string, unknown> | null,
): { membership_class: MembershipClass; expires_at: Date | null } {
  const poolExpiresAt = pkg.expires_at ?? null;
  const ownExpiresAt = siteLicenseGrantOverride({
    pkg,
    metadata,
    key: "grant_expires_at",
    fallback: poolExpiresAt,
  });
  return {
    membership_class: siteLicenseGrantOverride({
      pkg,
      metadata,
      key: "grant_membership_class",
      fallback: pkg.membership_class,
    }),
    expires_at:
      ownExpiresAt != null &&
      (poolExpiresAt == null || ownExpiresAt < poolExpiresAt)
        ? ownExpiresAt
        : poolExpiresAt,
  };
}

function getPackageDomains(
  metadata?: Record<string, unknown> | null,
): string[] {
  const candidates = [
    metadata?.allowed_domains,
    metadata?.domains,
    metadata?.email_domains,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate
        .map((value) => `${value ?? ""}`.trim().toLowerCase())
        .filter((value) => value.length > 0);
    }
  }
  return [];
}

function normalizeSitePackageDomain(domain: string): string {
  const value = `${domain ?? ""}`.trim().toLowerCase().replace(/^@+/, "");
  if (
    !value ||
    value.includes("@") ||
    value.includes("/") ||
    value.includes(":") ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      value,
    )
  ) {
    throw Error(`invalid allowed domain '${domain}'`);
  }
  return value;
}

function normalizeSitePackageDomains(allowed_domains?: string[]): string[] {
  return Array.from(
    new Set((allowed_domains ?? []).map(normalizeSitePackageDomain)),
  ).sort();
}

export function getEffectiveSiteLicensePoolDomains({
  license_domains,
  pool_domains,
}: {
  license_domains?: string[] | null;
  pool_domains?: string[] | null;
}): string[] {
  return normalizeSitePackageDomains([
    ...(license_domains ?? []),
    ...(pool_domains ?? []),
  ]);
}

export function getSiteLicensePoolDomains(
  metadata?: Record<string, unknown> | null,
): string[] {
  return normalizeSitePackageDomains(getPackageDomains(metadata));
}

function sitePackageDomainsOverlap(left: string, right: string): boolean {
  return (
    left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`)
  );
}

function findSitePackageDomainOverlap({
  candidate_domains,
  existing_domains,
}: {
  candidate_domains: string[];
  existing_domains: string[];
}): { candidate_domain: string; existing_domain: string } | undefined {
  for (const candidate_domain of candidate_domains) {
    for (const existing_domain of existing_domains) {
      if (sitePackageDomainsOverlap(candidate_domain, existing_domain)) {
        return { candidate_domain, existing_domain };
      }
    }
  }
}

function formatSitePackageDomainConflictTarget(
  pkg: MembershipPackageRecord,
): string {
  const poolName = `${pkg.metadata?.pool_name ?? ""}`.trim();
  const siteLicenseId = getSiteLicenseId(pkg.metadata);
  if (poolName && siteLicenseId) {
    return `${poolName} (${siteLicenseId})`;
  }
  if (siteLicenseId) {
    return siteLicenseId;
  }
  return pkg.id;
}

export async function assertNoActiveSiteLicenseDomainOverlap({
  allowed_domains,
  site_license_id,
  exclude_package_id,
  starts_at,
  expires_at,
  client,
}: {
  allowed_domains: string[];
  site_license_id?: string | null;
  exclude_package_id?: string | null;
  starts_at?: Date | string | null;
  expires_at?: Date | string | null;
  client?: PoolClient;
}): Promise<void> {
  const candidateDomains = normalizeSitePackageDomains(allowed_domains);
  if (candidateDomains.length === 0) {
    return;
  }
  const candidateStartsAt = asDate(starts_at) ?? null;
  const candidateExpiresAt = asDate(expires_at) ?? null;
  if (
    candidateExpiresAt != null &&
    candidateExpiresAt.getTime() <= Date.now()
  ) {
    return;
  }
  const { rows } = await getQueryClient(
    client,
  ).query<RawMembershipPackageRecord>(
    `
      SELECT id, owner_account_id, kind, membership_class, seat_count,
             purchase_id, starts_at, expires_at, metadata, created, updated
      FROM membership_packages
      WHERE kind = 'site'
        AND ($1::uuid IS NULL OR id != $1::uuid)
        AND (expires_at IS NULL OR expires_at > NOW())
        AND (expires_at IS NULL OR $2::timestamptz IS NULL OR expires_at > $2::timestamptz)
        AND (starts_at IS NULL OR $3::timestamptz IS NULL OR starts_at < $3::timestamptz)
    `,
    [exclude_package_id ?? null, candidateStartsAt, candidateExpiresAt],
  );
  const candidateSiteLicenseId = `${site_license_id ?? ""}`.trim();
  for (const row of rows) {
    const pkg = normalizePackageRecord(row);
    if (!pkg) {
      continue;
    }
    const existingSiteLicenseId = getSiteLicenseId(pkg.metadata);
    if (
      candidateSiteLicenseId &&
      existingSiteLicenseId === candidateSiteLicenseId
    ) {
      continue;
    }
    const overlap = findSitePackageDomainOverlap({
      candidate_domains: candidateDomains,
      existing_domains: normalizeSitePackageDomains(
        getPackageDomains(pkg.metadata),
      ),
    });
    if (overlap == null) {
      continue;
    }
    throw Error(
      `site license domain '${overlap.candidate_domain}' overlaps active site license domain '${overlap.existing_domain}' in ${formatSitePackageDomainConflictTarget(
        pkg,
      )}`,
    );
  }
}

function getInstitutionalClaimScopeKey(
  metadata?: Record<string, unknown> | null,
  effective_domains?: string[],
): string | undefined {
  const explicit = `${metadata?.claim_scope_key ?? ""}`.trim().toLowerCase();
  if (explicit) {
    return explicit;
  }
  const domains = Array.from(
    new Set(effective_domains ?? getPackageDomains(metadata)),
  ).sort();
  if (domains.length === 0) {
    return;
  }
  return `institutional-domains:${domains.join(",")}`;
}

function getInstitutionalClaimScopeKind(
  metadata?: Record<string, unknown> | null,
): string {
  const explicit = `${metadata?.claim_scope_kind ?? ""}`.trim().toLowerCase();
  return explicit || "institutional-domain-set";
}

function packageRequiresApproval(pkg: MembershipPackageRecord): boolean {
  return pkg.kind === "site" && pkg.metadata?.requires_approval === true;
}

function getSiteLicenseId(
  metadata?: Record<string, unknown> | null,
): string | undefined {
  const siteLicenseId = `${metadata?.site_license_id ?? ""}`.trim();
  return siteLicenseId || undefined;
}

function getPackageExclusiveGroup(pkg: {
  membership_class: string;
  metadata?: Record<string, unknown> | null;
}): string {
  return (
    `${pkg.metadata?.exclusive_group ?? ""}`.trim().toLowerCase() ||
    `${pkg.membership_class}`.trim().toLowerCase()
  );
}

export async function revokeOtherActiveSiteLicenseAssignmentsForAccount({
  site_license_id,
  account_id,
  keep_package_id,
  client,
}: {
  site_license_id: string;
  account_id: string;
  keep_package_id?: string;
  client: PoolClient;
}): Promise<SiteLicenseAccountSeatChange[]> {
  const siteLicenseId = `${site_license_id ?? ""}`.trim();
  const accountId = `${account_id ?? ""}`.trim();
  if (!siteLicenseId || !accountId) {
    return [];
  }
  const { rows } = await client.query<{
    package_id: string;
    assignment_id: string;
    metadata?: Record<string, unknown> | null;
  }>(
    `
      SELECT p.id AS package_id,
             a.id AS assignment_id,
             a.metadata
        FROM membership_package_assignments a
        JOIN membership_packages p
          ON p.id = a.package_id
       WHERE a.account_id = $1
         AND a.revoked_at IS NULL
         AND p.kind IN ('site', 'domain')
         AND p.metadata ->> 'site_license_id' = $2
         AND ($3::uuid IS NULL OR p.id <> $3::uuid)
       ORDER BY a.assigned_at DESC NULLS LAST, a.created DESC NULLS LAST
    `,
    [accountId, siteLicenseId, keep_package_id ?? null],
  );
  const revoked: SiteLicenseAccountSeatChange[] = [];
  for (const row of rows) {
    const didRevoke = await revokeMembershipPackageSeat(
      {
        package_id: row.package_id,
        account_id: accountId,
      },
      client,
    );
    if (didRevoke) {
      revoked.push(row);
      const claim_scope_key =
        `${row.metadata?.claim_scope_key ?? ""}`.trim() || undefined;
      const claim_identity_key =
        `${row.metadata?.claim_identity_key ?? ""}`.trim() || undefined;
      const claim_reservation_id =
        `${row.metadata?.claim_reservation_id ?? ""}`.trim() || undefined;
      if (claim_scope_key && claim_identity_key) {
        await revokeMembershipClaimIdentity({
          scope_key: claim_scope_key,
          canonical_identity: claim_identity_key,
          account_id: accountId,
          assignment_id: row.assignment_id,
          reservation_id: claim_reservation_id,
          client,
        }).catch(() => undefined);
      }
    }
  }
  return revoked;
}

export async function cancelPendingSiteLicensePoolRequestsForAccount({
  site_license_id,
  account_id,
  except_request_id,
  reviewer_account_id,
  review_note,
  client,
}: {
  site_license_id: string;
  account_id: string;
  except_request_id?: string;
  reviewer_account_id?: string | null;
  review_note?: string | null;
  client: Queryable;
}): Promise<SiteLicenseCanceledPoolRequest[]> {
  const siteLicenseId = `${site_license_id ?? ""}`.trim();
  const accountId = `${account_id ?? ""}`.trim();
  if (!siteLicenseId || !accountId) {
    return [];
  }
  const { rows } = await client.query<SiteLicenseCanceledPoolRequest>(
    `
      UPDATE site_license_pool_requests
         SET state = 'canceled',
             reviewer_account_id = $3,
             review_note = $4,
             reviewed_at = NOW(),
             updated = NOW()
       WHERE site_license_id = $1
         AND account_id = $2
         AND state = 'pending'
         AND ($5::uuid IS NULL OR id <> $5::uuid)
       RETURNING id, package_id
    `,
    [
      siteLicenseId,
      accountId,
      reviewer_account_id ?? null,
      `${review_note ?? ""}`.trim() || null,
      except_request_id ?? null,
    ],
  );
  return rows;
}

function getPackageStringMetadata(
  pkg: MembershipPackageRecord,
  key: string,
): string | undefined {
  const value = `${pkg.metadata?.[key] ?? ""}`.trim();
  return value || undefined;
}

async function getPendingSiteLicensePoolRequestForAccount({
  pkg,
  account_id,
  canonical_identity,
  client,
}: {
  pkg: MembershipPackageRecord;
  account_id: string;
  canonical_identity: string;
  client?: PoolClient;
}): Promise<RawSiteLicensePoolRequestSummary | undefined> {
  const siteLicenseId = getPackageStringMetadata(pkg, "site_license_id");
  if (!siteLicenseId) return;
  const { rows } = await getQueryClient(
    client,
  ).query<RawSiteLicensePoolRequestSummary>(
    `SELECT id, state
       FROM site_license_pool_requests
       WHERE site_license_id=$1
         AND package_id=$2
         AND state='pending'
         AND (account_id=$3 OR canonical_identity=$4)
       ORDER BY requested_at DESC
       LIMIT 1`,
    [siteLicenseId, pkg.id, account_id, canonical_identity],
  );
  return rows[0];
}

async function getSiteLicenseTermsForPackage({
  pkg,
  client,
}: {
  pkg: MembershipPackageRecord;
  client?: PoolClient;
}): Promise<RawSiteLicenseTerms> {
  const siteLicenseId = getPackageStringMetadata(pkg, "site_license_id");
  if (!siteLicenseId) {
    return {};
  }
  const { rows } = await getQueryClient(client).query<RawSiteLicenseTerms>(
    `SELECT id, name, organization_name, owner_account_id,
            allowed_domains, custom_terms_url, custom_policy_url,
            terms_version_label
       FROM site_licenses
       WHERE id=$1`,
    [siteLicenseId],
  );
  return rows[0] ?? {};
}

async function getSiteLicenseTermsForPackages({
  packages,
  client,
}: {
  packages: MembershipPackageRecord[];
  client?: PoolClient;
}): Promise<Map<string, RawSiteLicenseTerms>> {
  const siteLicenseIds = Array.from(
    new Set(
      packages
        .map((pkg) => getPackageStringMetadata(pkg, "site_license_id"))
        .filter((id): id is string => !!id && isValidUUID(id)),
    ),
  );
  if (siteLicenseIds.length === 0) {
    return new Map();
  }
  const { rows } = await getQueryClient(client).query<RawSiteLicenseTerms>(
    `SELECT id, name, organization_name, owner_account_id,
            allowed_domains, custom_terms_url, custom_policy_url,
            terms_version_label
       FROM site_licenses
       WHERE id = ANY($1::uuid[])`,
    [siteLicenseIds],
  );
  return new Map(
    rows
      .filter((row): row is RawSiteLicenseTerms & { id: string } => !!row.id)
      .map((row) => [row.id, row]),
  );
}

async function resolveSiteLicensePoolEmailEligibilityForPackage({
  pkg,
  verified_email_address,
  terms: suppliedTerms,
  client,
}: {
  pkg: MembershipPackageRecord;
  verified_email_address?: string | null;
  terms?: RawSiteLicenseTerms;
  client?: PoolClient;
}): Promise<SiteLicensePoolEmailEligibility & { terms: RawSiteLicenseTerms }> {
  if (pkg.kind !== "site") {
    throw Error("site-license pool not found");
  }
  const terms =
    suppliedTerms ?? (await getSiteLicenseTermsForPackage({ pkg, client }));
  const license_domains = normalizeSitePackageDomains(
    terms.allowed_domains ?? [],
  );
  const pool_domains = getSiteLicensePoolDomains(pkg.metadata);
  const effective_domains = getEffectiveSiteLicensePoolDomains({
    license_domains,
    pool_domains,
  });
  const verificationPolicy = `${
    pkg.metadata?.verification_policy ?? "email-domain"
  }`;
  const emailAddress = verified_email_address
    ? normalizeEmailAddress(verified_email_address)
    : undefined;
  const emailDomain = emailAddress?.split("@")[1] ?? "";
  const matched_email_address =
    verificationPolicy !== "external-claim" &&
    emailAddress != null &&
    effective_domains.includes(emailDomain)
      ? emailAddress
      : undefined;
  return {
    site_license_id: terms.id ?? getSiteLicenseId(pkg.metadata),
    license_domains,
    pool_domains,
    effective_domains,
    matched_email_address,
    action:
      matched_email_address == null
        ? "ineligible"
        : packageRequiresApproval(pkg)
          ? "request"
          : "claim",
    terms,
  };
}

export async function resolveSiteLicensePoolEmailEligibility({
  package_id,
  verified_email_address,
  client,
}: {
  package_id: string;
  verified_email_address?: string | null;
  client?: PoolClient;
}): Promise<SiteLicensePoolEmailEligibility> {
  const pkg = await getMembershipPackage({ package_id, client });
  if (pkg == null || pkg.kind !== "site") {
    throw Error("site-license pool not found");
  }
  const { terms: _terms, ...eligibility } =
    await resolveSiteLicensePoolEmailEligibilityForPackage({
      pkg,
      verified_email_address,
      client,
    });
  return eligibility;
}

function requiresTermsAcceptance(terms: RawSiteLicenseTerms): boolean {
  return !!(
    `${terms.custom_terms_url ?? ""}`.trim() ||
    `${terms.custom_policy_url ?? ""}`.trim()
  );
}

function assertTermsAccepted({
  terms,
  accepted_terms,
}: {
  terms: RawSiteLicenseTerms;
  accepted_terms?: boolean;
}) {
  if (requiresTermsAcceptance(terms) && accepted_terms !== true) {
    throw Error("accept the site-license terms and policies before claiming");
  }
}

function getTermsAcceptanceMetadata({
  terms,
  accepted_terms,
}: {
  terms: RawSiteLicenseTerms;
  accepted_terms?: boolean;
}): Record<string, unknown> {
  return {
    accepted_terms: accepted_terms === true,
    custom_terms_url: terms.custom_terms_url ?? null,
    custom_policy_url: terms.custom_policy_url ?? null,
    terms_version_label: terms.terms_version_label ?? null,
    terms_accepted_at:
      accepted_terms === true ? new Date().toISOString() : null,
  };
}

function getSiteLicenseAffiliationMetadata({
  pkg,
  matched_email_address,
  site_license,
  verified_at = new Date(),
}: {
  pkg: MembershipPackageRecord;
  matched_email_address: string;
  site_license?: RawSiteLicenseTerms | null;
  verified_at?: Date;
}): Record<string, unknown> {
  if (pkg.kind !== "site") {
    return {};
  }
  return {
    site_license_id: getSiteLicenseId(pkg.metadata) ?? null,
    site_license_name: site_license?.name ?? null,
    organization_name: site_license?.organization_name ?? null,
    site_license_owner_account_id:
      site_license?.owner_account_id ?? pkg.owner_account_id,
    pool_name: `${pkg.metadata?.pool_name ?? ""}`.trim() || null,
    pool_description: `${pkg.metadata?.pool_description ?? ""}`.trim() || null,
    verification_policy:
      `${pkg.metadata?.verification_policy ?? ""}`.trim() || "email-domain",
    exclusive_group: getPackageExclusiveGroup(pkg),
    affiliation_reverification_days:
      pkg.metadata?.affiliation_reverification_days ?? null,
    affiliation_reverification_grace_days:
      pkg.metadata?.affiliation_reverification_grace_days ?? null,
    matched_email_address,
    affiliation_verified_at: verified_at.toISOString(),
  };
}

function getInstitutionalClaimDescriptorForEmail({
  pkg,
  matched_email_address,
  effective_domains,
}: {
  pkg: MembershipPackageRecord;
  matched_email_address: string;
  effective_domains?: string[];
}): InstitutionalClaimDescriptor | undefined {
  if (pkg.kind !== "site") {
    return;
  }
  const normalizedEmail = normalizeEmailAddress(matched_email_address);
  if (!normalizedEmail) {
    return;
  }
  const scope_key = getInstitutionalClaimScopeKey(
    pkg.metadata,
    effective_domains,
  );
  if (!scope_key) {
    return;
  }
  const claimed_domain = `${normalizedEmail.split("@")[1] ?? ""}`
    .trim()
    .toLowerCase();
  if (!claimed_domain) {
    return;
  }
  return {
    scope_key,
    scope_kind: getInstitutionalClaimScopeKind(pkg.metadata),
    canonical_identity: canonicalizeInstitutionalClaimEmail(normalizedEmail),
    matched_email_address: normalizedEmail,
    claimed_domain,
  };
}

function sortClaimableMembershipPackages<T extends ClaimableMembershipPackage>(
  claimables: T[],
): T[] {
  return claimables.sort((left, right) => {
    const rightStart = right.starts_at?.getTime() ?? 0;
    const leftStart = left.starts_at?.getTime() ?? 0;
    return (
      rightStart - leftStart || `${left.kind}`.localeCompare(`${right.kind}`)
    );
  });
}

type AssignmentGrantInfo = {
  grant_id: string;
  grant_source: string;
  grant_purchase_id?: number | null;
  grant_home_bay_id?: string;
};

async function getActiveGrantInfoForAssignment({
  package_id,
  account_id,
  assignment_id,
  client,
}: {
  package_id: string;
  account_id: string;
  assignment_id: string;
  client: PoolClient;
}): Promise<AssignmentGrantInfo | undefined> {
  const { rows } = await getQueryClient(client).query<{
    id: string;
    source: string;
    purchase_id?: number | null;
  }>(
    `
      SELECT id, source, purchase_id
        FROM membership_grants
       WHERE package_id = $1
         AND account_id = $2
         AND revoked_at IS NULL
         AND (
           metadata->>'assignment_id' = $3
           OR metadata->>'assignment_id' IS NULL
         )
       ORDER BY created DESC
       LIMIT 1
    `,
    [package_id, account_id, assignment_id],
  );
  const row = rows[0];
  if (!row) {
    return;
  }
  return {
    grant_id: row.id,
    grant_source: row.source,
    grant_purchase_id: row.purchase_id ?? null,
  };
}

async function prepareGrantForAssignment({
  package_id,
  account_id,
  assigned_by_account_id,
  assignment_id,
  metadata,
  client,
}: {
  package_id: string;
  account_id: string;
  assigned_by_account_id?: string | null;
  assignment_id: string;
  metadata?: Record<string, unknown> | null;
  client?: PoolClient;
}): Promise<{
  grant: {
    id: string;
    account_id: string;
    membership_class: MembershipClass;
    source: string;
    package_id: string;
    purchase_id?: number | null;
    granted_by_account_id?: string | null;
    starts_at?: Date | null;
    expires_at?: Date | null;
    metadata?: Record<string, unknown> | null;
  };
  info: AssignmentGrantInfo;
}> {
  const pkg = await getMembershipPackage({ package_id, client });
  if (!pkg) {
    throw Error("membership package not found");
  }
  const grant_id = uuid();
  const grant_source = grantSourceForAssignment(pkg, metadata);
  const membership_class = siteLicenseGrantOverride({
    pkg,
    metadata,
    key: "grant_membership_class",
    fallback: pkg.membership_class,
  });
  const expires_at = siteLicenseGrantOverride({
    pkg,
    metadata,
    key: "grant_expires_at",
    fallback: pkg.expires_at ?? null,
  });
  return {
    grant: {
      id: grant_id,
      account_id,
      membership_class,
      source: grant_source,
      package_id,
      purchase_id: pkg.purchase_id ?? null,
      granted_by_account_id: assigned_by_account_id ?? null,
      starts_at: pkg.starts_at ?? null,
      expires_at,
      metadata: {
        ...normalizeMetadata(metadata),
        assignment_id,
      },
    },
    info: {
      grant_id,
      grant_source,
      grant_purchase_id: pkg.purchase_id ?? null,
    },
  };
}

async function getHomeBayForAccount(
  account_id: string,
  client?: PoolClient,
): Promise<string> {
  if (client != null) {
    const localBayId = getConfiguredBayId();
    const directoryTable = await client.query<{ table_name: string | null }>(
      "SELECT to_regclass($1) AS table_name",
      ["public.cluster_account_directory"],
    );
    if (directoryTable.rows[0]?.table_name) {
      const { rows } = await client.query(
        `
          SELECT home_bay_id
            FROM cluster_account_directory
           WHERE account_id = $1
             AND provisioned = TRUE
           LIMIT 1
        `,
        [account_id],
      );
      const directoryHomeBayId = `${rows[0]?.home_bay_id ?? ""}`.trim();
      if (directoryHomeBayId) {
        return directoryHomeBayId;
      }
    }
    const { rows } = await client.query(
      `
        SELECT home_bay_id
          FROM accounts
         WHERE account_id = $1
           AND deleted IS NOT TRUE
         LIMIT 1
      `,
      [account_id],
    );
    const localHomeBayId = `${rows[0]?.home_bay_id ?? ""}`.trim();
    if (rows[0]) {
      return localHomeBayId || localBayId;
    }
    throw Error(`account ${account_id} not found`);
  }
  const account = await getClusterAccountById(account_id);
  if (!account) {
    throw Error(`account ${account_id} not found`);
  }
  return `${account.home_bay_id ?? ""}`.trim() || getConfiguredBayId();
}

async function createGrantForAssignment({
  owner_account_id,
  package_id,
  account_id,
  assigned_by_account_id,
  assignment_id,
  metadata,
  client,
}: {
  owner_account_id: string;
  package_id: string;
  account_id: string;
  assigned_by_account_id?: string | null;
  assignment_id: string;
  metadata?: Record<string, unknown> | null;
  client?: PoolClient;
}): Promise<AssignmentGrantInfo> {
  const { grant, info } = await prepareGrantForAssignment({
    package_id,
    account_id,
    assigned_by_account_id,
    assignment_id,
    metadata,
    client,
  });
  const home_bay_id = await getHomeBayForAccount(account_id, client);
  if (home_bay_id === getConfiguredBayId()) {
    await createMembershipGrant(grant, client);
  }
  await queueMembershipGrantSyncEffect({
    owner_account_id,
    package_id,
    assignment_id,
    desired_payload: {
      desired_state: "active",
      grant,
    },
    client,
  });
  return {
    ...info,
    grant_home_bay_id: home_bay_id,
  };
}

async function syncProjectUsageForAssignment({
  owner_account_id,
  package_id,
  assignment_id,
  project_id,
  account_id,
  expected_current_usage_account_id,
  course_validation,
  client,
}: {
  owner_account_id: string;
  package_id: string;
  assignment_id: string;
  project_id: string;
  account_id?: string | null;
  expected_current_usage_account_id?: string | null;
  course_validation?: CourseSeatProjectValidation;
  client: PoolClient;
}): Promise<void> {
  const localOwnership = await resolveProjectBayDirect(project_id);
  const ownership =
    localOwnership ?? (await resolveProjectBayAcrossCluster(project_id));
  if (ownership == null) {
    throw Error(
      `cannot route course package seat write for project ${project_id}; owning bay is unknown`,
    );
  }
  if (ownership.bay_id === getConfiguredBayId()) {
    const updated = await setProjectUsageAccountId(
      {
        project_id,
        account_id,
        expected_current_usage_account_id,
        expected_course_project_id: course_validation?.course_project_id,
        expected_course_email_address: course_validation?.email_address,
      },
      client,
    );
    if (!updated) {
      throw Error(
        `cannot update course package seat usage attribution for project ${project_id}`,
      );
    }
  }
  await queueMembershipProjectUsageSyncEffect({
    owner_account_id,
    package_id,
    assignment_id,
    desired_payload: {
      project_id,
      desired_account_id: account_id ?? null,
      expected_current_usage_account_id,
      expected_course_project_id: course_validation?.course_project_id,
      expected_course_email_address: course_validation?.email_address,
    },
    client,
  });
}

async function getCourseInfoForSeatProject({
  project_id,
  actor_account_id,
  trusted_admin = false,
  client,
}: {
  project_id: string;
  actor_account_id: string;
  trusted_admin?: boolean;
  client: PoolClient;
}): Promise<CourseInfo | null> {
  const localOwnership = await resolveProjectBayDirect(project_id);
  const ownership =
    localOwnership ?? (await resolveProjectBayAcrossCluster(project_id));
  if (ownership == null) {
    throw Error(`course seat project ${project_id} not found`);
  }
  if (ownership.bay_id === getConfiguredBayId()) {
    const { rows } = await client.query<{ course: CourseInfo | null }>(
      "SELECT course FROM projects WHERE project_id=$1 LIMIT 1",
      [project_id],
    );
    if (!rows[0]) {
      throw Error(`course seat project ${project_id} not found`);
    }
    return rows[0].course ?? null;
  }
  return (
    await getInterBayBridge().projectDetails(ownership.bay_id).get({
      project_id,
      account_id: actor_account_id,
      trusted_admin,
    })
  ).course;
}

// Verified email addresses of an account, read from its home bay.
export async function getVerifiedSeatAccountEmails({
  account_id,
  client,
}: {
  account_id: string;
  client?: PoolClient;
}): Promise<string[]> {
  const homeBayId = await getHomeBayForAccount(account_id, client);
  const emailAddresses =
    homeBayId === getConfiguredBayId()
      ? [
          await getVerifiedEmailAddressForAccount({
            account_id,
            client,
          }),
        ]
      : (
          await createInterBayAccountLocalClient({
            client: getInterBayFabricClient(),
            dest_bay: homeBayId,
          }).getVerifiedEmailAddresses({ account_id })
        ).email_addresses;
  return Array.from(
    new Set(
      emailAddresses
        .map((email) => normalizeEmailAddress(email))
        .filter((email): email is string => !!email),
    ),
  );
}

async function assertValidCourseSeatProject({
  pkg,
  assignment_metadata,
  account_id,
  email_address,
  verified_account_email_addresses,
  actor_account_id,
  trusted_admin = false,
  client,
}: {
  pkg: MembershipPackageRecord;
  assignment_metadata?: Record<string, unknown> | null;
  account_id?: string;
  email_address?: string;
  verified_account_email_addresses?: string[];
  actor_account_id: string;
  trusted_admin?: boolean;
  client: PoolClient;
}): Promise<CourseSeatProjectValidation | undefined> {
  if (pkg.kind !== "course") return;
  const project_id = `${assignment_metadata?.project_id ?? ""}`.trim();
  if (!project_id) return;
  if (!isValidUUID(project_id)) {
    throw Error("course seat project_id must be a valid UUID");
  }
  if (membershipPackageCoversCourseProject(pkg.metadata, project_id)) {
    throw Error(
      "course seat must target a student project, not the instructor course project",
    );
  }
  const course = await getCourseInfoForSeatProject({
    project_id,
    actor_account_id,
    trusted_admin,
    client,
  });
  // Validate the requested course against both the authoritative student
  // project and the package's full set of links, not just its legacy first link.
  const course_project_id =
    `${assignment_metadata?.course_project_id ?? course?.project_id ?? ""}`.trim();
  if (
    course?.type !== "student" ||
    !isValidUUID(course_project_id) ||
    course.project_id !== course_project_id ||
    !membershipPackageCoversCourseProject(pkg.metadata, course_project_id)
  ) {
    throw Error(
      `course seat project must be a student project linked to course ${pkg.metadata?.course_project_id ?? "covered by this package"}`,
    );
  }
  const courseAccountId = `${course.account_id ?? ""}`.trim() || undefined;
  const courseEmailAddress = normalizeEmailAddress(course.email_address);
  if (account_id) {
    if (courseAccountId) {
      if (courseAccountId !== account_id) {
        throw Error(
          "course seat account does not match the student project account",
        );
      }
    } else if (courseEmailAddress) {
      const verifiedEmails =
        verified_account_email_addresses ??
        (await getVerifiedSeatAccountEmails({ account_id, client }));
      if (
        !verifiedEmails
          .map((email) => normalizeEmailAddress(email))
          .includes(courseEmailAddress)
      ) {
        throw Error(
          "course seat account does not match the student project email",
        );
      }
    } else {
      throw Error("course seat student project has no recipient identity");
    }
  }
  if (email_address) {
    if (courseEmailAddress) {
      if (courseEmailAddress !== email_address) {
        throw Error(
          "course seat email does not match the student project email",
        );
      }
    } else if (courseAccountId) {
      const verifiedEmails = await getVerifiedSeatAccountEmails({
        account_id: courseAccountId,
        client,
      });
      if (!verifiedEmails.includes(email_address)) {
        throw Error(
          "course seat email does not match the student project account",
        );
      }
    } else {
      throw Error("course seat student project has no recipient identity");
    }
  }
  return {
    course_project_id,
    ...(courseAccountId ? {} : { email_address: courseEmailAddress }),
  };
}

async function withPackageOwnerWriteFence<T>({
  package_id,
  recipient_account_id,
  action,
  client,
  fn,
}: {
  package_id: string;
  recipient_account_id?: string;
  action: string;
  client?: PoolClient;
  fn: (opts: {
    client: PoolClient;
    pkg: MembershipPackageRecord;
  }) => Promise<T>;
}): Promise<T> {
  const pkg = await getMembershipPackage({ package_id, client });
  if (!pkg) {
    throw Error("membership package not found");
  }
  if (isSeedBay() && isSeedAuthoritativeSitePackage(pkg)) {
    if (client != null) {
      if (recipient_account_id) {
        await assertMembershipRecipientNotDeleting(
          recipient_account_id,
          client,
        );
      }
      const lockedPkg = await getMembershipPackageForUpdate({
        package_id,
        client,
      });
      if (!lockedPkg) {
        throw Error("membership package not found");
      }
      return await fn({ client, pkg: lockedPkg });
    }
    const dbClient = await getPool().connect();
    try {
      await dbClient.query("BEGIN");
      if (recipient_account_id) {
        await assertMembershipRecipientNotDeleting(
          recipient_account_id,
          dbClient,
        );
      }
      const lockedPkg = await getMembershipPackageForUpdate({
        package_id,
        client: dbClient,
      });
      if (!lockedPkg) {
        throw Error("membership package not found");
      }
      const result = await fn({ client: dbClient, pkg: lockedPkg });
      await dbClient.query("COMMIT");
      return result;
    } catch (err) {
      await dbClient.query("ROLLBACK");
      throw err;
    } finally {
      dbClient.release();
    }
  }
  if (client != null) {
    await assertAccountPackageWriteAllowed({
      account_id: pkg.owner_account_id,
      action,
      client,
    });
    const lockedPkg = await getMembershipPackageForUpdate({
      package_id,
      client,
    });
    if (!lockedPkg) {
      throw Error("membership package not found");
    }
    return await fn({ client, pkg: lockedPkg });
  }
  return await withAccountRehomeWriteFence({
    account_id: pkg.owner_account_id,
    action,
    fn: async (db) => {
      const dbClient = db as PoolClient;
      const lockedPkg = await getMembershipPackageForUpdate({
        package_id,
        client: dbClient,
      });
      if (!lockedPkg) {
        throw Error("membership package not found");
      }
      return await fn({ client: dbClient, pkg: lockedPkg });
    },
  });
}

async function getCourseSeatQuote({
  product,
  course_project_id,
  client,
  trusted_course_project,
}: {
  product: MembershipPackageProduct;
  course_project_id: string;
  client?: PoolClient;
  trusted_course_project?: TrustedCourseProjectQuoteContext;
}): Promise<MembershipPackageQuote> {
  if (
    trusted_course_project != null &&
    trusted_course_project.project_id !== course_project_id
  ) {
    throw Error("trusted course project does not match the requested course");
  }
  const { rows } = trusted_course_project
    ? { rows: [] }
    : await getQueryClient(client).query(
        `SELECT course, title
           FROM projects
          WHERE project_id=$1`,
        [course_project_id],
      );
  const row = rows[0];
  const metadata = normalizeMetadata(product.metadata);
  const verifiedStudentCoursePurchase =
    metadata?.verified_student_course_purchase === true &&
    metadata?.direct_student_purchase === true &&
    `${metadata?.course_project_id ?? ""}`.trim() === course_project_id;
  if (!row && !verifiedStudentCoursePurchase && !trusted_course_project) {
    throw Error("course project not found");
  }
  const course = row?.course as CourseInfo | undefined;
  const coursePath =
    trusted_course_project?.course_path ??
    course?.path ??
    `${verifiedStudentCoursePurchase ? metadata?.course_path : ""}`;
  const courseTitle =
    trusted_course_project?.course_title ??
    row?.title ??
    `${verifiedStudentCoursePurchase ? metadata?.course_title : ""}`;
  const membership_class = `${product.membership_class ?? ""}`.trim();
  if (!membership_class) {
    throw Error("membership_class is required for course packages");
  }
  const tier = await getSeedMembershipTierById({
    id: membership_class,
  });
  if (!tier || tier.disabled || !tier.course_store_visible) {
    throw Error(
      `course membership tier "${membership_class}" is not available`,
    );
  }
  const seat_price = toDecimal(tier.course_price ?? NaN).toNumber();
  if (!Number.isFinite(seat_price) || seat_price < 0) {
    throw Error(
      `course membership tier "${membership_class}" has invalid price`,
    );
  }
  const duration_days = Number(tier.course_duration_days);
  if (
    !Number.isFinite(duration_days) ||
    !Number.isInteger(duration_days) ||
    duration_days <= 0
  ) {
    throw Error(
      `course membership tier "${membership_class}" has invalid duration`,
    );
  }
  const configured_grace_days = Number(tier.course_grace_days);
  if (
    tier.course_grace_days != null &&
    (!Number.isFinite(configured_grace_days) ||
      !Number.isInteger(configured_grace_days) ||
      configured_grace_days < 0)
  ) {
    throw Error(
      `course membership tier "${membership_class}" has invalid grace period`,
    );
  }
  const starts_at = new Date();
  const expires_at = dayjs(starts_at).add(duration_days, "day").toDate();
  const grace_days =
    tier.course_grace_days == null ? undefined : configured_grace_days;
  return {
    kind: "course",
    membership_class,
    seat_count: normalizeSeatCount(product.seat_count),
    seat_price,
    total_price: moneyRound2Up(
      toDecimal(seat_price).mul(product.seat_count),
    ).toNumber(),
    starts_at,
    expires_at,
    metadata: {
      ...metadata,
      course_project_id,
      course_path: coursePath || undefined,
      course_title: courseTitle || undefined,
      course_duration_days: duration_days,
      course_grace_days: grace_days,
      seat_price,
    },
  };
}

/** True for a one-seat educator term purchase (tier "available for instructor purchase"). */
export function isEducatorTermProduct(
  value: { metadata?: Record<string, unknown> | null } | null | undefined,
): boolean {
  return value?.metadata?.educator_term === true;
}

async function getEducatorTermQuote({
  product,
  client,
}: {
  product: MembershipPackageProduct;
  client?: PoolClient;
}): Promise<MembershipPackageQuote> {
  const membership_class = `${product.membership_class ?? ""}`.trim();
  if (!membership_class) {
    throw Error("membership_class is required");
  }
  if (Number(product.seat_count) !== 1) {
    throw Error("an educator term covers exactly one person");
  }
  const tier = await getSeedMembershipTierById({
    id: membership_class,
    client,
  });
  if (!tier || tier.disabled || tier.instructor_purchase_visible !== true) {
    throw Error(
      `membership tier "${membership_class}" is not available for instructor purchase`,
    );
  }
  const seat_price =
    tier.instructor_term_price == null || tier.instructor_term_price === ""
      ? NaN
      : toDecimal(tier.instructor_term_price).toNumber();
  if (!Number.isFinite(seat_price) || seat_price < 0) {
    throw Error(
      `membership tier "${membership_class}" has no instructor term price`,
    );
  }
  const duration_days = Number(tier.instructor_term_days);
  if (!Number.isInteger(duration_days) || duration_days <= 0) {
    throw Error(
      `membership tier "${membership_class}" has no instructor term length`,
    );
  }
  const starts_at = new Date();
  const expires_at = dayjs(starts_at).add(duration_days, "day").toDate();
  return {
    kind: "team",
    membership_class,
    seat_count: 1,
    seat_price,
    total_price: moneyRound2Up(toDecimal(seat_price)).toNumber(),
    starts_at,
    expires_at,
    metadata: {
      ...normalizeMetadata(product.metadata),
      educator_term: true,
      educator_term_days: duration_days,
      seat_price,
    },
  };
}

async function getTierSeatQuote({
  product,
  membership_class,
  interval,
  starts_at,
  expires_at,
  client,
  allow_course_tier_for_team = false,
  allow_instructor_tier_for_team = false,
}: {
  product: MembershipPackageProduct;
  membership_class: MembershipClass;
  interval: "month" | "year";
  starts_at?: Date;
  expires_at?: Date;
  client?: PoolClient;
  allow_course_tier_for_team?: boolean;
  allow_instructor_tier_for_team?: boolean;
}): Promise<MembershipPackageQuote> {
  const kind = normalizePackageKind(product.kind);
  const tier = await getPurchasableMembershipTierForPackageKind({
    kind,
    membership_class,
    client,
    allow_course_tier_for_team,
    allow_instructor_tier_for_team,
  });
  const seat_price = getMembershipPrice(tier, interval);
  const start = starts_at ?? new Date();
  const end =
    expires_at ??
    (interval === "month"
      ? dayjs(start).add(1, "month").toDate()
      : dayjs(start).add(1, "year").toDate());
  return {
    kind,
    membership_class,
    seat_count: normalizeSeatCount(product.seat_count),
    seat_price,
    total_price: moneyRound2Up(
      toDecimal(seat_price).mul(product.seat_count),
    ).toNumber(),
    starts_at: start,
    expires_at: end,
    interval,
    metadata: {
      ...normalizeMetadata(product.metadata),
      interval,
      seat_price,
    },
  };
}

async function resolveMembershipPackageQuoteInternal(
  product: MembershipPackageProduct,
  {
    client,
    allow_custom_period,
    trusted_course_project,
  }: {
    client?: PoolClient;
    allow_custom_period: boolean;
    trusted_course_project?: TrustedCourseProjectQuoteContext;
  },
): Promise<MembershipPackageQuote> {
  if (
    !allow_custom_period &&
    (product.starts_at != null || product.expires_at != null)
  ) {
    throw Error(
      "custom membership package periods require an admin-assisted purchase",
    );
  }
  const seat_count = normalizeSeatCount(product.seat_count);
  if (product.package_id) {
    const existing = await getMembershipPackage({
      package_id: product.package_id,
      client,
    });
    if (!existing) {
      throw Error("membership package not found");
    }
    assertMembershipPackageCanExpand(existing);
    if (isEducatorTermProduct(existing)) {
      throw Error("cannot add seats to an educator term membership");
    }
    await getPurchasableMembershipTierForPackageKind({
      kind: existing.kind,
      membership_class: existing.membership_class,
      client,
    });
    const seat_price =
      toNumber(existing.metadata?.seat_price) ??
      (existing.kind === "course" &&
      isValidUUID(`${existing.metadata?.course_project_id ?? ""}`)
        ? (
            await getCourseSeatQuote({
              product: {
                ...product,
                membership_class:
                  product.membership_class ?? existing.membership_class,
              },
              course_project_id: `${existing.metadata?.course_project_id}`,
              client,
            })
          ).seat_price
        : (
            await getTierSeatQuote({
              client,
              product: { ...product, kind: existing.kind },
              membership_class: existing.membership_class,
              interval:
                (`${existing.metadata?.interval ?? product.interval ?? ""}` ===
                "year"
                  ? "year"
                  : "month") as "month" | "year",
              starts_at: existing.starts_at,
              expires_at: existing.expires_at ?? undefined,
            })
          ).seat_price);
    return {
      package_id: existing.id,
      kind: existing.kind,
      membership_class: existing.membership_class,
      seat_count,
      seat_price,
      total_price: moneyRound2Up(
        toDecimal(seat_price).mul(seat_count),
      ).toNumber(),
      starts_at: existing.starts_at,
      expires_at: existing.expires_at ?? undefined,
      interval:
        `${existing.metadata?.interval ?? product.interval ?? ""}` === "year"
          ? "year"
          : `${existing.metadata?.interval ?? product.interval ?? ""}` ===
              "month"
            ? "month"
            : undefined,
      metadata: normalizeMetadata(existing.metadata),
    };
  }

  if (isEducatorTermProduct(product)) {
    if (product.starts_at != null || product.expires_at != null) {
      throw Error("educator term periods are set by the membership tier");
    }
    return await getEducatorTermQuote({ product, client });
  }

  const kind = normalizePackageKind(product.kind);
  if (kind === "course") {
    const course_project_id = `${product.course_project_id ?? ""}`.trim();
    if (!isValidUUID(course_project_id)) {
      throw Error("course_project_id is required for course packages");
    }
    return await getCourseSeatQuote({
      product: { ...product, kind, seat_count },
      course_project_id,
      client,
      trusted_course_project,
    });
  }

  const interval = product.interval;
  if (interval !== "month" && interval !== "year") {
    throw Error("interval must be 'month' or 'year'");
  }
  const membership_class = `${product.membership_class ?? ""}`.trim();
  if (!membership_class) {
    throw Error("membership_class is required");
  }
  const instructorTeam =
    allow_custom_period && kind === "team" && membership_class === "instructor";
  if (instructorTeam) {
    const start = asDate(product.starts_at);
    const end = asDate(product.expires_at);
    if (
      !start ||
      !end ||
      !Number.isFinite(start.valueOf()) ||
      !Number.isFinite(end.valueOf()) ||
      end <= start
    ) {
      throw Error(
        "Instructor team packages require explicit valid start and expiry dates",
      );
    }
  }
  return await getTierSeatQuote({
    client,
    product: { ...product, kind, seat_count },
    membership_class,
    interval,
    starts_at: asDate(product.starts_at),
    expires_at: asDate(product.expires_at),
    // Only the authenticated admin quote/purchase path permits custom periods.
    // Do not accept this exception from product metadata or public expansion.
    allow_course_tier_for_team: allow_custom_period,
    // Admin quotes show the reference price; order creation separately requires
    // a free, zero-cost purchase. Never derive this exception from metadata.
    allow_instructor_tier_for_team: instructorTeam,
  });
}

export async function resolveMembershipPackageQuote(
  product: MembershipPackageProduct,
  client?: PoolClient,
): Promise<MembershipPackageQuote> {
  return await resolveMembershipPackageQuoteInternal(product, {
    client,
    allow_custom_period: false,
  });
}

export async function resolveAdminMembershipPackageQuote(
  product: MembershipPackageProduct,
  client?: PoolClient,
  trusted_course_project?: TrustedCourseProjectQuoteContext,
): Promise<MembershipPackageQuote> {
  return await resolveMembershipPackageQuoteInternal(product, {
    client,
    allow_custom_period: true,
    trusted_course_project,
  });
}

export async function createMembershipPackage(
  {
    id = uuid(),
    owner_account_id,
    kind,
    membership_class,
    seat_count,
    purchase_id,
    starts_at,
    expires_at,
    metadata,
  }: {
    id?: string;
    owner_account_id: string;
    kind: MembershipPackageKind;
    membership_class: MembershipClass;
    seat_count: number;
    purchase_id?: number | null;
    starts_at?: Date | string | null;
    expires_at?: Date | string | null;
    metadata?: Record<string, unknown> | null;
  },
  client?: PoolClient,
): Promise<string> {
  const normalizedKind = normalizePackageKind(kind);
  const normalizedMetadata = normalizeMetadata(metadata);
  if (client == null) {
    if (
      normalizedKind === "site" &&
      isSeedBay() &&
      getSiteLicenseId(normalizedMetadata) != null
    ) {
      const dbClient = await getPool().connect();
      try {
        await dbClient.query("BEGIN");
        const result = await createMembershipPackage(
          {
            id,
            owner_account_id,
            kind,
            membership_class,
            seat_count,
            purchase_id,
            starts_at,
            expires_at,
            metadata,
          },
          dbClient,
        );
        await dbClient.query("COMMIT");
        return result;
      } catch (err) {
        await dbClient.query("ROLLBACK");
        throw err;
      } finally {
        dbClient.release();
      }
    }
    return await withAccountRehomeWriteFence({
      account_id: owner_account_id,
      action: "create membership package",
      fn: async (db) =>
        await createMembershipPackage(
          {
            id,
            owner_account_id,
            kind,
            membership_class,
            seat_count,
            purchase_id,
            starts_at,
            expires_at,
            metadata,
          },
          db as PoolClient,
        ),
    });
  }
  if (
    !(
      normalizedKind === "site" &&
      isSeedBay() &&
      getSiteLicenseId(normalizedMetadata) != null
    )
  ) {
    await assertAccountPackageWriteAllowed({
      account_id: owner_account_id,
      action: "create membership package",
      client,
    });
  }
  if (normalizedKind === "site") {
    const allowedDomains = normalizeSitePackageDomains(
      getPackageDomains(normalizedMetadata),
    );
    if (allowedDomains.length > 0) {
      normalizedMetadata!.allowed_domains = allowedDomains;
      await assertNoActiveSiteLicenseDomainOverlap({
        allowed_domains: allowedDomains,
        site_license_id: getSiteLicenseId(normalizedMetadata),
        starts_at,
        expires_at,
        client,
      });
    }
  }
  await getQueryClient(client).query(
    `
      INSERT INTO membership_packages
        (id, owner_account_id, kind, membership_class, seat_count, purchase_id,
         starts_at, expires_at, metadata, created, updated)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW(), NOW())
    `,
    [
      id,
      owner_account_id,
      normalizedKind,
      membership_class,
      normalizeSeatCount(seat_count),
      purchase_id ?? null,
      starts_at ?? null,
      expires_at ?? null,
      normalizedMetadata,
    ],
  );
  return id;
}

export async function addMembershipPackageSeats(
  {
    package_id,
    seat_count,
  }: {
    package_id: string;
    seat_count: number;
  },
  client?: PoolClient,
): Promise<number> {
  return await withPackageOwnerWriteFence({
    package_id,
    action: "expand membership package",
    client,
    fn: async ({ client: dbClient, pkg }) => {
      assertMembershipPackageCanExpand(pkg);
      const delta = normalizeSeatCount(seat_count);
      const { rows } = await getQueryClient(dbClient).query(
        `
          UPDATE membership_packages
          SET seat_count = seat_count + $2,
              updated = NOW()
          WHERE id = $1
          RETURNING seat_count
        `,
        [package_id, delta],
      );
      if (!rows[0]) {
        throw Error("membership package not found");
      }
      return rows[0].seat_count;
    },
  });
}

async function syncUpdatedGrantForAssignment({
  pkg,
  assignment,
  client,
}: {
  pkg: MembershipPackageRecord;
  assignment: MembershipPackageAssignment;
  client: PoolClient;
}): Promise<void> {
  if (!assignment.account_id || !assignment.grant_id) {
    return;
  }
  const { membership_class, expires_at } = updatedGrantTerms(
    pkg,
    assignment.metadata,
  );
  const grant = {
    id: assignment.grant_id,
    account_id: assignment.account_id,
    membership_class,
    source: grantSourceForAssignment(pkg, assignment.metadata),
    package_id: pkg.id,
    purchase_id: pkg.purchase_id ?? null,
    granted_by_account_id: assignment.assigned_by_account_id ?? null,
    starts_at: pkg.starts_at ?? null,
    expires_at,
    metadata: {
      ...normalizeMetadata(assignment.metadata),
      assignment_id: assignment.id,
    },
  };
  const home_bay_id = await getHomeBayForAccount(assignment.account_id, client);
  if (home_bay_id === getConfiguredBayId()) {
    await getQueryClient(client).query(
      `
        UPDATE membership_grants
        SET membership_class=$3,
            source=$4,
            purchase_id=$5,
            granted_by_account_id=$6,
            starts_at=$7,
            expires_at=$8,
            metadata=$9::jsonb,
            updated=NOW()
        WHERE id=$1
          AND account_id=$2
          AND revoked_at IS NULL
      `,
      [
        grant.id,
        grant.account_id,
        grant.membership_class,
        grant.source,
        grant.purchase_id,
        grant.granted_by_account_id,
        grant.starts_at,
        grant.expires_at,
        grant.metadata,
      ],
    );
  }
  await queueMembershipGrantSyncEffect({
    owner_account_id: pkg.owner_account_id,
    package_id: pkg.id,
    assignment_id: assignment.id,
    desired_payload: {
      desired_state: "active",
      grant,
    },
    client,
  });
}

export async function linkCourseMembershipPackage({
  account_id,
  package_id,
  course_project_id,
}: {
  account_id: string;
  package_id: string;
  course_project_id: string;
}): Promise<void> {
  if (!isValidUUID(package_id) || !isValidUUID(course_project_id)) {
    throw Error("valid package_id and course_project_id required");
  }
  const assertOwnerAndKind = (pkg: MembershipPackageRecord) => {
    if (pkg.owner_account_id !== account_id) {
      throw Error("must own membership package");
    }
    if (pkg.kind !== "course") {
      throw Error("only course packages can be linked to courses");
    }
  };
  const pkg = await getMembershipPackage({ package_id });
  if (!pkg) throw Error("membership package not found");
  assertOwnerAndKind(pkg);
  // Project authorization can use another pool connection or a remote bay.
  // Finish it before holding a transaction, then recheck ownership under lock.
  await assertProjectCollaboratorAccessAllowRemote({
    account_id,
    project_id: course_project_id,
    warmRoute: false,
  });
  await withPackageOwnerWriteFence({
    package_id,
    action: "link course membership package",
    fn: async ({ client, pkg }) => {
      assertOwnerAndKind(pkg);
      const metadata = pkg.metadata ?? {};
      const ids = new Set<string>(
        [
          metadata.course_project_id,
          ...(Array.isArray(metadata.course_project_ids)
            ? metadata.course_project_ids
            : []),
        ].filter(
          (id): id is string => typeof id === "string" && isValidUUID(id),
        ),
      );
      ids.add(course_project_id);
      await client.query(
        "UPDATE membership_packages SET metadata=$2::jsonb, updated=NOW() WHERE id=$1",
        [package_id, { ...metadata, course_project_ids: [...ids] }],
      );
    },
  });
}

export async function updateMembershipPackage({
  package_id,
  seat_count,
  expires_at,
  allowed_domains,
  metadata_patch,
  assignment_metadata_patch,
  client,
}: {
  package_id: string;
  seat_count?: number;
  expires_at?: Date | string | null;
  allowed_domains?: string[];
  metadata_patch?: Record<string, unknown>;
  assignment_metadata_patch?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<MembershipPackageDetails> {
  return await withPackageOwnerWriteFence({
    package_id,
    action: "update membership package",
    client,
    fn: async ({ client: dbClient, pkg }) => {
      let assignments = await listMembershipPackageAssignments({
        package_id,
        include_revoked: false,
        client: dbClient,
      });
      const activeSeatCount = assignments.filter(
        (assignment) => !assignment.revoked_at,
      ).length;
      const normalizedSeatCount =
        seat_count == null ? undefined : normalizeSeatCount(seat_count);
      if (
        normalizedSeatCount != null &&
        normalizedSeatCount < activeSeatCount
      ) {
        throw Error(
          `seat_count cannot be less than the ${activeSeatCount} active assigned seats`,
        );
      }
      if (
        pkg.kind !== "site" &&
        normalizedSeatCount != null &&
        normalizedSeatCount > pkg.seat_count
      ) {
        throw Error(
          "seat_count increases must go through membership package purchase",
        );
      }
      const nextExpiresAt =
        expires_at === undefined ? undefined : asDate(expires_at);
      if (pkg.kind !== "site" && expires_at !== undefined) {
        if (nextExpiresAt == null) {
          if (pkg.expires_at != null) {
            throw Error(
              "expires_at extensions must go through membership package purchase",
            );
          }
        } else if (pkg.expires_at != null && nextExpiresAt > pkg.expires_at) {
          throw Error(
            "expires_at extensions must go through membership package purchase",
          );
        }
      }
      if (allowed_domains !== undefined && pkg.kind !== "site") {
        throw Error("allowed_domains can only be updated for site packages");
      }
      if (metadata_patch !== undefined && pkg.kind !== "site") {
        throw Error("metadata_patch can only be updated for site packages");
      }
      if (assignment_metadata_patch !== undefined && pkg.kind !== "site") {
        throw Error(
          "assignment_metadata_patch can only be updated for site packages",
        );
      }
      const normalizedAllowedDomains =
        allowed_domains === undefined
          ? undefined
          : normalizeSitePackageDomains(allowed_domains);
      const nextPackageDomains =
        normalizedAllowedDomains ?? getPackageDomains(pkg.metadata);
      if (
        pkg.kind === "site" &&
        nextPackageDomains.length > 0 &&
        (allowed_domains !== undefined || expires_at !== undefined)
      ) {
        await assertNoActiveSiteLicenseDomainOverlap({
          allowed_domains: nextPackageDomains,
          site_license_id: getSiteLicenseId(pkg.metadata),
          exclude_package_id: package_id,
          starts_at: pkg.starts_at,
          expires_at:
            expires_at === undefined ? pkg.expires_at : (nextExpiresAt ?? null),
          client: dbClient,
        });
      }
      const nextMetadata =
        allowed_domains === undefined && metadata_patch === undefined
          ? undefined
          : {
              ...(normalizeMetadata(pkg.metadata) ?? {}),
              ...(allowed_domains === undefined
                ? {}
                : { allowed_domains: normalizedAllowedDomains }),
              ...(metadata_patch ?? {}),
            };
      const { rows } = await getQueryClient(
        dbClient,
      ).query<RawMembershipPackageRecord>(
        `
          UPDATE membership_packages
          SET seat_count = COALESCE($2::integer, seat_count),
              expires_at = CASE WHEN $3::boolean THEN $4::timestamp ELSE expires_at END,
              metadata = CASE WHEN $5::boolean THEN $6::jsonb ELSE metadata END,
              updated = NOW()
          WHERE id = $1
          RETURNING id, owner_account_id, kind, membership_class, seat_count,
                    purchase_id, starts_at, expires_at, metadata, created, updated
        `,
        [
          package_id,
          normalizedSeatCount ?? null,
          expires_at !== undefined,
          nextExpiresAt ?? null,
          nextMetadata !== undefined,
          nextMetadata ?? null,
        ],
      );
      const updatedPackage = normalizePackageRecord(rows[0]);
      if (!updatedPackage) {
        throw Error("membership package not found");
      }
      if (assignment_metadata_patch !== undefined) {
        await getQueryClient(dbClient).query(
          `
            UPDATE membership_package_assignments
            SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
                updated = NOW()
            WHERE package_id = $1
              AND revoked_at IS NULL
          `,
          [package_id, assignment_metadata_patch],
        );
        assignments = await listMembershipPackageAssignments({
          package_id,
          include_revoked: false,
          client: dbClient,
        });
      }
      for (const assignment of assignments) {
        await syncUpdatedGrantForAssignment({
          pkg: updatedPackage,
          assignment,
          client: dbClient,
        });
      }
      const details = await listMembershipPackageDetailsForOwner({
        owner_account_id: updatedPackage.owner_account_id,
        client: dbClient,
      });
      const updatedDetails = details.find(({ id }) => id === package_id);
      if (!updatedDetails) {
        throw Error("updated membership package not found");
      }
      return updatedDetails;
    },
  });
}

export async function setMembershipPackagePurchaseId(
  {
    package_id,
    purchase_id,
  }: {
    package_id: string;
    purchase_id: number;
  },
  client?: PoolClient,
): Promise<void> {
  await withPackageOwnerWriteFence({
    package_id,
    action: "update membership package purchase",
    client,
    fn: async ({ client: dbClient }) => {
      await getQueryClient(dbClient).query(
        `UPDATE membership_packages
         SET purchase_id=$2, updated=NOW()
         WHERE id=$1`,
        [package_id, purchase_id],
      );
    },
  });
}

export async function getMembershipPackage({
  package_id,
  client,
}: {
  package_id: string;
  client?: PoolClient;
}): Promise<MembershipPackageRecord | undefined> {
  const { rows } = await getQueryClient(
    client,
  ).query<RawMembershipPackageRecord>(
    `
      SELECT
        id,
        owner_account_id,
        kind,
        membership_class,
        seat_count,
        purchase_id,
        starts_at,
        expires_at,
        metadata,
        created,
        updated
      FROM membership_packages
      WHERE id=$1
    `,
    [package_id],
  );
  return normalizePackageRecord(rows[0]);
}

async function getMembershipPackageForUpdate({
  package_id,
  client,
}: {
  package_id: string;
  client: PoolClient;
}): Promise<MembershipPackageRecord | undefined> {
  const { rows } = await client.query<RawMembershipPackageRecord>(
    `
      SELECT
        id,
        owner_account_id,
        kind,
        membership_class,
        seat_count,
        purchase_id,
        starts_at,
        expires_at,
        metadata,
        created,
        updated
      FROM membership_packages
      WHERE id=$1
      FOR UPDATE
    `,
    [package_id],
  );
  return normalizePackageRecord(rows[0]);
}

export async function listMembershipPackagesForOwner({
  owner_account_id,
  client,
}: {
  owner_account_id: string;
  client?: PoolClient;
}): Promise<MembershipPackageRecord[]> {
  const { rows } = await getQueryClient(
    client,
  ).query<RawMembershipPackageRecord>(
    `
      SELECT
        id,
        owner_account_id,
        kind,
        membership_class,
        seat_count,
        purchase_id,
        starts_at,
        expires_at,
        metadata,
        created,
        updated
      FROM membership_packages
      WHERE owner_account_id=$1
      ORDER BY created DESC
    `,
    [owner_account_id],
  );
  return rows
    .map((row) => normalizePackageRecord(row))
    .filter((row) => row != null);
}

async function listMembershipPackageAssignmentsByPackage({
  package_ids,
  include_revoked = false,
  client,
}: {
  package_ids: string[];
  include_revoked?: boolean;
  client?: PoolClient;
}): Promise<Map<string, MembershipPackageAssignment[]>> {
  const uniquePackageIds = Array.from(new Set(package_ids));
  const assignmentsByPackage = new Map<string, MembershipPackageAssignment[]>(
    uniquePackageIds.map((packageId) => [packageId, []]),
  );
  if (uniquePackageIds.length === 0) {
    return assignmentsByPackage;
  }
  const { rows } = await getQueryClient(
    client,
  ).query<RawMembershipPackageAssignment>(
    `
      SELECT
        a.id,
        a.package_id,
        a.account_id,
        a.email_address,
        accounts.email_address AS account_email_address,
        a.assigned_by_account_id,
        a.assigned_at,
        a.revoked_at,
        a.metadata,
        g.id AS grant_id,
        g.source AS grant_source,
        g.expires_at AS grant_expires_at,
        g.purchase_id AS grant_purchase_id
      FROM membership_package_assignments a
      LEFT JOIN accounts
        ON accounts.account_id = a.account_id
      LEFT JOIN membership_grants g
        ON g.package_id = a.package_id
       AND g.account_id = a.account_id
       AND g.revoked_at IS NULL
       AND (g.metadata->>'assignment_id' = a.id::text OR g.metadata->>'assignment_id' IS NULL)
      WHERE a.package_id = ANY($1::uuid[])
        AND ($2::boolean OR a.revoked_at IS NULL)
      ORDER BY a.package_id,
               a.assigned_at DESC NULLS LAST,
               a.created DESC NULLS LAST
    `,
    [uniquePackageIds, include_revoked],
  );
  for (const row of rows) {
    assignmentsByPackage
      .get(row.package_id)
      ?.push(normalizeAssignmentRecord(row));
  }
  return assignmentsByPackage;
}

export async function listMembershipPackageAssignments({
  package_id,
  include_revoked = false,
  client,
}: {
  package_id: string;
  include_revoked?: boolean;
  client?: PoolClient;
}): Promise<MembershipPackageAssignment[]> {
  return (
    (
      await listMembershipPackageAssignmentsByPackage({
        package_ids: [package_id],
        include_revoked,
        client,
      })
    ).get(package_id) ?? []
  );
}

export async function listMembershipPackageDetailsForOwner({
  owner_account_id,
  client,
  filter,
}: {
  owner_account_id: string;
  client?: PoolClient;
  filter?: (pkg: MembershipPackageRecord) => boolean;
}): Promise<MembershipPackageDetails[]> {
  const packages = (
    await listMembershipPackagesForOwner({ owner_account_id, client })
  ).filter((pkg) => filter?.(pkg) ?? true);
  const assignmentsByPackage = await listMembershipPackageAssignmentsByPackage({
    package_ids: packages.map(({ id }) => id),
    include_revoked: true,
    client,
  });
  const details: MembershipPackageDetails[] = [];
  for (const pkg of packages) {
    const assignments = assignmentsByPackage.get(pkg.id) ?? [];
    const active_assignment_count = assignments.filter(
      (assignment) => !assignment.revoked_at,
    ).length;
    details.push({
      ...pkg,
      assignments,
      active_assignment_count,
      available_seat_count: Math.max(
        0,
        pkg.seat_count - active_assignment_count,
      ),
    });
  }
  return details;
}

async function getActiveSeatCountAndLimit(
  package_id: string,
  client?: PoolClient,
): Promise<{ activeSeatCount: number; activeSeatLimit: number }> {
  const countResult = await getQueryClient(client).query(
    `
      SELECT
        COUNT(*)::int AS count,
        (
          SELECT seat_count::int
          FROM membership_packages
          WHERE id = $1
        ) AS seat_limit
      FROM membership_package_assignments
      WHERE package_id = $1
        AND revoked_at IS NULL
    `,
    [package_id],
  );
  return {
    activeSeatCount: Number(countResult.rows[0]?.count ?? 0),
    activeSeatLimit: Number(countResult.rows[0]?.seat_limit ?? 0),
  };
}

export async function assignMembershipPackageSeat(
  {
    package_id,
    account_id,
    email_address,
    assigned_by_account_id,
    trusted_admin = false,
    metadata,
    educator_term_initial_assignment = false,
  }: {
    package_id: string;
    account_id?: string;
    email_address?: string;
    assigned_by_account_id: string;
    trusted_admin?: boolean;
    metadata?: Record<string, unknown> | null;
    // Internal only (never exposed through an API): the purchase transaction
    // giving an educator term buyer their own seat.
    educator_term_initial_assignment?: boolean;
  },
  client?: PoolClient,
): Promise<MembershipPackageAssignment> {
  // set when this call reserves a new team seat by email (no account)
  let reservedTeamSeat: { membership_class?: string | null } | undefined;
  const result = await withPackageOwnerWriteFence({
    package_id,
    action: "assign membership package seat",
    recipient_account_id: account_id?.trim() || undefined,
    client,
    fn: async ({ client: dbClient, pkg }) => {
      const pool = getQueryClient(dbClient);
      const normalizedAccountId = `${account_id ?? ""}`.trim() || undefined;
      const normalizedEmailAddress = normalizeEmailAddress(email_address);
      if (!normalizedAccountId && !normalizedEmailAddress) {
        throw Error("account_id or email_address required");
      }
      if (isEducatorTermProduct(pkg)) {
        // An educator term is a personal, fixed-term membership: its one seat
        // goes to the buyer when it is purchased and can never be reassigned.
        const everAssigned = await listMembershipPackageAssignments({
          package_id,
          include_revoked: true,
          client: dbClient,
        });
        if (
          !educator_term_initial_assignment ||
          normalizedEmailAddress ||
          normalizedAccountId !== pkg.owner_account_id ||
          everAssigned.length > 0
        ) {
          throw Error("educator term memberships cannot be reassigned");
        }
      }
      const requestedCourseValidation = await assertValidCourseSeatProject({
        pkg,
        assignment_metadata: metadata,
        account_id: normalizedAccountId,
        email_address: normalizedEmailAddress,
        actor_account_id: assigned_by_account_id,
        trusted_admin,
        client: dbClient,
      });
      if (pkg.expires_at && pkg.expires_at <= new Date()) {
        throw Error("membership package has expired");
      }

      const existing = await listMembershipPackageAssignments({
        package_id,
        include_revoked: false,
        client: dbClient,
      });
      const existingAssignment = existing.find(
        (assignment) =>
          (normalizedAccountId &&
            assignment.account_id === normalizedAccountId) ||
          (normalizedEmailAddress &&
            assignment.email_address === normalizedEmailAddress),
      );
      if (existingAssignment) {
        if (normalizedAccountId) {
          let grantInfo = await getActiveGrantInfoForAssignment({
            package_id,
            account_id: normalizedAccountId,
            assignment_id: existingAssignment.id,
            client: dbClient,
          });
          if (!grantInfo) {
            const mergedMetadata = {
              ...normalizeMetadata(existingAssignment.metadata),
              ...normalizeMetadata(metadata),
            };
            const courseValidation = await assertValidCourseSeatProject({
              pkg,
              assignment_metadata: mergedMetadata,
              account_id: normalizedAccountId,
              email_address: normalizedEmailAddress,
              actor_account_id: assigned_by_account_id,
              trusted_admin,
              client: dbClient,
            });
            grantInfo = await createGrantForAssignment({
              owner_account_id: pkg.owner_account_id,
              package_id,
              account_id: normalizedAccountId,
              assigned_by_account_id,
              assignment_id: existingAssignment.id,
              metadata: mergedMetadata,
              client: dbClient,
            });
            const assignmentMetadata: Record<string, unknown> = {
              ...normalizeMetadata(existingAssignment.metadata),
              ...normalizeMetadata(metadata),
              grant_id: grantInfo.grant_id,
              grant_source: grantInfo.grant_source,
              grant_purchase_id: grantInfo.grant_purchase_id ?? null,
              grant_home_bay_id: grantInfo.grant_home_bay_id,
            };
            await pool.query(
              `
                UPDATE membership_package_assignments
                   SET metadata = $2::jsonb,
                       updated = NOW()
                 WHERE id = $1
              `,
              [existingAssignment.id, assignmentMetadata],
            );
            const project_id = `${assignmentMetadata.project_id ?? ""}`.trim();
            if (pkg.kind === "course" && isValidUUID(project_id)) {
              await syncProjectUsageForAssignment({
                owner_account_id: pkg.owner_account_id,
                package_id,
                assignment_id: existingAssignment.id,
                project_id,
                account_id: normalizedAccountId,
                course_validation: courseValidation,
                client: dbClient,
              });
            }
          }
          const assignment = {
            ...existingAssignment,
            grant_id: grantInfo.grant_id,
            grant_source: grantInfo.grant_source,
            grant_purchase_id: grantInfo.grant_purchase_id ?? undefined,
          };
          await recordMembershipPackageAssignmentMonth({
            pkg,
            assignment,
            client: dbClient,
          });
          return assignment;
        }
        return existingAssignment;
      }
      const { activeSeatCount, activeSeatLimit } =
        await getActiveSeatCountAndLimit(package_id, dbClient);
      if (activeSeatCount >= activeSeatLimit) {
        throw Error("no seats available in membership package");
      }

      const assignment_id = uuid();
      let grantInfo: AssignmentGrantInfo | undefined;
      if (normalizedAccountId) {
        grantInfo = await createGrantForAssignment({
          owner_account_id: pkg.owner_account_id,
          package_id,
          account_id: normalizedAccountId,
          assigned_by_account_id,
          assignment_id,
          metadata,
          client: dbClient,
        });
      }
      const assignmentMetadata = {
        ...normalizeMetadata(metadata),
        ...(grantInfo
          ? {
              grant_id: grantInfo.grant_id,
              grant_source: grantInfo.grant_source,
              grant_purchase_id: grantInfo.grant_purchase_id ?? null,
              grant_home_bay_id: grantInfo.grant_home_bay_id,
            }
          : {}),
      };
      const { rows } = await pool.query<{ assigned_at: Date | string }>(
        `
          INSERT INTO membership_package_assignments
            (id, package_id, account_id, email_address, assigned_by_account_id, assigned_at, metadata, created, updated)
          VALUES
            ($1, $2, $3, $4, $5, NOW(), $6::jsonb, NOW(), NOW())
          RETURNING assigned_at
        `,
        [
          assignment_id,
          package_id,
          normalizedAccountId ?? null,
          normalizedEmailAddress ?? null,
          assigned_by_account_id,
          assignmentMetadata,
        ],
      );
      if (normalizedAccountId) {
        const project_id = `${metadata?.project_id ?? ""}`.trim();
        if (pkg.kind === "course" && isValidUUID(project_id)) {
          await syncProjectUsageForAssignment({
            owner_account_id: pkg.owner_account_id,
            package_id,
            assignment_id,
            project_id,
            account_id: normalizedAccountId,
            course_validation: requestedCourseValidation,
            client: dbClient,
          });
        }
      }
      const assignment = {
        id: assignment_id,
        package_id,
        account_id: normalizedAccountId,
        email_address: normalizedEmailAddress,
        assigned_by_account_id,
        assigned_at: asDate(rows[0]?.assigned_at) ?? new Date(),
        revoked_at: undefined,
        metadata: assignmentMetadata,
        grant_id: grantInfo?.grant_id,
        grant_source: grantInfo?.grant_source,
        grant_purchase_id: grantInfo?.grant_purchase_id,
      };
      if (normalizedAccountId) {
        await recordMembershipPackageAssignmentMonth({
          pkg,
          assignment,
          client: dbClient,
        });
      } else if (pkg.kind === "team" && normalizedEmailAddress) {
        reservedTeamSeat = { membership_class: pkg.membership_class };
      }
      return assignment;
    },
  });
  // After the write fence, and never awaited: the seat is reserved either
  // way, and the assignment's response must not depend on (or reveal) whether
  // the address belongs to an account.  Skipped inside a caller's own
  // transaction, which might still roll back.
  if (reservedTeamSeat && result.email_address && client == null) {
    void notifyReservedSeatBestEffort({
      package_id,
      assignment_id: result.id,
      email_address: result.email_address,
      membership_class: reservedTeamSeat.membership_class,
      assigned_by_account_id,
    });
  }
  return result;
}

export async function revokeMembershipPackageSeat(
  {
    package_id,
    account_id,
    email_address,
    trusted_admin = false,
  }: {
    package_id: string;
    account_id?: string;
    email_address?: string;
    trusted_admin?: boolean;
  },
  client?: PoolClient,
): Promise<boolean> {
  const revoked = await withPackageOwnerWriteFence({
    package_id,
    action: "revoke membership package seat",
    client,
    fn: async ({ client: dbClient, pkg }) => {
      if (isEducatorTermProduct(pkg) && !trusted_admin) {
        throw Error("educator term memberships cannot be revoked by the owner");
      }
      const pool = getQueryClient(dbClient);
      const normalizedAccountId = `${account_id ?? ""}`.trim() || undefined;
      const normalizedEmailAddress = normalizeEmailAddress(email_address);
      if (!normalizedAccountId && !normalizedEmailAddress) {
        throw Error("account_id or email_address required");
      }
      const assignments = await listMembershipPackageAssignments({
        package_id,
        include_revoked: false,
        client: dbClient,
      });
      const assignment = assignments.find(
        (row) =>
          (normalizedAccountId && row.account_id === normalizedAccountId) ||
          (normalizedEmailAddress &&
            row.email_address === normalizedEmailAddress),
      );
      if (!assignment) {
        return false;
      }
      const currentGrantHomeBayId = assignment.account_id
        ? await getHomeBayForAccount(assignment.account_id, dbClient)
        : getConfiguredBayId();
      if (
        assignment.account_id &&
        currentGrantHomeBayId === getConfiguredBayId()
      ) {
        await assertAccountPackageWriteAllowed({
          account_id: assignment.account_id,
          action: "revoke membership package seat grant",
          client: dbClient,
        });
      }
      const { rows } = await pool.query<{ revoked_at: Date | string }>(
        `
          UPDATE membership_package_assignments
          SET revoked_at = NOW(), updated = NOW()
          WHERE id = $1
          RETURNING revoked_at
        `,
        [assignment.id],
      );
      await recordMembershipPackageAssignmentMonth({
        pkg,
        assignment: {
          ...assignment,
          revoked_at: asDate(rows[0]?.revoked_at) ?? new Date(),
        },
        client: dbClient,
      });
      if (assignment.account_id && assignment.grant_id) {
        if (currentGrantHomeBayId === getConfiguredBayId()) {
          await revokeMembershipGrantById(
            {
              account_id: assignment.account_id,
              grant_id: assignment.grant_id,
            },
            dbClient,
          );
        }
        await queueMembershipGrantSyncEffect({
          owner_account_id: pkg.owner_account_id,
          package_id,
          assignment_id: assignment.id,
          desired_payload: {
            desired_state: "revoked",
            account_id: assignment.account_id,
            grant_id: assignment.grant_id,
          },
          client: dbClient,
        });
      }
      const claim_scope_key =
        `${assignment.metadata?.claim_scope_key ?? ""}`.trim() || undefined;
      const claim_identity_key =
        `${assignment.metadata?.claim_identity_key ?? ""}`.trim() || undefined;
      const claim_reservation_id =
        `${assignment.metadata?.claim_reservation_id ?? ""}`.trim() ||
        undefined;
      if (
        assignment.account_id &&
        claim_scope_key &&
        claim_identity_key &&
        pkg.kind === "site"
      ) {
        await queueMembershipClaimIdentitySyncEffect({
          owner_account_id: pkg.owner_account_id,
          package_id,
          assignment_id: assignment.id,
          desired_payload: {
            desired_state: "revoked",
            scope_key: claim_scope_key,
            canonical_identity: claim_identity_key,
            account_id: assignment.account_id,
            assignment_id: assignment.id,
            reservation_id: claim_reservation_id,
          },
          client: dbClient,
        });
      }
      const project_id = `${assignment.metadata?.project_id ?? ""}`.trim();
      if (
        pkg.kind === "course" &&
        isValidUUID(project_id) &&
        assignment.account_id
      ) {
        await syncProjectUsageForAssignment({
          owner_account_id: pkg.owner_account_id,
          package_id,
          assignment_id: assignment.id,
          project_id,
          account_id: null,
          expected_current_usage_account_id: assignment.account_id,
          client: dbClient,
        });
      }
      return true;
    },
  });
  return revoked;
}

export async function listClaimableMembershipPackagesForAccount({
  account_id,
  include_claimed_site_license_pools = false,
  site_only = false,
  client,
}: {
  account_id: string;
  include_claimed_site_license_pools?: boolean;
  site_only?: boolean;
  client?: PoolClient;
}): Promise<ClaimableMembershipPackage[]> {
  const verifiedEmailAddress = await getVerifiedEmailAddressForAccount({
    account_id,
    client,
  });
  const verifiedEmailAddresses =
    verifiedEmailAddress == null ? [] : [verifiedEmailAddress];
  if (verifiedEmailAddresses.length === 0) {
    return [];
  }
  const claimables = await listClaimableMembershipPackagesAcrossCluster({
    account_id,
    include_claimed_site_license_pools,
    site_only,
    verified_email_addresses: verifiedEmailAddresses,
    client,
  });
  return sortClaimableMembershipPackages(
    claimables.map(
      ({ owner_bay_id: _owner_bay_id, ...claimable }) => claimable,
    ),
  );
}

export async function listLocalClaimableMembershipPackagesForVerifiedEmails({
  account_id,
  include_claimed_site_license_pools = false,
  site_only = false,
  verified_email_addresses,
  client,
}: {
  account_id: string;
  include_claimed_site_license_pools?: boolean;
  site_only?: boolean;
  verified_email_addresses: string[];
  client?: PoolClient;
}): Promise<ClaimableMembershipPackage[]> {
  const verifiedEmailAddresses = Array.from(
    new Set(
      verified_email_addresses
        .map((email) => normalizeEmailAddress(email))
        .filter((email): email is string => !!email),
    ),
  );
  if (verifiedEmailAddresses.length === 0) {
    return [];
  }
  const emailSet = new Set(verifiedEmailAddresses);
  const pool = getQueryClient(client);
  const { rows } = await pool.query<RawMembershipPackageRecord>(
    `
      SELECT
        id,
        owner_account_id,
        kind,
        membership_class,
        seat_count,
        purchase_id,
        starts_at,
        expires_at,
        metadata,
        created,
        updated
      FROM membership_packages
      WHERE (starts_at IS NULL OR starts_at <= NOW())
        AND (expires_at IS NULL OR expires_at > NOW())
        AND (NOT $1::boolean OR kind = 'site')
    `,
    [site_only],
  );
  const allPackages = rows
    .map((row) => normalizePackageRecord(row))
    .filter((row): row is MembershipPackageRecord => !!row);
  const assignmentsByPackage = await listMembershipPackageAssignmentsByPackage({
    package_ids: allPackages.map((pkg) => pkg.id),
    include_revoked: false,
    client,
  });
  const termsBySiteLicense = await getSiteLicenseTermsForPackages({
    packages: allPackages.filter((pkg) => pkg.kind === "site"),
    client,
  });
  const getTerms = (pkg: MembershipPackageRecord): RawSiteLicenseTerms => {
    const siteLicenseId = getPackageStringMetadata(pkg, "site_license_id");
    return siteLicenseId ? (termsBySiteLicense.get(siteLicenseId) ?? {}) : {};
  };
  const claimables = new Map<string, ClaimableMembershipPackage>();
  const claimIdentityCache = new Map<
    string,
    { account_id?: string | null } | null
  >();
  for (const pkg of allPackages) {
    const assignments = assignmentsByPackage.get(pkg.id) ?? [];
    const accountAssignment = assignments.find(
      (assignment) => assignment.account_id === account_id,
    );
    const active_assignment_count = assignments.filter(
      (assignment) => !assignment.revoked_at,
    ).length;
    const available_seat_count = Math.max(
      0,
      pkg.seat_count - active_assignment_count,
    );
    if (accountAssignment != null) {
      if (include_claimed_site_license_pools && pkg.kind === "site") {
        const matchedEmailAddress =
          accountAssignment.email_address &&
          emailSet.has(accountAssignment.email_address)
            ? accountAssignment.email_address
            : verifiedEmailAddresses[0];
        const terms = getTerms(pkg);
        claimables.set(pkg.id, {
          package_id: pkg.id,
          assignment_id: accountAssignment.id,
          kind: pkg.kind,
          membership_class: pkg.membership_class,
          owner_account_id: pkg.owner_account_id,
          starts_at: pkg.starts_at,
          expires_at: pkg.expires_at ?? null,
          available_seat_count,
          matched_email_address: matchedEmailAddress,
          reason: "domain-match",
          requires_approval: packageRequiresApproval(pkg),
          site_license_id: getPackageStringMetadata(pkg, "site_license_id"),
          site_license_name: terms.name ?? null,
          organization_name: terms.organization_name ?? null,
          pool_name: getPackageStringMetadata(pkg, "pool_name"),
          pool_description: getPackageStringMetadata(pkg, "pool_description"),
          verification_policy: getPackageStringMetadata(
            pkg,
            "verification_policy",
          ) as ClaimableMembershipPackage["verification_policy"],
          exclusive_group: getPackageStringMetadata(pkg, "exclusive_group"),
          seat_status: "claimed",
          custom_terms_url: terms.custom_terms_url ?? null,
          custom_policy_url: terms.custom_policy_url ?? null,
          terms_version_label: terms.terms_version_label ?? null,
          requires_terms_acceptance: requiresTermsAcceptance(terms),
          metadata: normalizeMetadata(pkg.metadata),
        });
      }
      continue;
    }
    for (const assignment of assignments) {
      if (
        assignment.account_id == null &&
        assignment.email_address &&
        emailSet.has(assignment.email_address)
      ) {
        const terms = getTerms(pkg);
        claimables.set(pkg.id, {
          package_id: pkg.id,
          assignment_id: assignment.id,
          kind: pkg.kind,
          membership_class: pkg.membership_class,
          owner_account_id: pkg.owner_account_id,
          starts_at: pkg.starts_at,
          expires_at: pkg.expires_at ?? null,
          available_seat_count,
          matched_email_address: assignment.email_address,
          reason: "email-assignment",
          requires_approval: packageRequiresApproval(pkg),
          site_license_id: getPackageStringMetadata(pkg, "site_license_id"),
          site_license_name: terms.name ?? null,
          organization_name: terms.organization_name ?? null,
          pool_name: getPackageStringMetadata(pkg, "pool_name"),
          pool_description: getPackageStringMetadata(pkg, "pool_description"),
          verification_policy: getPackageStringMetadata(
            pkg,
            "verification_policy",
          ) as ClaimableMembershipPackage["verification_policy"],
          exclusive_group: getPackageStringMetadata(pkg, "exclusive_group"),
          seat_status: "claimable",
          custom_terms_url: terms.custom_terms_url ?? null,
          custom_policy_url: terms.custom_policy_url ?? null,
          terms_version_label: terms.terms_version_label ?? null,
          requires_terms_acceptance: requiresTermsAcceptance(terms),
          metadata: normalizeMetadata(pkg.metadata),
          ...(pkg.kind === "course"
            ? {
                course_assignment_context: getCourseAssignmentContext(
                  assignment.metadata,
                ),
              }
            : {}),
        });
      }
    }
    if (
      !claimables.has(pkg.id) &&
      available_seat_count > 0 &&
      pkg.kind === "site"
    ) {
      const eligibility =
        await resolveSiteLicensePoolEmailEligibilityForPackage({
          pkg,
          verified_email_address: verifiedEmailAddresses[0],
          terms: getTerms(pkg),
          client,
        });
      if (eligibility.matched_email_address == null) {
        continue;
      }
      const matchedEmailAddress = eligibility.matched_email_address;
      if (matchedEmailAddress) {
        const claimDescriptor = getInstitutionalClaimDescriptorForEmail({
          pkg,
          matched_email_address: matchedEmailAddress,
          effective_domains: eligibility.effective_domains,
        });
        const claimIdentityKey =
          claimDescriptor == null
            ? null
            : `${claimDescriptor.scope_key}\u0000${claimDescriptor.canonical_identity}`;
        let blocked = false;
        if (claimDescriptor != null && claimIdentityKey != null) {
          if (!claimIdentityCache.has(claimIdentityKey)) {
            const currentClaim = await getMembershipClaimIdentity({
              scope_key: claimDescriptor.scope_key,
              canonical_identity: claimDescriptor.canonical_identity,
            });
            claimIdentityCache.set(claimIdentityKey, currentClaim);
          }
          const currentClaim = claimIdentityCache.get(claimIdentityKey) ?? null;
          blocked =
            currentClaim != null &&
            (currentClaim.account_id !== account_id ||
              getSiteLicenseId(pkg.metadata) == null);
        }
        if (blocked) {
          continue;
        }
        const pendingRequest =
          packageRequiresApproval(pkg) && claimDescriptor != null
            ? await getPendingSiteLicensePoolRequestForAccount({
                pkg,
                account_id,
                canonical_identity: claimDescriptor.canonical_identity,
                client,
              })
            : undefined;
        const terms = eligibility.terms;
        claimables.set(pkg.id, {
          package_id: pkg.id,
          kind: pkg.kind,
          membership_class: pkg.membership_class,
          owner_account_id: pkg.owner_account_id,
          starts_at: pkg.starts_at,
          expires_at: pkg.expires_at ?? null,
          available_seat_count,
          matched_email_address: matchedEmailAddress,
          reason: "domain-match",
          requires_approval: packageRequiresApproval(pkg),
          site_license_id: getPackageStringMetadata(pkg, "site_license_id"),
          site_license_name: terms.name ?? null,
          organization_name: terms.organization_name ?? null,
          pool_name: getPackageStringMetadata(pkg, "pool_name"),
          pool_description: getPackageStringMetadata(pkg, "pool_description"),
          verification_policy: getPackageStringMetadata(
            pkg,
            "verification_policy",
          ) as ClaimableMembershipPackage["verification_policy"],
          exclusive_group: getPackageStringMetadata(pkg, "exclusive_group"),
          pending_request_id: pendingRequest?.id,
          pending_request_state:
            pendingRequest?.state as ClaimableMembershipPackage["pending_request_state"],
          seat_status: pendingRequest ? "pending" : "claimable",
          custom_terms_url: terms.custom_terms_url ?? null,
          custom_policy_url: terms.custom_policy_url ?? null,
          terms_version_label: terms.terms_version_label ?? null,
          requires_terms_acceptance: requiresTermsAcceptance(terms),
          metadata: normalizeMetadata(pkg.metadata),
        });
      }
    }
  }
  return sortClaimableMembershipPackages(Array.from(claimables.values()));
}

async function listClaimableMembershipPackagesAcrossCluster({
  account_id,
  include_claimed_site_license_pools = false,
  site_only = false,
  verified_email_addresses,
  client,
}: {
  account_id: string;
  include_claimed_site_license_pools?: boolean;
  site_only?: boolean;
  verified_email_addresses: string[];
  client?: PoolClient;
}): Promise<ClaimableMembershipPackageWithBay[]> {
  const claimables = new Map<string, ClaimableMembershipPackageWithBay>();
  const addClaimables = (
    rows: ClaimableMembershipPackage[],
    owner_bay_id: string,
    include?: (row: ClaimableMembershipPackage) => boolean,
  ) => {
    for (const row of rows) {
      if (include != null && !include(row)) {
        continue;
      }
      claimables.set(row.package_id, { ...row, owner_bay_id });
    }
  };
  const seedBayId = getSeedBayId();
  if (!site_only || isSeedBay()) {
    addClaimables(
      await listLocalClaimableMembershipPackagesForVerifiedEmails({
        account_id,
        include_claimed_site_license_pools,
        site_only,
        verified_email_addresses,
        client,
      }),
      getConfiguredBayId(),
      (row) =>
        site_only ? row.kind === "site" : row.kind !== "site" || isSeedBay(),
    );
  }
  if (!isSeedBay()) {
    const seedRows = await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: seedBayId,
    }).getClaimableMembershipPackages({
      account_id,
      include_claimed_site_license_pools,
      site_only,
      verified_email_addresses,
    });
    // The seed owns every site license, and is also an ordinary bay owning
    // team and course packages (the loop below skips it).
    addClaimables(
      seedRows,
      seedBayId,
      (row) => !site_only || row.kind === "site",
    );
  }
  if (site_only) {
    return sortClaimableMembershipPackages(Array.from(claimables.values()));
  }
  for (const bay_id of getConfiguredClusterBayIdsForStaticEnumerationOnly()) {
    if (bay_id === getConfiguredBayId() || bay_id === seedBayId) continue;
    const remoteRows = await createInterBayAccountLocalClient({
      client: getInterBayFabricClient(),
      dest_bay: bay_id,
    }).getClaimableMembershipPackages({
      account_id,
      include_claimed_site_license_pools,
      verified_email_addresses,
    });
    addClaimables(remoteRows, bay_id, (row) => row.kind !== "site");
  }
  return sortClaimableMembershipPackages(Array.from(claimables.values()));
}

export async function claimCourseMembershipPackageSeatsForAcceptedInvite({
  account_id,
  invited_email_address,
  course_project_id,
  student_project_id,
  student_id,
  client,
}: {
  account_id: string;
  invited_email_address: string;
  course_project_id: string;
  student_project_id: string;
  student_id: string;
  client?: PoolClient;
}): Promise<MembershipPackageAssignment[]> {
  for (const [name, value] of Object.entries({
    account_id,
    course_project_id,
    student_project_id,
    student_id,
  })) {
    if (!isValidUUID(value)) {
      throw Error(`invalid ${name}`);
    }
  }
  const invitedEmailAddress = normalizeEmailAddress(invited_email_address);
  if (!invitedEmailAddress) {
    throw Error("invited_email_address required");
  }
  const claimables = await listClaimableMembershipPackagesAcrossCluster({
    account_id,
    verified_email_addresses: [invitedEmailAddress],
    client,
  });
  const matching = claimables.filter((claimable) => {
    const context = claimable.course_assignment_context;
    return (
      claimable.kind === "course" &&
      claimable.reason === "email-assignment" &&
      context?.course_project_id === course_project_id &&
      context.project_id === student_project_id &&
      context.student_id === student_id
    );
  });
  return await Promise.all(
    matching.map(async ({ package_id, owner_bay_id }) => {
      if (owner_bay_id === getConfiguredBayId()) {
        return await claimMembershipPackageSeatWithVerifiedEmailsOnLocalBay({
          package_id,
          account_id,
          verified_email_addresses: [invitedEmailAddress],
          client,
        });
      }
      return await createInterBayAccountLocalClient({
        client: getInterBayFabricClient(),
        dest_bay: owner_bay_id,
      }).claimMembershipPackageSeat({
        package_id,
        account_id,
        verified_email_addresses: [invitedEmailAddress],
      });
    }),
  );
}

export async function resolveClaimableMembershipPackageOwnerBay({
  package_id,
  account_id,
  verified_email_addresses,
  client,
}: {
  package_id: string;
  account_id: string;
  verified_email_addresses: string[];
  client?: PoolClient;
}): Promise<string | undefined> {
  const claimables = await listClaimableMembershipPackagesAcrossCluster({
    account_id,
    verified_email_addresses,
    client,
  });
  return claimables.find((row) => row.package_id === package_id)?.owner_bay_id;
}

export async function claimMembershipPackageSeatWithVerifiedEmailsOnLocalBay({
  package_id,
  account_id,
  verified_email_addresses,
  accepted_terms,
  client,
}: {
  package_id: string;
  account_id: string;
  verified_email_addresses: string[];
  accepted_terms?: boolean;
  client?: PoolClient;
}): Promise<MembershipPackageAssignment> {
  let reservedInstitutionalClaim:
    | (InstitutionalClaimDescriptor & {
        reservation_id: string;
      })
    | undefined;
  try {
    return await withPackageOwnerWriteFence({
      package_id,
      action: "claim membership package seat",
      recipient_account_id: account_id,
      client,
      fn: async ({ client: dbClient, pkg }) => {
        const pool = getQueryClient(dbClient);
        if (pkg.expires_at && pkg.expires_at <= new Date()) {
          throw Error("membership package has expired");
        }
        if (packageRequiresApproval(pkg)) {
          throw Error("this site-license pool requires manager approval");
        }
        const siteLicenseEligibility =
          pkg.kind === "site"
            ? await resolveSiteLicensePoolEmailEligibilityForPackage({
                pkg,
                verified_email_address: verified_email_addresses[0],
                client: dbClient,
              })
            : undefined;
        const terms =
          siteLicenseEligibility?.terms ??
          (await getSiteLicenseTermsForPackage({
            pkg,
            client: dbClient,
          }));
        assertTermsAccepted({ terms, accepted_terms });
        const verifiedEmailAddresses = Array.from(
          new Set(
            verified_email_addresses
              .map((email) => normalizeEmailAddress(email))
              .filter((email): email is string => !!email),
          ),
        );
        if (verifiedEmailAddresses.length === 0) {
          throw Error("verify an email address before claiming this package");
        }
        const assignments = await listMembershipPackageAssignments({
          package_id,
          include_revoked: false,
          client: dbClient,
        });
        const existing = assignments.find(
          (assignment) => assignment.account_id === account_id,
        );
        if (existing) {
          return existing;
        }
        const siteLicenseId =
          pkg.kind === "site" ? getSiteLicenseId(pkg.metadata) : undefined;
        async function replaceExistingSiteLicenseSeats() {
          if (!siteLicenseId) {
            return;
          }
          await cancelPendingSiteLicensePoolRequestsForAccount({
            site_license_id: siteLicenseId,
            account_id,
            reviewer_account_id: account_id,
            review_note: "Canceled by direct site-license seat claim.",
            client: dbClient,
          });
          await revokeOtherActiveSiteLicenseAssignmentsForAccount({
            site_license_id: siteLicenseId,
            account_id,
            keep_package_id: package_id,
            client: dbClient,
          });
        }
        const emailSet = new Set(verifiedEmailAddresses);
        const pendingAssignment = assignments.find(
          (assignment) =>
            assignment.account_id == null &&
            assignment.email_address &&
            emailSet.has(assignment.email_address),
        );
        const pendingClaimDescriptor =
          pendingAssignment?.email_address == null
            ? undefined
            : getInstitutionalClaimDescriptorForEmail({
                pkg,
                matched_email_address: pendingAssignment.email_address,
              });
        if (pendingAssignment && pkg.kind === "site") {
          await replaceExistingSiteLicenseSeats();
        }
        if (pendingClaimDescriptor != null) {
          const reserved = await reserveMembershipClaimIdentity({
            scope_key: pendingClaimDescriptor.scope_key,
            scope_kind: pendingClaimDescriptor.scope_kind,
            canonical_identity: pendingClaimDescriptor.canonical_identity,
            account_id,
            reservation_id: uuid(),
            matched_email_address: pendingClaimDescriptor.matched_email_address,
            claimed_domain: pendingClaimDescriptor.claimed_domain,
            metadata: {
              package_kind: pkg.kind,
              package_id,
            },
            client: dbClient,
          });
          reservedInstitutionalClaim = {
            ...pendingClaimDescriptor,
            reservation_id: reserved.reservation_id,
          };
        }
        if (pendingAssignment) {
          const baseMetadata = {
            ...normalizeMetadata(pendingAssignment.metadata),
            ...getSiteLicenseAffiliationMetadata({
              pkg,
              matched_email_address: pendingAssignment.email_address!,
              site_license: terms,
            }),
          };
          const courseValidation = await assertValidCourseSeatProject({
            pkg,
            assignment_metadata: baseMetadata,
            account_id,
            email_address: pendingAssignment.email_address ?? undefined,
            verified_account_email_addresses: verifiedEmailAddresses,
            // The package owner is the stable project authority. An admin who
            // originally reserved the seat may not be an admin on this bay.
            actor_account_id: pkg.owner_account_id,
            client: dbClient,
          });
          const grantInfo = await createGrantForAssignment({
            owner_account_id: pkg.owner_account_id,
            package_id,
            account_id,
            assigned_by_account_id:
              pendingAssignment.assigned_by_account_id ?? null,
            assignment_id: pendingAssignment.id,
            metadata: baseMetadata,
            client: dbClient,
          });
          const nextMetadata = {
            ...baseMetadata,
            grant_id: grantInfo.grant_id,
            grant_source: grantInfo.grant_source,
            grant_purchase_id: grantInfo.grant_purchase_id ?? null,
            grant_home_bay_id: grantInfo.grant_home_bay_id,
            claimed_at: new Date().toISOString(),
            ...(reservedInstitutionalClaim
              ? {
                  claim_scope_key: reservedInstitutionalClaim.scope_key,
                  claim_scope_kind: reservedInstitutionalClaim.scope_kind,
                  claim_identity_key:
                    reservedInstitutionalClaim.canonical_identity,
                  claim_reservation_id:
                    reservedInstitutionalClaim.reservation_id,
                }
              : {}),
          };
          await pool.query(
            `
              UPDATE membership_package_assignments
              SET account_id = $2,
                  metadata = $3::jsonb,
                  updated = NOW()
              WHERE id = $1
            `,
            [pendingAssignment.id, account_id, nextMetadata],
          );
          if (reservedInstitutionalClaim) {
            await queueMembershipClaimIdentitySyncEffect({
              owner_account_id: pkg.owner_account_id,
              package_id,
              assignment_id: pendingAssignment.id,
              desired_payload: {
                desired_state: "active",
                scope_key: reservedInstitutionalClaim.scope_key,
                scope_kind: reservedInstitutionalClaim.scope_kind,
                canonical_identity:
                  reservedInstitutionalClaim.canonical_identity,
                reservation_id: reservedInstitutionalClaim.reservation_id,
                account_id,
                package_id,
                assignment_id: pendingAssignment.id,
                grant_id: grantInfo.grant_id,
                matched_email_address:
                  reservedInstitutionalClaim.matched_email_address,
                claimed_domain: reservedInstitutionalClaim.claimed_domain,
                metadata: {
                  package_kind: pkg.kind,
                },
              },
              client: dbClient,
            });
          }
          const project_id =
            `${pendingAssignment.metadata?.project_id ?? ""}`.trim();
          if (pkg.kind === "course" && isValidUUID(project_id)) {
            await syncProjectUsageForAssignment({
              owner_account_id: pkg.owner_account_id,
              package_id,
              assignment_id: pendingAssignment.id,
              project_id,
              account_id,
              course_validation: courseValidation,
              client: dbClient,
            });
          }
          const assignment = {
            ...pendingAssignment,
            account_id,
            metadata: nextMetadata,
            grant_id: grantInfo.grant_id,
            grant_source: grantInfo.grant_source,
            grant_purchase_id: grantInfo.grant_purchase_id,
          };
          await recordMembershipPackageAssignmentMonth({
            pkg,
            assignment,
            client: dbClient,
          });
          return assignment;
        }

        if (pkg.kind !== "site") {
          throw Error("no claimable seat found for this account");
        }
        const matchedEmailAddress =
          siteLicenseEligibility?.matched_email_address;
        if (!matchedEmailAddress) {
          throw Error("no verified email matches this package");
        }
        const institutionalClaim = getInstitutionalClaimDescriptorForEmail({
          pkg,
          matched_email_address: matchedEmailAddress,
          effective_domains: siteLicenseEligibility.effective_domains,
        });
        if (institutionalClaim == null) {
          throw Error("no claimable seat found for this account");
        }
        await replaceExistingSiteLicenseSeats();
        const reserved = await reserveMembershipClaimIdentity({
          scope_key: institutionalClaim.scope_key,
          scope_kind: institutionalClaim.scope_kind,
          canonical_identity: institutionalClaim.canonical_identity,
          account_id,
          reservation_id: uuid(),
          matched_email_address: institutionalClaim.matched_email_address,
          claimed_domain: institutionalClaim.claimed_domain,
          metadata: {
            package_kind: pkg.kind,
            package_id,
          },
          client: dbClient,
        });
        reservedInstitutionalClaim = {
          ...institutionalClaim,
          reservation_id: reserved.reservation_id,
        };
        const claimed = await assignMembershipPackageSeat(
          {
            package_id,
            account_id,
            email_address: matchedEmailAddress,
            assigned_by_account_id: pkg.owner_account_id,
            metadata: {
              claimed_from_domain: matchedEmailAddress.split("@")[1],
              claimed_email_address: matchedEmailAddress,
              ...getSiteLicenseAffiliationMetadata({
                pkg,
                matched_email_address: matchedEmailAddress,
                site_license: terms,
              }),
              ...getTermsAcceptanceMetadata({ terms, accepted_terms }),
              claim_scope_key: reservedInstitutionalClaim.scope_key,
              claim_scope_kind: reservedInstitutionalClaim.scope_kind,
              claim_identity_key: reservedInstitutionalClaim.canonical_identity,
              claim_reservation_id: reservedInstitutionalClaim.reservation_id,
            },
          },
          dbClient,
        );
        await queueMembershipClaimIdentitySyncEffect({
          owner_account_id: pkg.owner_account_id,
          package_id,
          assignment_id: claimed.id,
          desired_payload: {
            desired_state: "active",
            scope_key: reservedInstitutionalClaim.scope_key,
            scope_kind: reservedInstitutionalClaim.scope_kind,
            canonical_identity: reservedInstitutionalClaim.canonical_identity,
            reservation_id: reservedInstitutionalClaim.reservation_id,
            account_id,
            package_id,
            assignment_id: claimed.id,
            grant_id: claimed.grant_id ?? null,
            matched_email_address:
              reservedInstitutionalClaim.matched_email_address,
            claimed_domain: reservedInstitutionalClaim.claimed_domain,
            metadata: {
              package_kind: pkg.kind,
            },
          },
          client: dbClient,
        });
        return claimed;
      },
    });
  } catch (err) {
    if (reservedInstitutionalClaim) {
      await revokeMembershipClaimIdentity({
        scope_key: reservedInstitutionalClaim.scope_key,
        canonical_identity: reservedInstitutionalClaim.canonical_identity,
        account_id,
        reservation_id: reservedInstitutionalClaim.reservation_id,
      }).catch(() => undefined);
    }
    throw err;
  }
}

export async function claimMembershipPackageSeat({
  package_id,
  account_id,
  accepted_terms,
  client,
}: {
  package_id: string;
  account_id: string;
  accepted_terms?: boolean;
  client?: PoolClient;
}): Promise<MembershipPackageAssignment> {
  const verifiedEmailAddress = await getVerifiedEmailAddressForAccount({
    account_id,
    client,
  });
  const verifiedEmailAddresses =
    verifiedEmailAddress == null ? [] : [verifiedEmailAddress];
  if (verifiedEmailAddresses.length === 0) {
    throw Error("verify an email address before claiming this package");
  }
  const claimables = await listClaimableMembershipPackagesAcrossCluster({
    account_id,
    verified_email_addresses: verifiedEmailAddresses,
    client,
  });
  const claimable = claimables.find((row) => row.package_id === package_id);
  if (!claimable) {
    throw Error("no claimable seat found for this account");
  }
  if (claimable.owner_bay_id === getConfiguredBayId()) {
    return await claimMembershipPackageSeatWithVerifiedEmailsOnLocalBay({
      package_id,
      account_id,
      verified_email_addresses: verifiedEmailAddresses,
      accepted_terms,
      client,
    });
  }
  return await createInterBayAccountLocalClient({
    client: getInterBayFabricClient(),
    dest_bay: claimable.owner_bay_id,
  }).claimMembershipPackageSeat({
    package_id,
    account_id,
    verified_email_addresses: verifiedEmailAddresses,
    accepted_terms,
  });
}
