/*
No ouch subcommand runs host-side: each is refused before any path is
resolved or any process is started, whatever the arguments are.
*/

import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxedFilesystem } from "./index";
import ouch from "./ouch";

jest.mock("./ouch", () => ({
  __esModule: true,
  default: jest.fn(async () => ({
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    code: 0,
    truncated: false,
  })),
}));

const ouchMock = ouch as jest.MockedFunction<typeof ouch>;

let tempDir: string;
let sandbox: string;
let outside: string;
let fs: SandboxedFilesystem;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "cocalc-ouch-deny"));
  sandbox = join(tempDir, "sandbox");
  outside = join(tempDir, "outside");
  await mkdir(sandbox);
  await mkdir(outside);
  await symlink(outside, join(sandbox, "escape-dir"));
  await writeFile(join(sandbox, "a.zip"), "placeholder");
  await writeFile(join(sandbox, "b.tar.gz"), "placeholder");
  fs = new SandboxedFilesystem(sandbox, { unsafeMode: false });
});

afterAll(async () => {
  await rm(tempDir, { force: true, recursive: true });
});

beforeEach(() => {
  ouchMock.mockClear();
});

async function snapshot() {
  return {
    sandbox: (await readdir(sandbox)).sort(),
    outside: (await readdir(outside)).sort(),
  };
}

describe("host-side ouch refuses every subcommand", () => {
  const refused: [string, any[], object?][] = [
    ["decompress zip", ["decompress", "a.zip"]],
    ["d zip", ["d", "a.zip"]],
    ["decompress tar", ["decompress", "b.tar.gz"]],
    [
      "decompress --dir outside",
      ["decompress", "a.zip"],
      { options: ["--dir", "escape-dir"] },
    ],
    ["decompress absolute path", ["decompress", "/etc/hostname"]],
    ["list", ["list", "a.zip"]],
    ["l", ["l", "b.tar.gz"]],
    ["ls", ["ls", "a.zip"]],
    ["compress", ["compress", "a.zip", "out.zip"]],
    ["c", ["c", "a.zip", "out.zip"]],
    ["compress into a link leaving the sandbox", ["compress", "a.zip", "escape-dir/out.zip"]],
    ["compress with a cwd", ["compress", "a.zip", "out.zip"], { cwd: "escape-dir" }],
    ["unknown", ["frobnicate", "a.zip"]],
    ["non-string", [{ toString: () => "compress" }, "a.zip"]],
    ["empty", []],
  ];
  for (const [name, args, options] of refused) {
    it(`refuses ${name} before resolving or spawning`, async () => {
      const before = await snapshot();
      await expect(fs.ouch(args, options)).rejects.toThrow(
        "is not available here; run it in the project",
      );
      expect(ouchMock).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });
  }
});
