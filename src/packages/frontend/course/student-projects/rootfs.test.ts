/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { Map as iMap } from "immutable";
import { redux } from "@cocalc/frontend/app-framework";
import { setProjectRootfsImage } from "@cocalc/frontend/rootfs/manifest";
import { StudentProjectsActions } from "./actions";

jest.mock("@cocalc/frontend/rootfs/manifest", () => ({
  setProjectRootfsImage: jest.fn(async () => []),
}));

describe("StudentProjectsActions.set_all_student_project_rootfs", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(setProjectRootfsImage).mockClear();
  });

  it("updates and restarts student projects and the shared project", async () => {
    const restartProject = jest.fn(async () => undefined);
    jest.spyOn(redux, "getActions").mockReturnValue({
      restart_project: restartProject,
    } as any);
    jest.spyOn(redux, "getStore").mockReturnValue({
      get_state: () => "running",
    } as any);
    const store = {
      get_student_project_rootfs: () => ({
        image: "cocalc.local/rootfs/course-image",
        image_id: "course-image-id",
      }),
      get_student_project_ids: () => ["student-project-id"],
      get_shared_project_id: () => "shared-project-id",
    };
    const courseActions = {
      get_store: () => store,
      is_closed: () => false,
      set_activity: jest.fn(() => "activity-id"),
      set_error: jest.fn(),
    };
    const actions = new StudentProjectsActions(courseActions as any);
    jest
      .spyOn(actions, "set_all_student_project_course_info")
      .mockResolvedValue();

    await actions.set_all_student_project_rootfs();

    expect(jest.mocked(setProjectRootfsImage).mock.calls).toEqual([
      [
        {
          project_id: "student-project-id",
          image: "cocalc.local/rootfs/course-image",
          image_id: "course-image-id",
        },
      ],
      [
        {
          project_id: "shared-project-id",
          image: "cocalc.local/rootfs/course-image",
          image_id: "course-image-id",
        },
      ],
    ]);
    expect(restartProject.mock.calls).toEqual([
      ["student-project-id"],
      ["shared-project-id"],
    ]);
  });

  it("changes the other projects when some fail, then names the failed ones", async () => {
    const restartProject = jest.fn(async () => undefined);
    jest.spyOn(redux, "getActions").mockReturnValue({
      restart_project: restartProject,
    } as any);
    jest.spyOn(redux, "getStore").mockReturnValue({
      get_state: () => "running",
    } as any);
    jest
      .mocked(setProjectRootfsImage)
      .mockImplementation(async ({ project_id }) => {
        if (project_id.startsWith("missing")) {
          throw Error("user must be a collaborator on project");
        }
        return [];
      });
    const students = iMap({
      s1: iMap({ student_id: "s1", project_id: "missing-1" }),
      s2: iMap({ student_id: "s2", project_id: "p2" }),
      s3: iMap({ student_id: "s3", project_id: "missing-3" }),
    });
    const courseActions = {
      get_store: () => ({
        get_student_project_rootfs: () => ({ image: "image" }),
        get_student_project_ids: () => ["missing-1", "p2", "missing-3"],
        get_shared_project_id: () => "shared",
        get_students: () => students,
        get_student_name: (id: string) => `Name of ${id}`,
      }),
      is_closed: () => false,
      set_activity: jest.fn(() => "activity-id"),
      set_error: jest.fn(),
    };
    const actions = new StudentProjectsActions(courseActions as any);
    const courseInfo = jest
      .spyOn(actions, "set_all_student_project_course_info")
      .mockResolvedValue();

    await expect(actions.set_all_student_project_rootfs()).rejects.toThrow(
      "2 of 4 projects failed",
    );

    expect(setProjectRootfsImage).toHaveBeenCalledTimes(4);
    expect(restartProject.mock.calls).toEqual([["p2"], ["shared"]]);
    expect(courseInfo).toHaveBeenCalledWith({
      skip_project_ids: new Set(["missing-1", "missing-3"]),
    });
    const error = courseActions.set_error.mock.calls[0][0];
    expect(error).toContain("Name of s1: Error: user must be a collaborator");
    expect(error).toContain("Name of s3");
    expect(error).not.toContain("Name of s2");
  });
});
