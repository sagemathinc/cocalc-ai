/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The die-with-hub smoke test (docs/managed-vm-cloud-home.md, "Smoke
// test") is run on each hub before retention is enabled; these runs check
// the script as the doc has it, in development mode, against an emulated
// wrapper: `setsid -w` for bwrap's --new-session and an inner
// `setpriv --pdeathsig` for --die-with-parent.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOC = join(__dirname, "../../../../../docs/managed-vm-cloud-home.md");

/** The Python block under "Smoke test" in the design doc. */
function scriptFromDoc(): string {
  const lines = readFileSync(DOC, "utf8").split("\n");
  const at = lines.findIndex((l) => l.includes("**Smoke test (per hub"));
  const start = lines.indexOf("    ```python", at);
  const end = lines.indexOf("    ```", start + 1);
  return lines
    .slice(start + 1, end)
    .map((l) => l.replace(/^ {4}/, ""))
    .join("\n");
}

const tools = ["/usr/bin/python3", "/usr/bin/setpriv", "/usr/bin/setsid"];
const haveTools = tools.every((t) => existsSync(t));
// (Linux CI must run these, never skip them silently: its image has the tools)
const required = !!process.env.CI && process.platform === "linux";
const maybe = haveTools || required ? describe : describe.skip;

if (required && !haveTools) {
  test("the smoke test's tools are on this CI image", () => {
    expect(tools.filter((t) => !existsSync(t))).toEqual([]);
  });
}

maybe("the smoke test script from the doc (development mode)", () => {
  let dir: string;
  let script: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "smoke-test-"));
    script = join(dir, "smoke.py");
    writeFileSync(script, scriptFromDoc());
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (env: Record<string, string>) =>
    spawnSync("/usr/bin/python3", [script], {
      env: { PATH: "/usr/bin:/bin", ...env },
      encoding: "utf8",
      timeout: 60_000,
    });
  const dev = (argv: string[]) => ({
    SMOKE_DEV: "1",
    SMOKE_ARGV: JSON.stringify(argv),
    SMOKE_STAND: JSON.stringify(["/bin/sleep"]),
  });
  const SETPRIV = ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--"];
  const sleepers = (out: string) =>
    [...out.matchAll(/witness=(\d+)/g)]
      .map((m) => Number(m[1]))
      .filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });

  it("passes both trials when parent death propagates, labelled as a development run", () => {
    const r = run(dev([...SETPRIV, "/usr/bin/setsid", "-w", ...SETPRIV]));
    expect(r.stdout).toMatch(/^DEVELOPMENT RUN, NOT HUB EVIDENCE$/m);
    expect(r.stdout).toMatch(/^PASS-hub-death /m);
    expect(r.stdout).toMatch(/^PASS-group-abort /m);
    expect(r.stdout).not.toMatch(/FAIL/);
    expect(r.status).toBe(0);
  });

  it("a second trial without propagation: an explicit FAIL, the witness killed, no traceback (review W4 r20)", () => {
    // the first call propagates parent death, later ones don't
    const used = join(dir, "toggle.used");
    const toggle = join(dir, "toggle.sh");
    writeFileSync(
      toggle,
      `#!/bin/sh\nif [ ! -e ${used} ]; then touch ${used}; exec /usr/bin/setsid -w ${SETPRIV.join(" ")} "$@"; fi\nexec /usr/bin/setsid -w "$@"\n`,
    );
    chmodSync(toggle, 0o755);
    const r = run(dev([...SETPRIV, toggle]));
    expect(r.stdout).toMatch(/^PASS-hub-death /m);
    expect(r.stdout).toMatch(/^FAIL group-abort: the stand-in \d+ survived$/m);
    expect(r.stdout).not.toMatch(/PASS-group-abort/);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/Traceback|TypeError/);
    expect(r.status).toBe(1);
    expect(sleepers(r.stdout)).toEqual([]);
  });

  it("refuses the overrides without SMOKE_DEV, and needs the hub's sandbox setting", () => {
    const { SMOKE_DEV: _d, ...noDev } = dev([...SETPRIV]);
    const r = run({ ...noDev, COCALC_SB_CLOUD_SANDBOX: '["/x"]' });
    expect(r.stdout).toMatch(
      /^FAIL SMOKE_ARGV\/SMOKE_STAND are for development only/m,
    );
    expect(r.status).toBe(1);
    const r2 = run({});
    expect(r2.stdout).toMatch(/^FAIL COCALC_SB_CLOUD_SANDBOX isn't set/m);
    expect(r2.status).toBe(1);
  });
});
