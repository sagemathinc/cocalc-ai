/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Table } from "./types";

// A resource's billing terms (its rate and funding) have a version, the time
// they began. Which of them are over is kept here, on the bay that has the
// account's purchases: a request to open a purchase for them, however late it
// arrives, is refused, also if there never was a purchase.
Table({
  name: "resource_billing_ends",
  rules: { primary_key: ["account_id", "resource_id"] },
  fields: {
    account_id: { type: "uuid", desc: "Account charged for the resource." },
    resource_id: {
      type: "uuid",
      desc: "The resource, as in the tag of its purchases.",
    },
    terms_version: {
      type: "timestamp",
      pg_type: "TIMESTAMPTZ",
      not_null: true,
      desc: "These billing terms, and any older ones, are over.",
    },
    updated_at: { type: "timestamp", desc: "When this was last written." },
  },
});
