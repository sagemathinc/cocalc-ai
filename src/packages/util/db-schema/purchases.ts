/*
Purchases

NOTES:

- cost is by definition how much the thing costs the customer, e.g., -10 means a credit of $10.
- amount is by definition the negative of cost.

We typically *show* user the amount, but we do absolutely all internal accounting
and storage with cost.  Why? Because I wrote all the code and tests that way, and it was
too late to change t use amount internally.  That's the only reason.
*/

import { PurchaseInfo } from "@cocalc/util/purchases/quota/types";
import { CREATED_BY, ID } from "./crm";
import type { MembershipClass } from "./subscriptions";
import { SCHEMA as schema } from "./index";
import type { CourseInfo } from "./projects";
import { Table } from "./types";
import type { LineItem } from "@cocalc/util/stripe/types";
import type { MoneyValue } from "@cocalc/util/money";
import type {
  DedicatedHostBillingState,
  HostPriceBreakdownItemKey,
} from "@cocalc/util/project-host-pricing";

// various specific payment purposes

// automatic balance top up
export const AUTO_CREDIT = "auto-credit";

// paying for a class
export const STUDENT_PAY = "student-pay";

// month-to-month payment for active subscription
export const SUBSCRIPTION_RENEWAL = "subscription-renewal";

// resuming a canceled subscription that has expired:
export const RESUME_SUBSCRIPTION = "resume-subscription";

// change membership tiers directly in-app
export const MEMBERSHIP_CHANGE = "membership-change";

// purchase or expand a membership package directly in-app
export const MEMBERSHIP_PACKAGE_PURCHASE = "membership-package-purchase";
export const ADMIN_MEMBERSHIP_PACKAGE_PURCHASE =
  "admin-membership-package-purchase";

// create or expand a team license directly in-app
export const TEAM_LICENSE_CHANGE = "team-license-change";

// renew a team license
export const TEAM_LICENSE_RENEWAL = "team-license-renewal";

// metered dedicated-host compute usage
export const DEDICATED_HOST_USAGE = "dedicated-host-usage";

// for paying a statement the purpose is `statement-${statement_id}`
// (Maybe we should be usig metadata for this though?)

export type Reason =
  | "duplicate"
  | "fraudulent"
  | "requested_by_customer"
  | "other";

// The service names are user-facing purchase categories and must be at most
// 127 characters. Spending limits are encoded in membership-tier entitlements,
// not user-editable per-service purchase quotas.
export type ComputeService =
  | "credit"
  | "credit-transfer"
  | "auto-credit"
  | "refund"
  | "membership"
  | "dedicated-host"
  | "student-pay";
export type Service = ComputeService;

export interface Membership {
  type: "membership";
  subscription_id?: number | null;
  // Credit purchase created from the external payment that funded this
  // membership purchase. Undefined when it was paid from account balance.
  credit_id?: number;
  class: MembershipClass;
  interval: "month" | "year";
  admin_assigned?: boolean;
  assigned_by?: string;
  trial_days?: number;
}

export interface MembershipPackagePurchase {
  type: "membership-package";
  package_id: string;
  kind: string;
  membership_class: MembershipClass;
  seat_count: number;
  seat_price: MoneyValue;
  total_price: MoneyValue;
  starts_at?: Date | string;
  expires_at?: Date | string;
  interval?: "month" | "year";
  expanded_existing_package?: boolean;
  metadata?: Record<string, unknown> | null;
}

export interface TeamLicensePurchaseLineItem extends LineItem {
  membership_class: MembershipClass;
  seat_count: number;
}

export interface TeamLicenseChangePurchase {
  type: "team-license-change";
  team_license_id?: string;
  // Credit purchase created from the external payment that funded this
  // team-license purchase. Undefined when it was paid from account balance.
  credit_id?: number;
  target_seats: Record<string, number>;
  added_seats?: Record<string, number>;
  line_items?: TeamLicensePurchaseLineItem[];
  interval?: "year";
  lifecycle?: "first_paid" | "plan_change";
}

export interface TeamLicenseRenewalPurchase {
  type: "team-license-renewal";
  team_license_id: string;
  credit_id?: number;
  line_items?: TeamLicensePurchaseLineItem[];
  interval?: "year";
}

export interface StudentPayPurchase {
  type: "student-pay";
  info: PurchaseInfo;
  course?: CourseInfo;
  // if this was bought using credit that was added for this purpose.
  credit_id?: number;
}

export interface DedicatedHostPurchase {
  type: "dedicated-host";
  host_id: string;
  host_name?: string | null;
  host_bay_id?: string | null;
  provider: string;
  region?: string | null;
  billing_state?: DedicatedHostBillingState;
  machine_type?: string | null;
  provider_platform?: string | null;
  pricing_model?: "on_demand" | "spot" | null;
  funding_lane: "prepaid" | "credit";
  hourly_cost_usd: MoneyValue;
  pricing_snapshot?: DedicatedHostPricingSnapshot;
  resource_kind?:
    | "project-host"
    | "compute-vm"
    | "compute-volume"
    | "compute-egress";
  product_kind?: "dedicated-host" | "virtual-machine";
  project_id?: string | null;
  usage_bytes?: number;
  unit_cost_usd_per_gb?: MoneyValue;
  usage_interval_start?: string;
  usage_interval_end?: string;
  // The version (a time) of the resource's billing terms it was opened for;
  // callers with an older version can't close or replace it.
  terms_version?: string;
}

export interface DedicatedHostPricingComponent {
  key: HostPriceBreakdownItemKey;
  label: string;
  hourly_cost_usd: MoneyValue;
  billing_states: DedicatedHostBillingState[];
}

export interface DedicatedHostPricingConfiguration {
  machine_type?: string | null;
  pricing_model?: "on_demand" | "spot" | null;
  disk_gb?: number | null;
  disk_type?: string | null;
  shared_disk_gb?: number | null;
  shared_disk_type?: string | null;
  storage_mode?: string | null;
  operating_system?: "linux" | "windows" | null;
}

export interface DedicatedHostPricingSnapshot {
  version: 1;
  billing_state: DedicatedHostBillingState;
  hourly_cost_usd: MoneyValue;
  components: DedicatedHostPricingComponent[];
  configuration: DedicatedHostPricingConfiguration;
}

export interface Credit {
  type: "credit";
  line_items?: LineItem[];
  description?: string;
  purpose?: string;
  metadata?: Record<string, unknown> | null;
}

export interface AutoCredit {
  type: "auto-credit";
  line_items?: LineItem[];
  description?: string;
}

export interface Refund {
  type: "refund";
  purchase_id: number; // id of the purchase transaction this reverses
  refund_id?: string; // stripe Refund object id for the refund
  reason: Reason;
  notes: string;
}

export type Description =
  | Credit
  | {
      type: "credit-transfer";
      transfer_id: string;
      direction: "sent" | "received" | "compensation";
      counterpart_account_id: string;
    }
  | Refund
  | DedicatedHostPurchase
  | Membership
  | MembershipPackagePurchase
  | TeamLicenseChangePurchase
  | TeamLicenseRenewalPurchase
  | StudentPayPurchase;

// max number of purchases a user can get in one query.
export const MAX_API_LIMIT = 500;

// maximum for any single purchase ever.  Any frontend
// ui or api should use this constant to define a check.
export const MAX_COST = 99999;

export function getAmountStyle(amount: number) {
  return {
    fontWeight: "bold",
    color: amount >= 0 ? "#126bc5" : "#414042",
    whiteSpace: "nowrap",
  } as const;
}

export interface Purchase {
  id: number;
  time: Date;
  account_id: string;
  cost?: MoneyValue;
  cost_per_hour?: MoneyValue; // for purchases with a specific rate (e.g., an upgrade)
  cost_so_far?: MoneyValue; // for purchases that accumulate (e.g., data transfer)
  period_start?: Date;
  period_end?: Date;
  pending?: boolean;
  service: Service;
  description: Description;
  invoice_id?: string;
  payment_intent_id?: string;
  project_id?: string;
  tag?: string;
  day_statement_id?: number;
  month_statement_id?: number;
  notes?: string;
}

export interface AccountBillingSummary {
  balance: MoneyValue;
  spend_30d: MoneyValue;
  spend_365d: MoneyValue;
  last_transaction_at: string | null;
}

Table({
  name: "purchases",
  fields: {
    id: ID,
    time: { type: "timestamp", desc: "When this purchase was logged." },
    account_id: CREATED_BY,
    cost: {
      title: "Cost ($)",
      desc: "The finalized user-facing ledger cost. New entries are posted in whole cents; legacy entries may retain sub-cent precision until explicitly migrated. Not set while a metered purchase is active. This takes precedence over precise metering fields once posted.",
      type: "number",
      pg_type: "numeric(20,10)",
    },
    pending: {
      type: "boolean",
      desc: "**DEPRECATED** -- not used anywhere; do NOT use!  If true, then this transaction is considered pending, which means that for a few days it doesn't count against the user's quotas for the purposes of deciding whether or not a purchase is allowed.  This is needed so we can charge a user for their subscriptions, then collect the money from them, without all of the running pay-as-you-go project upgrades suddenly breaking (etc.).",
    },
    cost_per_hour: {
      title: "Cost Per Hour",
      desc: "The cost in US dollars per hour.  This is used to compute the cost so far for metered purchases when the cost field isn't set yet.  The cost so far is the number of hours since period_start times the cost_per_hour.  The description field may also contain redundant cost per hour information, but this cost_per_hour field is the definitive source of truth.  Once the cost field is set, this cost_per_hour is just useful for display purposes.",
      type: "number",
      pg_type: "numeric(20,10)",
    },
    cost_so_far: {
      title: "Cost So Far",
      desc: "The cost so far in US dollars for a metered purchase that accumulates.  This is used, e.g., for data transfer charges.",
      type: "number",
      pg_type: "numeric(20,10)",
    },
    period_start: {
      title: "Period Start",
      type: "timestamp",
      desc: "When the purchase starts being active (e.g., a 1-week purchase starts and ends on specific days; for metered purchases it is when charging starts)",
    },
    period_end: {
      title: "Period End",
      type: "timestamp",
      desc: "When the purchase stops being active.  For metered purchases, it's when the purchase finished being charged, in which case the cost field should be equal to the length of the period times the cost_per_hour.",
    },
    invoice_id: {
      title: "Stripe Invoice Id or Payment Intent Id",
      desc: "The id of the stripe invoice that was sent that included this item.  If paid via a payment intent, this will be the id of a payment intent instead, and it will start with pi_.",
      type: "string",
    },
    project_id: {
      title: "Project Id",
      desc: "The id of the project where this purchase happened.  Not all purchases necessarily involve a project.",
      type: "uuid",
      render: { type: "project_link" },
    },
    service: {
      title: "Service Category",
      desc: "The service being charged for, e.g., membership, student-pay, etc.",
      type: "string",
      pg_type: "varchar(127)",
    },
    description: {
      title: "Description",
      desc: "An object that provides additional details about what was purchased and can have an arbitrary format.  This is mainly used to provide extra insight when rendering this purchase for users, and its content should not be relied on for queries.",
      type: "map",
      pg_type: "jsonb",
    },
    tag: {
      type: "string",
      pg_type: "varchar(127)",
      desc: "Optional string that can be useful in analytics to understand where and how this purchase was made.",
    },
    day_statement_id: {
      type: "integer",
      desc: "id of the daily statement that includes this purchase",
    },
    month_statement_id: {
      type: "integer",
      desc: "id of the monthly statement that includes this purchase",
    },
    notes: {
      type: "string",
      desc: "Non-private notes about this purchase.  The user CAN see but not edit them.",
      render: {
        type: "markdown",
        editable: true,
      },
    },
  },
  rules: {
    desc: "Purchase Log",
    primary_key: "id",
    pg_indexes: ["account_id", "time", "project_id"],
    pg_custom_indexes: [
      {
        name: "purchases_membership_analytics_backfill_idx",
        query: "(time, id) WHERE service='membership'",
      },
      {
        name: "purchases_membership_subscription_history_idx",
        query:
          "((description->>'subscription_id'), time, id) WHERE service='membership' AND description->>'type'='membership'",
      },
      {
        name: "purchases_refund_analytics_backfill_idx",
        query: "(time, id) WHERE service='refund'",
      },
      // Statement maintenance looks for purchases not yet on a statement on
      // every round (server/purchases/statements/create-statements.ts).
      {
        name: "purchases_without_day_statement_idx",
        query: "(time) WHERE day_statement_id IS NULL AND cost IS NOT NULL",
      },
      {
        name: "purchases_without_month_statement_idx",
        query: "(time) WHERE month_statement_id IS NULL AND cost IS NOT NULL",
      },
    ],
    pg_unique_indexes: [
      // having two entries with same invoice_id or id would be very bad, since that
      // would mean user got money twice for one payment!
      // Existence of this unique index is assumed in src/packages/server/purchases/stripe/process-payment-intents.ts
      "invoice_id",
    ],
    user_query: {
      get: {
        pg_where: [{ "account_id = $::UUID": "account_id" }],
        fields: {
          id: null,
          time: null,
          period_start: null,
          period_end: null,
          account_id: null,
          cost: null,
          pending: null,
          cost_per_hour: null,
          cost_so_far: null,
          service: null,
          description: null,
          invoice_id: null,
          project_id: null,
          tag: null,
          notes: null,
        },
      },
    },
  },
});

Table({
  name: "crm_purchases",
  rules: {
    virtual: "purchases",
    primary_key: "id",
    user_query: {
      get: {
        pg_where: [],
        admin: true,
        fields: {
          id: null,
          time: null,
          period_start: null,
          period_end: null,
          account_id: null,
          cost: null,
          pending: null,
          cost_per_hour: null,
          cost_so_far: null,
          service: null,
          description: null,
          invoice_id: null,
          project_id: null,
          tag: null,
          notes: null,
        },
      },
      set: {
        admin: true,
        fields: {
          id: true,
          tag: true,
          notes: true,
        },
      },
    },
  },
  fields: schema.purchases.fields,
});
