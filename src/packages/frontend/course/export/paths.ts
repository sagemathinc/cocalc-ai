/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { replace_all, split } from "@cocalc/util/misc";
import { projectRelativeCoursePath } from "../assignments/paths";

// Where the exports of a course go, relative to the course project's home: the
// course file may be stored as an absolute path in the home directory.
export function courseExportDir(course_filename: string, what: string): string {
  const path = projectRelativeCoursePath(course_filename).replace(/^\/+/, "");
  // make path more likely to be python-readable...
  const p: string = split(replace_all(path, "-", "_")).join("_");
  const i: number = p.lastIndexOf(".");
  return `course-exports/${p.slice(0, i)}/${what}`;
}
