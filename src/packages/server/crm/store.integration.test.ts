/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { randomUUID } from "node:crypto";

import type * as Store from "./store";
import type { CrmMutationResult, CrmOpportunityKind } from "@cocalc/util/crm";

const describePglite =
  process.env.COCALC_TEST_USE_PGLITE === "1" ? describe : describe.skip;

const actor = randomUUID();

const CRM_TABLES = [
  "crm_organizations",
  "crm_organization_domains",
  "crm_people",
  "crm_person_emails",
  "crm_person_accounts",
  "crm_organization_people",
  "crm_external_references",
  "crm_opportunities",
  "crm_tasks",
  "crm_activities",
  "crm_metric_snapshots",
  "crm_mutation_events",
] as const;

function committed<T>(value: CrmMutationResult<T>): T {
  if (value.preview) throw Error("expected a committed CRM mutation");
  return value.result;
}

describePglite("integrated CRM store", () => {
  const originalEnv = {
    COCALC_BAY_ID: process.env.COCALC_BAY_ID,
    COCALC_CLUSTER_SEED_BAY_ID: process.env.COCALC_CLUSTER_SEED_BAY_ID,
    COCALC_DB: process.env.COCALC_DB,
    COCALC_PGLITE_DATA_DIR: process.env.COCALC_PGLITE_DATA_DIR,
  };
  let store: typeof Store;
  let pool: Awaited<
    ReturnType<(typeof import("@cocalc/database/pool"))["default"]>
  >;

  beforeAll(async () => {
    process.env.COCALC_BAY_ID = "crm-test-seed";
    process.env.COCALC_CLUSTER_SEED_BAY_ID = "crm-test-seed";
    process.env.COCALC_DB = "pglite";
    process.env.COCALC_PGLITE_DATA_DIR = "memory://";
    const getPool = (await import("@cocalc/database/pool")).default;
    pool = getPool();
    await pool.query(`CREATE TABLE commercial_orders (
      id UUID PRIMARY KEY,
      order_number TEXT,
      organization_name TEXT,
      workflow_state TEXT,
      collection_state TEXT,
      fulfillment_state TEXT,
      currency TEXT,
      agreed_total NUMERIC,
      assignee_account_id UUID,
      next_action TEXT,
      next_action_due_at TIMESTAMPTZ,
      crm_organization_id UUID,
      site_license_id UUID,
      customer_account_id UUID,
      zendesk_ticket_ids INTEGER[] DEFAULT '{}',
      stripe_customer_id TEXT,
      cancelled_at TIMESTAMPTZ,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE commercial_order_contacts (
      id UUID PRIMARY KEY,
      crm_person_id UUID
    )`);
    await pool.query(`CREATE TABLE commercial_order_events (
      id UUID PRIMARY KEY,
      commercial_order_id UUID,
      event_type TEXT,
      actor_account_id UUID,
      reason TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE commercial_payments (
      id UUID PRIMARY KEY,
      commercial_order_id UUID,
      amount NUMERIC,
      currency TEXT NOT NULL DEFAULT 'usd',
      status TEXT,
      received_at TIMESTAMPTZ
    )`);
    await pool.query(`CREATE TABLE commercial_invoices (
      id UUID PRIMARY KEY,
      commercial_order_id UUID,
      amount_due NUMERIC,
      amount_paid NUMERIC,
      currency TEXT NOT NULL DEFAULT 'usd',
      status TEXT
    )`);
    await pool.query(`CREATE TABLE site_licenses (
      id UUID PRIMARY KEY,
      name TEXT,
      organization_name TEXT,
      owner_account_id UUID,
      allowed_domains TEXT[] DEFAULT '{}',
      starts_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      metadata JSONB DEFAULT '{}',
      crm_organization_id UUID,
      updated TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE membership_packages (
      id UUID PRIMARY KEY,
      kind TEXT,
      membership_class TEXT,
      seat_count INTEGER,
      starts_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      metadata JSONB DEFAULT '{}'
    )`);
    const { SCHEMA } = await import("@cocalc/util/schema");
    const { schemaNeedsSync, syncSchema } =
      await import("@cocalc/database/postgres/schema/sync");
    const crmSchema = Object.fromEntries(
      CRM_TABLES.map((name) => [name, SCHEMA[name]]),
    );
    await syncSchema(crmSchema);
    expect(await schemaNeedsSync(crmSchema)).toBe(false);
    store = await import("./store");
  });

  afterAll(async () => {
    const { closePglite } = await import("@cocalc/database/pglite");
    await closePglite();
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("previews without writing and replays an exact committed create", async () => {
    const request = {
      account_id: actor,
      display_name: `Integration University ${randomUUID()}`,
      organization_type: "university" as const,
      lifecycle_stage: "prospect" as const,
      reason: "reviewed institutional inquiry",
      source: "cli" as const,
    };
    const before = await pool.query(
      "SELECT count(*)::int AS count FROM crm_organizations",
    );
    const preview = await store.createOrganization(request);
    expect(preview.preview).toBe(true);
    const afterPreview = await pool.query(
      "SELECT count(*)::int AS count FROM crm_organizations",
    );
    expect(afterPreview.rows[0].count).toBe(before.rows[0].count);
    if (!preview.preview) throw Error("expected preview");
    const commitRequest = {
      ...request,
      commit: true,
      expected_version: preview.expected_version,
      idempotency_key: preview.idempotency_key,
    };
    const created = committed(await store.createOrganization(commitRequest));
    const replay = await store.createOrganization(commitRequest);
    expect(replay.preview).toBe(false);
    if (replay.preview) throw Error("expected replay");
    expect(replay.replayed).toBe(true);
    expect(replay.result.id).toBe(created.id);
    expect(created.customer_number).toMatch(/^CRM-\d{4}-\d{6}$/);
  });

  it("previews tasks without writing and replays one exact committed task", async () => {
    const organizationPreview = await store.createOrganization({
      account_id: actor,
      display_name: `Task Safety University ${randomUUID()}`,
      organization_type: "university",
      lifecycle_stage: "customer",
      reason: "create isolated task safety fixture",
    });
    if (!organizationPreview.preview) throw Error("expected preview");
    const organization = committed(
      await store.createOrganization({
        account_id: actor,
        display_name: organizationPreview.proposed.display_name as string,
        organization_type: "university",
        lifecycle_stage: "customer",
        reason: "create isolated task safety fixture",
        commit: true,
        expected_version: organizationPreview.expected_version,
        idempotency_key: organizationPreview.idempotency_key,
      }),
    );
    const request = {
      account_id: actor,
      organization: organization.id,
      type: "review" as const,
      assignee_account_id: actor,
      due_at: "2026-09-08T17:00:00-07:00",
      subject: `Review task safety ${randomUUID()}`,
      reason: "record isolated customer next action",
    };
    const countTasks = async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM crm_tasks WHERE organization_id=$1 AND subject=$2",
            [organization.id, request.subject],
          )
        ).rows[0].count,
      );

    expect(await countTasks()).toBe(0);
    const preview = await store.createTask(request);
    expect(preview.preview).toBe(true);
    expect(await countTasks()).toBe(0);
    if (!preview.preview) throw Error("expected preview");
    expect(preview.proposed).toMatchObject({
      due_at: "2026-09-09T00:00:00.000Z",
    });

    const commitRequest = {
      ...request,
      commit: true,
      expected_version: preview.expected_version,
      idempotency_key: preview.idempotency_key,
    };
    const created = committed(await store.createTask(commitRequest));
    const replay = await store.createTask(commitRequest);
    expect(replay.preview).toBe(false);
    if (replay.preview) throw Error("expected replay");
    expect(replay.replayed).toBe(true);
    expect(replay.result.id).toBe(created.id);
    expect(await countTasks()).toBe(1);

    for (const due_at of [
      "2026-09-08",
      "2026-09-08T17:00:00",
      "2026-02-30T17:00:00Z",
      "2026-09-08T24:00:00Z",
    ]) {
      await expect(
        store.createTask({
          ...request,
          due_at,
          subject: `Reject ambiguous due ${randomUUID()}`,
        }),
      ).rejects.toThrow(/due_at must be (?:an RFC3339|a valid RFC3339)/);
    }
  });

  it("preserves explicit activity time across preview and exact replay", async () => {
    const organizationPreview = await store.createOrganization({
      account_id: actor,
      display_name: `Activity Safety University ${randomUUID()}`,
      organization_type: "university",
      lifecycle_stage: "customer",
      relationship_owner_account_id: actor,
      reason: "create isolated activity safety fixture",
    });
    if (!organizationPreview.preview) throw Error("expected preview");
    const organization = committed(
      await store.createOrganization({
        account_id: actor,
        display_name: organizationPreview.proposed.display_name as string,
        organization_type: "university",
        lifecycle_stage: "customer",
        relationship_owner_account_id: actor,
        reason: "create isolated activity safety fixture",
        commit: true,
        expected_version: organizationPreview.expected_version,
        idempotency_key: organizationPreview.idempotency_key,
      }),
    );
    const request = {
      account_id: actor,
      organization: organization.id,
      kind: "note" as const,
      summary: `Activity safety ${randomUUID()}`,
      occurred_at: "2026-09-08T17:00:00-07:00",
      reason: "record isolated customer context",
    };
    const countActivities = async () =>
      Number(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM crm_activities WHERE organization_id=$1 AND summary=$2",
            [organization.id, request.summary],
          )
        ).rows[0].count,
      );

    expect(await countActivities()).toBe(0);
    const preview = await store.addActivity(request);
    expect(preview.preview).toBe(true);
    expect(await countActivities()).toBe(0);
    if (!preview.preview) throw Error("expected preview");
    expect(preview.proposed).toMatchObject({
      occurred_at: "2026-09-09T00:00:00.000Z",
    });

    const commitRequest = {
      ...request,
      commit: true,
      expected_version: preview.expected_version,
      idempotency_key: preview.idempotency_key,
    };
    const created = committed(await store.addActivity(commitRequest));
    const replay = await store.addActivity(commitRequest);
    expect(replay.preview).toBe(false);
    if (replay.preview) throw Error("expected replay");
    expect(replay.replayed).toBe(true);
    expect(replay.result.id).toBe(created.id);
    expect(replay.result.occurred_at).toBe("2026-09-09T00:00:00.000Z");
    expect(await countActivities()).toBe(1);

    for (const occurred_at of [
      "",
      "2026-09-08",
      "2026-09-08T17:00:00",
      "2026-02-30T17:00:00Z",
      "2026-09-08T24:00:00Z",
    ]) {
      await expect(
        store.addActivity({
          ...request,
          occurred_at,
          summary: `Reject ambiguous activity time ${randomUUID()}`,
        }),
      ).rejects.toThrow(/occurred_at must be (?:an RFC3339|a valid RFC3339)/);
    }
  });

  it("paginates filtered organization searches", async () => {
    const query = `Pagination University ${randomUUID()}`;
    const organizationIds = [randomUUID(), randomUUID()];
    for (const [index, organizationId] of organizationIds.entries()) {
      await pool.query(
        `INSERT INTO crm_organizations
           (id,customer_number,display_name,organization_type,lifecycle_stage,
            created_by_account_id,updated_by_account_id,created_at,updated_at,version)
         VALUES ($1,$2,$3,'university','customer',$4,$4,NOW(),NOW() - ($5::int * INTERVAL '1 second'),1)`,
        [organizationId, `TEST-${organizationId}`, query, actor, index],
      );
      await pool.query(
        `INSERT INTO crm_opportunities
           (id,organization_id,name,kind,stage,owner_account_id,
            expected_close_date,created_by_account_id,updated_by_account_id,
            created_at,updated_at,version)
         VALUES ($1,$2,'Annual renewal','renewal','discovery',$3,
                 '2027-01-31',$3,$3,NOW(),NOW(),1)`,
        [randomUUID(), organizationId, actor],
      );
    }

    const first = await store.searchOrganizations({
      account_id: actor,
      query,
      opportunity_kinds: ["renewal"],
      limit: 1,
      reason: "review first filtered search page",
    });
    expect(first.organizations).toHaveLength(1);
    expect(first.next_cursor).toBeTruthy();
    expect(first.truncated).toBe(true);

    const second = await store.searchOrganizations({
      account_id: actor,
      query,
      opportunity_kinds: ["renewal"],
      cursor: first.next_cursor,
      limit: 1,
      reason: "review second filtered search page",
    });
    expect(second.organizations).toHaveLength(1);
    expect(second.next_cursor).toBeUndefined();
    expect(second.truncated).toBe(false);
    expect(
      [...first.organizations, ...second.organizations]
        .map(({ id }) => id)
        .sort(),
    ).toEqual([...organizationIds].sort());
    await pool.query(
      "DELETE FROM crm_opportunities WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    );
    await pool.query(
      "DELETE FROM crm_organizations WHERE id = ANY($1::uuid[])",
      [organizationIds],
    );
  });

  it("includes only current accepted site-license offers when requested", async () => {
    const marker = `Site license queue ${randomUUID()}`;
    const cases = [
      { kind: "adoption_pilot", stage: "discovery", license: "none" },
      { kind: "new_site_license", stage: "proposal", license: "none" },
      { kind: "new_site_license", stage: "won", license: "current" },
      {
        kind: "new_site_license",
        stage: "won",
        license: "current_fallback",
      },
      { kind: "new_site_license", stage: "won", license: "unbounded" },
      { kind: "new_site_license", stage: "won", license: "expired" },
      { kind: "new_site_license", stage: "won", license: "future" },
      { kind: "new_site_license", stage: "won", license: "none" },
      { kind: "new_site_license", stage: "lost", license: "current" },
      { kind: "renewal", stage: "won", license: "current" },
    ] as const;
    const rows: Array<{
      organizationId: string;
      opportunityId: string;
      licenseId: string | null;
      licenseName: string | null;
      expected: boolean;
    }> = [];

    for (const [index, item] of cases.entries()) {
      const organizationId = randomUUID();
      const opportunityId = randomUUID();
      const orderId = item.license === "none" ? null : randomUUID();
      const licenseId = item.license === "none" ? null : randomUUID();
      const licenseName = licenseId ? `Reviewed site license ${index}` : null;
      await pool.query(
        `INSERT INTO crm_organizations
           (id,customer_number,display_name,organization_type,lifecycle_stage,
            created_by_account_id,updated_by_account_id,created_at,updated_at,version)
         VALUES ($1,$2,$3,'university','prospect',$4,$4,NOW(),NOW() - ($5::int * INTERVAL '1 second'),1)`,
        [organizationId, `TEST-${organizationId}`, marker, actor, index],
      );
      if (orderId && licenseId) {
        const startsAt =
          item.license === "unbounded"
            ? null
            : item.license === "future"
              ? "2100-01-01"
              : "2020-01-01";
        const expiresAt =
          item.license === "unbounded"
            ? null
            : item.license === "expired"
              ? "2021-01-01"
              : "2101-01-01";
        await pool.query(
          `INSERT INTO site_licenses
             (id,name,organization_name,starts_at,expires_at,metadata,crm_organization_id)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
          [
            licenseId,
            licenseName,
            marker,
            startsAt,
            expiresAt,
            JSON.stringify(
              item.license === "current_fallback"
                ? { commercial_order_id: orderId }
                : {},
            ),
            item.license === "current_fallback" ? null : organizationId,
          ],
        );
        await pool.query(
          `INSERT INTO commercial_orders
             (id,order_number,organization_name,crm_organization_id,site_license_id)
           VALUES ($1,$2,$3,$4,$5)`,
          [
            orderId,
            `TEST-${orderId}`,
            marker,
            organizationId,
            item.license === "current_fallback" ? null : licenseId,
          ],
        );
      }
      await pool.query(
        `INSERT INTO crm_opportunities
           (id,organization_id,name,kind,stage,owner_account_id,
            expected_close_date,commercial_order_id,
            created_by_account_id,updated_by_account_id,
            created_at,updated_at,version)
         VALUES ($1,$2,'Reviewed offer',$3,$4,$5,'2027-01-31',$6,$5,$5,NOW(),NOW(),1)`,
        [opportunityId, organizationId, item.kind, item.stage, actor, orderId],
      );
      rows.push({
        organizationId,
        opportunityId,
        licenseId,
        licenseName,
        expected:
          (item.stage !== "won" &&
            item.stage !== "lost" &&
            (item.kind === "adoption_pilot" ||
              item.kind === "new_site_license")) ||
          (item.kind === "new_site_license" &&
            item.stage === "won" &&
            (item.license === "current" ||
              item.license === "current_fallback" ||
              item.license === "unbounded")),
      });
    }

    const opportunityKinds: CrmOpportunityKind[] = [
      "adoption_pilot",
      "new_site_license",
    ];
    const request = {
      account_id: actor,
      opportunity_kinds: opportunityKinds,
      include_won_active_site_license_offers: true,
      reason: "review adoption and current site-license offers",
    };
    const listed = await store.listOrganizations(request);
    const searched = await store.searchOrganizations({
      ...request,
      query: marker,
    });
    const expectedIds = rows
      .filter(({ expected }) => expected)
      .map(({ organizationId }) => organizationId)
      .sort();
    expect(
      listed.organizations
        .filter(({ display_name }) => display_name === marker)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(expectedIds);
    expect(searched.organizations.map(({ id }) => id).sort()).toEqual(
      expectedIds,
    );
    const fallback = rows.find(
      (_, index) => cases[index].license === "current_fallback",
    );
    expect(fallback?.licenseId).toBeTruthy();
    expect(fallback?.licenseName).toBeTruthy();
    expect(
      (
        await store.searchOrganizations({
          ...request,
          query: fallback!.licenseName!,
        })
      ).organizations.map(({ id }) => id),
    ).toEqual([fallback!.organizationId]);
    expect(
      (
        await store.searchOrganizations({
          ...request,
          site_license_id: fallback!.licenseId!,
        })
      ).organizations.map(({ id }) => id),
    ).toEqual([fallback!.organizationId]);
    expect(
      (
        await store.searchOrganizations({
          account_id: actor,
          query: marker,
          opportunity_kinds: opportunityKinds,
          reason: "review only open adoption and site-license offers",
        })
      ).organizations.map(({ id }) => id),
    ).not.toContain(rows[2].organizationId);
    expect(
      listed.organizations.find(({ id }) => id === rows[2].organizationId),
    ).toMatchObject({
      open_opportunity_count: 0,
      open_opportunity_kinds: [],
    });
    const persisted = await pool.query<{
      id: string;
      stage: string;
      version: number;
    }>(
      "SELECT id,stage,version FROM crm_opportunities WHERE id=ANY($1::uuid[]) ORDER BY id",
      [rows.map(({ opportunityId }) => opportunityId)],
    );
    expect(persisted.rows).toEqual(
      rows
        .map(({ opportunityId }, index) => ({
          id: opportunityId,
          stage: cases[index].stage,
          version: 1,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );

    await pool.query(
      "DELETE FROM crm_opportunities WHERE organization_id=ANY($1::uuid[])",
      [rows.map(({ organizationId }) => organizationId)],
    );
    await pool.query(
      "DELETE FROM commercial_orders WHERE crm_organization_id=ANY($1::uuid[])",
      [rows.map(({ organizationId }) => organizationId)],
    );
    await pool.query("DELETE FROM site_licenses WHERE id=ANY($1::uuid[])", [
      rows.flatMap(({ licenseId }) => (licenseId ? [licenseId] : [])),
    ]);
    await pool.query("DELETE FROM crm_organizations WHERE id=ANY($1::uuid[])", [
      rows.map(({ organizationId }) => organizationId),
    ]);
  });

  it("enforces versions and evidence-based domain identity", async () => {
    const createdPreview = await store.createOrganization({
      account_id: actor,
      display_name: `Domain University ${randomUUID()}`,
      organization_type: "university",
      reason: "reviewed domain customer",
    });
    if (!createdPreview.preview) throw Error("expected preview");
    const organization = committed(
      await store.createOrganization({
        account_id: actor,
        display_name: createdPreview.proposed.display_name as string,
        organization_type: "university",
        reason: "reviewed domain customer",
        commit: true,
        expected_version: 0,
        idempotency_key: createdPreview.idempotency_key,
      }),
    );
    await expect(
      store.updateOrganization({
        account_id: actor,
        organization: organization.id,
        reason: "stale customer edit",
        commit: true,
        expected_version: organization.version + 1,
        idempotency_key: `stale-${randomUUID()}`,
        changes: { lifecycle_stage: "pilot" },
      }),
    ).rejects.toThrow("current version");

    const generic = await store.mutateDomain({
      account_id: actor,
      organization: organization.id,
      domain: "gmail.com",
      action: "verify",
      reason: "test generic identity guard",
    });
    expect(generic.preview).toBe(true);
    if (!generic.preview) throw Error("expected preview");
    expect(generic.warnings.join(" ")).toMatch(/generic/i);
    await expect(
      store.mutateDomain({
        account_id: actor,
        organization: organization.id,
        domain: "gmail.com",
        action: "verify",
        reason: "test generic identity guard",
        commit: true,
        expected_version: generic.expected_version,
        idempotency_key: generic.idempotency_key,
      }),
    ).rejects.toThrow(/generic/i);

    const domainPreview = await store.mutateDomain({
      account_id: actor,
      organization: organization.id,
      domain: "Example.EDU",
      action: "verify",
      verification_method: "institutional website",
      evidence_reference: "https://example.edu/about",
      reason: "review institutional domain evidence",
    });
    if (!domainPreview.preview) throw Error("expected preview");
    expect(domainPreview.proposed).toMatchObject({
      normalized_domain: "example.edu",
      verification_method: "institutional website",
      evidence_reference: "https://example.edu/about",
    });
  });

  it("links the intended customer account and builds Customer 360", async () => {
    const organizationPreview = await store.createOrganization({
      account_id: actor,
      display_name: `Customer 360 University ${randomUUID()}`,
      organization_type: "university",
      lifecycle_stage: "pilot",
      reason: "build customer 360 fixture",
    });
    if (!organizationPreview.preview) throw Error("expected preview");
    const organization = committed(
      await store.createOrganization({
        account_id: actor,
        display_name: organizationPreview.proposed.display_name as string,
        organization_type: "university",
        lifecycle_stage: "pilot",
        reason: "build customer 360 fixture",
        commit: true,
        expected_version: 0,
        idempotency_key: organizationPreview.idempotency_key,
      }),
    );
    const linkedAccount = randomUUID();
    const personPreview = await store.createPerson({
      account_id: actor,
      display_name: "Ada Procurement",
      organization: organization.id,
      roles: ["billing", "procurement"],
      title: "Procurement Manager",
      department: "Finance",
      email: "ada@example.edu",
      cocalc_account_id: linkedAccount,
      website: "ada.example.edu",
      linkedin_url: "https://www.linkedin.com/in/ada-procurement",
      facebook_url: "https://www.facebook.com/ada.procurement",
      note: "Primary procurement contact for the adoption pilot.",
      reason: "customer supplied billing contact",
    });
    if (!personPreview.preview) throw Error("expected preview");
    expect(personPreview.proposed).toMatchObject({
      title: "Procurement Manager",
      department: "Finance",
      website: "https://ada.example.edu/",
      linkedin_url: "https://www.linkedin.com/in/ada-procurement",
      note: "Primary procurement contact for the adoption pilot.",
    });
    const person = committed(
      await store.createPerson({
        account_id: actor,
        display_name: "Ada Procurement",
        organization: organization.id,
        roles: ["billing", "procurement"],
        title: "Procurement Manager",
        department: "Finance",
        email: "ada@example.edu",
        cocalc_account_id: linkedAccount,
        website: "ada.example.edu",
        linkedin_url: "https://www.linkedin.com/in/ada-procurement",
        facebook_url: "https://www.facebook.com/ada.procurement",
        note: "Primary procurement contact for the adoption pilot.",
        reason: "customer supplied billing contact",
        commit: true,
        expected_version: personPreview.expected_version,
        idempotency_key: personPreview.idempotency_key,
      }),
    );
    const loadedPerson = await store.getPerson({
      person: person.id,
      reason: "verify customer account relationship",
    });
    expect(loadedPerson.accounts[0]?.account_id).toBe(linkedAccount);
    expect(loadedPerson.accounts[0]?.account_id).not.toBe(actor);
    expect(loadedPerson).toMatchObject({
      website: "https://ada.example.edu/",
      linkedin_url: "https://www.linkedin.com/in/ada-procurement",
      facebook_url: "https://www.facebook.com/ada.procurement",
      note: "Primary procurement contact for the adoption pilot.",
    });

    const personUpdatePreview = await store.updatePerson({
      account_id: actor,
      person: person.id,
      changes: {
        x_url: "x.com/ada_procurement",
        note: "Coordinates procurement and pilot onboarding.",
      },
      reason: "review public profile and contact context",
    });
    if (!personUpdatePreview.preview) throw Error("expected preview");
    expect(personUpdatePreview.proposed).toMatchObject({
      x_url: "https://x.com/ada_procurement",
      note: "Coordinates procurement and pilot onboarding.",
    });
    const updatedPerson = committed(
      await store.updatePerson({
        account_id: actor,
        person: person.id,
        changes: {
          x_url: "x.com/ada_procurement",
          note: "Coordinates procurement and pilot onboarding.",
        },
        reason: "review public profile and contact context",
        commit: true,
        expected_version: personUpdatePreview.expected_version,
        idempotency_key: personUpdatePreview.idempotency_key,
      }),
    );
    expect(updatedPerson).toMatchObject({
      x_url: "https://x.com/ada_procurement",
      note: "Coordinates procurement and pilot onboarding.",
    });

    const emailPreview = await store.mutatePersonEmail({
      account_id: actor,
      person: person.id,
      email: "ada@example.edu",
      action: "update",
      verified: true,
      reason: "verify customer supplied contact email",
    });
    if (!emailPreview.preview) throw Error("expected preview");
    expect(emailPreview.proposed).toMatchObject({
      action: "update",
      kind: "work",
      is_primary: true,
      verified: true,
    });
    committed(
      await store.mutatePersonEmail({
        account_id: actor,
        person: person.id,
        email: "ada@example.edu",
        action: "update",
        verified: true,
        reason: "verify customer supplied contact email",
        commit: true,
        expected_version: emailPreview.expected_version,
        idempotency_key: emailPreview.idempotency_key,
      }),
    );
    const accountPreview = await store.mutatePersonAccount({
      account_id: actor,
      person: person.id,
      linked_account_id: linkedAccount,
      action: "verify",
      evidence_reference: "account owner confirmed the link",
      reason: "verify contact CoCalc account",
    });
    if (!accountPreview.preview) throw Error("expected preview");
    expect(accountPreview.proposed).toMatchObject({
      action: "verify",
      state: "verified",
      evidence_reference: "account owner confirmed the link",
    });
    committed(
      await store.mutatePersonAccount({
        account_id: actor,
        person: person.id,
        linked_account_id: linkedAccount,
        action: "verify",
        evidence_reference: "account owner confirmed the link",
        reason: "verify contact CoCalc account",
        commit: true,
        expected_version: accountPreview.expected_version,
        idempotency_key: accountPreview.idempotency_key,
      }),
    );
    const ticketPreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organization.id,
      action: "verify",
      provider: "zendesk",
      object_kind: "ticket",
      external_id: "20529",
      label: "OES pilot inquiry",
      metadata: { status: "open" },
      reason: "link reviewed support request",
    });
    if (!ticketPreview.preview) throw Error("expected preview");
    expect(ticketPreview.proposed).toMatchObject({
      action: "verify",
      label: "OES pilot inquiry",
      metadata: { status: "open" },
    });
    committed(
      await store.mutateExternalReference({
        account_id: actor,
        organization: organization.id,
        action: "verify",
        provider: "zendesk",
        object_kind: "ticket",
        external_id: "20529",
        label: "OES pilot inquiry",
        metadata: { status: "open" },
        reason: "link reviewed support request",
        commit: true,
        expected_version: ticketPreview.expected_version,
        idempotency_key: ticketPreview.idempotency_key,
      }),
    );
    const supportContext = await store.getSupportContext({
      ticket_id: 20529,
      requester_email: "ada@example.edu",
      requester_account_id: linkedAccount,
      reason: "correlate reviewed support request",
    });
    expect(supportContext.candidates).toHaveLength(1);
    expect(supportContext.candidates[0].linked).toBe(true);
    expect(
      supportContext.candidates[0].evidence.map(({ kind }) => kind).sort(),
    ).toEqual(["cocalc_account", "verified_email", "zendesk_ticket"]);
    for (const query of [
      organization.id,
      organization.customer_number,
      organization.display_name,
    ]) {
      expect(
        (
          await store.searchOrganizations({
            account_id: actor,
            query,
            reason: "hydrate an existing customer selector",
          })
        ).organizations.map(({ id }) => id),
      ).toContain(organization.id);
    }
    expect(
      (
        await store.searchOrganizations({
          account_id: actor,
          linked_account_id: linkedAccount,
          reason: "find a customer by linked CoCalc account",
        })
      ).organizations.map(({ id }) => id),
    ).toContain(organization.id);
    expect(
      (
        await store.searchOrganizations({
          account_id: actor,
          query: organization.id,
          linked_account_id: randomUUID(),
          reason: "exclude a customer not linked to the requested account",
        })
      ).organizations,
    ).toHaveLength(0);
    expect(
      (
        await store.listPeople({
          organization: organization.id,
          search: person.id,
          reason: "hydrate an existing contact selector",
        })
      ).people.map(({ id }) => id),
    ).toContain(person.id);

    const opportunityPreview = await store.createOpportunity({
      account_id: actor,
      organization: organization.id,
      name: "Campus adoption pilot",
      kind: "adoption_pilot",
      owner_account_id: actor,
      expected_value: "3900",
      expected_close_date: "2026-09-30",
      service_starts_at: "2026-09-01T00:00:00Z",
      service_ends_at: "2027-06-30T23:59:59Z",
      source_zendesk_ticket_ids: [20529],
      reason: "reviewed growth opportunity",
    });
    if (!opportunityPreview.preview) throw Error("expected preview");
    expect(opportunityPreview.proposed).toMatchObject({
      service_starts_at: "2026-09-01T00:00:00.000Z",
      service_ends_at: "2027-06-30T23:59:59.000Z",
      source_zendesk_ticket_ids: [20529],
    });
    const opportunity = committed(
      await store.createOpportunity({
        account_id: actor,
        organization: organization.id,
        name: "Campus adoption pilot",
        kind: "adoption_pilot",
        owner_account_id: actor,
        expected_value: "3900",
        expected_close_date: "2026-09-30",
        service_starts_at: "2026-09-01T00:00:00Z",
        service_ends_at: "2027-06-30T23:59:59Z",
        source_zendesk_ticket_ids: [20529],
        reason: "reviewed growth opportunity",
        commit: true,
        expected_version: opportunityPreview.expected_version,
        idempotency_key: opportunityPreview.idempotency_key,
      }),
    );
    expect(opportunity).toMatchObject({
      expected_close_date: "2026-09-30",
      service_starts_at: "2026-09-01T00:00:00.000Z",
      service_ends_at: "2027-06-30T23:59:59.000Z",
      source_zendesk_ticket_ids: [20529],
    });
    const pilotCustomers = await store.listOrganizations({
      account_id: actor,
      opportunity_kinds: ["adoption_pilot"],
      reason: "review customers with open pilot opportunities",
    });
    expect(
      pilotCustomers.organizations.find(({ id }) => id === organization.id),
    ).toMatchObject({
      open_opportunity_count: 1,
      open_opportunity_kinds: ["adoption_pilot"],
    });
    expect(
      (
        await store.searchOrganizations({
          account_id: actor,
          query: organization.display_name,
          opportunity_kinds: ["adoption_pilot"],
          reason: "search customers with open pilot opportunities",
        })
      ).organizations.map(({ id }) => id),
    ).toContain(organization.id);
    expect(
      await store.searchOrganizations({
        account_id: actor,
        query: organization.display_name,
        opportunity_kinds: ["renewal"],
        reason: "exclude search matches without a renewal opportunity",
      }),
    ).toMatchObject({ organizations: [] });
    const taskPreview = await store.createTask({
      account_id: actor,
      organization: organization.id,
      opportunity: opportunity.id,
      type: "procurement",
      assignee_account_id: actor,
      due_at: "2026-09-01T17:00:00.000Z",
      subject: "Obtain purchase order",
      zendesk_ticket_id: 20529,
      reason: "record explicit next action",
    });
    if (!taskPreview.preview) throw Error("expected preview");
    expect(taskPreview.proposed).toMatchObject({ zendesk_ticket_id: 20529 });
    const task = committed(
      await store.createTask({
        account_id: actor,
        organization: organization.id,
        opportunity: opportunity.id,
        type: "procurement",
        assignee_account_id: actor,
        due_at: "2026-09-01T17:00:00.000Z",
        subject: "Obtain purchase order",
        zendesk_ticket_id: 20529,
        reason: "record explicit next action",
        commit: true,
        expected_version: taskPreview.expected_version,
        idempotency_key: taskPreview.idempotency_key,
      }),
    );
    expect(task.zendesk_ticket_id).toBe(20529);
    const relationPreview = await store.mutateOrganizationPerson({
      account_id: actor,
      organization: organization.id,
      person: person.id,
      action: "update",
      roles: ["billing", "decision_maker"],
      title: "Senior Procurement Manager",
      department: "Central Finance",
      state: "active",
      reason: "update reviewed customer contact role",
    });
    if (!relationPreview.preview) throw Error("expected preview");
    expect(relationPreview.proposed).toMatchObject({
      action: "update",
      roles: ["billing", "decision_maker"],
      title: "Senior Procurement Manager",
      department: "Central Finance",
      state: "active",
    });
    const activityPreview = await store.addActivity({
      account_id: actor,
      organization: organization.id,
      person: person.id,
      opportunity: opportunity.id,
      task: task.id,
      kind: "meeting",
      summary: "Reviewed procurement timeline",
      details: "Customer expects a purchase order next week.",
      occurred_at: "2026-08-24T12:00:00Z",
      reason: "record customer meeting",
    });
    if (!activityPreview.preview) throw Error("expected preview");
    expect(activityPreview.proposed).toMatchObject({
      person_id: person.id,
      opportunity_id: opportunity.id,
      task_id: task.id,
      kind: "meeting",
      source: "manual",
      occurred_at: "2026-08-24T12:00:00.000Z",
    });
    await expect(
      store.createOrderFromOpportunity({
        account_id: actor,
        opportunity: opportunity.id,
        next_action: "Obtain purchase order",
        reason: "reject a premature receivables handoff",
      }),
    ).rejects.toThrow(/must be in procurement/);
    let acceptedOpportunity = opportunity;
    for (const stage of [
      "qualified",
      "proposal",
      "verbal_commitment",
      "procurement",
    ] as const) {
      const transitionPreview = await store.transitionOpportunity({
        account_id: actor,
        opportunity: opportunity.id,
        stage,
        reason: `advance reviewed opportunity to ${stage}`,
      });
      if (!transitionPreview.preview) throw Error("expected preview");
      acceptedOpportunity = committed(
        await store.transitionOpportunity({
          account_id: actor,
          opportunity: opportunity.id,
          stage,
          reason: `advance reviewed opportunity to ${stage}`,
          commit: true,
          expected_version: transitionPreview.expected_version,
          idempotency_key: transitionPreview.idempotency_key,
        }),
      );
    }
    expect(acceptedOpportunity.stage).toBe("procurement");
    const orderPreview = await store.createOrderFromOpportunity({
      account_id: actor,
      opportunity: opportunity.id,
      billing_contact_person: person.id,
      collection_mode: "stripe_invoice",
      payment_terms_days: 30,
      next_action: "Obtain purchase order",
      next_action_due_at: "2026-09-02T17:00:00Z",
      reason: "review accepted opportunity order snapshot",
    });
    if (!orderPreview.preview) throw Error("expected preview");
    expect(orderPreview.proposed).toMatchObject({
      opportunity_id: opportunity.id,
      opportunity_stage: "procurement",
      resulting_opportunity_stage: "won",
      collection_mode: "stripe_invoice",
      payment_terms_days: 30,
      next_action: "Obtain purchase order",
      next_action_due_at: "2026-09-02T17:00:00.000Z",
      contacts: [
        {
          crm_person_id: person.id,
          name_snapshot: "Ada Procurement",
          email_snapshot: "ada@example.edu",
        },
      ],
    });
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO commercial_orders
         (id,order_number,organization_name,workflow_state,collection_state,fulfillment_state,currency,agreed_total,crm_organization_id)
       VALUES($1,'AR-2026-TEST','Customer 360 University','awaiting_payment','invoiced','not_provisioned','usd',3900,$2)`,
      [orderId, organization.id],
    );
    await pool.query(
      `INSERT INTO commercial_order_events
         (id,commercial_order_id,event_type,actor_account_id,reason)
       VALUES($1,$2,'invoice-sent',$3,'invoice sent after procurement review')`,
      [randomUUID(), orderId, actor],
    );
    await pool.query(
      `INSERT INTO commercial_payments
         (id,commercial_order_id,amount,status,received_at)
       VALUES($1,$2,1200,'succeeded','2026-08-24T12:00:00Z'),
             ($3,$2,500,'failed','2026-08-24T13:00:00Z')`,
      [randomUUID(), orderId, randomUUID()],
    );
    // A second order in GBP: amounts stay per currency and are never summed.
    const gbpOrderId = randomUUID();
    await pool.query(
      `INSERT INTO commercial_orders
         (id,order_number,organization_name,workflow_state,collection_state,fulfillment_state,currency,agreed_total,crm_organization_id)
       VALUES($1,'AR-2026-TESTGBP','Customer 360 University','awaiting_payment','open','not_provisioned','gbp',1000,$2)`,
      [gbpOrderId, organization.id],
    );
    await pool.query(
      `INSERT INTO commercial_payments
         (id,commercial_order_id,amount,currency,status,received_at)
       VALUES($1,$2,300,'gbp','succeeded','2026-09-01T12:00:00Z')`,
      [randomUUID(), gbpOrderId],
    );
    await pool.query(
      `INSERT INTO commercial_invoices
         (id,commercial_order_id,amount_due,amount_paid,currency,status)
       VALUES($1,$2,1000,300,'gbp','open'),
             ($3,$4,3900,1200,'usd','open')`,
      [randomUUID(), gbpOrderId, randomUUID(), orderId],
    );
    const metrics = await store.getCustomerMetrics({
      organization: organization.id,
      reason: "verify canonical payment metrics",
    });
    expect(metrics.commercial_spend_by_year_by_currency).toEqual({
      "2026": { gbp: "300", usd: "1200" },
    });
    expect(metrics.outstanding_receivables_by_currency).toEqual({
      gbp: "700",
      usd: "2700",
    });
    // Legacy fields keep their pre-GBP shape, restricted to USD, so an older
    // client still running during a rolling upgrade reads correct numbers.
    expect(metrics.commercial_spend_by_year).toEqual({ "2026": "1200" });
    expect(metrics.outstanding_receivables).toBe("2700");
    expect(
      Object.values(metrics.commercial_spend_by_year).reduce(
        (sum, value) => sum + Number(value),
        0,
      ),
    ).toBe(1200);
    const summary = (
      await store.listOrganizations({
        account_id: actor,
        reason: "verify per-currency receivables in the customer queue",
      })
    ).organizations.find(({ id }) => id === organization.id);
    expect(summary).toMatchObject({
      outstanding_receivables: "2700",
      outstanding_receivables_by_currency: { gbp: "700", usd: "2700" },
    });
    expect(Number(summary?.outstanding_receivables)).toBe(2700);
    const customer = await store.getOrganization({
      organization: organization.customer_number,
      reason: "review customer 360 fixture",
    });
    expect(customer.people.map(({ display_name }) => display_name)).toContain(
      "Ada Procurement",
    );
    expect(customer.opportunities.map(({ id }) => id)).toContain(
      opportunity.id,
    );
    expect(customer.tasks.map(({ subject }) => subject)).toContain(
      "Obtain purchase order",
    );
    expect(customer.activities.length).toBeGreaterThanOrEqual(4);
    expect(
      customer.activities.some(
        ({ source, summary }) =>
          source === "commercial_order" && summary === "Invoice Sent",
      ),
    ).toBe(true);
  });

  async function deleteOrderLinkFixtures(organizationIds: string[]) {
    for (const statement of [
      "DELETE FROM crm_activities WHERE organization_id=ANY($1::uuid[])",
      "DELETE FROM crm_mutation_events WHERE organization_id=ANY($1::uuid[])",
      "DELETE FROM crm_opportunities WHERE organization_id=ANY($1::uuid[])",
      "DELETE FROM commercial_orders WHERE crm_organization_id=ANY($1::uuid[])",
      "DELETE FROM crm_organizations WHERE id=ANY($1::uuid[])",
    ]) {
      await pool.query(statement, [organizationIds]);
    }
  }

  it("links an existing order under review and unlinks a mistaken link", async () => {
    async function commit<T>(
      run: (request: any) => Promise<CrmMutationResult<T>>,
      request: Record<string, unknown>,
    ): Promise<T> {
      const preview = await run(request);
      if (!preview.preview) throw Error("expected preview");
      return committed(
        await run({
          ...request,
          commit: true,
          expected_version: preview.expected_version,
          idempotency_key: preview.idempotency_key,
        }),
      );
    }
    const organizationIds: string[] = [];
    async function organization(label: string) {
      const created = await commit(store.createOrganization, {
        account_id: actor,
        display_name: `${label} ${randomUUID()}`,
        organization_type: "university",
        lifecycle_stage: "customer",
        reason: "reviewed order linkage fixture",
      });
      organizationIds.push(created.id);
      return created;
    }
    async function opportunity(organizationId: string, stage: string) {
      // Unique names: identical payloads would replay one committed create.
      const created = await commit(store.createOpportunity, {
        account_id: actor,
        organization: organizationId,
        name: `Order linkage ${stage} ${randomUUID()}`,
        kind: "new_site_license",
        owner_account_id: actor,
        expected_value: "900",
        expected_close_date: "2026-08-20",
        reason: "reviewed order linkage fixture",
      });
      await pool.query("UPDATE crm_opportunities SET stage=$1 WHERE id=$2", [
        stage,
        created.id,
      ]);
      return created;
    }
    async function order(
      organizationId: string,
      { cancelled = false }: { cancelled?: boolean } = {},
    ) {
      const id = randomUUID();
      const orderNumber = `AR-LINK-${id.slice(0, 8).toUpperCase()}`;
      await pool.query(
        `INSERT INTO commercial_orders
           (id,order_number,organization_name,workflow_state,collection_state,fulfillment_state,currency,agreed_total,crm_organization_id,cancelled_at)
         VALUES($1,$2,'Order linkage fixture',$3,'paid','provisioned','usd',900,$4,$5)`,
        [
          id,
          orderNumber,
          cancelled ? "cancelled" : "complete",
          organizationId,
          cancelled ? new Date() : null,
        ],
      );
      return { id, orderNumber };
    }
    const linkedOrderOf = async (opportunityId: string) =>
      (
        await pool.query(
          "SELECT commercial_order_id FROM crm_opportunities WHERE id=$1",
          [opportunityId],
        )
      ).rows[0].commercial_order_id;

    try {
      const customer = await organization("Linked University");
      const otherCustomer = await organization("Other University");
      const won = await opportunity(customer.id, "won");
      const otherWon = await opportunity(customer.id, "won");
      const lost = await opportunity(customer.id, "lost");
      const paid = await order(customer.id);

      // A preview writes nothing, and the order resolves by number in any case.
      const request = {
        account_id: actor,
        opportunity: won.id,
        order: paid.orderNumber.toLowerCase(),
        reason: "link the order raised directly in receivables",
      };
      const preview = await store.linkOpportunityCommercialOrder(request);
      if (!preview.preview) throw Error("expected preview");
      expect(preview.proposed).toMatchObject({ commercial_order_id: paid.id });
      expect(preview.warnings).toEqual([]);
      expect(await linkedOrderOf(won.id)).toBeNull();

      const commitRequest = {
        ...request,
        commit: true,
        expected_version: preview.expected_version,
        idempotency_key: preview.idempotency_key,
      };
      const linked = committed(
        await store.linkOpportunityCommercialOrder(commitRequest),
      );
      expect(linked.commercial_order_id).toBe(paid.id);
      expect(linked.stage).toBe("won");
      const activity = await pool.query(
        "SELECT summary,metadata FROM crm_activities WHERE opportunity_id=$1 AND commercial_order_id=$2",
        [won.id, paid.id],
      );
      expect(activity.rows).toEqual([
        {
          summary: `Linked commercial order ${paid.orderNumber}`,
          // This harness declares agreed_total as plain NUMERIC, so equal
          // amounts come back in different formats; comparing them as
          // decimals keeps that from producing a warning.
          metadata: {
            agreed_total: "900",
            expected_value: "900.0000000000",
            warnings_at_commit: [],
          },
        },
      ]);

      // Retrying a commit whose response was lost replays it rather than
      // refusing because the link it made now exists.
      const replay = await store.linkOpportunityCommercialOrder(commitRequest);
      if (replay.preview) throw Error("expected replay");
      expect(replay.replayed).toBe(true);

      await expect(
        store.linkOpportunityCommercialOrder({
          ...request,
          opportunity: otherWon.id,
        }),
      ).rejects.toThrow(
        "commercial order is already linked to another opportunity",
      );
      await expect(
        store.linkOpportunityCommercialOrder({
          ...request,
          opportunity: otherWon.id,
          order: (await order(otherCustomer.id)).id,
        }),
      ).rejects.toThrow(
        "commercial order belongs to a different organization than the opportunity",
      );
      await expect(
        store.linkOpportunityCommercialOrder({
          ...request,
          opportunity: otherWon.id,
          order: (await order(customer.id, { cancelled: true })).id,
        }),
      ).rejects.toThrow("a cancelled commercial order cannot be linked");
      await expect(
        store.linkOpportunityCommercialOrder({
          ...request,
          opportunity: lost.id,
          order: (await order(customer.id)).id,
        }),
      ).rejects.toThrow(
        "a lost opportunity cannot be linked to a commercial order",
      );

      // Unlinking names the order, so it cannot remove a different link.
      const unlinkRequest = {
        account_id: actor,
        opportunity: won.id,
        order: paid.id,
        reason: "the order belongs to a different opportunity",
      };
      await expect(
        store.unlinkOpportunityCommercialOrder({
          ...unlinkRequest,
          order: (await order(customer.id)).id,
        }),
      ).rejects.toThrow("opportunity is not linked to that commercial order");
      const unlinkPreview =
        await store.unlinkOpportunityCommercialOrder(unlinkRequest);
      if (!unlinkPreview.preview) throw Error("expected preview");
      expect(unlinkPreview.warnings).toEqual([
        "the opportunity stays won and will be reported as a won opportunity without a commercial order until another order is linked",
      ]);
      const unlinkCommit = {
        ...unlinkRequest,
        commit: true,
        expected_version: unlinkPreview.expected_version,
        idempotency_key: unlinkPreview.idempotency_key,
      };
      const unlinked = committed(
        await store.unlinkOpportunityCommercialOrder(unlinkCommit),
      );
      expect(unlinked.commercial_order_id).toBeNull();
      expect(unlinked.stage).toBe("won");
      const unlinkReplay =
        await store.unlinkOpportunityCommercialOrder(unlinkCommit);
      if (unlinkReplay.preview) throw Error("expected replay");
      expect(unlinkReplay.replayed).toBe(true);

      // The freed order can now be linked to the opportunity it belongs to.
      await commit(store.linkOpportunityCommercialOrder, {
        ...request,
        opportunity: otherWon.id,
      });
      expect(await linkedOrderOf(otherWon.id)).toBe(paid.id);
      expect(await linkedOrderOf(won.id)).toBeNull();

      // A later correction must not stop an old response-lost request from
      // replaying, nor let that replay replace the newer relationship.
      const replacement = await order(customer.id);
      await commit(store.linkOpportunityCommercialOrder, {
        ...request,
        order: replacement.id,
      });
      for (const [operation, savedRequest] of [
        [store.linkOpportunityCommercialOrder, commitRequest],
        [store.unlinkOpportunityCommercialOrder, unlinkCommit],
      ] as const) {
        expect(await operation(savedRequest)).toMatchObject({ replayed: true });
        expect(await linkedOrderOf(won.id)).toBe(replacement.id);
        expect(await linkedOrderOf(otherWon.id)).toBe(paid.id);
      }
    } finally {
      await deleteOrderLinkFixtures(organizationIds);
    }
  });

  it("re-links after an unlink and refuses changes made after the preview", async () => {
    const organizationIds: string[] = [];
    try {
      const orgRequest = {
        account_id: actor,
        display_name: `Relink University ${randomUUID()}`,
        organization_type: "university" as const,
        lifecycle_stage: "customer" as const,
        reason: "reviewed relink fixture",
      };
      const orgPreview = await store.createOrganization(orgRequest);
      if (!orgPreview.preview) throw Error("expected preview");
      const customer = committed(
        await store.createOrganization({
          ...orgRequest,
          commit: true,
          expected_version: orgPreview.expected_version,
          idempotency_key: orgPreview.idempotency_key,
        }),
      );
      organizationIds.push(customer.id);
      const oppRequest = {
        account_id: actor,
        organization: customer.id,
        name: `Relink ${randomUUID()}`,
        kind: "new_site_license" as const,
        owner_account_id: actor,
        expected_value: "900",
        expected_close_date: "2026-08-20",
        reason: "reviewed relink fixture",
      };
      const oppPreview = await store.createOpportunity(oppRequest);
      if (!oppPreview.preview) throw Error("expected preview");
      const opportunity = committed(
        await store.createOpportunity({
          ...oppRequest,
          commit: true,
          expected_version: oppPreview.expected_version,
          idempotency_key: oppPreview.idempotency_key,
        }),
      );
      await pool.query("UPDATE crm_opportunities SET stage='won' WHERE id=$1", [
        opportunity.id,
      ]);
      const orderId = randomUUID();
      await pool.query(
        `INSERT INTO commercial_orders
           (id,order_number,organization_name,workflow_state,collection_state,fulfillment_state,currency,agreed_total,crm_organization_id)
         VALUES($1,$2,'Relink fixture','complete','paid','provisioned','usd',900,$3)`,
        [orderId, `AR-RELINK-${orderId.slice(0, 8)}`, customer.id],
      );
      const linkRequest = {
        account_id: actor,
        opportunity: opportunity.id,
        order: orderId,
        reason: "link the reviewed order",
      };
      const unlinkRequest = { ...linkRequest, reason: "unlink the order" };
      const link = store.linkOpportunityCommercialOrder;
      const unlink = store.unlinkOpportunityCommercialOrder;
      async function previewThenCommit(
        operation: typeof link,
        request: typeof linkRequest,
      ) {
        const preview = await operation(request);
        if (!preview.preview) throw Error("expected preview");
        return committed(
          await operation({
            ...request,
            commit: true,
            expected_version: preview.expected_version,
            idempotency_key: preview.idempotency_key,
          }),
        );
      }
      const current = async () =>
        (
          await pool.query(
            `SELECT o.commercial_order_id, o.version,
                    o.version + co.version AS link_version
               FROM crm_opportunities o, commercial_orders co
              WHERE o.id=$1 AND co.id=$2`,
            [opportunity.id, orderId],
          )
        ).rows[0];

      // Simulate a concurrent edit after the preview reads the order but before
      // it returns. The token must still describe the displayed, older total.
      const beforeRace = await current();
      const query = pool.query.bind(pool);
      let changedDuringPreview = false;
      const querySpy = jest.spyOn(pool, "query").mockImplementation((async (
        ...args: any[]
      ) => {
        const result = await (query as any)(...args);
        if (
          !changedDuringPreview &&
          `${args[0]}`.includes("SELECT id,order_number,crm_organization_id")
        ) {
          changedDuringPreview = true;
          await query(
            "UPDATE commercial_orders SET agreed_total=925, version=version+1 WHERE id=$1",
            [orderId],
          );
        }
        return result;
      }) as any);
      let racingPreview: Awaited<ReturnType<typeof link>>;
      try {
        racingPreview = await link(linkRequest);
      } finally {
        querySpy.mockRestore();
      }
      if (!racingPreview.preview) throw Error("expected preview");
      expect(changedDuringPreview).toBe(true);
      expect(racingPreview.proposed.agreed_total).toBe("900");
      expect(racingPreview.expected_version).toBe(beforeRace.link_version);
      await expect(
        link({
          ...linkRequest,
          commit: true,
          expected_version: racingPreview.expected_version,
          idempotency_key: racingPreview.idempotency_key,
        }),
      ).rejects.toThrow("CRM record changed");

      // Identical link, unlink, link: the second link is written, not
      // replayed from the first.
      await previewThenCommit(link, linkRequest);
      await previewThenCommit(unlink, unlinkRequest);
      expect((await current()).commercial_order_id).toBeNull();
      await previewThenCommit(link, linkRequest);
      expect((await current()).commercial_order_id).toBe(orderId);

      // A commit under a new key for a link that already exists skips the
      // retry pre-check and is refused inside the transaction.
      await expect(
        link({
          ...linkRequest,
          commit: true,
          expected_version: (await current()).link_version,
          idempotency_key: `new-key-${randomUUID()}`,
        }),
      ).rejects.toThrow("opportunity already has a commercial order");

      await previewThenCommit(unlink, unlinkRequest);
      // The same shortcut for unlink once the link is already gone.
      await expect(
        unlink({
          ...unlinkRequest,
          commit: true,
          expected_version: (await current()).version,
          idempotency_key: `new-key-${randomUUID()}`,
        }),
      ).rejects.toThrow("opportunity is not linked to that commercial order");

      // The order total changes after the preview: the reviewed version
      // covers the order, so the commit is refused instead of linking an
      // amount the reviewer never saw.
      const staleTotal = await link(linkRequest);
      if (!staleTotal.preview) throw Error("expected preview");
      await pool.query(
        "UPDATE commercial_orders SET agreed_total=950, version=version+1 WHERE id=$1",
        [orderId],
      );
      await expect(
        link({
          ...linkRequest,
          commit: true,
          expected_version: staleTotal.expected_version,
          idempotency_key: staleTotal.idempotency_key,
        }),
      ).rejects.toThrow("CRM record changed");
      expect((await current()).commercial_order_id).toBeNull();

      // A committed link still replays after both records change, because the
      // idempotency payload hashes only stable request data.
      const replayable = await link(linkRequest);
      if (!replayable.preview) throw Error("expected preview");
      const replayRequest = {
        ...linkRequest,
        commit: true,
        expected_version: replayable.expected_version,
        idempotency_key: replayable.idempotency_key,
      };
      committed(await link(replayRequest));
      await pool.query(
        "UPDATE crm_opportunities SET expected_value=1200, version=version+1 WHERE id=$1",
        [opportunity.id],
      );
      await pool.query(
        "UPDATE commercial_orders SET agreed_total=1200, version=version+1 WHERE id=$1",
        [orderId],
      );
      const replay = await link(replayRequest);
      if (replay.preview) throw Error("expected replay");
      expect(replay.replayed).toBe(true);
      await previewThenCommit(unlink, unlinkRequest);

      // The order is cancelled between the preview and the commit; the
      // commit's own read of the order sees it.
      const preview = await link(linkRequest);
      if (!preview.preview) throw Error("expected preview");
      await pool.query(
        "UPDATE commercial_orders SET workflow_state='cancelled', cancelled_at=NOW() WHERE id=$1",
        [orderId],
      );
      await expect(
        link({
          ...linkRequest,
          commit: true,
          expected_version: preview.expected_version,
          idempotency_key: preview.idempotency_key,
        }),
      ).rejects.toThrow("a cancelled commercial order cannot be linked");
      expect((await current()).commercial_order_id).toBeNull();
    } finally {
      await deleteOrderLinkFixtures(organizationIds);
    }
  });

  it("merges overlapping domains and people without duplicate-key failures", async () => {
    const sourceId = randomUUID();
    const destinationId = randomUUID();
    const personId = randomUUID();
    await pool.query(
      `INSERT INTO crm_organizations
         (id,customer_number,display_name,organization_type,lifecycle_stage,created_by_account_id,updated_by_account_id)
       VALUES
         ($1,'CRM-2026-900001','Merge Source','university','prospect',$3,$3),
         ($2,'CRM-2026-900002','Merge Destination','university','customer',$3,$3)`,
      [sourceId, destinationId, actor],
    );
    await pool.query(
      `INSERT INTO crm_people
         (id,display_name,created_by_account_id,updated_by_account_id)
       VALUES($1,'Shared Contact',$2,$2)`,
      [personId, actor],
    );
    await pool.query(
      `INSERT INTO crm_organization_people
         (id,organization_id,person_id,roles,title)
       VALUES
         ($1,$3,$5,ARRAY['billing'],'Billing contact'),
         ($2,$4,$5,ARRAY['decision_maker'],'Dean')`,
      [randomUUID(), randomUUID(), sourceId, destinationId, personId],
    );
    await pool.query(
      `INSERT INTO crm_organization_domains
         (id,organization_id,normalized_domain,display_domain,kind,state,generic_domain,created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$3,'merge.example.edu','merge.example.edu','primary','verified',FALSE,$5,$5),
         ($2,$4,'merge.example.edu','merge.example.edu','secondary','suggested',FALSE,$5,$5)`,
      [randomUUID(), randomUUID(), sourceId, destinationId, actor],
    );
    const preview = await store.mergeOrganizations({
      account_id: actor,
      source_organization: sourceId,
      destination_organization: destinationId,
      reason: "reviewed duplicate institutional records",
    });
    if (!preview.preview) throw Error("expected preview");
    committed(
      await store.mergeOrganizations({
        account_id: actor,
        source_organization: sourceId,
        destination_organization: destinationId,
        reason: "reviewed duplicate institutional records",
        commit: true,
        expected_version: preview.expected_version,
        idempotency_key: preview.idempotency_key,
      }),
    );
    const source = await pool.query(
      "SELECT status,merged_into_organization_id FROM crm_organizations WHERE id=$1",
      [sourceId],
    );
    expect(source.rows[0]).toMatchObject({
      status: "merged",
      merged_into_organization_id: destinationId,
    });
    const domains = await pool.query(
      "SELECT state FROM crm_organization_domains WHERE organization_id=$1 AND normalized_domain='merge.example.edu'",
      [destinationId],
    );
    expect(domains.rows).toEqual([{ state: "verified" }]);
    const relationship = await pool.query(
      "SELECT roles FROM crm_organization_people WHERE organization_id=$1 AND person_id=$2",
      [destinationId, personId],
    );
    expect(relationship.rows[0].roles.sort()).toEqual([
      "billing",
      "decision_maker",
    ]);
  });

  it("backfills a reviewed business customer once and safely replays the batch", async () => {
    const orderId = randomUUID();
    const licenseId = randomUUID();
    const customerAccountId = randomUUID();
    const organizationName = `Backfill University ${randomUUID()}`;
    await pool.query(
      `INSERT INTO commercial_orders
         (id,order_number,organization_name,workflow_state,collection_state,fulfillment_state,currency,agreed_total,customer_account_id,zendesk_ticket_ids,stripe_customer_id)
       VALUES($1,$2,$3,'accepted','not_invoiced','not_provisioned','usd',2730,$4,ARRAY[30529],'cus_crm_backfill')`,
      [orderId, `AR-${randomUUID()}`, organizationName, customerAccountId],
    );
    await pool.query(
      `INSERT INTO site_licenses
         (id,name,organization_name,owner_account_id,allowed_domains)
       VALUES($1,$2,$2,$3,ARRAY['backfill.example.edu'])`,
      [licenseId, organizationName, customerAccountId],
    );
    const preview = await store.backfill({
      account_id: actor,
      reason: "review business-system customer candidates",
      limit: 20,
    });
    expect(preview.preview).toBe(true);
    const candidate = preview.candidates.find(
      ({ display_name }) => display_name === organizationName,
    );
    expect(candidate).toMatchObject({
      confidence: "high",
      account_ids: [customerAccountId],
      commercial_order_ids: [orderId],
      site_license_ids: [licenseId],
    });
    const request = {
      account_id: actor,
      reason: "apply reviewed business-system customer candidate",
      commit: true,
      expected_version: 0,
      idempotency_key: `backfill-${randomUUID()}`,
      candidate_keys: [candidate!.candidate_key],
      limit: 20,
    };
    const committed = await store.backfill(request);
    expect(committed.preview).toBe(false);
    expect(committed.replayed).toBe(false);
    expect(committed.created).toHaveLength(1);
    expect(committed.skipped).toEqual([]);
    const organizationId = committed.created[0].id;
    const linked = await pool.query(
      `SELECT
         (SELECT crm_organization_id FROM commercial_orders WHERE id=$1) order_organization_id,
         (SELECT crm_organization_id FROM site_licenses WHERE id=$2) license_organization_id`,
      [orderId, licenseId],
    );
    expect(linked.rows[0]).toEqual({
      order_organization_id: organizationId,
      license_organization_id: organizationId,
    });
    const replay = await store.backfill(request);
    expect(replay.replayed).toBe(true);
    expect(replay.audit_id).toBe(committed.audit_id);
    const count = await pool.query(
      "SELECT count(*)::integer count FROM crm_organizations WHERE display_name=$1",
      [organizationName],
    );
    expect(count.rows[0].count).toBe(1);
  });

  it("sets commercial backlinks only for verified references", async () => {
    const organizationId = randomUUID();
    const orderId = randomUUID();
    const licenseId = randomUUID();
    await pool.query(
      `INSERT INTO crm_organizations
         (id,customer_number,display_name,organization_type,lifecycle_stage,
          created_by_account_id,updated_by_account_id)
       VALUES($1,$2,'Verified Backlink University','university','prospect',$3,$3)`,
      [organizationId, `CRM-BACKLINK-${randomUUID().slice(0, 20)}`, actor],
    );
    await pool.query(
      `INSERT INTO commercial_orders
         (id,order_number,organization_name,workflow_state,collection_state,
          fulfillment_state,currency,agreed_total)
       VALUES($1,$2,'Verified Backlink University','draft','not_invoiced',
              'not_provisioned','usd',1000)`,
      [orderId, `AR-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO site_licenses(id,name,organization_name)
       VALUES($1,$2,'Verified Backlink University')`,
      [licenseId, `License ${randomUUID()}`],
    );

    for (const target of [
      {
        object_kind: "commercial_order" as const,
        external_id: orderId,
        table: "commercial_orders",
      },
      {
        object_kind: "site_license" as const,
        external_id: licenseId,
        table: "site_licenses",
      },
    ]) {
      for (const action of ["add", "verify", "reject"] as const) {
        const preview = await store.mutateExternalReference({
          account_id: actor,
          organization: organizationId,
          action,
          provider: "cocalc",
          object_kind: target.object_kind,
          external_id: target.external_id,
          reason: `${action} a synthetic commercial source reference`,
        });
        if (!preview.preview) throw Error("expected preview");
        committed(
          await store.mutateExternalReference({
            account_id: actor,
            organization: organizationId,
            action,
            provider: "cocalc",
            object_kind: target.object_kind,
            external_id: target.external_id,
            reason: `${action} a synthetic commercial source reference`,
            commit: true,
            expected_version: preview.expected_version,
            idempotency_key: preview.idempotency_key,
          }),
        );
        const backlink = await pool.query(
          `SELECT crm_organization_id FROM ${target.table} WHERE id=$1`,
          [target.external_id],
        );
        expect(backlink.rows[0].crm_organization_id).toBe(
          action === "verify" ? organizationId : null,
        );
      }
    }
  });

  it.each(["name", "email"] as const)(
    "searches people by %s across statuses with complete cursor pagination",
    async (searchBy) => {
      const prefix = `status-search-${randomUUID()}`;
      const statuses = ["active", "merged", "archived"] as const;
      const ids = statuses.map(() => randomUUID());
      const unrelatedId = randomUUID();
      // Equal timestamps exercise the UUID tie-breaker on every page.
      const updatedAt = "2026-08-01T12:00:00.000Z";
      for (const [index, status] of statuses.entries()) {
        await pool.query(
          `INSERT INTO crm_people
             (id,display_name,status,merged_into_person_id,
              created_by_account_id,updated_by_account_id,updated_at)
           VALUES ($1,$2,$3,$4,$5,$5,$6)`,
          [
            ids[index],
            searchBy === "name"
              ? `${prefix} ${status}`
              : `Synthetic ${status} contact`,
            status,
            status === "merged" ? ids[0] : null,
            actor,
            updatedAt,
          ],
        );
        if (searchBy === "email") {
          const email = `${prefix}-${status}@example.com`;
          await pool.query(
            `INSERT INTO crm_person_emails
               (id,person_id,email_address,normalized_email)
             VALUES ($1,$2,$3,$3)`,
            [randomUUID(), ids[index], email],
          );
        }
      }
      await pool.query(
        `INSERT INTO crm_people
           (id,display_name,created_by_account_id,updated_by_account_id,updated_at)
         VALUES ($1,'Unrelated synthetic contact',$2,$2,$3)`,
        [unrelatedId, actor, updatedAt],
      );
      const request = {
        search: prefix,
        reason: "verify synthetic contact status search",
        max_bytes: 100_000,
      };
      const expectedIds = [...ids].sort().reverse();
      const all = await store.listPeople(request);
      expect(all.people.map(({ id }) => id)).toEqual(expectedIds);
      expect(all.truncated).toBe(false);
      expect(all.next_cursor).toBeUndefined();

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let index = 0; index < ids.length; index++) {
        const page = await store.listPeople({ ...request, limit: 1, cursor });
        expect(page.people.map(({ id }) => id)).toEqual([expectedIds[index]]);
        expect(page.truncated).toBe(index < ids.length - 1);
        if (index < ids.length - 1) {
          expect(page.next_cursor).toEqual(expect.any(String));
          expect(page.next_cursor).not.toBe(cursor);
        } else {
          expect(page.next_cursor).toBeUndefined();
        }
        seen.push(...page.people.map(({ id }) => id));
        cursor = page.next_cursor;
      }
      expect(seen).toEqual(expectedIds);
      expect(new Set(seen).size).toBe(ids.length);
      expect(seen).not.toContain(unrelatedId);

      for (const [index, status] of statuses.entries()) {
        const filtered = await store.listPeople({
          ...request,
          status,
          limit: 1,
        });
        expect(filtered.people.map(({ id }) => id)).toEqual([ids[index]]);
        expect(filtered.people[0].status).toBe(status);
        expect(filtered.truncated).toBe(false);
        expect(filtered.next_cursor).toBeUndefined();
      }
    },
  );

  it("binds, discovers, and paginates reviewed person source references", async () => {
    const organizationId = randomUUID();
    const otherOrganizationId = randomUUID();
    const personId = randomUUID();
    const secondPersonId = randomUUID();
    const unrelatedPersonId = randomUUID();
    const sourcePrefix = `fixture:${randomUUID()}:`;
    await pool.query(
      `INSERT INTO crm_organizations
         (id,customer_number,display_name,organization_type,lifecycle_stage,
          created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$3,'Source Binding University','university','prospect',$5,$5),
         ($2,$4,'Other Source University','university','prospect',$5,$5)`,
      [
        organizationId,
        otherOrganizationId,
        `CRM-SOURCE-${randomUUID().slice(0, 20)}`,
        `CRM-SOURCE-${randomUUID().slice(0, 20)}`,
        actor,
      ],
    );
    await pool.query(
      `INSERT INTO crm_people
         (id,display_name,created_by_account_id,updated_by_account_id)
       VALUES
         ($1,'Reviewed Source Person',$4,$4),
         ($2,'Second Source Person',$4,$4),
         ($3,'Unrelated Source Person',$4,$4)`,
      [personId, secondPersonId, unrelatedPersonId, actor],
    );
    await pool.query(
      `INSERT INTO crm_organization_people
         (id,organization_id,person_id,roles,state)
       VALUES
         ($1,$4,$6,'{}','active'),
         ($2,$4,$7,'{}','active'),
         ($3,$5,$8,'{}','active')`,
      [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        organizationId,
        otherOrganizationId,
        personId,
        secondPersonId,
        unrelatedPersonId,
      ],
    );
    const otherOpportunityPreview = await store.createOpportunity({
      account_id: actor,
      organization: otherOrganizationId,
      name: "Other source opportunity",
      kind: "adoption_pilot",
      owner_account_id: actor,
      expected_value: "1000",
      expected_close_date: "2026-12-31",
      reason: "create a synthetic cross-customer opportunity",
    });
    if (!otherOpportunityPreview.preview) throw Error("expected preview");
    const otherOpportunity = committed(
      await store.createOpportunity({
        account_id: actor,
        organization: otherOrganizationId,
        name: "Other source opportunity",
        kind: "adoption_pilot",
        owner_account_id: actor,
        expected_value: "1000",
        expected_close_date: "2026-12-31",
        reason: "create a synthetic cross-customer opportunity",
        commit: true,
        expected_version: otherOpportunityPreview.expected_version,
        idempotency_key: otherOpportunityPreview.idempotency_key,
      }),
    );

    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "person",
        external_id: `${sourcePrefix}missing-person`,
        reason: "reject an incomplete person source binding",
      }),
    ).rejects.toThrow(/person/i);
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "person",
        external_id: `${sourcePrefix}wrong-organization`,
        person: unrelatedPersonId,
        reason: "reject a cross-customer person source binding",
      }),
    ).rejects.toThrow(/organization|relationship/i);
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "organization",
        external_id: `${sourcePrefix}cross-customer-opportunity`,
        opportunity: otherOpportunity.id,
        reason: "reject a cross-customer opportunity association",
      }),
    ).rejects.toThrow(/opportunity.*organization/i);
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "organization",
        external_id: `${sourcePrefix}cross-customer-contact`,
        person: unrelatedPersonId,
        reason: "reject a cross-customer reference association",
      }),
    ).rejects.toThrow(/organization|relationship/i);
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "person",
        external_id: `${sourcePrefix}opportunity-not-allowed`,
        person: personId,
        opportunity: randomUUID(),
        reason: "reject a person binding with an opportunity target",
      }),
    ).rejects.toThrow(/opportunity is not allowed/i);

    const personExternalId = `${sourcePrefix}person`;
    const personPreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organizationId,
      action: "verify",
      provider: "cocalc",
      object_kind: "person",
      external_id: personExternalId,
      person: personId,
      label: "Synthetic source person",
      reason: "bind a reviewed synthetic person source",
    });
    if (!personPreview.preview) throw Error("expected preview");
    const personCommitRequest = {
      account_id: actor,
      organization: organizationId,
      action: "verify" as const,
      provider: "cocalc" as const,
      object_kind: "person" as const,
      external_id: personExternalId,
      person: personId,
      label: "Synthetic source person",
      reason: "bind a reviewed synthetic person source",
      commit: true,
      expected_version: personPreview.expected_version,
      idempotency_key: personPreview.idempotency_key,
    };
    committed(await store.mutateExternalReference(personCommitRequest));
    const replay = await store.mutateExternalReference(personCommitRequest);
    expect(replay).toMatchObject({ preview: false, replayed: true });
    await pool.query(
      `UPDATE crm_organization_people SET state='former'
        WHERE organization_id=$1 AND person_id=$2`,
      [organizationId, personId],
    );
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "person",
        external_id: personExternalId,
        person: personId,
        label: "Synthetic source person",
        reason: "confirm a reviewed former-contact identity binding",
      }),
    ).resolves.toMatchObject({ preview: true, expected_version: 1 });
    await expect(
      store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "person",
        external_id: personExternalId,
        person: secondPersonId,
        reason: "reject silent person source reassignment",
      }),
    ).rejects.toThrow(/another person/i);
    await expect(
      store.mutateOrganizationPerson({
        account_id: actor,
        organization: organizationId,
        person: personId,
        action: "unlink",
        reason: "reject orphaning a reviewed source binding",
      }),
    ).rejects.toThrow(/external references/i);

    const organizationExternalId = `${sourcePrefix}organization`;
    const organizationPreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organizationId,
      action: "verify",
      provider: "cocalc",
      object_kind: "organization",
      external_id: organizationExternalId,
      label: "Synthetic source organization",
      reason: "bind a reviewed synthetic organization source",
    });
    if (!organizationPreview.preview) throw Error("expected preview");
    committed(
      await store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "verify",
        provider: "cocalc",
        object_kind: "organization",
        external_id: organizationExternalId,
        label: "Synthetic source organization",
        reason: "bind a reviewed synthetic organization source",
        commit: true,
        expected_version: organizationPreview.expected_version,
        idempotency_key: organizationPreview.idempotency_key,
      }),
    );

    const exact = await store.listExternalReferences({
      reason: "find one reviewed synthetic person source",
      provider: "cocalc",
      object_kind: "person",
      external_id: personExternalId,
      organization: organizationId,
      verification_state: "verified",
      limit: 10,
      max_bytes: 100_000,
    });
    expect(exact).toMatchObject({ truncated: false });
    expect(exact.external_references).toHaveLength(1);
    expect(exact.external_references[0]).toMatchObject({
      reference: {
        organization_id: organizationId,
        person_id: personId,
        provider: "cocalc",
        object_kind: "person",
        external_id: personExternalId,
        verification_state: "verified",
      },
      organization: {
        id: organizationId,
        display_name: "Source Binding University",
      },
    });

    const foundPeople = await store.listPeople({
      reason: "find a contact by reviewed source reference",
      search: personExternalId,
    });
    expect(foundPeople.people.map(({ id }) => id)).toContain(personId);

    const firstPage = await store.listExternalReferences({
      reason: "page through synthetic source bindings",
      external_id_prefix: sourcePrefix,
      limit: 1,
      max_bytes: 100_000,
    });
    expect(firstPage.external_references).toHaveLength(1);
    expect(firstPage.truncated).toBe(true);
    expect(firstPage.next_cursor).toBeTruthy();
    const secondPage = await store.listExternalReferences({
      reason: "page through synthetic source bindings",
      external_id_prefix: sourcePrefix,
      cursor: firstPage.next_cursor,
      limit: 1,
      max_bytes: 100_000,
    });
    expect(secondPage.external_references).toHaveLength(1);
    expect(secondPage.truncated).toBe(false);
    expect(
      [...firstPage.external_references, ...secondPage.external_references].map(
        ({ reference }) => reference.external_id,
      ),
    ).toEqual([organizationExternalId, personExternalId]);

    const literalExternalId = `${sourcePrefix}literal%_value`;
    const wildcardLookalikeId = `${sourcePrefix}literalABvalue`;
    await pool.query(
      `INSERT INTO crm_external_references
         (id,organization_id,provider,object_kind,external_id,
          verification_state,created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$3,'cocalc','organization',$4,'verified',$6,$6),
         ($2,$3,'cocalc','organization',$5,'verified',$6,$6)`,
      [
        randomUUID(),
        randomUUID(),
        organizationId,
        literalExternalId,
        wildcardLookalikeId,
        actor,
      ],
    );
    const literalPrefix = await store.listExternalReferences({
      reason: "treat source prefix wildcard characters literally",
      external_id_prefix: `${sourcePrefix}literal%_`,
      limit: 10,
      max_bytes: 100_000,
    });
    expect(
      literalPrefix.external_references.map(
        ({ reference }) => reference.external_id,
      ),
    ).toEqual([literalExternalId]);

    const rejectBoundPreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organizationId,
      action: "reject",
      provider: "cocalc",
      object_kind: "person",
      external_id: personExternalId,
      reason: "reject and unbind a previously reviewed person source",
    });
    if (!rejectBoundPreview.preview) throw Error("expected preview");
    expect(rejectBoundPreview.proposed).toMatchObject({
      person_id: null,
      verification_state: "rejected",
    });
    expect(
      committed(
        await store.mutateExternalReference({
          account_id: actor,
          organization: organizationId,
          action: "reject",
          provider: "cocalc",
          object_kind: "person",
          external_id: personExternalId,
          reason: "reject and unbind a previously reviewed person source",
          commit: true,
          expected_version: rejectBoundPreview.expected_version,
          idempotency_key: rejectBoundPreview.idempotency_key,
        }),
      ),
    ).toMatchObject({ person_id: null, verification_state: "rejected" });

    const rejectedExternalId = `${sourcePrefix}rejected-person`;
    const rejectedPreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organizationId,
      action: "reject",
      provider: "cocalc",
      object_kind: "person",
      external_id: rejectedExternalId,
      reason: "reject an unbound synthetic person source",
    });
    if (!rejectedPreview.preview) throw Error("expected preview");
    expect(rejectedPreview.proposed).toMatchObject({
      person_id: null,
      verification_state: "rejected",
    });
    const rejectedReference = committed(
      await store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "reject",
        provider: "cocalc",
        object_kind: "person",
        external_id: rejectedExternalId,
        reason: "reject an unbound synthetic person source",
        commit: true,
        expected_version: rejectedPreview.expected_version,
        idempotency_key: rejectedPreview.idempotency_key,
      }),
    );
    expect(rejectedReference).toMatchObject({
      person_id: null,
      verification_state: "rejected",
    });
    const rejectedPeople = await store.listPeople({
      reason: "do not treat a rejected source identity as authoritative",
      search: rejectedExternalId,
    });
    expect(rejectedPeople.people.map(({ id }) => id)).not.toContain(personId);

    const removePreview = await store.mutateExternalReference({
      account_id: actor,
      organization: organizationId,
      action: "remove",
      provider: "cocalc",
      object_kind: "person",
      external_id: personExternalId,
      reason: "remove the reviewed synthetic person source",
    });
    if (!removePreview.preview) throw Error("expected preview");
    committed(
      await store.mutateExternalReference({
        account_id: actor,
        organization: organizationId,
        action: "remove",
        provider: "cocalc",
        object_kind: "person",
        external_id: personExternalId,
        reason: "remove the reviewed synthetic person source",
        commit: true,
        expected_version: removePreview.expected_version,
        idempotency_key: removePreview.idempotency_key,
      }),
    );
    const unlinkPreview = await store.mutateOrganizationPerson({
      account_id: actor,
      organization: organizationId,
      person: personId,
      action: "unlink",
      reason: "allow unlink after source binding removal",
    });
    if (!unlinkPreview.preview) throw Error("expected preview");
    committed(
      await store.mutateOrganizationPerson({
        account_id: actor,
        organization: organizationId,
        person: personId,
        action: "unlink",
        reason: "allow unlink after source binding removal",
        commit: true,
        expected_version: unlinkPreview.expected_version,
        idempotency_key: unlinkPreview.idempotency_key,
      }),
    );
  });

  it.each([
    "2026-08-24",
    "2026-08-24T12:00:00",
    "2026-08-24 12:00:00Z",
    "not-a-timestamp",
    "2026-02-30T12:00:00Z",
    "2026-02-29T12:00:00Z",
    "2026-08-24T24:00:00Z",
    "2026-08-24T12:60:00Z",
    "2026-08-24T12:00:60Z",
    "2026-08-24T12:00:00+24:00",
    "2026-08-24T12:00:00+01:60",
    "",
    "   ",
    null,
    0,
  ])("rejects an invalid explicit daily digest cutoff: %p", async (as_of) => {
    await expect(
      store.getDailyDigest({
        reason: "validate synthetic digest cutoff",
        // Exercise malformed callers as well as the typed request contract.
        as_of: as_of as string,
      }),
    ).rejects.toThrow(/as_of must be .*RFC3339 timestamp/);
  });

  it.each([
    ["2026-08-24T12:00:00Z", "2026-08-24T12:00:00.000Z"],
    ["2026-08-24T05:00:00-07:00", "2026-08-24T12:00:00.000Z"],
    ["2026-08-24T17:30:00+05:30", "2026-08-24T12:00:00.000Z"],
    ["2028-02-29T23:30:00-01:00", "2028-03-01T00:30:00.000Z"],
    ["2026-08-24T12:00:00.123Z", "2026-08-24T12:00:00.123Z"],
    [" 2026-08-24T12:00:00Z ", "2026-08-24T12:00:00.000Z"],
  ])(
    "normalizes an explicit daily digest cutoff: %s",
    async (as_of, expected) => {
      const digest = await store.getDailyDigest({
        reason: "normalize synthetic digest cutoff",
        as_of,
        due_within_days: 1,
        renewal_within_days: 2,
        assignee_account_id: randomUUID(),
      });
      expect(digest.as_of).toBe(expected);
      expect(digest.due_before).toBe(
        new Date(Date.parse(expected) + 24 * 60 * 60 * 1000).toISOString(),
      );
      expect(digest.renewal_before).toBe(
        new Date(Date.parse(expected) + 2 * 24 * 60 * 60 * 1000).toISOString(),
      );
    },
  );

  it.each([{}, { as_of: undefined }])(
    "defaults an omitted daily digest cutoff to now: %p",
    async (cutoff) => {
      const before = Date.now();
      const digest = await store.getDailyDigest({
        reason: "default synthetic digest cutoff",
        ...cutoff,
        assignee_account_id: randomUUID(),
      });
      expect(Date.parse(digest.as_of)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(digest.as_of)).toBeLessThanOrEqual(Date.now());
    },
  );

  it("uses the normalized daily digest cutoff at task window boundaries", async () => {
    const organizationId = randomUUID();
    const assignee = randomUUID();
    const taskIds = Array.from({ length: 4 }, () => randomUUID());
    await pool.query(
      `INSERT INTO crm_organizations
         (id,customer_number,display_name,organization_type,lifecycle_stage,
          created_by_account_id,updated_by_account_id)
       VALUES($1,$2,'Synthetic Cutoff Organization','company','prospect',$3,$3)`,
      [organizationId, `CRM-CUTOFF-${randomUUID().slice(0, 20)}`, actor],
    );
    await pool.query(
      "UPDATE crm_organizations SET relationship_owner_account_id=$2 WHERE id=$1",
      [organizationId, assignee],
    );
    await pool.query(
      `INSERT INTO crm_tasks
         (id,organization_id,type,assignee_account_id,due_at,priority,subject,
          created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$5,'renewal',$6,'2026-08-24T11:59:59.999Z','normal','Before cutoff',$7,$7),
         ($2,$5,'renewal',$6,'2026-08-24T12:00:00Z','normal','At cutoff',$7,$7),
         ($3,$5,'renewal',$6,'2026-08-25T12:00:00Z','normal','At window end',$7,$7),
         ($4,$5,'renewal',$6,'2026-08-25T12:00:00.001Z','normal','After window end',$7,$7)`,
      [...taskIds, organizationId, assignee, actor],
    );
    const digest = await store.getDailyDigest({
      reason: "preserve synthetic task window boundaries",
      as_of: "2026-08-24T05:00:00-07:00",
      due_within_days: 1,
      assignee_account_id: assignee,
    });
    expect(digest.overdue_tasks.map(({ task }) => task.id)).toEqual([
      taskIds[0],
    ]);
    expect(digest.due_soon_tasks.map(({ task }) => task.id)).toEqual([
      taskIds[1],
      taskIds[2],
    ]);
  });

  it("builds a deterministic bounded daily work digest", async () => {
    const organizationId = randomUUID();
    await pool.query(
      `INSERT INTO crm_organizations
         (id,customer_number,display_name,organization_type,lifecycle_stage,
          created_by_account_id,updated_by_account_id)
       VALUES($1,$2,'Digest University','university','renewal',$3,$3)`,
      [organizationId, `CRM-DIGEST-${randomUUID().slice(0, 20)}`, actor],
    );
    await pool.query(
      `INSERT INTO crm_tasks
         (id,organization_id,type,assignee_account_id,due_at,priority,subject,
          created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$3,'payment_follow_up',$4,'2026-08-23T09:00:00Z','urgent','Overdue payment',$4,$4),
         ($2,$3,'renewal',$4,'2026-08-25T08:00:00Z','high','Prepare renewal',$4,$4)`,
      [randomUUID(), randomUUID(), organizationId, actor],
    );
    await pool.query(
      `INSERT INTO crm_opportunities
         (id,organization_id,name,kind,stage,owner_account_id,expected_value,
          currency,expected_close_date,created_by_account_id,updated_by_account_id)
       VALUES
         ($1,$3,'Annual renewal','renewal','proposal',$4,12000,'usd','2026-09-15',$4,$4),
         ($2,$3,'Campus expansion','expansion','qualified',$4,18000,'usd','2026-10-01',$4,$4)`,
      [randomUUID(), randomUUID(), organizationId, actor],
    );
    await pool.query(
      `INSERT INTO commercial_orders
         (id,order_number,organization_name,workflow_state,collection_state,
          fulfillment_state,currency,agreed_total,assignee_account_id,next_action,
          next_action_due_at,crm_organization_id)
       VALUES($1,$2,'Digest University','awaiting_payment','open','provisioned',
              'usd',12000,$3,'Collect payment','2026-08-23T12:00:00Z',$4)`,
      [randomUUID(), `AR-DIGEST-${randomUUID()}`, actor, organizationId],
    );

    const digest = await store.getDailyDigest({
      reason: "review deterministic daily work",
      as_of: "2026-08-24T12:00:00Z",
      due_within_days: 1,
      renewal_within_days: 90,
      assignee_account_id: actor,
      limit: 10,
    });
    expect(digest.as_of).toBe("2026-08-24T12:00:00.000Z");
    expect(digest.overdue_tasks[0]).toMatchObject({
      task: { subject: "Overdue payment" },
      organization: { display_name: "Digest University" },
    });
    expect(digest.due_soon_tasks[0]?.task.subject).toBe("Prepare renewal");
    expect(digest.overdue_commercial_actions[0]).toMatchObject({
      next_action: "Collect payment",
      crm_organization_name: "Digest University",
    });
    expect(digest.renewal_opportunities[0]?.opportunity.name).toBe(
      "Annual renewal",
    );
    expect(digest.expansion_opportunities[0]?.opportunity.name).toBe(
      "Campus expansion",
    );
    expect(digest.truncated).toBe(false);
  });
});
