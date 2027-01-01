/*
 *  This file is part of CoCalc: Copyright © 2027 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { isValidUUID } from "@cocalc/util/misc";

/** The id of the course project that this course link names, if it's valid. */
export function linkedCourseProjectId(
  course: { project_id?: unknown } | null | undefined,
): string | undefined {
  const project_id = `${course?.project_id ?? ""}`.trim().toLowerCase();
  return isValidUUID(project_id) ? project_id : undefined;
}

/**
 * True if the link certainly names another course's project, as for a student
 * of a copied course file. Another path in the same project is the same course.
 */
export function belongsToOtherCourse(
  course: { project_id?: unknown } | null | undefined,
  course_project_id: string,
): boolean {
  const linked = linkedCourseProjectId(course);
  return linked != null && linked !== course_project_id.toLowerCase();
}
