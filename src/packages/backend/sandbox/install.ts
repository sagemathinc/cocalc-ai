/*
Download a ripgrep or fd binary for the operating system

This supports x86_64/arm64 linux & macos

This assumes tar is installed.

NOTE: There are several npm modules that purport to install ripgrep.  We do not use
https://www.npmjs.com/package/@vscode/ripgrep because it is not properly maintained,
e.g.,
  - security vulnerabilities: https://github.com/microsoft/ripgrep-prebuilt/issues/48
  - not updated to a major new release without a good reason: https://github.com/microsoft/ripgrep-prebuilt/issues/38

NOTE: there is a linux program "upx", which can be run on any of these binaries,
which makes them self-extracting executables.
The binaries become less than half their size, but startup time is typically
increased to about 100ms to do the decompression every time.  We're not currently
using this, but it could be useful in some contexts, maybe.   The main value in
these programs isn't that they are small, but that:

- they are all statically linked, so run anywhere (e.g., in any container)
- they are fast (newer, in rust/go) often using parallelism well
*/

import { arch, platform } from "os";
import { split } from "@cocalc/util/misc";
import { execFileSync, execSync } from "child_process";
import { executeCode } from "@cocalc/backend/execute-code";
import { writeFile, stat, unlink, mkdir, chmod } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
// using old version of pkg-dir because of nextjs :-(
import { sync as packageDirectorySync } from "pkg-dir";
import getLogger from "@cocalc/backend/logger";
import { matchesBinarySha256 } from "./binary-integrity";

const logger = getLogger("files:sandbox:install");

const SYSTEM_BIN_PATH = "/opt/cocalc/tools/current";
const INSTALL_MAX_RETRIES = 3;
const INSTALL_RETRY_DELAY_MS = 2000;

function hasBinary(dir: string | undefined, name: string): boolean {
  if (!dir) return false;
  try {
    return existsSync(join(dir, name));
  } catch {
    return false;
  }
}

function resolveBinPath(): string {
  const envPath = process.env.COCALC_BIN_PATH;
  if (envPath) {
    return envPath;
  }
  if (
    hasBinary(SYSTEM_BIN_PATH, "rg") &&
    hasBinary(SYSTEM_BIN_PATH, "fd") &&
    hasBinary(SYSTEM_BIN_PATH, "jq")
  ) {
    return SYSTEM_BIN_PATH;
  }
  return join(
    packageDirectorySync(__dirname) ?? "/tmp",
    "node_modules",
    ".bin",
  );
}

// Prefer explicit override so tests/bundled environments can point to the
// correct toolchain even when package resolution lands elsewhere.
const binPath = resolveBinPath();
const systemBinPathInUse =
  !process.env.COCALC_BIN_PATH && binPath === SYSTEM_BIN_PATH;

const overridePlatform = process.env.COCALC_TOOL_PLATFORM;
const overrideArch = process.env.COCALC_TOOL_ARCH;

function effectivePlatform(): NodeJS.Platform {
  return (overridePlatform as NodeJS.Platform) ?? platform();
}

function normalizeArch(value: string): string {
  switch (value) {
    case "amd64":
    case "x86_64":
      return "x64";
    case "aarch64":
      return "arm64";
    default:
      return value;
  }
}

function isCrossBuild(): boolean {
  if (overridePlatform && overridePlatform !== platform()) {
    return true;
  }
  if (overrideArch && normalizeArch(overrideArch) !== arch()) {
    return true;
  }
  return false;
}

function effectiveArch(): string {
  return normalizeArch(overrideArch ?? arch());
}

// Install companions first and the CLI last, after verifying the complete set.
const CODEX_BINARIES = ["codex-code-mode-host", "bwrap", "codex"] as const;
type CodexBinary = (typeof CODEX_BINARIES)[number];
type CodexArch = "x64" | "arm64";

// Official upstream release archives (github.com/openai/codex, tag
// rust-v<VERSION>, the musl builds), pinned by archive and executable hash.
// GitHub's published asset digests match the archive hashes.
const CODEX_RELEASE_SHA256: Record<CodexArch, Record<CodexBinary, string>> = {
  x64: {
    bwrap: "7fea0a2cca5be1448fb729457e26c96c2486ffb27ddea19fac0aebf0a959943e",
    codex: "9f2e6e3cc1979d74c262aab702db9c1140d3c7480594e7bc02955544ccd24619",
    "codex-code-mode-host":
      "637c7ff464ad1fc2bc5f21cafb4ceef4a638f9d247f762b754d295bb10faa61d",
  },
  arm64: {
    bwrap: "030656aeb4d3677a26d38635f664e34ac23d0e3cb41fca50a851eb608b771a6b",
    codex: "a85c2cbc13783d191e1828c2474e86099a6d9350dddff42aa5fd88b6d07c39cc",
    "codex-code-mode-host":
      "7cfb7a5aa5d80639a0986cb1b4efc12c73468aaf5cf8dbf381c4c1badb60305b",
  },
};

// The version string can't tell a tampered build from the release; verify
// the matched set of executables.
const CODEX_BINARY_SHA256: Record<CodexArch, Record<CodexBinary, string>> = {
  x64: {
    bwrap: "da9054d94cd60449bc998be430706ccd9d3fb8a1fcde0df86cbf134150e2848a",
    codex: "fd23df981d9e8453e0ce40dd40017ea0d171bc46d78e47dde3ce793ee31d9d63",
    "codex-code-mode-host":
      "ce6427e9edfadc3bf1fbc0c60b4724eff534e4dabd1193185897c87ce5838da8",
  },
  arm64: {
    bwrap: "0d784834f1674ff02aee25b42f2cbcfd27c5305863806cd6475d0eac8e33c378",
    codex: "873b852e63cd9f3b0fb7da3f7429c74ab5fd8a5b0fb84f8d227f517da031415a",
    "codex-code-mode-host":
      "27b20a221a2a90f86771caa3d7a0856134ab7ccd8a6415a597bb78683200ac86",
  },
};

function getCodexArch(): CodexArch {
  if (effectivePlatform() !== "linux") {
    throw Error(`unsupported codex platform ${effectivePlatform()}`);
  }
  const currentArch = effectiveArch();
  if (currentArch !== "x64" && currentArch !== "arm64") {
    throw Error(`unsupported codex arch ${currentArch}`);
  }
  return currentArch;
}

function getCodexTargetTriple(currentArch: CodexArch): string {
  return `${currentArch === "x64" ? "x86_64" : "aarch64"}-unknown-linux-musl`;
}

// Each archive holds one executable named <binary>-<target triple>.
function getCodexReleaseMemberName(
  binary: CodexBinary,
  currentArch: CodexArch,
): string {
  return `${binary}-${getCodexTargetTriple(currentArch)}`;
}

function getCodexReleaseAssetName(
  binary: CodexBinary,
  currentArch: CodexArch,
): string {
  return `${getCodexReleaseMemberName(binary, currentArch)}.tar.gz`;
}

function getCodexBinaryPath(binary: CodexBinary): string {
  return binary === "bwrap"
    ? join(binPath, "codex-resources", binary)
    : join(binPath, binary);
}

// License texts shipped with the upstream Codex binaries (Apache-2.0 for
// Codex, LGPL-2.0+ for the bundled bubblewrap), from the commit that tag
// rust-v<VERSION> points to. Update with VERSION.
const CODEX_SOURCE_COMMIT = "fcff6f6317b59220fa4a928b10c8f75cc706960d";
const CODEX_LICENSE_FILES = [
  {
    path: "LICENSE",
    name: "LICENSE",
    sha256: "d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc",
  },
  {
    path: "NOTICE",
    name: "NOTICE",
    sha256: "9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915",
  },
  {
    path: "codex-rs/vendor/bubblewrap/COPYING",
    name: "BUBBLEWRAP-COPYING",
    sha256: "b7993225104d90ddd8024fd838faf300bea5e83d91203eab98e29512acebd69c",
  },
] as const;

function getCodexLicenseDir(): string {
  return join(binPath, "..", "share", "licenses", "codex");
}

// Download and verify the license texts next to the binaries, before any
// installed file is replaced.
function getCodexLicenseFetchScript(): string[] {
  const licenseDir = getCodexLicenseDir();
  const sourceBase = `https://raw.githubusercontent.com/openai/codex/${CODEX_SOURCE_COMMIT}`;
  return [
    `mkdir -p "${licenseDir}"`,
    ...CODEX_LICENSE_FILES.flatMap(({ path, name, sha256 }) => [
      `curl -fL "${sourceBase}/${path}" -o "${licenseDir}/${name}.tmp"`,
      `printf '%s  %s\\n' "${sha256}" "${licenseDir}/${name}.tmp" | sha256sum -c -`,
    ]),
  ];
}

function getCodexLicenseInstallScript(version: string): string[] {
  const licenseDir = getCodexLicenseDir();
  return [
    ...CODEX_LICENSE_FILES.flatMap(({ name }) => [
      `chmod 0644 "${licenseDir}/${name}.tmp"`,
      `mv "${licenseDir}/${name}.tmp" "${licenseDir}/${name}"`,
    ]),
    `printf '%s\\n' 'OpenAI Codex ${version} (official upstream binaries: codex, codex-code-mode-host, bwrap)' 'Source: https://github.com/openai/codex/tree/${CODEX_SOURCE_COMMIT}' 'Binaries: https://github.com/openai/codex/releases/tag/rust-v${version}' 'bwrap is bubblewrap (LGPL-2.0-or-later); upstream source reference: https://github.com/openai/codex/tree/${CODEX_SOURCE_COMMIT}/codex-rs/vendor/bubblewrap' 'The binaries are upstream release assets; that they were built from this source was not independently verified.' > "${licenseDir}/SOURCE"`,
    `chmod 0644 "${licenseDir}/SOURCE"`,
  ];
}

function getCodexInstallScript(version: string): string {
  const releaseBase = `https://github.com/openai/codex/releases/download/rust-v${version}`;
  const currentArch = getCodexArch();
  const binaries = CODEX_BINARIES;
  const paths = Object.fromEntries(
    binaries.map((binary) => [binary, getCodexBinaryPath(binary)]),
  );
  const archives = Object.fromEntries(
    binaries.map((binary) => [binary, `${paths[binary]}.tar.gz.tmp`]),
  );
  const downloads = binaries.flatMap((binary) => {
    const assetName = getCodexReleaseAssetName(binary, currentArch);
    return [
      `curl -fL "${releaseBase}/${assetName}" -o "${archives[binary]}"`,
      `printf '%s  %s\\n' "${CODEX_RELEASE_SHA256[currentArch][binary]}" "${archives[binary]}" | sha256sum -c -`,
      `tar -xzOf "${archives[binary]}" "${getCodexReleaseMemberName(binary, currentArch)}" > "${paths[binary]}.tmp"`,
      `printf '%s  %s\\n' "${CODEX_BINARY_SHA256[currentArch][binary]}" "${paths[binary]}.tmp" | sha256sum -c -`,
    ];
  });
  return [
    `mkdir -p "${join(binPath, "codex-resources")}"`,
    `rm -f ${binaries.map((binary) => `"${paths[binary]}.tmp" "${archives[binary]}"`).join(" ")}`,
    ...downloads,
    ...getCodexLicenseFetchScript(),
    `rm -f ${binaries.map((binary) => `"${archives[binary]}"`).join(" ")}`,
    `chmod a+x ${binaries.map((binary) => `"${paths[binary]}.tmp"`).join(" ")}`,
    ...binaries.map((binary) => `mv "${paths[binary]}.tmp" "${paths[binary]}"`),
    ...getCodexLicenseInstallScript(version),
  ].join(" && ");
}

// CoCalc's rustic fork (https://github.com/sagemathinc/rustic), built by its
// release workflow from the tagged commit. Pin the archive and the binary.
const RUSTIC_VERSION = "0.11.4-cocalc.3";
const RUSTIC_SHA256 = {
  x64: {
    archive: "5de00ee802607bd04344a4522e9019ce476de7596dc102e5c003e47ef5e35654",
    binary: "b1817c8fd11d0ef9fc5a1c5982622958eaf92a91d2cc126f43ac528846b60a44",
  },
  arm64: {
    archive: "d129e708e98597f96838f0a7c143183cdbb12a3db4616a32c65c28734f5e7740",
    binary: "6f6c8c8685a33747de172075909427692c0147229691265936718cbfd18f4f53",
  },
} as const;

function rusticArch(): keyof typeof RUSTIC_SHA256 {
  const currentArch = effectiveArch();
  if (currentArch !== "x64" && currentArch !== "arm64") {
    throw Error(`unsupported rustic arch ${currentArch}`);
  }
  return currentArch;
}

// Verify the downloaded archive and the extracted binary before replacing the
// installed rustic; any mismatch fails the install and leaves it untouched.
// `expected` is a parameter only so tests can exercise the checks with local
// fixtures; production always uses the pinned RUSTIC_SHA256.
export function getRusticInstallScript(
  expected: { archive: string; binary: string } = RUSTIC_SHA256[rusticArch()],
): string {
  const currentArch = rusticArch();
  const releaseArch = currentArch === "x64" ? "x86_64" : "arm64";
  const archive = `rustic-v${RUSTIC_VERSION}-linux-${releaseArch}.tar.gz`;
  const releaseBase = `https://github.com/sagemathinc/rustic/releases/download/v${RUSTIC_VERSION}`;
  const target = join(binPath, "rustic");
  return [
    "set -eu",
    'tmp="$(mktemp -d)"',
    "trap 'rm -rf \"$tmp\"' EXIT",
    `curl -fL "${releaseBase}/${archive}" -o "$tmp/${archive}"`,
    `printf '%s  %s\\n' "${expected.archive}" "$tmp/${archive}" | sha256sum -c -`,
    `tar -xzf "$tmp/${archive}" -C "$tmp" rustic`,
    `printf '%s  %s\\n' "${expected.binary}" "$tmp/rustic" | sha256sum -c -`,
    `mkdir -p "${binPath}"`,
    `install -m 0755 "$tmp/rustic" "${target}.tmp"`,
    `mv "${target}.tmp" "${target}"`,
  ].join("; ");
}

const BLIT_VERSION = "0.55.1";
const BLIT_LICENSE_SHA256 =
  "bd48ff0dc768d8a2425e852d1f242be474b00f4f9a0d982a007ce4f89d5691fa";
const OPENH264_CRATE_VERSION = "0.9.7";
const OPENH264_CRATE_SHA256 =
  "75a8867e48183bbd9147380227448c065fe456eb30b0ebc68929809c36c30985";
const BLIT_SHA256 = {
  arm64: "6e49a9c58a344d8018603ce3d1aea208acf4954e9086a53035cc2d3572e0eb36",
  x64: "95964bc0d1ad61c8c1cb5755fd06f341a3365ddb985477e108ebc84e0bcacb9d",
} as const;

const XWAYLAND_SATELLITE_VERSION = "v0.8.2";
const XWAYLAND_SATELLITE_RELEASE = "v0.8.2-cocalc.2";
const XWAYLAND_SATELLITE_SHA256 = {
  arm64: "5ce4ebee0df7ba2f7e43d5533f2c0b0c9f41043d63a618faf1099f3299b64872",
  x64: "8989aee33baf15f4e73e4c7f68aacadf218978e1282108cb66c5ca97bda58b4c",
} as const;

function graphicalToolArch(): keyof typeof BLIT_SHA256 {
  const currentArch = effectiveArch();
  if (currentArch !== "x64" && currentArch !== "arm64") {
    throw Error(`unsupported graphical tool arch ${currentArch}`);
  }
  return currentArch;
}

function getBlitInstallScript(): string {
  const currentArch = graphicalToolArch();
  const releaseArch = currentArch === "x64" ? "x86_64" : "aarch64";
  const archive = `blit_${BLIT_VERSION}_linux_${releaseArch}.tar.gz`;
  const releaseBase = `https://github.com/indent-com/blit/releases/download/v${BLIT_VERSION}`;
  const licenseUrl =
    "https://raw.githubusercontent.com/indent-com/blit/05002b31cbe429b3198b528e3cb2a0f6a068c750/LICENSE";
  const openh264Archive = `openh264-sys2-${OPENH264_CRATE_VERSION}.crate`;
  const openh264Url = `https://static.crates.io/crates/openh264-sys2/${openh264Archive}`;
  const prefix = join(binPath, "..");
  const licenseDir = join(prefix, "share", "licenses", "blit");
  const target = join(binPath, "blit");
  return [
    "set -eu",
    'tmp="$(mktemp -d)"',
    "trap 'rm -rf \"$tmp\"' EXIT",
    `curl -fL "${releaseBase}/${archive}" -o "$tmp/${archive}"`,
    `printf '%s  %s\\n' "${BLIT_SHA256[currentArch]}" "$tmp/${archive}" | sha256sum -c -`,
    `mkdir -p "${binPath}" "${licenseDir}"`,
    `tar -xzf "$tmp/${archive}" -C "$tmp" bin/blit`,
    `curl -fL "${licenseUrl}" -o "$tmp/LICENSE"`,
    `printf '%s  %s\\n' "${BLIT_LICENSE_SHA256}" "$tmp/LICENSE" | sha256sum -c -`,
    `install -m 0644 "$tmp/LICENSE" "${licenseDir}/LICENSE"`,
    `curl -fL "${openh264Url}" -o "$tmp/${openh264Archive}"`,
    `printf '%s  %s\\n' "${OPENH264_CRATE_SHA256}" "$tmp/${openh264Archive}" | sha256sum -c -`,
    `tar -xzf "$tmp/${openh264Archive}" -C "$tmp" "openh264-sys2-${OPENH264_CRATE_VERSION}/upstream/LICENSE"`,
    `install -m 0644 "$tmp/openh264-sys2-${OPENH264_CRATE_VERSION}/upstream/LICENSE" "${licenseDir}/OPENH264-LICENSE"`,
    `printf '%s\\n' 'Blit ${BLIT_VERSION} (non-GPL OpenH264 build)' 'Source: https://github.com/indent-com/blit/tree/05002b31cbe429b3198b528e3cb2a0f6a068c750' 'Binary: ${releaseBase}/${archive}' 'OpenH264 source crate: ${openh264Url}' > "${licenseDir}/SOURCE"`,
    `install -m 0755 "$tmp/bin/blit" "${target}"`,
  ].join("; ");
}

function getXwaylandSatelliteInstallScript(): string {
  const currentArch = graphicalToolArch();
  const releaseArch = currentArch === "x64" ? "x86_64" : "aarch64";
  const archive = `xwayland-satellite-${XWAYLAND_SATELLITE_VERSION}-linux-${releaseArch}.tar.xz`;
  const archiveRoot = archive.slice(0, -".tar.xz".length);
  const releaseBase = `https://github.com/sagemathinc/xwayland-satellite-builds/releases/download/${XWAYLAND_SATELLITE_RELEASE}`;
  const prefix = join(binPath, "..");
  const licenseDir = join(prefix, "share", "licenses", "xwayland-satellite");
  const target = join(binPath, "xwayland-satellite");
  return [
    "set -eu",
    'tmp="$(mktemp -d)"',
    "trap 'rm -rf \"$tmp\"' EXIT",
    `curl -fL "${releaseBase}/${archive}" -o "$tmp/${archive}"`,
    `printf '%s  %s\\n' "${XWAYLAND_SATELLITE_SHA256[currentArch]}" "$tmp/${archive}" | sha256sum -c -`,
    `mkdir -p "${binPath}" "${licenseDir}"`,
    `tar -xJf "$tmp/${archive}" -C "$tmp"`,
    `install -m 0644 "$tmp/${archiveRoot}/share/licenses/xwayland-satellite/LICENSE" "${licenseDir}/LICENSE"`,
    `install -m 0644 "$tmp/${archiveRoot}/share/licenses/xwayland-satellite/SOURCE" "${licenseDir}/SOURCE"`,
    `install -m 0755 "$tmp/${archiveRoot}/bin/xwayland-satellite" "${target}"`,
  ].join("; ");
}

interface Spec {
  nonFatal?: boolean; // true if failure to install is non-fatal
  VERSION?: string;
  BASE?: string;
  binary?: string;
  path: string;
  stripComponents?: number;
  pathInArchive?: () => string;
  skip?: string[];
  script?: () => string;
  platforms?: string[];
  fix?: string;
  url?: () => string;
  // if given, a bash shell line to run whose LAST output
  // (split by whitespace) is the version
  getVersion: string;
}

export const SPEC = {
  rg: {
    // See https://github.com/BurntSushi/ripgrep/releases
    VERSION: "14.1.1",
    BASE: "https://github.com/BurntSushi/ripgrep/releases/download",
    binary: "rg",
    path: join(binPath, "rg"),
    getVersion: "rg --version | head -n 1 | awk '{ print $2 }'",
    url: () =>
      `${SPEC.rg.BASE}/${SPEC.rg.VERSION}/ripgrep-${SPEC.rg.VERSION}-${getOS()}.tar.gz`,
    pathInArchive: () =>
      `ripgrep-${SPEC.rg.VERSION}-${getOS()}/${SPEC.rg.binary}`,
  },
  fd: {
    // See https://github.com/sharkdp/fd/releases
    VERSION: "v10.2.0",
    getVersion: `fd --version | awk '{print "v"$2}'`,
    BASE: "https://github.com/sharkdp/fd/releases/download",
    binary: "fd",
    path: join(binPath, "fd"),
  },
  jq: {
    // See https://github.com/jqlang/jq/releases
    VERSION: "jq-1.8.1",
    getVersion: "jq --version",
    BASE: "https://github.com/jqlang/jq/releases/download",
    binary: "jq",
    path: join(binPath, "jq"),
    platforms: ["linux", "darwin"],
    script: () => {
      const platformName =
        effectivePlatform() === "darwin" ? "macos" : effectivePlatform();
      const archName = effectiveArch() === "x64" ? "amd64" : effectiveArch();
      const url = `${SPEC.jq.BASE}/${SPEC.jq.VERSION}/jq-${platformName}-${archName}`;
      return `curl -fL "${url}" -o "${SPEC.jq.path}" && chmod a+x "${SPEC.jq.path}"`;
    },
  },
  dust: {
    // See https://github.com/bootandy/dust/releases
    VERSION: "v1.2.3",
    getVersion: `dust --version | awk '{print "v"$2}'`,
    BASE: "https://github.com/bootandy/dust/releases/download",
    binary: "dust",
    path: join(binPath, "dust"),
    // github binaries exists for x86 mac only, which is dead - in homebrew.
    platforms: ["linux"],
  },
  ouch: {
    // See https://github.com/ouch-org/ouch/releases
    VERSION: "0.6.1",
    getVersion: "ouch --version",
    BASE: "https://github.com/ouch-org/ouch/releases/download",
    binary: "ouch",
    path: join(binPath, "ouch"),
    // See https://github.com/ouch-org/ouch/issues/45; note that ouch is in home brew
    // for this platform.
    platforms: ["linux"],
    url: () => {
      const os = getOS();
      return `${SPEC.ouch.BASE}/${SPEC.ouch.VERSION}/ouch-${os}.tar.gz`;
    },
    pathInArchive: () => `ouch-${getOS()}/${SPEC.ouch.binary}`,
  },
  rustic: {
    // See https://github.com/sagemathinc/rustic/releases
    VERSION: RUSTIC_VERSION,
    getVersion: "rustic --version",
    binary: "rustic",
    path: join(binPath, "rustic"),
    platforms: ["linux"],
    script: () => getRusticInstallScript(),
  },
  restServer: {
    // See https://github.com/restic/rest-server/releases
    VERSION: "0.14.0",
    getVersion: "rest-server --version | awk '{print $2}'",
    BASE: "https://github.com/restic/rest-server/releases/download",
    binary: "rest-server",
    path: join(binPath, "rest-server"),
    platforms: ["linux"],
    stripComponents: 1,
    url: () => {
      const a = effectiveArch() === "x64" ? "amd64" : effectiveArch();
      return `${SPEC.restServer.BASE}/v${SPEC.restServer.VERSION}/rest-server_${SPEC.restServer.VERSION}_linux_${a}.tar.gz`;
    },
    pathInArchive: () =>
      `rest-server_${SPEC.restServer.VERSION}_linux_${effectiveArch() === "x64" ? "amd64" : effectiveArch()}/${SPEC.restServer.binary}`,
  },
  // sshpiper -- used by the project-host
  // See https://github.com/sagemathinc/sshpiper-binaries/releases
  sshpiper: {
    optional: false,
    desc: "sshpiper reverse proxy for sshd",
    path: join(binPath, "sshpiperd"),
    // this is what --version outputs and is the sha hash of HEAD:
    VERSION: "7fdd88982",
    getVersion: "sshpiperd --version | awk '{print $4}' | cut -c 1-9",
    script: () => {
      // this is the actual version in our release page
      const VERSION = "v1.5.0";
      const a = effectiveArch() == "x64" ? "amd64" : effectiveArch();
      return `curl -L https://github.com/sagemathinc/sshpiper-binaries/releases/download/${VERSION}/sshpiper-${VERSION}-${effectivePlatform()}-${a}.tar.xz | tar -xJ -C "${binPath}" --strip-components=1`;
    },
    url: () => {
      const VERSION = SPEC.sshpiper.VERSION;
      // https://github.com/sagemathinc/sshpiper-binaries/releases/download/v1.5.0/sshpiper-v1.5.0-darwin-amd64.tar.xz
      return `sshpiper-${VERSION}-${arch() == "x64" ? "amd64" : arch()}.tar.xz`;
    },
    BASE: "https://github.com/sagemathinc/sshpiper-binaries/releases",
  },
  // Official upstream portable (musl) binaries, including the matching
  // code-mode companion and bwrap.
  codex: {
    optional: false,
    desc: "codex",
    path: join(binPath, "codex"),
    getVersion: "codex --version | awk '{print $2}'",
    VERSION: "0.173.0",
    platforms: ["linux"],
    script: () => getCodexInstallScript(SPEC.codex.VERSION),
    BASE: "https://github.com/openai/codex/releases",
  },
  blit: {
    optional: false,
    desc: "Blit browser compositor",
    path: join(binPath, "blit"),
    getVersion: "blit --version | awk '{print $2}'",
    VERSION: BLIT_VERSION,
    platforms: ["linux"],
    script: getBlitInstallScript,
    BASE: "https://github.com/indent-com/blit/releases",
  },
  xwaylandSatellite: {
    optional: false,
    desc: "Xwayland compatibility bridge for Blit",
    path: join(binPath, "xwayland-satellite"),
    getVersion: "xwayland-satellite -version",
    VERSION: XWAYLAND_SATELLITE_VERSION,
    platforms: ["linux"],
    script: getXwaylandSatelliteInstallScript,
    BASE: "https://github.com/sagemathinc/xwayland-satellite-builds/releases",
  },
  btm: {
    optional: true,
    // See https://github.com/ClementTsang/bottom/releases
    VERSION: "0.11.1",
    getVersion: "btm --version",
    BASE: "https://github.com/ClementTsang/bottom/releases/download",
    platforms: ["linux"],
    binary: "btm",
    script: () => {
      const VERSION = SPEC.btm.VERSION;
      const url = `${SPEC.btm.BASE}/${VERSION}/bottom_${getOS()}.tar.gz`;
      return `curl -L ${url} | tar -xz -C ${binPath} btm`;
    },
    path: join(binPath, "btm"),
  },

  dropbear: {
    desc: "Dropbear Statically Linked SSH Server ",
    platforms: ["linux"],
    VERSION: "v2025.88",
    getVersion: "dropbear -V",
    path: join(binPath, "dropbear"),
    // we grab just the dropbear binary out of the release; we don't
    // need any of the others:
    script: () => {
      const archName = effectiveArch() === "x64" ? "x86_64" : "aarch64";
      return `curl -L https://github.com/sagemathinc/dropbear/releases/download/main/dropbear-${archName}-linux-musl.tar.xz | tar -xJ -C ${binPath} --strip-components=1 dropbear-${archName}-linux-musl/dropbear`;
    },
  },
  // See https://github.com/moparisthebest/static-curl/releases
  //
  // https://github.com/moparisthebest/static-curl/releases/download/v8.11.0/curl-amd64
  // https://github.com/moparisthebest/static-curl/releases/download/v8.11.0/curl-aarch64
  // This can be really *BAD* to install, due to required security certs
  curl: {
    optional: true,
    desc: "statically linked curl",
    path: join(binPath, "curl"),
    platforms: ["linux"],
    getVersion: "curl --version | head -n 1 | cut -f 2 -d ' '",
    VERSION: "8.11.0",
    script: () => {
      const a = arch() == "x64" ? "amd64" : "aarch64";
      return `curl -L https://github.com/moparisthebest/static-curl/releases/download/v${SPEC.curl.VERSION}/curl-${a} > ${join(binPath, "curl")} && chmod a+x ${join(binPath, "curl")}`;
    },
  },

  // See https://github.com/sagemathinc/bees-binaries/releases
  bees: {
    desc: "Bees dedup binary for Ubuntu with minimal deps",
    path: join(binPath, "bees"),
    platforms: ["linux"],
    VERSION: "2024-10-04a",
    // https://github.com/sagemathinc/bees-binaries/releases/download/2024-10-04a/bees-2024-10-04a-x86_64-linux-glibc.tar.xz
    script: () => {
      const a = effectiveArch() === "x64" ? "x86_64" : "aarch64";
      const name = `bees-${SPEC.bees.VERSION}-${a}-linux-glibc`;
      return `curl -L https://github.com/sagemathinc/bees-binaries/releases/download/${SPEC.bees.VERSION}/${name}.tar.xz | tar -xJ -C ${binPath} --strip-components=2 ${name}/bin/bees`;
    },
  },
};

export const rg = SPEC.rg.path;
export const fd = SPEC.fd.path;
export const jq = SPEC.jq.path;
export const dust = SPEC.dust.path;
export const rustic = SPEC.rustic.path;
export const restServer = SPEC.restServer.path;
export const ouch = SPEC.ouch.path;
export const sshpiper = SPEC.sshpiper.path;
export const blit = SPEC.blit.path;
export const xwaylandSatellite = SPEC.xwaylandSatellite.path;
export const btm = SPEC.btm.path;
export const dropbear = SPEC.dropbear.path;
export const curl = SPEC.curl.path;

type App = keyof typeof SPEC;

// https://github.com/sharkdp/fd/releases/download/v10.2.0/fd-v10.2.0-x86_64-unknown-linux-musl.tar.gz
// https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz

export async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function installedVersion(app: App): Promise<string | undefined> {
  const { path, getVersion } = SPEC[app] as Spec;
  if (!(await exists(path))) {
    return;
  }
  if (!getVersion) {
    return;
  }
  try {
    const { stdout, stderr } = await executeCode({
      verbose: true,
      command: getVersion,
      env: { ...process.env, PATH: binPath + ":/usr/bin:" + process.env.PATH },
    });
    const v = split(stdout + stderr)
      .slice(-1)[0]
      .trim();
    return v;
  } catch (err) {
    logger.debug("WARNING: issue getting version", { path, getVersion, err });
  }
  return;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function versions() {
  const v: { [app: string]: string | undefined } = {};
  await Promise.all(
    Object.keys(SPEC).map(async (app) => {
      v[app] = await installedVersion(app as App);
    }),
  );
  return v;
}

export async function alreadyInstalled(app: App) {
  const { path, VERSION } = SPEC[app] as Spec;
  if (!(await exists(path))) {
    return false;
  }
  if (app === "rustic") {
    // The version string can't tell a tampered or stock build from ours.
    if (
      !(await matchesBinarySha256(path, RUSTIC_SHA256[rusticArch()].binary))
    ) {
      return false;
    }
  }
  if (app === "codex") {
    const hashes = CODEX_BINARY_SHA256[getCodexArch()];
    for (const binary of CODEX_BINARIES) {
      if (
        !(await matchesBinarySha256(getCodexBinaryPath(binary), hashes[binary]))
      ) {
        return false;
      }
    }
    // An install from before the license texts were shipped is incomplete.
    for (const { name, sha256 } of CODEX_LICENSE_FILES) {
      if (
        !(await matchesBinarySha256(join(getCodexLicenseDir(), name), sha256))
      ) {
        return false;
      }
    }
    if (!(await exists(join(getCodexLicenseDir(), "SOURCE")))) {
      return false;
    }
  }
  if (isCrossBuild()) {
    return true;
  }
  const v = await installedVersion(app);
  if (v == null) {
    // no version info
    return app !== "codex";
  }
  return v == VERSION;
}

async function installOnce(app: App, spec: Spec) {
  const { script } = spec;
  if (script != null) {
    const s = script();
    console.log(`Running '${s}' in ${process.cwd()}`);
    if (!(await exists(process.cwd()))) {
      await mkdir(process.cwd(), { recursive: true });
    }

    try {
      execSync(s);
    } catch (err) {
      if (spec.fix) {
        console.warn(`BUILD OF ${app} FAILED: Suggested fix -- ${spec.fix}`);
      }
      throw err;
    }
    if (isCrossBuild()) {
      if (!(await exists(spec.path))) {
        throw Error(`failed to install ${app}`);
      }
    } else if (!(await alreadyInstalled(app))) {
      throw Error(`failed to install ${app}`);
    }
    return;
  }

  if (!(await exists(binPath))) {
    await mkdir(binPath, { recursive: true });
  }

  const url = getUrl(app);
  if (!url) {
    logger.debug("install: skipping ", app);
    return;
  }
  logger.debug("install", { app, url });
  // - 1. Fetch the tarball from the github url (using the fetch library)
  const response = await downloadFromGithub(url);
  const tarballBuffer = Buffer.from(await response.arrayBuffer());

  // - 2. Extract the file "rg" from the tarball to ${__dirname}/rg
  // The tarball contains this one file "rg" at the top level, i.e., for
  //   ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz
  // we have "tar tvf ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz" outputs
  //    ...
  //    ripgrep-14.1.1-x86_64-unknown-linux-musl/rg

  const { VERSION, binary, path, stripComponents = 1, pathInArchive } = spec;

  const archivePath =
    pathInArchive?.() ?? `${app}-${VERSION}-${getOS()}/${binary}`;

  const tmpFile = join(__dirname, `${app}-${VERSION}.tar.gz`);
  try {
    await writeFile(tmpFile, tarballBuffer);
    // sync is fine since this is run at *build time*.
    execFileSync("tar", [
      "xzf",
      tmpFile,
      `--strip-components=${stripComponents}`,
      `-C`,
      binPath,
      archivePath,
    ]);

    // - 3. Make the file executable
    await chmod(path, 0o755);
  } finally {
    try {
      await unlink(tmpFile);
    } catch {}
  }
}

export async function install(
  app?: App,
  { optional }: { optional?: boolean } = {},
) {
  if (systemBinPathInUse) {
    return;
  }
  if (!(await exists(binPath))) {
    await mkdir(binPath, { recursive: true });
  }
  if (app == null) {
    // @ts-ignore
    await Promise.all(
      Object.keys(SPEC)
        .filter((x) => optional || !SPEC[x].optional)
        .map((x) => install(x as App, { optional })),
    );
    return;
  }

  if (await alreadyInstalled(app)) {
    return;
  }

  const spec = SPEC[app] as Spec;

  if (
    spec.platforms != null &&
    !spec.platforms?.includes(effectivePlatform())
  ) {
    return;
  }

  try {
    for (let attempt = 1; attempt <= INSTALL_MAX_RETRIES + 1; attempt++) {
      try {
        await installOnce(app, spec);
        return;
      } catch (err) {
        if (attempt === INSTALL_MAX_RETRIES + 1) {
          throw err;
        }
        const waitMs = INSTALL_RETRY_DELAY_MS * attempt;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `Install of ${app} failed on attempt ${attempt}/${INSTALL_MAX_RETRIES + 1}: ${message}. Retrying in ${waitMs}ms (retry ${attempt}/${INSTALL_MAX_RETRIES}).`,
        );
        await delay(waitMs);
      }
    }
  } catch (err) {
    if (spec.nonFatal) {
      console.log(`WARNING: unable to install ${app}`, err);
    } else {
      throw err;
    }
  }
}

// Download from github, but aware of rate limits, the retry-after header, etc.
async function downloadFromGithub(url: string) {
  const maxRetries = 10;
  const baseDelay = 1000; // 1 second

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url);

      if (res.status === 429) {
        // Rate limit error
        if (attempt === maxRetries) {
          throw new Error("Rate limit exceeded after max retries");
        }

        const retryAfter = res.headers.get("retry-after");
        const delay = retryAfter
          ? parseInt(retryAfter) * 1000
          : baseDelay * Math.pow(2, attempt - 1); // Exponential backoff

        console.log(
          `Rate limited. Retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }
      return res;
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }

      const delay = baseDelay * Math.pow(2, attempt - 1);
      console.log(
        `Fetch ${url} failed. Retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw new Error("Should not reach here");
}

function getUrl(app: App) {
  const spec = SPEC[app] as Spec;
  if (spec.url != null) {
    return spec.url();
  }
  const { BASE, VERSION, skip } = spec;
  const os = getOS();
  if (skip?.includes(os)) {
    return "";
  }
  // very common pattern with rust cli tools:
  return `${BASE}/${VERSION}/${app}-${VERSION}-${os}.tar.gz`;
}

function getOS() {
  switch (effectivePlatform()) {
    case "linux":
      switch (effectiveArch()) {
        case "x64":
          return "x86_64-unknown-linux-musl";
        case "arm64":
          return "aarch64-unknown-linux-gnu";
        default:
          throw Error(`unsupported arch '${effectiveArch()}'`);
      }
    case "darwin":
      switch (effectiveArch()) {
        case "x64":
          return "x86_64-apple-darwin";
        case "arm64":
          return "aarch64-apple-darwin";
        default:
          throw Error(`unsupported arch '${effectiveArch()}'`);
      }
    default:
      throw Error(`unsupported platform '${effectivePlatform()}'`);
  }
}
