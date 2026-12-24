/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export type TableOwnershipClass =
  | "seed-global"
  | "account-home"
  | "project-owning"
  | "host-owning"
  | "row-scoped"
  | "stable-bay"
  | "projection"
  | "cache"
  | "audit-local"
  | "ephemeral";

export type TableAuthorityKey =
  | "seed"
  | "account_id"
  | "owner_account_id"
  | "payer_account_id"
  | "sender_account_id"
  | "recipient_account_id"
  | "pool_id"
  | "project_id"
  | "host_id"
  | "connector_id"
  | "bay_id"
  | "owning_bay_id"
  | "local"
  | "none"
  | "mixed";

export type TablePortabilityStatus =
  | "portable"
  | "rebuildable"
  | "stable"
  | "unsupported";

export type TableReferenceField =
  | "account_id"
  | "owner_account_id"
  | "project_id"
  | "host_id"
  | "connector_id"
  | "bay_id";

export interface TableOwnershipEntry {
  table: string;
  ownership: TableOwnershipClass;
  authority: TableAuthorityKey;
  portability: TablePortabilityStatus;
  secondary_reference_fields?: Partial<Record<TableReferenceField, string>>;
  notes: string;
  rebuild?: string;
}

function entries(
  tables: string[],
  entry: Omit<TableOwnershipEntry, "table">,
): Record<string, TableOwnershipEntry> {
  return Object.fromEntries(
    tables.map((table) => [table, { table, ...entry }]),
  );
}

export const TABLE_OWNERSHIP = {
  ...entries(
    [
      "site_ai_account_holds",
      "site_ai_admission_attempts",
      "site_ai_funding_periods",
      "site_ai_provider_keys",
      "site_ai_speech_reservations",
      "site_ai_turn_reservations",
    ],
    {
      ownership: "seed-global",
      authority: "seed",
      portability: "stable",
      notes:
        "Cluster-wide site-funded AI state (util/db-schema/site-ai-funding.ts): budgets, account holds, turn and speech reservations, the admission funnel, and the site's encrypted provider keys. All admission, settlement and key management route to the seed bay, so concurrency and spending limits hold across the cluster and keys never leave it except to the host running a turn they fund.",
    },
  ),
  ...entries(
    [
      "account_funding_authorities",
      "account_funding_holds",
      "compute_funding_pools",
      "compute_funding_pool_approvals",
      "compute_funding_grants",
      "compute_funding_reservations",
      "compute_funding_events",
      "compute_funding_purchase_attributions",
      "compute_vm_personal_consents",
      "financial_approval_sessions",
      "financial_approval_identities",
    ],
    {
      ownership: "seed-global",
      authority: "seed",
      portability: "stable",
      notes:
        "Seed-authoritative sponsorship budgets, grants, reservations, events, attributions, and personal funding consents. Account rehome changes routing metadata but never moves or duplicates this financial state.",
    },
  ),
  ...entries(["account_usernames", "account_username_release_log"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    secondary_reference_fields: {
      account_id:
        "Username identity owner, not account-home placement authority.",
      owner_account_id:
        "Released username owner, not account-home placement authority.",
    },
    notes:
      "Global username reservations, current names, redirects, and transactional release audits. All operations route to the seed; account rehome must not move or delete this state.",
  }),
  ...entries(["release_approvals", "release_approval_events"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    notes:
      "Site-wide release approvals and their transactional audit. Created under admin fresh auth and consumed at most once, all on the seed, so no bay can use an approval separately; account rehome must not move this state.",
  }),
  ...entries(["release_records", "release_events"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    notes:
      "Site-wide release records (each release's immutable resolved plan) and their append-only event timeline, all on the seed with the release approvals they reference; account rehome must not move this state.",
  }),
  ...entries(["compute_funding_exposure_policy"], {
    ownership: "stable-bay",
    authority: "bay_id",
    portability: "stable",
    notes:
      "Local accepted share of the independently signed cluster exposure manifest. Account moves do not move a bay's exposure budget or authorize a larger site-wide ceiling.",
  }),
  ...entries(
    [
      "admin_membership_orders",
      "billing_accounts",
      "billing_authority_account_fences",
      "billing_authority_commands",
      "billing_authority_lease",
      "billing_authority_migrations",
      "business_tax_id_notices",
      "credit_payment_roots",
      "credit_transfer_deliveries",
      "credit_transfer_entries",
      "credit_transfer_ledger_observations",
      "credit_transfers",
      "payment_fulfillments",
      "provider_refund_attempts",
      "purchases",
      "statements",
      "subscription_renewal_attempts",
      "subscriptions",
      "team_license_seat_lines",
      "team_licenses",
    ],
    {
      ownership: "seed-global",
      authority: "seed",
      portability: "stable",
      notes:
        "Seed-authoritative billing accounts, ledgers, provider provenance, transfers, subscriptions, purchased entitlement sources, and command/fencing state. Generic account rehome and bay drain must not move or delete them.",
    },
  ),
  ...entries(
    [
      "accounts",
      "account_auth_challenges",
      "account_auth_sessions",
      "account_ban_audit_log",
      "account_cli_auth_challenges",
      "account_entitlement_override_events",
      "account_entitlement_overrides",
      "account_impersonation_grants",
      "account_impersonation_sessions",
      "account_people_state",
      "account_resource_quarantine_audit_log",
      "account_second_factor_recovery_codes",
      "account_second_factors",
      "admin_membership_package_intents",
      "api_key_directory_cleanups",
      "api_keys",
      "membership_grants",
      "membership_package_assignments",
      "membership_packages",
      "notification_targets",
      "password_reset",
      "password_reset_attempts",
      "remember_me",
      "usage_info",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id:
          "Project reference for account-scoped usage, purchase, or credential rows.",
      },
      notes:
        "Account-owned source-of-truth state. Reads/writes must route to the account home bay. Rehome remains unsafe until this table has explicit migration tests.",
    },
  ),

  ...entries(
    [
      "account_direct_conversations",
      "account_direct_blocks",
      "account_direct_deleted_messages",
      "direct_request_admissions",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "portable",
      notes:
        "A member's index of their direct conversations (owning bay, read state, mute, pin, archive), their blocks, the message requests they started (the daily quota ledger) and deleted-message tombstones, kept on the member's home bay; the index is updated by fan-out from each conversation's owning bay. Account rehome copies them (server/accounts/rehome.ts PORTABLE_STATE_TABLES). Every write takes the account-rehome fence in its transaction, so none lands on the old home during a move; a refused fan-out stays pending and is retried at the new home. The old home drops its copies of direct-message notice text. Covered by the multibay scenarios for direct messages across and during a rehome.",
    },
  ),
  ...entries(
    ["direct_conversations", "direct_messages", "direct_fanout_pending"],
    {
      ownership: "stable-bay",
      authority: "bay_id",
      portability: "stable",
      notes:
        "Direct conversations and their messages, stored on the bay where they were started (the creator's home bay then); members on any bay reach them through that bay. Account rehome does not move them.",
    },
  ),

  ...entries(["admin_assigned_memberships"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "portable",
    notes:
      "Account-home admin membership assignment. The assigned_by field is only an admin actor reference. Admin UI reads/writes route to the target account home bay, and account rehome copies this table.",
  }),

  ...entries(["membership_analytics_events"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      bay_id: "Bay that recorded the analytics event, not ownership authority.",
    },
    notes:
      "Bay-local immutable membership analytics event ledger. Rows are written alongside account-home billing and membership lifecycle actions and are aggregated across bays for admin analytics.",
  }),

  ...entries(["membership_analytics_daily_counts"], {
    ownership: "projection",
    authority: "local",
    portability: "rebuildable",
    notes:
      "Bay-local daily membership count snapshots. These are derived from account-home membership state and aggregated across bays for admin analytics.",
  }),

  ...entries(["membership_allocation_facts"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      bay_id: "Bay that recorded the allocation fact, not ownership authority.",
    },
    notes:
      "Immutable membership allocation facts recorded alongside account-home membership and billing actions. Facts contain account ids only for idempotency and reconciliation; reporting uses non-PII daily projections.",
  }),

  ...entries(
    ["membership_allocation_projections", "membership_daily_allocations"],
    {
      ownership: "projection",
      authority: "local",
      portability: "rebuildable",
      notes:
        "Bay-local derived membership allocation state rebuilt from immutable account-home facts and aggregated across bays for admin analytics.",
      rebuild:
        "Clear the projection markers and daily rows, then replay immutable membership allocation facts.",
    },
  ),

  ...entries(
    [
      "compute_revenue_analytics_state",
      "compute_revenue_daily",
      "compute_usage_daily",
    ],
    {
      ownership: "projection",
      authority: "local",
      portability: "rebuildable",
      notes:
        "Bay-local daily customer-funded compute revenue and usage projections. They contain no account identifiers and are aggregated across bays for admin analytics.",
      rebuild:
        "Clear the projection rows and maintenance watermark, then replay account-home purchases and immutable egress intervals.",
    },
  ),

  ...entries(
    ["account_managed_egress_events", "account_managed_egress_rollups"],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id: "Usage attribution dimension, not placement authority.",
      },
      notes:
        "Account-home managed-egress event and rollup state. Reads and writes must route to the account home bay; account rehome is unsafe until this state has explicit migration support.",
    },
  ),

  ...entries(
    [
      "growth_account_activity_daily",
      "growth_account_milestones",
      "growth_account_profiles",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      notes:
        "Canonical account growth facts. Writes must route to the account home bay; global dashboards consume aggregate projections rather than these account rows.",
    },
  ),

  ...entries(["growth_event_log"], {
    ownership: "audit-local",
    authority: "local",
    portability: "unsupported",
    secondary_reference_fields: {
      account_id:
        "Authenticated account reference; the row is retained only in the bay-local diagnostic ledger.",
      project_id:
        "Optional project context for the event, not project placement authority.",
    },
    notes:
      "Short-lived validated product-event ledger. The materializer converts these rows into account-home facts and bay-local aggregate projections before bounded retention cleanup.",
  }),

  ...entries(
    [
      "growth_dirty_periods",
      "growth_materialization_state",
      "growth_metric_series",
      "growth_retention_cells",
      "growth_weekly_accounting",
    ],
    {
      ownership: "projection",
      authority: "local",
      portability: "rebuildable",
      notes:
        "Bay-scoped growth materialization state and compact serving projections. These tables are restart-safe and rebuildable from account-home facts and the short-lived event log.",
    },
  ),

  ...entries(["public_home_experiment_counts"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    notes:
      "Aggregate daily counts for the public Home page experiment, kept on the bay that served the page or the sign-up. No visitor or account is identified. The counts are bay-local: the report refuses on a multi-bay site until summing across bays is implemented (#1404).",
  }),

  ...entries(["growth_annotations"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    notes:
      "Admin-authored growth timeline annotations retained on the bay where they are created.",
  }),

  ...entries(["growth_onboarding_continuations"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "Continuation target for the account-home notification workflow, not project placement authority.",
    },
    notes:
      "Account-home onboarding continuation delivery state. Scheduling and delivery must route to the account home bay; account rehome is unsafe until this state has explicit migration support.",
  }),

  ...entries(
    [
      "personal_library_controls",
      "personal_library_aliases",
      "personal_library_pins",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id:
          "Artifact locator only; project ownership remains on its owning bay.",
      },
      notes:
        "Private artifact names and ordering. Account rehome requires migrating these records.",
    },
  ),

  ...entries(
    [
      "agent_personal_controls",
      "agent_personal_names",
      "agent_networks",
      "agent_network_mutations",
      "agent_network_activity",
      "agent_network_proposals",
      "agent_network_broadcasts",
      "agent_external_identities",
      "agent_external_installations",
      "agent_external_inbox",
      "agent_external_inbox_attachments",
      "agent_external_inbox_reservations",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id:
          "Named-agent locator for an account-home record, not project placement authority.",
      },
      notes:
        "Human-scoped agent names, networks, controls, activity evidence, and external installations are authoritative only on the account home bay. Account rehome must remain fenced until these rows have explicit migration support.",
    },
  ),

  ...entries(["agent_network_members"], {
    ownership: "account-home",
    authority: "mixed",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "Member endpoint locator within the account-home network, not project placement authority.",
    },
    notes:
      "Membership is subordinate to the account-home Agent Network row and must never be routed independently.",
  }),

  ...entries(["agent_identities", "agent_message_project_fences"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    secondary_reference_fields: {
      host_id: "Current project-host binding, not placement authority.",
    },
    notes:
      "Native agent identity and restart-fence state belongs to the project owning bay. Project moves require explicit migration or reconstruction rules before these tables can be portable.",
  }),

  ...entries(["agent_payment_selections"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "Agent locator for an account-home preference, not project placement authority.",
    },
    notes:
      "Per-account payment choice for agents (credential references only), authoritative on the account home bay. Like account credentials it does not move on account rehome; a missing row means the account default.",
  }),

  ...entries(["agent_turn_usage"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "Agent locator for usage telemetry, not project placement authority.",
      host_id: "Reporting host, informational.",
    },
    notes:
      "Per-turn token usage of an account's agents (telemetry, bounded retention), authoritative on the account home bay. Does not move on account rehome; old rows simply age out.",
  }),

  ...entries(["agent_sensors", "agent_sensor_runs"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    notes:
      "Sensors belong to a project-owned agent identity on the project's bay and move only with it.",
  }),

  ...entries(["agent_sensor_events"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "Project of the sensor, for information, not placement authority.",
    },
    notes:
      "Each account's sensor budgets (recent wakes and watchers), authoritative on the account home bay so they hold across bays. Short-lived: rows expire within days, so account rehome may start them over.",
  }),

  ...entries(["agent_identity_watchers"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    secondary_reference_fields: {
      account_id:
        "Account whose home-bay name book receives this agent's identity changes, not placement authority.",
    },
    notes:
      "Which accounts named a project-owned agent. Lives with the identity in the project owning bay; name books re-register during their background repair.",
  }),

  ...entries(["agent_identity_runs"], {
    ownership: "row-scoped",
    authority: "mixed",
    portability: "unsupported",
    notes:
      "Agent runs derive authority from their project-owned identity and account execution principal. They must use agent routing helpers.",
  }),

  ...entries(["paired_computers", "computer_pairing_requests"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id:
        "The one project the computer serves; its owning bay and host are resolved when the computer asks for a host token.",
    },
    notes:
      "Computers an account connects to one of its projects (src/.agents/computers-direct-host-2026-10-16.md): pairing requests and the paired computers with their token hashes. Authoritative only at the account home; account rehome is blocked while any rows exist until an explicit migration exists.",
  }),
  ...entries(
    [
      "agent_cocalc_connector_configs",
      "agent_cocalc_connector_turns",
      "agent_connector_grants",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      notes:
        "Human-owned connector consent and turn-key lifecycle are authoritative only at the account home. Source project/run authority is checked through project ownership; account rehome requires explicit migration before these tables are portable.",
    },
  ),

  ...entries(
    ["federated_connector_connections", "federated_connector_grants"],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      notes:
        "An account's federated CLI connector connections and their grants (util/db-schema/federated-connectors.ts): cloud resource names only, no credentials. Authoritative at the account home; account rehome requires explicit migration before these tables are portable.",
    },
  ),
  ...entries(
    ["federated_connector_agent_grants", "federated_connector_turn_leases"],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id:
          "Source project of the agent or turn; project authority is checked on its owning bay.",
        host_id: "Host that began the turn; a binding reference only.",
      },
      notes:
        "Which federated connector grant each agent uses per source project, and one durable lease record per verified agent turn (ended rows are revocation tombstones, retained 13 months after ending). Authoritative at the account home; account rehome requires explicit migration before these tables are portable.",
    },
  ),
  ...entries(["federated_connector_shared_project_approvals"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    secondary_reference_fields: {
      account_id:
        "Account whose federated credentials are approved, and the approving owner; references, not placement authority.",
    },
    notes:
      "Project owners' approvals for one account's federated credentials in a shared project. Authoritative on the project's owning bay; project rehome does not copy them, so a rehomed shared project needs a new approval. Revoked rows are purged 13 months after revocation.",
  }),
  ...entries(["federated_connector_assignment_audit"], {
    ownership: "audit-local",
    authority: "local",
    portability: "unsupported",
    secondary_reference_fields: {
      account_id:
        "Account whose access changed, or the actor; an audit reference, not placement authority.",
      project_id:
        "Source project of the change; an audit reference, not placement authority.",
    },
    notes:
      "Append-only audit of federated connector assignment, shared-project approval and site gate changes, kept on the bay where each change was made (account home, project owning bay or seed). Never moved by a rehome, so an access review reads it on every bay. Retained 13 months.",
  }),
  ...entries(["federated_connector_allowlist"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    notes:
      "Site-wide admin allowlist of what a federated CLI connector may mint for (provider, service account, permission profile, target project). Seed-authoritative.",
  }),
  ...entries(["federated_connector_mint_log"], {
    ownership: "audit-local",
    authority: "local",
    portability: "unsupported",
    secondary_reference_fields: {
      account_id:
        "Account the minted credential was for; an audit reference, not placement authority.",
      project_id:
        "Project of the turn or run; an audit reference, not placement authority.",
      host_id: "Host of the turn or run; an audit reference only.",
    },
    notes:
      "Append-only record, kept on the bay that runs the connector broker, of every federated credential mint attempt and its outcome; ids and times only, never token bytes. Retained at least 13 months.",
  }),

  ...entries(["oauth_authorization_codes"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    secondary_reference_fields: {
      account_id: "Approving account, not account-home state.",
    },
    notes:
      "One-time OAuth authorization codes, valid for 60 seconds, stored on the bay that served the authorize page, which is also the bay the client's token request reaches. Losing rows only makes the user sign in again.",
    rebuild: "No rebuild: the client starts a new sign-in.",
  }),

  ...entries(["sagebrush_admin_approvals", "sagebrush_admin_grants"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "rebuildable",
    notes:
      "Sagebrush admin-page grants, at most 10 minutes each, minted and checked on the account's home bay from its browser session. Losing rows only makes the admin confirm with 2FA again.",
    rebuild: "No rebuild: the admin confirms with 2FA again.",
  }),

  ...entries(["oauth_client_approvals"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    notes:
      "Which OAuth clients an account has approved, recorded under the rehome fence by the home bay when it issues the approval proof. It only decides whether the deletion dialog offers to keep a client's data: deletion purges every enabled client regardless, so a row left on an old home bay by a rehome cannot skip a purge.",
  }),

  ...entries(["sagebrush_sync_emails"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    notes:
      "Sagebrush retention emails (docs/sagebrush.md): one delivery record per email of each retention cycle: sent once, or held unresolved for an admin's decision when the outcome is uncertain. Kept with sagebrush_sync_states; a rehome leaves them behind.",
  }),

  ...entries(["sagebrush_sync_states"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    notes:
      "Sagebrush sync notices and retention emails (docs/sagebrush.md): the sync state last seen for each account that approved a Sagebrush sign-in on this home bay, and the notice and emails due after a change. Rebuilt by the next check. A rehome leaves the row behind: a retention cycle already pending is carried on here, asking the account's current home bay (routed); the new home bay starts new cycles once the account signs in to Sagebrush there.",
  }),

  ...entries(["oauth_client_purge_requests"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    secondary_reference_fields: {
      account_id: "Deleted account whose client data must be purged.",
    },
    notes:
      "Durable outbox of purge requests to OAuth clients, queued by account deletion on the account's home bay and delivered by that bay's worker until the client accepts them. The account is already deleted, so rows never move.",
  }),

  ...entries(["admin_alert_state"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    notes:
      "Bay-local memory of when each condition alert last cleared, so a recurrence alerts again within the reminder interval. Losing rows only delays a recurrence alert until the reminder interval passes.",
    rebuild: "No rebuild: rows are recreated by the next alert checks.",
  }),

  ...entries(["agent_rpc_admission_state"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    secondary_reference_fields: {
      account_id: "Execution-principal binding, not account-home state.",
      project_id: "Destination binding, not durable project state.",
      host_id: "Destination-host binding, not host-owned state.",
    },
    notes:
      "Short-lived bay-local RPC permits and single-use attachment preparations shared by load-balanced hubs. Losing rows safely rejects the attempt; rows never authorize retries.",
    rebuild: "No rebuild: callers must start a new explicit send attempt.",
  }),

  ...entries(["agent_rpc_report_executions"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    secondary_reference_fields: {
      account_id: "Execution-principal binding, not account-home state.",
      project_id: "Sender-project binding, not durable project state.",
      host_id: "Executing-host binding, not host-owned state.",
    },
    notes:
      "One row per reported message whose delivery report started a turn, kept until after the report's signed capability expired, so a report cannot be replayed into a second turn. Rows only deny.",
    rebuild:
      "No rebuild: a lost row allows at most one more report turn for a message reported in the last week.",
  }),

  ...entries(
    ["agent_memory_accounts", "agent_memory_notes", "agent_memory_agents"],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        project_id:
          "Where a note was written, or which projects see a namespace: ranking and visibility of the account's own memory, not project state.",
      },
      notes:
        "Account-scoped agent memory (settings, one row per encrypted note, and the agents whose own scope it keeps), authoritative on the account home bay; every caller routes to it. Like the encrypted credential record it replaces, it does not move on account rehome.",
    },
  ),

  ...entries(["agent_memory_usage"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    secondary_reference_fields: {
      account_id:
        "Account whose agent memory usage is limited; rows live where that account's memory record is stored (its home bay).",
    },
    notes:
      "Fixed-window agent memory rate counters shared by load-balanced hubs in the home bay. Losing rows only resets the current window.",
    rebuild: "No rebuild: counters restart empty.",
  }),

  ...entries(["external_credentials"], {
    ownership: "row-scoped",
    authority: "mixed",
    portability: "unsupported",
    secondary_reference_fields: {
      owner_account_id:
        "Authority key for account-scoped credential rows; reads/writes route to the account home bay.",
      project_id:
        "Authority key for project-scoped credential rows; reads/writes route to the project owning bay.",
    },
    notes:
      "External credential authority is determined by each row selector scope: account rows live on account home, project rows live on project owning bay, and site/organization rows live on the seed bay. Callers must use the external-credential routing helper instead of direct local store access.",
  }),

  ...entries(
    [
      "artifact_catalog",
      "artifact_catalog_changes",
      "artifact_catalog_project_budget",
      "artifact_catalog_project_state",
      "artifact_catalog_sources",
      "bookmarks",
      "blobs",
      "deleted_projects",
      "eval_inputs",
      "eval_outputs",
      "ipywidgets",
      "listings",
      "mentions",
      "messages",
      "project_access_request_blocks",
      "project_access_requests",
      "project_backup_indexes",
      "project_archive_lifecycle_jobs",
      "project_collab_invite_blocks",
      "project_collab_invites",
      "project_conversations",
      "project_entitlement_override_events",
      "project_entitlement_overrides",
      "project_events_outbox",
      "project_labels",
      "public_project_paths",
      "project_rootfs_builds",
      "project_rootfs_states",
      "projects",
    ],
    {
      ownership: "project-owning",
      authority: "project_id",
      portability: "unsupported",
      secondary_reference_fields: {
        account_id: "Actor or owner reference, not placement authority.",
        host_id: "Host that produced or currently serves the project record.",
        owner_account_id: "Account reference, not placement authority.",
      },
      notes:
        "Project-owned source-of-truth state. Reads/writes must route to the project owning bay. Rehome requires explicit table-specific copy/delete verification.",
    },
  ),

  ...entries(["cursors", "patches", "syncstrings"], {
    ownership: "ephemeral",
    authority: "none",
    portability: "rebuildable",
    notes:
      "Legacy Postgres sync table. It is no longer used for live project sync state; current sync state lives in Conat on the project host. Rows are expected to be empty/obsolete and may be ignored or dropped during drain/rehome.",
    rebuild:
      "No rebuild required; live sync state is not sourced from this table.",
  }),

  ...entries(
    [
      "project_host_access",
      "project_host_bootstrap_tokens",
      "project_host_exam_configs",
      "project_host_exam_runs",
      "project_host_route_invalidations",
      "project_hosts",
      "project_runtime_slots",
    ],
    {
      ownership: "host-owning",
      authority: "host_id",
      portability: "unsupported",
      secondary_reference_fields: {
        account_id:
          "Account reference for access or allocation, not host placement authority.",
        owner_account_id:
          "Host owner or billing account reference, not host placement authority.",
        project_id:
          "Project reference for access or allocation, not host placement authority.",
      },
      notes:
        "Project-host-owned control-plane state. Writes must route to the host bay; host rehome is an exceptional unsafe operation until audited.",
    },
  ),

  ...entries(
    [
      "self_host_commands",
      "self_host_connector_tokens",
      "self_host_connectors",
    ],
    {
      ownership: "host-owning",
      authority: "connector_id",
      portability: "unsupported",
      secondary_reference_fields: {
        account_id:
          "Owner or actor reference for pairing/connector actions, not placement authority.",
        host_id:
          "Attached project-host reference when known; the connector id is the stable self-host subresource key.",
      },
      notes:
        "Self-host connector state is durable host-owned control-plane state. It must live on the host bay and is not portable until host rehome explicitly copies connector records, active pairing tokens, and any in-flight command state.",
    },
  ),

  ...entries(
    [
      "active_user_map_history_countries",
      "active_user_map_history_snapshots",
      "buckets",
      "commercial_invoices",
      "commercial_order_contacts",
      "commercial_order_documents",
      "commercial_order_events",
      "commercial_order_items",
      "commercial_orders",
      "commercial_payments",
      "commercial_provider_operations",
      "commercial_quotes",
      "commercial_stripe_events",
      "commercial_worker_state",
      "crm_activities",
      "crm_contact_suppressions",
      "crm_external_references",
      "crm_metric_snapshots",
      "crm_mutation_events",
      "crm_opportunities",
      "crm_organization_domains",
      "crm_organization_people",
      "crm_organizations",
      "crm_outreach_batches",
      "crm_outreach_deliveries",
      "crm_outreach_engagement_events",
      "crm_outreach_provider_operations",
      "crm_outreach_templates",
      "crm_outreach_worker_state",
      "crm_outreach_zendesk_events",
      "crm_people",
      "crm_person_accounts",
      "crm_person_emails",
      "crm_tasks",
      "email_auth_challenges",
      "global_config_bay_state",
      "global_config_events",
      "global_config_versions",
      "hub_servers",
      "instances",
      "legacy_migration_account_link_events",
      "legacy_migration_account_links",
      "legacy_migration_accounts",
      "legacy_migration_financial_claims",
      "legacy_migration_project_import_accounts",
      "legacy_migration_project_imports",
      "legacy_migration_projects",
      "legacy_migration_public_share_replay_events",
      "lti",
      "membership_claim_identities",
      "membership_claim_scopes",
      "membership_tiers",
      "news",
      "organizations",
      "passport_settings",
      "passport_store",
      "project_backup_repos",
      "public_project_path_slugs",
      "registration_tokens",
      "rootfs_image_events",
      "rootfs_images",
      "rootfs_release_artifacts",
      "rootfs_release_scan_reports",
      "rootfs_release_scan_runs",
      "rootfs_releases",
      "rootfs_rustic_repos",
      "server_settings",
      "site_license_audit_log",
      "site_license_domain_locks",
      "site_license_domains",
      "site_license_external_claim_consumptions",
      "site_license_external_claim_keys",
      "site_license_external_claim_pools",
      "site_license_managers",
      "site_license_pool_requests",
      "site_licenses",
      "membership_recipient_deletions",
      "software_license_events",
      "software_license_tiers",
      "software_licenses",
      "sso_domain_policies",
      "sso_providers",
      "whitelabeling",
    ],
    {
      ownership: "seed-global",
      authority: "seed",
      portability: "stable",
      notes:
        "Cluster-global source-of-truth state. The seed bay is authoritative; non-seed copies, if any, are mirrors or caches and must not accept independent admin writes.",
    },
  ),

  ...entries(
    [
      "account_collaborator_index",
      "account_notification_index",
      "account_project_index",
    ],
    {
      ownership: "projection",
      authority: "mixed",
      portability: "rebuildable",
      notes:
        "Derived lookup/index state. It may live where it is useful for reads, but source-of-truth ownership stays with the underlying account/project tables.",
      rebuild:
        "Recompute from account/project/collaboration source tables after placement changes.",
    },
  ),

  ...entries(
    [
      "cloud_catalog_cache",
      "cloud_pricing_cache",
      "cloud_reconcile_state",
      "compute_cloud_volume_buckets",
      "email_counter",
      "notification_email_outbox",
      "notification_events_outbox",
      "notification_target_outbox",
      "support_ticket_attempts",
    ],
    {
      ownership: "cache",
      authority: "local",
      portability: "rebuildable",
      notes:
        "Operational cache, queue, or rate-limiter state. It should tolerate loss, replay, or reconstruction and must not be the only copy of durable customer state.",
      rebuild:
        "Regenerate from upstream service state or accept bounded duplicate/retry behavior.",
    },
  ),

  ...entries(["analytics", "crm_retention", "stats"], {
    ownership: "cache",
    authority: "none",
    portability: "rebuildable",
    notes:
      "Aggregate analytics state. It is useful operationally but is not authoritative customer/account/project state.",
    rebuild:
      "Recompute from logs where available, or accept partial historical loss.",
  }),

  ...entries(
    [
      "account_admin_audit_log",
      "ai_usage_log",
      "business_tax_id_refusals",
      "central_log",
      "client_error_log",
      "cloud_vm_log",
      "cloud_vm_usage",
      "instance_actions_log",
      "membership_side_effects_outbox",
      "notification_events",
      "project_membership_audit_failures",
      "webapp_error_resolutions",
      "webapp_errors",
    ],
    {
      ownership: "audit-local",
      authority: "local",
      portability: "stable",
      notes:
        "Append-only or diagnostic operational history. It is intentionally bay-local unless product/legal requirements promote it to seed-global or account-owned state.",
    },
  ),

  ...entries(["account_presence_locations", "cloud_vm_work"], {
    ownership: "ephemeral",
    authority: "local",
    portability: "rebuildable",
    notes:
      "Transient bay-local state. It must be safe to lose during bay drain or service restart.",
    rebuild:
      "Recreate from a later browser presence observation or durable worker source state.",
  }),

  ...entries(
    [
      "compute_vms",
      "compute_vm_project_access",
      "compute_vm_instances",
      "compute_vm_ssh_identities",
      "compute_volumes",
      "compute_cloud_volumes",
    ],
    {
      ownership: "stable-bay",
      authority: "owning_bay_id",
      portability: "stable",
      secondary_reference_fields: {
        owner_account_id:
          "The beneficiary owns the resource; account rehome does not relocate it.",
        project_id:
          "Revocable project access controls discovery and SSH data-plane access, but not authority.",
      },
      notes:
        "Managed resources remain at their owning bay across account rehome. Instance records, per-VM SSH identities and cloud /home volumes inherit authority from their VM. Owner API calls route to this bay; funding is checked separately at the payer home. Revocable project access confers neither lifecycle nor billing authority.",
    },
  ),

  ...entries(["compute_cloud_volume_storage_days"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    secondary_reference_fields: {
      owner_account_id:
        "Who owned the volume; account rehome does not relocate its meter.",
    },
    notes:
      "The meter of a cloud /home volume lives on the bay that owns the volume, and stays there as a billing record when the volume is gone.",
  }),

  ...entries(["compute_egress_meter_intervals"], {
    ownership: "account-home",
    authority: "owner_account_id",
    portability: "portable",
    secondary_reference_fields: {
      project_id:
        "Usage context only; replay accounting belongs to its account owner.",
    },
    notes:
      "Account-owned metering replay evidence, moved with financial state. Physical resource identities remain unchanged.",
  }),
  ...entries(["resource_billing_ends"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "portable",
    notes:
      "Which billing terms of a resource are over for this account. Kept beside its purchases, and moved with financial state. Physical resource identities remain unchanged.",
  }),
  ...entries(["compute_site_funded_usage"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    notes:
      "Site-funded provider usage evidence remains with the resource's worker bay, independently of its beneficiary's account home.",
  }),
  ...entries(["compute_course_retentions"], {
    ownership: "stable-bay",
    authority: "owning_bay_id",
    portability: "stable",
    secondary_reference_fields: {
      owner_account_id: "The student, who gets the notices at their home bay.",
    },
    notes:
      "Also names the instructor (payer_account_id), who gets the notices at their home bay, where it is asked if the course can pay. How long the site keeps a course's disk after its funding ended. Stays with the VM or volume at its owning bay; account rehome doesn't move it.",
  }),
  ...entries(["compute_vm_turn_grants"], {
    ownership: "account-home",
    authority: "owner_account_id",
    portability: "rebuildable",
    secondary_reference_fields: {
      project_id:
        "The capability is scoped to this project but approved by its account owner.",
    },
    notes:
      "Short-lived agent approvals are checked at the current account home. Account rehome requires a new approval there; old-bay approvals are not accepted or copied as financial consent.",
    rebuild:
      "A verified agent capability creates a fresh, initially read-only or unapproved request at the new home. Billable, destructive, and availability permissions require account approval again.",
  }),

  ...entries(["compute_vm_orphans"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    notes:
      "Durable provider/DNS orphan observations and delayed remediation state. The local authority bay must retain this across worker and hub restarts.",
  }),

  ...entries(["compute_resource_work"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    notes:
      "Resource-owning-bay provider work and pending lifecycle-notice delivery. Desired resource state can reconstruct provider intent, but not historical notification delivery. Retain undelivered funded work across restarts and account moves; it is not disposable queue state.",
  }),

  ...entries(["compute_resource_events"], {
    ownership: "audit-local",
    authority: "local",
    portability: "stable",
    notes: "Append-only managed compute lifecycle and authorization audit.",
  }),
} satisfies Record<string, TableOwnershipEntry>;

export interface AdHocPostgresTableOwnershipEntry extends TableOwnershipEntry {
  source: string;
  migrate_to_schema: boolean;
}

function adHocEntries(
  tables: string[],
  entry: Omit<AdHocPostgresTableOwnershipEntry, "table">,
): Record<string, AdHocPostgresTableOwnershipEntry> {
  return Object.fromEntries(
    tables.map((table) => [table, { table, ...entry }]),
  );
}

export const AD_HOC_POSTGRES_TABLE_OWNERSHIP = {
  ...adHocEntries(["api_key_action_requests"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "portable",
    source: "API key action approval store",
    migrate_to_schema: true,
    notes:
      "Immutable API-key action reviews and terminal decisions follow the account during rehome. Request IDs, exact authority bindings, expiry, and status are copied unchanged; requests and decisions share the account-rehome fence. No human session or approval credential is stored in these rows.",
  }),
  ...adHocEntries(["live_voice_sessions"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      project_id: "Project context for the call, not lifecycle ownership.",
    },
    source: "legacy: created by the removed live-voice feature",
    migrate_to_schema: true,
    notes:
      "Legacy. Live voice was removed in December 2026; no code reads or writes this table, and its existing rows are kept. Account-home provider lifecycle state while the feature existed.",
  }),
  ...adHocEntries(["live_voice_start_limits"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    source: "legacy: created by the removed live-voice feature",
    migrate_to_schema: true,
    notes:
      "Legacy. Live voice was removed in December 2026; no code reads or writes this table, and its existing rows are kept. Per-bay rolling admission and provider-failure counters while the feature existed.",
  }),
  ...adHocEntries(["notification_course_credit_states"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "portable",
    source: "course-credit notification bootstrap",
    migrate_to_schema: true,
    notes:
      "Course-credit crossing state moves with account financial authority alongside its notification records, so retries and moves do not repeat threshold alerts.",
  }),
  ...adHocEntries(["notification_sponsored_compute_states"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "portable",
    source: "sponsored-compute notification bootstrap",
    migrate_to_schema: true,
    notes:
      "Per-pool threshold crossing state moves with the instructor account so rehome does not repeat sponsored-compute alerts.",
  }),
  ...adHocEntries(["account_financial_handoffs"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    source: "financial rehome coordinator bootstrap",
    migrate_to_schema: true,
    secondary_reference_fields: {
      account_id:
        "The account being moved, not authority to migrate the bay-local handoff journal.",
    },
    notes:
      "Bay-local source/destination handoff journal and fencing history. Each side retains its own durable operation state; the account's financial snapshot is transferred through this protocol rather than copying the coordinator journal.",
  }),
  ...adHocEntries(["course_funding_approval_intents"], {
    ownership: "account-home",
    authority: "payer_account_id",
    portability: "portable",
    source: "course funding trusted approval service",
    migrate_to_schema: true,
    notes:
      "Payer-home immutable approval and application receipts. Financial rehome preserves applied operations but expires pending browser approvals and removes their authenticated session binding; no fresh-auth capability migrates.",
  }),
  ...adHocEntries(["course_funding_pool_changes"], {
    ownership: "account-home",
    authority: "payer_account_id",
    portability: "portable",
    source: "course funding pool envelope service",
    migrate_to_schema: true,
    notes:
      "Idempotency journal for pool changes applied inside an existing financial envelope. Central billing keeps it seed-global; legacy payer-home authority moves it with the payer.",
  }),
  ...adHocEntries(["admin_support_mutations"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    secondary_reference_fields: {
      account_id:
        "Admin actor reference for auditing, not ownership authority.",
    },
    source: "admin support mutation ledger",
    migrate_to_schema: true,
    notes:
      "Cluster-global idempotency and audit state for Zendesk mutations. The seed bay is authoritative so retries resolve against one ledger across all bays.",
  }),

  ...adHocEntries(
    [
      "admin_data_explorer_views",
      "admin_support_mutations",
      "cluster_account_api_key_directory",
      "cluster_account_directory",
      "cluster_bay_credentials",
      "cluster_bay_registry",
      "project_app_public_subdomains",
      "project_collab_invite_directory",
    ],
    {
      ownership: "seed-global",
      authority: "seed",
      portability: "stable",
      source: "server Postgres schema bootstrap",
      migrate_to_schema: true,
      notes:
        "Cluster-global directory/configuration state created outside util/db-schema. Seed should be authoritative; this should move into db-schema or a formal migration.",
    },
  ),

  ...adHocEntries(["legacy_migration_raw_records"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    source: "legacy migration dump importer",
    migrate_to_schema: false,
    notes:
      "Temporary raw cocalc.com migration dump rows keyed by source and legacy id. This is diagnostic/import staging data for the global legacy migration dataset and should be deleted with the migration subsystem.",
  }),

  ...adHocEntries(["account_impersonation_grant_directory"], {
    ownership: "projection",
    authority: "mixed",
    portability: "rebuildable",
    source: "server Postgres schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Cluster lookup directory for impersonation grants. It should be rebuildable from authoritative account-home grant rows.",
    rebuild:
      "Recompute from account_impersonation_grants across account homes.",
  }),

  ...adHocEntries(
    [
      "account_abuse_review_annotations",
      "account_cpu_usage_events",
      "account_revocations",
      "account_security_state",
      "account_usage_windows",
    ],
    {
      ownership: "account-home",
      authority: "account_id",
      portability: "unsupported",
      secondary_reference_fields: {
        host_id: "Usage attribution dimension, not placement authority.",
        project_id: "Usage attribution dimension, not placement authority.",
      },
      source: "server Postgres schema bootstrap",
      migrate_to_schema: true,
      notes:
        "Account-scoped durable operational state created outside util/db-schema. Reads/writes must route to the account home bay; rehome is unsafe until explicitly audited.",
    },
  ),

  ...adHocEntries(["account_usage_counters", "account_usage_counter_states"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    source: "server usage counter schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Account-scoped usage counter state keyed by account_usage_windows. Authority is inherited from the referenced window's account_id; these rows must move or be removed with that account's usage windows.",
  }),

  ...adHocEntries(["account_api_relay_leases", "account_api_relay_admission"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    source: "server/membership/api-relay-quota.ts",
    migrate_to_schema: true,
    notes:
      "Account-home relay quota reservations, retry receipts, and admission budgets. Rehome must preserve reservations and replay protection alongside usage windows; these are not disposable connection state.",
  }),

  ...adHocEntries(
    [
      "project_maintenance_status",
      "project_maintenance_attempts",
      "project_recovery_objective_state",
      "project_restore_drill_attestations",
    ],
    {
      ownership: "project-owning",
      authority: "project_id",
      portability: "unsupported",
      secondary_reference_fields: {
        host_id: "Reporting runtime location, not project ownership authority.",
      },
      source: "server/projects recovery reporting schema bootstraps",
      migrate_to_schema: true,
      notes:
        "Project-owning-bay recovery observations, attempt history, outstanding objectives, and restore evidence. Project rehome needs explicit preservation rules before moving this state.",
    },
  ),

  ...adHocEntries(
    ["project_recovery_objective_daily", "project_recovery_coverage_slots"],
    {
      ownership: "audit-local",
      authority: "local",
      portability: "stable",
      source: "server/projects/recovery-objectives.ts",
      migrate_to_schema: true,
      notes:
        "Bay-local historical recovery counts and worst-gap coverage observations. Retain this evidence on the recording bay; current project state cannot reconstruct past coverage gaps.",
    },
  ),

  ...adHocEntries(["project_recovery_customer_warning_scan_status"], {
    ownership: "stable-bay",
    authority: "bay_id",
    portability: "stable",
    source: "server/projects/recovery-customer-warning-maintenance.ts",
    migrate_to_schema: true,
    notes:
      "Bay-owned recovery-warning scan cursor and full-scan completion evidence. The cursor project is a traversal reference, not ownership authority.",
  }),

  ...adHocEntries(["project_backup_repo_probe_leftovers"], {
    ownership: "stable-bay",
    authority: "local",
    portability: "stable",
    source: "server/project-backup/repo-probe-status.ts",
    migrate_to_schema: true,
    notes:
      "Paths of temporary backup-repository probe profiles the probing bay could not remove from its own disk. Kept until the file is gone so admin health stays critical; holds paths and errors, never the credentials.",
  }),

  ...adHocEntries(["project_backup_repo_probes"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    source: "server/project-backup/repo-probe-status.ts",
    migrate_to_schema: true,
    notes:
      "Last health-probe result per shared project-backup repository (project_backup_repos, seed-global). Written by the repository-authoritative bay's probe; operational evidence, no secrets.",
  }),

  ...adHocEntries(["project_backup_repo_sampled_checks"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    source: "server/project-backup/repo-sampled-check.ts",
    migrate_to_schema: true,
    notes:
      "Last quarterly sampled `rustic check` result per sealed shared project-backup repository (project_backup_repos, seed-global). Written by the repository-authoritative bay; operational evidence, no secrets.",
  }),

  ...adHocEntries(["project_app_private_hostnames"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    source: "server Postgres schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Retired (Oct 2026): private project-app hostnames were removed and nothing reads or writes this table. It may remain, empty, in older databases (production's last row and DNS record were released before removal); hard delete still purges stale rows. Drop it in a later release.",
  }),

  ...adHocEntries(["ai_sessions"], {
    ownership: "account-home",
    authority: "account_id",
    portability: "unsupported",
    secondary_reference_fields: {
      host_id: "Runtime location for the observed session, not host authority.",
      project_id:
        "Project context for the observed session, not project ownership.",
    },
    source: "server AI session visibility schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Account-scoped Codex/ACP session visibility state created outside util/db-schema. Account-home routing owns user-visible session history; host/project/payment fields are observability dimensions.",
  }),

  ...adHocEntries(["account_usage_epochs", "account_usage_epoch_resets"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    source: "server Postgres schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Global usage-window epoch/reset state. This defines cluster-wide reset semantics and should be seed-authoritative.",
  }),

  ...adHocEntries(
    [
      "project_active_operations",
      "project_backup_repo_assignments",
      "project_collab_invite_inbox",
      "project_copies",
      "project_moves",
      "public_project_path_viewer_grants",
      "course_secret_audit_events",
      "course_secret_grants",
      "course_secret_policies",
      "course_secret_recipients",
      "course_secret_sync_results",
      "course_secret_sync_runs",
      "project_secret_managed_sources",
      "project_secrets",
      "project_secrets_runtime_state",
    ],
    {
      ownership: "project-owning",
      authority: "project_id",
      portability: "unsupported",
      secondary_reference_fields: {
        account_id: "Actor or participant reference, not placement authority.",
      },
      source: "server Postgres schema bootstrap",
      migrate_to_schema: true,
      notes:
        "Project-scoped durable operational state created outside util/db-schema. Reads/writes must route to the project owning bay; rehome is unsafe until explicitly audited.",
    },
  ),

  // Copy-cleanup tombstones (server/projects/copy-db.ts). Project rehome does
  // not copy these rows, so they must never be classed as drop-safe, portable
  // or rebuildable until it does (pinned in table-ownership.test.ts).
  ...adHocEntries(["project_copy_snapshot_claims"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    source: "server project copy schema bootstrap (projects/copy-db.ts)",
    migrate_to_schema: true,
    notes:
      "Copy-cleanup tombstones: a row (src_project_id, snapshot_id) means copy cleanup decided to delete this source backup snapshot and may have done so; no copy may reuse it. Keyed by src_project_id (the source project); this manifest has no field for a differently named authority column. The bay drain preflight reports this table as block; project rehome does not copy these rows and does not enforce the drain preflight. An unsafe_rehome override loses these tombstones: audit or copy the rows first. Never drop-safe (cache, ephemeral, projection), portable or rebuildable until project rehome copies these rows.",
  }),

  ...adHocEntries(["project_site_migrations"], {
    ownership: "project-owning",
    authority: "project_id",
    portability: "unsupported",
    source: "server project-site migration schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Cross-site project migration control state keyed by destination_project_id. The destination project's owning bay is authoritative; source_project_id and destination_owner_account_id are references only.",
  }),

  ...adHocEntries(["public_project_path_site_license_grants"], {
    ownership: "project-owning",
    authority: "mixed",
    portability: "unsupported",
    source: "server public directory share schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Project public-directory share grant state keyed through public_project_paths. Reads/writes must follow the owning project path; rehome is unsafe until explicitly audited.",
  }),

  ...adHocEntries(["public_share_views"], {
    ownership: "project-owning",
    authority: "mixed",
    portability: "unsupported",
    source: "server public directory share views bootstrap",
    migrate_to_schema: true,
    secondary_reference_fields: {
      account_id: "The viewer, a reference, not placement authority.",
    },
    notes:
      "Who read a public share, one row per (share, account, UTC day), kept 13 months. Stored on the bay that stores the share's public_project_paths row (normally the project's owning bay); account_id is a reference, and the rows are deleted with the account.",
  }),

  ...adHocEntries(
    ["project_host_availability_events", "project_host_rehome_operations"],
    {
      ownership: "host-owning",
      authority: "host_id",
      portability: "unsupported",
      source: "server Postgres schema bootstrap",
      migrate_to_schema: true,
      notes:
        "Project-host-scoped operational state created outside util/db-schema. Host rehome/drain tools must treat it explicitly.",
    },
  ),

  ...adHocEntries(
    [
      "account_rehome_operations",
      // Forwarded hub API calls this bay ran, for exactly-once repeats.
      "hub_api_forwarded_calls",
      "long_running_operations",
      "parallel_ops_limits",
      "project_rehome_operations",
      // Audit receipts of the admin repair for premature scheduled
      // collection expiry, kept on the bay that ran the repair.
      "scheduled_collection_expiry_repairs",
    ],
    {
      ownership: "stable-bay",
      authority: "local",
      portability: "stable",
      secondary_reference_fields: {
        account_id: "Operation target reference, not placement authority.",
        host_id: "Operation target reference, not placement authority.",
        project_id: "Operation target reference, not placement authority.",
      },
      source: "server Postgres schema bootstrap",
      migrate_to_schema: true,
      notes:
        "Operator/control-plane operation state that is currently stable on the bay where it is created. Whole-bay evacuation must inspect it explicitly.",
    },
  ),

  ...adHocEntries(["ux_latency_events"], {
    ownership: "audit-local",
    authority: "local",
    portability: "stable",
    secondary_reference_fields: {
      account_id: "User attribution dimension, not account-home authority.",
      host_id: "Host attribution dimension, not host placement authority.",
      project_id: "Project attribution dimension, not project ownership.",
    },
    source: "server monitoring schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Bay-local UX latency telemetry used for operational monitoring and launch tuning. It is diagnostic history, not authoritative account/project/host state.",
  }),

  ...adHocEntries(["launch_smoke_results"], {
    ownership: "audit-local",
    authority: "local",
    portability: "stable",
    secondary_reference_fields: {
      account_id: "Admin actor attribution, not account-home authority.",
      project_id: "Smoke-test target reference, not project ownership.",
    },
    source: "server monitoring schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Bay-local synthetic launch smoke telemetry used for operator health checks. It records diagnostic probe history, not authoritative project state.",
  }),

  ...adHocEntries(["project_host_intrusion_snapshots"], {
    ownership: "audit-local",
    authority: "local",
    portability: "stable",
    secondary_reference_fields: {
      host_id: "Monitored host reference, not host placement authority.",
    },
    source: "retired server host intrusion monitor schema bootstrap",
    migrate_to_schema: false,
    notes:
      "RETIRED: rows from the removed legacy host intrusion monitor (superseded by the host integrity watcher). Nothing writes or reads it any more; kept for one release so a rolled-back bay still finds it, then dropped in a follow-up.",
  }),

  ...adHocEntries(
    [
      "bay_restore_test_pitr_events",
      "cloudflare_r2_audit_cache",
      "cloudflare_teardown_plans",
      "provider_setup_challenges",
    ],
    {
      ownership: "cache",
      authority: "local",
      portability: "rebuildable",
      source: "server Postgres schema bootstrap",
      migrate_to_schema: false,
      notes:
        "Operational cache, challenge, or verification state. It may remain outside db-schema if documented as non-authoritative and drain-safe.",
      rebuild:
        "Regenerate from provider state, retry workflow, or accept bounded loss.",
    },
  ),

  ...adHocEntries(["membership_trial_claims"], {
    ownership: "seed-global",
    authority: "seed",
    portability: "stable",
    source: "server Postgres schema bootstrap",
    migrate_to_schema: true,
    notes:
      "Global trial-claim ledger keyed by normalized email/account identity. It should be seed-authoritative to avoid duplicate claims across bays.",
  }),
} satisfies Record<string, AdHocPostgresTableOwnershipEntry>;

export const POSTGRES_TABLE_OWNERSHIP = {
  ...TABLE_OWNERSHIP,
  ...AD_HOC_POSTGRES_TABLE_OWNERSHIP,
} satisfies Record<string, TableOwnershipEntry>;

export function getTableOwnership(
  table: string,
): TableOwnershipEntry | undefined {
  return POSTGRES_TABLE_OWNERSHIP[table];
}
