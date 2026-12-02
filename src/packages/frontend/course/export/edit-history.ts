/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Export the edit history (TimeTravel) of an assignment's files in every
student's project: one JSON file per student, for analysis outside CoCalc.

Each student's history is read from that student's project (the course
manager is a collaborator on it), over the browser's direct route to the
project's host (see @cocalc/conat/sync-doc/history-export).
*/

import { splitlines } from "@cocalc/util/misc";
import {
  EDIT_HISTORY_FORMAT,
  EDIT_HISTORY_FORMAT_VERSION,
  fileEditHistory,
  HISTORY_FORMAT_DESCRIPTION,
  homeNotReportedWarning,
  INCOMPLETE_WARNING,
  openHistoryDoc,
  projectHomeDirectory,
  type FileEditHistory,
  type OpenHistoryDoc,
} from "@cocalc/conat/sync-doc/history-export";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { exec } from "../../frame-editors/generic/client";
import type { StudentsMap } from "../store";

// The direct route to a student project's host (never through the hub).
const studentProjectClient = async (project_id: string) =>
  await webapp_client.conat_client.projectConat({
    project_id,
    caller: "course.exportEditHistory",
    requireRouting: true,
  });

const openStudentHistoryDoc: OpenHistoryDoc = async ({ project_id, doc }) =>
  await openHistoryDoc({
    client: await studentProjectClient(project_id),
    project_id,
    doc,
  });

// A student project's home, as that project reports it.
const studentProjectHome = async (project_id: string) =>
  await projectHomeDirectory({
    client: await studentProjectClient(project_id),
    project_id,
  });

export interface StudentEditHistory {
  format: typeof EDIT_HISTORY_FORMAT;
  format_version: number;
  exported: string;
  assignment_path: string;
  student_id: string;
  student_name: string;
  account_id?: string;
  project_id?: string;
  // the student project's home, which the paths are relative to
  home?: string;
  files: FileEditHistory[];
  error?: string;
  // e.g., that some older history could not be loaded
  warnings?: string[];
}

// The assignment's files (not directories, nor hidden ones), as paths in a
// student's project.
export async function assignmentFiles(
  course_project_id: string,
  src_path: string,
  target_path: string,
): Promise<string[]> {
  const { stdout } = await exec({
    command: "find",
    args: [".", "-type", "f"],
    path: src_path,
    err_on_exit: true,
    project_id: course_project_id,
  });
  const files: string[] = [];
  for (const line of splitlines(stdout)) {
    const path = line.slice(2);
    if (!path || path.split("/").some((part) => part.startsWith("."))) {
      continue;
    }
    files.push(`${target_path}/${path}`);
  }
  return files.sort();
}

// A file name for a student's export: their name (readable) and id (unique).
export function studentFilename(student_name: string, student_id: string) {
  const name = student_name
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${name ? `${name}-` : ""}${student_id}.json`;
}

export async function exportEditHistory({
  course_project_id,
  src_path,
  target_path,
  students,
  get_name,
  ensureAccess,
  write,
  progress,
  open = openStudentHistoryDoc,
  resolveHome = studentProjectHome,
  now = () => new Date(),
}: {
  course_project_id: string;
  src_path: string;
  target_path: string;
  students: StudentsMap;
  get_name: (student_id: string) => string;
  // makes sure the course manager can read the student's project
  ensureAccess: (project_id: string) => Promise<void>;
  // writes a file (relative to the export's directory) in the course project
  write: (filename: string, content: string) => Promise<void>;
  progress?: (done: number, total: number) => void;
  open?: OpenHistoryDoc;
  resolveHome?: (
    project_id: string,
  ) => Promise<{ home: string; reported: boolean }>;
  now?: () => Date;
}): Promise<{ students: number; errors: number; warnings: number }> {
  const files = await assignmentFiles(course_project_id, src_path, target_path);
  const active = Array.from(students.values()).filter(
    (student) => !student.get("deleted"),
  );
  const index: any[] = [];
  let errors = 0;
  let warned = 0;
  for (let i = 0; i < active.length; i++) {
    progress?.(i, active.length);
    const student = active[i];
    const student_id: string = student.get("student_id");
    const project_id: string | undefined = student.get("project_id");
    const warnings: string[] = [];
    const x: StudentEditHistory = {
      format: EDIT_HISTORY_FORMAT,
      format_version: EDIT_HISTORY_FORMAT_VERSION,
      exported: now().toISOString(),
      assignment_path: target_path,
      student_id,
      student_name: get_name(student_id),
      account_id: student.get("account_id"),
      project_id,
      files: [],
    };
    if (project_id == null) {
      x.error = "the student has no project";
    } else {
      try {
        await ensureAccess(project_id);
        const { home, reported } = await resolveHome(project_id);
        x.home = home;
        if (!reported) warnings.push(homeNotReportedWarning(home));
        // One student at a time: a notebook's whole history can be large.
        for (const path of files) {
          const file = await fileEditHistory({ project_id, path, home, open });
          if (file.complete === false) {
            warnings.push(`${path}: ${INCOMPLETE_WARNING}`);
          }
          x.files.push(file);
        }
      } catch (err) {
        x.error = `${err}`;
      }
    }
    if (warnings.length > 0) x.warnings = warnings;
    const failed = x.error != null || x.files.some((f) => f.error != null);
    if (failed) errors += 1;
    if (warnings.length > 0) warned += 1;
    const filename = studentFilename(x.student_name, student_id);
    await write(filename, JSON.stringify(x));
    index.push({
      student_id,
      student_name: x.student_name,
      filename,
      versions: x.files.reduce((n, f) => n + (f.versions?.length ?? 0), 0),
      ...(failed
        ? {
            errors: [
              ...(x.error != null ? [x.error] : []),
              ...x.files
                .filter((f) => f.error != null)
                .map((f) => `${f.path}: ${f.error}`),
            ],
          }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  }
  progress?.(active.length, active.length);
  await write(
    "index.json",
    JSON.stringify(
      {
        format: EDIT_HISTORY_FORMAT,
        format_version: EDIT_HISTORY_FORMAT_VERSION,
        exported: now().toISOString(),
        assignment_path: target_path,
        description: [
          "One JSON file per student (listed in students), with files[]: the history of each of the assignment's files.",
          ...HISTORY_FORMAT_DESCRIPTION,
        ],
        files,
        students: index,
      },
      null,
      2,
    ),
  );
  return { students: active.length, errors, warnings: warned };
}
