/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A legacy project with no files (or only CoCalc's own state, which is never
// restored) restores as an empty restore instead of failing, and leaves the
// project's current files alone.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

const tmp = mkdtempSync(join(tmpdir(), "cocalc-archive-empty-"));
// a small per-file limit, so a "too large" file is cheap to make (read when
// project-archive loads, below)
process.env.COCALC_PROJECT_ARCHIVE_MAX_FILE_BYTES = "1024";

jest.mock("@cocalc/backend/data", () => ({ data: join(tmp, "data") }));
jest.mock("../lro/stream", () => ({ publishLroEvent: async () => {} }));
// Node reports "premature close" if tar ends first, which is a matter of timing:
// so that it happens each time, for the test that asks for it.
let closesEarly = false;
jest.mock("node:stream/promises", () => {
  const { PassThrough } = jest.requireActual("node:stream");
  const actual = jest.requireActual("node:stream/promises");
  return {
    ...actual,
    pipeline: async (...args: any[]) => {
      await actual.pipeline(...args);
      // (only the one that reads the archive's file)
      if (!closesEarly || args[0].path == null) return;
      // (an error made by Node itself)
      const dest = new PassThrough();
      const early = actual.pipeline(new PassThrough(), dest);
      dest.destroy();
      await early;
    },
  };
});

import { createLegacyProjectArchiveHandlers } from "./project-archive";

function run(cmd: string, args: string[]) {
  const result = spawnSync(cmd, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function snapshotTree(source: string, dest: string) {
  mkdirSync(dest, { recursive: true });
  run("rsync", ["-a", "--exclude=/.snapshots", `${source}/`, `${dest}/`]);
}

function archiveOf(build: (src: string) => void): Buffer {
  const src = mkdtempSync(join(tmp, "src-"));
  build(src);
  const tarPath = `${src}.tar`;
  run("tar", ["-cf", tarPath, "-C", src, "."]);
  return zstdCompressSync(readFileSync(tarPath));
}

describe("legacy project restore of an archive with no files", () => {
  const home = join(tmp, "home");
  const archives: Record<string, Buffer> = {};
  let server: Server;
  let base: string;
  const projectSnapshots: unknown[] = [];
  const backupExempt: string[] = [];

  const handlers = createLegacyProjectArchiveHandlers({
    getOrEnsureVolume: async () => undefined,
    projectMountpoint: () => home,
    createWritableSnapshot: async (source, dest) => snapshotTree(source, dest),
    createProjectSnapshot: async (opts) => {
      projectSnapshots.push(opts);
      snapshotTree(opts.source, opts.dest);
    },
    deleteSubvolumeTree: async (path) =>
      path ? rmSync(path, { recursive: true, force: true }) : undefined,
    invalidateProjectFsServer: () => {},
    touchProjectLastEdited: () => {},
    markProjectArchiveInitialBackupExempt: (project_id) =>
      backupExempt.push(project_id),
    logger: { warn: () => {} },
  } as any);

  beforeAll(async () => {
    archives.empty = archiveOf(() => {});
    // its only file is over the per-file limit: user data, not an empty
    // project
    archives.oversize = archiveOf((src) => {
      mkdirSync(join(src, ".smc", "local_hub"), { recursive: true });
      writeFileSync(join(src, ".smc", "local_hub", "local_hub.port"), "6000\n");
      writeFileSync(join(src, "big.dat"), Buffer.alloc(4096, 1));
    });
    archives.state = archiveOf((src) => {
      mkdirSync(join(src, ".smc", "local_hub"), { recursive: true });
      writeFileSync(join(src, ".smc", "local_hub", "local_hub.port"), "6000\n");
    });
    const files = archiveOf((src) => {
      writeFileSync(join(src, "a.dat"), randomBytes(1000));
      // (many, so that the middle is far from both ends)
      for (let i = 0; i < 1000; i++) {
        writeFileSync(join(src, `file-${i}.dat`), randomBytes(1000));
      }
    });
    const middle = Math.floor(files.length / 2);
    archives.files = files;
    archives.cut = files.subarray(0, middle);
    archives.damaged = Buffer.from(files);
    archives.damaged.fill(0xff, middle, middle + 4096);
    server = createServer((req, res) => {
      const archive = archives[`${req.url}`.slice(1)];
      res.writeHead(200, { "content-length": archive.length });
      res.end(archive);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (address == null || typeof address === "string") throw Error("no port");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(home, ".snapshots"), { recursive: true });
    // a file the user made in the new project meanwhile
    writeFileSync(join(home, "new-work.txt"), "keep me\n");
    projectSnapshots.length = 0;
    backupExempt.length = 0;
    closesEarly = false;
  });

  it("restores an archive that tar has read before Node is done with it", async () => {
    closesEarly = true;
    expect(
      await handlers.restoreProjectArchive({
        project_id: "00000000-0000-4000-8000-000000000137",
        download: { url: `${base}/empty` } as any,
      }),
    ).toMatchObject({ file_count: 0, empty_archive: true });
  });

  it.each(["empty", "state"])(
    "restores the %s archive as empty, leaving the home alone",
    async (name) => {
      const project_id = "00000000-0000-4000-8000-000000000134";
      const result = await handlers.restoreProjectArchive({
        project_id,
        download: { url: `${base}/${name}` } as any,
      });
      expect(result).toEqual(
        expect.objectContaining({
          file_count: 0,
          empty_archive: true,
          missing_archive_file_count: 0,
        }),
      );
      expect(readFileSync(join(home, "new-work.txt"), "utf8")).toBe(
        "keep me\n",
      );
      expect(existsSync(join(home, ".smc"))).toBe(false);
      // nothing applied, so no safety snapshot either
      expect(projectSnapshots).toEqual([]);
      expect(readdirSync(join(home, ".snapshots"))).toEqual([]);
      expect(backupExempt).toEqual([project_id]);
    },
  );

  it("still fails when every restorable file was skipped as too large, naming the limit", async () => {
    const project_id = "00000000-0000-4000-8000-000000000135";
    await expect(
      handlers.restoreProjectArchive({
        project_id,
        download: { url: `${base}/oversize` } as any,
      }),
    ).rejects.toThrow(
      /no restorable files: 1 file\(s\) exceed the 1 KiB per-file limit \(COCALC_PROJECT_ARCHIVE_MAX_FILE_BYTES\)/,
    );
    // nothing applied, and not marked as an empty restore
    expect(readFileSync(join(home, "new-work.txt"), "utf8")).toBe("keep me\n");
    expect(existsSync(join(home, "big.dat"))).toBe(false);
    expect(projectSnapshots).toEqual([]);
    expect(backupExempt).toEqual([]);
  });

  it.each([
    // Which error comes is a matter of timing: tar's own, or, if tar was done
    // before it was ended, the decompressor's.
    ["cut", /tar failed with code|unexpected end of file/],
    ["damaged", /tar failed with code/],
  ])(
    "fails for the %s archive, leaving the home alone",
    async (name, error) => {
      const restore = async (archive: string) =>
        await handlers.restoreProjectArchive({
          project_id: "00000000-0000-4000-8000-000000000136",
          download: { url: `${base}/${archive}` } as any,
        });
      await expect(restore(name)).rejects.toThrow(error);
      expect(readdirSync(home).sort()).toEqual([".snapshots", "new-work.txt"]);
      expect(projectSnapshots).toEqual([]);
      expect(backupExempt).toEqual([]);
      // the same archive whole is restored
      expect(await restore("files")).toMatchObject({ file_count: 1001 });
      expect(existsSync(join(home, "a.dat"))).toBe(true);
    },
  );
});
