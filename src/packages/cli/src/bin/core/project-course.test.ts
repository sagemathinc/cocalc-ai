import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { emitError } from "./cli-output";

import {
  applyCourseRootfsToManagedProjects,
  buildCourseReconfigureRequest,
  courseSettingsHash,
  courseRootfsProjectIds,
  openCourseSyncDB,
  readCourseRows,
  reconfigureCourseProjects,
  setCourseRootfs,
  summarizeCourseRows,
  type CourseSyncDB,
} from "./project-course";

test("course open reports persistence permission denial before opening SyncDB", async (t) => {
  const output: string[] = [];
  t.mock.method(console, "error", (text: string) => output.push(text));
  for (const code of [403, "403"]) {
    const denial = Object.assign(new Error("permission denied publishing"), {
      code,
    });
    let opens = 0;
    let requests = 0;
    await assert.rejects(
      openCourseSyncDB({
        client: {
          request: async (subject, data) => {
            requests++;
            assert.equal(subject, "persist.project-course-project.id");
            assert.equal(data, null);
            throw denial;
          },
          sync: {
            db: () => {
              opens++;
            },
          },
        },
        project_id: "course-project",
        path: "math.course",
      }),
      (err: any) => {
        assert.equal(err.code, code);
        assert.equal(err.cause, denial);
        assert.match(err.message, /Permission denied \(403\)/);
        assert.match(err.message, /collaborator access/);
        assert.match(err.message, /No course changes or provisioning job/);
        assert.match(err.message, /math\.course.*course-project/);
        emitError(
          { globals: { json: true } },
          "project course reconfigure",
          err,
          (url) => url,
        );
        const json = JSON.parse(output.pop()!);
        assert.equal(json.ok, false);
        assert.equal(json.error.code, "403");
        assert.match(json.error.message, /Permission denied/);
        emitError({}, "project course reconfigure", err, (url) => url);
        assert.match(output.pop()!, /^ERROR:.*Permission denied \(403\)/);
        return true;
      },
    );
    assert.equal(opens, 0);
    assert.equal(requests, 1);
  }
});

test("course open preserves non-retryable discovery errors", async () => {
  const error = Object.assign(new Error("invalid discovery request"), {
    code: 400,
  });
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async () => {
          throw error;
        },
      },
      project_id: "course-project",
      path: "math.course",
    }),
    (err: any) => {
      assert.equal(err.code, 400);
      assert.equal(err.cause, error);
      assert.match(err.message, /invalid discovery request/);
      assert.doesNotMatch(err.message, /Permission denied/);
      return true;
    },
  );
});

test("course open retries transient discovery failures before opening SyncDB", async () => {
  for (const code of [503, "503", 408, "408"]) {
    const syncdb = fakeCourse([]).syncdb;
    let requests = 0;
    let opens = 0;
    const result = await openCourseSyncDB({
      client: {
        request: async () => {
          requests++;
          if (requests === 1) {
            throw Object.assign(new Error("persistence restarting"), { code });
          }
          return { data: "persist-server" };
        },
        sync: {
          db: () => {
            opens++;
            return syncdb;
          },
        },
      },
      project_id: "course-project",
      path: "math.course",
      timeout_ms: 2_000,
    });
    assert.equal(result.syncdb, syncdb);
    assert.equal(requests, 2);
    assert.equal(opens, 1);
  }
});

test("course open does not retry a permission denial after transient discovery failure", async () => {
  let requests = 0;
  const denial = Object.assign(new Error("permission denied"), { code: 403 });
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async () => {
          requests++;
          if (requests === 1)
            throw Object.assign(new Error("no subscribers"), { code: 503 });
          throw denial;
        },
        sync: {
          db: () => assert.fail("must not open an unauthorized document"),
        },
      },
      project_id: "course-project",
      path: "math.course",
    }),
    (err: any) => {
      assert.equal(err.code, 403);
      assert.equal(err.cause, denial);
      return true;
    },
  );
  assert.equal(requests, 2);
});

test("course open stops discovery retries at the shared deadline", async () => {
  let requests = 0;
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async () => {
          requests++;
          throw Object.assign(new Error("no subscribers"), { code: 503 });
        },
        sync: {
          db: () => assert.fail("must not open after discovery timeout"),
        },
      },
      project_id: "course-project",
      path: "math.course",
      timeout_ms: 30,
    }),
    (err: any) => {
      assert.equal(err.code, 408);
      assert.match(err.message, /checking project document access/);
      assert.doesNotMatch(err.message, /Permission denied/);
      return true;
    },
  );
  assert.equal(requests, 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests, 1);
});

test("course open bounds discovery and never opens a document after timeout", async () => {
  let resolveDiscovery!: (value: unknown) => void;
  let opens = 0;
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: (_subject, _data, options) => {
          assert.equal(options.timeout, 10);
          return new Promise((resolve) => {
            resolveDiscovery = resolve;
          });
        },
        sync: {
          db: () => {
            opens++;
          },
        },
      },
      project_id: "course-project",
      path: "math.course",
      timeout_ms: 10,
    }),
    (err: any) => {
      assert.equal(err.code, 408);
      assert.match(err.message, /checking project document access/);
      return true;
    },
  );
  resolveDiscovery({ data: "persist-server" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opens, 0);
});

test("discovery retries share the document readiness deadline", async () => {
  const syncdb = fakeCourse([]).syncdb;
  syncdb.wait_until_ready = () => new Promise(() => {});
  let closes = 0;
  syncdb.close = async () => {
    closes++;
  };
  const budgets: number[] = [];
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async (_subject, _data, options) => {
          budgets.push(options.timeout);
          if (budgets.length === 1)
            throw Object.assign(new Error("no subscribers"), { code: 503 });
          return { data: "persist-server" };
        },
        sync: { db: () => syncdb },
      },
      project_id: "course-project",
      path: "math.course",
      timeout_ms: 1_000,
    }),
    (err: any) => {
      assert.equal(err.code, 408);
      assert.match(
        err.message,
        /Timed out after 1000ms while opening the course document/,
      );
      return true;
    },
  );
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] < budgets[0]);
  assert.equal(closes, 1);
});

test("course open bounds readiness even if cleanup never settles", async () => {
  const syncdb = Object.assign(new EventEmitter(), fakeCourse([]).syncdb);
  syncdb.wait_until_ready = () => new Promise(() => {});
  let closes = 0;
  syncdb.close = () => {
    closes++;
    return new Promise(() => {});
  };
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async () => ({ data: "persist-server" }),
        sync: { db: () => syncdb },
      },
      project_id: "course-project",
      path: "math.course",
      timeout_ms: 10,
    }),
    (err: any) => {
      assert.equal(err.code, 408);
      assert.match(err.message, /opening the course document/);
      return true;
    },
  );
  assert.equal(closes, 1);
  assert.equal(syncdb.listenerCount("error"), 0);
});

test("course open preserves emitted errors despite cleanup errors", async () => {
  const syncdb = Object.assign(new EventEmitter(), fakeCourse([]).syncdb);
  const denial = Object.assign(new Error("access revoked"), { code: 403 });
  syncdb.wait_until_ready = () => {
    queueMicrotask(() => syncdb.emit("error", denial));
    return new Promise(() => {});
  };
  syncdb.close = () => {
    throw new Error("cleanup failed");
  };
  await assert.rejects(
    openCourseSyncDB({
      client: {
        request: async () => ({ data: "persist-server" }),
        sync: { db: () => syncdb },
      },
      project_id: "course-project",
      path: "math.course",
    }),
    (err: any) => {
      assert.equal(err.cause, denial);
      assert.equal(err.code, 403);
      return true;
    },
  );
  assert.equal(syncdb.listenerCount("error"), 0);
});

test("course open returns an authorized ready document without saving or closing it", async () => {
  const course = fakeCourse([]);
  const syncdb = Object.assign(new EventEmitter(), course.syncdb);
  let closes = 0;
  syncdb.close = async () => {
    closes++;
  };
  const result = await openCourseSyncDB({
    client: {
      request: async () => ({ data: "persist-server" }),
      sync: { db: () => syncdb },
    },
    project_id: "course-project",
    path: "math.course",
  });
  assert.equal(result.syncdb, syncdb);
  assert.equal(result.path, "math.course");
  assert.equal(syncdb.listenerCount("error"), 0);
  assert.equal(closes, 0);
  assert.equal(course.saves, 0);
  assert.equal(course.diskSaves, 0);
});

function fakeCourse(rows: Record<string, any>[]) {
  const state = rows.map((row) => ({ ...row }));
  const commits: any[] = [];
  let saves = 0;
  let diskSaves = 0;
  const syncdb: CourseSyncDB = {
    wait_until_ready: async () => undefined,
    get: () => ({ toJS: () => state.map((row) => ({ ...row })) }),
    get_one: (where) => {
      const row = state.find((candidate) =>
        Object.entries(where).every(([key, value]) => candidate[key] === value),
      );
      return row ? { toJS: () => ({ ...row }) } : undefined;
    },
    set: (patch) => {
      const primaryKeys = [
        "table",
        "handout_id",
        "student_id",
        "assignment_id",
      ];
      const existing = state.find((candidate) =>
        primaryKeys.every(
          (key) =>
            candidate[key] === patch[key] ||
            (candidate[key] == null && patch[key] == null),
        ),
      );
      if (existing) Object.assign(existing, patch);
      else state.push({ ...patch });
    },
    commit: (opts) => {
      commits.push(opts);
      return true;
    },
    save: async () => {
      saves += 1;
    },
    save_to_disk: async () => {
      diskSaves += 1;
    },
    close: async () => undefined,
  };
  return {
    syncdb,
    rows: state,
    commits,
    get saves() {
      return saves;
    },
    get diskSaves() {
      return diskSaves;
    },
  };
}

test("course settings hashes and summaries are deterministic", () => {
  const first = courseSettingsHash({
    table: "settings",
    b: 2,
    a: { y: 2, x: 1 },
  });
  const second = courseSettingsHash({
    a: { x: 1, y: 2 },
    b: 2,
    table: "settings",
  });
  assert.equal(first, second);

  const summary = summarizeCourseRows({
    project_id: "course-project",
    path: "Fall/math.course",
    rows: [
      {
        table: "settings",
        student_project_rootfs_image: "rootfs/image",
        student_project_rootfs_image_id: "image-id",
        shared_project_id: "shared-project",
      },
      {
        table: "students",
        student_id: "student-1",
        project_id: "student-project",
      },
      { table: "students", student_id: "student-2", deleted: true },
    ],
  });
  assert.deepEqual(summary.rootfs, {
    image: "rootfs/image",
    image_id: "image-id",
  });
  assert.deepEqual(summary.students, {
    total: 2,
    active: 1,
    deleted: 1,
    with_project: 1,
  });
  assert.deepEqual(summary.managed_project_ids, [
    "shared-project",
    "student-project",
  ]);
});

test("course RootFS projects exclude deleted, instructor, and nbgrader projects", () => {
  assert.deepEqual(
    courseRootfsProjectIds({
      course_project_id: "course-project",
      rows: [
        {
          table: "settings",
          shared_project_id: "shared-project",
          nbgrader_grade_project: "nbgrader-project",
        },
        {
          table: "students",
          student_id: "student-1",
          project_id: "student-project",
        },
        {
          table: "students",
          student_id: "student-2",
          project_id: "deleted-project",
          deleted: true,
        },
        {
          table: "students",
          student_id: "student-3",
          project_id: "shared-project",
        },
        {
          table: "students",
          student_id: "student-4",
          project_id: "course-project",
        },
      ],
    }),
    ["shared-project", "student-project"],
  );
});

test("applying a course RootFS mutates every managed project and restarts active ones", async () => {
  const calls: any[] = [];
  const result = await applyCourseRootfsToManagedProjects({
    hub: {
      system: {
        setProjectRootfsImage: async (opts) => {
          calls.push(["set-rootfs", opts]);
          return [{ state_role: "current", runtime_image: opts.image }];
        },
      },
      projects: {
        getProjectState: async ({ project_id }) => {
          calls.push(["state", project_id]);
          return {
            state: project_id === "student-project" ? "running" : "stopped",
          };
        },
        restart: async (opts) => {
          assert.match(
            opts.restart_request_id,
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
          );
          calls.push(["restart", opts]);
          return { op_id: `restart-${opts.project_id}` };
        },
      },
    } as any,
    course_project_id: "course-project",
    rows: [
      {
        table: "settings",
        student_project_rootfs_image: "rootfs/image",
        student_project_rootfs_image_id: "image-id",
        shared_project_id: "shared-project",
      },
      {
        table: "students",
        student_id: "student-1",
        project_id: "student-project",
      },
    ],
  });

  const restartRequestId = calls[4]?.[1]?.restart_request_id;
  assert.match(
    restartRequestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(calls, [
    ["state", "shared-project"],
    ["state", "student-project"],
    [
      "set-rootfs",
      {
        project_id: "shared-project",
        image: "rootfs/image",
        image_id: "image-id",
      },
    ],
    [
      "set-rootfs",
      {
        project_id: "student-project",
        image: "rootfs/image",
        image_id: "image-id",
      },
    ],
    [
      "restart",
      {
        project_id: "student-project",
        restart_request_id: restartRequestId,
        wait: true,
      },
    ],
  ]);
  assert.equal(result.project_count, 2);
  assert.equal(result.restarted_count, 1);
});

test("applying a course RootFS preflights every project before mutating", async () => {
  const calls: any[] = [];
  await assert.rejects(
    applyCourseRootfsToManagedProjects({
      hub: {
        system: {
          setProjectRootfsImage: async (opts) => {
            calls.push(["set-rootfs", opts.project_id]);
            return [];
          },
        },
        projects: {
          getProjectState: async ({ project_id }) => {
            calls.push(["state", project_id]);
            if (project_id === "student-project") {
              throw new Error("project access denied");
            }
            return { state: "stopped" };
          },
          restart: async () => {
            throw new Error("unexpected restart");
          },
        },
      } as any,
      course_project_id: "course-project",
      rows: [
        {
          table: "settings",
          student_project_rootfs_image: "rootfs/image",
          shared_project_id: "shared-project",
        },
        {
          table: "students",
          student_id: "student-1",
          project_id: "student-project",
        },
      ],
    }),
    /project access denied/,
  );

  assert.deepEqual(calls, [
    ["state", "shared-project"],
    ["state", "student-project"],
  ]);
});

test("setCourseRootfs checks the inspected hash and records audit metadata", async () => {
  const course = fakeCourse([
    {
      table: "settings",
      title: "Math",
      student_project_rootfs_image: "old-image",
      student_project_rootfs_image_id: "old-id",
    },
  ]);
  const beforeHash = courseSettingsHash(course.rows[0]);
  const result = await setCourseRootfs({
    syncdb: course.syncdb,
    project_id: "course-project",
    path: "math.course",
    image: "new-image",
    image_id: "new-id",
    expected_settings_hash: beforeHash,
    account_id: "operator",
  });

  assert.deepEqual(result.after, { image: "new-image", image_id: "new-id" });
  assert.equal(course.saves, 1);
  assert.equal(course.diskSaves, 1);
  assert.deepEqual(course.commits[0].meta, {
    action: "cli.course.config.set-rootfs",
    project_id: "course-project",
    course_path: "math.course",
    account_id: "operator",
    previous_image: "old-image",
    previous_image_id: "old-id",
    image: "new-image",
    image_id: "new-id",
  });

  await assert.rejects(
    setCourseRootfs({
      syncdb: course.syncdb,
      project_id: "course-project",
      path: "math.course",
      image: "other-image",
      expected_settings_hash: beforeHash,
    }),
    /course settings changed/,
  );
});

test("course reconfiguration request preserves settings without sending email", async () => {
  const request = await buildCourseReconfigureRequest({
    hub: {
      projects: {
        getProjectEnv: async () => ({ TOKEN: 123 }),
      },
    } as any,
    project_id: "course-project",
    path: "courses/math.course",
    rows: [
      {
        table: "settings",
        title: "Math 101.course",
        allow_collabs: false,
        datastore: ["/data"],
        envvars: { inherit: true },
        require_invite_email_match: true,
        student_project_rootfs_image: "rootfs-image",
        student_project_rootfs_image_id: "rootfs-id",
      },
      {
        table: "students",
        student_id: "student-1",
        display_name: "Ada Lovelace",
        email_address: "ada@example.com",
      },
      {
        table: "students",
        student_id: "student-2",
        deleted: true,
      },
    ],
  });

  assert.equal(request.settings.allow_collabs, false);
  assert.deepEqual(request.settings.datastore, ["/data"]);
  assert.deepEqual(request.settings.inherited_env, { TOKEN: "123" });
  assert.equal(request.settings.require_invite_email_match, true);
  assert.equal(request.settings.student_project_rootfs_image, "rootfs-image");
  assert.deepEqual(request.students, [
    {
      student_id: "student-1",
      name: "Ada Lovelace",
      project_id: undefined,
      account_id: undefined,
      email_address: "ada@example.com",
      deleted: false,
      send_email_invite: false,
    },
  ]);
});

test("reconfigureCourseProjects waits and persists created student projects", async () => {
  const course = fakeCourse([
    { table: "settings", title: "Math", allow_collabs: true },
    {
      table: "students",
      student_id: "student-1",
      display_name: "Ada Lovelace",
    },
  ]);
  let submitted: any;
  const result = await reconfigureCourseProjects({
    hub: {
      projects: {
        getProjectEnv: async () => undefined,
        reconfigureCourseProjects: async (request) => {
          submitted = request;
          return {
            op_id: "operation-1",
            scope_type: "project",
            scope_id: "course-project",
            service: "course-reconfigure",
            stream_name: "stream",
            requested_snapshot_hash: "snapshot",
            operation_snapshot_hash: "snapshot",
          };
        },
        getCourseReconfigureOperation: async () => ({
          op_id: "operation-1",
          status: "succeeded",
          result: {
            items: [
              {
                key: "student:student-1",
                type: "student",
                student_id: "student-1",
                project_id: "student-project",
                status: "done",
                created: true,
              },
            ],
          },
          progress_summary: { total: 1, done: 1 },
          error: null,
        }),
      },
    } as any,
    syncdb: course.syncdb,
    project_id: "course-project",
    path: "math.course",
    account_id: "operator",
    timeout_ms: 10_000,
    poll_ms: 1,
  });

  assert.equal(submitted.students[0].send_email_invite, false);
  assert.equal(course.rows[1].project_id, "student-project");
  assert.equal(result.status, "succeeded");
  assert.equal(result.op_id, "operation-1");
  assert.deepEqual(course.commits.at(-1).meta, {
    action: "cli.course.reconfigure.apply-result",
    project_id: "course-project",
    course_path: "math.course",
    account_id: "operator",
    op_id: "operation-1",
  });
  assert.equal(readCourseRows(course.syncdb)[1].project_id, "student-project");
});

test("reconfigureCourseProjects persists a created project also when configuring it failed", async () => {
  const course = fakeCourse([
    { table: "settings", title: "Math", allow_collabs: true },
    { table: "students", student_id: "student-1", project_id: "old-1" },
    { table: "students", student_id: "student-2", project_id: "old-2" },
  ]);
  const failed = {
    type: "student",
    status: "failed",
    error: "some later failure",
  };
  await assert.rejects(
    reconfigureCourseProjects({
      hub: {
        projects: {
          getProjectEnv: async () => undefined,
          reconfigureCourseProjects: async () => ({
            op_id: "operation-1",
            scope_type: "project",
            scope_id: "course-project",
            service: "course-reconfigure",
            stream_name: "stream",
            requested_snapshot_hash: "snapshot",
            operation_snapshot_hash: "snapshot",
          }),
          getCourseReconfigureOperation: async () => ({
            op_id: "operation-1",
            status: "failed",
            result: {
              items: [
                {
                  ...failed,
                  key: "student:student-1",
                  student_id: "student-1",
                  project_id: "new-1",
                  created: true,
                },
                {
                  ...failed,
                  key: "student:student-2",
                  student_id: "student-2",
                  project_id: "never-created",
                },
              ],
            },
            progress_summary: { total: 2, failed: 2 },
            error: "some later failure",
          }),
        },
      } as any,
      syncdb: course.syncdb,
      project_id: "course-project",
      path: "math.course",
      account_id: "operator",
      timeout_ms: 10_000,
      poll_ms: 1,
    }),
    /some later failure/,
  );
  assert.equal(course.rows[1].project_id, "new-1");
  assert.equal(course.rows[2].project_id, "old-2");
});
