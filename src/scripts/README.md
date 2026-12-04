# CoCalc Scripts

This directory is for repository-level operator and developer scripts.

Keep new scripts in a named subdirectory with a README unless there is a strong
reason for a top-level entry point. Top-level scripts should be actively used,
documented, or referenced from code.

## Top-Level Entry Points

### Current Codex Release (0.173.0, official upstream)

CoCalc ships the official upstream Codex release from
[openai/codex](https://github.com/openai/codex/releases) (tag
`rust-v<version>`); it no longer builds or patches its own fork. The installer
in `backend/sandbox/install.ts` downloads the musl archives
`<binary>-<x86_64|aarch64>-unknown-linux-musl.tar.gz` for all three
executables (`codex`, `codex-code-mode-host` and `bwrap`), verifies each
archive and extracted executable against pinned SHA-256 hashes, and places
`bwrap` under `codex-resources/`, without replacing the system bubblewrap.

To upgrade: download the six archives of the new tag, check them against the
digests GitHub publishes for the release assets, extract each one, and update
`VERSION` and both hash tables in `install.ts` (plus the version in
`install-codex.test.ts` and `install.test.ts`).

### Legacy Codex Release Helpers (0.156.0)

The following helpers built and published CoCalc's former patched fork
(0.156.0). They are not used for upstream releases.

- `build-local-codex-binaries.sh`: build upstream Codex binaries locally or
  for one native Linux architecture.
- `publish-local-codex-binaries.sh`: publish Codex binary assets.
- `assemble-local-codex-manifest.cjs`: combine matching native build manifests.
- `check_doc_urls.py` and `check_doc_urls.skip`: documentation/link checker.
- `export-api-doc.ts`: export API documentation JSON.
- `run-ci.sh`: local full clean/build/test helper.

`build-local-codex-binaries.sh` defaults to portable musl binaries. Build each
architecture natively by setting `CODEX_BUILD_PLATFORM=linux-x64` or
`linux-arm64`; a portable two-architecture release intentionally cannot be
built with `CODEX_BUILD_PLATFORM=all`. The upstream musl setup helper installs
its build prerequisites, so run this only on a disposable build machine with
passwordless sudo and Zig 0.14.0 on PATH. The local build defaults to Codex
0.156.0 with the version-specific Linux TCP user-timeout patch and a
workspace-version-only lockfile correction in `patches/`. It removes the
patches on exit and can recover an interrupted prior run when those patches
are the only tracked changes. This restores the shared HTTP client's 300-second socket
timeout, configurable with
`CODEX_TCP_USER_TIMEOUT_MS` (a positive number of milliseconds). It is not a
total HTTP request deadline or an app-server notification timeout. Changes to
remote compaction deadlines do not establish that this transport mitigation
is unnecessary for other endpoints, including image generation.

The build manifest identifies the applied patch and libc target. Publication
fails unless all four Linux executables are musl binaries with no ELF
interpreter or shared-library dependencies. Building or publishing a candidate
does not change the sandbox installer pin or deploy it. Validate image
generation and compaction before promoting a candidate; normal installs
continue using the assets explicitly pinned in `backend/sandbox/install.ts`.

Collect both native output directories and their `manifest-linux-*.json`
files beneath the same version directory. The manually dispatched
`build-patched-codex.yml` workflow builds these on native x64 and ARM64 runners
and uploads `codex-musl-x64` and `codex-musl-arm64` artifacts. Extract both
archives into the same binaries directory, then run:

```sh
node src/scripts/assemble-local-codex-manifest.cjs /path/to/binaries/0.156.0
CODEX_RELEASE_TARGET=cocalc-v0.156.0 COCALC_CODEX_LOCAL_BIN_DIR=/path/to/binaries bash src/scripts/publish-local-codex-binaries.sh
```

Assembly rejects differing upstream commits, patches, toolchains, or libc
targets and records hashes of all four binaries. `CODEX_PUBLISH_RELEASE=1`
performs this assembly after a native build when both architectures have
already been collected. The default release tag is
`v0.156.0-cocalc-musl-1`; it preserves the earlier GNU release assets.
Publish the matching patched source branch to `sagemathinc/codex` before using
it as `CODEX_RELEASE_TARGET`, so the release source archive contains the fix.
After publication, update both archive and executable SHA-256 pins in
`backend/sandbox/install.ts` from the verified release artifacts.

## Active Product And Release Workflows

- `star/`: CoCalc Star release build, install, smoke, and public installer
  entry points.
- `star-poc/`: shared Star bootstrap/runtime implementation used by the
  current Star installer. The name is historical; do not delete it as a POC.
- `bay-systemd/`: systemd bay runtime scaffold and upgrade workflow, including
  `upgrade-bay-release.sh`.
- `control-plane-bundle/`: control-plane bundle build helper.
- `project-restore-drill/`: checkpointed remote-only canary drills that delete
  successfully verified projects and preserve attestations.

## Active Dev And QA Workflows

- `dev/`: local hub/lite daemons, smoke tests, benchmarks, and personal dev
  helpers.
- `bug-hunt/`: bug-hunting automation and tests.
- `install/`: small dependency installers used by dev/test flows.
- `patches/`: patches consumed by release/build scripts.

## Support Material

- `auth/`: authentication helper scripts.
- `postgresql/`: database maintenance snippets and notes.
- `skel/`: legacy skeleton shell files used as static inputs.
