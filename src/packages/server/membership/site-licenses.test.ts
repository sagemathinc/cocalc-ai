/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getPool from "@cocalc/database/pool";
import { after, before } from "@cocalc/server/test";
import {
  createTestAccount,
  createTestMembershipTier,
} from "@cocalc/server/purchases/test-data";
import dayjs from "dayjs";
import { uuid } from "@cocalc/util/misc";
import {
  assignMembershipPackageSeat,
  claimMembershipPackageSeat,
  claimMembershipPackageSeatWithVerifiedEmailsOnLocalBay,
  listClaimableMembershipPackagesForAccount,
  listMembershipPackageAssignments,
} from "./packages";
import { resolveMembershipForAccount } from "./resolve";
import { activateMembershipClaimIdentityDirect } from "./claim-directory";
import * as recipientDeletion from "./recipient-deletion";
import { runMembershipSideEffectsPass } from "./side-effects";
import { runSiteLicenseAffiliationReleaseMaintenancePass } from "./site-license-affiliation-maintenance";
import {
  addSiteLicensePool,
  adminProvisionSiteLicense,
  archiveSiteLicensePool,
  assignSiteLicensePoolSeat,
  cancelSiteLicensePoolRequest,
  cleanupSiteLicenseAccessForAccountDeletionOnSeed,
  getVerifiedEmailAddressesForAccount,
  isSiteLicenseProvisionRejected,
  getSiteLicenseAffiliationReverificationStatusForAccount,
  getSiteLicenseOverview,
  listSiteLicenseAffiliationReverificationSeats,
  listSiteLicenseOverviews,
  releaseGraceExpiredSiteLicenseAffiliationSeats,
  releaseSiteLicensePoolSeat,
  requestSiteLicensePool,
  refreshSiteLicenseAffiliationVerificationForAccount,
  removeSiteLicenseManager,
  reviewSiteLicensePoolRequest,
  revokeSiteLicensePoolSeat,
  setSiteLicenseManager,
  updateSiteLicense,
  updateSiteLicensePool,
} from "./site-licenses";

beforeAll(async () => {
  await before({ noConat: true });
}, 15000);

afterAll(after);

describe("site license seat pools", () => {
  const studentTier = `student-tier-${uuid()}`;
  const instructorTier = `instructor-tier-${uuid()}`;
  const researcherTier = `researcher-tier-${uuid()}`;

  beforeAll(async () => {
    await createTestMembershipTier({
      id: studentTier,
      priority: 10,
      price_yearly: 100,
    });
    await createTestMembershipTier({
      id: instructorTier,
      priority: 20,
      price_yearly: 200,
    });
    await createTestMembershipTier({
      id: researcherTier,
      priority: 30,
      price_yearly: 300,
    });
  });

  async function markAdmin(account_id: string) {
    await getPool().query(
      "UPDATE accounts SET groups=ARRAY['admin']::text[] WHERE account_id=$1",
      [account_id],
    );
  }

  async function markVerifiedEmail(account_id: string, email_address: string) {
    await getPool().query(
      `UPDATE accounts
       SET email_address=$2,
           email_address_verified=$3::jsonb
       WHERE account_id=$1`,
      [
        account_id,
        email_address,
        { [email_address]: new Date().toISOString() },
      ],
    );
  }

  async function setAccountHomeBay(account_id: string, home_bay_id: string) {
    await getPool().query(
      "UPDATE accounts SET home_bay_id=$2 WHERE account_id=$1",
      [account_id, home_bay_id],
    );
  }

  async function provisionSiteLicenseForTest(
    opts: Parameters<typeof adminProvisionSiteLicense>[0],
  ) {
    const overview = await adminProvisionSiteLicense(opts);
    if (!opts.owner_account_id || opts.trusted_admin) {
      return overview;
    }
    return await setSiteLicenseManager({
      actor_account_id: opts.actor_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: opts.owner_account_id,
      role: "manager",
    });
  }

  it("only returns the account email when it is verified", async () => {
    const account_id = uuid();
    await createTestAccount(account_id);
    await getPool().query(
      `UPDATE accounts
       SET email_address=$2,
           email_address_verified=$3::jsonb
       WHERE account_id=$1`,
      [
        account_id,
        "student@example.edu",
        {
          "student@example.edu": false,
          "Verified@Example.edu": new Date().toISOString(),
        },
      ],
    );

    await expect(
      getVerifiedEmailAddressesForAccount(account_id),
    ).resolves.toEqual([]);

    await getPool().query(
      `UPDATE accounts
       SET email_address_verified=$2::jsonb
       WHERE account_id=$1`,
      [
        account_id,
        {
          "student@example.edu": new Date().toISOString(),
          "verified@example.edu": new Date().toISOString(),
        },
      ],
    );
    await expect(
      getVerifiedEmailAddressesForAccount(account_id),
    ).resolves.toEqual(["student@example.edu"]);
  });

  it("combines license and pool domains without copying shared domains", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const existing_account_id = uuid();
    const old_domain_account_id = uuid();
    const pool_domain_account_id = uuid();
    const new_domain_account_id = uuid();
    const licenseDomain = `shared-${uuid().slice(0, 8)}.edu`;
    const poolDomain = `research-${uuid().slice(0, 8)}.edu`;
    const replacementDomain = `replacement-${uuid().slice(0, 8)}.edu`;
    for (const accountId of [
      admin_account_id,
      owner_account_id,
      existing_account_id,
      old_domain_account_id,
      pool_domain_account_id,
      new_domain_account_id,
    ]) {
      await createTestAccount(accountId);
    }
    await markAdmin(admin_account_id);
    await markVerifiedEmail(existing_account_id, `existing@${licenseDomain}`);
    await markVerifiedEmail(
      old_domain_account_id,
      `old-domain@${licenseDomain}`,
    );
    await markVerifiedEmail(pool_domain_account_id, `researcher@${poolDomain}`);
    await markVerifiedEmail(
      new_domain_account_id,
      `new-domain@${replacementDomain}`,
    );

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Dynamic Domains Campus",
      organization_name: "Example University",
      allowed_domains: [licenseDomain],
      pools: [
        {
          pool_name: "Researchers",
          membership_class: researcherTier,
          seat_count: 10,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "research",
          allowed_domains: [poolDomain],
        },
      ],
    });
    const researchPool = overview.pools[0]!;
    expect(researchPool.metadata?.allowed_domains).toEqual([poolDomain]);
    for (const accountId of [
      existing_account_id,
      old_domain_account_id,
      pool_domain_account_id,
    ]) {
      await expect(
        listClaimableMembershipPackagesForAccount({ account_id: accountId }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ package_id: researchPool.id }),
        ]),
      );
    }

    await claimMembershipPackageSeat({
      package_id: researchPool.id,
      account_id: existing_account_id,
    });
    await updateSiteLicense({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      allowed_domains: [replacementDomain],
    });

    await expect(
      listClaimableMembershipPackagesForAccount({
        account_id: old_domain_account_id,
      }),
    ).resolves.not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ package_id: researchPool.id }),
      ]),
    );
    for (const accountId of [pool_domain_account_id, new_domain_account_id]) {
      await expect(
        listClaimableMembershipPackagesForAccount({ account_id: accountId }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ package_id: researchPool.id }),
        ]),
      );
    }
    await expect(
      resolveMembershipForAccount(existing_account_id),
    ).resolves.toMatchObject({
      class: researcherTier,
      source: "grant",
    });
  });

  it("rejects site-license pools that reference missing membership tiers", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await markAdmin(admin_account_id);

    await expect(
      adminProvisionSiteLicense({
        actor_account_id: admin_account_id,
        owner_account_id,
        name: "Invalid Tier License",
        organization_name: "Example University",
        allowed_domains: [`missing-tier-${uuid().slice(0, 8)}.edu`],
        pools: [
          {
            pool_name: "Students",
            membership_class: `missing-tier-${uuid()}`,
            seat_count: 20,
            requires_approval: false,
            verification_policy: "email-domain",
          },
        ],
      }),
    ).rejects.toThrow(/membership tier not found or disabled/);
  });

  it("stores site licenses on the seed bay and lets the owner manage them", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const requester_account_id = uuid();
    const domain = `owner-manager-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(requester_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(requester_account_id, `instructor@${domain}`);

    const overview = await adminProvisionSiteLicense({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Ownerless Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 10,
          requires_approval: true,
          verification_policy: "email-domain",
        },
      ],
    });

    expect(overview.site_license).toEqual(
      expect.objectContaining({
        bay_id: "bay-0",
        owner_account_id,
      }),
    );
    expect(overview.managers).toEqual([]);
    await expect(
      getSiteLicenseOverview({
        account_id: owner_account_id,
        site_license_id: overview.site_license.id,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        site_license: expect.objectContaining({
          owner_account_id,
        }),
        managers: [],
        viewer_role: "manager",
      }),
    );

    const instructorPool = overview.pools.find(
      ({ membership_class }) => membership_class === instructorTier,
    )!;
    const request = await requestSiteLicensePool({
      account_id: requester_account_id,
      package_id: instructorPool.id,
    });
    const ownerNotice = await getPool().query(
      `SELECT t.target_account_id
         FROM notification_targets t
        WHERE t.dedupe_key=$1`,
      [`site-license-pool-request:${request.id}:created:${owner_account_id}`],
    );
    expect(ownerNotice.rows).toEqual([{ target_account_id: owner_account_id }]);
    await expect(
      reviewSiteLicensePoolRequest({
        actor_account_id: owner_account_id,
        request_id: request.id,
        action: "approve",
      }),
    ).resolves.toEqual(expect.objectContaining({ state: "approved" }));
  });

  it("lets a responsible owner approve their own pool request", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const domain = `owner-review-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(owner_account_id, `owner@${domain}`);

    const overview = await adminProvisionSiteLicense({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Owner Review Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 20,
          requires_approval: true,
          verification_policy: "manager-approval",
        },
      ],
    });
    expect(overview.managers).toEqual([]);

    const request = await requestSiteLicensePool({
      account_id: owner_account_id,
      package_id: overview.pools[0]!.id,
    });
    await expect(
      reviewSiteLicensePoolRequest({
        actor_account_id: owner_account_id,
        request_id: request.id,
        action: "approve",
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        account_id: owner_account_id,
        reviewer_account_id: owner_account_id,
        state: "approved",
      }),
    );

    await expect(
      listMembershipPackageAssignments({
        package_id: overview.pools[0]!.id,
        include_revoked: false,
      }),
    ).resolves.toEqual([
      expect.objectContaining({ account_id: owner_account_id }),
    ]);
  });

  it("lists site licenses for admins, responsible owners, and delegated managers", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const outsider_account_id = uuid();
    const domain = `list-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(outsider_account_id);
    await markAdmin(admin_account_id);

    const overview = await adminProvisionSiteLicense({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Visible Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
        },
      ],
    });

    await expect(
      listSiteLicenseOverviews({
        account_id: admin_account_id,
        admin: true,
      }),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          site_license: expect.objectContaining({
            id: overview.site_license.id,
          }),
          viewer_role: "admin",
        }),
      ]),
    );
    await expect(
      listSiteLicenseOverviews({
        account_id: owner_account_id,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        site_license: expect.objectContaining({
          id: overview.site_license.id,
        }),
        viewer_role: "manager",
      }),
    ]);
    await expect(
      listSiteLicenseOverviews({
        account_id: outsider_account_id,
      }),
    ).resolves.toEqual([]);

    await setSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: owner_account_id,
      role: "viewer",
    });

    await expect(
      listSiteLicenseOverviews({
        account_id: owner_account_id,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        site_license: expect.objectContaining({
          id: overview.site_license.id,
        }),
        viewer_role: "manager",
      }),
    ]);
  });

  it("lets site-license managers revoke active pool seats", async () => {
    const admin_account_id = uuid();
    const manager_account_id = uuid();
    const viewer_account_id = uuid();
    const student_account_id = uuid();
    const domain = `manager-revoke-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(manager_account_id);
    await createTestAccount(viewer_account_id);
    await createTestAccount(student_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${domain}`);

    const overview = await adminProvisionSiteLicense({
      actor_account_id: admin_account_id,
      name: "Manager Revoke Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
        },
      ],
    });
    const pool = overview.pools[0]!;
    await setSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: manager_account_id,
      role: "manager",
    });
    await setSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: viewer_account_id,
      role: "viewer",
    });
    await expect(
      listSiteLicenseOverviews({
        account_id: manager_account_id,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        site_license: expect.objectContaining({
          id: overview.site_license.id,
        }),
        viewer_role: "manager",
      }),
    ]);
    await expect(
      listSiteLicenseOverviews({
        account_id: viewer_account_id,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        site_license: expect.objectContaining({
          id: overview.site_license.id,
        }),
        viewer_role: "viewer",
      }),
    ]);
    await claimMembershipPackageSeat({
      package_id: pool.id,
      account_id: student_account_id,
    });

    await expect(
      revokeSiteLicensePoolSeat({
        actor_account_id: viewer_account_id,
        package_id: pool.id,
        target_account_id: student_account_id,
      }),
    ).rejects.toThrow("must manage site license");
    await expect(
      revokeSiteLicensePoolSeat({
        actor_account_id: manager_account_id,
        package_id: pool.id,
        target_account_id: student_account_id,
      }),
    ).resolves.toBe(true);
    await expect(
      listMembershipPackageAssignments({
        package_id: pool.id,
        include_revoked: false,
      }),
    ).resolves.toEqual([]);
  });

  it("provisions pools and requires manager approval for higher tier seats", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const student_account_id = uuid();
    const researcher_account_id = uuid();
    const domain = `site-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(student_account_id);
    await createTestAccount(researcher_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `ada@${domain}`);
    await markVerifiedEmail(researcher_account_id, `ada+research@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Math Department Launch",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
        },
        {
          pool_name: "Researchers",
          membership_class: researcherTier,
          seat_count: 50,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "research",
        },
      ],
    });

    expect(overview.site_license.allowed_domains).toEqual([domain]);
    expect(overview.pools.map((pool) => pool.pool_name).sort()).toEqual([
      "Instructors",
      "Researchers",
      "Students",
    ]);
    expect(overview.managers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id: owner_account_id,
          role: "manager",
        }),
      ]),
    );
    expect(overview.account_details?.[owner_account_id]).toEqual(
      expect.objectContaining({
        account_id: owner_account_id,
        email_address: expect.stringMatching(/@test\.com$/),
        first_name: "Test",
        last_name: "User",
      }),
    );
    expect(overview.account_details?.[admin_account_id]).toEqual(
      expect.objectContaining({
        account_id: admin_account_id,
        email_address: expect.stringMatching(/@test\.com$/),
        first_name: "Test",
        last_name: "User",
      }),
    );
    expect(overview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "site-license-provisioned",
          actor_account_id: admin_account_id,
          target_account_id: owner_account_id,
        }),
        expect.objectContaining({
          action: "manager-added",
          actor_account_id: admin_account_id,
          target_account_id: owner_account_id,
        }),
        expect.objectContaining({
          action: "pool-created",
          actor_account_id: admin_account_id,
          target_account_id: owner_account_id,
        }),
      ]),
    );
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructors",
    )!;
    const researcherPool = overview.pools.find(
      (pool) => pool.pool_name === "Researchers",
    )!;
    expect(studentPool.requires_approval).toBe(false);
    expect(instructorPool.requires_approval).toBe(true);
    expect(researcherPool.requires_approval).toBe(true);
    expect(studentPool.exclusive_group).toBe("teaching");
    expect(instructorPool.exclusive_group).toBe("teaching");
    expect(researcherPool.exclusive_group).toBe("research");

    const claimables = await listClaimableMembershipPackagesForAccount({
      account_id: student_account_id,
    });
    expect(claimables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ package_id: studentPool.id }),
      ]),
    );
    expect(claimables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          package_id: instructorPool.id,
          requires_approval: true,
          pool_name: "Instructors",
          site_license_id: overview.site_license.id,
        }),
      ]),
    );
    await expect(
      claimMembershipPackageSeat({
        package_id: instructorPool.id,
        account_id: student_account_id,
      }),
    ).rejects.toThrow("this site-license pool requires manager approval");

    const studentClaim = await claimMembershipPackageSeat({
      package_id: studentPool.id,
      account_id: student_account_id,
    });
    expect(studentClaim.grant_source).toBe("site-license");
    expect((await resolveMembershipForAccount(student_account_id)).class).toBe(
      studentTier,
    );

    const request = await requestSiteLicensePool({
      account_id: student_account_id,
      package_id: instructorPool.id,
      requester_note: "Teaching MATH 101",
      accepted_terms: true,
    });
    expect(request).toMatchObject({
      site_license_id: overview.site_license.id,
      package_id: instructorPool.id,
      account_id: student_account_id,
      state: "pending",
      canonical_identity: `ada@${domain}`,
    });
    const managerNotice = await getPool().query(
      `SELECT t.target_account_id, t.dedupe_key, e.payload_json
         FROM notification_targets t
         JOIN notification_events e ON e.event_id=t.event_id
        WHERE t.dedupe_key=$1`,
      [`site-license-pool-request:${request.id}:created:${owner_account_id}`],
    );
    expect(managerNotice.rows).toEqual([
      expect.objectContaining({
        target_account_id: owner_account_id,
        payload_json: expect.objectContaining({
          title: "New Math Department Launch request",
          request_id: request.id,
          package_id: instructorPool.id,
        }),
      }),
    ]);
    let refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "pool-request-created",
          actor_account_id: student_account_id,
          target_account_id: student_account_id,
          package_id: instructorPool.id,
          request_id: request.id,
        }),
      ]),
    );

    await setAccountHomeBay(owner_account_id, "bay-1");
    const approved = await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: request.id,
      action: "approve",
      review_note: "Instructor confirmed.",
    });
    expect(approved.state).toBe("approved");
    const requesterNotice = await getPool().query(
      `SELECT t.target_account_id, t.dedupe_key, e.payload_json
         FROM notification_targets t
         JOIN notification_events e ON e.event_id=t.event_id
        WHERE t.dedupe_key=$1`,
      [
        `site-license-pool-request:${request.id}:approved:${student_account_id}`,
      ],
    );
    expect(requesterNotice.rows).toEqual([
      expect.objectContaining({
        target_account_id: student_account_id,
        payload_json: expect.objectContaining({
          title: "Math Department Launch request approved",
          request_id: request.id,
          package_id: instructorPool.id,
        }),
      }),
    ]);
    refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "pool-request-approved",
          actor_account_id: owner_account_id,
          target_account_id: student_account_id,
          package_id: instructorPool.id,
          request_id: request.id,
        }),
        expect.objectContaining({
          action: "seat-released-for-upgrade",
          actor_account_id: owner_account_id,
          target_account_id: student_account_id,
          package_id: studentPool.id,
          request_id: request.id,
        }),
      ]),
    );
    expect((await resolveMembershipForAccount(student_account_id)).class).toBe(
      instructorTier,
    );
    expect(
      (
        await listMembershipPackageAssignments({
          package_id: studentPool.id,
          include_revoked: false,
        })
      ).filter((assignment) => assignment.account_id === student_account_id),
    ).toHaveLength(0);
    expect(
      await listMembershipPackageAssignments({
        package_id: instructorPool.id,
        include_revoked: false,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: student_account_id }),
      ]),
    );

    await expect(
      requestSiteLicensePool({
        account_id: researcher_account_id,
        package_id: instructorPool.id,
      }),
    ).rejects.toThrow("site-license pool already claimed for this identity");

    const researcherRequest = await requestSiteLicensePool({
      account_id: researcher_account_id,
      package_id: researcherPool.id,
      requester_note: "Running a research group.",
      accepted_terms: true,
    });
    expect(researcherRequest).toMatchObject({
      site_license_id: overview.site_license.id,
      package_id: researcherPool.id,
      account_id: researcher_account_id,
      state: "pending",
      canonical_identity: `ada@${domain}`,
    });
    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: researcherRequest.id,
      action: "approve",
      review_note: "Researcher confirmed.",
    });
    expect(
      (await resolveMembershipForAccount(researcher_account_id)).class,
    ).toBe(researcherTier);
    expect(
      await listMembershipPackageAssignments({
        package_id: instructorPool.id,
        include_revoked: false,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: student_account_id }),
      ]),
    );
    expect(
      await listMembershipPackageAssignments({
        package_id: researcherPool.id,
        include_revoked: false,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: researcher_account_id }),
      ]),
    );
  });

  it("returns and lists overviews for trusted remote admin actors", async () => {
    const remote_admin_account_id = uuid();
    const owner_account_id = uuid();
    const domain = `trusted-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(remote_admin_account_id);
    await createTestAccount(owner_account_id);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: remote_admin_account_id,
      owner_account_id,
      name: "Trusted Remote Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      trusted_admin: true,
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    expect(overview.site_license.name).toBe("Trusted Remote Campus");
    expect(overview.site_license.bay_id).toBe("bay-0");
    expect(overview.managers).toEqual([]);
    await expect(
      getSiteLicenseOverview({
        account_id: remote_admin_account_id,
        site_license_id: overview.site_license.id,
      }),
    ).rejects.toThrow("must view site license");
    await expect(
      listSiteLicenseOverviews({
        account_id: remote_admin_account_id,
        admin: true,
      }),
    ).rejects.toThrow("must be an admin");
    await expect(
      listSiteLicenseOverviews({
        account_id: remote_admin_account_id,
        admin: true,
        trusted_admin: true,
      }),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          site_license: expect.objectContaining({
            id: overview.site_license.id,
          }),
        }),
      ]),
    );
  });

  it("provisions a site license without allowed email domains", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await markAdmin(admin_account_id);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "External Claim Campus",
      organization_name: "Example Program",
      allowed_domains: [],
      pools: [
        {
          pool_name: "Teachers",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "external-claim",
          exclusive_group: "teachers",
          allowed_domains: [],
        },
      ],
    });

    expect(overview.site_license.allowed_domains).toEqual([]);
    expect(overview.pools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metadata: expect.objectContaining({
            allowed_domains: [],
          }),
        }),
      ]),
    );
  });

  it("prevents active site license domain overlap", async () => {
    const admin_account_id = uuid();
    const first_owner_account_id = uuid();
    const second_owner_account_id = uuid();
    const domain = `overlap-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(first_owner_account_id);
    await createTestAccount(second_owner_account_id);
    await markAdmin(admin_account_id);

    await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id: first_owner_account_id,
      name: "Active Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    await expect(
      provisionSiteLicenseForTest({
        actor_account_id: admin_account_id,
        owner_account_id: second_owner_account_id,
        name: "Duplicate Campus",
        organization_name: "Other University",
        allowed_domains: [domain],
        pools: [
          {
            pool_name: "Students",
            membership_class: studentTier,
            seat_count: 20,
            requires_approval: false,
            verification_policy: "email-domain",
            exclusive_group: "teaching",
          },
        ],
      }),
    ).rejects.toThrow(`site license domain '${domain}' overlaps`);

    await expect(
      provisionSiteLicenseForTest({
        actor_account_id: admin_account_id,
        owner_account_id: second_owner_account_id,
        name: "Subdomain Campus",
        organization_name: "Other University",
        allowed_domains: [`dept.${domain}`],
        pools: [
          {
            pool_name: "Students",
            membership_class: studentTier,
            seat_count: 20,
            requires_approval: false,
            verification_policy: "email-domain",
            exclusive_group: "teaching",
          },
        ],
      }),
    ).rejects.toThrow(`site license domain 'dept.${domain}' overlaps`);

    // The rollback wrote nothing, so the rejection is marked as definite.
    const rejection = await adminProvisionSiteLicense({
      actor_account_id: admin_account_id,
      owner_account_id: second_owner_account_id,
      name: "Duplicate Campus",
      organization_name: "Other University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    }).catch((err) => err);
    expect(`${rejection}`).toContain("overlaps");
    expect(isSiteLicenseProvisionRejected(rejection)).toBe(true);
    expect(isSiteLicenseProvisionRejected(Error("other"))).toBe(false);
  });

  it("indexes active site license domains for seed-global conflict checks", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const second_owner_account_id = uuid();
    const domain = `domain-index-${uuid().slice(0, 8)}.edu`;
    const indexOnlyDomain = `index-only-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(second_owner_account_id);
    await markAdmin(admin_account_id);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Indexed Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    await expect(
      getPool().query(
        `SELECT domain
           FROM site_license_domains
          WHERE site_license_id=$1
          ORDER BY domain`,
        [overview.site_license.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ domain }],
    });

    await getPool().query(
      `INSERT INTO site_license_domains
          (site_license_id, domain, starts_at, expires_at)
       VALUES ($1, $2, NULL, NULL)`,
      [uuid(), indexOnlyDomain],
    );

    await expect(
      provisionSiteLicenseForTest({
        actor_account_id: admin_account_id,
        owner_account_id: second_owner_account_id,
        name: "Index Conflict Campus",
        organization_name: "Other University",
        allowed_domains: [`dept.${indexOnlyDomain}`],
        pools: [
          {
            pool_name: "Students",
            membership_class: studentTier,
            seat_count: 20,
            requires_approval: false,
            verification_policy: "email-domain",
            exclusive_group: "teaching",
          },
        ],
      }),
    ).rejects.toThrow(`site license domain 'dept.${indexOnlyDomain}' overlaps`);
  });

  it("updates site-license pool domains through the seed domain index", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const second_owner_account_id = uuid();
    const student_account_id = uuid();
    const originalDomain = `edit-original-${uuid().slice(0, 8)}.edu`;
    const updatedDomain = `edit-updated-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(second_owner_account_id);
    await createTestAccount(student_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${originalDomain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Editable Campus",
      organization_name: "Example University",
      allowed_domains: [originalDomain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          allowed_domains: [originalDomain],
        },
      ],
    });
    await claimMembershipPackageSeat({
      package_id: overview.pools[0].id,
      account_id: student_account_id,
    });

    await expect(
      updateSiteLicensePool({
        actor_account_id: owner_account_id,
        package_id: overview.pools[0].id,
        seat_count: 25,
        allowed_domains: [updatedDomain],
      }),
    ).rejects.toThrow("must be an admin");

    const updated = await updateSiteLicensePool({
      actor_account_id: admin_account_id,
      package_id: overview.pools[0].id,
      pool_name: "Researchers",
      seat_count: 25,
      pool_description: "Research access.",
      requires_approval: true,
      affiliation_reverification_days: 180,
      affiliation_reverification_grace_days: 30,
      allowed_domains: [updatedDomain],
    });
    expect(updated.metadata).toMatchObject({
      pool_name: "Researchers",
      pool_description: "Research access.",
      requires_approval: true,
      affiliation_reverification_days: 180,
      affiliation_reverification_grace_days: 30,
      allowed_domains: [updatedDomain],
    });
    await expect(
      listMembershipPackageAssignments({
        package_id: overview.pools[0].id,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: student_account_id,
        metadata: expect.objectContaining({
          pool_name: "Researchers",
          pool_description: "Research access.",
          requires_approval: true,
          affiliation_reverification_days: 180,
          affiliation_reverification_grace_days: 30,
        }),
      }),
    ]);

    await expect(
      getPool().query(
        `SELECT domain
           FROM site_license_domains
          WHERE site_license_id=$1
          ORDER BY domain`,
        [overview.site_license.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ domain: originalDomain }, { domain: updatedDomain }],
    });

    await expect(
      provisionSiteLicenseForTest({
        actor_account_id: admin_account_id,
        owner_account_id: second_owner_account_id,
        name: "Conflict Campus",
        organization_name: "Other University",
        allowed_domains: [updatedDomain],
        pools: [
          {
            pool_name: "Students",
            membership_class: studentTier,
            seat_count: 20,
            requires_approval: false,
            verification_policy: "email-domain",
            exclusive_group: "teaching",
          },
        ],
      }),
    ).rejects.toThrow(`site license domain '${updatedDomain}' overlaps`);
  });

  it("transfers site-license ownership together with its pools", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const next_owner_account_id = uuid();
    const domain = `transfer-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(next_owner_account_id);
    await markAdmin(admin_account_id);
    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Transfer Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 2,
          requires_approval: true,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });
    const site_license_id = overview.site_license.id;
    const owners = async () =>
      (
        await getPool().query(
          `SELECT owner_account_id::text AS owner FROM site_licenses WHERE id=$1::uuid
           UNION ALL
           SELECT owner_account_id::text FROM membership_packages
            WHERE kind='site' AND metadata->>'site_license_id'=$1::text`,
          [site_license_id],
        )
      ).rows.map(({ owner }) => owner);
    expect(await owners()).toEqual([
      owner_account_id,
      owner_account_id,
      owner_account_id,
    ]);

    await expect(
      updateSiteLicense({
        actor_account_id: owner_account_id,
        site_license_id,
        owner_account_id: next_owner_account_id,
      }),
    ).rejects.toThrow("must be an admin");
    await expect(
      updateSiteLicense({
        actor_account_id: admin_account_id,
        site_license_id,
        owner_account_id: uuid(),
      }),
    ).rejects.toThrow("not found");
    expect(await owners()).toEqual([
      owner_account_id,
      owner_account_id,
      owner_account_id,
    ]);

    const transferred = await updateSiteLicense({
      actor_account_id: admin_account_id,
      site_license_id,
      owner_account_id: next_owner_account_id,
    });
    expect(transferred.site_license.owner_account_id).toBe(
      next_owner_account_id,
    );
    expect(transferred.site_license.name).toBe("Transfer Campus");
    expect(await owners()).toEqual([
      next_owner_account_id,
      next_owner_account_id,
      next_owner_account_id,
    ]);
    expect(transferred.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "site-license-owner-transferred",
          actor_account_id: admin_account_id,
          target_account_id: next_owner_account_id,
          metadata: expect.objectContaining({
            previous_owner_account_id: owner_account_id,
            owner_account_id: next_owner_account_id,
          }),
        }),
      ]),
    );
  });

  it("updates site-license settings and managers", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const manager_account_id = uuid();
    const originalDomain = `settings-original-${uuid().slice(0, 8)}.edu`;
    const updatedDomain = `settings-updated-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(manager_account_id);
    await markAdmin(admin_account_id);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Settings Campus",
      organization_name: "Example University",
      allowed_domains: [originalDomain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    await expect(
      updateSiteLicense({
        actor_account_id: owner_account_id,
        site_license_id: overview.site_license.id,
        name: "Owner Edited Campus",
      }),
    ).rejects.toThrow("must be an admin");

    const updated = await updateSiteLicense({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      name: "Updated Settings Campus",
      organization_name: "Updated University",
      allowed_domains: [updatedDomain],
      terms_version_label: "v2",
    });
    expect(updated.site_license).toMatchObject({
      name: "Updated Settings Campus",
      organization_name: "Updated University",
      allowed_domains: [updatedDomain],
      terms_version_label: "v2",
    });

    const withManager = await setSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: manager_account_id,
      role: "manager",
    });
    expect(withManager.managers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id: manager_account_id,
          role: "manager",
        }),
      ]),
    );
    await expect(
      setSiteLicenseManager({
        actor_account_id: manager_account_id,
        site_license_id: overview.site_license.id,
        target_account_id: manager_account_id,
        role: "viewer",
      }),
    ).rejects.toThrow("must be an admin");

    await expect(
      setSiteLicenseManager({
        actor_account_id: owner_account_id,
        site_license_id: overview.site_license.id,
        target_account_id: manager_account_id,
        role: "viewer",
      }),
    ).rejects.toThrow("must be an admin");

    const withoutManager = await removeSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: manager_account_id,
    });
    expect(
      withoutManager.managers.some(
        (manager) => manager.account_id === manager_account_id,
      ),
    ).toBe(false);
    const withoutOwner = await removeSiteLicenseManager({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      target_account_id: owner_account_id,
    });
    expect(
      withoutOwner.managers.some(
        (manager) => manager.account_id === owner_account_id,
      ),
    ).toBe(false);
  });

  async function provisionPoolsWithSeats(expires_at: Date) {
    const admin_account_id = uuid();
    const accounts = {
      plain: uuid(),
      dated: uuid(),
      late: uuid(),
      claimed: uuid(),
    };
    for (const id of [admin_account_id, ...Object.values(accounts)]) {
      await createTestAccount(id);
    }
    await markAdmin(admin_account_id);
    const { site_license, pools } = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      name: "Seat Terms Campus",
      organization_name: "Example University",
      allowed_domains: [],
      expires_at,
      pools: [studentTier, instructorTier].map((membership_class) => ({
        pool_name: membership_class,
        membership_class,
        seat_count: 10,
        requires_approval: false,
        verification_policy: "manager-approval" as const,
      })),
    });
    const pool = pools.find((p) => p.membership_class === studentTier)!;
    const otherPool = pools.find((p) => p.membership_class === instructorTier)!;
    const own = dayjs().add(30, "day").startOf("second").toDate();
    const late = dayjs().add(3, "year").startOf("second").toDate();
    for (const [account_id, grant_expires_at] of [
      [accounts.plain, null],
      [accounts.dated, own],
      [accounts.late, late],
    ] as const) {
      await assignSiteLicensePoolSeat({
        actor_account_id: admin_account_id,
        package_id: pool.id,
        target_account_id: account_id,
        grant_expires_at,
      });
    }
    await assignMembershipPackageSeat({
      package_id: pool.id,
      account_id: accounts.claimed,
      assigned_by_account_id: accounts.claimed,
      metadata: {
        site_license_id: site_license.id,
        grant_source: "site-license-external-claim",
        grant_membership_class: researcherTier,
        grant_expires_at: own.toISOString(),
      },
    });
    const terms = async (account_id: string) => {
      const { rows } = await getPool().query(
        `SELECT membership_class, expires_at FROM membership_grants
          WHERE account_id=$1 AND revoked_at IS NULL`,
        [account_id],
      );
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    return {
      admin_account_id,
      accounts,
      site_license,
      pool,
      otherPool,
      own,
      terms,
    };
  }

  it("keeps a seat's own end date and tier when its pool is edited, but never past the pool's end", async () => {
    const end = dayjs().add(1, "year").startOf("second").toDate();
    const { admin_account_id, accounts, pool, own, terms } =
      await provisionPoolsWithSeats(end);
    const update = async (
      opts: Partial<Parameters<typeof updateSiteLicensePool>[0]>,
    ) =>
      await updateSiteLicensePool({
        actor_account_id: admin_account_id,
        package_id: pool.id,
        ...opts,
      });

    await update({ pool_description: "A new description." });
    expect(await terms(accounts.plain)).toEqual({
      membership_class: studentTier,
      expires_at: end,
    });
    expect(await terms(accounts.dated)).toEqual({
      membership_class: studentTier,
      expires_at: own,
    });
    expect(await terms(accounts.claimed)).toEqual({
      membership_class: researcherTier,
      expires_at: own,
    });
    expect((await terms(accounts.late)).expires_at).toEqual(end);

    // The pool ends: every seat ends with it, also after one more edit.
    const ended = dayjs().subtract(1, "minute").startOf("second").toDate();
    await update({ expires_at: ended });
    await update({ pool_description: "Ended." });
    for (const account_id of Object.values(accounts)) {
      expect((await terms(account_id)).expires_at).toEqual(ended);
    }

    // Extended again, a seat gets its own date back.
    await update({ expires_at: end });
    expect((await terms(accounts.plain)).expires_at).toEqual(end);
    expect((await terms(accounts.dated)).expires_at).toEqual(own);
  });

  it("moves the pools and seats that ended with the license to its new end date", async () => {
    const end = dayjs().add(60, "day").startOf("second").toDate();
    const {
      admin_account_id,
      accounts,
      site_license,
      pool,
      otherPool,
      own,
      terms,
    } = await provisionPoolsWithSeats(end);
    const otherEnd = dayjs().add(45, "day").startOf("second").toDate();
    await updateSiteLicensePool({
      actor_account_id: admin_account_id,
      package_id: otherPool.id,
      expires_at: otherEnd,
    });
    const setEnd = async (expires_at: Date | null) => {
      const { pools } = await updateSiteLicense({
        actor_account_id: admin_account_id,
        site_license_id: site_license.id,
        expires_at,
      });
      return [pool, otherPool].map(
        ({ id }) => pools.find((p) => p.id === id)!.expires_at ?? null,
      );
    };

    // Extended: the seats don't end on the old day.
    const extended = dayjs().add(1, "year").startOf("second").toDate();
    expect(await setEnd(extended)).toEqual([extended, otherEnd]);
    expect((await terms(accounts.plain)).expires_at).toEqual(extended);
    expect((await terms(accounts.dated)).expires_at).toEqual(own);

    // Without an end.
    expect(await setEnd(null)).toEqual([null, otherEnd]);
    expect((await terms(accounts.plain)).expires_at).toBeNull();
    expect((await terms(accounts.dated)).expires_at).toEqual(own);

    // Shortened: nobody keeps a seat longer.
    const shortened = dayjs().add(10, "day").startOf("second").toDate();
    expect(await setEnd(shortened)).toEqual([shortened, otherEnd]);
    for (const account_id of Object.values(accounts)) {
      expect((await terms(account_id)).expires_at).toEqual(shortened);
    }

    // Another change leaves the pools alone.
    await updateSiteLicense({
      actor_account_id: admin_account_id,
      site_license_id: site_license.id,
      name: "Renamed Campus",
    });
    expect((await terms(accounts.plain)).expires_at).toEqual(shortened);
  });

  it("moves a pool whose end was only rounded to the end of the license's day", async () => {
    // An order's date: midnight, for the license and its pools. Fixed hours in
    // UTC, so that no daylight saving change makes the day 25 hours long.
    const hours = (n: number) => n * 60 * 60 * 1000;
    const end = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 5, 15));
    const { admin_account_id, accounts, site_license, pool, otherPool, terms } =
      await provisionPoolsWithSeats(end);
    // The settings page sends the end of that day with every save of a pool.
    await updateSiteLicensePool({
      actor_account_id: admin_account_id,
      package_id: pool.id,
      seat_count: 12,
      expires_at: new Date(end.valueOf() + hours(24) - 1),
    });
    // Exactly 24 hours later is another date.
    const nextDay = new Date(end.valueOf() + hours(24));
    await updateSiteLicensePool({
      actor_account_id: admin_account_id,
      package_id: otherPool.id,
      expires_at: nextDay,
    });

    const extended = new Date(end.valueOf() + hours(24 * 366) - 1);
    const { pools } = await updateSiteLicense({
      actor_account_id: admin_account_id,
      site_license_id: site_license.id,
      expires_at: extended,
    });
    expect(pools.find(({ id }) => id === pool.id)!.expires_at).toEqual(
      extended,
    );
    expect((await terms(accounts.plain)).expires_at).toEqual(extended);
    expect(pools.find(({ id }) => id === otherPool.id)!.expires_at).toEqual(
      nextDay,
    );
    const { rows } = await getPool().query(
      `SELECT metadata FROM site_license_audit_log
        WHERE site_license_id=$1 AND action='site-license-updated'`,
      [site_license.id],
    );
    expect(rows).toEqual([
      {
        metadata: expect.objectContaining({
          moved_pool_ids: [pool.id],
          kept_pool_ids: [otherPool.id],
        }),
      },
    ]);

    // A pool without an end doesn't end with a license that has one, and the
    // other way round.
    const setEnds = async (poolEnd: Date | null, licenseEnd: Date | null) => {
      await updateSiteLicensePool({
        actor_account_id: admin_account_id,
        package_id: otherPool.id,
        expires_at: poolEnd,
      });
      const updated = await updateSiteLicense({
        actor_account_id: admin_account_id,
        site_license_id: site_license.id,
        expires_at: licenseEnd,
      });
      return updated.pools.find(({ id }) => id === otherPool.id)!.expires_at;
    };
    expect((await setEnds(null, null)) ?? null).toBeNull();
    expect(await setEnds(nextDay, extended)).toEqual(nextDay);
    expect((await setEnds(null, end)) ?? null).toBeNull();
  });

  it("adds site-license pools after creation", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const domain = `add-pool-${uuid().slice(0, 8)}.edu`;
    const researchDomain = `research-${domain}`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await markAdmin(admin_account_id);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Add Pool Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    await expect(
      addSiteLicensePool({
        actor_account_id: owner_account_id,
        site_license_id: overview.site_license.id,
        pool: {
          pool_name: "Researchers",
          membership_class: researcherTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "email-domain",
          exclusive_group: "research",
          allowed_domains: [researchDomain],
          affiliation_reverification_days: 365,
          affiliation_reverification_grace_days: 45,
        },
      }),
    ).rejects.toThrow("must be an admin");

    const updated = await addSiteLicensePool({
      actor_account_id: admin_account_id,
      site_license_id: overview.site_license.id,
      pool: {
        pool_name: "Researchers",
        membership_class: researcherTier,
        seat_count: 5,
        requires_approval: true,
        verification_policy: "email-domain",
        exclusive_group: "research",
        allowed_domains: [researchDomain],
        affiliation_reverification_days: 365,
        affiliation_reverification_grace_days: 45,
      },
    });
    expect(updated.pools.map((pool) => pool.pool_name).sort()).toEqual([
      "Researchers",
      "Students",
    ]);
    expect(
      updated.pools.find((pool) => pool.pool_name === "Researchers"),
    ).toEqual(
      expect.objectContaining({
        membership_class: researcherTier,
        seat_count: 5,
        requires_approval: true,
        verification_policy: "email-domain",
        exclusive_group: "research",
      }),
    );
    await expect(
      getPool().query(
        `SELECT domain
           FROM site_license_domains
          WHERE site_license_id=$1
          ORDER BY domain`,
        [overview.site_license.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ domain }, { domain: researchDomain }],
    });
    expect(updated.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "pool-created",
          actor_account_id: admin_account_id,
          metadata: expect.objectContaining({
            pool_name: "Researchers",
            source: "add-site-license-pool",
          }),
        }),
      ]),
    );
  });

  it("archives empty site-license pools while preserving historical seats", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const student_account_id = uuid();
    const domain = `archive-pool-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(student_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Archive Pool Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "student",
        },
      ],
    });
    const pool = overview.pools[0];
    await claimMembershipPackageSeat({
      account_id: student_account_id,
      package_id: pool.id,
    });
    await revokeSiteLicensePoolSeat({
      actor_account_id: admin_account_id,
      package_id: pool.id,
      target_account_id: student_account_id,
      trusted_admin: true,
    });

    const archived = await archiveSiteLicensePool({
      actor_account_id: admin_account_id,
      package_id: pool.id,
    });
    expect(archived.pools).toEqual([]);
    expect(archived.recent_audit_events[0]).toEqual(
      expect.objectContaining({
        action: "pool-archived",
        package_id: pool.id,
      }),
    );

    const assignments = await listMembershipPackageAssignments({
      package_id: pool.id,
      include_revoked: true,
    });
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toEqual(
      expect.objectContaining({
        account_id: student_account_id,
        revoked_at: expect.any(Date),
      }),
    );
  });

  (process.env.COCALC_TEST_USE_PGLITE === "1" ? it.skip : it).each([
    false,
    true,
  ])(
    "concurrent approval and replacement serialize (approval locks first: %s)",
    async (approvalLocksFirst) => {
      const admin = uuid();
      const owner = uuid();
      const recipient = uuid();
      const domain = `review-lock-${uuid().slice(0, 8)}.edu`;
      for (const id of [admin, owner, recipient]) await createTestAccount(id);
      await markAdmin(admin);
      await markVerifiedEmail(recipient, `student@${domain}`);
      const overview = await provisionSiteLicenseForTest({
        actor_account_id: admin,
        owner_account_id: owner,
        name: "Private concurrency review",
        organization_name: "Review",
        allowed_domains: [domain],
        pools: ["First", "Replacement"].map((pool_name) => ({
          pool_name,
          membership_class: instructorTier,
          seat_count: 2,
          requires_approval: true,
          verification_policy: "manager-approval" as const,
          exclusive_group: "teaching",
        })),
      });
      const first = await requestSiteLicensePool({
        account_id: recipient,
        package_id: overview.pools[0].id,
      });
      let notifyApproval!: () => void;
      let releaseApproval!: () => void;
      let notifyReplacement!: () => void;
      const approvalPaused = new Promise<void>((resolve) => {
        notifyApproval = resolve;
      });
      const approvalGate = new Promise<void>((resolve) => {
        releaseApproval = resolve;
      });
      const replacementLocked = new Promise<void>((resolve) => {
        notifyReplacement = resolve;
      });
      const original = recipientDeletion.assertMembershipRecipientNotDeleting;
      let calls = 0;
      const spy = jest
        .spyOn(recipientDeletion, "assertMembershipRecipientNotDeleting")
        .mockImplementation(async (account, client) => {
          const call = ++calls;
          if (call === 1 && approvalLocksFirst) await original(account, client);
          if (call === 1) {
            notifyApproval();
            await approvalGate;
          }
          if (call === 2 && approvalLocksFirst) notifyReplacement();
          await original(account, client);
          if (call === 2 && !approvalLocksFirst) notifyReplacement();
        });
      const timeout = setTimeout(releaseApproval, 8000);
      try {
        const approval = reviewSiteLicensePoolRequest({
          actor_account_id: owner,
          request_id: first.id,
          action: "approve",
        });
        // Attach rejection handlers before releasing either operation.
        const approvalResult = Promise.allSettled([approval]);
        await approvalPaused;
        const replacement = requestSiteLicensePool({
          account_id: recipient,
          package_id: overview.pools[1].id,
        });
        const replacementResult = Promise.allSettled([replacement]);
        await replacementLocked;
        releaseApproval();
        const results = [
          ...(await approvalResult),
          ...(await replacementResult),
        ];
        expect(
          results.map((result) =>
            result.status === "rejected"
              ? `${result.reason?.code}: ${result.reason?.message}`
              : "fulfilled",
          ),
        ).not.toEqual(
          expect.arrayContaining([expect.stringContaining("40P01")]),
        );
        expect(results[1].status).toBe("fulfilled");
        if (approvalLocksFirst) {
          expect(results[0].status).toBe("fulfilled");
        } else {
          expect(results[0]).toMatchObject({
            status: "rejected",
            reason: expect.objectContaining({
              message: expect.stringContaining("request is not pending"),
            }),
          });
        }
      } finally {
        clearTimeout(timeout);
        releaseApproval();
        spy.mockRestore();
      }
    },
    20000,
  );

  it("allows requesting a site-license pool again after revocation", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const student_account_id = uuid();
    const domain = `rerequest-pool-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(student_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Re-request Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 2,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
        },
      ],
    });
    const pool = overview.pools[0];
    const firstRequest = await requestSiteLicensePool({
      account_id: student_account_id,
      package_id: pool.id,
      requester_note: "First request",
    });
    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: firstRequest.id,
      action: "approve",
    });
    await revokeSiteLicensePoolSeat({
      actor_account_id: admin_account_id,
      package_id: pool.id,
      target_account_id: student_account_id,
      trusted_admin: true,
    });

    const secondRequest = await requestSiteLicensePool({
      account_id: student_account_id,
      package_id: pool.id,
      requester_note: "Requesting again",
    });
    expect(secondRequest).toMatchObject({
      site_license_id: overview.site_license.id,
      package_id: pool.id,
      account_id: student_account_id,
      state: "pending",
      canonical_identity: `student@${domain}`,
    });
    expect(secondRequest.id).not.toBe(firstRequest.id);

    const repeatedRequest = await requestSiteLicensePool({
      account_id: student_account_id,
      package_id: pool.id,
      requester_note: "Duplicate click",
    });
    expect(repeatedRequest.id).toBe(secondRequest.id);
  });

  it("does not archive site-license pools with active seats or pending requests", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const student_account_id = uuid();
    const requester_account_id = uuid();
    const activeDomain = `archive-active-${uuid().slice(0, 8)}.edu`;
    const requestDomain = `archive-request-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(student_account_id);
    await createTestAccount(requester_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${activeDomain}`);
    await markVerifiedEmail(requester_account_id, `requester@${requestDomain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Archive Guard Campus",
      organization_name: "Example University",
      allowed_domains: [activeDomain, requestDomain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "student",
          allowed_domains: [activeDomain],
        },
        {
          pool_name: "Researchers",
          membership_class: researcherTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "email-domain",
          exclusive_group: "research",
          allowed_domains: [requestDomain],
        },
      ],
    });
    const activePool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const requestPool = overview.pools.find(
      (pool) => pool.pool_name === "Researchers",
    )!;
    await claimMembershipPackageSeat({
      account_id: student_account_id,
      package_id: activePool.id,
    });
    await requestSiteLicensePool({
      account_id: requester_account_id,
      package_id: requestPool.id,
    });

    await expect(
      archiveSiteLicensePool({
        actor_account_id: admin_account_id,
        package_id: activePool.id,
      }),
    ).rejects.toThrow("cannot archive a pool with active seats");
    await expect(
      archiveSiteLicensePool({
        actor_account_id: admin_account_id,
        package_id: requestPool.id,
      }),
    ).rejects.toThrow("cannot archive a pool with pending requests");
  });

  it("allows a new site license to reuse an expired site license domain", async () => {
    const admin_account_id = uuid();
    const expired_owner_account_id = uuid();
    const active_owner_account_id = uuid();
    const domain = `expired-overlap-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(expired_owner_account_id);
    await createTestAccount(active_owner_account_id);
    await markAdmin(admin_account_id);

    await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id: expired_owner_account_id,
      name: "Expired Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      expires_at: dayjs().subtract(1, "day").toDate(),
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id: active_owner_account_id,
      name: "Replacement Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 20,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
      ],
    });
    expect(overview.site_license.allowed_domains).toEqual([domain]);
  });

  it("requires custom terms acceptance before claim or request", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const student_account_id = uuid();
    const instructor_account_id = uuid();
    const domain = `terms-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(student_account_id);
    await createTestAccount(instructor_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(student_account_id, `student@${domain}`);
    await markVerifiedEmail(instructor_account_id, `instructor@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Custom Terms Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      custom_terms_url: "https://example.edu/cocalc-terms",
      custom_policy_url: "https://example.edu/cocalc-policy",
      terms_version_label: "2026 pilot",
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 2,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 2,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructors",
    )!;

    const claimables = await listClaimableMembershipPackagesForAccount({
      account_id: student_account_id,
    });
    expect(claimables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          package_id: studentPool.id,
          requires_terms_acceptance: true,
          custom_terms_url: "https://example.edu/cocalc-terms",
          custom_policy_url: "https://example.edu/cocalc-policy",
          terms_version_label: "2026 pilot",
        }),
      ]),
    );
    await expect(
      claimMembershipPackageSeat({
        package_id: studentPool.id,
        account_id: student_account_id,
      }),
    ).rejects.toThrow("accept the site-license terms");
    const claimed = await claimMembershipPackageSeat({
      package_id: studentPool.id,
      account_id: student_account_id,
      accepted_terms: true,
    });
    expect(claimed.metadata).toEqual(
      expect.objectContaining({
        accepted_terms: true,
        custom_terms_url: "https://example.edu/cocalc-terms",
        custom_policy_url: "https://example.edu/cocalc-policy",
        terms_version_label: "2026 pilot",
      }),
    );
    expect(claimed.metadata?.terms_accepted_at).toBeTruthy();

    await expect(
      requestSiteLicensePool({
        account_id: instructor_account_id,
        package_id: instructorPool.id,
      }),
    ).rejects.toThrow("accept the site-license terms");
    const request = await requestSiteLicensePool({
      account_id: instructor_account_id,
      package_id: instructorPool.id,
      accepted_terms: true,
    });
    expect(request.metadata).toEqual(
      expect.objectContaining({
        accepted_terms: true,
        custom_terms_url: "https://example.edu/cocalc-terms",
        custom_policy_url: "https://example.edu/cocalc-policy",
        terms_version_label: "2026 pilot",
      }),
    );
    expect(request.metadata?.terms_accepted_at).toBeTruthy();
  });

  it("direct site-license claims replace the account's previous seat", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const account_id = uuid();
    const teachingDomain = `teach-${uuid().slice(0, 8)}.edu`;
    const researchDomain = `research-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(account_id);
    await markAdmin(admin_account_id);
    await getPool().query(
      `UPDATE accounts
       SET email_address=$2,
           email_address_verified=$3::jsonb
       WHERE account_id=$1`,
      [
        account_id,
        `ada@${teachingDomain}`,
        {
          [`ada@${teachingDomain}`]: new Date().toISOString(),
          [`ada+research@${researchDomain}`]: new Date().toISOString(),
        },
      ],
    );

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Exclusive Group Campus",
      organization_name: "Example University",
      allowed_domains: [],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          allowed_domains: [teachingDomain],
        },
        {
          pool_name: "Teaching Staff",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          allowed_domains: [teachingDomain],
        },
        {
          pool_name: "Researchers",
          membership_class: researcherTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "research",
          allowed_domains: [researchDomain],
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const teachingStaffPool = overview.pools.find(
      (pool) => pool.pool_name === "Teaching Staff",
    )!;
    const researcherPool = overview.pools.find(
      (pool) => pool.pool_name === "Researchers",
    )!;

    await claimMembershipPackageSeat({
      account_id,
      package_id: studentPool.id,
    });
    const claimablesAfterStudentClaim =
      await listClaimableMembershipPackagesForAccount({ account_id });
    expect(claimablesAfterStudentClaim).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ package_id: teachingStaffPool.id }),
      ]),
    );
    expect(
      claimablesAfterStudentClaim.some(
        (claimable) => claimable.package_id === researcherPool.id,
      ),
    ).toBe(false);

    await expect(
      claimMembershipPackageSeatWithVerifiedEmailsOnLocalBay({
        account_id,
        package_id: teachingStaffPool.id,
        verified_email_addresses: [
          `ada@${teachingDomain}`,
          `ada+research@${researchDomain}`,
        ],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        account_id,
        package_id: teachingStaffPool.id,
      }),
    );
    const studentAssignments = await listMembershipPackageAssignments({
      package_id: studentPool.id,
      include_revoked: true,
    });
    expect(studentAssignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id,
          revoked_at: expect.any(Date),
        }),
      ]),
    );

    await markVerifiedEmail(account_id, `ada+research@${researchDomain}`);
    await expect(
      claimMembershipPackageSeat({
        account_id,
        package_id: researcherPool.id,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        account_id,
        package_id: researcherPool.id,
      }),
    );
    const teachingStaffAssignments = await listMembershipPackageAssignments({
      package_id: teachingStaffPool.id,
      include_revoked: true,
    });
    expect(teachingStaffAssignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id,
          revoked_at: expect.any(Date),
        }),
      ]),
    );
    const researcherAssignments = await listMembershipPackageAssignments({
      package_id: researcherPool.id,
      include_revoked: false,
    });
    expect(
      researcherAssignments.some(
        (assignment) => assignment.account_id === account_id,
      ),
    ).toBe(true);
  });

  it("replaces pending requests and keeps the active seat until approval", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const account_id = uuid();
    const domain = `switch-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(account_id, `ada@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Switch Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Student",
          membership_class: studentTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "student",
        },
        {
          pool_name: "Instructor",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "instructor",
        },
        {
          pool_name: "Researcher",
          membership_class: researcherTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "researcher",
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Student",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructor",
    )!;
    const researcherPool = overview.pools.find(
      (pool) => pool.pool_name === "Researcher",
    )!;

    await claimMembershipPackageSeat({
      account_id,
      package_id: studentPool.id,
    });
    const instructorRequest = await requestSiteLicensePool({
      account_id,
      package_id: instructorPool.id,
    });
    const researcherRequest = await requestSiteLicensePool({
      account_id,
      package_id: researcherPool.id,
    });

    const { rows: requestRows } = await getPool().query<{
      id: string;
      state: string;
    }>(
      `SELECT id, state
         FROM site_license_pool_requests
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[instructorRequest.id, researcherRequest.id]],
    );
    expect(requestRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: instructorRequest.id,
          state: "canceled",
        }),
        expect.objectContaining({
          id: researcherRequest.id,
          state: "pending",
        }),
      ]),
    );
    let studentAssignments = await listMembershipPackageAssignments({
      package_id: studentPool.id,
      include_revoked: false,
    });
    expect(
      studentAssignments.some(
        (assignment) => assignment.account_id === account_id,
      ),
    ).toBe(true);

    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: researcherRequest.id,
      action: "approve",
    });
    studentAssignments = await listMembershipPackageAssignments({
      package_id: studentPool.id,
      include_revoked: true,
    });
    expect(studentAssignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id,
          revoked_at: expect.any(Date),
        }),
      ]),
    );
    const researcherAssignments = await listMembershipPackageAssignments({
      package_id: researcherPool.id,
      include_revoked: false,
    });
    expect(
      researcherAssignments.some(
        (assignment) => assignment.account_id === account_id,
      ),
    ).toBe(true);
  });

  it("lets users release their own seats and cancel their own requests", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const account_id = uuid();
    const other_account_id = uuid();
    const domain = `self-service-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(account_id);
    await createTestAccount(other_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(account_id, `ada@${domain}`);
    await markVerifiedEmail(other_account_id, `other@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Self Service Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Student",
          membership_class: studentTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "student",
        },
        {
          pool_name: "Instructor",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "instructor",
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Student",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructor",
    )!;

    await claimMembershipPackageSeat({
      account_id,
      package_id: studentPool.id,
    });
    await runMembershipSideEffectsPass({ limit: 100 });
    await expect(
      releaseSiteLicensePoolSeat({
        account_id: other_account_id,
        package_id: studentPool.id,
      }),
    ).resolves.toBe(false);
    await expect(
      releaseSiteLicensePoolSeat({
        account_id,
        package_id: studentPool.id,
      }),
    ).resolves.toBe(true);
    await expect(
      claimMembershipPackageSeat({
        account_id,
        package_id: studentPool.id,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        account_id,
        package_id: studentPool.id,
      }),
    );
    await expect(
      releaseSiteLicensePoolSeat({
        account_id,
        package_id: studentPool.id,
      }),
    ).resolves.toBe(true);

    const request = await requestSiteLicensePool({
      account_id,
      package_id: instructorPool.id,
    });
    await expect(
      cancelSiteLicensePoolRequest({
        account_id: other_account_id,
        request_id: request.id,
      }),
    ).rejects.toThrow("can only cancel your own site-license request");
    const canceled = await cancelSiteLicensePoolRequest({
      account_id,
      request_id: request.id,
    });
    expect(canceled.state).toBe("canceled");
  });

  it("releases site-license access when an account is deleted", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const account_id = uuid();
    const replacement_account_id = uuid();
    const domain = `account-delete-${uuid().slice(0, 8)}.edu`;
    const email = `student@${domain}`;
    for (const accountId of [
      admin_account_id,
      owner_account_id,
      account_id,
      replacement_account_id,
    ]) {
      await createTestAccount(accountId);
    }
    await markAdmin(admin_account_id);
    await markVerifiedEmail(account_id, email);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Account Deletion Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Student",
          membership_class: studentTier,
          seat_count: 5,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
        },
        {
          pool_name: "Instructor",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "email-domain",
          exclusive_group: "instructor",
        },
      ],
    });
    const studentPool = overview.pools.find(
      ({ pool_name }) => pool_name === "Student",
    )!;
    const instructorPool = overview.pools.find(
      ({ pool_name }) => pool_name === "Instructor",
    )!;
    const assignment = await claimMembershipPackageSeat({
      account_id,
      package_id: studentPool.id,
    });
    await runMembershipSideEffectsPass({ limit: 100 });
    const request = await requestSiteLicensePool({
      account_id,
      package_id: instructorPool.id,
    });

    await expect(
      cleanupSiteLicenseAccessForAccountDeletionOnSeed({ account_id }),
    ).resolves.toEqual({
      revoked_assignment_ids: [assignment.id],
      canceled_request_ids: [request.id],
    });
    const assignmentState = await getPool().query(
      `SELECT revoked_at
         FROM membership_package_assignments
        WHERE id=$1`,
      [assignment.id],
    );
    expect(assignmentState.rows[0].revoked_at).toBeTruthy();
    const grantState = await getPool().query(
      `SELECT revoked_at FROM membership_grants WHERE id=$1`,
      [assignment.grant_id],
    );
    expect(grantState.rows[0].revoked_at).toBeTruthy();
    const pendingRevocations = await getPool().query(
      `SELECT effect_key FROM membership_side_effects_outbox
       WHERE assignment_id=$1 AND effect_kind='grant-sync'
         AND desired_revision > applied_revision`,
      [assignment.id],
    );
    expect(pendingRevocations.rows).toEqual([]);
    await expect(
      activateMembershipClaimIdentityDirect({
        scope_key: `${assignment.metadata?.claim_scope_key}`,
        scope_kind: "site-license",
        canonical_identity: email,
        account_id,
        reservation_id: `${assignment.metadata?.claim_reservation_id}`,
        package_id: studentPool.id,
        assignment_id: assignment.id,
        matched_email_address: email,
        claimed_domain: domain,
      }),
    ).rejects.toThrow("account deletion has started");
    await expect(
      assignMembershipPackageSeat({
        package_id: studentPool.id,
        account_id,
        assigned_by_account_id: owner_account_id,
      }),
    ).rejects.toThrow("account deletion has started");
    await expect(
      requestSiteLicensePool({ account_id, package_id: instructorPool.id }),
    ).rejects.toThrow("account deletion has started");
    await expect(
      cleanupSiteLicenseAccessForAccountDeletionOnSeed({ account_id }),
    ).resolves.toEqual({
      revoked_assignment_ids: [],
      canceled_request_ids: [],
    });
    const requestState = await getPool().query(
      `SELECT state, review_note
         FROM site_license_pool_requests
        WHERE id=$1`,
      [request.id],
    );
    expect(requestState.rows[0]).toMatchObject({
      state: "canceled",
      review_note: "Canceled because the account was deleted.",
    });
    const refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "seat-released-for-account-deletion",
          target_account_id: account_id,
          package_id: studentPool.id,
        }),
        expect.objectContaining({
          action: "pool-request-canceled",
          target_account_id: account_id,
          request_id: request.id,
        }),
      ]),
    );
    await getPool().query(
      `UPDATE accounts
          SET deleted=true, email_address=NULL, passports=NULL
        WHERE account_id=$1`,
      [account_id],
    );
    await markVerifiedEmail(replacement_account_id, email);
    await expect(
      claimMembershipPackageSeat({
        account_id: replacement_account_id,
        package_id: studentPool.id,
      }),
    ).resolves.toEqual(
      expect.objectContaining({ account_id: replacement_account_id }),
    );
  });

  it("classifies site-license affiliation reverification status", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const current_account_id = uuid();
    const due_account_id = uuid();
    const expired_account_id = uuid();
    const instructor_account_id = uuid();
    const domain = `verify-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(current_account_id);
    await createTestAccount(due_account_id);
    await createTestAccount(expired_account_id);
    await createTestAccount(instructor_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(current_account_id, `current@${domain}`);
    await markVerifiedEmail(due_account_id, `due@${domain}`);
    await markVerifiedEmail(expired_account_id, `expired@${domain}`);
    await markVerifiedEmail(instructor_account_id, `instructor@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Reverification Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 10,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 10,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructors",
    )!;

    await claimMembershipPackageSeat({
      account_id: current_account_id,
      package_id: studentPool.id,
    });
    await claimMembershipPackageSeat({
      account_id: due_account_id,
      package_id: studentPool.id,
    });
    await claimMembershipPackageSeat({
      account_id: expired_account_id,
      package_id: studentPool.id,
    });

    const instructorRequest = await requestSiteLicensePool({
      account_id: instructor_account_id,
      package_id: instructorPool.id,
    });
    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: instructorRequest.id,
      action: "approve",
    });

    async function setVerifiedAt(account_id: string, verified_at: string) {
      await getPool().query(
        `UPDATE membership_package_assignments
            SET metadata=jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{affiliation_verified_at}',
                  to_jsonb($3::text),
                  true
                )
          WHERE package_id=$1
            AND account_id=$2`,
        [studentPool.id, account_id, verified_at],
      );
      await getPool().query(
        `UPDATE membership_grants
            SET metadata=jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{affiliation_verified_at}',
                  to_jsonb($3::text),
                  true
                )
          WHERE package_id=$1
            AND account_id=$2`,
        [studentPool.id, account_id, verified_at],
      );
    }
    await setVerifiedAt(current_account_id, "2026-05-01T00:00:00.000Z");
    await setVerifiedAt(due_account_id, "2026-04-15T00:00:00.000Z");
    await setVerifiedAt(expired_account_id, "2026-04-01T00:00:00.000Z");

    const seats = await listSiteLicenseAffiliationReverificationSeats({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
      now: new Date("2026-05-20T00:00:00.000Z"),
    });
    expect(seats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id: current_account_id,
          state: "current",
          verification_policy: "email-domain",
          matched_email_address: `current@${domain}`,
          affiliation_verified_at: new Date("2026-05-01T00:00:00.000Z"),
          reverification_due_at: new Date("2026-05-31T00:00:00.000Z"),
        }),
        expect.objectContaining({
          account_id: due_account_id,
          state: "pending_reverification",
          reverification_due_at: new Date("2026-05-15T00:00:00.000Z"),
          reverification_grace_expires_at: new Date("2026-05-25T00:00:00.000Z"),
        }),
        expect.objectContaining({
          account_id: expired_account_id,
          state: "grace_expired",
          reverification_due_at: new Date("2026-05-01T00:00:00.000Z"),
          reverification_grace_expires_at: new Date("2026-05-11T00:00:00.000Z"),
        }),
        expect.objectContaining({
          account_id: instructor_account_id,
          state: "current",
          verification_policy: "manager-approval",
          matched_email_address: `instructor@${domain}`,
        }),
      ]),
    );
    await expect(
      listSiteLicenseAffiliationReverificationSeats({
        account_id: owner_account_id,
        site_license_id: overview.site_license.id,
        states: ["pending_reverification", "grace_expired"],
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: expired_account_id,
        state: "grace_expired",
      }),
      expect.objectContaining({
        account_id: due_account_id,
        state: "pending_reverification",
      }),
    ]);

    await setAccountHomeBay(owner_account_id, "bay-1");
    const released = await releaseGraceExpiredSiteLicenseAffiliationSeats({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
      now: new Date("2026-05-20T00:00:00.000Z"),
    });
    expect(released).toEqual([
      expect.objectContaining({
        account_id: expired_account_id,
        state: "grace_expired",
      }),
    ]);
    expect(
      await listMembershipPackageAssignments({
        package_id: studentPool.id,
        include_revoked: false,
      }),
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: expired_account_id }),
      ]),
    );
    expect(
      await listMembershipPackageAssignments({
        package_id: studentPool.id,
        include_revoked: false,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: current_account_id }),
        expect.objectContaining({ account_id: due_account_id }),
      ]),
    );
    const refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "seat-released-after-reverification-grace",
          actor_account_id: owner_account_id,
          target_account_id: expired_account_id,
          package_id: studentPool.id,
          metadata: expect.objectContaining({
            assignment_id: expect.any(String),
            exclusive_group: "teaching",
            verification_policy: "email-domain",
            released_at: "2026-05-20T00:00:00.000Z",
          }),
        }),
      ]),
    );
  });

  it("refreshes email-domain site-license affiliation verification", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const pending_account_id = uuid();
    const expired_account_id = uuid();
    const wrong_domain_account_id = uuid();
    const instructor_account_id = uuid();
    const domain = `refresh-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(pending_account_id);
    await createTestAccount(expired_account_id);
    await createTestAccount(wrong_domain_account_id);
    await createTestAccount(instructor_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(pending_account_id, `pending@${domain}`);
    await markVerifiedEmail(expired_account_id, `expired@${domain}`);
    await markVerifiedEmail(wrong_domain_account_id, `wrong@${domain}`);
    await markVerifiedEmail(instructor_account_id, `instructor@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Refresh Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 10,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 10,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
      ],
    });
    const studentPool = overview.pools.find(
      (pool) => pool.pool_name === "Students",
    )!;
    const instructorPool = overview.pools.find(
      (pool) => pool.pool_name === "Instructors",
    )!;

    await claimMembershipPackageSeat({
      account_id: pending_account_id,
      package_id: studentPool.id,
    });
    await claimMembershipPackageSeat({
      account_id: expired_account_id,
      package_id: studentPool.id,
    });
    await claimMembershipPackageSeat({
      account_id: wrong_domain_account_id,
      package_id: studentPool.id,
    });
    const instructorRequest = await requestSiteLicensePool({
      account_id: instructor_account_id,
      package_id: instructorPool.id,
    });
    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: instructorRequest.id,
      action: "approve",
    });

    async function setVerifiedAt(account_id: string, verified_at: string) {
      await getPool().query(
        `UPDATE membership_package_assignments
            SET metadata=jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{affiliation_verified_at}',
                  to_jsonb($3::text),
                  true
                )
          WHERE package_id=$1
            AND account_id=$2`,
        [studentPool.id, account_id, verified_at],
      );
      await getPool().query(
        `UPDATE membership_grants
            SET metadata=jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{affiliation_verified_at}',
                  to_jsonb($3::text),
                  true
                )
          WHERE package_id=$1
            AND account_id=$2`,
        [studentPool.id, account_id, verified_at],
      );
    }
    await setVerifiedAt(pending_account_id, "2026-04-15T00:00:00.000Z");
    await setVerifiedAt(expired_account_id, "2026-04-01T00:00:00.000Z");
    await setVerifiedAt(wrong_domain_account_id, "2026-04-15T00:00:00.000Z");
    await markVerifiedEmail(wrong_domain_account_id, `wrong@example.com`);

    await expect(
      getSiteLicenseAffiliationReverificationStatusForAccount({
        account_id: pending_account_id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        pending_count: 1,
        grace_expired_count: 0,
        seats: [
          expect.objectContaining({
            account_id: pending_account_id,
            state: "pending_reverification",
            organization_name: "Example University",
            site_license_owner_account_id: owner_account_id,
            pool_name: "Students",
            can_refresh_with_verified_email: true,
          }),
        ],
      }),
    );

    await expect(
      refreshSiteLicenseAffiliationVerificationForAccount({
        account_id: pending_account_id,
        site_license_id: overview.site_license.id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: pending_account_id,
        state: "current",
        matched_email_address: `pending@${domain}`,
        affiliation_verified_at: new Date("2026-05-20T00:00:00.000Z"),
        reverification_due_at: new Date("2026-06-19T00:00:00.000Z"),
      }),
    ]);
    await expect(
      refreshSiteLicenseAffiliationVerificationForAccount({
        account_id: expired_account_id,
        site_license_id: overview.site_license.id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        account_id: expired_account_id,
        state: "current",
        affiliation_verified_at: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ]);
    await runMembershipSideEffectsPass({ limit: 100 });
    await expect(
      getSiteLicenseAffiliationReverificationStatusForAccount({
        account_id: pending_account_id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        pending_count: 0,
        grace_expired_count: 0,
        seats: [
          expect.objectContaining({
            account_id: pending_account_id,
            state: "current",
            affiliation_verified_at: new Date("2026-05-20T00:00:00.000Z"),
          }),
        ],
      }),
    );
    await expect(
      refreshSiteLicenseAffiliationVerificationForAccount({
        account_id: wrong_domain_account_id,
        site_license_id: overview.site_license.id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual([]);
    await expect(
      refreshSiteLicenseAffiliationVerificationForAccount({
        account_id: instructor_account_id,
        site_license_id: overview.site_license.id,
        now: new Date("2026-05-20T00:00:00.000Z"),
      }),
    ).resolves.toEqual([]);

    const seats = await listSiteLicenseAffiliationReverificationSeats({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
      now: new Date("2026-05-20T00:00:00.000Z"),
    });
    expect(seats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_id: pending_account_id,
          state: "current",
        }),
        expect.objectContaining({
          account_id: expired_account_id,
          state: "current",
        }),
        expect.objectContaining({
          account_id: wrong_domain_account_id,
          state: "pending_reverification",
          affiliation_verified_at: new Date("2026-04-15T00:00:00.000Z"),
        }),
        expect.objectContaining({
          account_id: instructor_account_id,
          state: "current",
          verification_policy: "manager-approval",
        }),
      ]),
    );
    const refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "seat-affiliation-reverified",
          actor_account_id: pending_account_id,
          target_account_id: pending_account_id,
          package_id: studentPool.id,
          metadata: expect.objectContaining({
            assignment_id: expect.any(String),
            previous_state: "pending_reverification",
            verification_policy: "email-domain",
            affiliation_verified_at: "2026-05-20T00:00:00.000Z",
          }),
        }),
        expect.objectContaining({
          action: "seat-affiliation-reverified",
          actor_account_id: expired_account_id,
          target_account_id: expired_account_id,
          package_id: studentPool.id,
          metadata: expect.objectContaining({
            previous_state: "grace_expired",
          }),
        }),
      ]),
    );
  });

  it("releases grace-expired site-license seats from maintenance", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const expired_account_id = uuid();
    const current_account_id = uuid();
    const domain = `maintenance-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(expired_account_id);
    await createTestAccount(current_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(expired_account_id, `expired@${domain}`);
    await markVerifiedEmail(current_account_id, `current@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Maintenance Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 10,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
      ],
    });
    const studentPool = overview.pools[0]!;

    await claimMembershipPackageSeat({
      account_id: expired_account_id,
      package_id: studentPool.id,
    });
    await claimMembershipPackageSeat({
      account_id: current_account_id,
      package_id: studentPool.id,
    });
    await getPool().query(
      `UPDATE membership_package_assignments
          SET metadata=jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{affiliation_verified_at}',
                to_jsonb(CASE
                  WHEN account_id=$2 THEN '2026-04-01T00:00:00.000Z'
                  ELSE '2026-05-01T00:00:00.000Z'
                END::text),
                true
              )
        WHERE package_id=$1
          AND account_id IN ($2, $3)`,
      [studentPool.id, expired_account_id, current_account_id],
    );

    await expect(
      runSiteLicenseAffiliationReleaseMaintenancePass({
        now: new Date("2026-05-20T00:00:00.000Z"),
        site_license_limit: 10_000,
        seat_limit: 100,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        scanned_site_licenses: expect.any(Number),
        site_licenses_with_releases: expect.any(Number),
        released_seats: expect.any(Number),
        failed_site_licenses: 0,
      }),
    );
    expect(
      await listMembershipPackageAssignments({
        package_id: studentPool.id,
        include_revoked: false,
      }),
    ).toEqual([
      expect.objectContaining({
        account_id: current_account_id,
      }),
    ]);
    const refreshedOverview = await getSiteLicenseOverview({
      account_id: owner_account_id,
      site_license_id: overview.site_license.id,
    });
    expect(refreshedOverview.recent_audit_events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "seat-released-after-reverification-grace",
          actor_account_id: null,
          target_account_id: expired_account_id,
          package_id: studentPool.id,
          metadata: expect.objectContaining({
            released_by: "site-license-affiliation-maintenance",
            released_at: "2026-05-20T00:00:00.000Z",
          }),
        }),
      ]),
    );
  });

  it("notifies users during site-license affiliation reverification grace", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const pending_account_id = uuid();
    const domain = `notify-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(pending_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(pending_account_id, `pending@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Notification Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Students",
          membership_class: studentTier,
          seat_count: 10,
          requires_approval: false,
          verification_policy: "email-domain",
          exclusive_group: "teaching",
          affiliation_reverification_days: 30,
          affiliation_reverification_grace_days: 10,
        },
      ],
    });
    const studentPool = overview.pools[0]!;
    await claimMembershipPackageSeat({
      account_id: pending_account_id,
      package_id: studentPool.id,
    });
    await getPool().query(
      `UPDATE membership_package_assignments
          SET metadata=jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{affiliation_verified_at}',
                to_jsonb('2026-04-15T00:00:00.000Z'::text),
                true
              )
        WHERE package_id=$1
          AND account_id=$2`,
      [studentPool.id, pending_account_id],
    );
    const assignments = await listMembershipPackageAssignments({
      package_id: studentPool.id,
      include_revoked: false,
    });
    const assignment = assignments.find(
      (row) => row.account_id === pending_account_id,
    )!;

    await expect(
      runSiteLicenseAffiliationReleaseMaintenancePass({
        now: new Date("2026-05-20T00:00:00.000Z"),
        site_license_limit: 10_000,
        seat_limit: 100,
        list_site_license_ids: async () => [overview.site_license.id],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        scanned_site_licenses: 1,
        site_licenses_with_notifications: 1,
        notified_seats: 1,
        released_seats: 0,
        failed_site_licenses: 0,
      }),
    );

    const dedupeKey = `site-license-affiliation-reverification:${assignment.id}:warning-14d:2026-05-25T00:00:00.000Z:${pending_account_id}`;
    const notice = await getPool().query(
      `SELECT t.target_account_id, t.dedupe_key, e.payload_json
         FROM notification_targets t
         JOIN notification_events e ON e.event_id=t.event_id
        WHERE t.dedupe_key=$1`,
      [dedupeKey],
    );
    expect(notice.rows).toEqual([
      expect.objectContaining({
        target_account_id: pending_account_id,
        payload_json: expect.objectContaining({
          title: "Notification Campus membership reverification reminder",
          site_license_id: overview.site_license.id,
          package_id: studentPool.id,
          assignment_id: assignment.id,
          stage: "warning-14d",
        }),
      }),
    ]);

    await runSiteLicenseAffiliationReleaseMaintenancePass({
      now: new Date("2026-05-20T00:00:00.000Z"),
      site_license_limit: 10_000,
      seat_limit: 100,
      list_site_license_ids: async () => [overview.site_license.id],
    });
    const duplicateCheck = await getPool().query(
      `SELECT COUNT(*)::int AS count
         FROM notification_targets
        WHERE dedupe_key=$1`,
      [dedupeKey],
    );
    expect(duplicateCheck.rows[0].count).toBe(1);
  });

  it("rechecks approval-required pool capacity at review time", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const first_account_id = uuid();
    const second_account_id = uuid();
    const domain = `cap-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(first_account_id);
    await createTestAccount(second_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(first_account_id, `first@${domain}`);
    await markVerifiedEmail(second_account_id, `second@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Capacity Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 1,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
        },
      ],
    });
    const instructorPool = overview.pools[0]!;
    const firstRequest = await requestSiteLicensePool({
      account_id: first_account_id,
      package_id: instructorPool.id,
    });
    const secondRequest = await requestSiteLicensePool({
      account_id: second_account_id,
      package_id: instructorPool.id,
    });

    await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: firstRequest.id,
      action: "approve",
    });
    await expect(
      reviewSiteLicensePoolRequest({
        actor_account_id: owner_account_id,
        request_id: secondRequest.id,
        action: "approve",
      }),
    ).rejects.toThrow("no seats available in membership package");
  });

  it("cancels approval when the current verified email is no longer eligible", async () => {
    const admin_account_id = uuid();
    const owner_account_id = uuid();
    const requester_account_id = uuid();
    const domain = `approval-${uuid().slice(0, 8)}.edu`;
    await createTestAccount(admin_account_id);
    await createTestAccount(owner_account_id);
    await createTestAccount(requester_account_id);
    await markAdmin(admin_account_id);
    await markVerifiedEmail(requester_account_id, `requester@${domain}`);

    const overview = await provisionSiteLicenseForTest({
      actor_account_id: admin_account_id,
      owner_account_id,
      name: "Approval Domain Campus",
      organization_name: "Example University",
      allowed_domains: [domain],
      pools: [
        {
          pool_name: "Instructors",
          membership_class: instructorTier,
          seat_count: 5,
          requires_approval: true,
          verification_policy: "manager-approval",
          exclusive_group: "teaching",
        },
      ],
    });
    const instructorPool = overview.pools[0]!;
    const request = await requestSiteLicensePool({
      account_id: requester_account_id,
      package_id: instructorPool.id,
    });

    await getPool().query(
      `UPDATE accounts
       SET email_address=$2,
           email_address_verified=$3::jsonb
       WHERE account_id=$1`,
      [
        requester_account_id,
        `unverified@${domain}`,
        { [`requester@${domain}`]: new Date().toISOString() },
      ],
    );
    const reviewed = await reviewSiteLicensePoolRequest({
      actor_account_id: owner_account_id,
      request_id: request.id,
      action: "approve",
    });

    expect(reviewed).toMatchObject({
      state: "canceled",
      review_note:
        "Canceled because the account's current verified email is no longer eligible for this pool.",
    });
    await expect(
      listMembershipPackageAssignments({
        package_id: instructorPool.id,
        include_revoked: false,
      }),
    ).resolves.toEqual([]);
  });
});
