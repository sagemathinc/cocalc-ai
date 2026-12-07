/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
C2: per-project admission for the fs service.

The conat service already caps all in-flight handlers on one host
(conat_service_max_parallel_active, 503 when full). That cap is shared by every
project on the host, so one buggy client hammering one project could take all
of it. This adds an in-flight cap per subject (one subject per project): when a
project already has that many fs calls running, the next one is refused with
code 429 and retry_after_ms, the fields conat service errors already carry.

It also counts compare-and-swap refusals (ETAG_MISMATCH), so a client stuck in a
conflict loop shows up.
*/

import { ConatError } from "@cocalc/conat/core/client";
import { recordServiceAdmissionDenial } from "@cocalc/conat/admission/denials";
import {
  getServiceAdmissionLimit,
  serviceAdmissionLimitEnvName,
} from "@cocalc/conat/admission/limits";
import { getLogger } from "@cocalc/conat/logger";

const logger = getLogger("conat:files:fs-admission");

export const FS_ADMISSION_RETRY_AFTER_MS = 1_000;

const stats = { denied: 0, etagMismatch: 0 };

export function fsAdmissionStats(): { denied: number; etagMismatch: number } {
  return { ...stats };
}

export function resetFsAdmissionStatsForTests(): void {
  stats.denied = 0;
  stats.etagMismatch = 0;
}

export class FsAdmission {
  private readonly active = new Map<string, number>();
  private lastDenialLog = 0;

  constructor(
    private readonly options: {
      maxPerSubject?: () => number;
      projectIdOf?: (subject: string) => string | undefined;
    } = {},
  ) {}

  private maxPerSubject = (): number =>
    this.options.maxPerSubject?.() ??
    getServiceAdmissionLimit("fs_project_max_active");

  activeFor(subject: string): number {
    return this.active.get(subject) ?? 0;
  }

  run = async <T>(
    subject: string | undefined,
    method: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const key = subject ?? "";
    const current = this.activeFor(key);
    const maximum = this.maxPerSubject();
    if (current >= maximum) {
      this.deny({ key, method, current, maximum });
    }
    this.active.set(key, current + 1);
    try {
      return await fn();
    } catch (err) {
      if ((err as any)?.code === "ETAG_MISMATCH") {
        stats.etagMismatch += 1;
      }
      throw err;
    } finally {
      const next = this.activeFor(key) - 1;
      if (next <= 0) {
        this.active.delete(key);
      } else {
        this.active.set(key, next);
      }
    }
  };

  private deny({
    key,
    method,
    current,
    maximum,
  }: {
    key: string;
    method: string;
    current: number;
    maximum: number;
  }): never {
    stats.denied += 1;
    const project_id = this.options.projectIdOf?.(key);
    recordServiceAdmissionDenial({
      surface: "fs-service",
      source: "per-project",
      limit: serviceAdmissionLimitEnvName("fs_project_max_active"),
      current,
      maximum,
      reason: "too many concurrent file operations for this project",
      subject: key,
      project_id,
      key: method,
    });
    const now = Date.now();
    if (now - this.lastDenialLog >= 60_000) {
      this.lastDenialLog = now;
      logger.warn("fs admission: refusing call over the per-project cap", {
        subject: key,
        method,
        current,
        maximum,
        denied_total: stats.denied,
      });
    }
    throw new ConatError(
      "too many concurrent file operations for this project; retry later",
      { code: 429, retry_after_ms: FS_ADMISSION_RETRY_AFTER_MS },
    );
  }
}

// Wraps every method of a service implementation, keeping `this` (the fs
// service reads this.subject).
export function withFsAdmission<T extends object>(
  impl: T,
  admission: FsAdmission,
): T {
  const wrapped: any = {};
  for (const [name, value] of Object.entries(impl)) {
    if (typeof value !== "function") {
      wrapped[name] = value;
      continue;
    }
    wrapped[name] = async function (this: any, ...args: any[]) {
      return await admission.run(this?.subject, name, () =>
        value.apply(this, args),
      );
    };
  }
  return wrapped as T;
}
