/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// A course's disk may have to be kept by the site when the course can't pay for
// it anymore (course-retention). These are the rules for making one.

import { COURSE_RETENTION_AGREEMENT } from "@cocalc/util/compute-volume-funding";
import { getCourseRetentionSettings } from "../config";
import { fundingConflict } from "./vm-reservations";
import { requireSponsoredVmAdmission } from "./vm-funding";

/** For a new course VM or volume and for the growth of one: only while the site
 * limits how long it keeps them. A restart adds no disk, so it doesn't ask this. */
export async function requireCourseDiskAdmission(): Promise<void> {
  await requireSponsoredVmAdmission();
  if (!(await getCourseRetentionSettings()).enabled)
    fundingConflict(
      "New course VMs and volumes, and larger course volumes, are turned off on this site.",
    );
}

export interface CourseRetentionAgreement {
  version: number;
  accepted_by: string;
  accepted_at: string;
}

/** The mark for the metadata of a new course VM or volume. `version` is the one
 * that the client showed. Older clients showed other terms: for a volume they
 * send true, for a VM nothing. */
export function acceptCourseRetention(
  version: unknown,
  accepted_by: string,
): CourseRetentionAgreement {
  if (version !== COURSE_RETENTION_AGREEMENT)
    throw new Error(
      "The terms for course storage have changed: CoCalc deletes a disk some time after its course can no longer pay for it. Reload the page, or upgrade the CoCalc CLI and use --accept-course-retention, to see and accept them.",
    );
  return { version, accepted_by, accepted_at: new Date().toISOString() };
}

/** Did the owner accept that it is deleted some time after the course can't pay? */
export const acceptedCourseRetention = (course_funding: any): boolean =>
  course_funding.retention_agreement?.version >= COURSE_RETENTION_AGREEMENT;
