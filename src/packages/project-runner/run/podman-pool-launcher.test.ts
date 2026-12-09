/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The project pool launcher runs the real script here, with fake sudo and
// podman first on PATH: sudo answers like the storage helper's
// enter-project-cgroup, scripted per call; podman prints its arguments.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROJECT_POOL_LAUNCHER_SCRIPT } from "./podman";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const BUSY = "SECURITY_DENY code=project-cgroup-lock-timeout detail=10";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pool-launcher-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Each sudo call takes the next answer: "ok", "busy", or "deny:<rc>".
function run(answers: string[]) {
  writeFileSync(join(dir, "answers"), answers.join("\n") + "\n");
  writeFileSync(
    join(dir, "sudo"),
    `#!/bin/bash
n=$(cat "${dir}/calls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/calls"
echo "$*" >> "${dir}/sudo-args"
answer=$(sed -n "\${n}p" "${dir}/answers")
case "$answer" in
  ok) exit 0 ;;
  busy) echo "${BUSY}" >&2; exit 2 ;;
  deny:*) echo "SECURITY_DENY code=project-pid-invalid detail=x" >&2; exit "\${answer#deny:}" ;;
esac
exit 99
`,
  );
  writeFileSync(join(dir, "podman"), `#!/bin/bash\necho "podman $*"\n`);
  writeFileSync(
    join(dir, "sleep"),
    `#!/bin/bash\necho "$1" >> "${dir}/sleeps"\n`,
  );
  for (const f of ["sudo", "podman", "sleep"]) chmodSync(join(dir, f), 0o755);
  const result = spawnSync(
    "bash",
    [
      "-c",
      PROJECT_POOL_LAUNCHER_SCRIPT,
      "cocalc-project-podman",
      PROJECT,
      "exec",
      "x",
    ],
    { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" },
  );
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: Number(read("calls") || 0),
    sleeps: read("sleeps").trim().split("\n").filter(Boolean),
    sudoArgs: read("sudo-args").trim().split("\n"),
  };
}

describe("the project pool launcher", () => {
  it("enters the project's cgroup once, then execs podman with the rest", () => {
    const r = run(["ok"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("podman exec x\n");
    expect(r.stderr).toBe("");
    expect(r.calls).toBe(1);
    expect(r.sudoArgs[0]).toMatch(
      new RegExp(
        `^-n /usr/local/sbin/cocalc-runtime-storage enter-project-cgroup ${PROJECT} [0-9]+$`,
      ),
    );
  });

  it("retries a busy cgroup lock, and a successful retry leaves no stderr", () => {
    const r = run(["busy", "busy", "ok"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("podman exec x\n");
    expect(r.stderr).toBe("");
    expect(r.calls).toBe(3);
    expect(r.sleeps).toEqual(["1", "2"]);
  });

  it("gives up after three busy refusals, with the helper's refusal and status", () => {
    const r = run(["busy", "busy", "busy"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(`${BUSY}\n`);
    expect(r.calls).toBe(3);
  });

  it("passes any other refusal through at once, with its status", () => {
    const r = run(["deny:3"]);
    expect(r.status).toBe(3);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("SECURITY_DENY code=project-pid-invalid detail=x\n");
    expect(r.calls).toBe(1);
  });

  it("moves the shell that becomes podman, not a subshell", () => {
    writeFileSync(join(dir, "answers"), "ok\n");
    const r = run(["ok"]);
    const pid = r.sudoArgs[0].split(" ").pop();
    // The pid handed to the helper is the launcher's own shell: podman, which
    // replaces it via exec, reports the same pid.
    writeFileSync(join(dir, "podman"), `#!/bin/bash\necho "pid $$"\n`);
    chmodSync(join(dir, "podman"), 0o755);
    rmSync(join(dir, "calls"), { force: true });
    rmSync(join(dir, "sudo-args"), { force: true });
    const again = spawnSync(
      "bash",
      [
        "-c",
        PROJECT_POOL_LAUNCHER_SCRIPT,
        "cocalc-project-podman",
        PROJECT,
        "exec",
      ],
      { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" },
    );
    const sudoPid = readFileSync(join(dir, "sudo-args"), "utf8")
      .trim()
      .split(" ")
      .pop();
    expect(again.stdout).toBe(`pid ${sudoPid}\n`);
    expect(pid).toMatch(/^[0-9]+$/);
  });
});
