/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import assert from "node:assert/strict";
import test from "node:test";

import { copyPathOverlaps, createProjectFileOps } from "./project-file";

// A scoped credential's view of several projects: the resolver returns each
// project's filesystem as its own credential sees it (read-only grants get a
// viewer filesystem), and fails for projects the grant does not cover.
function createScopedProjects() {
  const writes: string[] = [];
  const mkdirs: string[] = [];
  const memoryFs = (project: string, files: Record<string, string>) => {
    const dirs = new Set<string>(["."]);
    for (const path of Object.keys(files)) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        dirs.add(parts.slice(0, i).join("/"));
      }
    }
    return {
      files,
      getListing: async (path: string) => {
        const prefix = path === "." ? "" : `${path}/`;
        const out: Record<string, { isDir: boolean; size: number }> = {};
        for (const name of [...Object.keys(files), ...dirs]) {
          if (!name.startsWith(prefix) || name === path) continue;
          const rest = name.slice(prefix.length);
          if (!rest || rest.includes("/")) continue;
          out[rest] = { isDir: dirs.has(name), size: files[name]?.length ?? 0 };
        }
        return { files: out };
      },
      readFile: async (path: string) => {
        if (files[path] == null) throw new Error(`ENOENT: ${path}`);
        return Buffer.from(files[path]);
      },
      writeFile: async (path: string, data: Buffer) => {
        writes.push(`${project}:${path}`);
        files[path] = data.toString();
      },
      mkdir: async (path: string) => {
        mkdirs.push(`${project}:${path}`);
        dirs.add(path);
      },
    };
  };
  const projects = {
    own: { readOnly: false, fs: memoryFs("own", { "own.txt": "mine" }) },
    full: {
      readOnly: false,
      fs: memoryFs("full", { "src/a.txt": "a", "src/sub/b.txt": "bb" }),
    },
    viewer: { readOnly: true, fs: memoryFs("viewer", { "r.txt": "read" }) },
  };
  const ops = createProjectFileOps<object>({
    resolveProjectFilesystem: async (_ctx, projectIdentifier = "own") => {
      const project = projects[projectIdentifier as keyof typeof projects];
      if (!project) {
        throw new Error(`project ${projectIdentifier} is not granted`);
      }
      return {
        project: { project_id: projectIdentifier, title: projectIdentifier },
        fs: project.fs,
        readOnly: project.readOnly,
      };
    },
    resolveProjectFromArgOrContext: async () => ({
      project_id: "own",
      title: "own",
    }),
    asUtf8: (value) => `${value ?? ""}`,
    normalizeProcessExitCode: (raw) => Number(raw) || 0,
    normalizeBoolean: (value) => value === true,
  });
  return { ops, projects, writes, mkdirs };
}

test("scoped credentials put and get in their own and full-runtime projects", async () => {
  const { ops, projects } = createScopedProjects();
  for (const projectIdentifier of [undefined, "own", "full"]) {
    await ops.projectFilePutData({
      ctx: {},
      projectIdentifier,
      dest: "new/x.txt",
      data: Buffer.from("x"),
      parents: true,
    });
    const got = await ops.projectFileGetData({
      ctx: {},
      projectIdentifier,
      src: "new/x.txt",
    });
    assert.equal(got.content_base64, Buffer.from("x").toString("base64"));
  }
  assert.equal(projects.own.fs.files["new/x.txt"], "x");
  assert.equal(projects.full.fs.files["new/x.txt"], "x");
});

test("a read-only grant allows get but not put", async () => {
  const { ops, writes } = createScopedProjects();
  const got = await ops.projectFileGetData({
    ctx: {},
    projectIdentifier: "viewer",
    src: "r.txt",
  });
  assert.equal(got.content_base64, Buffer.from("read").toString("base64"));
  await assert.rejects(
    ops.projectFilePutData({
      ctx: {},
      projectIdentifier: "viewer",
      dest: "r.txt",
      data: Buffer.from("x"),
      parents: true,
    }),
    /read-only/,
  );
  assert.deepEqual(writes, []);
});

test("an ungranted project is refused for get, put and copy", async () => {
  const { ops, writes, mkdirs } = createScopedProjects();
  await assert.rejects(
    ops.projectFileGetData({ ctx: {}, projectIdentifier: "other", src: "a" }),
    /not granted/,
  );
  await assert.rejects(
    ops.projectFilePutData({
      ctx: {},
      projectIdentifier: "other",
      dest: "a",
      data: Buffer.from("x"),
      parents: false,
    }),
    /not granted/,
  );
  await assert.rejects(
    ops.projectCopyPathData({
      ctx: {},
      srcProject: "other",
      src: "a",
      destProject: "own",
      dest: "a",
    }),
    /not granted/,
  );
  await assert.rejects(
    ops.projectCopyPathData({
      ctx: {},
      srcProject: "own",
      src: "own.txt",
      destProject: "other",
      dest: "own.txt",
    }),
    /not granted/,
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(mkdirs, []);
});

test("copy-path copies files and trees between own and full-runtime projects", async () => {
  const { ops, projects } = createScopedProjects();
  const tree = await ops.projectCopyPathData({
    ctx: {},
    srcProject: "full",
    src: "src",
    destProject: "own",
    dest: "copied",
  });
  assert.equal(tree.status, "succeeded");
  assert.equal(tree.files, 2);
  assert.equal(tree.bytes, 3);
  assert.equal(projects.own.fs.files["copied/a.txt"], "a");
  assert.equal(projects.own.fs.files["copied/sub/b.txt"], "bb");

  await ops.projectCopyPathData({
    ctx: {},
    srcProject: "own",
    src: "own.txt",
    destProject: "full",
    dest: "in/own.txt",
  });
  assert.equal(projects.full.fs.files["in/own.txt"], "mine");
});

test("copy-path reads from a read-only grant but never writes into one", async () => {
  const { ops, projects, writes } = createScopedProjects();
  await ops.projectCopyPathData({
    ctx: {},
    srcProject: "viewer",
    src: "r.txt",
    destProject: "own",
    dest: "r.txt",
  });
  assert.equal(projects.own.fs.files["r.txt"], "read");
  await assert.rejects(
    ops.projectCopyPathData({
      ctx: {},
      srcProject: "own",
      src: "own.txt",
      destProject: "viewer",
      dest: "own.txt",
    }),
    /read-only/,
  );
  assert.deepEqual(writes, ["own:r.txt"]);
  assert.equal(projects.viewer.fs.files["own.txt"], undefined);
});

test("copy-path reports a missing source without writing", async () => {
  const { ops, writes, mkdirs } = createScopedProjects();
  await assert.rejects(
    ops.projectCopyPathData({
      ctx: {},
      srcProject: "own",
      src: "missing.txt",
      destProject: "full",
      dest: "x",
    }),
    /not found/,
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(mkdirs, []);
});

test("copy-path to the project root keeps the source's name, as the hub copy does", async () => {
  for (const dest of ["", ".", "/", "~", "/root", "./"]) {
    const { ops, projects } = createScopedProjects();
    await ops.projectCopyPathData({
      ctx: {},
      srcProject: "own",
      src: "own.txt",
      destProject: "full",
      dest,
    });
    assert.equal(projects.full.fs.files["own.txt"], "mine", `dest '${dest}'`);
    assert.equal(projects.full.fs.files["."], undefined, `dest '${dest}'`);
    await ops.projectCopyPathData({
      ctx: {},
      srcProject: "full",
      src: "src",
      destProject: "own",
      dest,
    });
    assert.equal(projects.own.fs.files["src/a.txt"], "a", `dest '${dest}'`);
    assert.equal(
      projects.own.fs.files["src/sub/b.txt"],
      "bb",
      `dest '${dest}'`,
    );
    assert.equal(projects.own.fs.files["a.txt"], undefined, `dest '${dest}'`);
  }
});

test("copy-path refuses to copy a tree into itself within one project", async () => {
  const { ops, writes, mkdirs } = createScopedProjects();
  for (const [src, dest] of [
    ["src", "."],
    ["src", "/root"],
    ["src", "src/sub/copy"],
    ["src", "src"],
    ["src/", "./src/x"],
    ["src", "~/src/x"],
    ["src", "/root/src/x"],
    [".", "backup"],
    ["~", "backup"],
  ]) {
    await assert.rejects(
      ops.projectCopyPathData({
        ctx: {},
        srcProject: "full",
        src,
        destProject: "full",
        dest,
      }),
      /into itself/,
      `${src} -> ${dest}`,
    );
  }
  // refused before any mutation
  assert.deepEqual(writes, []);
  assert.deepEqual(mkdirs, []);
});

test("copy-path within one project to a sibling or another project is allowed", async () => {
  const { ops, projects } = createScopedProjects();
  await ops.projectCopyPathData({
    ctx: {},
    srcProject: "full",
    src: "src/sub",
    destProject: "full",
    dest: "src/sub2",
  });
  assert.equal(projects.full.fs.files["src/sub2/b.txt"], "bb");
  // the same path in another project is not an overlap
  await ops.projectCopyPathData({
    ctx: {},
    srcProject: "full",
    src: "src",
    destProject: "own",
    dest: "src/inner",
  });
  assert.equal(projects.own.fs.files["src/inner/a.txt"], "a");
  assert.equal(copyPathOverlaps("src", "src2"), false);
  assert.equal(copyPathOverlaps("a/b", "a"), false);
  assert.equal(copyPathOverlaps("/tmp/x", "x"), false);
  assert.equal(copyPathOverlaps("/", "/tmp/y"), true);
});

test("a directory copy lists the source before writing, so it is bounded", async () => {
  // a destination that aliases the source: writes appear under the source
  const { ops, projects } = createScopedProjects();
  const fs = projects.full.fs;
  const alias = (path: string) => path.replace(/^alias(\/|$)/, "src/alias$1");
  const origWrite = fs.writeFile;
  const origMkdir = fs.mkdir;
  fs.writeFile = async (path: string, data: Buffer) => {
    await origWrite(path, data);
    await origWrite(alias(path), data);
  };
  fs.mkdir = async (path: string) => {
    await origMkdir(path);
    await origMkdir(alias(path));
  };
  const result = await ops.projectCopyPathData({
    ctx: {},
    srcProject: "full",
    src: "src",
    destProject: "full",
    dest: "alias",
  });
  assert.equal(result.files, 2);
});
