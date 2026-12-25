import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  applyLaunchpadDefaults,
  resolveLaunchpadHost,
  scrubLaunchpadInheritedRuntimeEnv,
} = require("./onprem-config") as {
  applyLaunchpadDefaults: () => Promise<void>;
  resolveLaunchpadHost: () => string;
  scrubLaunchpadInheritedRuntimeEnv: () => void;
};

describe("launchpad onprem config", () => {
  const names = [
    "COCALC_BASE_PORT",
    "COCALC_BAY_STATE_DIR",
    "COCALC_DATA_DIR",
    "COCALC_HTTP_PORT",
    "COCALC_PGLITE_DATA_DIR",
    "COCALC_PRODUCT",
    "COCALC_PUBLIC_HOST",
    "COCALC_PROJECT_PATH",
    "COCALC_PROJECT_RUNTIME",
    "COCALC_SSHD_PORT",
    "COCALC_WORKSPACE_RUNTIME_LOGS",
    "COCALC_WORKSPACE_RUNTIME_STATE",
    "DATA",
    "CONAT_SERVER",
    "PORT",
  ] as const;
  const original = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );

  afterEach(() => {
    for (const name of names) {
      const value = original[name];
      if (value == null) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it("normalizes explicit public host URLs to hostnames", () => {
    process.env.COCALC_PUBLIC_HOST = "https://launchpad.example.com:9443";
    expect(resolveLaunchpadHost()).toBe("launchpad.example.com");
  });

  it("scrubs inherited project-host Conat server env", () => {
    process.env.CONAT_SERVER = "http://10.180.0.1:9102/";
    scrubLaunchpadInheritedRuntimeEnv();
    expect(process.env.CONAT_SERVER).toBeUndefined();
  });

  it("keeps workspace state, projects, and logs outside the source checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-launchpad-workspace-"));
    try {
      for (const name of names) {
        delete process.env[name];
      }
      process.env.DATA = root;
      process.env.COCALC_PROJECT_RUNTIME = "workspace";
      await applyLaunchpadDefaults();
      expect(process.env.COCALC_PROJECT_PATH).toBe(join(root, "projects"));
      expect(process.env.COCALC_WORKSPACE_RUNTIME_STATE).toBe(
        join(root, "runtime"),
      );
      expect(process.env.COCALC_WORKSPACE_RUNTIME_LOGS).toBe(
        join(root, "logs", "projects"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names its own state folder, which others can't write to", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-launchpad-state-"));
    const state = join(root, "state");
    try {
      for (const exists of [false, true]) {
        for (const name of names) {
          delete process.env[name];
        }
        if (exists) {
          await rm(state, { recursive: true });
          await mkdir(state);
          await chmod(state, 0o775);
        }
        process.env.DATA = root;
        // of the server in which it is started
        process.env.COCALC_BAY_STATE_DIR = "/another/state";
        await applyLaunchpadDefaults();
        expect(process.env.COCALC_BAY_STATE_DIR).toBe(state);
        expect((await stat(state)).mode & 0o777).toBe(exists ? 0o755 : 0o700);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a link or a file there as it is, and says so", async () => {
    const root = await mkdtemp(join(tmpdir(), "cocalc-launchpad-state-"));
    const state = join(root, "state");
    const other = join(root, "other");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await mkdir(other);
      await chmod(other, 0o775);
      for (const kind of ["link", "dangling", "file"]) {
        for (const name of names) {
          delete process.env[name];
        }
        await rm(state, { force: true });
        if (kind == "file") {
          await writeFile(state, "");
          await chmod(state, 0o664);
        } else {
          await symlink(kind == "link" ? other : join(root, "none"), state);
        }
        const { mode, ino } = await lstat(state);
        warn.mockClear();
        process.env.DATA = root;
        await applyLaunchpadDefaults();
        expect(process.env.COCALC_BAY_STATE_DIR).toBe(state);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(state));
        expect(await lstat(state)).toMatchObject({ mode, ino });
        expect((await stat(other)).mode & 0o777).toBe(0o775);
        await expect(stat(join(root, "none"))).rejects.toThrow("ENOENT");
      }
    } finally {
      warn.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
