/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// For the real-PostgreSQL tests: the storage meter's columns and tables
// (as created from util/db-schema/compute-cloud-volumes.ts and
// compute-cloud-volume-storage-days.ts), added to a test schema that
// already has compute_cloud_volumes.
export const METER_TEST_DDL = `
  ALTER TABLE compute_cloud_volumes
    ADD COLUMN IF NOT EXISTS detached_from_vm_id uuid,
    ADD COLUMN IF NOT EXISTS detached_at timestamp,
    ADD COLUMN IF NOT EXISTS kept_at timestamp,
    ADD COLUMN IF NOT EXISTS created_at timestamp,
    ADD COLUMN IF NOT EXISTS delete_requested_at timestamp,
    ADD COLUMN IF NOT EXISTS stored_bytes bigint,
    ADD COLUMN IF NOT EXISTS stored_bytes_at timestamp,
    ADD COLUMN IF NOT EXISTS measured_at timestamp,
    ADD COLUMN IF NOT EXISTS pushed_bytes_since_measured bigint,
    ADD COLUMN IF NOT EXISTS meter_generation bigint,
    ADD COLUMN IF NOT EXISTS measure_next_at timestamp,
    ADD COLUMN IF NOT EXISTS measure_claim uuid,
    ADD COLUMN IF NOT EXISTS measure_claimed_until timestamp,
    ADD COLUMN IF NOT EXISTS measure_failures integer,
    ADD COLUMN IF NOT EXISTS measure_error text,
    ADD COLUMN IF NOT EXISTS meter_pending jsonb,
    ADD COLUMN IF NOT EXISTS kept_remind_next_at timestamp,
    ADD COLUMN IF NOT EXISTS kept_remind_failures integer;
  CREATE TABLE IF NOT EXISTS compute_cloud_volume_storage_days(
    volume_id uuid, day DATE, owner_account_id uuid, vm_id uuid,
    max_bytes BIGINT, closing_bytes BIGINT, kept boolean,
    measured_bytes BIGINT, updated_at timestamp,
    PRIMARY KEY (volume_id, day));
  CREATE TABLE IF NOT EXISTS compute_cloud_volume_meter_writers(
    volume_id uuid, writer_id uuid, kind varchar(16),
    started_at timestamp, until timestamp,
    PRIMARY KEY (volume_id, writer_id));
`;
