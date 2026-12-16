import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "@jest/globals";
import { closeDatabase } from "@cocalc/lite/hub/sqlite/database";

import { __test__ } from "./upgrade";
import { upsertProject } from "./sqlite/projects";

function createArchive(base: string): string {
  const sourceRoot = path.join(base, "archive-root");
  const payloadDir = path.join(sourceRoot, "bundle");
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.writeFileSync(
    path.join(payloadDir, "README.txt"),
    "project-host bundle\n",
  );
  const archivePath = path.join(base, "bundle.tar.xz");
  execFileSync("tar", ["-cJf", archivePath, "-C", sourceRoot, "bundle"]);
  return archivePath;
}

function createContainerRuntimeArchive(
  base: string,
  failStateProbe = false,
  pasta?: { version: string; reports: string },
): string {
  const sourceRoot = path.join(base, "runtime-archive-root");
  const payloadDir = path.join(sourceRoot, "container-runtime");
  const binDir = path.join(payloadDir, "bin");
  const metadataDir = path.join(payloadDir, "share", "cocalc");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(metadataDir, { recursive: true });
  const podmanPath = path.join(binDir, "podman");
  fs.writeFileSync(
    podmanPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "podman version test"
  exit 0
fi
case "$*" in
  *DatabaseBackend*) echo sqlite; exit 0 ;;
  *NetworkBackend*) echo netavark; exit 0 ;;
  *CgroupManager*) echo cgroupfs; exit 0 ;;
esac
exit ${failStateProbe ? 1 : 0}
`,
  );
  for (const binary of ["conmon", "crun", "netavark", "aardvark-dns"]) {
    fs.copyFileSync("/usr/bin/true", path.join(binDir, binary));
  }
  for (const binary of [
    "podman",
    "conmon",
    "crun",
    "netavark",
    "aardvark-dns",
  ]) {
    fs.chmodSync(path.join(binDir, binary), 0o755);
  }
  if (pasta) {
    const pastaPath = path.join(binDir, "pasta");
    fs.writeFileSync(pastaPath, `#!/bin/sh\necho "pasta ${pasta.reports}"\n`);
    fs.chmodSync(pastaPath, 0o755);
  }
  const versionOutput = execFileSync(podmanPath, ["--version"], {
    encoding: "utf8",
  }).trim();
  fs.writeFileSync(
    path.join(metadataDir, "runtime-manifest.json"),
    JSON.stringify({
      schema: "cocalc-container-runtime-v1",
      components: {
        podman: { version: versionOutput },
        ...(pasta ? { passt: { version: pasta.version } } : {}),
      },
      host_contract: {
        database_backend: "sqlite",
        network_backend: "netavark",
        cgroup_manager: "cgroupfs",
        required_commands: [],
      },
    }),
  );
  const archivePath = path.join(base, "container-runtime.tar.xz");
  execFileSync("tar", [
    "-cJf",
    archivePath,
    "-C",
    sourceRoot,
    "container-runtime",
  ]);
  return archivePath;
}

function installFakeExistingPodman(
  current: string,
  { running = false }: { running?: boolean } = {},
): void {
  const versionDir = path.join(path.dirname(current), "old");
  const binDir = path.join(versionDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const podman = path.join(binDir, "podman");
  const runningMarker = path.join(versionDir, "running");
  if (running) fs.writeFileSync(runningMarker, "running\n");
  fs.writeFileSync(
    podman,
    `#!/bin/sh
case "$*" in
  *DatabaseBackend*) echo sqlite ;;
  *NetworkBackend*) echo cni ;;
  *CgroupManager*) echo cgroupfs ;;
  "ps -q") test -f ${JSON.stringify(runningMarker)} && echo running-container ;;
  "stop --all --time 5") rm -f ${JSON.stringify(runningMarker)} ;;
esac
exit 0
`,
  );
  fs.chmodSync(podman, 0o755);
  fs.symlinkSync(versionDir, current);
}

async function serveFile(filePath: string): Promise<{
  close: () => Promise<void>;
  url: string;
}> {
  const server = http.createServer((_, res) => {
    fs.createReadStream(filePath).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("unable to determine test server address");
  }
  return {
    url: `http://127.0.0.1:${address.port}/bundle.tar.xz`,
    close: async () =>
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

afterEach(() => {
  delete process.env.COCALC_DATA;
  delete process.env.COCALC_LITE_SQLITE_FILENAME;
  delete process.env.COCALC_PROJECT_HOST_RETENTION_COUNT;
  delete process.env.COCALC_PROJECT_HOST_RETENTION_MAX_BYTES;
  delete process.env.COCALC_PROJECT_HOST_UPGRADE_FETCH_TIMEOUT_MS;
  delete process.env.COCALC_PROJECT_HOST_UPGRADE_DOWNLOAD_TIMEOUT_MS;
  delete process.env.COCALC_PROJECT_RUNTIME_ARTIFACT_RETENTION_COUNT;
  delete process.env.COCALC_PROJECT_RUNTIME_ARTIFACT_RETENTION_MAX_BYTES;
  delete process.env.COCALC_PROJECT_BUNDLE_RETENTION_COUNT;
  delete process.env.COCALC_PROJECT_BUNDLE_RETENTION_MAX_BYTES;
  delete process.env.COCALC_PROJECT_TOOLS_RETENTION_COUNT;
  delete process.env.COCALC_PROJECT_TOOLS_RETENTION_MAX_BYTES;
  delete process.env.COCALC_CONTAINER_RUNTIME_ROOT;
  delete process.env.COCALC_CONTAINER_RUNTIME_CURRENT;
  delete process.env.COCALC_CONTAINER_RUNTIME_RETENTION_COUNT;
  delete process.env.COCALC_CONTAINER_RUNTIME_RETENTION_MAX_BYTES;
  delete process.env.COCALC_PODMAN_RUNTIME_DIR;
  closeDatabase();
});

describe("project host upgrade installer", () => {
  it("schedules an explicit project-host restart after returning the RPC response", () => {
    expect(
      __test__.scheduledProjectHostReconcileCommand(
        "/opt/cocalc/project-host/current/cocalc-project-host",
      ),
    ).toBe(
      "sleep 3; COCALC_PROJECT_HOST_RELOAD_ENV_FILES=1 /opt/cocalc/project-host/current/cocalc-project-host daemon restart-project-host || true",
    );
  });

  it("caps curl fallback timeouts for host upgrades", () => {
    expect(__test__.curlTimeoutArgs(500)).toEqual([
      "--connect-timeout",
      "1",
      "--max-time",
      "1",
    ]);
    expect(__test__.curlTimeoutArgs(125_000)).toEqual([
      "--connect-timeout",
      "20",
      "--max-time",
      "125",
    ]);
  });

  it("times out long-running fallback commands", async () => {
    await expect(
      __test__.runCommandCapture("bash", ["-lc", "sleep 5"], { timeoutMs: 50 }),
    ).rejects.toThrow("timed out after 50ms");
  });

  it("prepares the current-link parent separately from the bundle root", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const bundlesRoot = path.join(base, "project-host-bundles");
      const currentLink = path.join(base, "project-host-current", "current");
      const versionDir = path.join(bundlesRoot, "v1");
      const result = await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink,
      } as any);

      expect(result).toMatchObject({
        artifact: "project-host",
        status: "updated",
        version: "v1",
      });
      expect(fs.realpathSync(currentLink)).toBe(versionDir);
      expect(fs.readFileSync(path.join(versionDir, "README.txt"), "utf8")).toBe(
        "project-host bundle\n",
      );
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("never activates a project-host from before persist volumes once the host committed to them", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      // what a persist server keeping histories in volumes records
      fs.mkdirSync(process.env.COCALC_DATA, { recursive: true });
      fs.writeFileSync(
        path.join(process.env.COCALC_DATA, "persist-volume-layout"),
        "{}\n",
      );
      const bundlesRoot = path.join(base, "project-host-bundles");
      const currentLink = path.join(base, "project-host-current", "current");
      // the test bundle has no dist/persist-volume.js
      const resolved = {
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir: path.join(bundlesRoot, "v1"),
        currentLink,
      } as any;
      await expect(__test__.downloadAndInstall(resolved)).rejects.toThrow(
        /refusing project-host v1/,
      );
      expect(fs.existsSync(currentLink)).toBe(false);
      // staging it changes nothing that runs
      await expect(
        __test__.downloadAndInstall({ ...resolved, activate: false }),
      ).resolves.toMatchObject({ status: "staged" });
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("serializes concurrent installs targeting the same current link", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const root = path.join(base, "project-host-bundles");
      const versionDir = path.join(root, "v1");
      const currentLink = path.join(root, "current");
      const resolved = {
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: served.url,
        stripComponents: 1,
        root,
        versionDir,
        currentLink,
      } as any;

      const results = await Promise.all([
        __test__.downloadAndInstall(resolved),
        __test__.downloadAndInstall(resolved),
      ]);

      expect(results.map(({ status }) => status).sort()).toEqual([
        "noop",
        "updated",
      ]);
      expect(fs.realpathSync(currentLink)).toBe(versionDir);
      expect(fs.readFileSync(path.join(versionDir, "README.txt"), "utf8")).toBe(
        "project-host bundle\n",
      );
      expect(
        fs.readdirSync(root).filter((name) => name.includes(".extract-")),
      ).toEqual([]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("reuses an existing immutable artifact version without replacing it", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const root = path.join(base, "project-host-bundles");
      const oldDir = path.join(root, "v0");
      const versionDir = path.join(root, "v1");
      const currentLink = path.join(root, "current");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, "README.txt"), "old\n");
      fs.writeFileSync(path.join(versionDir, "README.txt"), "existing\n");
      fs.symlinkSync(oldDir, currentLink);
      const inode = fs.statSync(versionDir).ino;

      const result = await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: "http://127.0.0.1:1/must-not-download.tar.xz",
        stripComponents: 1,
        root,
        versionDir,
        currentLink,
      } as any);

      expect(result).toEqual({
        artifact: "project-host",
        version: "v1",
        status: "updated",
      });
      expect(fs.realpathSync(currentLink)).toBe(versionDir);
      expect(fs.statSync(versionDir).ino).toBe(inode);
      expect(fs.readFileSync(path.join(versionDir, "README.txt"), "utf8")).toBe(
        "existing\n",
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("stages an immutable project-host artifact without changing current", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      const root = path.join(base, "project-host-bundles");
      const oldDir = path.join(root, "v0");
      const versionDir = path.join(root, "v1");
      const currentLink = path.join(root, "current");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, "README.txt"), "old\n");
      fs.writeFileSync(path.join(versionDir, "README.txt"), "staged\n");
      fs.symlinkSync(oldDir, currentLink);

      const result = await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: "http://127.0.0.1:1/must-not-download.tar.xz",
        stripComponents: 1,
        root,
        versionDir,
        currentLink,
        activate: false,
      } as any);

      expect(result).toEqual({
        artifact: "project-host",
        version: "v1",
        status: "staged",
      });
      expect(fs.realpathSync(currentLink)).toBe(oldDir);
      expect(fs.readFileSync(path.join(versionDir, "README.txt"), "utf8")).toBe(
        "staged\n",
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("fails closed instead of replacing an empty immutable artifact version", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const root = path.join(base, "project-host-bundles");
      const oldDir = path.join(root, "v0");
      const versionDir = path.join(root, "v1");
      const currentLink = path.join(root, "current");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, "README.txt"), "old\n");
      fs.symlinkSync(oldDir, currentLink);

      await expect(
        __test__.downloadAndInstall({
          artifact: "project-host",
          canonicalArtifact: "project-host",
          version: "v1",
          url: "http://127.0.0.1:1/must-not-download.tar.xz",
          stripComponents: 1,
          root,
          versionDir,
          currentLink,
        } as any),
      ).rejects.toThrow("refusing to replace empty immutable artifact version");
      expect(fs.realpathSync(currentLink)).toBe(oldDir);
      expect(fs.readdirSync(versionDir)).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("activates a validated container runtime against existing sqlite state", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-runtime-test-"));
    const archivePath = createContainerRuntimeArchive(base);
    const served = await serveFile(archivePath);
    try {
      const runtimeRoot = path.join(base, "container-runtime");
      const currentLink = path.join(runtimeRoot, "current");
      const runtimeDir = path.join(base, "run");
      fs.mkdirSync(runtimeRoot, { recursive: true });
      fs.mkdirSync(runtimeDir);
      installFakeExistingPodman(currentLink);
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_CONTAINER_RUNTIME_ROOT = runtimeRoot;
      process.env.COCALC_CONTAINER_RUNTIME_CURRENT = currentLink;
      process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;

      const result = await __test__.downloadAndInstall({
        artifact: "container-runtime",
        canonicalArtifact: "container-runtime",
        version: "5.8.2",
        url: served.url,
        stripComponents: 1,
        root: runtimeRoot,
        versionDir: path.join(runtimeRoot, "5.8.2"),
        currentLink,
      } as any);

      expect(result).toEqual({
        artifact: "container-runtime",
        version: "5.8.2",
        status: "updated",
      });
      expect(fs.realpathSync(currentLink)).toBe(
        path.join(runtimeRoot, "5.8.2"),
      );
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("rolls back a container runtime that cannot read existing state", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-runtime-test-"));
    const archivePath = createContainerRuntimeArchive(base, true);
    const served = await serveFile(archivePath);
    try {
      const runtimeRoot = path.join(base, "container-runtime");
      const currentLink = path.join(runtimeRoot, "current");
      const runtimeDir = path.join(base, "run");
      fs.mkdirSync(runtimeRoot, { recursive: true });
      fs.mkdirSync(runtimeDir);
      installFakeExistingPodman(currentLink);
      const previousTarget = fs.realpathSync(currentLink);
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_CONTAINER_RUNTIME_ROOT = runtimeRoot;
      process.env.COCALC_CONTAINER_RUNTIME_CURRENT = currentLink;
      process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;

      await expect(
        __test__.downloadAndInstall({
          artifact: "container-runtime",
          canonicalArtifact: "container-runtime",
          version: "broken",
          url: served.url,
          stripComponents: 1,
          root: runtimeRoot,
          versionDir: path.join(runtimeRoot, "broken"),
          currentLink,
        } as any),
      ).rejects.toThrow("was rolled back");
      expect(fs.realpathSync(currentLink)).toBe(previousTarget);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("activates a container runtime whose bundled pasta matches its manifest", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-runtime-test-"));
    const archivePath = createContainerRuntimeArchive(base, false, {
      version: "2026_10_02.cba3570",
      reports: "2026_10_02.cba3570",
    });
    const served = await serveFile(archivePath);
    try {
      const runtimeRoot = path.join(base, "container-runtime");
      const currentLink = path.join(runtimeRoot, "current");
      const runtimeDir = path.join(base, "run");
      fs.mkdirSync(runtimeRoot, { recursive: true });
      fs.mkdirSync(runtimeDir);
      installFakeExistingPodman(currentLink);
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_CONTAINER_RUNTIME_ROOT = runtimeRoot;
      process.env.COCALC_CONTAINER_RUNTIME_CURRENT = currentLink;
      process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;
      const versionDir = path.join(runtimeRoot, "with-pasta");

      const result = await __test__.downloadAndInstall({
        artifact: "container-runtime",
        canonicalArtifact: "container-runtime",
        version: "with-pasta",
        url: served.url,
        stripComponents: 1,
        root: runtimeRoot,
        versionDir,
        currentLink,
      } as any);

      expect(result.status).toBe("updated");
      expect(fs.realpathSync(currentLink)).toBe(versionDir);
      expect(fs.statSync(path.join(versionDir, "bin", "pasta")).isFile()).toBe(
        true,
      );
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a container runtime whose bundled pasta reports another version", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-runtime-test-"));
    const archivePath = createContainerRuntimeArchive(base, false, {
      version: "2026_10_02.cba3570",
      reports: "0.0~git20240220.1e6f92b",
    });
    const served = await serveFile(archivePath);
    try {
      const runtimeRoot = path.join(base, "container-runtime");
      const currentLink = path.join(runtimeRoot, "current");
      const runtimeDir = path.join(base, "run");
      fs.mkdirSync(runtimeRoot, { recursive: true });
      fs.mkdirSync(runtimeDir);
      installFakeExistingPodman(currentLink);
      const previousTarget = fs.realpathSync(currentLink);
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_CONTAINER_RUNTIME_ROOT = runtimeRoot;
      process.env.COCALC_CONTAINER_RUNTIME_CURRENT = currentLink;
      process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;

      await expect(
        __test__.downloadAndInstall({
          artifact: "container-runtime",
          canonicalArtifact: "container-runtime",
          version: "wrong-pasta",
          url: served.url,
          stripComponents: 1,
          root: runtimeRoot,
          versionDir: path.join(runtimeRoot, "wrong-pasta"),
          currentLink,
        } as any),
      ).rejects.toThrow("pasta version mismatch");
      expect(fs.realpathSync(currentLink)).toBe(previousTarget);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("quiesces running containers before a CNI to Netavark migration", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-runtime-test-"));
    const archivePath = createContainerRuntimeArchive(base);
    const served = await serveFile(archivePath);
    try {
      const runtimeRoot = path.join(base, "container-runtime");
      const currentLink = path.join(runtimeRoot, "current");
      const runtimeDir = path.join(base, "run");
      fs.mkdirSync(runtimeRoot, { recursive: true });
      fs.mkdirSync(runtimeDir);
      installFakeExistingPodman(currentLink, { running: true });
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_CONTAINER_RUNTIME_ROOT = runtimeRoot;
      process.env.COCALC_CONTAINER_RUNTIME_CURRENT = currentLink;
      process.env.COCALC_PODMAN_RUNTIME_DIR = runtimeDir;

      await expect(
        __test__.downloadAndInstall({
          artifact: "container-runtime",
          canonicalArtifact: "container-runtime",
          version: "5.8.2",
          url: served.url,
          stripComponents: 1,
          root: runtimeRoot,
          versionDir: path.join(runtimeRoot, "5.8.2"),
          currentLink,
        } as any),
      ).resolves.toEqual({
        artifact: "container-runtime",
        version: "5.8.2",
        status: "updated",
      });
      expect(fs.realpathSync(currentLink)).toBe(
        path.join(runtimeRoot, "5.8.2"),
      );
      expect(
        fs.existsSync(
          path.join(
            process.env.COCALC_DATA,
            "project-runtime-maintenance.json",
          ),
        ),
      ).toBe(false);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it("prunes old version directories after switching current", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const bundlesRoot = path.join(base, "project-host-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      for (const version of [
        "v01",
        "v02",
        "v03",
        "v04",
        "v05",
        "v06",
        "v07",
        "v08",
        "v09",
        "v10",
        "v11",
        "v12",
      ]) {
        const dir = path.join(bundlesRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.txt"), `${version}\n`);
      }
      const currentLink = path.join(bundlesRoot, "current");
      fs.symlinkSync(path.join(bundlesRoot, "v12"), currentLink);
      const versionDir = path.join(bundlesRoot, "v13");
      await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v13",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink,
      } as any);

      const versions = fs
        .readdirSync(bundlesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "current")
        .map((entry) => entry.name)
        .sort();
      expect(versions).toEqual([
        "v04",
        "v05",
        "v06",
        "v07",
        "v08",
        "v09",
        "v10",
        "v11",
        "v12",
        "v13",
      ]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("removes the downloaded archive once it is extracted", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const downloads = path.join(base, "data", "cache", "software-downloads");
      const bundlesRoot = path.join(base, "project-host-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      const versionDir = path.join(bundlesRoot, "v1");
      await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v1",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink: path.join(bundlesRoot, "current"),
      } as any);
      expect(fs.readFileSync(path.join(versionDir, "README.txt"), "utf8")).toBe(
        "project-host bundle\n",
      );
      expect(fs.readdirSync(downloads)).toEqual([]);

      // A failed install does not leave its archive behind either.
      await expect(
        __test__.downloadAndInstall({
          artifact: "project-host",
          canonicalArtifact: "project-host",
          version: "v2",
          url: served.url,
          sha256: "0".repeat(64),
          stripComponents: 1,
          root: bundlesRoot,
          versionDir: path.join(bundlesRoot, "v2"),
          currentLink: path.join(bundlesRoot, "current"),
        } as any),
      ).rejects.toThrow("sha256 mismatch");
      expect(fs.readdirSync(downloads)).toEqual([]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("sweeps archives left by earlier installs, sparing recent ones", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-downloads-"));
    try {
      const now = Date.now();
      const write = (name: string, ageMs: number) => {
        const file = path.join(root, name);
        fs.writeFileSync(file, "x");
        const t = new Date(now - ageMs);
        fs.utimesSync(file, t, t);
      };
      write("tools-old.tar.xz", 30 * 24 * 3600_000);
      write("project-old.tar.xz", 7 * 3600_000);
      write("tools-downloading-now.tar.xz", 60_000);
      write("notes.txt", 30 * 24 * 3600_000);
      fs.mkdirSync(path.join(root, "dir.tar.xz"));
      expect(await __test__.removeStaleDownloads(root, now)).toBe(2);
      expect(fs.readdirSync(root).sort()).toEqual([
        "dir.tar.xz",
        "notes.txt",
        "tools-downloading-now.tar.xz",
      ]);
      expect(
        await __test__.removeStaleDownloads(path.join(root, "missing"), now),
      ).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("respects env-configured project-host retention counts", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_PROJECT_HOST_RETENTION_COUNT = "5";
      const bundlesRoot = path.join(base, "project-host-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      for (const version of ["v01", "v02", "v03", "v04", "v05", "v06"]) {
        const dir = path.join(bundlesRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.txt"), `${version}\n`);
      }
      const currentLink = path.join(bundlesRoot, "current");
      fs.symlinkSync(path.join(bundlesRoot, "v06"), currentLink);
      const versionDir = path.join(bundlesRoot, "v07");
      await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v07",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink,
      } as any);

      const versions = fs
        .readdirSync(bundlesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "current")
        .map((entry) => entry.name)
        .sort();
      expect(versions).toEqual(["v03", "v04", "v05", "v06", "v07"]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("retains additional recent versions while within the byte budget", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      const bundlesRoot = path.join(base, "project-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      const versions = ["bundle-1", "bundle-2", "bundle-3", "bundle-4"];
      let when = Date.parse("2026-04-19T00:00:00.000Z");
      for (const version of versions) {
        const dir = path.join(bundlesRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "payload.bin"), Buffer.alloc(1024));
        fs.utimesSync(dir, when / 1000, when / 1000);
        when += 1000;
      }
      const currentLink = path.join(bundlesRoot, "current");
      fs.symlinkSync(path.join(bundlesRoot, "bundle-4"), currentLink);
      const desiredDir = path.join(bundlesRoot, "bundle-5");
      fs.mkdirSync(desiredDir, { recursive: true });
      fs.writeFileSync(
        path.join(desiredDir, "payload.bin"),
        Buffer.alloc(1024),
      );
      fs.utimesSync(desiredDir, when / 1000, when / 1000);

      await __test__.pruneVersionDirs({
        root: bundlesRoot,
        currentLink,
        desiredDir,
        keep: 2,
        maxBytes: 3072,
      });

      const retained = fs
        .readdirSync(bundlesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      expect(retained).toEqual(["bundle-3", "bundle-4", "bundle-5"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("preserves protected versions even when they exceed the byte budget", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      const toolsRoot = path.join(base, "tools");
      fs.mkdirSync(toolsRoot, { recursive: true });
      const versions = ["tools-1", "tools-2", "tools-3", "tools-4"];
      let when = Date.parse("2026-04-19T01:00:00.000Z");
      for (const version of versions) {
        const dir = path.join(toolsRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "payload.bin"), Buffer.alloc(1024));
        fs.utimesSync(dir, when / 1000, when / 1000);
        when += 1000;
      }
      const currentLink = path.join(toolsRoot, "current");
      fs.symlinkSync(path.join(toolsRoot, "tools-4"), currentLink);
      const desiredDir = path.join(toolsRoot, "tools-5");
      fs.mkdirSync(desiredDir, { recursive: true });
      fs.writeFileSync(
        path.join(desiredDir, "payload.bin"),
        Buffer.alloc(1024),
      );
      fs.utimesSync(desiredDir, when / 1000, when / 1000);

      await __test__.pruneVersionDirs({
        root: toolsRoot,
        currentLink,
        desiredDir,
        keep: 2,
        maxBytes: 2048,
        protectedVersions: ["tools-1"],
      });

      const retained = fs
        .readdirSync(toolsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      expect(retained).toEqual(["tools-1", "tools-4", "tools-5"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("extracts runtime artifact versions from live mountinfo, including deleted mounts", () => {
    const mountinfo = [
      "757 766 8:1 /opt/cocalc/tools/1778766667334//deleted /opt/cocalc/bin2 ro,relatime - ext4 /dev/root rw",
      "756 766 8:1 /opt/cocalc/tools/1778766667335\\040(deleted) /opt/cocalc/bin2 ro,relatime - ext4 /dev/root rw",
      "758 766 8:1 /opt/cocalc/project-bundles/1778766568480//deleted /opt/cocalc/project-bundle ro,relatime - ext4 /dev/root rw",
      "759 766 8:1 /opt/cocalc/tools/current /not-a-runtime-version ro,relatime - ext4 /dev/root rw",
      "760 766 8:1 /opt/cocalc/tools/.download /ignored ro,relatime - ext4 /dev/root rw",
    ].join("\n");

    expect(
      __test__.extractMountedArtifactVersionsFromMountinfo(
        mountinfo,
        "/opt/cocalc/tools",
      ),
    ).toEqual(["1778766667334", "1778766667335"]);
    expect(
      __test__.extractMountedArtifactVersionsFromMountinfo(
        mountinfo,
        "/opt/cocalc/project-bundles",
      ),
    ).toEqual(["1778766568480"]);
  });

  it("preserves live-mounted runtime artifact versions when sqlite references are stale", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      const toolsRoot = path.join(base, "tools");
      const procRoot = path.join(base, "proc");
      fs.mkdirSync(toolsRoot, { recursive: true });
      for (const version of ["tools-1", "tools-2", "tools-3", "tools-4"]) {
        const dir = path.join(toolsRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "payload.bin"), Buffer.alloc(1024));
      }
      const currentLink = path.join(toolsRoot, "current");
      fs.symlinkSync(path.join(toolsRoot, "tools-4"), currentLink);
      const desiredDir = path.join(toolsRoot, "tools-5");
      fs.mkdirSync(desiredDir, { recursive: true });
      fs.writeFileSync(
        path.join(desiredDir, "payload.bin"),
        Buffer.alloc(1024),
      );

      const pidDir = path.join(procRoot, "1234");
      fs.mkdirSync(pidDir, { recursive: true });
      fs.writeFileSync(
        path.join(pidDir, "mountinfo"),
        `757 766 8:1 ${toolsRoot}/tools-1//deleted /opt/cocalc/bin2 ro,relatime - ext4 /dev/root rw\n`,
      );

      const protectedVersions = await __test__.listLiveMountedArtifactVersions(
        toolsRoot,
        procRoot,
      );
      expect(protectedVersions).toEqual(["tools-1"]);

      await __test__.pruneVersionDirs({
        root: toolsRoot,
        currentLink,
        desiredDir,
        keep: 2,
        maxBytes: 2048,
        protectedVersions,
      });

      const retained = fs
        .readdirSync(toolsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      expect(retained).toEqual(["tools-1", "tools-4", "tools-5"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("can protect every installed tools version while containers are running", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    try {
      const toolsRoot = path.join(base, "tools");
      fs.mkdirSync(toolsRoot, { recursive: true });
      for (const version of ["tools-1", "tools-2", "tools-3", "tools-4"]) {
        const dir = path.join(toolsRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "payload.bin"), Buffer.alloc(1024));
      }
      fs.mkdirSync(path.join(toolsRoot, ".download"));
      fs.symlinkSync(
        path.join(toolsRoot, "tools-4"),
        path.join(toolsRoot, "current"),
      );
      const protectedVersions =
        await __test__.listInstalledArtifactVersions(toolsRoot);
      expect(protectedVersions).toEqual([
        "tools-1",
        "tools-2",
        "tools-3",
        "tools-4",
      ]);

      const desiredDir = path.join(toolsRoot, "tools-5");
      fs.mkdirSync(desiredDir, { recursive: true });
      fs.writeFileSync(
        path.join(desiredDir, "payload.bin"),
        Buffer.alloc(1024),
      );
      await __test__.pruneVersionDirs({
        root: toolsRoot,
        currentLink: path.join(toolsRoot, "current"),
        desiredDir,
        keep: 1,
        protectedVersions,
      });

      const retained = fs
        .readdirSync(toolsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
      expect(retained).toEqual([
        "tools-1",
        "tools-2",
        "tools-3",
        "tools-4",
        "tools-5",
      ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("preserves referenced project bundle versions when pruning", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      process.env.COCALC_LITE_SQLITE_FILENAME = ":memory:";
      closeDatabase();
      const bundlesRoot = path.join(base, "project-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      for (const version of [
        "bundle-1",
        "bundle-2",
        "bundle-3",
        "bundle-4",
        "bundle-5",
      ]) {
        const dir = path.join(bundlesRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.txt"), `${version}\n`);
      }
      upsertProject({
        project_id: "project-1",
        state: "running",
        project_bundle_version: "bundle-2",
      });
      const currentLink = path.join(bundlesRoot, "current");
      fs.symlinkSync(path.join(bundlesRoot, "bundle-5"), currentLink);
      const versionDir = path.join(bundlesRoot, "bundle-6");
      await __test__.downloadAndInstall({
        artifact: "project-bundle",
        canonicalArtifact: "project",
        version: "bundle-6",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink,
      } as any);

      const versions = fs
        .readdirSync(bundlesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "current")
        .map((entry) => entry.name)
        .sort();
      expect(versions).toEqual(["bundle-2", "bundle-5", "bundle-6"]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("preserves host-agent rollback versions for project-host pruning", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-test-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      fs.mkdirSync(process.env.COCALC_DATA, { recursive: true });
      fs.writeFileSync(
        path.join(process.env.COCALC_DATA, "host-agent-state.json"),
        JSON.stringify(
          {
            project_host: {
              last_known_good_version: "v02",
              pending_rollout: {
                target_version: "v13",
                previous_version: "v03",
                started_at: "2026-04-19T00:00:00.000Z",
                deadline_at: "2026-04-19T00:10:00.000Z",
              },
            },
          },
          null,
          2,
        ),
      );
      const bundlesRoot = path.join(base, "project-host-bundles");
      fs.mkdirSync(bundlesRoot, { recursive: true });
      for (const version of [
        "v01",
        "v02",
        "v03",
        "v04",
        "v05",
        "v06",
        "v07",
        "v08",
        "v09",
        "v10",
        "v11",
        "v12",
      ]) {
        const dir = path.join(bundlesRoot, version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.txt"), `${version}\n`);
      }
      const currentLink = path.join(bundlesRoot, "current");
      fs.symlinkSync(path.join(bundlesRoot, "v12"), currentLink);
      const versionDir = path.join(bundlesRoot, "v13");
      await __test__.downloadAndInstall({
        artifact: "project-host",
        canonicalArtifact: "project-host",
        version: "v13",
        url: served.url,
        stripComponents: 1,
        root: bundlesRoot,
        versionDir,
        currentLink,
      } as any);

      const versions = fs
        .readdirSync(bundlesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== "current")
        .map((entry) => entry.name)
        .sort();
      expect(versions).toEqual([
        "v02",
        "v03",
        "v06",
        "v07",
        "v08",
        "v09",
        "v10",
        "v11",
        "v12",
        "v13",
      ]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("artifact download and checksum run outside the project-host process", () => {
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  function wrapCommand(binDir: string, name: string, marker: string): void {
    const real = execFileSync("sh", ["-c", `command -v ${name}`])
      .toString()
      .trim();
    const wrapper = path.join(binDir, name);
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\necho called >> ${JSON.stringify(marker)}\nexec ${JSON.stringify(real)} "$@"\n`,
    );
    fs.chmodSync(wrapper, 0o755);
  }

  function inProcessSha256(file: string): string {
    return require("node:crypto")
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
  }

  it("downloads with curl and hashes with sha256sum", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      const binDir = path.join(base, "bin");
      fs.mkdirSync(binDir);
      const curlMarker = path.join(base, "curl-called");
      const shaMarker = path.join(base, "sha256sum-called");
      wrapCommand(binDir, "curl", curlMarker);
      wrapCommand(binDir, "sha256sum", shaMarker);
      process.env.PATH = `${binDir}:${originalPath}`;
      const dest = path.join(base, "downloads", "artifact.tar.xz");
      await __test__.downloadToFile(served.url, dest);
      expect(fs.readFileSync(dest)).toEqual(fs.readFileSync(archivePath));
      expect(fs.existsSync(curlMarker)).toBe(true);
      expect(await __test__.sha256File(dest)).toBe(inProcessSha256(dest));
      expect(fs.existsSync(shaMarker)).toBe(true);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("falls back to in-process download and hash without curl or sha256sum", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      const emptyBin = path.join(base, "empty-bin");
      fs.mkdirSync(emptyBin);
      process.env.PATH = emptyBin;
      const dest = path.join(base, "downloads", "artifact.tar.xz");
      await __test__.downloadToFile(served.url, dest);
      expect(fs.readFileSync(dest)).toEqual(fs.readFileSync(archivePath));
      expect(await __test__.sha256File(dest)).toBe(inProcessSha256(dest));
    } finally {
      process.env.PATH = originalPath;
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  function fakeCommand(binDir: string, name: string, script: string): void {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`);
    fs.chmodSync(file, 0o755);
  }

  it("does not fall back to fetch when curl fails for another reason", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    try {
      const binDir = path.join(base, "bin");
      fs.mkdirSync(binDir);
      // writes a partial file to the -o path, then fails like a timeout
      fakeCommand(
        binDir,
        "curl",
        'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then echo partial > "$2"; fi; shift; done; exit 28',
      );
      process.env.PATH = `${binDir}:${originalPath}`;
      const downloads = path.join(base, "downloads");
      const dest = path.join(downloads, "artifact.tar.xz");
      await expect(__test__.downloadToFile(served.url, dest)).rejects.toThrow();
      // no partial archive at dest, and the temporary file is removed
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.readdirSync(downloads)).toEqual([]);
    } finally {
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("ignores ~/.curlrc and downloads file:// URLs", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    const archivePath = createArchive(base);
    const originalHome = process.env.HOME;
    try {
      const home = path.join(base, "home");
      fs.mkdirSync(home);
      // read without -q, this makes every download fail
      fs.writeFileSync(path.join(home, ".curlrc"), "max-filesize = 1\n");
      process.env.HOME = home;
      const dest = path.join(base, "downloads", "artifact.tar.xz");
      await __test__.downloadToFile(`file://${archivePath}`, dest);
      expect(fs.readFileSync(dest)).toEqual(fs.readFileSync(archivePath));
      expect(__test__.curlDownloadArgs(1000, "/d", "u")[0]).toBe("-q");
    } finally {
      process.env.HOME = originalHome;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("fails closed on a sha256sum error or unexpected output", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    try {
      const file = path.join(base, "artifact.tar.xz");
      fs.writeFileSync(file, "data");
      const binDir = path.join(base, "bin");
      fs.mkdirSync(binDir);
      process.env.PATH = `${binDir}:${originalPath}`;
      fakeCommand(binDir, "sha256sum", "echo broken >&2; exit 1");
      await expect(__test__.sha256File(file)).rejects.toThrow("broken");
      fakeCommand(binDir, "sha256sum", 'echo "not-a-digest  $2"');
      await expect(__test__.sha256File(file)).rejects.toThrow(
        "unexpected sha256sum output",
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps two installs of the same version with a shared download cache apart", async () => {
    // Two install roots (different current links, so no shared lock) share
    // the download cache. The first install is held at its checksum until
    // the second has finished and cleaned up; with one shared archive path
    // the second's cleanup removed the first's archive.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    const archivePath = createArchive(base);
    const served = await serveFile(archivePath);
    const release = path.join(base, "release");
    let first: Promise<any> | undefined;
    try {
      process.env.COCALC_DATA = path.join(base, "data");
      const binDir = path.join(base, "bin");
      fs.mkdirSync(binDir);
      const holding = path.join(base, "first-holding");
      const real = execFileSync("sh", ["-c", "command -v sha256sum"])
        .toString()
        .trim();
      fakeCommand(
        binDir,
        "sha256sum",
        `if mkdir ${JSON.stringify(holding)} 2>/dev/null; then while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.05; done; fi\nexec ${JSON.stringify(real)} "$@"`,
      );
      process.env.PATH = `${binDir}:${originalPath}`;
      const sha256 = inProcessSha256(archivePath);
      const resolvedFor = (name: string) => {
        const root = path.join(base, name);
        return {
          artifact: "project-host",
          canonicalArtifact: "project-host",
          version: "v1",
          url: served.url,
          sha256,
          stripComponents: 1,
          root,
          versionDir: path.join(root, "v1"),
          currentLink: path.join(root, "current"),
        } as any;
      };
      let firstSettled = false;
      first = __test__.downloadAndInstall(resolvedFor("root-a")).finally(() => {
        firstSettled = true;
      });
      // fail fast if the first install ends before reaching its checksum
      const waitUntil = Date.now() + 30_000;
      while (
        !fs.existsSync(holding) &&
        !firstSettled &&
        Date.now() < waitUntil
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(fs.existsSync(holding)).toBe(true);
      const second = await __test__.downloadAndInstall(resolvedFor("root-b"));
      fs.writeFileSync(release, "");
      const firstResult = await first;
      expect([firstResult.status, second.status]).toEqual([
        "updated",
        "updated",
      ]);
      const downloads = path.join(base, "data", "cache", "software-downloads");
      expect(fs.readdirSync(downloads)).toEqual([]);
    } finally {
      // never leave the first install waiting on the wrapper
      fs.writeFileSync(release, "");
      await first?.catch(() => {});
      await served.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("fails a download that the server rejects", async () => {
    const server = http.createServer((_, res) => {
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cocalc-upgrade-io-"));
    try {
      const address = server.address() as { port: number };
      await expect(
        __test__.downloadToFile(
          `http://127.0.0.1:${address.port}/missing.tar.xz`,
          path.join(base, "artifact.tar.xz"),
        ),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
