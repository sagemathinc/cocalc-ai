import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeUidModeFromEnvFiles } from "@cocalc/project-runner/run/env-file";
import { hostRuntimeUidMode } from "@cocalc/project-runner/run/podman-launch";
import { __test__, baseDaemonEnv } from "./daemon";

// The runtime uid mode as project-host reads it from its env files
// (project-host.env, then project-host.local.env, which wins). bootstrap.py's
// project-exec helper must read the same mode from the same files: the table
// is shared with server/cloud/bootstrap/bootstrap.test.py, which runs the
// helper on each case.
describe("the runtime uid mode from the env files (shared with project-exec)", () => {
  const cases: {
    name: string;
    base: string | null;
    local: string | null;
    mode: string;
  }[] = JSON.parse(
    readFileSync(
      join(__dirname, "../server/cloud/bootstrap/project-exec-mode-cases.json"),
      "utf8",
    ),
  );

  it("the table covers every mode", () => {
    expect(new Set(cases.map((c) => c.mode))).toEqual(
      new Set(["keep-id", "separate", "invalid"]),
    );
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const value = runtimeUidModeFromEnvFiles([c.base, c.local]);
    const env =
      value === undefined ? {} : { COCALC_PROJECT_RUNTIME_UID_MODE: value };
    expect(hostRuntimeUidMode(env).state).toBe(c.mode);
  });
});

describe("project-host takes the mode from its env files only", () => {
  const K = "COCALC_PROJECT_RUNTIME_UID_MODE";
  const [BASE, LOCAL] = __test__.RUNTIME_UID_MODE_FILES;
  const saved = { ...process.env };
  let dir = "";
  // the fixed mode files' contents, as the daemon's reader sees them
  let files: Record<string, string | null | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "daemon-env-mode-"));
    // the selectors still choose the other settings' files
    process.env.COCALC_PROJECT_HOST_DAEMON_ENV_FILE = join(dir, "base.env");
    process.env.COCALC_PROJECT_HOST_DAEMON_LOCAL_ENV_FILE = join(
      dir,
      "local.env",
    );
    writeFileSync(join(dir, "base.env"), `COCALC_DATA=${dir}\n`);
    files = {};
    __test__.setReadModeFile((path) => (path in files ? files[path] : null));
  });
  afterEach(() => {
    process.env = { ...saved };
    __test__.resetReadModeFile();
    rmSync(dir, { recursive: true, force: true });
  });
  const mode = () => hostRuntimeUidMode(baseDaemonEnv()).state;

  it("the mode files are the two fixed paths the helper reads", () => {
    expect(__test__.RUNTIME_UID_MODE_FILES).toEqual([
      "/etc/cocalc/project-host.env",
      "/etc/cocalc/project-host.local.env",
    ]);
  });

  it("an inherited separate never overrides the files' default (keep-id)", () => {
    process.env[K] = "separate";
    expect(baseDaemonEnv()[K]).toBeUndefined();
    expect(mode()).toBe("keep-id");
  });

  it("an inherited separate never overrides a file's keep-id", () => {
    process.env[K] = "separate";
    files[LOCAL] = `${K}=keep-id\n`;
    expect(mode()).toBe("keep-id");
  });

  it("an inherited keep-id never overrides a file's separate", () => {
    process.env[K] = "keep-id";
    files[LOCAL] = `${K}=separate\n`;
    expect(mode()).toBe("separate");
  });

  it("local wins over base", () => {
    files[BASE] = `${K}=separate\n`;
    files[LOCAL] = `${K}=keep-id\n`;
    expect(mode()).toBe("keep-id");
  });

  it("with the file-reload flag too", () => {
    process.env.COCALC_PROJECT_HOST_RELOAD_ENV_FILES = "1";
    process.env[K] = "separate";
    expect(mode()).toBe("keep-id");
  });

  it("selectors pointing at files that say separate never make the daemon separate", () => {
    writeFileSync(join(dir, "base.env"), `COCALC_DATA=${dir}\n${K}=separate\n`);
    writeFileSync(join(dir, "local.env"), `${K}=separate\n`);
    expect(mode()).toBe("keep-id");
    files[LOCAL] = `${K}=keep-id\n`;
    expect(mode()).toBe("keep-id");
  });

  it("a key line that is not printable ASCII makes the mode invalid", () => {
    files[LOCAL] = `\u00a0${K}=separate\n`;
    expect(mode()).toBe("invalid");
  });

  it("an unreadable mode file makes the mode invalid", () => {
    files[LOCAL] = undefined;
    expect(mode()).toBe("invalid");
  });
});
