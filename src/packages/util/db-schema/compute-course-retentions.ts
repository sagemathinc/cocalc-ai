/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { Table } from "./types";

// See server/compute/funding/course-retention.ts. Kept as a record when it ends.
Table({
  name: "compute_course_retentions",
  rules: {
    primary_key: "id",
    pg_indexes: ["resource_id", "owning_bay_id"],
    pg_constraints: [
      {
        // both are told, or it isn't deleted
        name: "compute_course_retentions_active",
        type: "check",
        expression:
          "state <> 'active' OR (payer_account_id IS NOT NULL AND hold IS NULL)",
      },
      {
        name: "compute_course_retentions_held",
        type: "check",
        expression: "state <> 'held' OR hold IS NOT NULL",
      },
      {
        name: "compute_course_retentions_decided",
        type: "check",
        expression:
          "(decided_at IS NULL) = (decided_by IS NULL) AND (decided_at IS NULL OR payer_account_id IS NOT NULL OR hold IS DISTINCT FROM 'instructor')",
      },
    ],
    pg_custom_indexes: [
      {
        name: "compute_course_retentions_open_unique",
        unique: true,
        query: "(resource_id) WHERE state IN ('active','held')",
      },
    ],
  },
  fields: {
    id: {
      type: "uuid",
      desc: "One period in which a course can't pay for a disk that is kept. Whatever starts the period again makes a new row.",
    },
    owning_bay_id: { type: "string", desc: "Bay of the resource." },
    resource_kind: { type: "string", desc: "vm or volume." },
    resource_id: { type: "uuid", desc: "The VM or volume." },
    funding_epoch: {
      type: "uuid",
      desc: "The course funding that ended. A restart or another payer has a new one.",
    },
    owner_account_id: { type: "uuid", desc: "The student." },
    payer_account_id: { type: "uuid", desc: "The instructor." },
    days: { type: "integer", desc: "The retention period when it started." },
    started_at: { type: "timestamp", desc: "When the site's clock started." },
    delete_at: {
      type: "timestamp",
      desc: "Not deleted before this. A late notice moves it.",
    },
    notices: {
      type: "map",
      desc: "start, week and day: {id, sent_at: first attempt, delivered_at}.",
    },
    state: {
      type: "string",
      not_null: true,
      pg_check: "CHECK (state IN ('active','held','ended','deleted'))",
      desc: "held: not deleted before an admin decides.",
    },
    hold: {
      type: "string",
      pg_check: "CHECK (hold IN ('terms','instructor','undelivered'))",
      desc: "Why it is or was held. terms: its owner didn't accept this rule; instructor: not known who to tell; undelivered: a notice can't be delivered.",
    },
    switched_on: {
      type: "uuid",
      desc: "The id in compute_vm_course_retention_enabled when it started. It counts only while that is the same: each turning on has a new one.",
    },
    ended_at: { type: "timestamp", desc: "When it became ended or deleted." },
    reason: { type: "string", desc: "Why it has this state." },
    // An admin writes only these two (and the payer_account_id that is missing).
    // The sweep does the rest.
    decided_at: {
      type: "timestamp",
      desc: "When an admin decided to go on with a new full period.",
    },
    decided_by: { type: "uuid", desc: "That admin." },
  },
});
