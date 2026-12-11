/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A sandbox whose home was deleted (an archived or moved project) after a
// caller obtained it: every create fails closed and the home is never made
// again, with openat2 and on the Node fallback path.

import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const openat2 of ["default", "0"]) {
  describe(`a sandbox whose home vanished (COCALC_SANDBOX_OPENAT2=${openat2})`, () => {
    let SandboxedFilesystem: any;
    beforeAll(() => {
      const previous = process.env.COCALC_SANDBOX_OPENAT2;
      if (openat2 === "0") process.env.COCALC_SANDBOX_OPENAT2 = "0";
      jest.isolateModules(() => {
        SandboxedFilesystem = require("./index").SandboxedFilesystem;
      });
      if (previous == null) delete process.env.COCALC_SANDBOX_OPENAT2;
      else process.env.COCALC_SANDBOX_OPENAT2 = previous;
    });

    it("never recreates the home, even with recursive mkdir", async () => {
      const parent = await mkdtemp(join(tmpdir(), "cocalc-vanished-root-"));
      const home = join(parent, "home");
      try {
        await mkdir(home);
        await writeFile(join(home, "a.txt"), "x");
        const fs = new SandboxedFilesystem(home);
        // the caller got the home before the deletion...
        await fs.readFile("a.txt");
        // ...then the deletion removes it
        await rm(home, { recursive: true });
        for (const op of [
          () => fs.mkdir("d/e", { recursive: true }),
          () => fs.mkdir("d"),
          () => fs.writeFile("b.txt", "y"),
          () => fs.appendFile("c.txt", "y"),
          () => fs.cp("a.txt", "z/a.txt"),
        ]) {
          await expect(op()).rejects.toBeDefined();
        }
        await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    });
  });
}
