/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Actions involving working with assignments:
  - assigning, collecting, setting feedback, etc.
*/

import { map } from "awaiting";
import { Map } from "immutable";
import { debounce } from "lodash";
import { join } from "path";
import { redux } from "@cocalc/frontend/app-framework";
import {
  start_project,
  stop_project,
} from "@cocalc/frontend/frame-editors/generic/client";
import {
  jupyter_strip_notebook,
  nbgrader,
} from "@cocalc/frontend/jupyter/nbgrader/api";
import {
  extract_auto_scores,
  NotebookScores,
} from "@cocalc/frontend/jupyter/nbgrader/autograde";
import { ipynb_clear_hidden_tests } from "@cocalc/frontend/jupyter/nbgrader/clear-hidden-tests";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import {
  defaults,
  endswith,
  len,
  path_split,
  peer_grading,
  split,
  trunc,
  uuid,
} from "@cocalc/util/misc";
import { CourseActions } from "../actions";
import { export_assignment } from "../export/export-assignment";
import { export_student_file_use_times } from "../export/file-use-times";
import { exportEditHistory } from "../export/edit-history";
import { grading_state } from "../nbgrader/util";
import {
  AssignmentRecord,
  CourseStore,
  get_nbgrader_score,
  NBgraderRunInfo,
} from "../store";
import {
  AssignmentUpdateRecord,
  AssignmentCopyType,
  copy_type_to_last,
  LastAssignmentCopyType,
  SyncDBRecord,
  SyncDBRecordAssignment,
} from "../types";
import {
  assignment_identifier,
  autograded_filename,
  previous_step,
} from "../util";
import {
  NBGRADER_CELL_TIMEOUT_MS,
  NBGRADER_MAX_OUTPUT,
  NBGRADER_MAX_OUTPUT_PER_CELL,
  NBGRADER_TIMEOUT_MS,
  PEER_GRADING_GUIDE_FILENAME,
  PEER_GRADING_GUIDELINES_COMMENT_MARKER,
  PEER_GRADING_GUIDELINES_GRADE_MARKER,
  STUDENT_SUBDIR,
} from "./consts";
import { DUE_DATE_FILENAME } from "../common/consts";
import { courseDirectoryCopySource } from "../common/copy-source";
import type { LroSummary } from "@cocalc/conat/hub/api/lro";
import type {
  CourseAssignmentPatchDestination,
  CourseCollectAssignmentItem,
  ProjectCopyDestination,
} from "@cocalc/conat/hub/api/projects";
import {
  courseCopyDestinationsFromSummary,
  courseCollectResultByStudent,
  type CourseCopyDestination,
  type CourseCopyLro,
  reconcileCourseCopyLro,
  waitForCourseCopyLro,
} from "../copy-lro";
import { projectRelativeCoursePath } from "./paths";
import {
  addDeadline,
  addEachPath,
  ensureCourseFolder,
  waitForCourseData,
} from "../common/add-folder";
import { autoCollectMissingStudents } from "./auto-collect-refresh";

const UPDATE_DUE_DATE_FILENAME_DEBOUNCE_MS = 3000;
const TERMINAL_LRO_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "expired",
]);

function plainAssignmentUpdates(updates: any): {
  [update_id: string]: AssignmentUpdateRecord;
} {
  if (updates?.toJS != null) {
    return updates.toJS();
  }
  return { ...(updates ?? {}) };
}

function limitAssignmentUpdates(updates: {
  [update_id: string]: AssignmentUpdateRecord;
}): { [update_id: string]: AssignmentUpdateRecord } {
  return Object.fromEntries(
    Object.entries(updates)
      .sort((a, b) => b[1].created_at - a[1].created_at)
      .slice(0, 25),
  );
}

export class AssignmentsActions {
  private course_actions: CourseActions;

  constructor(course_actions: CourseActions) {
    this.course_actions = course_actions;
  }

  private get_store = (): CourseStore => {
    return this.course_actions.get_store();
  };

  private project_relative_path = (path: string | undefined): string => {
    return projectRelativeCoursePath(path);
  };

  private assignment_path = (
    assignment: AssignmentRecord,
    field: "path" | "target_path" | "collect_path" | "graded_path",
  ): string => {
    return this.project_relative_path(assignment.get(field));
  };

  private collect_path = (path: string): string => {
    const store = this.get_store();
    if (store == undefined) {
      throw Error("store must be defined");
    }
    const course_filename = this.project_relative_path(
      store.get("course_filename"),
    );
    const i = course_filename.lastIndexOf(".");
    return course_filename.slice(0, i) + "-collect/" + path;
  };

  // slight warning -- this is linear in the number of assignments (so do not overuse)
  private getAssignmentWithPath = (
    path: string,
  ): AssignmentRecord | undefined => {
    const store = this.get_store();
    if (store == null) return;
    path = this.project_relative_path(path);
    return store
      .get("assignments")
      .valueSeq()
      .filter((x) => this.assignment_path(x, "path") == path)
      .get(0);
  };

  addAssignment = async (
    path: string | string[],
    deadline: number = addDeadline(),
  ): Promise<void> => {
    // Add one or more assignment to the course, which is defined by giving a directory in the project.
    // Where we collect homework that students have done (in teacher project).
    // If the assignment was previously deleted, this undeletes it.
    if (typeof path != "string") {
      await addEachPath(path, this.addAssignment, deadline);
      return;
    }
    path = this.project_relative_path(path);
    const cur = this.getAssignmentWithPath(path);
    if (cur != null) {
      if (cur.get("deleted")) {
        this.undelete_assignment(cur.get("assignment_id"));
        return;
      }
      throw new Error(`"${path}" is already an assignment in this course.`);
    }

    const collect_path = this.collect_path(path);
    const path_parts = path_split(path);
    // folder that we return graded homework to (in student project)
    const beginning = path_parts.head ? "/graded-" : "graded-";
    const graded_path = path_parts.head + beginning + path_parts.tail;
    // folder where we copy the assignment to
    const target_path = path;

    try {
      // Ensure the path actually exists.
      await waitForCourseData({
        syncdb: this.course_actions.syncdb,
        deadline,
      });
      await ensureCourseFolder({
        project_id: this.get_store().get("course_project_id"),
        path,
        itemName: "assignment",
        deadline,
      });
    } catch (err) {
      this.course_actions.set_error(`error creating assignment: ${err}`);
      throw err;
    }
    this.course_actions.set({
      path,
      collect_path,
      graded_path,
      target_path,
      table: "assignments",
      assignment_id: uuid(),
    });
  };

  delete_assignment = (assignment_id: string): void => {
    this.course_actions.set({
      deleted: true,
      assignment_id,
      table: "assignments",
    });
  };

  undelete_assignment = (assignment_id: string): void => {
    this.course_actions.set({
      deleted: false,
      assignment_id,
      table: "assignments",
    });
  };

  clear_edited_feedback = (assignment_id: string, student_id: string): void => {
    const store = this.get_store();
    let active_feedback_edits = store.get("active_feedback_edits");
    active_feedback_edits = active_feedback_edits.delete(
      assignment_identifier(assignment_id, student_id),
    );
    this.course_actions.setState({ active_feedback_edits });
  };

  update_edited_feedback = (assignment_id: string, student_id: string) => {
    const store = this.get_store();
    const key = assignment_identifier(assignment_id, student_id);
    const old_edited_feedback = store.get("active_feedback_edits");
    const new_edited_feedback = old_edited_feedback.set(key, true);
    this.course_actions.setState({
      active_feedback_edits: new_edited_feedback,
    });
  };

  // Set a specific grade for a student in an assignment.
  // This overlaps with save_feedback, but is more
  // direct and uses that maybe the user isn't manually editing
  // this.  E.g., nbgrader uses this to automatically set the grade.
  set_grade = (
    assignment_id: string,
    student_id: string,
    grade: string,
    commit: boolean = true,
  ): void => {
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }
    // Annoying that we have to convert to JS here and cast,
    // but the set below seems to require it.
    let grades = assignment.get("grades", Map()).toJS() as {
      [student_id: string]: string;
    };
    grades[student_id] = grade;
    this.course_actions.set(
      {
        table: "assignments",
        assignment_id,
        grades,
      },
      commit,
    );
  };

  // Set a specific comment for a student in an assignment.
  set_comment = (
    assignment_id: string,
    student_id: string,
    comment: string,
    commit: boolean = true,
  ): void => {
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }
    // Annoying that we have to convert to JS here and cast,
    // but the set below seems to require it.
    let comments = assignment.get("comments", Map()).toJS() as {
      [student_id: string]: string;
    };
    comments[student_id] = comment;
    this.course_actions.set(
      {
        table: "assignments",
        assignment_id,
        comments,
      },
      commit,
    );
  };

  set_active_assignment_sort = (column_name: string): void => {
    let is_descending;
    const store = this.get_store();
    const current_column = store.getIn([
      "active_assignment_sort",
      "column_name",
    ]);
    if (current_column === column_name) {
      is_descending = !store.getIn(["active_assignment_sort", "is_descending"]);
    } else {
      is_descending = false;
    }
    this.course_actions.setState({
      active_assignment_sort: { column_name, is_descending },
    });
  };

  private set_assignment_field = (
    assignment_id: string,
    name: string,
    val,
  ): void => {
    this.course_actions.set({
      [name]: val,
      table: "assignments",
      assignment_id,
    });
  };

  private set_assignment_fields = (
    assignment_id: string,
    fields: Partial<SyncDBRecordAssignment>,
  ): void => {
    this.course_actions.set({
      ...fields,
      table: "assignments",
      assignment_id,
    });
  };

  set_due_date = async (
    assignment_id: string,
    due_date: Date | string | undefined | null,
  ): Promise<void> => {
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      return;
    }
    const prev_due_date = assignment.get("due_date");

    if (!due_date) {
      // deleting it
      if (prev_due_date) {
        // not deleted so delete it
        this.set_assignment_field(assignment_id, "due_date", null);
        this.updateDueDateFile(assignment_id);
      }
      if (assignment.get("auto_collect")) {
        await this.set_auto_collect(assignment_id, false);
      }
      return;
    }

    if (typeof due_date !== "string") {
      due_date = due_date.toISOString(); // using strings instead of ms for backward compatibility.
    }

    if (prev_due_date == due_date) {
      // nothing to do.
      return;
    }

    this.set_assignment_field(assignment_id, "due_date", due_date);
    // it changed, so update the file in all student projects that have already been assigned
    // https://github.com/sagemathinc/cocalc/issues/2929
    // NOTE: updateDueDate is debounced, so if set_due_date is called a lot, then the
    // actual update only happens after it stabilizes for a while.  Also, we can be
    // sure the store has updated the assignment.
    this.updateDueDateFile(assignment_id);
    if (assignment.get("auto_collect")) {
      await this.set_auto_collect(assignment_id, true, due_date);
    }
  };

  private cancel_auto_collect_op = async (op_id?: string | null) => {
    if (!op_id) return;
    await webapp_client.project_client.cancelCourseCollectionOperation({
      course_project_id: this.get_store().get("course_project_id"),
      op_id,
    });
  };

  set_auto_collect = async (
    assignment_id: string,
    enabled: boolean,
    run_at?: string,
  ): Promise<void> => {
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;

    const previousOpId = assignment.get("auto_collect_op_id");
    const previousRunAt = assignment.get("auto_collect_run_at");

    if (!enabled) {
      try {
        await this.cancel_auto_collect_op(previousOpId);
        this.set_assignment_fields(assignment_id, {
          auto_collect: false,
          auto_collect_op_id: null,
          auto_collect_run_at: null,
          auto_collect_error: null,
        });
      } catch (err) {
        this.set_assignment_fields(assignment_id, {
          auto_collect_error: `${err}`,
        });
        this.course_actions.set_error(`cancel scheduled collection: ${err}`);
      }
      return;
    }

    const runAt = run_at ?? assignment.get("due_date");
    if (!runAt) {
      const err = "set a due date before enabling automatic collection";
      this.set_assignment_fields(assignment_id, {
        auto_collect: false,
        auto_collect_error: err,
      });
      this.course_actions.set_error(err);
      return;
    }

    if (previousOpId && previousRunAt === runAt) {
      this.set_assignment_fields(assignment_id, {
        auto_collect: true,
        auto_collect_error: null,
      });
      return;
    }

    const { items } = this.build_collect_assignment_items({
      assignment_id,
      new_only: true,
      mark_started: false,
    });
    if (!items.length) {
      const err =
        "no assigned student projects are currently eligible for automatic collection";
      this.set_assignment_fields(assignment_id, {
        auto_collect: false,
        auto_collect_error: err,
      });
      this.course_actions.set_error(err);
      return;
    }

    try {
      await this.cancel_auto_collect_op(previousOpId);
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: items.map((item) => item.student_project_id),
      });
      const op = await webapp_client.project_client.collectAssignment({
        course_project_id: store.get("course_project_id"),
        assignment_id,
        items,
        options: { recursive: true },
        run_at: runAt,
      });
      this.set_assignment_fields(assignment_id, {
        auto_collect: true,
        auto_collect_op_id: op.op_id,
        auto_collect_run_at: runAt,
        auto_collect_error: null,
      });
    } catch (err) {
      this.set_assignment_fields(assignment_id, {
        auto_collect_error: `${err}`,
      });
      this.course_actions.set_error(`schedule assignment collection: ${err}`);
    }
  };

  // Per assignment: the refresh in progress, and the students just assigned
  // that it must include (the course store applies changes on a throttle).
  // (A plain object: this module's Map is immutable.js.)
  private auto_collect_refreshes: {
    [assignment_id: string]: {
      assigned: Set<string>;
      again: boolean;
      done: Promise<void>;
    };
  } = {};

  // A scheduled collection lists the student projects to collect when it is
  // scheduled. After the assignment reaches more students, add them to it
  // (support #20954). Refreshes of one assignment run one at a time and
  // merge their students.
  private refresh_auto_collect = (
    assignment_id: string,
    assigned: string[] = [],
  ): Promise<void> => {
    const running = this.auto_collect_refreshes[assignment_id];
    if (running != null) {
      for (const student_id of assigned) running.assigned.add(student_id);
      running.again = true;
      return running.done;
    }
    const state = {
      assigned: new Set(assigned),
      again: true,
      done: Promise.resolve(),
    };
    this.auto_collect_refreshes[assignment_id] = state;
    state.done = (async () => {
      try {
        while (state.again) {
          state.again = false;
          await this.refresh_auto_collect_once(assignment_id, state.assigned);
        }
      } catch (err) {
        this.course_actions.set_error(`update scheduled collection: ${err}`);
      } finally {
        delete this.auto_collect_refreshes[assignment_id];
      }
    })();
    return state.done;
  };

  // The assignment's current schedule, read from the sync document (the
  // store applies changes on a throttle).
  private current_auto_collect = (
    assignment_id: string,
  ): { op_id: string; run_at: string } | undefined => {
    const assignment: any = this.course_actions.get_one({
      table: "assignments",
      assignment_id,
    } as any);
    if (
      !assignment?.auto_collect ||
      !assignment.auto_collect_op_id ||
      !assignment.auto_collect_run_at
    ) {
      return undefined;
    }
    return {
      op_id: assignment.auto_collect_op_id,
      run_at: assignment.auto_collect_run_at,
    };
  };

  private refresh_auto_collect_once = async (
    assignment_id: string,
    assigned: Set<string>,
  ): Promise<void> => {
    const schedule = this.current_auto_collect(assignment_id);
    if (schedule == null) return;
    const summary =
      await webapp_client.project_client.getCourseCollectionOperation({
        course_project_id: this.get_store().get("course_project_id"),
        op_id: schedule.op_id,
      });
    const { items, store } = this.build_collect_assignment_items({
      assignment_id,
      new_only: true,
      mark_started: false,
      assigned,
    });
    const missing = new Set(
      autoCollectMissingStudents({
        summary,
        runAt: schedule.run_at,
        eligibleStudentIds: items.map((item) => item.student_id),
      }),
    );
    if (missing.size === 0 || store == null) return;
    const added = items.filter((item) => missing.has(item.student_id));
    await this.course_actions.student_projects.ensure_course_manager_access({
      project_ids: added.map((item) => item.student_project_id),
    });
    // The server adds them only while this collection is still queued and
    // keeps the students it already lists, so this cannot undo a change by
    // the instructor or race other browsers.
    await webapp_client.project_client.addScheduledCollectionStudents({
      course_project_id: store.get("course_project_id"),
      assignment_id,
      op_id: schedule.op_id,
      items: added,
    });
  };

  private apply_collect_lro_summary = (summary: LroSummary): void => {
    const assignment_id = summary.input?.assignment_id;
    if (!assignment_id) return;
    const { store } = this.course_actions.resolve({ assignment_id });
    const result = courseCollectResultByStudent(summary);
    const items = Array.isArray(summary.input?.items)
      ? summary.input.items
      : [];
    for (const item of items as CourseCollectAssignmentItem[]) {
      if (!item?.student_id) continue;
      const err =
        result[item.student_id] ??
        (summary.status === "succeeded"
          ? ""
          : (summary.error ?? summary.status));
      if (
        !err &&
        store.last_copied("collect", assignment_id, item.student_id, true)
      ) {
        continue;
      }
      this.finish_copy(assignment_id, item.student_id, "last_collect", err);
    }
    this.set_assignment_fields(assignment_id, {
      auto_collect: false,
      auto_collect_op_id: null,
      auto_collect_run_at: null,
      auto_collect_error:
        summary.status === "succeeded"
          ? null
          : (summary.error ?? summary.status),
    });
  };

  reconcile_scheduled_collections = async (): Promise<void> => {
    if (this.course_actions.is_closed()) return;
    const store = this.get_store();
    const assignments = store.get("assignments");
    if (!assignments) return;
    for (const assignment of assignments.valueSeq().toArray()) {
      if (this.course_actions.is_closed()) return;
      const op_id = assignment.get("auto_collect_op_id");
      if (!op_id) continue;
      try {
        const summary =
          await webapp_client.project_client.getCourseCollectionOperation({
            course_project_id: this.get_store().get("course_project_id"),
            op_id,
          });
        if (!summary) {
          // Not on the course project's bay or this account's: it may have
          // been scheduled, before #1001, from a collaborator's bay, so don't
          // turn the schedule off.
          this.set_assignment_fields(assignment.get("assignment_id"), {
            auto_collect_error: "scheduled collection operation not found",
          });
          continue;
        }
        if (TERMINAL_LRO_STATUSES.has(summary.status)) {
          this.apply_collect_lro_summary(summary);
        }
      } catch (err) {
        this.set_assignment_fields(assignment.get("assignment_id"), {
          auto_collect_error: `${err}`,
        });
      }
    }
  };

  private updateDueDateFile = debounce(async (assignment_id: string) => {
    // important to check actions due to debounce.
    if (this.course_actions.is_closed()) return;
    await this.copy_assignment_create_due_date_file(assignment_id);
    if (this.course_actions.is_closed()) return;

    const desc = `Copying modified ${DUE_DATE_FILENAME} to all students who have already received it`;
    const short_desc = `copy ${DUE_DATE_FILENAME}`;

    // by default, doesn't create the due file
    await this.assignment_action_all_students({
      assignment_id,
      old_only: true,
      action: this.writeDueDateFile,
      step: "assignment",
      desc,
      short_desc,
    });
  }, UPDATE_DUE_DATE_FILENAME_DEBOUNCE_MS);

  private writeDueDateFile = async (
    assignment_id: string,
    student_id: string,
  ) => {
    const { student, assignment } = this.course_actions.resolve({
      assignment_id,
      student_id,
    });
    if (!student || !assignment) return;
    const content = this.dueDateFileContent(assignment_id);
    const project_id = student.get("project_id");
    if (!project_id) return;
    const path = join(
      this.assignment_path(assignment, "target_path"),
      DUE_DATE_FILENAME,
    );
    await webapp_client.project_client.write_text_file({
      project_id,
      path,
      content,
    });
  };

  set_assignment_note = (assignment_id: string, note: string): void => {
    this.set_assignment_field(assignment_id, "note", note);
  };

  set_peer_grade = (assignment_id: string, config): void => {
    const store = this.get_store();
    const a = store.get_assignment(assignment_id);
    if (a == null) return;
    let cur: any = a.get("peer_grade");
    cur = cur == null ? {} : cur.toJS();
    for (const k in config) {
      const v = config[k];
      cur[k] = v;
    }
    this.set_assignment_field(assignment_id, "peer_grade", cur);
  };

  set_skip = (assignment_id: string, step: string, value: boolean): void => {
    this.set_assignment_field(assignment_id, "skip_" + step, value);
  };

  // Synchronous function that makes the peer grading map for the given
  // assignment, if it hasn't already been made.
  private update_peer_assignment = (assignment_id: string) => {
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;
    const peers = assignment.getIn(["peer_grade", "map"]);
    if (peers != null) {
      return peers.toJS();
    }
    const N = assignment.getIn(["peer_grade", "number"], 1);
    const map = peer_grading(store.get_student_ids(), N);
    this.set_peer_grade(assignment_id, { map });
    return map;
  };

  // Copy the files for the given assignment_id from the given student to the
  // corresponding collection folder.
  // If the store is initialized and the student and assignment both exist,
  // then calling this action will result in this getting set in the store:
  //
  //    assignment.last_collect[student_id] = {time:?, error:err}
  //
  // where time >= now is the current time in milliseconds.
  private copy_assignment_from_student = async (
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    if (this.start_copy(assignment_id, student_id, "last_collect")) {
      return;
    }
    const id = this.course_actions.set_activity({
      desc: "Copying assignment from a student",
    });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      this.finish_copy(assignment_id, student_id, "last_collect", err);
      if (err) {
        this.course_actions.set_error(`copy from student: ${err}`);
      }
    };
    const { store, student, assignment } = this.course_actions.resolve({
      assignment_id,
      student_id,
      finish,
    });
    if (!student || !assignment) return;
    const student_name = store.get_student_name(student_id);
    const student_project_id = student.get("project_id");
    if (student_project_id == null) {
      // nothing to do
      this.course_actions.clear_activity(id);
      return;
    }
    const target_path = join(
      this.assignment_path(assignment, "collect_path"),
      student.get("student_id"),
    );
    this.course_actions.set_activity({
      id,
      desc: `Copying assignment from ${student_name}`,
    });
    try {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: [student_project_id],
      });
      const op = await webapp_client.project_client.copyPathBetweenProjects({
        src: {
          project_id: student_project_id,
          path: this.assignment_path(assignment, "target_path"),
        },
        dest: { project_id: store.get("course_project_id"), path: target_path },
        options: { recursive: true },
      });
      const result = await waitForCourseCopyLro({
        op,
        dests: [
          {
            student_id,
            project_id: store.get("course_project_id"),
          },
        ],
        onSummary: (summary) => {
          const progress = summary.progress_summary;
          if (progress?.total) {
            this.course_actions.set_activity({
              id,
              desc: `Copying assignment from ${student_name} (${progress.done ?? 0}/${progress.total} done)`,
            });
          }
        },
      });
      if (result[student_id]) {
        throw new Error(result[student_id]);
      }
      // write their name to a file
      const name = store.get_student_name_extra(student_id);
      await this.write_text_file_to_course_project({
        path: target_path + `/STUDENT - ${name.simple}.txt`,
        content: `This student is ${name.full}.`,
      });
      finish("");
    } catch (err) {
      finish(err);
    }
  };

  // Copy the graded files for the given assignment_id back to the student in a -graded folder.
  // If the store is initialized and the student and assignment both exist,
  // then calling this action will result in this getting set in the store:
  //
  //    assignment.last_return_graded[student_id] = {time:?, error:err}
  //
  // where time >= now is the current time in milliseconds.

  private return_assignment_to_student = async (
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    if (this.start_copy(assignment_id, student_id, "last_return_graded")) {
      return;
    }
    const id: number = this.course_actions.set_activity({
      desc: "Returning assignment to a student",
    });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      this.finish_copy(assignment_id, student_id, "last_return_graded", err);
      if (err) {
        this.course_actions.set_error(`return to student: ${err}`);
      }
    };
    const { store, student, assignment } = this.course_actions.resolve({
      assignment_id,
      student_id,
      finish,
    });
    if (!student || !assignment) return;
    const grade = store.get_grade(assignment_id, student_id);
    const comments = store.get_comments(assignment_id, student_id);
    const student_name = store.get_student_name(student_id);
    const student_project_id = student.get("project_id");

    // if skip_grading is true, this means there *might* no be a "grade" given,
    // but instead some grading inside the files or an external tool is used.
    // therefore, only create the grade file if this is false.
    const skip_grading = assignment.get("skip_grading", false);

    if (student_project_id == null) {
      // nothing to do
      this.course_actions.clear_activity(id);
      return;
    }

    let peer_graded;
    this.course_actions.set_activity({
      id,
      desc: `Returning assignment to ${student_name}`,
    });
    let src_path = this.assignment_path(assignment, "collect_path");
    if (assignment.getIn(["peer_grade", "enabled"])) {
      peer_graded = true;
      src_path += "-peer-grade/";
    } else {
      peer_graded = false;
    }
    src_path = join(src_path, student.get("student_id"));
    let content;
    if (skip_grading && !peer_graded) {
      content =
        "Your instructor is doing grading outside CoCalc, or there is no grading for this assignment.";
    } else {
      if (grade || peer_graded) {
        content = "# Your grade";
      } else {
        content = "";
      }
    }
    // write their grade to a file
    if (grade) {
      // likely undefined when skip_grading true & peer_graded true
      content += `\n\n${grade}`;
    }
    if (comments != null && comments.trim().length > 0) {
      content += `\n\n# Instructor comments\n\n${comments}`;
    }
    if (peer_graded) {
      content += `\
\n\n\n# Peer graded\n\n
Your assignment was peer graded by other students.
You can find the comments they made above and any directly to your work in the folders below.\
`;
    }

    const nbgrader_scores = store.get_nbgrader_scores(
      assignment_id,
      student_id,
    );
    const nbgrader_score_ids = store.get_nbgrader_score_ids(assignment_id);
    if (nbgrader_scores) {
      const { score, points, error } = get_nbgrader_score(nbgrader_scores);
      const summary = error ? "error" : `${score}/${points}`;

      let details: string = "";
      for (const filename in nbgrader_scores) {
        details += `\n\n**${filename}:**\n\n`;
        const s = nbgrader_scores[filename];
        if (typeof s == "string") {
          details += `ERROR: ${s}\n\n`;
        } else {
          details += `| Problem   | Score     |\n|:----------|:----------|\n`;
          const ids: string[] = nbgrader_score_ids?.[filename] ?? [];
          for (const id in s) {
            if (!ids.includes(id)) {
              ids.push(id);
            }
          }
          for (const id of ids) {
            if (s[id] != null) {
              const t = `${s[id]?.score ?? 0}`;
              details += `| ${id.padEnd(10)}| ${t.padEnd(10)}|\n`;
            }
          }
        }
      }

      // TODO: make this nicer, especially the details.
      content += `\
\n\n# nbgrader\n
Your notebook was automatically graded using nbgrader, with
possible additional instructor tests.

TOTAL SCORE: ${summary}

## nbgrader details
${details}
`;
    }

    try {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: [student_project_id],
      });
      await this.write_text_file_to_course_project({
        path: src_path + "/GRADE.md",
        content,
      });
      await webapp_client.project_client.copyPathBetweenProjects({
        src: { project_id: store.get("course_project_id"), path: src_path },
        dest: {
          project_id: student_project_id,
          path: this.assignment_path(assignment, "graded_path"),
        },
        options: {
          recursive: true,
        },
      });
      if (peer_graded) {
        const actions = redux.getProjectActions(student_project_id);
        await actions.deleteMatchingFiles({
          path: this.assignment_path(assignment, "graded_path"),
          recursive: true,
          filter: (p) => p.includes("GRADER"),
        });
      }
      finish("");
    } catch (err) {
      finish(err);
    }
  };

  // Copy the given assignment to all non-deleted students, doing several copies in parallel at once.
  return_assignment_to_all_students = async (
    assignment_id: string,
    new_only: boolean,
  ): Promise<void> => {
    if (!(await this.course_actions.save_course_project_files())) return;
    const id = this.course_actions.set_activity({
      desc:
        "Returning assignments to all students " + new_only
          ? "who have not already received it"
          : "",
    });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      this.course_actions.set_error(`return to student: ${err}`);
    };
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
      finish,
    });
    if (!assignment) return;
    let errors: string = "";
    const peer: boolean = assignment.getIn(["peer_grade", "enabled"], false);
    const skip_grading: boolean = assignment.get("skip_grading", false);
    const f: (student_id: string) => Promise<void> = async (student_id) => {
      if (this.course_actions.is_closed()) return;
      if (
        !store.last_copied(
          previous_step("return_graded", peer),
          assignment_id,
          student_id,
          true,
        )
      ) {
        // we never collected the assignment from this student
        return;
      }
      const has_grade = store.has_grade(assignment_id, student_id);
      if (!skip_grading && !has_grade) {
        // we collected and do grade, but didn't grade it yet
        return;
      }
      if (new_only) {
        if (
          store.last_copied("return_graded", assignment_id, student_id, true) &&
          (skip_grading || has_grade)
        ) {
          // it was already returned
          return;
        }
      }
      try {
        await this.return_assignment_to_student(assignment_id, student_id);
      } catch (err) {
        errors += `\n ${err}`;
      }
    };

    await map(
      store.get_student_ids({ deleted: false }),
      store.get_copy_parallel(),
      f,
    );
    if (errors) {
      finish(errors);
    } else {
      this.course_actions.clear_activity(id);
    }
  };

  private finish_copy = (
    assignment_id: string,
    student_id: string,
    type: LastAssignmentCopyType,
    err: any,
  ): void => {
    const obj: SyncDBRecord = {
      table: "assignments",
      assignment_id,
    };
    const a = this.course_actions.get_one(obj);
    if (a == null) return;
    const x = a[type] ? a[type] : {};
    if (err) {
      x[student_id] = { error: `${err}` };
    } else {
      x[student_id] = { time: webapp_client.server_time() };
    }
    obj[type] = x;
    this.course_actions.set(obj);
  };

  // This is called internally before doing any copy/collection operation
  // to ensure that we aren't doing the same thing repeatedly, and that
  // everything is in place to do the operation.
  private start_copy = (
    assignment_id: string,
    student_id: string,
    type: LastAssignmentCopyType,
  ): boolean => {
    const obj: SyncDBRecordAssignment = {
      table: "assignments",
      assignment_id,
    };
    const assignment_latest = this.course_actions.get_one(obj);
    if (assignment_latest == null) return false; // assignment gone
    let x = assignment_latest[type];
    if (x == null) x = {};
    let y = x[student_id];
    if (y == null) y = {};
    if (y.start != null && webapp_client.server_time() - y.start <= 15000) {
      return true; // never retry a copy until at least 15 seconds later.
    }
    y.start = webapp_client.server_time();
    if (y.error) {
      // clear error when initiating copy
      y.error = "";
    }
    x[student_id] = y;
    obj[type] = x;
    this.course_actions.set(obj);
    return false;
  };

  private stop_copy = (
    assignment_id: string,
    student_id: string,
    type: LastAssignmentCopyType,
  ): void => {
    const obj: SyncDBRecordAssignment = {
      table: "assignments",
      assignment_id,
    };
    const a = this.course_actions.get_one(obj);
    if (a == null) return;
    const x = a[type];
    if (x == null) return;
    const y = x[student_id];
    if (y == null) return;
    if (y.start != null) {
      delete y.start;
      x[student_id] = y;
      obj[type] = x;
      this.course_actions.set(obj);
    }
  };

  // Copy the files for the given assignment to the given student. If
  // the student project doesn't exist yet, it will be created.
  // You may also pass in an id for either the assignment or student.
  // "overwrite" (boolean, optional): if true, the copy operation will overwrite/delete remote files in student projects -- #1483
  // If the store is initialized and the student and assignment both exist,
  // then calling this action will result in this getting set in the store:
  //
  //    assignment.last_assignment[student_id] = {time:?, error:err}
  //
  // where time >= now is the current time in milliseconds.
  private copy_assignment_to_student = async (
    assignment_id: string,
    student_id: string,
    opts: object,
  ): Promise<void> => {
    const { overwrite, create_due_date_file } = defaults(opts, {
      overwrite: false,
      create_due_date_file: false,
    });
    const { student, assignment, store } = this.course_actions.resolve({
      student_id,
      assignment_id,
    });
    if (!student || !assignment) return;
    if (assignment.get("nbgrader") && !assignment.get("has_student_subdir")) {
      this.course_actions.set_error(
        "Assignment contains Jupyter notebooks with nbgrader metadata but there is no student/ subdirectory. The student/ subdirectory gets created when you generate the student version of the assignment.  Please generate the student versions of your notebooks (open the notebook, then View --> nbgrader), or remove any nbgrader metadata from them.",
      );
      return;
    }

    if (this.start_copy(assignment_id, student_id, "last_assignment")) {
      return;
    }
    const id = this.course_actions.set_activity({
      desc: "Copying assignment to a student",
    });
    const finish = (err = "") => {
      this.course_actions.clear_activity(id);
      this.finish_copy(assignment_id, student_id, "last_assignment", err);
      if (err) {
        this.course_actions.set_error(`copy to student: ${err}`);
      }
    };

    const student_name = store.get_student_name(student_id);
    this.course_actions.set_activity({
      id,
      desc: `Copying assignment to ${student_name}`,
    });
    let student_project_id: string | undefined = student.get("project_id");
    const src_path = this.assignment_src_path(assignment);
    try {
      if (student_project_id == null) {
        this.course_actions.set_activity({
          id,
          desc: `${student_name}'s project doesn't exist, so creating it.`,
        });
        student_project_id =
          await this.course_actions.student_projects.create_student_project(
            student_id,
          );
        if (!student_project_id) {
          throw Error("failed to create project");
        }
      }
      if (create_due_date_file) {
        await this.copy_assignment_create_due_date_file(assignment_id);
      }
      if (this.course_actions.is_closed()) return;
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: [student_project_id],
      });
      this.course_actions.set_activity({
        id,
        desc: `Copying files to ${student_name}'s project`,
      });
      const opts = {
        src: await courseDirectoryCopySource({
          project_id: store.get("course_project_id"),
          path: src_path,
        }),
        dest: {
          project_id: student_project_id,
          path: this.assignment_path(assignment, "target_path"),
        },
        options: { recursive: true, force: !!overwrite },
      };
      const op =
        await webapp_client.project_client.copyPathBetweenProjects(opts);
      const result = await waitForCourseCopyLro({
        op,
        dests: [{ student_id, project_id: student_project_id }],
        onSummary: (summary) => {
          const progress = summary.progress_summary;
          if (progress?.total) {
            this.course_actions.set_activity({
              id,
              desc: `Copying files to ${student_name}'s project (${progress.done ?? 0}/${progress.total} done)`,
            });
          }
        },
      });
      if (result[student_id]) {
        throw new Error(result[student_id]);
      }

      // successful finish
      finish();
    } catch (err) {
      // error somewhere along the way
      finish(err);
      return;
    }
    await this.refresh_auto_collect(assignment_id, [student_id]);
  };

  private assignment_src_path = (assignment): string => {
    let path = this.assignment_path(assignment, "path");
    if (assignment.get("has_student_subdir")) {
      path = join(path, STUDENT_SUBDIR);
    }
    return path;
  };

  // this is part of the assignment disribution, should be done only *once*, not for every student
  private copy_assignment_create_due_date_file = async (
    assignment_id: string,
  ): Promise<void> => {
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;
    // write the due date to a file
    const src_path = this.assignment_src_path(assignment);
    const due_id = this.course_actions.set_activity({
      desc: `Creating ${DUE_DATE_FILENAME} file...`,
    });
    const content = this.dueDateFileContent(assignment_id);
    const path = join(src_path, DUE_DATE_FILENAME);

    try {
      await this.write_text_file_to_course_project({
        path,
        content,
      });
    } catch (err) {
      throw Error(
        `Problem writing ${DUE_DATE_FILENAME} file ('${err}'). Try again...`,
      );
    } finally {
      this.course_actions.clear_activity(due_id);
    }
  };

  private dueDateFileContent = (assignment_id) => {
    const due_date = this.get_store()?.get_due_date(assignment_id);
    if (due_date) {
      return `This assignment is due\n\n   ${due_date.toLocaleString()}`;
    } else {
      return "No due date has been set.";
    }
  };

  copy_assignment = async (
    type: AssignmentCopyType,
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    // type = assigned, collected, graded, peer-assigned, peer-collected
    switch (type) {
      case "assigned":
        if (!(await this.course_actions.save_course_project_files())) return;
        // make sure listing is up to date, since it sets "has_student_subdir",
        // which impacts the distribute semantics.
        await this.update_listing(assignment_id);
        await this.copy_assignment_to_student(assignment_id, student_id, {
          create_due_date_file: true,
        });
        return;
      case "collected":
        await this.copy_assignment_from_student(assignment_id, student_id);
        return;
      case "graded":
        if (!(await this.course_actions.save_course_project_files())) return;
        await this.return_assignment_to_student(assignment_id, student_id);
        return;
      case "peer-assigned":
        if (!(await this.course_actions.save_course_project_files())) return;
        await this.peer_copy_to_student(assignment_id, student_id);
        return;
      case "peer-collected":
        await this.peer_collect_from_student(assignment_id, student_id);
        return;
      default:
        this.course_actions.set_error(
          `copy_assignment -- unknown type: ${type}`,
        );
        return;
    }
  };

  // Copy the given assignment to all non-deleted students, doing several copies in parallel at once.
  copy_assignment_to_all_students = async (
    assignment_id: string,
    new_only: boolean,
    overwrite: boolean,
  ): Promise<void> => {
    const desc = `Copying assignments to all students ${
      new_only ? "who have not already received it" : ""
    }`;
    const short_desc = "copy to student";
    if (!(await this.course_actions.save_course_project_files())) return;
    await this.update_listing(assignment_id); // make sure this is up to date
    if (this.course_actions.is_closed()) return;
    await this.copy_assignment_create_due_date_file(assignment_id);
    if (this.course_actions.is_closed()) return;
    const id = this.course_actions.set_activity({ desc });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      if (err) {
        err = `${short_desc}: ${err}`;
        this.course_actions.set_error(err);
      }
    };
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;
    const previousOpId = assignment.get("last_assignment_op_id");
    if (previousOpId) {
      const reconciled = await this.reconcile_assignment_distribution({
        assignment_id,
        op_id: previousOpId,
      });
      if (!reconciled) {
        finish("An assignment copy is already running in the background.");
        return;
      }
    }
    if (assignment.get("nbgrader") && !assignment.get("has_student_subdir")) {
      finish(
        "Assignment contains Jupyter notebooks with nbgrader metadata but there is no student/ subdirectory. The student/ subdirectory gets created when you generate the student version of the assignment. Please generate the student versions of your notebooks, or remove any nbgrader metadata.",
      );
      return;
    }

    let errors = "";
    const dests: ProjectCopyDestination[] = [];
    const courseCopyDests: CourseCopyDestination[] = [];
    const startedStudentIds: string[] = [];
    const src_path = this.assignment_src_path(assignment);
    const studentIds = store.get_student_ids({ deleted: false });
    for (const student_id of studentIds) {
      if (this.course_actions.is_closed()) return;
      const alreadyCopied = !!store.last_copied(
        "assignment",
        assignment_id,
        student_id,
        true,
      );
      if (new_only && alreadyCopied) {
        continue;
      }
      if (this.start_copy(assignment_id, student_id, "last_assignment")) {
        continue;
      }
      const { student } = this.course_actions.resolve({
        student_id,
        assignment_id,
      });
      if (!student) {
        continue;
      }
      const student_name = store.get_student_name(student_id);
      try {
        let student_project_id: string | undefined = student.get("project_id");
        if (student_project_id == null) {
          this.course_actions.set_activity({
            id,
            desc: `${student_name}'s project doesn't exist, so creating it.`,
          });
          student_project_id =
            await this.course_actions.student_projects.create_student_project(
              student_id,
            );
          if (!student_project_id) {
            throw Error("failed to create project");
          }
        }
        startedStudentIds.push(student_id);
        dests.push({
          project_id: student_project_id,
          path: this.assignment_path(assignment, "target_path"),
          metadata: { student_id, course_item_id: assignment_id },
        });
        courseCopyDests.push({
          student_id,
          project_id: student_project_id,
        });
      } catch (err) {
        this.finish_copy(assignment_id, student_id, "last_assignment", err);
        errors += `\n ${err}`;
      }
    }

    if (dests.length) {
      let op: CourseCopyLro | undefined;
      try {
        await this.course_actions.student_projects.ensure_course_manager_access(
          {
            project_ids: dests.map((dest) => dest.project_id),
          },
        );
        this.course_actions.set_activity({
          id,
          desc: `Copying assignment to ${dests.length} students`,
        });
        op = await webapp_client.project_client.copyPathBetweenProjects({
          src: await courseDirectoryCopySource({
            project_id: store.get("course_project_id"),
            path: src_path,
          }),
          dests,
          options: { recursive: true, force: !!overwrite },
        });
        this.set_assignment_field(
          assignment_id,
          "last_assignment_op_id",
          op.op_id,
        );
        const result = await waitForCourseCopyLro({
          op,
          dests: courseCopyDests,
          onSummary: (summary) => {
            const progress = summary.progress_summary;
            if (progress?.total) {
              this.course_actions.set_activity({
                id,
                desc: `Copying assignment to ${dests.length} students (${progress.done ?? 0}/${progress.total} done)`,
              });
            }
          },
        });
        for (const student_id of startedStudentIds) {
          this.finish_copy(
            assignment_id,
            student_id,
            "last_assignment",
            result[student_id] ?? "",
          );
        }
        this.set_assignment_field(assignment_id, "last_assignment_op_id", null);
        await this.refresh_auto_collect(
          assignment_id,
          startedStudentIds.filter((student_id) => !result[student_id]),
        );
      } catch (err) {
        if (op) {
          const reconciled = await this.reconcile_assignment_distribution({
            assignment_id,
            op_id: op.op_id,
          }).catch(() => false);
          if (!reconciled) {
            errors +=
              "\n The copy is continuing in the background and its status will be reconciled when the course is reopened.";
          }
        } else {
          for (const student_id of startedStudentIds) {
            this.finish_copy(
              assignment_id,
              student_id,
              "last_assignment",
              `${err}`,
            );
          }
          errors += `\n ${err}`;
        }
      }
    }

    finish(errors);
  };

  private reconcile_assignment_distribution = async ({
    assignment_id,
    op_id,
  }: {
    assignment_id: string;
    op_id: string;
  }): Promise<boolean> => {
    const summary = await webapp_client.conat_client.hub.lro.get({
      op_id,
      timeout: 60_000,
    });
    if (!summary || !TERMINAL_LRO_STATUSES.has(summary.status)) {
      return false;
    }
    const dests = courseCopyDestinationsFromSummary(summary);
    if (dests.length === 0) {
      return false;
    }
    const result = await reconcileCourseCopyLro({
      op: {
        op_id,
        scope_type: "project",
        scope_id: summary.scope_id,
      },
      dests,
    });
    if (result == null) {
      return false;
    }
    for (const { student_id } of dests) {
      this.finish_copy(
        assignment_id,
        student_id,
        "last_assignment",
        result[student_id] ?? "",
      );
    }
    this.set_assignment_field(assignment_id, "last_assignment_op_id", null);
    await this.refresh_auto_collect(
      assignment_id,
      dests
        .map(({ student_id }) => student_id)
        .filter((student_id) => !result[student_id]),
    );
    return true;
  };

  reconcile_assignment_distributions = async (): Promise<void> => {
    const assignments = this.get_store().get("assignments");
    const pending = assignments
      .valueSeq()
      .map((assignment) => ({
        assignment_id: assignment.get("assignment_id"),
        op_id: assignment.get("last_assignment_op_id"),
      }))
      .filter(({ assignment_id, op_id }) => !!assignment_id && !!op_id)
      .toArray();
    await map(pending, 4, async ({ assignment_id, op_id }) => {
      try {
        await this.reconcile_assignment_distribution({
          assignment_id,
          op_id,
        });
      } catch {
        // A later course reload or explicit assignment action retries recovery.
      }
    });
  };

  private record_assignment_update = (
    assignment_id: string,
    update: AssignmentUpdateRecord,
  ): void => {
    const { assignment } = this.course_actions.resolve({ assignment_id });
    const existing = plainAssignmentUpdates(
      assignment?.get("assignment_updates"),
    );
    this.course_actions.set({
      table: "assignments",
      assignment_id,
      assignment_updates: limitAssignmentUpdates({
        ...existing,
        [update.update_id]: update,
      }),
    });
  };

  send_selected_assignment_paths_to_students = async ({
    assignment_id,
    relative_paths,
    student_ids,
    include_not_assigned = false,
    overwrite = false,
  }: {
    assignment_id: string;
    relative_paths: string[];
    student_ids?: string[];
    include_not_assigned?: boolean;
    overwrite?: boolean;
  }): Promise<void> => {
    const normalizedRelativePaths = Array.from(
      new Set(relative_paths.map((path) => path.trim()).filter(Boolean)),
    );
    if (!normalizedRelativePaths.length) {
      this.course_actions.set_error("Select at least one assignment file.");
      return;
    }
    if (!(await this.course_actions.save_course_project_files())) return;
    await this.update_listing(assignment_id);
    if (this.course_actions.is_closed()) return;
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;

    const update_id = uuid();
    const activity_id = this.course_actions.set_activity({
      desc: "Sending selected assignment files...",
    });
    const update: AssignmentUpdateRecord = {
      update_id,
      created_at: webapp_client.server_time(),
      status: "running",
      relative_paths: normalizedRelativePaths,
      include_not_assigned,
      overwrite,
      target_student_count: 0,
    };
    this.record_assignment_update(assignment_id, update);
    let currentUpdate = update;

    const saveUpdate = (patch: Partial<AssignmentUpdateRecord>) => {
      currentUpdate = { ...currentUpdate, ...patch };
      this.record_assignment_update(assignment_id, currentUpdate);
    };
    const finish = (patch: Partial<AssignmentUpdateRecord>, err?: any) => {
      this.course_actions.clear_activity(activity_id);
      saveUpdate(patch);
      if (err) {
        this.course_actions.set_error(`selected assignment update: ${err}`);
      }
    };

    try {
      const patchDests: CourseAssignmentPatchDestination[] = [];
      const courseCopyDests: CourseCopyDestination[] = [];
      let errors = "";
      const explicitStudentIds = student_ids?.length
        ? Array.from(new Set(student_ids))
        : undefined;
      const targetStudentIds =
        explicitStudentIds ?? store.get_student_ids({ deleted: false });
      for (const student_id of targetStudentIds) {
        if (!explicitStudentIds && !include_not_assigned) {
          const alreadyCopied = !!store.last_copied(
            "assignment",
            assignment_id,
            student_id,
            true,
          );
          if (!alreadyCopied) {
            continue;
          }
        }
        const { student } = this.course_actions.resolve({
          assignment_id,
          student_id,
        });
        if (!student) {
          continue;
        }
        let student_project_id: string | undefined = student.get("project_id");
        if (
          student_project_id == null &&
          (include_not_assigned || explicitStudentIds)
        ) {
          const student_name = store.get_student_name(student_id);
          this.course_actions.set_activity({
            id: activity_id,
            desc: `${student_name}'s project doesn't exist, so creating it.`,
          });
          student_project_id =
            await this.course_actions.student_projects.create_student_project(
              student_id,
            );
        }
        if (!student_project_id) {
          errors += `\n ${store.get_student_name(student_id)}: no student project`;
          continue;
        }
        patchDests.push({ student_id, student_project_id });
        courseCopyDests.push({ student_id, project_id: student_project_id });
      }

      if (!patchDests.length) {
        finish(
          {
            status: "failed",
            target_student_count: 0,
            success_count: 0,
            failed_count: 0,
            error: "No target students matched this update.",
          },
          "No target students matched this update.",
        );
        return;
      }

      saveUpdate({
        target_student_count: patchDests.length,
      });
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: patchDests.map((dest) => dest.student_project_id),
      });
      const src_base_path = this.assignment_src_path(assignment);
      const dest_base_path = this.assignment_path(assignment, "target_path");
      const op = await webapp_client.project_client.sendCourseAssignmentPatch({
        course_project_id: store.get("course_project_id"),
        assignment_id,
        src_base_path,
        dest_base_path,
        relative_paths: normalizedRelativePaths,
        dests: patchDests,
        options: {
          recursive: true,
          force: overwrite,
          errorOnExist: false,
        },
      });
      const result = await waitForCourseCopyLro({
        op,
        dests: courseCopyDests,
        onSummary: (summary) => {
          const progress = summary.progress_summary;
          if (progress?.total) {
            this.course_actions.set_activity({
              id: activity_id,
              desc: `Sending selected assignment files (${progress.done ?? 0}/${progress.total} done)`,
            });
          }
        },
      });
      let failed_count = 0;
      for (const dest of courseCopyDests) {
        const error = result[dest.student_id] ?? "";
        this.finish_copy(
          assignment_id,
          dest.student_id,
          "last_assignment",
          error,
        );
        if (error) {
          failed_count += 1;
          errors += `\n ${store.get_student_name(dest.student_id)}: ${error}`;
        }
      }
      const success_count = courseCopyDests.length - failed_count;
      finish(
        {
          status: failed_count ? "failed" : "done",
          target_student_count: patchDests.length,
          success_count,
          failed_count,
          ...(errors ? { error: errors.trim() } : {}),
        },
        errors || undefined,
      );
      // Students reached here for the first time must be in a scheduled
      // collection too (support #20954).
      await this.refresh_auto_collect(
        assignment_id,
        courseCopyDests
          .map(({ student_id }) => student_id)
          .filter((student_id) => !result[student_id]),
      );
    } catch (err) {
      finish({ status: "failed", error: `${err}` }, err);
    }
  };

  private build_collect_assignment_items = ({
    assignment_id,
    new_only,
    mark_started,
    assigned,
  }: {
    assignment_id: string;
    new_only: boolean;
    mark_started: boolean;
    // students just assigned, which the store may not show yet
    assigned?: Set<string>;
  }): {
    items: CourseCollectAssignmentItem[];
    startedStudentIds: string[];
    store?: CourseStore;
  } => {
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) {
      return { items: [], startedStudentIds: [] };
    }
    const items: CourseCollectAssignmentItem[] = [];
    const startedStudentIds: string[] = [];
    const peer: boolean = assignment.getIn(["peer_grade", "enabled"], false);
    const prev_step = previous_step("collect", peer);
    for (const student_id of store.get_student_ids({ deleted: false })) {
      if (this.course_actions.is_closed()) break;
      if (
        !store.last_copied(prev_step, assignment_id, student_id, true) &&
        !(prev_step === "assignment" && assigned?.has(student_id))
      ) {
        continue;
      }
      if (
        new_only &&
        store.last_copied("collect", assignment_id, student_id, true)
      ) {
        continue;
      }
      if (
        mark_started &&
        this.start_copy(assignment_id, student_id, "last_collect")
      ) {
        continue;
      }
      const { student } = this.course_actions.resolve({
        assignment_id,
        student_id,
      });
      if (!student) continue;
      const student_project_id = student.get("project_id");
      if (student_project_id == null) {
        if (mark_started) {
          this.stop_copy(assignment_id, student_id, "last_collect");
        }
        continue;
      }
      startedStudentIds.push(student_id);
      items.push({
        student_id,
        student_project_id,
        student_account_id: student.get("account_id"),
        student_name: store.get_student_name_extra(student_id).simple,
        assignment_title:
          assignment.get("title") ?? this.assignment_path(assignment, "path"),
        src_path: this.assignment_path(assignment, "target_path"),
        dest_path: join(
          this.assignment_path(assignment, "collect_path"),
          student_id,
        ),
      });
    }
    return { items, startedStudentIds, store };
  };

  // Copy the given assignment to from all non-deleted students, doing several copies in parallel at once.
  copy_assignment_from_all_students = async (
    assignment_id: string,
    new_only: boolean,
  ): Promise<void> => {
    let desc = "Copying assignment from all students";
    if (new_only) {
      desc += " from whom we have not already copied it";
    }
    const short_desc = "copy from student";
    const id = this.course_actions.set_activity({ desc });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      if (err) {
        this.course_actions.set_error(`${short_desc}: ${err}`);
      }
    };
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (!assignment) return;
    const { items, startedStudentIds, store } =
      this.build_collect_assignment_items({
        assignment_id,
        new_only,
        mark_started: true,
      });
    if (!store) return;
    if (!items.length) {
      finish("");
      return;
    }
    try {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: items.map((item) => item.student_project_id),
      });
      const op = await webapp_client.project_client.collectAssignment({
        course_project_id: store.get("course_project_id"),
        assignment_id,
        items,
        options: { recursive: true },
      });
      const summary = await webapp_client.conat_client.lroWait({
        op_id: op.op_id,
        scope_type: op.scope_type,
        scope_id: op.scope_id,
        timeout_ms: 2 * 60 * 60 * 1000,
        // The collection runs on the course project's owning bay (#1001).
        getSummary: async () =>
          await webapp_client.project_client.getCourseCollectionOperation({
            course_project_id: store.get("course_project_id"),
            op_id: op.op_id,
          }),
        onSummary: (summary) => {
          const progress = summary.progress_summary;
          if (progress?.total) {
            this.course_actions.set_activity({
              id,
              desc: `Copying assignment from ${items.length} students (${progress.done ?? 0}/${progress.total} done)`,
            });
          }
        },
      });
      const result = courseCollectResultByStudent(summary);
      for (const student_id of startedStudentIds) {
        this.finish_copy(
          assignment_id,
          student_id,
          "last_collect",
          result[student_id] ??
            (summary.status === "succeeded"
              ? ""
              : (summary.error ?? summary.status)),
        );
      }
      finish(
        summary.status === "failed"
          ? (summary.error ?? "collection failed")
          : "",
      );
    } catch (err) {
      for (const student_id of startedStudentIds) {
        this.finish_copy(assignment_id, student_id, "last_collect", err);
      }
      finish(err);
    }
  };

  async peer_copy_to_all_students(
    assignment_id: string,
    new_only: boolean,
  ): Promise<void> {
    if (!(await this.course_actions.save_course_project_files())) return;
    let desc = "Copying assignments for peer grading to all students ";
    if (new_only) {
      desc += " who have not already received their copy";
    }
    const short_desc = "copy to student for peer grading";
    // CRITICAL: be sure to run this update once before doing the
    // assignment.  Otherwise, since assignment runs more than once
    // in parallel, two will launch at about the same time and
    // the *condition* to know if it is done depends on the store,
    // which defers when it gets updated.  Anyway, this line is critical:
    try {
      this.update_peer_assignment(assignment_id);
    } catch (err) {
      this.course_actions.set_error(`${short_desc} -- ${err}`);
      return;
    }
    // OK, now do the assignment... in parallel.
    await this.assignment_action_all_students({
      assignment_id,
      new_only,
      action: this.peer_copy_to_student,
      step: "peer_assignment",
      desc,
      short_desc,
    });
  }

  async peer_collect_from_all_students(
    assignment_id: string,
    new_only: boolean,
  ): Promise<void> {
    let desc = "Copying peer graded assignments from all students";
    if (new_only) {
      desc += " from whom we have not already copied it";
    }
    const short_desc = "copy peer grading from students";
    await this.assignment_action_all_students({
      assignment_id,
      new_only,
      action: this.peer_collect_from_student,
      step: "peer_collect",
      desc,
      short_desc,
    });
    await this.peerParseStudentGrading(assignment_id);
  }

  private peerParseStudentGrading = async (assignment_id: string) => {
    // For each student do the following:
    //   If they already have a recorded grade, do nothing further.
    //   If they do not have a recorded grade, load all of the
    //   PEER_GRADING_GUIDE_FILENAME files that were collected
    //   from the students, then create a grade from that (if possible), along
    //   with a comment that explains how that grade was obtained, without
    //   saying which student did what.
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }
    const id = this.course_actions.set_activity({
      desc: "Parsing peer grading",
    });
    const allGrades = assignment.get("grades", Map()).toJS() as {
      [student_id: string]: string;
    };
    const allComments = assignment.get("comments", Map()).toJS() as {
      [student_id: string]: string;
    };
    // compute missing grades
    for (const student_id of store.get_student_ids()) {
      if (allGrades[student_id]) {
        // a grade is already set
        continue;
      }
      // attempt to compute a grade
      const peer_student_ids: string[] = store.get_peers_that_graded_student(
        assignment_id,
        student_id,
      );
      const course_project_id = store.get("course_project_id");
      const grades: number[] = [];
      let comments: string[] = [];
      const student_name = store.get_student_name(student_id);
      this.course_actions.set_activity({
        id,
        desc: `Parsing peer grading of ${student_name}`,
      });
      for (const peer_student_id of peer_student_ids) {
        const path = join(
          `${this.assignment_path(assignment, "collect_path")}-peer-grade`,
          student_id,
          peer_student_id,
          PEER_GRADING_GUIDE_FILENAME,
        );
        try {
          const contents = await webapp_client.project_client.read_text_file({
            project_id: course_project_id,
            path,
          });
          const i = contents.lastIndexOf(PEER_GRADING_GUIDELINES_GRADE_MARKER);
          if (i == -1) {
            continue;
          }
          let j = contents.lastIndexOf(PEER_GRADING_GUIDELINES_COMMENT_MARKER);
          if (j == -1) {
            j = contents.length;
          }
          const grade = parseFloat(
            contents
              .slice(i + PEER_GRADING_GUIDELINES_GRADE_MARKER.length, j)
              .trim(),
          );
          if (!isFinite(grade) && isNaN(grade)) {
            continue;
          }
          const comment = contents.slice(
            j + PEER_GRADING_GUIDELINES_COMMENT_MARKER.length,
          );
          grades.push(grade);
          comments.push(comment);
        } catch (err) {
          // grade not available for some reason
          console.warn("issue reading peer grading file", {
            path,
            err,
            student_name,
          });
        }
      }
      if (grades.length > 0) {
        const grade = grades.reduce((a, b) => a + b) / grades.length;
        allGrades[student_id] = `${grade}`;
        if (!allComments[student_id]) {
          const studentComments = comments
            .filter((x) => x.trim())
            .map((x) => `- ${x.trim()}`)
            .join("\n\n");
          allComments[student_id] = `Grades: ${grades.join(", ")}\n\n${
            studentComments ? "Student Comments:\n" + studentComments : ""
          }`;
        }
      }
    }
    // set them in the course data
    this.course_actions.set(
      {
        table: "assignments",
        assignment_id,
        grades: allGrades,
        comments: allComments,
      },
      true,
    );
    this.course_actions.clear_activity(id);
  };

  private assignment_action_all_students = async ({
    assignment_id,
    new_only,
    old_only,
    action,
    step,
    desc,
    short_desc,
    overwrite,
  }: {
    assignment_id: string;
    // only do the action when it hasn't been done already
    new_only?: boolean;
    // only do the action when it HAS been done already
    old_only?: boolean;
    action: (
      assignment_id: string,
      student_id: string,
      opts: any,
    ) => Promise<void>;
    step;
    desc;
    short_desc: string;
    overwrite?: boolean;
  }): Promise<void> => {
    if (new_only && old_only) {
      // no matter what, this means the empty set, so nothing to do.
      // Of course no code shouild actually call this.
      return;
    }
    const id = this.course_actions.set_activity({ desc });
    const finish = (err) => {
      this.course_actions.clear_activity(id);
      err = `${short_desc}: ${err}`;
      this.course_actions.set_error(err);
    };
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
      finish,
    });
    if (!assignment) return;
    let errors = "";
    const peer: boolean = assignment.getIn(["peer_grade", "enabled"], false);
    const prev_step =
      step == "assignment" ? undefined : previous_step(step, peer);
    const f = async (student_id: string): Promise<void> => {
      if (this.course_actions.is_closed()) return;
      const store = this.get_store();
      if (
        prev_step != null &&
        !store.last_copied(prev_step, assignment_id, student_id, true)
      ) {
        return;
      }
      const alreadyCopied = !!store.last_copied(
        step,
        assignment_id,
        student_id,
        true,
      );
      if (new_only && alreadyCopied) {
        // only for the ones that haven't already been copied
        return;
      }
      if (old_only && !alreadyCopied) {
        // only for the ones that *HAVE* already been copied.
        return;
      }
      try {
        await action(assignment_id, student_id, { overwrite });
      } catch (err) {
        errors += `\n ${err}`;
      }
    };

    await map(
      store.get_student_ids({ deleted: false }),
      store.get_copy_parallel(),
      f,
    );

    if (errors) {
      finish(errors);
    } else {
      this.course_actions.clear_activity(id);
    }
  };

  // Copy the collected folders from some students to the given student for peer grading.
  // Assumes folder is non-empty
  private peer_copy_to_student = async (
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    if (this.start_copy(assignment_id, student_id, "last_peer_assignment")) {
      return;
    }
    const id = this.course_actions.set_activity({
      desc: "Copying peer grading to a student",
    });
    const finish = (err?) => {
      this.course_actions.clear_activity(id);
      this.finish_copy(assignment_id, student_id, "last_peer_assignment", err);
      if (err) {
        this.course_actions.set_error(`copy peer-grading to student: ${err}`);
      }
    };
    const { store, student, assignment } = this.course_actions.resolve({
      assignment_id,
      student_id,
      finish,
    });
    if (!student || !assignment) return;

    const student_name = store.get_student_name(student_id);
    this.course_actions.set_activity({
      id,
      desc: `Copying peer grading to ${student_name}`,
    });

    let peer_map;
    try {
      // synchronous, but could fail, e.g., not enough students
      peer_map = this.update_peer_assignment(assignment_id);
    } catch (err) {
      this.course_actions.set_error(`peer copy to student: ${err}`);
      finish();
      return;
    }

    if (peer_map == null) {
      finish();
      return;
    }

    const peers = peer_map[student.get("student_id")];
    if (peers == null) {
      // empty peer assignment for this student (maybe student added after
      // peer assignment already created?)
      finish();
      return;
    }

    const student_project_id = student.get("project_id");
    if (!student_project_id) {
      finish();
      return;
    }

    let guidelines: string = assignment.getIn(
      ["peer_grade", "guidelines"],
      "Please grade this assignment.",
    );
    const due_date = assignment.getIn(["peer_grade", "due_date"]);
    if (due_date != null) {
      guidelines =
        `GRADING IS DUE ${new Date(due_date).toLocaleString()} \n\n ` +
        guidelines;
    }

    const target_base_path =
      this.assignment_path(assignment, "path") + "-peer-grade";
    const f = async (peer_student_id: string) => {
      if (this.course_actions.is_closed()) {
        return;
      }
      const src_path = join(
        this.assignment_path(assignment, "collect_path"),
        peer_student_id,
      );
      // write instructions file for the student, where they enter the grade,
      // and also it tells them what to do.
      await this.write_text_file_to_course_project({
        path: join(src_path, PEER_GRADING_GUIDE_FILENAME),
        content: guidelines,
      });
      const target_path = join(target_base_path, peer_student_id);
      // In the copy below, we exclude the student's name so that
      // peer grading is anonymous; also, remove original
      // due date to avoid confusion.
      // copy the files to be peer graded into place for this student
      await webapp_client.project_client.copyPathBetweenProjects({
        src: { project_id: store.get("course_project_id"), path: src_path },
        dest: { project_id: student_project_id, path: target_path },
        options: { recursive: true, force: false },
      });

      const actions = redux.getProjectActions(student_project_id);
      await actions.deleteMatchingFiles({
        path: target_path,
        recursive: true,
        filter: (path) =>
          path.includes("STUDENT") || path.includes(DUE_DATE_FILENAME),
      });
    };

    try {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: [student_project_id],
      });
      // now copy actual stuff to grade
      await map(peers, store.get_copy_parallel(), f);
      finish();
    } catch (err) {
      finish(err);
      return;
    }
  };

  // Collect all the peer graading of the given student (not the work the student did, but
  // the grading about the student!).
  private peer_collect_from_student = async (
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    if (this.start_copy(assignment_id, student_id, "last_peer_collect")) {
      return;
    }
    const id = this.course_actions.set_activity({
      desc: "Collecting peer grading of a student",
    });
    const finish = (err?) => {
      this.course_actions.clear_activity(id);
      this.finish_copy(assignment_id, student_id, "last_peer_collect", err);
      if (err) {
        this.course_actions.set_error(
          `collecting peer-grading of a student: ${err}`,
        );
      }
    };

    const { store, student, assignment } = this.course_actions.resolve({
      student_id,
      assignment_id,
      finish,
    });
    if (!student || !assignment) return;

    const student_name = store.get_student_name(student_id);
    this.course_actions.set_activity({
      id,
      desc: `Collecting peer grading of ${student_name}`,
    });

    // list of student_id of students that graded this student (may be empty)
    const peers: string[] = store.get_peers_that_graded_student(
      assignment_id,
      student_id,
    );

    const our_student_id = student.get("student_id");
    const peerProjectIds = peers
      .map((peer_student_id) =>
        store.get_student(peer_student_id)?.get("project_id"),
      )
      .filter((project_id): project_id is string => !!project_id);

    const f = async (student_id: string): Promise<void> => {
      const s = store.get_student(student_id);
      // ignore deleted or non-existent students
      if (s == null || s.get("deleted")) return;

      const path = this.assignment_path(assignment, "path");
      const src_path = join(`${path}-peer-grade`, our_student_id);
      const target_path = join(
        `${this.assignment_path(assignment, "collect_path")}-peer-grade`,
        our_student_id,
        student_id,
      );

      const src_project_id = s.get("project_id");
      if (!src_project_id) {
        return;
      }

      // copy the files over from the student who did the peer grading
      await webapp_client.project_client.copyPathBetweenProjects({
        src: { project_id: src_project_id, path: src_path },
        dest: { project_id: store.get("course_project_id"), path: target_path },
        options: { force: false, recursive: true },
      });

      // write local file identifying the grader
      let name = store.get_student_name_extra(student_id);
      await this.write_text_file_to_course_project({
        path: target_path + `/GRADER - ${name.simple}.txt`,
        content: `The student who did the peer grading is named ${name.full}.`,
      });

      // write local file identifying student being graded
      name = store.get_student_name_extra(our_student_id);
      await this.write_text_file_to_course_project({
        path: target_path + `/STUDENT - ${name.simple}.txt`,
        content: `This student is ${name.full}.`,
      });
    };

    try {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: peerProjectIds,
      });
      await map(peers, store.get_copy_parallel(), f);
      finish();
    } catch (err) {
      finish(err);
    }
  };

  // This doesn't really stop it yet, since that's not supported by the backend.
  // It does stop the spinner and let the user try to restart the copy.
  stop_copying_assignment = (
    assignment_id: string,
    student_id: string,
    type: AssignmentCopyType,
  ): void => {
    this.stop_copy(assignment_id, student_id, copy_type_to_last(type));
  };

  open_assignment = (
    type: AssignmentCopyType,
    assignment_id: string,
    student_id: string,
  ): void => {
    void this.open_assignment_async(type, assignment_id, student_id);
  };

  private open_assignment_async = async (
    type: AssignmentCopyType,
    assignment_id: string,
    student_id: string,
  ): Promise<void> => {
    const { store, assignment, student } = this.course_actions.resolve({
      assignment_id,
      student_id,
    });
    if (assignment == null || student == null) return;
    const student_project_id = student.get("project_id");
    if (student_project_id == null) {
      this.course_actions.set_error(
        "open_assignment: student project not yet created",
      );
      return;
    }
    // Figure out what to open
    let path, proj;
    switch (type) {
      case "assigned": // where project was copied in the student's project.
        path = this.assignment_path(assignment, "target_path");
        proj = student_project_id;
        break;
      case "collected": // where collected locally
        path = join(
          this.assignment_path(assignment, "collect_path"),
          student.get("student_id"),
        );
        proj = store.get("course_project_id");
        break;
      case "peer-assigned": // where peer-assigned (in student's project)
        proj = student_project_id;
        path = this.assignment_path(assignment, "path") + "-peer-grade";
        break;
      case "peer-collected": // where collected peer-graded work (in our project)
        path =
          this.assignment_path(assignment, "collect_path") +
          "-peer-grade/" +
          student.get("student_id");
        proj = store.get("course_project_id");
        break;
      case "graded": // where project returned
        path = this.assignment_path(assignment, "graded_path");
        proj = student_project_id;
        break;
      default:
        this.course_actions.set_error(
          `open_assignment -- unknown type: ${type}`,
        );
    }
    if (proj == null) {
      this.course_actions.set_error("no such project");
      return;
    }
    await this.open_project_directory(proj, path);
  };

  private open_project_directory = async (
    project_id: string,
    path: string,
  ): Promise<void> => {
    try {
      await redux.getActions("projects").open_project({
        project_id,
        target: "",
        switch_to: true,
        restore_session: false,
      });
      const actions = redux.getProjectActions(project_id);
      await actions.init_configuration("main");
      await actions.open_directory(path);
    } catch (err) {
      this.course_actions.set_error(`Error opening assignment: ${err}`);
    }
  };

  private write_text_file_to_course_project = async (opts: {
    path: string;
    content: string;
  }): Promise<void> => {
    await webapp_client.project_client.write_text_file({
      project_id: this.get_store().get("course_project_id"),
      path: opts.path,
      content: opts.content,
    });
  };

  // Update datastore with directory listing of non-hidden content of the assignment.
  // This also sets whether or not there is a STUDENT_SUBDIR directory.
  update_listing = async (assignment_id: string): Promise<void> => {
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) return;
    const project_id = store.get("course_project_id");
    const path = this.assignment_path(assignment, "path");
    if (project_id == null || path == null) return;
    let listing;
    try {
      const { files } = await webapp_client.project_client.directory_listing({
        project_id,
        path,
        hidden: false,
      });
      listing = files;
    } catch (err) {
      // This might happen, e.g., if the assignment directory is deleted or user messes
      // with permissions...
      // In this case, just give up.
      return;
    }
    if (listing == null || this.course_actions.is_closed()) return;
    this.course_actions.set({
      listing,
      assignment_id,
      table: "assignments",
    });

    let has_student_subdir: boolean = false;
    for (const entry of listing) {
      if (entry.isDir && entry.name == STUDENT_SUBDIR) {
        has_student_subdir = true;
        break;
      }
    }
    const nbgrader = await this.has_nbgrader_metadata(assignment_id);
    if (this.course_actions.is_closed()) return;
    this.course_actions.set({
      has_student_subdir,
      nbgrader,
      assignment_id,
      table: "assignments",
    });
  };

  /* Scan all Jupyter notebooks in the top level of either the assignment directory or
     the student/
     subdirectory of it for cells with nbgrader metadata.  If any are found, return
     true; otherwise, return false.
  */
  private has_nbgrader_metadata = async (
    assignment_id: string,
  ): Promise<boolean> => {
    return len(await this.nbgrader_instructor_ipynb_files(assignment_id)) > 0;
  };

  // Read in the (stripped) contents of all nbgrader instructor ipynb
  // files for this assignment.  These are:
  //  - Every ipynb file in the assignment directory that has a cell that
  //    contains nbgrader metadata (and isn't mangled).
  private nbgrader_instructor_ipynb_files = async (
    assignment_id: string,
  ): Promise<{ [path: string]: string }> => {
    const { store, assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      return {}; // nothing case.
    }
    const path = this.assignment_path(assignment, "path");
    const project_id = store.get("course_project_id");
    let files;
    try {
      const { fs } = this.course_actions.syncdb;
      files = await fs.readdir(path, { withFileTypes: true });
    } catch (err) {
      // This happens, e.g., if the instructor moves the directory
      // that contains their version of the ipynb file.
      // See https://github.com/sagemathinc/cocalc/issues/5501
      const error = `Unable to find the directory where you created this assignment.  If you moved or renamed it, please move or copy it back to "${path}", then try again.    (${err})`;
      this.course_actions.set_error(error);
      throw err;
    }
    const result: { [path: string]: string } = {};

    if (this.course_actions.is_closed()) return result;

    const to_read = files
      .filter((entry) => entry.isFile() && endswith(entry.name, ".ipynb"))
      .map((entry) => entry.name);

    const f: (file: string) => Promise<void> = async (file) => {
      if (this.course_actions.is_closed()) return;
      const fullpath = path != "" ? join(path, file) : file;
      try {
        const content = await jupyter_strip_notebook(project_id, fullpath);
        const { cells } = JSON.parse(content);
        for (const cell of cells) {
          if (cell.metadata.nbgrader) {
            result[file] = content;
            return;
          }
        }
      } catch (err) {
        return;
      }
    };

    await map(to_read, 10, f);
    return result;
  };

  // Run nbgrader for all students for which this assignment
  // has been collected at least once.
  run_nbgrader_for_all_students = async (
    assignment_id: string,
    ungraded_only?: boolean,
  ): Promise<void> => {
    // console.log("run_nbgrader_for_all_students", assignment_id);
    const instructor_ipynb_files =
      await this.nbgrader_instructor_ipynb_files(assignment_id);
    if (this.course_actions.is_closed()) return;
    const store = this.get_store();
    const nbgrader_scores = store.getIn([
      "assignments",
      assignment_id,
      "nbgrader_scores",
    ]);
    const one_student: (student_id: string) => Promise<void> = async (
      student_id,
    ) => {
      if (this.course_actions.is_closed()) return;
      if (!store.last_copied("collect", assignment_id, student_id, true)) {
        // Do not try to grade the assignment, since it wasn't
        // already successfully collected yet.
        return;
      }
      if (
        ungraded_only &&
        grading_state(student_id, nbgrader_scores) == "succeeded"
      ) {
        // Do not try to grade assignment, if it has already been successfully graded.
        return;
      }
      await this.run_nbgrader_for_one_student(
        assignment_id,
        student_id,
        instructor_ipynb_files,
        true,
      );
    };
    try {
      this.nbgrader_set_is_running(assignment_id);
      await map(
        this.get_store().get_student_ids({ deleted: false }),
        this.get_store().get_nbgrader_parallel(),
        one_student,
      );
      this.course_actions.commit();
    } finally {
      this.nbgrader_set_is_done(assignment_id);
    }
  };

  set_nbgrader_scores_for_all_students = ({
    assignment_id,
    force,
    commit,
  }: {
    assignment_id: string;
    force?: boolean;
    commit?: boolean;
  }): void => {
    for (const student_id of this.get_store().get_student_ids({
      deleted: false,
    })) {
      this.set_grade_using_nbgrader_if_possible(
        assignment_id,
        student_id,
        false,
        force,
      );
    }
    if (commit) {
      this.course_actions.commit();
    }
  };

  set_nbgrader_scores_for_one_student = (
    assignment_id: string,
    student_id: string,
    scores: { [filename: string]: NotebookScores | string },
    nbgrader_score_ids:
      | { [filename: string]: string[] }
      | undefined = undefined,
    commit: boolean = true,
  ): void => {
    const assignment_data = this.course_actions.get_one({
      table: "assignments",
      assignment_id,
    });
    if (assignment_data == null) return;
    const nbgrader_scores: {
      [student_id: string]: { [ipynb: string]: NotebookScores | string };
    } = assignment_data.nbgrader_scores || {};
    nbgrader_scores[student_id] = scores;
    this.course_actions.set(
      {
        table: "assignments",
        assignment_id,
        nbgrader_scores,
        ...(nbgrader_score_ids != null ? { nbgrader_score_ids } : undefined),
      },
      commit,
    );
    this.set_grade_using_nbgrader_if_possible(
      assignment_id,
      student_id,
      commit,
    );
  };

  set_specific_nbgrader_score = (
    assignment_id: string,
    student_id: string,
    filename: string,
    grade_id: string,
    score: number,
    commit: boolean = true,
  ): void => {
    const { assignment } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }

    const scores: any = assignment
      .getIn(["nbgrader_scores", student_id], Map())
      .toJS();
    let x: any = scores[filename];
    if (x == null) {
      x = scores[filename] = {};
    }
    let y = x[grade_id];
    if (y == null) {
      y = x[grade_id] = {};
    }
    y.score = score;
    if (y.points != null && y.score > y.points) {
      y.score = y.points;
    }
    if (y.score < 0) {
      y.score = 0;
    }
    this.set_nbgrader_scores_for_one_student(
      assignment_id,
      student_id,
      scores,
      undefined,
      commit,
    );

    this.set_grade_using_nbgrader_if_possible(
      assignment_id,
      student_id,
      commit,
    );
  };

  // Fill in manual grade if it is blank and there is an nbgrader grade
  // and all the manual nbgrader scores have been filled in.
  // Also, the filled in grade uses a specific format [number]/[total]
  // and if this is maintained and the nbgrader scores change, this
  // the manual grade is updated.
  set_grade_using_nbgrader_if_possible = (
    assignment_id: string,
    student_id: string,
    commit: boolean = true,
    force: boolean = false,
  ): void => {
    // Check if nbgrader scores are all available.
    const store = this.get_store();
    const scores = store.get_nbgrader_scores(assignment_id, student_id);
    if (scores == null) {
      // no info -- maybe nbgrader not even run yet.
      return;
    }
    const { score, points, error, manual_needed } = get_nbgrader_score(scores);
    if (!force && (error || manual_needed)) {
      // more work must be done before we can use this.
      return;
    }

    // Fill in the overall grade if either it is currently unset, blank,
    // or of the form [number]/[number].
    const grade = store.get_grade(assignment_id, student_id).trim();
    if (force || grade == "" || grade.match(/\d+\/\d+/g)) {
      this.set_grade(assignment_id, student_id, `${score}/${points}`, commit);
    }
  };

  run_nbgrader_for_one_student = async (
    assignment_id: string,
    student_id: string,
    instructor_ipynb_files?: { [path: string]: string },
    commit: boolean = true,
  ): Promise<void> => {
    // console.log("run_nbgrader_for_one_student", assignment_id, student_id);

    const { store, assignment, student } = this.course_actions.resolve({
      assignment_id,
      student_id,
    });

    if (
      student == null ||
      assignment == null ||
      !assignment.get("has_student_subdir")
    ) {
      return; // nothing case.
    }

    const nbgrader_grade_project: string | undefined = store.getIn([
      "settings",
      "nbgrader_grade_project",
    ]);

    const nbgrader_include_hidden_tests: boolean = !!store.getIn([
      "settings",
      "nbgrader_include_hidden_tests",
    ]);

    const course_project_id = store.get("course_project_id");
    const student_project_id = student.get("project_id");

    let grade_project_id: string;
    let student_path: string;
    let stop_student_project = false;
    if (nbgrader_grade_project) {
      grade_project_id = nbgrader_grade_project;

      // grade in the path where we collected their work.
      student_path = join(
        this.assignment_path(assignment, "collect_path"),
        student.get("student_id"),
      );

      this.course_actions.configuration.configure_nbgrader_grade_project(
        grade_project_id,
      );
    } else {
      if (student_project_id == null) {
        // This would happen if maybe instructor deletes student project at
        // the exact wrong time.
        // TODO: just create a new project for them?
        throw Error("student has no project, so can't run nbgrader");
      }
      grade_project_id = student_project_id;
      // grade right where student did their work.
      student_path = this.assignment_path(assignment, "target_path");
    }
    if (grade_project_id !== course_project_id) {
      await this.course_actions.student_projects.ensure_course_manager_access({
        project_ids: [grade_project_id],
      });
    }

    const where_grade =
      redux.getStore("projects").get_title(grade_project_id) ?? "a project";

    const project_name = nbgrader_grade_project
      ? `project ${trunc(where_grade, 40)}`
      : `${store.get_student_name(student_id)}'s project`;

    if (instructor_ipynb_files == null) {
      instructor_ipynb_files =
        await this.nbgrader_instructor_ipynb_files(assignment_id);
      if (this.course_actions.is_closed()) return;
    }
    if (len(instructor_ipynb_files) == 0) {
      /* console.log(
        "run_nbgrader_for_one_student",
        assignment_id,
        student_id,
        "done -- no ipynb files"
      ); */
      return; // nothing to do
    }

    const result: { [path: string]: any } = {};
    const scores: { [filename: string]: NotebookScores | string } = {};

    const one_file: (file: string) => Promise<void> = async (file) => {
      const activity_id = this.course_actions.set_activity({
        desc: `Running nbgrader on ${store.get_student_name(
          student_id,
        )}'s "${file}" in '${trunc(where_grade, 40)}'`,
      });
      if (assignment == null || student == null) {
        // This won't happen, but it makes Typescript happy.
        return;
      }
      try {
        // fullpath = where their collected work is.
        const fullpath = join(
          this.assignment_path(assignment, "collect_path"),
          student.get("student_id"),
          file,
        );
        const student_ipynb: string = await jupyter_strip_notebook(
          course_project_id,
          fullpath,
        );
        if (instructor_ipynb_files == null) throw Error("BUG");
        const instructor_ipynb: string = instructor_ipynb_files[file];
        if (this.course_actions.is_closed()) return;

        const id = this.course_actions.set_activity({
          desc: `Ensuring ${project_name} is running`,
        });

        try {
          const did_start = await start_project(grade_project_id, 60);
          // if *we* started the student project, we'll also stop it afterwards
          if (!nbgrader_grade_project) {
            stop_student_project = did_start;
          }
        } finally {
          this.course_actions.clear_activity(id);
        }

        let ephemeralGradePath;
        try {
          if (
            grade_project_id != course_project_id &&
            grade_project_id != student_project_id
          ) {
            ephemeralGradePath = true;
            // Make a fresh copy of the assignment files to the grade project.
            // This is necessary because grading the assignment may depend on
            // data files that are sent as part of the assignment.  Also,
            // student's might have some code in text files next to the ipynb.
            await webapp_client.project_client.copyPathBetweenProjects({
              src: { project_id: course_project_id, path: student_path },
              dest: { project_id: grade_project_id, path: student_path },
              options: { recursive: true },
            });
          } else {
            ephemeralGradePath = false;
          }

          const opts = {
            timeout_ms: store.getIn(
              ["settings", "nbgrader_timeout_ms"],
              NBGRADER_TIMEOUT_MS,
            ),
            cell_timeout_ms: store.getIn(
              ["settings", "nbgrader_cell_timeout_ms"],
              NBGRADER_CELL_TIMEOUT_MS,
            ),
            max_output: store.getIn(
              ["settings", "nbgrader_max_output"],
              NBGRADER_MAX_OUTPUT,
            ),
            max_output_per_cell: store.getIn(
              ["settings", "nbgrader_max_output_per_cell"],
              NBGRADER_MAX_OUTPUT_PER_CELL,
            ),
            student_ipynb,
            instructor_ipynb,
            path: student_path,
            project_id: grade_project_id,
          };
          /*console.log(
          student_id,
          file,
          "about to launch autograding with input ",
          opts
        );*/
          const r = await nbgrader(opts);
          /* console.log(student_id, "autograding finished successfully", {
          file,
          r,
        });*/
          result[file] = r;
        } finally {
          if (ephemeralGradePath) {
            await webapp_client.project_client.exec({
              project_id: grade_project_id,
              command: "rm",
              args: ["-rf", student_path],
            });
          }
        }

        if (!nbgrader_grade_project && stop_student_project) {
          const idstop = this.course_actions.set_activity({
            desc: `Stopping project ${project_name} after grading.`,
          });
          try {
            await stop_project(grade_project_id, 60);
          } finally {
            this.course_actions.clear_activity(idstop);
          }
        }
      } catch (err) {
        // console.log("nbgrader failed", { student_id, file, err });
        scores[file] = `${err}`;
      } finally {
        this.course_actions.clear_activity(activity_id);
      }
    };

    // NOTE: we *could* run multiple files in parallel, but that causes
    // trouble for very little benefit.  It's better to run across all students in parallel,
    // and the trouble is just that running lots of code in the same project can confuse
    // the backend api and use extra memory (which is unfair to students being graded, e.g.,
    // if their project has 1GB of RAM and we run 3 notebooks at once, they get "gypped").
    try {
      this.nbgrader_set_is_running(assignment_id, student_id);

      for (const file in instructor_ipynb_files) {
        await one_file(file);
      }
    } finally {
      this.nbgrader_set_is_done(assignment_id, student_id);
    }
    /* console.log("ran nbgrader for all files for a student", {
      student_id,
      result
    }); */
    // Save any previous nbgrader scores for this student, so we can
    // preserve any manually entered scores, rather than overwrite them.
    const prev_scores = store.get_nbgrader_scores(assignment_id, student_id);

    const nbgrader_score_ids: { [filename: string]: string[] } = {};

    for (const filename in result) {
      const r = result[filename];
      if (r == null) continue;
      if (r.output == null) continue;
      if (r.ids != null) {
        nbgrader_score_ids[filename] = r.ids;
      }

      // Depending on instructor options, write the graded version of
      // the notebook to disk, so the student can see why their grade
      // is what it is:
      const notebook = JSON.parse(r.output);
      scores[filename] = extract_auto_scores(notebook);
      if (
        prev_scores != null &&
        prev_scores[filename] != null &&
        typeof prev_scores[filename] != "string"
      ) {
        // preserve any manual scores.  cast since for some reason the typeof above isn't enough.
        for (const id in prev_scores[filename] as object) {
          const x = prev_scores[filename][id];
          if (x.manual && x.score && scores[filename][id] != null) {
            scores[filename][id].score = x.score;
          }
        }
      }

      if (!nbgrader_include_hidden_tests) {
        // IMPORTANT: this *must* happen after extracting scores above!
        // Otherwise students get perfect grades.
        ipynb_clear_hidden_tests(notebook);
      }

      await this.write_autograded_notebook(
        assignment,
        student_id,
        filename,
        JSON.stringify(notebook, undefined, 2),
      );
    }

    this.set_nbgrader_scores_for_one_student(
      assignment_id,
      student_id,
      scores,
      nbgrader_score_ids,
      commit,
    );
  };

  autograded_path = (
    assignment: AssignmentRecord,
    student_id: string,
    filename: string,
  ): string => {
    return autograded_filename(
      join(
        this.assignment_path(assignment, "collect_path"),
        student_id,
        filename,
      ),
    );
  };

  private write_autograded_notebook = async (
    assignment: AssignmentRecord,
    student_id: string,
    filename: string,
    content: string,
  ): Promise<void> => {
    const path = this.autograded_path(assignment, student_id, filename);
    await this.write_text_file_to_course_project({ path, content });
  };

  open_file_in_collected_assignment = async (
    assignment_id: string,
    student_id: string,
    file: string,
  ): Promise<void> => {
    const { assignment, student, store } = this.course_actions.resolve({
      assignment_id,
      student_id,
    });
    if (assignment == null || student == null) {
      throw Error("no such student or assignment");
    }
    const course_project_id = store.get("course_project_id");
    const fullpath = join(
      this.assignment_path(assignment, "collect_path"),
      student.get("student_id"),
      file,
    );

    await redux
      .getProjectActions(course_project_id)
      .open_file({ path: fullpath, foreground: true });
  };

  private nbgrader_set_is_running = (
    assignment_id: string,
    student_id?: string,
  ): void => {
    const store = this.get_store();
    let nbgrader_run_info: NBgraderRunInfo = store.get(
      "nbgrader_run_info",
      Map(),
    );
    const key = student_id ? `${assignment_id}-${student_id}` : assignment_id;
    nbgrader_run_info = nbgrader_run_info.set(key, webapp_client.server_time());
    this.course_actions.setState({ nbgrader_run_info });
  };

  private nbgrader_set_is_done = (
    assignment_id: string,
    student_id?: string,
  ): void => {
    const store = this.get_store();
    let nbgrader_run_info: NBgraderRunInfo = store.get(
      "nbgrader_run_info",
      Map<string, number>(),
    );
    const key = student_id ? `${assignment_id}-${student_id}` : assignment_id;
    nbgrader_run_info = nbgrader_run_info.delete(key);
    this.course_actions.setState({ nbgrader_run_info });
  };

  export_file_use_times = async (
    assignment_id: string,
    json_filename: string,
  ): Promise<void> => {
    // Get the path of the assignment
    const { assignment, store } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }
    const src_path = this.assignment_src_path(assignment);
    const target_path = this.assignment_path(assignment, "path");
    await export_student_file_use_times(
      store.get("course_project_id"),
      src_path,
      target_path,
      store.get("students"),
      json_filename,
      store.get_student_name.bind(store),
    );
  };

  export_edit_history = async (
    assignment_id: string,
    dir: string,
    progress?: (done: number, total: number) => void,
  ): Promise<{ students: number; errors: number; warnings: number }> => {
    const { assignment, store } = this.course_actions.resolve({
      assignment_id,
    });
    if (assignment == null) {
      throw Error("no such assignment");
    }
    const course_project_id = store.get("course_project_id");
    return await exportEditHistory({
      course_project_id,
      src_path: this.assignment_src_path(assignment),
      // where the assignment is in each student's project
      target_path: this.assignment_path(assignment, "target_path"),
      students: store.get("students"),
      get_name: store.get_student_name.bind(store),
      ensureAccess: async (project_id) => {
        await this.course_actions.student_projects.ensure_course_manager_access(
          {
            project_ids: [project_id],
          },
        );
      },
      write: (filename, content) =>
        webapp_client.project_client.write_text_file({
          project_id: course_project_id,
          path: `${dir}/${filename}`,
          content,
        }),
      progress,
    });
  };

  export_collected = async (assignment_id: string): Promise<void> => {
    const set_activity = this.course_actions.set_activity.bind(
      this.course_actions,
    );
    const id = set_activity({
      desc: "Exporting collected files...",
    });
    try {
      const { assignment, store } = this.course_actions.resolve({
        assignment_id,
      });
      if (assignment == null) return;
      const students = store.get("students");
      const src_path = this.assignment_src_path(assignment);
      const collect_path = this.assignment_path(assignment, "collect_path");
      const course_filename = this.project_relative_path(
        store.get("course_filename"),
      );
      const i = course_filename.lastIndexOf(".");
      const base_export_path = course_filename.slice(0, i) + "-export";
      const export_path = join(base_export_path, src_path);

      const student_name = function (student_id: string): string {
        const v = split(store.get_student_name(student_id));
        return v.join("_");
      };

      const activity = function (s: string): void {
        set_activity({
          id,
          desc: "Exporting collected files... " + s,
        });
      };

      const project_id = store.get("course_project_id");

      await export_assignment(
        project_id,
        collect_path,
        export_path,
        students,
        student_name,
        activity,
      );

      redux.getProjectActions(project_id).open_directory(base_export_path);
    } catch (err) {
      this.course_actions.set_error(
        `Error exporting collected student files -- ${err}`,
      );
    } finally {
      set_activity({ id });
    }
  };
}
