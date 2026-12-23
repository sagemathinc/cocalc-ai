/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Runs the real quiesce script with /bin/sh (and bash, the usual login
// shell on a VM), sandboxed: ps, kill, sudo, id,
// mktemp and sleep are stubs in a temporary directory first on PATH. The
// stub ps lists only fake pids (and this shell's own), the stub kill only
// records what it was asked to signal, and nothing outside the temporary
// directory is written.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quiesceUserCommand } from "./sb-cloud";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHub cocalc";
const SID = "999999950"; // this shell's session
const SSHD = "999999970"; // per-connection sshd: the user's, another session
const PRIV = "999999960"; // its parent (root)
const VICTIMS = ["999999991", "999999992"];
const ZOMBIE = "999999993";

const SHELLS = ["/bin/sh", "/bin/bash"].filter((sh) => existsSync(sh));

function stubs(dir: string): Record<string, string> {
  return {
    ps: `#!/bin/sh
D='${dir}'
echo "ps $*" >> "$D/log"
self=$(cat "$D/self")
case "$2" in
  sid=)
    [ -e "$D/fail-sid" ] && exit 1
    echo " ${SID}" ;;
  ppid=)
    [ -e "$D/fail-ppid" ] && exit 1
    case "$4" in
      "$self") echo " ${SSHD}" ;;
      ${SSHD}) echo " ${PRIV}" ;;
      ${PRIV}) echo "    1" ;;
      *) exit 1 ;;
    esac ;;
  pid=,sid=,stat=)
    [ -e "$D/fail-list" ] && exit 1
    if [ -e "$D/fail-list-after-kill" ] && grep -q '^kill' "$D/log"; then exit 1; fi
    echo "$self ${SID} Ss"
    echo " ${SSHD} 999999940 S"
    echo " ${ZOMBIE} 999999930 Z"
    cat "$D/alive" ;;
  *) exit 3 ;;
esac
`,
    kill: `#!/bin/sh
D='${dir}'
echo "kill $*" >> "$D/log"
[ -e "$D/survive" ] && exit 0
rc=0
for p in "$@"; do
  case "$p" in -*) continue ;; esac
  if grep -q "^ *$p " "$D/alive"; then
    grep -v "^ *$p " "$D/alive" > "$D/alive.tmp"; mv "$D/alive.tmp" "$D/alive"
  else
    rc=1
  fi
done
exit $rc
`,
    sudo: `#!/bin/sh
D='${dir}'
echo "sudo $*" >> "$D/log"
[ -e "$D/fail-sudo" ] && exit 1
exit 0
`,
    id: `#!/bin/sh
echo 4242
`,
    mktemp: `#!/bin/sh
echo '${dir}/key'
`,
    sleep: `#!/bin/sh
echo "sleep $*" >> '${dir}/log'
exit 0
`,
  };
}

function setup(flags: string[] = [], alive = VICTIMS) {
  const dir = mkdtempSync(join(tmpdir(), "cocalc-quiesce-test-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs(dir))) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(dir, "log"), "");
  writeFileSync(
    join(dir, "alive"),
    alive.map((p) => `${p} 999999930 S\n`).join(""),
  );
  for (const f of flags) writeFileSync(join(dir, f), "");
  return { dir, bin };
}

function run(dir: string, bin: string, shell: string) {
  // exec keeps the pid, so the stub ps knows the script shell's $$
  const r = spawnSync(
    shell,
    ["-c", `echo $$ > '${dir}/self'; exec ${shell} -c "$QUIESCE"`],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        QUIESCE: quiesceUserCommand(KEY),
      },
      timeout: 20_000,
    },
  );
  const log = readFileSync(join(dir, "log"), "utf8");
  const self = readFileSync(join(dir, "self"), "utf8").trim();
  const kills = log.split("\n").filter((l) => l.startsWith("kill "));
  const signalled = new Set(
    kills.flatMap((l) =>
      l
        .split(" ")
        .slice(2)
        .filter((x) => x),
    ),
  );
  return { ...r, log, self, kills, signalled };
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

let shell = "/bin/sh";

function go(flags: string[] = [], alive = VICTIMS) {
  const { dir, bin } = setup(flags, alive);
  dirs.push(dir);
  return run(dir, bin, shell);
}

test("a shell to run the script with exists", () => {
  expect(SHELLS.length).toBeGreaterThan(0);
});

describe.each(SHELLS)(
  "the quiesce script, run for real with %s against stubs",
  (sh) => {
    beforeAll(() => {
      shell = sh;
    });

    it("signals only through the external kill", () => {
      const cmd = quiesceUserCommand(KEY);
      // every kill goes through env (PATH lookup), never the shell builtin
      for (const line of cmd.split("\n")) {
        if (/\bkill\b/.test(line))
          expect(line).toMatch(/env kill -(TERM|KILL)/);
      }
    });

    test("normal case: TERM, they exit, exit 0; this session and its ancestors are spared", () => {
      const r = go();
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.log).toContain("sudo -n install -m 0644 -o root -g root");
      expect(r.kills).toEqual([`kill -TERM ${VICTIMS.join(" ")}`]);
      for (const p of [r.self, SSHD, PRIV, "1", ZOMBIE]) {
        expect(r.signalled.has(p)).toBe(false);
      }
      // the key was installed before anything was signalled
      expect(r.log.indexOf("sudo")).toBeLessThan(r.log.indexOf("kill"));
    });

    test("nothing to stop: exit 0 without signalling", () => {
      const r = go([], []);
      expect(r.status).toBe(0);
      expect(r.kills).toEqual([]);
    });

    test("listing the user's processes fails: non-zero, nothing killed", () => {
      const r = go(["fail-list"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr.trim()).toBe(
        "quiesce: could not list the user's processes",
      );
      expect(r.kills).toEqual([]);
    });

    test("a listing after TERM fails: non-zero", () => {
      const r = go(["fail-list-after-kill"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr.trim()).toBe(
        "quiesce: could not list the user's processes",
      );
      expect(r.kills).toEqual([`kill -TERM ${VICTIMS.join(" ")}`]);
    });

    test("a writer survives TERM and KILL: non-zero", () => {
      const r = go(["survive"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr.trim()).toBe("quiesce: 2 user process(es) still running");
      expect(r.kills).toEqual([
        `kill -TERM ${VICTIMS.join(" ")}`,
        `kill -KILL ${VICTIMS.join(" ")}`,
      ]);
      // bounded: 10 polls after TERM, 5 after KILL
      expect(
        r.log.split("\n").filter((l) => l.startsWith("sleep")).length,
      ).toBe(15);
      for (const p of [r.self, SSHD, PRIV]) {
        expect(r.signalled.has(p)).toBe(false);
      }
    });

    test("ancestors can't be determined: fails closed, nothing signalled", () => {
      const r = go(["fail-ppid"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr.trim()).toBe(
        "quiesce: could not determine this session's ancestors",
      );
      expect(r.kills).toEqual([]);
      expect(r.log).not.toContain("pid=,sid=,stat=");
    });

    test("the session can't be determined: fails closed", () => {
      const r = go(["fail-sid"]);
      expect(r.status).not.toBe(0);
      expect(r.stderr.trim()).toBe("quiesce: could not determine this session");
      expect(r.kills).toEqual([]);
    });

    test("installing the key fails: stops before anything else", () => {
      const r = go(["fail-sudo"]);
      expect(r.status).not.toBe(0);
      expect(r.kills).toEqual([]);
      expect(r.log).not.toContain("ps ");
    });
  },
);
