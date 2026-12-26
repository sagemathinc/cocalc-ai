const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");

const START = join(__dirname, "../../packages/hub/bin/start.sh");

// packages/hub/bin/start.sh with a hub that only prints its environment
function startHub(root, mode, env = {}) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const hub = join(bin, "cocalc-hub-server");
  writeFileSync(hub, "#!/bin/sh\nenv\n");
  chmodSync(hub, 0o755);
  const { status, stdout, stderr } = spawnSync("bash", [START, mode], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      DATA_BASE: join(root, "data"),
      ...env,
    },
  });
  assert.equal(status, 0, stderr);
  const vars = Object.fromEntries(
    stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
  return { stateDir: vars.COCALC_BAY_STATE_DIR, stderr };
}

for (const mode of ["pglite", "postgres"]) {
  test(`${mode}: the hub gets its own state folder, not an inherited one`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-start-")));
    try {
      const state = join(root, "data", mode, "state");
      const env = { COCALC_BAY_STATE_DIR: "/another/state" };
      assert.equal(startHub(root, mode, env).stateDir, state);
      assert.equal(statSync(state).mode & 0o777, 0o700);
      // one from before that others can write to
      chmodSync(state, 0o775);
      assert.equal(startHub(root, mode, env).stateDir, state);
      assert.equal(statSync(state).mode & 0o777, 0o755);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`${mode}: a link or a file there is left as it is`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-start-")));
    try {
      const data = join(root, "data", mode);
      const state = join(data, "state");
      const other = join(root, "other");
      mkdirSync(data, { recursive: true });
      mkdirSync(other);
      chmodSync(other, 0o775);
      for (const kind of ["link", "dangling", "file"]) {
        rmSync(state, { force: true });
        if (kind === "file") {
          writeFileSync(state, "");
          chmodSync(state, 0o664);
        } else {
          symlinkSync(kind === "link" ? other : join(root, "none"), state);
        }
        const { mode: before, ino } = lstatSync(state);
        const { stateDir, stderr } = startHub(root, mode);
        assert.equal(stateDir, state);
        assert.ok(stderr.includes(`can't store anything in ${state},`), stderr);
        assert.equal(lstatSync(state).mode, before);
        assert.equal(lstatSync(state).ino, ino);
        assert.equal(statSync(other).mode & 0o777, 0o775);
        assert.ok(!existsSync(join(root, "none")));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
