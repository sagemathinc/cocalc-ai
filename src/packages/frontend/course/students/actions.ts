/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Actions specific to manipulating the students in a course
*/

import { delay, map } from "awaiting";
import { alert_message } from "@cocalc/frontend/alerts";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { callback2 } from "@cocalc/util/async-utils";
import {
  displayNameFromAccount,
  normalizeDisplayName,
} from "@cocalc/util/accounts/display-name";
import {
  defaults,
  lower_email_address,
  required,
  uuid,
} from "@cocalc/util/misc";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { CourseActions } from "../actions";
import { CourseStore, StudentRecord } from "../store";
import { errorText, type StudentRemoval } from "../student-projects/actions";
import type { SyncDBRecordStudent } from "../types";
import { Map as iMap } from "immutable";

const STUDENT_STATUS_UPDATE_MS = 60 * 1000;
const MANAGER_EMAIL_CHECK_BATCH_SIZE = 40;
const MAX_LISTED_NAMES = 20;

type NamedRemoval = StudentRemoval & { name: string };

interface RemovalFailure {
  name: string;
  error: string;
  deleted: boolean; // off the list before
}

// "A, B and C", or the first ones "and N more".
function listNames(removals: NamedRemoval[]): string {
  const names = removals
    .map(({ name }) => name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_LISTED_NAMES);
  const more = removals.length - names.length;
  const last = more > 0 ? `${more} more` : names.pop();
  return names.length > 0 ? `${names.join(", ")} and ${last}` : `${last}`;
}

// What the instructor must know after removing students who still have a
// project: because they own it, or because it belongs to another course, as
// after copying a course file.  Undefined if there is nothing to say.
function removalNotice(
  removals: NamedRemoval[],
  someFailed: boolean,
): string | undefined {
  const owners = removals.filter(({ own }) => own === "owner");
  const sharedOwners = removals.filter(({ shared }) => shared === "owner");
  const otherCourse = removals.filter(({ own }) => own === "other-course");
  const notice: string[] = [];
  if (owners.length > 0) {
    notice.push(
      owners.length === 1
        ? `${listNames(owners)} owns their project. They were removed from this course's list, but still own that project and can use it.`
        : `These students own their projects: ${listNames(owners)}. They were removed from this course's list, but still own those projects and can use them.`,
    );
  }
  if (sharedOwners.length > 0) {
    notice.push(
      `${listNames(sharedOwners)} ${sharedOwners.length === 1 ? "owns" : "own"} this course's shared project. They can't be removed from it, and can still use it.`,
    );
  }
  if (otherCourse.length > 0) {
    notice.push(
      otherCourse.length === 1
        ? `The project of ${listNames(otherCourse)} belongs to another course. They were removed from this course's list. Nothing was changed in that project.`
        : `The projects of these students belong to another course: ${listNames(otherCourse)}. They were removed from this course's list. Nothing was changed in those projects.`,
    );
    if (removals.some(({ shared }) => shared === "removed")) {
      const removed =
        "students who were removed from this course's list were also removed from its shared project, if they had access to it.";
      notice.push(
        sharedOwners.length > 0
          ? `Apart from those who own it, the ${removed}`
          : someFailed // and may still be in it
            ? `The ${removed}`
            : "Students with access to this course's shared project were removed from it.",
      );
    }
  }
  if (removals.some(({ shared }) => shared === "other-course")) {
    notice.push(
      "The shared project belongs to another course. Nobody was removed from it.",
    );
  }
  return notice.length > 0 ? notice.join(" ") : undefined;
}

type NewStudent = {
  account_id?: string;
  email_address?: string;
  display_name?: string;
};

export class StudentsActions {
  private course_actions: CourseActions;
  private updateInterval?;
  private acceptedInviteAccountsRepaired = false;
  // What the error about them says, by student_id.
  private removalFailures = new Map<string, RemovalFailure>();

  constructor(course_actions: CourseActions) {
    this.course_actions = course_actions;
    this.push_missing_handouts_and_assignments = reuseInFlight(
      this.push_missing_handouts_and_assignments.bind(this),
    );
    setTimeout(this.updateStudentStatus, 5000);
    this.updateInterval = setInterval(
      this.updateStudentStatus,
      STUDENT_STATUS_UPDATE_MS,
    );
  }

  private get_store(): CourseStore {
    const store = this.course_actions.get_store();
    if (store == null) throw Error("no store");
    return store;
  }

  // The course was closed, and maybe opened again: that has another document,
  // while course_actions.is_closed and get_store find the new store by name.
  private isDocumentClosed = (): boolean =>
    this.course_actions.syncdb?.get_state() === "closed";

  public async add_students(students: NewStudent[]): Promise<void> {
    await this.course_actions.syncdb.wait_until_ready();
    await this.assertStudentsAreNotCourseManagers(students);

    // students = array of objects that may have an account_id or email_address field set
    // New student_id's will be constructed randomly for each student
    const student_ids: string[] = [];
    for (const x of students) {
      if (x.account_id == null && x.email_address == null) continue; // nothing to do
      const student_id = uuid();
      student_ids.push(student_id);
      const y = x as SyncDBRecordStudent;
      y.table = "students";
      y.student_id = student_id;
      this.course_actions.set(y, false);
    }
    this.course_actions.commit();
    const f: (student_id: string) => Promise<void> = async (student_id) => {
      let store = this.get_store();
      await callback2(store.wait, {
        until: (store: CourseStore) => store.get_student(student_id),
        timeout: 60,
      });
      await this.course_actions.student_projects.create_student_project(
        student_id,
      );
      store = this.get_store();
      await callback2(store.wait, {
        until: (store: CourseStore) =>
          store.getIn(["students", student_id, "project_id"]),
        timeout: 60,
      });
    };

    const id = this.course_actions.set_activity({
      desc: `Creating ${students.length} student projects (do not close the course until done)`,
    });

    try {
      await map(student_ids, this.get_store().get_copy_parallel(), f);
    } catch (err) {
      if (this.course_actions.is_closed()) return;
      this.course_actions.set_error(
        `error creating student projects -- ${err}`,
      );
    } finally {
      if (this.course_actions.is_closed()) return;
      this.course_actions.set_activity({ id });
      // after adding students, always run configure all projects,
      // to ensure everything is set properly
      await this.course_actions.student_projects.configure_all_projects();
    }
  }

  private assertStudentsAreNotCourseManagers = async (
    students: NewStudent[],
  ): Promise<void> => {
    const store = this.get_store();
    const courseProjectId = store.get("course_project_id");
    const projectUsers = this.course_actions.redux
      .getStore("projects")
      ?.get_users(courseProjectId);
    if (projectUsers == null) {
      throw new Error(
        "Course collaborators are still loading. Wait a moment and try again.",
      );
    }
    const managerAccountIds = new Set<string>();
    projectUsers.forEach((info, accountId) => {
      const group = info?.get?.("group") ?? info?.group;
      if (group === "owner" || group === "collaborator") {
        managerAccountIds.add(accountId);
      }
    });

    const currentAccountId = webapp_client.account_id;
    const currentEmail = lower_email_address(
      this.course_actions.redux.getStore("account")?.get_email_address?.() ??
        "",
    );
    for (const student of students) {
      if (student.account_id && managerAccountIds.has(student.account_id)) {
        throw courseManagerStudentError({
          currentEmail,
          isCurrentManager: student.account_id === currentAccountId,
        });
      }
      const email = lower_email_address(student.email_address ?? "");
      if (
        email &&
        currentEmail &&
        email === currentEmail &&
        currentAccountId &&
        managerAccountIds.has(currentAccountId)
      ) {
        throw courseManagerStudentError({
          currentEmail,
          isCurrentManager: true,
        });
      }
    }

    const emails = [
      ...new Set(
        students
          .map(({ email_address }) => lower_email_address(email_address ?? ""))
          .filter(Boolean),
      ),
    ];
    for (let i = 0; i < emails.length; i += MANAGER_EMAIL_CHECK_BATCH_SIZE) {
      const batch = emails.slice(i, i + MANAGER_EMAIL_CHECK_BATCH_SIZE);
      const matches = await webapp_client.users_client.user_search({
        query: batch.join(","),
        limit: batch.length,
        only_email: true,
      });
      const manager = matches.find(({ account_id }) =>
        managerAccountIds.has(account_id),
      );
      if (manager) {
        throw courseManagerStudentError({
          currentEmail,
          isCurrentManager: manager.account_id === currentAccountId,
        });
      }
    }
  };

  public async delete_student(
    student_id: string,
    noTrash = false,
  ): Promise<void> {
    const store = this.get_store();
    const student = store.get_student(student_id);
    if (student == null) {
      return;
    }
    // We always remove any deleted student from all student projects and the
    // shared project when they are deleted, since this best aligns with
    // user expectations.  We do this, even if "allow collaborators" is enabled.
    // Take the name now: the page can be closed before this is done.
    const name = store.get_student_name(student_id);
    let removal: StudentRemoval;
    try {
      removal =
        await this.course_actions.student_projects.removeFromAllStudentProjects(
          student,
        );
    } catch (err) {
      const failure = {
        name,
        error: errorText(err),
        deleted: !!student.get("deleted"),
      };
      if (this.isDocumentClosed()) return;
      this.showRemovalFailures(store, [], [[student_id, failure]]);
      return;
    }
    // Nothing can be taken off its list then, so don't say that it was.
    if (this.isDocumentClosed()) return;
    this.doDeleteStudent(student, noTrash);
    this.showRemovalFailures(store, [student_id], []);
    this.showRemovalNotice([{ ...removal, name }]);
  }

  // One error for all students who couldn't be removed.  It loses those who are
  // removed later, here or elsewhere, and goes when nobody is left.  Once the
  // instructor has closed it, the failures in it don't come back.
  private showRemovalFailures = (
    store: CourseStore,
    removed: string[],
    failed: [string, RemovalFailure][],
  ): void => {
    const failures = this.removalFailures;
    if (!this.course_actions.is_error_shown("remove-students")) {
      failures.clear();
    }
    for (const [student_id, { deleted }] of [...failures]) {
      // What the error says is only true while this is as it was.
      const student = store.get_student(student_id);
      if (student == null || !!student.get("deleted") !== deleted) {
        failures.delete(student_id);
      }
    }
    for (const student_id of removed) {
      failures.delete(student_id);
    }
    for (const [student_id, failure] of failed) {
      failures.set(student_id, failure);
    }
    const n = failures.size;
    const listed = [...failures.values()]
      .map(({ name, error }) => `${name}: ${error}`)
      .join("; ");
    this.course_actions.replace_error(
      "remove-students",
      n === 0
        ? ""
        : `Error deleting ${n} student${n === 1 ? "" : "s"} - ${listed}`,
    );
  };

  // Stays until it is closed.
  private showRemovalNotice = (
    removals: NamedRemoval[],
    someFailed = false,
  ): void => {
    const message = removalNotice(removals, someFailed);
    if (message) {
      // repeat: the next student's notice can have the same text
      alert_message({ type: "info", message, block: true, repeat: true });
    }
  };

  undelete_student = async (student_id: string): Promise<void> => {
    this.course_actions.set({
      deleted: false,
      last_email_invite: undefined,
      student_id,
      table: "students",
    });
    // configure, since they may get added back to shared project, etc.
    await delay(1); // so store is updated, since it is used by configure
    await this.course_actions.student_projects.configure_all_projects();
  };

  deleteAllStudents = async (noTrash = false): Promise<void> => {
    const store = this.get_store();
    const students = store.get_students().valueSeq().toArray();
    // Take the names now: the page can be closed before this is done.
    const names = new Map<string, string>(
      students.map((student) => {
        const student_id = student.get("student_id");
        return [student_id, store.get_student_name(student_id)];
      }),
    );
    const failures: [string, RemovalFailure][] = [];
    const removals: NamedRemoval[] = [];
    const deleted: string[] = [];
    await map(
      students,
      store.get_copy_parallel(),
      async (student: StudentRecord) => {
        const student_id = student.get("student_id");
        const name = names.get(student_id)!;
        try {
          const removal =
            await this.course_actions.student_projects.removeFromAllStudentProjects(
              student,
            );
          this.doDeleteStudent(student, noTrash, false);
          deleted.push(student_id);
          // Somebody who was removed from the list before is no news.
          if (noTrash || !student.get("deleted")) {
            removals.push({ ...removal, name });
          }
        } catch (err) {
          failures.push([
            student_id,
            { name, error: errorText(err), deleted: !!student.get("deleted") },
          ]);
        }
      },
    );
    // As in delete_student.
    if (this.isDocumentClosed()) return;
    if (deleted.length > 0) {
      this.course_actions.commit();
    }
    this.showRemovalFailures(store, deleted, failures);
    if (deleted.length > 0) {
      this.showRemovalNotice(removals, failures.length > 0);
      await delay(1); // so store is updated, since it is used by configure
      if (this.isDocumentClosed()) return;
      await this.course_actions.student_projects.configure_all_projects();
    }
  };

  private doDeleteStudent = (
    student: StudentRecord,
    noTrash = false,
    commit = true,
  ): void => {
    const project_id = student.get("project_id");
    if (project_id != null) {
      // no-op for legacy project licenses (removed)
    }
    if (noTrash) {
      this.course_actions.delete(
        {
          student_id: student.get("student_id"),
          table: "students",
        },
        commit,
      );
    } else {
      this.course_actions.set(
        {
          deleted: true,
          last_email_invite: undefined,
          student_id: student.get("student_id"),
          table: "students",
        },
        commit,
      );
    }
  };

  // Some students might *only* have been added using their email address, but they
  // subsequently signed up for an CoCalc account.  We check for any of these and if
  // we find any, we add in the account_id information about that student.
  lookupNonregisteredStudents = async (): Promise<void> => {
    const store = this.get_store();
    const v: { [email: string]: string } = {};
    const s: string[] = [];
    store.get_students().map((student: StudentRecord, student_id: string) => {
      if (!student.get("account_id") && !student.get("deleted")) {
        const email = student.get("email_address");
        if (email) {
          v[email] = student_id;
          s.push(email);
        }
      }
    });
    if (s.length == 0) {
      return;
    }
    try {
      const result = await webapp_client.users_client.user_search({
        query: s.join(","),
        limit: s.length,
        only_email: true,
      });
      for (const x of result) {
        if (x.email_address == null) {
          continue;
        }
        this.course_actions.set({
          student_id: v[x.email_address],
          account_id: x.account_id,
          table: "students",
        });
      }
    } catch (err) {
      // Non-fatal, will try again next time lookupNonregisteredStudents gets called.
      console.warn(`lookupNonregisteredStudents: search error -- ${err}`);
    }
  };

  repairAcceptedInviteAccounts = async (): Promise<void> => {
    if (this.acceptedInviteAccountsRepaired) {
      return;
    }
    this.acceptedInviteAccountsRepaired = true;
    const store = this.get_store();
    const course_project_id = store.get("course_project_id");
    if (!course_project_id) {
      return;
    }
    const students: { student_id: string; student_project_id: string }[] = [];
    store.get_students().map((student: StudentRecord, student_id: string) => {
      if (student.get("account_id") || student.get("deleted")) {
        return;
      }
      const student_project_id = student.get("project_id");
      if (student_project_id) {
        students.push({ student_id, student_project_id });
      }
    });
    if (students.length === 0) {
      return;
    }
    try {
      const rows =
        await webapp_client.project_collaborators.repair_accepted_course_student_invite_accounts(
          {
            course_project_id,
            students,
          },
        );
      for (const row of rows) {
        const student = store.get_student(row.student_id);
        if (student == null || student.get("account_id")) {
          continue;
        }
        this.course_actions.set(
          {
            student_id: row.student_id,
            account_id: row.accepted_account_id,
            deleted_account: false,
            table: "students",
          },
          false,
        );
      }
      if (rows.length > 0) {
        this.course_actions.commit();
      }
    } catch (err) {
      // Non-fatal; expanded student rows still repair individually.
      console.warn(`repairAcceptedInviteAccounts: error -- ${err}`);
    }
  };

  private repairLegacyStudentDisplayNames = (): void => {
    const store = this.get_store();
    let changed = false;
    store.get_students().map((student: StudentRecord) => {
      const student_id = student.get("student_id");
      if (!student_id) {
        return;
      }
      const display_name = displayNameFromAccount({
        display_name: student.get("display_name"),
        first_name: student.get("first_name"),
        last_name: student.get("last_name"),
      });
      const hasLegacyName =
        student.get("first_name") != null || student.get("last_name") != null;
      const needsDisplayName =
        !!display_name && student.get("display_name") !== display_name;
      if (!hasLegacyName && !needsDisplayName) {
        return;
      }
      this.course_actions.set(
        {
          table: "students",
          student_id,
          display_name: display_name || undefined,
          first_name: undefined,
          last_name: undefined,
        },
        false,
      );
      changed = true;
    });
    if (changed) {
      this.course_actions.commit();
    }
  };

  // For every student with a known account_id, verify that their
  // account still exists, and if not, mark it as deleted.  This is rare, but happens
  // despite all attempts otherwise: https://github.com/sagemathinc/cocalc/issues/3243
  updateDeletedAccounts = async () => {
    if (this.course_actions.is_closed()) return;
    const store = this.get_store();
    const account_ids: string[] = [];
    const student_ids: { [account_id: string]: string } = {};
    store.get_students().map((student: StudentRecord) => {
      const account_id = student.get("account_id");
      if (account_id && !student.get("deleted_account")) {
        account_ids.push(account_id);
        student_ids[account_id] = student.get("student_id");
      }
    });
    if (account_ids.length == 0) {
      return;
    }
    // note: there is no notion of undeleting an account in cocalc
    const users = await webapp_client.users_client.getNames(account_ids);
    if (this.course_actions.is_closed()) return;
    for (const account_id of account_ids) {
      if (users[account_id] == null) {
        this.course_actions.set({
          student_id: student_ids[account_id],
          account_id,
          table: "students",
          deleted_account: true,
        });
      }
    }
  };

  updateStudentStatus = async () => {
    if (this.course_actions.is_closed()) {
      clearInterval(this.updateInterval);
      delete this.updateInterval;
      return;
    }
    const state = this.course_actions.syncdb?.get_state();
    if (state == "init") {
      return;
    }
    if (state != "ready") {
      clearInterval(this.updateInterval);
      delete this.updateInterval;
      return;
    }
    this.repairLegacyStudentDisplayNames();
    await this.repairAcceptedInviteAccounts();
    if (this.course_actions.is_closed()) return;
    await this.lookupNonregisteredStudents();
    if (this.course_actions.is_closed()) return;
    await this.updateDeletedAccounts();
  };

  // columns: first_name, last_name, email, last_active, hosting
  // Toggles ascending/decending order
  set_active_student_sort = (column_name: string): void => {
    let is_descending: boolean;
    const store = this.get_store();
    const current_column = store.getIn(["active_student_sort", "column_name"]);
    if (current_column === column_name) {
      is_descending = !store.getIn(["active_student_sort", "is_descending"]);
    } else {
      is_descending = false;
    }
    this.course_actions.setState({
      active_student_sort: { column_name, is_descending },
    });
  };

  set_internal_student_info = async (
    student_id: string,
    info: { display_name: string; email_address?: string },
  ): Promise<void> => {
    const { student } = this.course_actions.resolve({ student_id });
    if (student == null) return;

    info = defaults(info, {
      display_name: required,
      email_address: student.get("email_address"),
    });
    const display_name = normalizeDisplayName(info.display_name);

    this.course_actions.set({
      display_name: display_name || undefined,
      first_name: undefined,
      last_name: undefined,
      email_address: info.email_address,
      student_id,
      table: "students",
    });

    // since they may get removed from shared project, etc.
    await this.course_actions.student_projects.configure_all_projects();
  };

  set_student_note = (student_id: string, note: string): void => {
    this.course_actions.set({
      note,
      table: "students",
      student_id,
    });
  };

  /*
  Function to "catch up a student" by pushing out all (non-deleted) handouts and assignments to
  this student that have been pushed to at least one student so far.
  */
  push_missing_handouts_and_assignments = async (
    student_id: string,
  ): Promise<void> => {
    const { student, store } = this.course_actions.resolve({ student_id });
    if (student == null) {
      throw Error("no such student");
    }
    const name = store.get_student_name(student_id);
    const id = this.course_actions.set_activity({
      desc: `Catching up ${name}...`,
    });
    try {
      for (const assignment_id of store.get_assigned_assignment_ids()) {
        if (
          !store.student_assignment_info(student_id, assignment_id)
            .last_assignment
        ) {
          await this.course_actions.assignments.copy_assignment(
            "assigned",
            assignment_id,
            student_id,
          );
          if (this.course_actions.is_closed()) return;
        }
      }
      for (const handout_id of store.get_assigned_handout_ids()) {
        if (store.student_handout_info(student_id, handout_id).status == null) {
          await this.course_actions.handouts.copy_handout_to_student(
            handout_id,
            student_id,
            true,
          );
          if (this.course_actions.is_closed()) return;
        }
      }
    } finally {
      this.course_actions.set_activity({ id });
    }
  };

  setAssignmentFilter = (student_id: string, filter: string) => {
    const store = this.get_store();
    if (!store) return;
    let assignmentFilter = store.get("assignmentFilter");
    if (assignmentFilter == null) {
      if (filter) {
        assignmentFilter = iMap({ [student_id]: filter });
        this.course_actions.setState({
          assignmentFilter,
        });
      }
      return;
    }
    assignmentFilter = assignmentFilter.set(student_id, filter);
    this.course_actions.setState({ assignmentFilter });
  };
}

function courseManagerStudentError({
  currentEmail,
  isCurrentManager,
}: {
  currentEmail: string;
  isCurrentManager: boolean;
}): Error {
  if (isCurrentManager && currentEmail) {
    const [local, domain] = currentEmail.split("@");
    const example = local && domain ? `${local}+1@${domain}` : undefined;
    return new Error(
      `You cannot add your course-manager account as a student. To test the student experience, create a separate CoCalc account${
        example ? `, for example ${example}` : ""
      }.`,
    );
  }
  return new Error(
    "This account is already a course manager and cannot also be a student. Use a separate student account.",
  );
}
