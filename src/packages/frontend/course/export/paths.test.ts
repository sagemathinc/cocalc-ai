/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { courseExportDir } from "./paths";

describe("courseExportDir", () => {
  it("uses a course file's path relative to the home directory", () => {
    expect(courseExportDir("my-course.course", "grades")).toBe(
      "course-exports/my_course/grades",
    );
    expect(courseExportDir("a/b c.course", "edit-history/x")).toBe(
      "course-exports/a/b_c/edit-history/x",
    );
  });

  it("makes an absolute course file in the home directory relative", () => {
    expect(courseExportDir("/home/user/a.course", "edit-history/x")).toBe(
      "course-exports/a/edit-history/x",
    );
    expect(courseExportDir("/home/user/sub/a.course", "grades")).toBe(
      "course-exports/sub/a/grades",
    );
  });

  it("never makes a path that starts again at the root", () => {
    expect(courseExportDir("/tmp/a.course", "grades")).toBe(
      "course-exports/tmp/a/grades",
    );
  });
});
