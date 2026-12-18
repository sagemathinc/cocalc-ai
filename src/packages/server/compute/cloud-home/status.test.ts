/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { publicCloudHomeError, publicCloudHomeStatus } from "./status";

describe("the public cloud /home summary", () => {
  it("has only times, sizes, the saving flag and a short error", () => {
    const status = publicCloudHomeStatus(
      {
        last_push_at: "2026-12-17T10:15:00Z",
        last_push_ms: "14000",
        last_push_bytes: "120000000",
        last_restore_at: "2026-12-17T10:00:00Z",
        error: null,
        stored_bytes: "2000000000",
        pushed_bytes_since_measured: "500000000",
        // a full row: none of these may leave
        ...({
          password_encrypted: "secret",
          bucket: "bucket",
          head_snapshot: "ab".repeat(32),
        } as any),
      },
      false,
    );
    expect(status).toEqual({
      last_save_at: "2026-12-17T10:15:00Z",
      last_save_ms: 14000,
      last_save_bytes: 120000000,
      last_restore_at: "2026-12-17T10:00:00Z",
      saving: false,
      error: null,
      stop_waiting_for_owner: null,
      restore_failed: false,
      restore_failures: 0,
      save_request_seq: 0,
      save_done_seq: 0,
      save_done_ok: null,
      save_overdue: false,
      // the estimate: measured plus saved since
      stored_bytes: 2500000000,
    });
  });

  it("is empty before the first restore", () => {
    expect(publicCloudHomeStatus(undefined, true)).toEqual({
      last_save_at: null,
      last_save_ms: null,
      last_save_bytes: null,
      last_restore_at: null,
      saving: true,
      error: null,
      stop_waiting_for_owner: null,
      restore_failed: false,
      restore_failures: 0,
      save_request_seq: 0,
      save_done_seq: 0,
      save_done_ok: null,
      save_overdue: false,
      stored_bytes: null,
    });
  });

  it("says when a stop waits for the owner, or a restore failed", () => {
    expect(
      publicCloudHomeStatus(
        {
          last_push_at: null,
          last_push_ms: null,
          last_push_bytes: null,
          last_restore_at: null,
          error: "x",
          stop_blocked: "budget",
          restore_failed: true,
          restore_failures: "2",
        },
        false,
      ),
    ).toMatchObject({
      stop_waiting_for_owner: "budget",
      restore_failed: true,
      restore_failures: 2,
    });
    expect(
      publicCloudHomeStatus({ stop_blocked: "nonsense" } as any, false)
        .stop_waiting_for_owner,
    ).toBeNull();
  });

  it("sanitizes and shortens the error", () => {
    const error = publicCloudHomeError(
      `could not save: https://key:hunter2@acct.r2.cloudflarestorage.com/b/vols?X-Amz-Signature=deadbeef\n${"x ".repeat(400)}`,
    )!;
    expect(error).toMatch(/^could not save: https:\/\/\[redacted\]@/);
    expect(error).not.toMatch(/hunter2|deadbeef|\n/);
    expect(error.length).toBeLessThanOrEqual(300);
    expect(publicCloudHomeError("  ")).toBeNull();
  });
});
