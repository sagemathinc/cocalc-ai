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
The refusal comes before the method runs, so fsClient retries it (a bounded
number of times) whatever the method.

Long-running methods (FS_LONG_RUNNING_METHODS: searches, disk usage, backups,
tree copies, notebook import, whole-file hashes) count against a separate,
smaller budget per project, so a big search never holds the slots that stat,
read and write need.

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

export const FS_LONG_RUNNING_METHODS: ReadonlySet<string> = new Set([
  "cp",
  "du",
  "dust",
  "fd",
  "find",
  "jupyterImportIpynb",
  "ouch",
  "ripgrep",
  "rustic",
  "sha256File",
]);

type Budget = "fs_project_max_active" | "fs_project_max_active_long";

function budgetOf(method: string): Budget {
  return FS_LONG_RUNNING_METHODS.has(method)
    ? "fs_project_max_active_long"
    : "fs_project_max_active";
}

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
      maxLongPerSubject?: () => number;
      projectIdOf?: (subject: string) => string | undefined;
    } = {},
  ) {}

  private maximum = (budget: Budget): number =>
    (budget === "fs_project_max_active"
      ? this.options.maxPerSubject?.()
      : this.options.maxLongPerSubject?.()) ?? getServiceAdmissionLimit(budget);

  // in-flight calls of a subject in one budget (ordinary by default)
  activeFor(subject: string, budget: Budget = "fs_project_max_active"): number {
    return this.active.get(`${budget}\0${subject}`) ?? 0;
  }

  run = async <T>(
    subject: string | undefined,
    method: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const subjectKey = subject ?? "";
    const budget = budgetOf(method);
    const key = `${budget}\0${subjectKey}`;
    const current = this.active.get(key) ?? 0;
    const maximum = this.maximum(budget);
    if (current >= maximum) {
      this.deny({ subject: subjectKey, budget, method, current, maximum });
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
      const next = (this.active.get(key) ?? 0) - 1;
      if (next <= 0) {
        this.active.delete(key);
      } else {
        this.active.set(key, next);
      }
    }
  };

  private deny({
    subject: key,
    budget,
    method,
    current,
    maximum,
  }: {
    subject: string;
    budget: Budget;
    method: string;
    current: number;
    maximum: number;
  }): never {
    stats.denied += 1;
    const project_id = this.options.projectIdOf?.(key);
    recordServiceAdmissionDenial({
      surface: "fs-service",
      source: "per-project",
      limit: serviceAdmissionLimitEnvName(budget),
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
