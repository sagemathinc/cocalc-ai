# Cloud /home for managed VMs (sb-cloud on R2): design draft

Owner: @cocalc-dev-lite2. Partners: @sagebrush-gpu3 (integration, measurements, retention), @sagebrush-cloud-cli (CLI: #1006 static binary, #1007 --progress, #1008 session_token, #1009, #1011 repair-head), sec2 (credential path).
Credential design (sagebrush side): `sb-cloud-gpu-home-credentials.md` in the sagebrush coordinator's plans.

## Goal

A managed VM's /home lives in R2 (sb-cloud volumes), not on a provider volume. The VM's own disk is a working copy:

- restore on start;
- push on a timer;
- push before the server is deleted.

**A drive, not a backup** (William, Dec 18 2026, 11:06-11:11 AM PST: "\"cloud drive\" is a drive, not a backup. It should be modeled on Google Persistent Disks, not Google Cloud Storage."; "a fundamental property of a backup is that it should be in a different location than the data being backed up. Here we conflate things: the cloud drive _is_ the backup."). The user-facing text (approved by William): "Cloud drive is not backed up. It is saved about every 15 minutes and when the VM stops; if the VM is lost, changes since the last save can be lost. To back up data stored here, copy it periodically (via rsync) to your project's home directory or use your own backup solution (e.g., Backblaze)." It is shown in the Create VM form and the delete/Keep dialog, with a "Details" link to the user docs page `projects/cloud-drive` (src/packages/docs).

The aim is cheap storage (about $0.015/GB-month), no egress, and free movement between regions and providers when GPUs are scarce. Target: a university pilot on Feb 1. End-to-end on the dev site by Jan 10.

## Storage modes (create form, per VM)

1. **Cloud /home (sb-cloud)**: the new default for providers whose stop deletes the disk (Hyperstack, RunPod).
2. **Provider volume**: today's default, kept.
3. **Temporary /home**: built Dec 15, erased at every stop.

Cloud /home is built on the temporary /home mode, which already works on RunPod and Hyperstack:

- the VM has no provider volume, and `metadata.temporary_home` is recorded;
- each instance's SSH host key is pinned under its own alias.

Cloud mode adds one thing: the VM's /home has an sb-cloud volume set and is restored at start.

## Volumes

Each VM gets:

- `home`: read-write, restored first, holds the venv, notebooks and code. Required.
- `ckpt`: read-write, mounted at ~/ckpt. Restored in the background, pushed on its own timer. Optional.
- `base`: read-only, per course, mounted at ~/models/base, never pushed. Later.

**One writer per volume:** at most one running VM may be attached to a read-write volume. A row-level claim in the hub enforces it; exit 3 is only the backstop.

Data model: a new table `compute_cloud_volumes` in the owning bay's database.

- Fields: `id`, `vm_id` (nullable, so a volume can outlive or move between VMs), `owner_account_id`, `owning_bay_id`, `role` (home|ckpt|base), `bucket`, `prefix` (vols/<id>/), `password_enc`, `head_generation`, `head_snapshot`, `last_push_at`, `last_push_bytes`, `stored_bytes`, `state` (new, ready, error, deleting), `error`, and for Deletion `detached_from_vm_id`, `detached_at`, `delete_requested_at`, `delete_requested_by`, `delete_reason` (`vm-delete`, `volume-delete`, `account-delete` or `expired`), `cleanup_attempts`, `cleanup_next_at` and `cleanup_error`.
- `password_enc`: encryptSecretStorageValue with purpose `sb-cloud-volume:v1` and AAD = volume id + role + owning bay, so a copied ciphertext does not decrypt on another row.
- `stored_bytes` and `stored_bytes_at`: a push reports only the bytes it added. The total is the repository's size, `repository_bytes`, from the hub's daily retention run (see Retention policy).
- Retention: `retention_next_at`, `retention_last_at`, `retention_error`, `retention_blocked`. Kept volumes: `kept_by` (owner or system); `expires_at` and `expiry_notified_days` are legacy (always NULL now: kept volumes don't expire).
- Routing (multibay): `owning_bay_id` is the owning bay of the volume's VM (not the account's home bay), and the password's AAD binds that value. Minting, pushing and pulling happen at the bay that owns the VM.

## Worker lifecycle

**Start.** After the server answers SSH:

1. The bay mints R2 credentials scoped to each volume's prefixes (3 h TTL; 1 h for a periodic save's), from the parent key dedicated to VM /home. Every mint, failed mint and retirement is logged (`server/compute/cloud-home/credentials.ts`) with the access key id, parent key id, bucket, volume, role, VM, prefixes, permission, reason and expiry; never the secret or session token. A temporary credential can't be revoked alone: "retired" means the hub stopped using it and removed it from the VM, and it stays valid until its expiry unless the parent key is rotated.
2. Over SSH stdin, it writes the credentials and the volume password into `/dev/shm/sb-cloud/<role>/` (directories 0700, files 0600, owned by the account that runs `sb-cloud`). They're passed to `sb-cloud` by path, so `noexec` on `/dev/shm` doesn't matter.
   - Secrets must never touch a disk: the writer refuses unless the parent is `tmpfs`.
   - `/dev/shm` is world-writable, so anything on the VM could pre-create the directory or plant a symlink. The writer (`server/compute/cloud-home/vm-secrets.ts`, a small python3 program; `install` and shell redirection follow symlinks) therefore:
     - creates each level with a plain `mkdir` (never `-p`);
     - opens it with `O_DIRECTORY|O_NOFOLLOW` and requires, on the open descriptor, a directory owned by that account with mode exactly 0700. All later steps go through these descriptors, so nothing can be swapped in between the check and the write;
     - writes each file with `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600 under a temp name in the verified directory, then renames it into place;
     - refuses and reports on any failed check, never trying another path.
   - Tests run the real program against `/dev/shm`: a pre-created directory owned by another user, a symlinked top or role directory, a wrong mode, and a non-tmpfs parent are all refused.
   - Why not `/run`: on RunPod pods `/run` is part of the container's overlayfs root disk, and the unprivileged container can't mount a tmpfs. `/dev/shm` is tmpfs there (checked Dec 16, 2026 on the pinned PyTorch image). The same path and check are used on Hyperstack.
   - **Written before every `sb-cloud` run, in the same shell** (`withVmSecretsCommand`): restore (`init`, `status`, `pull`), periodic and "Save now" pushes, and the final save. The writer verifies each file after writing it (a plain file of the right account, 0600, the size written); if it refuses, `sb-cloud` doesn't run and the save fails with the writer's reason. Why: on systemd VMs (Hyperstack, Nebius) logind's default `RemoveIPC=yes` deletes a user's `/dev/shm` files seconds after the user's last session closed, and every worker command is an SSH session of its own. In the Dec 17, 2026 pilot rehearsal this emptied `/dev/shm` right after the restore, and every save while running failed ("can't read the credential file") until the final save rewrote them. As a second line, the bootstrap of a cloud /home VM with logind enables lingering for `user` (no IPC cleanup, effective at once) and adds `/etc/systemd/logind.conf.d/50-cocalc-keep-ipc.conf` with `RemoveIPC=no` (applies when logind next restarts; logind is not restarted).
   - Stop removes the directory before the server is deleted.
3. Install `sb-cloud`, pinned by sha256 (see "Installing sb-cloud" below): the hub sends its binary over the pinned SSH connection, and the VM checks the sha256 again before moving it into place.
4. Run `sb-cloud pull --to /home/user --progress --json` as `user` with `HOME=/var/lib/sb-cloud` and `SBCLOUD_NO_KEY_CACHE=1`, `home` first. Progress lines go to VM status: "Restoring /home: 3.1 of 30 GB, 170 MB/s".
5. Only after `home` is restored is the VM "ready": the project SSH entry is enabled and kernels may start.
   - If the pull fails, the VM must not become ready with an empty /home. The failed restore is recorded and counted on the home volume and is not retried on the same server; the VM is stopped (its server is deleted, so it isn't billed) with the reason, and the owner is notified. The VM list says "Restoring /home failed (N×), so the VM was stopped. Start it to retry."; a start clears the failure and retries the restore.
   - **The hub reads R2's HEAD itself** (`server/compute/cloud-home/hub-head.ts`): `sb-cloud status --json` run on the hub, with the hub's pinned sb-cloud, a read-only credential for the volume's two prefixes (reason `verify`, 15 min; minted once per volume and reused while it has more than 3 minutes left, retired when replaced or after a failed run) and the volume password, in files of a private directory on tmpfs removed afterwards (as for the retention run; see "sb-cloud on the hub"). Never the VM's word: a HEAD is pulled; an explicit "no HEAD" starts empty (refused if the hub recorded a save); anything else fails the restore. The HEAD the pull reports must be the one the hub read.
   - So a volume that was initialized before but has no `head_generation` (e.g. a first push committed in R2 whose record was lost) is pulled, not started empty.
   - **The first volume of a VM** is created under the VM's lock and row lock, only while the VM is still meant to run that server (desired running, same instance generation), no /home disposition was decided for it, and its account isn't deleted (`ensureCloudVolume`). A deletion committed first means no volume is created; one committed after finds the volume and shreds or keeps it. A restore is recorded only for a VM not being deleted.
6. `ckpt` restores in the background, into a staging directory (~/.ckpt-restoring), which is renamed to ~/ckpt only when its pull exits 0. Until then ~/ckpt doesn't exist, and the UI says "checkpoints restoring". This way a trainer can't write into, or rotate away, a half-restored tree.

**Installing sb-cloud** (`server/compute/cloud-home/lifecycle.ts`):

- The hub's binary is `COCALC_SB_CLOUD_BINARY`, or `<data>/sb-cloud/sb-cloud`. The hub sends it to a VM only if its sha256 is the pinned one; otherwise nothing is installed, the VM's start fails (the restore of /home fails, so the VM is stopped) and the error names the path, both hashes and the site setting. A binary replaced on the hub's disk is therefore never sent to VMs, which hold R2 credentials and volume passwords, without an admin's explicit pin. The hash is cached by path, size and mtime.
- **Current pin** (`SB_CLOUD_SHA256` in `lifecycle.ts`): `5112683665b4418ceee3ee0935cb3ef06fadf04d08e94a9f8baa15ecfb0a636c`, the static (musl) build of sagebrush-agent main `2a7cff2` (`cloud/`), built 2026-12-16.
- **Updating it:**
  1. Get the new binary from its release and check its sha256 (`sha256sum sb-cloud`) against the release's published sha256.
  2. Either set the site setting `managed_vm_home_sb_cloud_sha256` (Admin, Backups & Storage, Cloudflare R2) to that sha256 and install the binary at the path above, in either order: starts fail until both match. Or, for a release of CoCalc, change `SB_CLOUD_SHA256` and this paragraph, and clear the site setting.
  3. Start a cloud /home VM and check that /home is restored.
- An empty setting means the pin in the code; a setting that isn't 64 hex digits is an error, never ignored.
- **The hub runs the same binary** (the HEAD check of every restore and save, and retention): it must execute on the hub, so the hub's architecture must match the binary's (the pin names one static Linux build, for one architecture: a hub of another architecture can't run it, and the VMs and the hub then need builds that are pinned separately, which isn't supported yet), or every save and restore fails. The worker checks `sb-cloud --help` at its start (an error-level log line if it fails), and the launch health check "Managed VM cloud /home" shows it to admins with the reason.

**sb-cloud on the hub** (`server/compute/cloud-home/hub-run.ts`): it reads repository data that VMs can write, so it is contained:

- **Secrets on tmpfs:** each run's files go to a private directory (0700, named with the hub's pid) under `$XDG_RUNTIME_DIR` if that is the hub user's private tmpfs, else `/dev/shm/cocalc-sb-cloud-<uid>` (created 0700 and checked: a plain directory owned by the hub's user). Only if neither exists do they go to the temporary directory on disk, logged at error level and shown as a warning by the health check. Directories left by a hub that is gone are removed at the worker's start.
- **Dies with the hub:** each run is its own process group, killed as a group (abort, timeout, and every live run when the hub process exits). For a hub killed outright: `setpriv --pdeathsig KILL` (util-linux), which is enough only without a sandbox; with a sandbox, its argv must contain `--die-with-parent` as its own argument and the sandbox must apply it (a sandbox may fork sb-cloud, and pdeathsig doesn't follow a fork). Retention runs are refused otherwise (`hubSbCloudDiesWithHub`).
- **A static binary (required with the sandbox):** the documented wrapper binds only the binary, with no loader or libraries, so the hub's sb-cloud must be a static ELF (the musl build, static or static-pie) whenever `COCALC_SB_CLOUD_SANDBOX` is set. This isn't only for retention: every save's HEAD check and the restore decision run `sb-cloud status` through the sandbox (`hub-head.ts`). `checkHubSbCloud` reads the ELF program headers and, with a sandbox set, refuses a binary with a `PT_INTERP` (dynamically linked) or one that isn't an ELF executable, with a clear admin message (the health check is then critical and new cloud /home VMs are refused). A custom wrapper that provides a runtime may relax this only with its own review. The pinned build (`SB_CLOUD_SHA256` in `lifecycle.ts`, `5112683665b4…`) is static-pie (checked Dec 18 2026).
- **Resource limits, always:** `prlimit` with 4 h of CPU, 16 GB of address space, 2 GB per file and no core dumps (else the shell's `ulimit` for CPU, address space and cores).
- **Sandbox (required; operator-set):** `COCALC_SB_CLOUD_SANDBOX`, a JSON array of argv put before the binary. An environment variable, not a site setting: it is a command line the hub runs. Without it the hub refuses to run sb-cloud at all: every hub-side run fails, the launch health check is critical and new cloud /home VMs are refused. For development only, `COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1` runs it without one, shown by the health check as a warning ("WITHOUT a sandbox ... not for real users"); the health check otherwise names the sandbox command in use.
  - **What the sandbox must hide.** A read-only bind of `/` is not enough: it stops tampering, not theft. A compromised sb-cloud could still read everything the hub's user can (the hub's config and environment files, the site master key, other runs' and other bays' secrets) and send it out over the network it needs for R2. Give it only what a run needs: the binary and the TLS/DNS files read-only, the run's own private directory read-write, a fresh `/proc`, a minimal `/dev`, an empty `/tmp`; no home directory, no `/` bind; a different uid. Each run's directory is the parent of the `HOME` the hub sets for it (`HOME=<run dir>/home`; the `--help` check sets no `HOME` and needs no directory). The wrapper binds it only if it is one the hub makes on tmpfs (`/dev/shm/cocalc-sb-cloud-<uid>/cocalc-sb-cloud-…` or `/run/user/<uid>/cocalc-sb-cloud-…`): a hub that falls back to the temporary directory on disk is refused, as it should be before real users. Match against fixed paths: the hub passes sb-cloud an exact environment without `XDG_RUNTIME_DIR`, so a pattern built from it would match everything.
  - **Example** (bwrap; save as `/usr/local/bin/sb-cloud-sandbox`, mode 0755, and set `COCALC_SB_CLOUD_SANDBOX='["/usr/local/bin/sb-cloud-sandbox", "--die-with-parent"]'`; the flag is its own argument so the hub can see the run dies with it, and the wrapper refuses to run without it and passes it to bwrap):

    ```sh
    #!/bin/sh
    # $1 is --die-with-parent (from COCALC_SB_CLOUD_SANDBOX), $2 the sb-cloud
    # binary, the rest its arguments
    set -e
    if [ "$1" != --die-with-parent ]; then
      echo "sb-cloud-sandbox: the first argument must be --die-with-parent" >&2
      exit 1
    fi
    shift
    bin="$1"; shift
    run=/nonexistent
    # this run's private directory (the --help check sets no HOME)
    if [ -n "$HOME" ]; then
      run="$(dirname "$HOME")"
      # only a run directory the hub makes on tmpfs: never "/", a parent, or
      # anything else a strange HOME could name (it is bound read-write)
      case "$run" in
        *..*) echo "sb-cloud-sandbox: refusing run directory $run" >&2; exit 1 ;;
        /dev/shm/cocalc-sb-cloud-*/cocalc-sb-cloud-*-*) ;;
        /run/user/*/cocalc-sb-cloud-*-*) ;;
        *) echo "sb-cloud-sandbox: refusing run directory $run" >&2; exit 1 ;;
      esac
    fi
    # (the run's bind comes after --dev: a later mount of /dev would hide /dev/shm/...)
    exec bwrap --die-with-parent --new-session --unshare-all --share-net \
      --unshare-user --uid 65534 --gid 65534 \
      --ro-bind "$bin" "$bin" \
      --ro-bind /etc/ssl/certs /etc/ssl/certs \
      --ro-bind /etc/resolv.conf /etc/resolv.conf \
      --ro-bind /etc/hosts /etc/hosts \
      --proc /proc --dev /dev --tmpfs /tmp \
      --bind-try "$run" "$run" --chdir / \
      -- "$bin" "$@"
    ```

  - **Smoke test (per hub, before enabling retention):** `hub-run.ts` only checks that `--die-with-parent` is in the argv (any command with the literal passes), so this test is the evidence that a run can't outlive the hub or an abort. It builds the hub's real argv from the hub's own `COCALC_SB_CLOUD_SANDBOX` (`setpriv --pdeathsig`, `prlimit`, then that prefix, all one process, as `hub-run.ts` spawns it in its own session) and prints, before any trial, the `COCALC_SB_CLOUD_SANDBOX` value, the wrapper file's sha256, the effective argv and the stand-in with a STATIC stand-in for sb-cloud (`/bin/busybox` from `busybox-static`: the wrapper binds only the binary, so a dynamic `/usr/bin/sleep` can't run). Two trials: _hub death_ (a disposable parent, which spawned the run, is SIGKILLed) and _group abort_ (the OUTER run leader's process group is SIGKILLed, as `killGroup` does on an abort or timeout). In each, the stand-in is the _witness_: found by exact command line (a random, bounded sleep length, with no such process before the trial) among the trial's own descendants, exactly one, alive, and in a different session from the outer leader (bwrap's `--new-session`), which itself must be the leader of its own group and session. The kill target is never the witness. After the kill, the witness PID (with its start time, so a reused PID isn't mistaken for it) must be gone or a zombie. Any error, failed start, failed kill or check fails closed; PASS is printed only after both "started" and "gone" are proven. Save as `smoke.py` and run it as the hub's user with the hub's environment: `python3 smoke.py`. The overrides `SMOKE_ARGV`/`SMOKE_STAND` are refused unless `SMOKE_DEV=1`, and a development run prints "DEVELOPMENT RUN, NOT HUB EVIDENCE". If `/proc` is mounted with `hidepid`, other users' processes are hidden but the caller's own stay visible, so the test works as the hub's user; if reading a process's command line is ever refused, it stops with a clear FAIL (never a false PASS).

    ```python
    #!/usr/bin/env python3
    # The die-with-hub smoke test (docs/managed-vm-cloud-home.md): run as the hub's user, `python3 smoke.py`.
    # Exit 0 and two PASS lines only if both trials prove propagation; any error is a FAIL (exit 1).
    import json, os, secrets, signal, subprocess, sys, time

    import hashlib, shutil

    def hub_argv():
        """The argv hub-run.ts spawns: setpriv --pdeathsig, prlimit, then the hub's COCALC_SB_CLOUD_SANDBOX prefix."""
        sandbox = os.environ.get("COCALC_SB_CLOUD_SANDBOX", "")
        if not sandbox:
            fail("COCALC_SB_CLOUD_SANDBOX isn't set: run this with the hub's environment")
        prefix = json.loads(sandbox)
        if not (isinstance(prefix, list) and prefix and all(isinstance(x, str) and x for x in prefix)):
            fail("COCALC_SB_CLOUD_SANDBOX isn't a JSON array of strings")
        setpriv, prlimit = shutil.which("setpriv", path="/usr/bin:/bin"), shutil.which("prlimit", path="/usr/bin:/bin")
        if not setpriv or not prlimit: fail("setpriv or prlimit is missing")
        # (the wrapper as the hub's exec would find it: a bare name is looked up in the hub's PATH)
        wrapper = prefix[0] if "/" in prefix[0] else shutil.which(prefix[0], path=ENV["PATH"])
        if not wrapper: fail(f"the sandbox command {prefix[0]} isn't found in {ENV['PATH']}")
        return [setpriv, "--pdeathsig", "KILL", "--", prlimit, "--cpu=14400", "--as=17179869184",
                "--fsize=2147483648", "--core=0", "--", *prefix], sandbox, wrapper

    DEV = os.environ.get("SMOKE_DEV") == "1"  # development only: SMOKE_ARGV/SMOKE_STAND; never hub evidence
    STAND = ["/bin/busybox", "sleep"]  # (a dev run may replace it with SMOKE_STAND, parsed below)
    ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin"}  # as the hub's runs (hub-run.ts), and no HOME, as its --help check
    cleanup = []

    def fail(msg):
        # FAIL first, so no cleanup problem can hide it; then each cleanup on its own
        print(f"FAIL {msg}", flush=True)
        for pid, kind, start in cleanup:
            try:
                st = stat(pid)
                if st is None or st[4] != start:
                    continue  # gone, or the pid was reused: never signal a stale identity
                if kind == "group":
                    os.killpg(pid, signal.SIGKILL)
                else:
                    os.kill(pid, signal.SIGKILL)
            except Exception as e:
                print(f"cleanup of {pid} failed: {e!r}", flush=True)
        sys.exit(1)

    def stat(pid):
        """(ppid, pgid, sid, state, starttime) or None if gone"""
        try:
            s = open(f"/proc/{pid}/stat").read()
        except FileNotFoundError:
            return None
        f = s[s.rindex(")") + 2:].split()
        return int(f[1]), int(f[2]), int(f[3]), f[0], int(f[19])

    def cmdline(pid):
        try:
            return open(f"/proc/{pid}/cmdline", "rb").read().split(b"\0")[:-1]
        except (FileNotFoundError, ProcessLookupError):
            return None
        except PermissionError:
            fail("can't read /proc (mounted with hidepid?): run as a user that can see its own processes' command lines")

    def matches(want):
        w = [x.encode() for x in want]
        return [int(p) for p in os.listdir("/proc") if p.isdigit() and cmdline(int(p)) == w]

    def ancestors(pid):
        out = []
        while pid > 1:
            st = stat(pid)
            if st is None: break
            pid = st[0]; out.append(pid)
        return out

    def gone(pid, start):
        st = stat(pid)
        return st is None or st[4] != start or st[3] == "Z"

    def trial(kind):
        n = 300 + secrets.randbelow(600)  # seconds: bounded, and unique (checked below)
        want = STAND + [str(n)]
        if matches(want): fail(f"{kind}: a process already runs {' '.join(want)}")
        if kind == "hub-death":
            # a disposable parent that spawns the run as the hub does (its own session) and waits
            launcher = subprocess.Popen([sys.executable, "-c",
                "import subprocess,sys; subprocess.Popen(sys.argv[1:], start_new_session=True).wait()",
                *ARGV, *want], env=ENV)
            cleanup.append((launcher.pid, "pid", stat(launcher.pid)[4] if stat(launcher.pid) else -1))
        else:
            launcher = subprocess.Popen(ARGV + want, env=ENV, start_new_session=True)
            cleanup.append((launcher.pid, "group", stat(launcher.pid)[4] if stat(launcher.pid) else -1))
        witness = None
        for _ in range(100):
            m = [p for p in matches(want) if launcher.pid in ancestors(p)]
            if len(m) > 1: fail(f"{kind}: {len(m)} stand-ins")
            if m: witness = m[0]; break
            if launcher.poll() is not None: fail(f"{kind}: the run exited ({launcher.returncode}) before the stand-in started")
            time.sleep(0.1)
        if witness is None: fail(f"{kind}: the stand-in never started")
        wst = stat(witness)
        if wst is None or wst[3] == "Z": fail(f"{kind}: the stand-in isn't alive")
        cleanup.append((witness, "pid", wst[4]))
        # the outer run leader: the launcher's run (setpriv -> prlimit -> wrapper -> bwrap, one pid)
        outer = launcher.pid if kind == "group-abort" else next(
            (p for p in ancestors(witness) if stat(p) and stat(p)[0] == launcher.pid), None)
        if outer is None: fail(f"{kind}: no outer run leader")
        ost = stat(outer)
        if ost is None or not (ost[1] == outer and ost[2] == outer):
            fail(f"{kind}: the outer run {outer} isn't the leader of its own group and session")
        if wst[2] == outer: fail(f"{kind}: the stand-in is in the outer run's session (no --new-session): the trial would prove nothing")
        print(f"started {kind}: outer={outer} witness={witness} start={wst[4]} N={n}", flush=True)
        try:
            if kind == "hub-death": os.kill(launcher.pid, signal.SIGKILL)
            else: os.killpg(outer, signal.SIGKILL)
        except OSError as e:
            fail(f"{kind}: the kill failed: {e}")
        for _ in range(100):
            if gone(witness, wst[4]): break
            time.sleep(0.1)
        else:
            fail(f"{kind}: the stand-in {witness} survived")
        launcher.wait(timeout=10)
        cleanup.clear()
        print(f"PASS-{kind} outer={outer} witness={witness} N={n}", flush=True)

    try:
        if not DEV and ("SMOKE_ARGV" in os.environ or "SMOKE_STAND" in os.environ):
            fail("SMOKE_ARGV/SMOKE_STAND are for development only (SMOKE_DEV=1), never hub evidence")
        if DEV:
            ARGV, sandbox, wrapper = json.loads(os.environ["SMOKE_ARGV"]), "(development: SMOKE_ARGV)", None
            STAND = json.loads(os.environ.get("SMOKE_STAND", json.dumps(STAND)))
        else:
            ARGV, sandbox, wrapper = hub_argv()
        wsha = hashlib.sha256(open(wrapper, "rb").read()).hexdigest() if wrapper else "-"
        print(f"{'DEVELOPMENT RUN, NOT HUB EVIDENCE' if DEV else 'hub run'}", flush=True)
        print(f"COCALC_SB_CLOUD_SANDBOX={sandbox}", flush=True)
        print(f"wrapper sha256={wsha}", flush=True)
        print(f"argv={json.dumps(ARGV)}", flush=True)
        print(f"stand-in={json.dumps(STAND)}", flush=True)
        trial("hub-death")
        trial("group-abort")
    except SystemExit:
        raise
    except BaseException as e:
        fail(f"error: {e!r}")
    ```

    It must exit 0 and print `PASS-hub-death …` and `PASS-group-abort …`; the record must contain both PASS lines and no `FAIL` line. Checked in development (bwrap itself can't run there) with `SMOKE_DEV=1` and `SMOKE_ARGV`/`SMOKE_STAND` emulating the wrapper (`setsid -w` for `--new-session`, an inner `setpriv --pdeathsig` for `--die-with-parent`, `/bin/sleep` as the stand-in): both PASS; without the inner parent-death signal the hub-death trial FAILs ("survived"); with no new session it refuses to pass; with the wrapper missing it FAILs ("exited before the stand-in started"). Record the output, per hub, in the pilot checklist item below.

  - **Check it** before real users, as the hub's user: put a canary in the hub's config directory (`echo canary > <hub config dir>/sandbox-canary`) and run a static shell through the wrapper in place of sb-cloud, as the `--help` check does (no `HOME`, so no run directory is bound): `env -u HOME /usr/local/bin/sb-cloud-sandbox --die-with-parent /bin/busybox sh -c 'echo SENTINEL-OK; /bin/busybox ls /; /bin/busybox cat <hub config dir>/sandbox-canary && echo CANARY-READ || echo CANARY-HIDDEN'; echo "exit $?"` (Ubuntu's `busybox-static` provides a static `/bin/busybox`). It passes only if ALL hold: `exit 0`; `SENTINEL-OK` is printed (the inner shell ran: a wrapper refusal or a bwrap failure prints neither and fails the check); `ls /` lists the binds above (`bin`, `dev`, `etc`, `proc`, `tmp`) and nothing else (an empty listing fails); `CANARY-HIDDEN` is printed and neither `CANARY-READ` nor the canary's text is. Then remove the canary. Unprivileged user namespaces must be allowed for bwrap (on Ubuntu 24.04 `kernel.apparmor_restrict_unprivileged_userns=1` blocks them unless an AppArmor profile allows bwrap); `systemd-run` needs `--pipe --wait` and its own `-p` limits, since the limits above then apply to `systemd-run`, not to the unit. The health check runs `sb-cloud --help` through the sandbox.

**Safety rules (gpu3, Dec 15):**

- A volume is never pushed until its own pull has exited 0. This is tracked per volume in the worker, not per VM. A push from a half-restored tree would drop every file not yet pulled.
- The worker never passes `--force` to push or pull. A push from a folder without a completed pull has no base, so it exits 3 instead of overwriting HEAD with an empty or partial /home; `--force` would disable that.
- Each push's commit is confirmed, not just its exit 0: the `--json` HEAD is compared with the expected one, and then with R2's HEAD as the hub reads it (see Start); only then are `head_snapshot` and `head_generation` recorded. A mismatch, or a HEAD the hub can't read, is a failed save. The bytes a save added are still the VM's report (shown, and used by the storage cap's estimate until the next retention run measures the repository).

**While running:**

- Push every 15 minutes, per volume.
- Defer a timer save while a checkpoint is being written: the lock file `~/.cocalc-checkpoint-writing` (written by a TrainerCallback helper) exists, or files under ~/ckpt changed in the last 60 s. A save is deferred for at most 1 h; then it runs anyway (`timerPushDecision`). The owner's "Save /home now" is never deferred.
- Course templates recommend `save_total_limit >= 2`. Then a torn latest checkpoint is only an inconvenience, because the previous one still exists.
- A default exclude file covers ~/.cache/pip, uv and ~/.cache/huggingface. Once a course base volume exists, `HF_HOME` or the model path points at ~/models/base.
- Credentials: a periodic save reuses the last R2 credential minted for the VM (the worker keeps it in memory and writes it to the VM again with each run) while it has 30+ minutes left, and mints a new one (1 h TTL) otherwise. A failed save keeps it, unless the failure may be the credential's (expired, refused by R2, missing on the VM). A start and a final save always mint (3 h).
- **Storage cap** (site setting `managed_vm_home_max_volume_gb`, default 200 GB): a volume's estimated size is `stored_bytes` (the last retention run) plus what confirmed saves added since (`pushed_bytes_since_measured`). Above the cap, periodic and owner-requested saves are refused with an error on the volume; the final save before a stop still runs, so nothing is lost (and a stop is a way around the cap: the cap is a cost guard against runaway growth, not a limit on what a user may store).
- A periodic save's failure (including config, identity and shell setup) is recorded on the home volume, never as the VM's state.
- **Overdue saves are loud:** a running VM whose /home hasn't been saved successfully for more than two periodic intervals (30 minutes since the later of the last save and the restore; a save deferred for a checkpoint counts only after its hour) is flagged by the worker's sweep (`flagOverdueCloudHomeSaves`): `save_overdue` in `cloud_home_status` (a warning on the VM's row), the volume's error (unless a failed save already put its own there), an error-level log line and a `cloud_home_save_overdue` audit event (each at most every 15 minutes). The next successful save clears it.
- VM status shows "Saved N min ago (14 s, 120 MB new)" from the home volume's `last_push_at`, `last_push_ms` and `last_push_bytes` (the public VM object's `cloud_home_status`, which never carries the bucket, password or snapshot). It warns if the last save failed (`error`, `last_push_error_at`) or a running VM's last save is over 30 minutes old. A push that finds nothing new counts as a save that added 0 bytes.
- "Save /home now" (`compute.saveCloudHome`, `cocalc vm save <vm> [--wait]`) queues the same `cloud_home_save` work item as the 15-minute sweep. It dedupes only against a queued save, so a request made while a save runs runs after it. It is refused within 60 s of the last save attempt, successful or not ("... less than a minute ago; try again in N s"). Only for a running VM whose current server completed its restore of /home. Agents can't call it (the hub API requires an account).
  - Each request gets a number (`save_request_seq` on the home volume, returned as `cloud_home_save_seq`). A save covers every request made before it started reading /home: when it finishes it records `save_done_seq` and whether it succeeded (`save_done_ok`), both in `cloud_home_status`. `--wait` waits for `save_done_seq` to reach its request and reports that save's outcome, never just any change of `last_save_at` (e.g. a periodic save already running). The final save before a stop answers waiting requests too.
  - A queued periodic save that a request joined becomes the owner's: a waiting request makes any save the owner's, never deferred for a checkpoint.

**Stop** (by the user, by auto-stop, or by the budget):

0. **Only a stop that still holds acts.** Stop work carries the VM's stop schedule and instance generations it was decided for. Before anything is done, the worker re-reads the VM under the lock starts take, held only for that read: the VM must still be meant to be stopped or deleted, with the same generations. **The handoff:** after every preparation (credentials, context) and right before the user is quiesced, the same check and the `stopping` transition are one locked step (`updateComputeVmIf`), never held through the quiesce and push. A start committed before it cancels the stop with nothing done to the server; a start after it no longer cancels it: the save and the server's deletion go on, and the VM starts again afterwards (the post-stop transition sees it is meant to run). A start accepted meanwhile bumps the stop generation and marks queued stop work done ("superseded by a start"), so a slow retry queued earlier, or the stop of a start given up on, does nothing to a VM the owner started again, or to a server since replaced.
1. **Quiesce.** The user's SSH keys in `/etc/ssh/authorized_keys.d/user` are replaced by the hub's controller key only, and every process of the user outside the hub's SSH session (and its ancestors) is stopped (TERM, then KILL after 10 s), so nothing writes after the final scan. The command fails unless every listing of the user's processes succeeds, and unless a bounded final check (5 s) finds none left; its failure is a transient stop failure (the budget below). Processes the user started as root (with sudo) are not covered. A start requested while the stop waits restores the keys.
2. **Re-mint, push, release, delete.** Mint fresh credentials, do the final push of every read-write volume, release this server's hold on the volume, and only then delete the server. A ready server is deleted only after a confirmed final save of its home volume by this server, the owner's explicit discard (below), or when the server is known to be gone already (recorded as "unsaved changes lost").
3. **Transient failures** (anything but the cases in 4, including failures before the save itself, e.g. the controller identity): keep the server running (billing continues), show the error, and retry every 2 minutes within a 30-minute budget (`STOP_PUSH_BUDGET_MS`, from the first attempt, persisted as `stop_requested_at`). After the budget, notify the owner once and keep retrying every 10 minutes. Never time out into a delete. The final push is usually seconds to about 2 minutes (a new 8 GB checkpoint takes about 100 s).
4. **Not retried blindly:** stale (exit 3, someone else saved /home meanwhile), repair (exit 5, HEAD needs an operator) and unsaved (this server's /home can't be saved safely, e.g. its restore record is lost). The VM keeps running and billed with the reason as its error, and the owner is notified once (`policy.ts` `stopDecision`, wired into the worker).
5. **The owner's choice: "Stop and discard unsaved changes"** (`compute.stopVmDiscardUnsaved`, `cocalc vm stop <vm> --discard-unsaved`). Offered only while a stop waits for the owner (the four cases above; `cloud_home_status.stop_waiting_for_owner` is budget, stale, repair or unsaved). Owner only (agents refused), behind fresh auth, after a confirmation that changes to /home since the last save will be lost, everyone's who uses the VM. The request, its audit event and the stop that acts on it commit in one transaction; the stop runs at once (a queued slow retry is moved up). The server is then deleted without saving.
6. **A server its provider stopped** (e.g. a Nebius Spot price stop, which clears the address): not waited for. Its unsaved changes are recorded lost (`cloud_home_unsaved_lost`) and the instance and its boot disk are deleted, also when reconcile finds it stopped. Spot pricing with such price stops is refused for cloud /home VMs (create, machine change, pricing change). Audit events: `cloud_home_discard_requested` (the owner's request), `cloud_home_unsaved_discarded` (the server deleted on that request) and `cloud_home_unsaved_lost` (a server already gone before its changes were saved).

**Crash or preemption:** the last periodic snapshot is the state. The UI says so: "restored from the save at 14:05".

**Exit codes:**

- 3 (stale: another writer pushed): alert, never overwrite. With one writer per volume, this shouldn't happen.
- 5 (HEAD problem: HEAD missing while snapshots exist, unparseable, or naming an absent snapshot; sagebrush-agent #1027):
  - The worker stops and alerts: a start fails (the VM never runs with that /home) and a stop keeps the server. It **never** runs `repair-head --apply` itself (sagebrush-agent #1027, merged Dec 16, 2026).
  - The repair itself: `sb-cloud repair-head` (a dry run: exit 0 with `head_found`, `verify`, `rejected[]`, `chosen`, `would_set`), then, only after review, `repair-head --apply` (a conditional PUT; exit 3 means HEAD moved meanwhile: repeat from the dry run). "Ambiguous" (exit 1, two verified candidates of the same depth) is never auto-picked: `--apply --snapshot ID` after asking the owner. That holds only for a plan whose outcome is "ambiguous", which requires verification against the saved copy's own index list; an "unverified" plan's candidates are diagnostics, not choices.
    - The dry run is available to site admins through the hub (repair plans, below).
    - Applying is not available through the hub yet. A manual apply is bound by the interim limitation below: only William or another named human admin, never an agent, only on CoCalc staff VMs, with an ops change record. A held customer VM is an incident.
  - Until sb-cloud's output redaction lands (#1056), repair-head output, like all sb-cloud output, is not kept in shared or retained logs.
  - The verify step takes about 3–5 min per 20–40 GB; `--verify=index` is the fast triage. The hub also refuses a restored HEAD older than the last confirmed save.
  - **The repair hold** (`compute_cloud_volumes.repair_required_at`): exit 5 holds every save of the volume, periodic or requested by the owner. A save never clears the hold.
    - Each mark advances `repair_revision`. A hold keeps its episode (`repair_episode_id`) and its start time across repeat marks; a hold after an ended one is a new episode.
    - A stop blocked by the hold is tagged with its episode (`stop_blocked_episode_id`), and so is a start that failed because of it (`restore_failed_episode_id`). Holds from before episodes existed get one, tagged the same way, on the first sweep.
    - Retention skips held volumes.
    - Admins are alerted once per episode when the hold begins and again after 24 h (`repair-alerts.ts`; table `compute_cloud_volume_repair_alerts`). The alert carries volume and VM ids only.
      - Exactly once: the message and its account notices (notification event and outbox rows) are stored in the same transaction that records the alert as delivered, with the alert's row locked. A sender that stalls or loses its connection commits nothing, and another sender skips a locked row. A failed notice write fails the whole delivery, which is retried.
      - The volume's row is locked (FOR SHARE) from the hold check to the commit, so a hold can't end, or become another episode, under a delivery.
      - A failed send is retried with backoff (up to an hour), least-tried first, so failing alerts can't starve the others. A site with no admin counts as not delivered.
    - Only home is saved before a stop: a start restores only home, so the stop's outcome and its repair tag are home's alone.
    - Every worker write to a volume is fenced by its work lease. The exceptions (owner requests from the API, the idempotent creation of a VM's row, lease-less hub sweeps) are listed in `volumes.ts`.
    - The owner's text (`cloud_home_status.save_held`, `cloudHomeRepairHoldText`) depends on the VM's state: saving paused on a running VM; /home can't be loaded after a failed start in this episode; neutral otherwise. It says CoCalc was alerted only once the alert is recorded as delivered; until then it asks the owner to contact support. Its reference is the volume id.
    - Each "Save /home now" request keeps the outcome of the save that first covered it (`save_outcomes`, the last 20), so `vm save --wait` reports that save's outcome even when a later save went differently.
  - **Repair plans (dry runs; apply not available yet).** A site admin asks for a dry run of a volume's repair with `compute.planCloudVolumeRepair({bay_id, volume_id})` and polls it with `compute.getCloudVolumeRepairPlan({bay_id, volume_id, plan_id})`.
    - The address is explicit: the bay that owns the volume and the volume id. There is no directory of volumes, and a volume's owning bay never changes. The admin alert gives both.
      - Older alerts lack the bay. Their notification's source bay is the owning bay: alerts are sent by the owning bay's sweep. No new alert is sent and no bay is searched.
    - Where the call arrives, it is refused (and audited there) unless the address is well formed and names one of this cluster's configured bays, then unless the caller is a site admin. It is then run on that bay, forwarded once if it is another. That bay never forwards it on.
    - On the owning bay: admin again (from the account's home), fresh auth with a second factor, the address is this bay, and, under the volume's row lock, the volume's and its VM's owning bay are this bay. A missing volume and another bay's volume get the same answer.
    - Only a volume held for a repair (an active hold) can be planned, and a plan is bound to that hold episode, its repair revision and the VM's instance.
    - The plan and its work are queued together as compute work on the volume's VM, never at the same time as its start, saves or stop. The work runs under the worker's lease and never touches the VM's own state.
    - The worker checks that the requesting admin is still a site admin. It rechecks eligibility before minting a credential and again right before the run, and kills the run if the lease is lost. A result is recorded only under the lease, and only if the volume is still as planned. A plan left running by a replaced attempt is settled, never run twice.
    - The hub runs `sb-cloud repair-head --verify full --json` (the volume is `SBCLOUD_NAME`; never `--apply`) with a read-only credential. Only validated fields of a fully verified dry run are kept (`compute_cloud_volume_repair_plans`): HEAD as found, the chosen snapshot as a full id with its time, any ambiguous candidates, and the HEAD an apply would write. HEAD's validator is kept on the server only, never returned. A plan is current for 15 minutes. A verdict counts only if sb-cloud verified against the saved copy's own index list (`index_source: "list"`): a verifier that reads every index file in the store can pass a HEAD that a cold pull can't restore. Any other `index_source`, or none (builds without filtered verification, including the pinned one), makes the plan `unverified`, also for an ambiguous choice: never "nothing-to-repair" or "ambiguous", and nothing in it is a usable choice (its candidates are shown, it has no HEAD to write). `verify-failed` (no candidate passed) is a refusal, not proof of damage: on such a build a leftover index file can make a snapshot fail that a verify against the list would pass.
    - Reading a plan also needs fresh auth with a second factor.
    - If the owning bay doesn't answer, the call fails with `OUTCOME_UNKNOWN`. Nothing runs where it arrived. Once that bay is back, it may still run the call, at most once (its call id): there is then either no plan, or exactly one. Request again: if that plan is still in progress, the refusal names it (to the admin who asked), so poll it instead.
    - A plan is in progress only while its work is queued or running. A plan whose work ended without settling it (a crash) is settled as interrupted by the next request for the volume, and audited.
    - Audit: every refused call is audited in `central_log` (`cloud_home_repair_refused`: actor, requested bay and volume ids, a fixed code, the bay where it arrived). Requests and results are `compute_resource_events` rows on the owning bay, with the bay where the request arrived.
      - The refusal audit is bounded, so a caller can't flood the log. Per actor and refusal code, the first refusal in each minute is written in full and later ones are counted. When the minute ends, one `cloud_home_repair_refused_summary` row records the exact count of the rest, up to 10 sample targets, and `distinct_targets_capped` (exact up to 10, else "more than 10"). A minute nobody follows is summarized by the worker's sweep (in batches of 500, each its own transaction).
      - The counters are database rows (`compute_cloud_volume_repair_refusal_counters`), changed in the same transaction as the audit rows they account for, with a receipt of the batch (`compute_cloud_volume_repair_refusal_receipts`), so each refusal is counted exactly once.
      - Group commit: a hub writes one transaction at a time per actor (all its codes and its hourly count together) and at most 2 at a time overall, limited before taking a database connection. Refusals that arrive meanwhile join the next batch.
      - A refusal waits at most 5 seconds for the write that includes it; the refusal itself always happens. A write that gets no database connection within those 5 seconds fails. A failed write is retried by the process that made it (the repair RPCs run on every hub API worker; the sweep only on the primary): after 1 s, doubling, at most every minute. The retry keeps the batch id, its time and its window, and adds nothing to it. At each attempt the receipt is checked first: a retry whose earlier COMMIT did succeed finds it and writes nothing. Receipts are pruned after 48 hours, so a retry more than 24 hours after its batch's first attempt (database time, `clock_timestamp()` when the receipt is checked) that finds no receipt has an unknown outcome: it may or may not have committed. It is never written again; instead one durable `cloud_home_repair_refused_unknown` row is written for the batch (its id is the batch id, so it is written once), with the batch id, the attempts, the reason "receipt horizon passed" and, per code, the window, the count and `distinct_targets_capped` (ids and counts only). If that row can't be written, a log line carries the same fields. A window may also have such an unknown row: refusals whose write may or may not have committed; it is not part of the window's sum. A batch whose first attempt never reached the database has no time and is always written. The rows a retry writes say `flush_retried`. A batch that failed 3 times no longer holds the actor's newer refusals back. A batch is never dropped for its age on the hub's own clock: it is retried (at most once a minute) until the database answers, and then the database time decides. At most 3 failed batches are kept per actor.
      - Late rows: a batch belongs to the window its first write read. If that window was summarized meanwhile, or a later one opened, its refusals go into another summary row for the same window (same `window_start` and `window_end`) with `late: true`. The count for a window is the sum of its summary rows, plus its full row(s); a late row is a retried batch, or a first write that raced another process. (If the window's counter was pruned meanwhile, after 24 hours idle, a retry opens that window again: a second full row for it, flagged `flush_retried`; the counts still sum.) (A retry whose first attempt never read the window uses its own time as `window_start`; that row is also `late: true`.)
      - Shutdown: each hub process has one shutdown owner (`@cocalc/conat/process-shutdown`), installed before anything that handles signals (with `COCALC_LOCAL_POSTGRES=1`, before the local Postgres starts). On SIGTERM, SIGINT, SIGHUP or SIGQUIT it:
        1. commits the queued persist writes at once (synchronous; they depend on nothing else);
        2. writes the pending refusal batches (at most 5 seconds; billing authority's stop in its own process) while the forked persist children are told to stop (SIGTERM) and waited for (at most 10 seconds); no child is restarted once the shutdown began; these two are capped at the process's shutdown cap;
        3. commits the persist writes queued meanwhile;
        4. stops the local Postgres if this process started it (one it reused keeps running);
        5. writes whatever refusal counts are still pending, also those that arrived after the shutdown began, to stderr synchronously (`writeSync`, independent of the logger's configuration) and to the logger: "lost (not audited)" for a batch that never reached the database (and, once reported, never will: it is no longer written), "outcome unknown (may or may not have committed)" for one that did, and the unknown payload for a batch whose `cloud_home_repair_refused_unknown` row was still being written ("write unconfirmed");
        6. removes every listener for the signal and raises it again: the process dies by the signal (a supervisor sees a death by SIGTERM). Should the signal be ignored (abnormal), the process exits 1 second later with 128 + the signal number (143 for SIGTERM), which systemd records as an unclean stop.
        7. A second signal during the shutdown: steps 1 and 5 at once (and a fast-shutdown request, not waited for, to a Postgres this process started), then 6.
      - Shutdown caps (per process, below each unit's `TimeoutStopSec` with a margin): hub processes 12 seconds (`cocalc-bay-hub@`: 15 s); the billing authority worker 40 seconds (its stop needs at most 30 s; `cocalc-bay-billing`: 45 s). `COCALC_SHUTDOWN_MAX_MS` overrides the cap for a process. In development, `dev/hub-daemon.sh` sends SIGKILL about 30 s after its SIGTERM, which can cut the billing worker's 40 s cap short (development only). The persist commits (steps 1 and 3) and the Postgres stop run outside the cap; the persist commits are synchronous: each stream with queued writes commits them in batches of at most 500 requests or 4 MB, one fsync each, and the queue holds only what arrived since the last commit tick. In practice that is milliseconds per stream (about 0.1 to 0.5 s with around 100 busy streams). That is an estimate, not an enforced bound: the hub's 12 s cap against its unit's 15 s leaves about 1 to 2 s for the persist commits and the Postgres stop, and each shutdown logs every phase's duration ("shutdown phase done"), so a slow persist commit shows up before it meets a supervisor's SIGKILL.
      - What remains: only an uncatchable end (SIGKILL, also from a supervisor whose stop timeout passed; a crash of the runtime) loses pending refusal counts without a log line. Otherwise, counts are exact unless the hub dies while the database is refusing writes: a hub restart while the database is unreachable loses the in-memory pending counts (logged, as above). An exit through Node's exit path (`process.exit`, or the event loop ending) also logs whatever is still pending, synchronously.
      - A caller with more than 50 refused repair calls in a clock hour raises one admin alert per UTC day (`repair RPC probing: <actor>, <day>`): ids, the count, the hour and the capped distinct-target value. The day's claim (`compute_cloud_volume_repair_probe_alerts`, unique per actor and day) is written with the count; the alert is delivered outside that transaction and marked delivered in the transaction that stores the message, retried until it is. A confirmed site admin gets none (the claim is closed). If the caller's role can't be read, the alert is sent anyway, labeled "admin check failed / role unknown".
      - Retention: idle counters are deleted 24 hours after their window; hourly counts, batch receipts and closed claims after 48 hours. Deletes run in chunks of 500, repeated within 2 seconds per kind per sweep, and skip rows being written; receipts still overdue after that are reported. A counter that still owes a summary is kept. A claim not yet delivered is kept for 7 days, then expired (logged, ids only) and deleted 48 hours later.
    - `compute.applyCloudVolumeRepairPlan` is refused (`apply-unavailable`), and so is any apply work that reaches the worker. Applying waits for sb-cloud's conditional `--expect-head` in a reviewed, pinned build.
  - **Interim limitation:** there is no supported way to clear a hold yet. Applying a reviewed plan (then verify and clear) is a follow-up.
    - Until it ships, a hold is cleared only by hand, only by William or another named human admin (never an agent), and only on CoCalc staff VMs.
    - Each manual clear is recorded in the ops change record: the time, the volume id, the episode id, the reason, and what repair was done.
    - A customer VM held before the reviewed repair ships is an incident, handled as one, not a routine clear.
    - Customer gate: no customer VM uses cloud /home until both the hold model and the repair (with apply enabled behind sb-cloud's `--expect-head`) are merged and deployed, and a repair has been shown to work end to end.
- Credentials expired: re-mint and retry.

## Buckets: one per R2 region (decided Dec 17, 2026, William)

- **Names:** `${r2_bucket_prefix}-vmhome-${region}`, one for each of the six R2 regions (`wnam`, `enam`, `weur`, `eeur`, `apac`, `oc`). There is no bucket setting.
- **Created and configured by the hub** (`server/compute/cloud-home/buckets.ts`), once an admin turns on **Managed VM /home: provision storage buckets** (`managed_vm_home_provision_buckets`; off by default, so a site that only uses backups gets no vmhome buckets). Provisioning needs only the R2 admin token, account and prefix, not the VM /home parent key: the buckets come first, then the parent key scoped to them (see "Before production"). Until the parent key is set, health shows the buckets and says the key is missing, and cloud /home isn't offered: minting and placement need the key. Every bay's worker checks all six hourly, with the R2 admin token. A missing bucket is created with its region as the location hint. Then each bucket is configured, and the configuration is read back from R2; only what R2 reports counts:
  - **Location:** R2's reported location must be the region asked for. If R2 put the bucket anywhere else, it is not usable: no new volume goes there, and the health check is critical. (A location hint is only a hint, and a bucket can't be moved. Deleting it and creating one of the same name again is not a fix Cloudflare promises: the new bucket can land in the same place. The way out is a manual decision: a bucket under a new name (a new `r2_bucket_prefix`, for all regions) or accepting that region as unavailable.)
  - **Lock:** none. Any Object Lock rule is a problem and is removed (also the 7-day rule on `lock/` that earlier versions set; see "R2 layout").
  - **Lifecycle:** only a rule that aborts incomplete multipart uploads. No rule ever expires or moves objects, on `vols/` or anywhere else: saved versions are removed only by sb-cloud's retention, and an expiry would delete the live data of a /home that hasn't changed. Any other rule is replaced.
  - **No public access:** the r2.dev URL is turned off; a custom domain or Sippy makes the bucket unusable (to be removed by an admin in Cloudflare).
  - R2 has no object versioning and no replication, so there is nothing to turn off.
- **Only an exact, explicit answer verifies.** R2's bucket must come back under exactly the name asked for, with the jurisdiction `default`. Each public-access read must say "off" explicitly: a missing field or an empty answer is not "off". The abort rule must be enabled, cover the whole bucket and have an age. Anything else is a problem, and the bucket isn't usable.
- **The check's results** are kept per bay in `compute_cloud_home_buckets` (a cache), with the Cloudflare account they were checked in. A region takes new volumes only when all of these hold (the same rule for the create form's list, `createVm`, the first volume placement and health):
  - its last check passed;
  - the check was for this prefix and this account (a result from another account doesn't count, and `verified_at` is never carried over to another bucket name or account);
  - the check is less than 26 hours old (health warns after 3 hours of missed hourly checks);
  - the parent key isn't known to lack a grant on it (from the key's scope; an unreadable scope is a warning, not an exclusion).
- The health check lists every region: verified, NOT USABLE (with the reason), or not checked yet.
- **A volume's region and bucket are fixed when it is created** and recorded on its row (`compute_cloud_volumes.region` and `bucket`). Every later start, save, restore, retention run and deletion uses the recorded bucket, never the settings or the VM's region. A prefix change or a VM move doesn't move a volume. Volumes from before the per-region buckets have no `region` and keep their bucket.
- **Deleting or replacing a vmhome bucket by hand is not supported.**
  - Until the next check, the cached verification can still admit a new volume there: normally for up to an hour, and for up to 26 hours if checks are missed. A missing bucket makes that volume's first start fail during its initialization, or a later save fail if the bucket is absent then.
  - A replacement that accepts writes before the next check has no fresh location or configuration guarantee.
  - A bucket the hub's check creates is a new bucket. It gets a `cloud_home_bucket_created` event, and then a `cloud_home_bucket_verified` or `cloud_home_bucket_unusable` event from that same check's read-back. An earlier verification under its name never counts for it (`verified_at` is cleared).
  - A bucket replaced by hand in the same location before the next check produces no event at all: the check can't tell it from the old bucket, so the record looks unchanged although the bucket was replaced. That is why replacing by hand is unsupported.
- **If a bucket is ever found NOT USABLE for its location,** check the volumes created in it since its last verified event: their data may not be where the region says.
- **The prefix must be unique per Cloudflare account,** and no other site's bucket names may collide with it: site A's `<p>-vmhome-<region>` is also site B's backup bucket `<p'>-<region>` when B's prefix p' is `<p>-vmhome`. Choose prefixes that aren't extensions of each other.
- **Which region:** chosen when the VM is created (`createVm`'s `cloud_home_region`, offered under the create form's advanced options; only regions whose bucket is verified, listed in the catalog's `cloud_home_regions`). The default is the region nearest the VM (`mapCloudRegionToR2Region` of its provider region). It is stored as `metadata.cloud_home_region`. If the region's bucket isn't usable, the VM isn't created; a VM whose first start finds its region's bucket unusable gets no volume, and the start fails with the reason.
- **Teardown and usage:** a site's Cloudflare teardown includes the vmhome buckets as owned, and removes any lock rule before deleting its objects (there should be none). The R2 usage report marks them (purpose `cloud-home`, region, volumes recorded and measured bytes on this bay), and its audit counts `vols/` and `lock/` separately.

## R2 layout (no lock: William, Dec 18 2026)

- **No Object Lock.** A 7-day lock rule on `lock/` was decided Dec 16, 2026 (with sec2 and sb-cloud) and dropped Dec 18, 2026 (William: the cloud drive is a drive, not a backup; see Goal). It never protected "history": once an object was older than the lock age, the VM's own read-write credential could delete it (R2 temporary credentials are only read-only or read-write), so a compromised VM could erase everything but the last 7 days, including packs that newer snapshots share (security-audit SA 12572).
- **Removing the rule frees what it covered at once** (checked on R2, Dec 18, 2026, on the dev test bucket: a 409 before, the delete succeeded right after the rule was removed). The hourly bucket check removes the rule from existing buckets.
- **Layout:** the runtime layout is sb-cloud's plain one. `SBCLOUD_LAYOUT=locked` is not used. Earlier data may live under `lock/vols/<vol>/`, so credentials, the storage meter and cleanup keep both prefixes, `vols/<vol>/` and `lock/vols/<vol>/`; retiring `lock/` is a later step, only after a listing shows it empty everywhere. Nothing moves.
- **Credentials:** the hub mints ONE temporary credential per volume with both prefixes.
- **Verified on R2** (Dec 16, prefix-scoped temporary credentials):
  - HEAD takes conditional PUTs, and a stale one is refused (412);
  - another volume is refused under both roots (403).
- **Blast radius, stated plainly** (SA 12573):
  - root on the VM (any member who can use it, or code running there) can erase or overwrite the volume, and the next save keeps that, as on any disk;
  - a credential minted for the VM stays valid for up to 3 hours, also after the VM stops; whoever holds it can erase the volume's objects;
  - the hub-only VM /home parent key can mint credentials for every volume: it is the fleet-wide wipe risk, and rotating it is the incident step (the runbook below).
- **Durability:** saves are periodic, not synchronous: about every 15 minutes and at a normal stop. A timer save can be deferred while a checkpoint is written (up to an hour), saves can fail (the VM page shows it), and a system Keep uses the last save without a final push. If the VM is lost, changes since the last successful save can be lost. Nothing promises 15-minute durability.
- **Dedicated parent key** (verified Dec 16, 2026): VM credentials are minted, with the hub's R2 admin token, from a parent key used for nothing else: an R2 token with Object Read & Write on exactly the six vmhome buckets.
  - **Its scope is checked:** the health check reads the key's policies (with the admin token, as an account token or else a user token). Any other bucket, an account-wide grant or a wildcard is critical, as is a vmhome bucket the key lacks (saves there would fail). If the policies can't be read, that is a warning ("not verified").
  - The parent caps what can be minted: a read-only parent refuses read-write mints.
  - The key's own API token can't mint at all.
  - **Rotating it is the emergency revoke.** Rolling the key cut off every live temporary credential within about 5 s (403 SignatureDoesNotMatch), long before the 3 h TTL.
- **Retrying a fresh credential:** R2 once refused a just-minted credential for a few seconds. The worker retries only `403 AccessDenied`, only for a credential minted in the last 30 s, and at most 4 attempts over about 10 s. It never retries `SignatureDoesNotMatch` or `InvalidAccessKeyId` (rotated or revoked), so a retry can't mask a revocation (`freshCredentialRetryDelay`).

## Revocation

- **SSH access never comes from a saved /home** (required by sec2; verified on a real RunPod VM on Dec 16, 2026). On a VM without a home volume:
  - sshd reads keys only from `/etc/ssh/authorized_keys.d/%u` (root-owned, 0644), which the worker rewrites from the hub's records on every start. A key planted in a restored `~/.ssh/authorized_keys` was refused; the same key in the root-owned file logged in.
  - Each instance's host key is generated by the hub and installed in `/etc/ssh` (root only), never written to /home (see SSH host keys below). After every restore and before every save, host-key files are removed from /home as a backstop; a saved snapshot contained none even with fake host keys planted.
- **Known limit: revocation does not cut off a member who left a hook in /home.** `sb-cloud` runs as the VM user (who has passwordless sudo), and the R2 credentials and the volume password are written to files that user owns. A removed group member who left a hook in /home (a dotfile, a shell startup file, a venv or other hook that runs later) therefore gets fresh R2 credentials and the volume password on every later start, as the remaining members' code runs it. This lasts until the volume gets a new data key (not built; see below), or the volume is deleted. Revoking a member shuts them out of the VM's SSH and of the hub, but not out of what their hook can send out of a later run. The snapshot history lets the group roll back /home, and the group is told about the revocation.

- Removing a project's access already removes its key from the VM.
- **"Revoke and restart": NOT BUILT.** It exists only as a credential reason type (`credentials.ts`); nothing offers or runs it. Until it is built, a revoked member's hook can be cut off only by the emergency revoke below, which affects every VM, or by deleting the volume (see Deletion).
- **Rotating the repository key doesn't fit today** (checked against sb-cloud main, Dec 17, 2026):
  - `sb-cloud` has no key command, only init, push, pull, sync, status, log, ls, cat, rm, restore, bases, diff and repair-head. A hub-side `rotateCloudHomeKey` has nothing to run.
  - Even a key change in the underlying repository would only change the **password**. A new `keys/` object wraps the same data key (the master key).
  - Anyone who had the password could already derive the data key, and with it read every snapshot, past and future, for as long as the data key stays the same. A password change alone therefore doesn't revoke a hook that captured the password; it only stops later uses of that password once the old key file is gone.
  - Real revocation needs a new data key: a new repository, filled by a push from the VM, with the old one deleted as in Deletion. That is a new feature (sb-cloud and the hub), not a key rotation.
- The volume password is never rotated today, for any reason.

**Ops runbook: emergency revoke of all VM /home credentials** (for a leaked VM credential or a compromised VM image):

1. In Cloudflare, go to R2, then Manage API tokens, open the VM /home parent token, and click **Roll**. Every temporary credential minted from it stops working within seconds (measured: about 5 s).
2. Nothing changes on the hub. It mints with the R2 admin API token and only the key's id, which a roll keeps, never the key's secret (verified Dec 16, 2026: minting from the rolled key worked at once). New mints work right away.
3. The worker mints new credentials for every restore and save, so running VMs keep saving: only an operation in progress at the roll fails, and its retry gets new credentials. Check that "Last saved" advances on the VM list.
4. A roll kills every credential already handed out (for example ones that leaked), but the hub keeps minting for running VMs. If a VM itself is compromised, also stop it, or remove the affected access, so it gets no new credentials. To shut off all VM /home access, delete the token instead.
5. Rolling doesn't affect project backups, which use their own key.
6. If the hub's R2 admin API token itself may have leaked, rolling this key isn't enough: that token can mint from any parent key. Roll the admin token, update the `r2_api_token` site setting, and then roll this key too.

**In-flight credential window:** without a roll, a credential already handed out stays valid until its expiry: at most 3 h (a start's or final save's, retention's), 1 h for a periodic save's, 15 min for the hub's HEAD check. Stopping or deleting a VM, revoking access or deleting a volume doesn't shorten that; only rolling the parent key does. Plan incident response with this window in mind.

**Root of trust: the hub's R2 admin API token** (site setting `r2_api_token`, encrypted with the site keyring; owner: William). It can mint from any parent key, including the project-backup key, whatever the hub's code refuses. It also creates the per-region backup buckets, so it can't be limited to buckets. Target scope: only "Workers R2 Storage: Edit", for this account only, with nothing for Workers, DNS or zones, and an expiry that is rotated. Its own permission list can only be read in the Cloudflare dashboard.

**Before production (owner: William):**

- Create a dedicated VM /home parent key: Object Read & Write, limited to exactly the six `${r2_bucket_prefix}-vmhome-*` buckets, used for nothing else. Set only its key id in the site settings; the hub never needs its secret. The buckets must exist first (the hub creates them; see Buckets).
- **Before narrowing an existing parent key to the six buckets** (or after any prefix change): volumes recorded in older buckets keep using them (the recorded bucket wins), and a narrowed key can't reach those. So first, on every bay, recreate or delete every volume in an old bucket, attached, kept or detached, and let pending cleanups finish (no `compute_cloud_volumes` row naming an old bucket). Only then narrow the key, and only then delete the old bucket.
- Delete any stored copy of a VM /home key's secret (on lite2b: `/run/secrets/cocalc/r2-vm-home`).
- In the Cloudflare dashboard, confirm and narrow the R2 admin API token (`r2_api_token`) to "Workers R2 Storage: Edit" for this account only. Remove any Workers permission. Give it an expiry (e.g. 90 days) and rotate it before then: create the new token, update `r2_api_token`, then delete the old one.

### SSH host keys

The worker's SSH connections to a cloud /home VM carry the R2 credentials and the volume password, so the VM's host key is pinned before the first connection, not trusted on first use (`server/compute/vm-host-key.ts`, `cloud-home/vm-ssh.ts`):

- **Generated by the hub, per instance.** Before asking the provider to create a server, the hub generates an ed25519 host key pair (`ssh-keygen` in a private temporary directory, removed at once) and pins the public half in `compute_vm_instances.ssh_host_key`, under the instance's own `HostKeyAlias`. If it can't be pinned, no server is created. A create retried for the same instance before its server was seen running gets a new key and replaces the pin (nothing trusted the old one); a running instance's pin never changes.
- **Sent through the authenticated create channel** that already carries authorized_keys: cloud-init user_data on Hyperstack and Nebius, the pod's entrypoint on RunPod (adapters with `carriesInstanceHostKey`). The bootstrap writes it to `/etc/ssh/ssh_host_ed25519_key` (root, 0600, never under /home), removes every other host key, and sshd offers only it.
- **Strict from the first connection:** `StrictHostKeyChecking=yes` against the pinned key; a server presenting any other key gets nothing.
- **Who else can read the private key:** wherever the provider keeps the create request: its API, the metadata service (`169.254.169.254` on Hyperstack and Nebius, readable from the VM itself) and, on RunPod, the pod's command line. That is accepted: the provider runs the server and is trusted with it anyway, and the VM's users have root on it. The hub never logs or stores the private key; only the public key is kept.
- **Fallback: trust on first use, logged** (`VM instance has no pinned SSH host key`), only for an instance created without a hub key: a provider whose create channel can't carry it (GCP hands its startup script back in runtime metadata the hub stores, so it gets none; it isn't a cloud /home provider), or an instance created before this shipped. There, a first connection that carries nothing pins the presented key, and every connection that sends anything requires it.

## Before real users (pilot checklist)

Each of these is a gate; the launch health check "Managed VM cloud /home" (Admin) shows the first three.

- [ ] **Each site's own Hyperstack namespace and identity:** the site setting "Managed VMs: Hyperstack namespace" (`compute_vm_hyperstack_namespace`, 6-12 lowercase letters or digits) is set on every site that uses Hyperstack, and recorded here per site with its derived prefix `cocalc-hs-<namespace>` (pairwise distinct, delimiter included). One Hyperstack account serves several sites, and API keys don't isolate them. Each site also has its own identity, `COCALC_HYPERSTACK_SITE_IDENTITY` (3-63 lowercase letters, digits, `.` or `-`), set in the hub's process environment by that site's deployment config, never in the database. Record it here per site (e.g. prod `cocalc-ai-prod`, staging `cocalc-ai-staging`); it must differ between any two sites, including a staging site restored from a production database, which copies every setting, the binding and the API key but not the environment. Every Hyperstack operation is refused while it is unset. Before the first Hyperstack use, record that site's Hyperstack inventory under that prefix (expected empty; any production read goes through ops). The first use claims the account (the key pair `cocalc-hs-<namespace>-owner`, carrying sha256 of the identity and bay id) and binds the hub (namespace, bay id, identity in `server_settings` as `compute_vm_hyperstack_binding`); from then on every Hyperstack operation refuses if any of these differs, or the claim isn't this site's. There is no automatic reset: never change the binding or a site's identity while the Hyperstack account holds any environment, VM or volume under the old prefix, or CoCalc holds any Hyperstack row not confirmed deleted; record who changed it, with the old and new values. Nothing on Hyperstack depends on `COCALC_COMPUTE_DEPLOYMENT_ID`: not the namespace, not the identity, and not the names. Hyperstack VM and volume names are always `cocalc-vm-<id>` / `cocalc-vol-<id>` in production and `cocalc-<environment>-vm-<id>` / `cocalc-<environment>-vol-<id>` elsewhere, where `<id>` is the first 24 hex digits of the resource's UUID. That's 34-43 characters, within Hyperstack's limit of 50. A stop or delete checks a server against the name recorded on its row. Hyperstack resources are never taken as orphans by the generic sweep, set or unset, so a /home volume whose row is lost is never deleted automatically. Before anyone sets that variable (it renames GCP and Nebius resources), take each site's GCP and Nebius managed VM and volume inventory.
- [ ] **Every provider switch set explicitly on every site, and recorded:** `compute_vm_gcp_enabled`, `project_hosts_nebius_enabled`, `compute_vm_hyperstack_enabled`, `compute_vm_runpod_enabled` (don't rely on the defaults).
- [ ] **The pinned sb-cloud has forget and prune** (sagebrush-agent #1131) and runs on the hub (the health check runs `sb-cloud --help` through the sandbox; see "Installing sb-cloud").
- [ ] **Scheduled retention is on** (`managed_vm_home_retention_enabled`), and `managed_vm_home_allow_without_retention` is off. Without retention every saved version of /home, including deleted files, is kept forever.
- [ ] **One full retention run recorded** on a real volume: a `cloud_home_retention_run` audit event, `stored_bytes` set, no `retention_error`.
- [ ] **Every region's bucket is verified** (health: six "Storage ..." lines, none NOT USABLE): location as requested, no lock rule, no expiry, no public access. The audit has a `cloud_home_bucket_verified` event for each.
- [ ] **Manual confirmation of the six buckets' locations in the Cloudflare dashboard**, recorded here with the date and who checked (William plans this). From then on, the location promise below holds for each bucket as long as its events show no change, given that buckets aren't deleted or replaced by hand (see Buckets).
  - **Per bucket lifetime, record which evidence the location rests on.** A bucket recreated under the same name is a new lifetime. Never pair one lifetime's verification with another's creation.
    - **The exception:** for this bucket lifetime and account, a creation event can substitute for the verification event only if `location_verified` and `config_ok` are both true, `location_reported` equals `region_requested` and `jurisdiction_reported` is `default`.
    - (a) created + verified: a `cloud_home_bucket_created` event, and a `cloud_home_bucket_verified` event (or a creation event that substitutes for it by the exception above), with the location R2 reported and the account (the bucket was created by a build that records events). Create production buckets this way.
    - (b) only the manual confirmation above: for a bucket with no such events, or whose created event failed to be written (a creation isn't recorded again on the next check).
    - (c) verified, no creation record: `cloud_home_bucket_verified` events exist (the location and jurisdiction "default" as R2 reported them, from the first verification on), but no `cloud_home_bucket_created` event (the bucket predates events) and no `account_id` (the event predates that field). Evidence covers the location from the first verified event onward. It does not show who created the bucket or where it was first placed. Combine with the manual dashboard confirmation if the promise must cover the time before the first verified event.
- [ ] **The parent key's scope is verified on the production hub:** its health shows exactly "Parent key scope: exactly the cloud /home buckets, verified." (record the date). "Parent key scope not verified" is only a warning in health, but it does NOT satisfy this item: if the admin token can't read token policies, fix that for the check (or have William record the dashboard's scope here, as an exception he accepts).
- [ ] **No object versioning and no replication** on the vmhome buckets (R2 has neither today; re-check if Cloudflare adds them): either would keep copies of deleted and pruned objects outside the hub's control.
- [ ] **Risk acceptance (William, in his own words, with the date):** until the R2 cleanup of a deleted volume has finished, deleted /home can be recovered by someone holding a database backup and the site master key (see Deletion, "Database backups"). No time is promised for the cleanup to finish: it can START only once the server is gone and the volume's last credential has expired (at most about 3 hours after the deletion), and it retries hourly on errors. Recorded here when he gives it.
- [ ] **The 5 lite2b test volumes were recreated in the new buckets** and passed (start, saves, stop, restore), before the old single bucket was deleted.
- [ ] **Hub-side sb-cloud is sandboxed** (`COCALC_SB_CLOUD_SANDBOX`; see "sb-cloud on the hub"): it parses repository data that VMs write. Enforced: without it (or the development override) the hub runs no sb-cloud and refuses new cloud /home VMs. Before real users: `COCALC_SB_CLOUD_ALLOW_UNSANDBOXED` is unset, the health check names the sandbox, and the canary check above passes (the sandboxed process can't read the hub's config directory). Record one real readiness run too: on the production hub, with the real pinned binary through the sandbox, the launch health check shows `Hub sb-cloud: pinned build <sha256 prefix>` and names the sandbox (the probe, `sb-cloud --help`, was once tested only against a stub and called a flag the real binary lacks).
- [ ] **Per hub: the die-with-hub smoke tests passed** (see "Smoke test" under "sb-cloud on the hub"): the full `smoke.py` output, which must say "hub run" (not "DEVELOPMENT RUN"), with both PASS lines and no FAIL line; its `COCALC_SB_CLOUD_SANDBOX` line must equal the hub's setting, its wrapper sha256 the installed wrapper's, and its argv the hub's real prefix; plus the date, hub label and `setpriv`/`bwrap` versions; and the "Check it" sandbox check, with its output.
- [ ] **Per hub: the pinned sb-cloud is a static ELF:** `file`, `readelf -lW` (no `INTERP` program header) and `readelf -dW` (no `NEEDED` entry; a static-pie may still have a `DYNAMIC` segment) output for the exact binary (its sha256 = the effective pin, including any site override); the health check shows "Hub sb-cloud: pinned build …", not a critical `--help` or "dynamically linked" failure. (The Dec 18 check of `5112683665b4…` counts for development only.)
- [ ] **Saves while running work on every provider used** (a periodic save succeeds within 15 minutes of a start on RunPod, Hyperstack and Nebius; no `save_overdue`).
- [ ] The "Before production" items above (dedicated parent key, narrowed admin token).
- [ ] **Keep /home removal (see "Deletion"):** step 1 deployed on every bay (no new owner Keep); before step 3, the per-bay counts of user-kept rows (from before step 1) recorded (numbers only) and those rows handled. Existing system-kept and owner-kept rows keep their current handling (listed, deletable by the owner, no new automatic deletion); with stop-first (see "When CoCalc ends a VM"), the lease, course and unpaid paths no longer delete VMs, so they create no new system-kept rows.
- [ ] **The cushion rule built and tested** (see "When CoCalc ends a VM"): Phase 1 (stop-first on every path, nothing deleted automatically) and Phase 2 (the cushion reserve and the deletion at $0): would-delete mode first; the floor (a DELIVERED notice, then at least 24 h, CoCalc paying that day); delivered-notice evidence; student notices and takeover; no deletion on a stale or unavailable balance, a dispute, or a blocked save; every draw on credit (compute, membership and team-license renewals) respects the reserve. User-facing text updated before deletion leaves would-delete mode: the user page, the delete and funding notices, and the Terms say plainly that at $0, after a delivered notice and 24 h, disks and drives are deleted permanently. Needed for real users whether or not retention is enabled.

## Retention policy

Per volume role (William, Dec 18 2026: "Yes, let's do this. Let's just be very clear about what problem we're solving."; policy owner gpu3):

| Role   | Kept snapshots                                                            |
| ------ | ------------------------------------------------------------------------- |
| `home` | the last 3 complete saves, HEAD included; nothing hourly, daily or weekly |
| `ckpt` | the last 3 saves, plus 1 per day for 2 days                               |
| `base` | the last 3 saves, plus every snapshot named under `bases/`                |

A snapshot outside these is forgotten; data that no kept snapshot references is then pruned, after prune's own 48 h grace for unreferenced objects.

- **The problem `home` retention solves, exactly:** an interrupted or broken save must never leave the volume without a good copy: the previous complete save is always restorable. It is NOT protection against deleting files, a compromised VM, a leaked credential, or loss of the bucket.
- **Complete saves only:** a save counts once its HEAD is written, after all its packs and index. The hub records a save only after R2's HEAD matches what the VM reported, with a strictly higher generation, so HEAD always names the newest complete save, and an interrupted save leaves it at the previous one (which the next restore uses). A failed snapshot never takes one of the 3 places; an incomplete HEAD (an old client) is kept without counting.
- **Last N is not a time bound:** an idle volume keeps its last 3 saves however old. With daily pruning and the 48 h grace, stored bytes can exceed what 3 saves reference.
- **The 48 h grace stays,** decoupled from any lock age (the hub passes `--no-lock-age`): it protects a save that is uploading new packs while prune runs.
- **Readiness gate:** the hub runs retention only with an sb-cloud whose `forget --show-policy home --json` reports exactly this home policy (`v` 2 with exactly its keys, `last` 3, every time-based tier 0, a grace of at least 48 h, `cli_flags` with `--no-lock-age`); any other sb-cloud (an older tiered policy, no `forget`) is refused, never run with its own policy.
- **No prune while a push may be in flight** (interim rule, Dec 18 2026, gpu3 and cloud-cli, until sagebrush-agent#1183): a prune updates HEAD's index list by CAS, so a push waiting to move HEAD loses its CAS (exit 3: safe, nothing deleted, but the save fails and needs a sync; seen on DEV in rt15). The hub runs retention on a volume only while no server can push to it: detached (kept), its VM deleted, or its VM stopped and meant to stay stopped; checked at the claim and again before minting and before the run. The claim also sets a hold, `retention_running_until` with its claim `retention_run_id`: 10 minutes, renewed every 2 minutes while the run lasts and released after it, each only by its own claim (a stale release never clears a later run's hold). The hold always outlives the sb-cloud process: a renewal that fails, or finds the hold expired or no longer this run's, kills the run at once (about 8 minutes before the hold could lapse; an expired hold is never extended), a local deadline that doesn't depend on the database also kills it when no renewal has succeeded for the hold's length minus two renew periods (6 minutes; a renewal that hangs can't stop the kill), each run is its own process group and a kill SIGKILLs the group (so whatever a wrapper or sandbox forked goes too), and retention runs are refused unless the process dies with the hub even when the hub is killed outright: `setpriv --pdeathsig` with no sandbox, or, with any sandbox (`COCALC_SB_CLOUD_SANDBOX`), `--die-with-parent` in it (a sandbox may fork sb-cloud, which pdeathsig doesn't follow); users then see only "The cloud drive isn't available right now". A hub event loop stalled for more than 8 minutes stops renewals and the kill alike: an accepted residual (SA W4 r13), noted in the enable record; the health check says so, and new cloud /home VMs are then refused like any other retention-not-ready state. Record each hub's setpriv/sandbox in the enable record. Every save of the volume waits while it is set (`pushCloudVolume` returns a retriable error, runs nothing and records no failure), so a VM that starts during a run can't push into it. (A lost CAS on the VM is `stale` and needs the owner, so this must not be left to chance.) A stop's final save that waits for a run is retried, never dropped: within the stop's save budget every 2 minutes, then every 10 (the owner is told once the budget is spent) until it succeeds or the owner discards the changes (the stop's existing rules); the server isn't deleted before. Only a VM started during a run and stopped again before it ends can wait, and a run is bounded by `RETENTION_TIMEOUT_MS` (2 h). **An always-running VM is never pruned** under this rule: its history grows beyond the last 3 saves (all billed as stored data) until it stops; the docs page says so. Once #1183/#1184 lands (a push retries a CAS lost to an index-only rewrite), the rule can be relaxed in a reviewed change for prunes that only rewrite HEAD's index list; it stays for any prune that deletes snapshots (gpu3, Dec 18 2026).
- **"Delete all but the current snapshot"** (a user action; owner decision Dec 17, 2026): with only 3 saves kept, its purpose is mostly covered. **NOT BUILT:** it needs `sb-cloud squash` (sagebrush-agent#1131); the lock lifting it once needed is gone.
- **The hub's scheduled run** (`server/compute/cloud-home/retention.ts`, a worker sweep every 10 minutes): at most once a day per volume in state `ready` with a confirmed save, the hub runs `sb-cloud forget <volume-id> --policy <role> --no-lock-age --prune --apply --json`.
  - **On the hub, never on a VM**, with the hub's own sb-cloud (`<data>/sb-cloud/sb-cloud` or `COCALC_SB_CLOUD_BINARY`), only if its sha256 is the pinned one (see "Installing sb-cloud").
  - **Secrets:** a credential the hub mints for exactly the volume's two prefixes (reason `retention`, read-write: forget and prune delete), the volume password, and the bay's retention key `SBCLOUD_HUB_KEY_FILE` (sb-cloud signs its tombstones with it, so a tombstone a VM writes drives no early drop). All three go only into files (0600) in a private directory (0700) on tmpfs that is removed after the run (see "sb-cloud on the hub"); never on the command line. The process gets only the environment it needs (paths, bucket, volume name), nothing of the hub's.
  - **One volume at a time:** each volume is claimed (for the run's time limit plus 30 minutes) just before its own run, at most 5 per sweep, so a claim never waits behind other runs. Before minting and again right before the run, the volume is checked: a volume shredded or being deleted meanwhile is left alone.
  - **The retention key:** 32 random bytes (base64url), generated once per bay and stored encrypted with the site keyring in `compute_cloud_home_keys` (AAD `compute-cloud-home-key:retention`, included in the master-key rotation). Never given to a VM.
  - **Output:** stderr is dropped and stdout is never stored or logged. Only two fields of the `--json` summary are read: `repository_bytes` (stored as the volume's `stored_bytes` and `stored_bytes_at`, the hub-side figure for the storage display and billing) and `error`, accepted only from sb-cloud's fixed list of classes.
  - **Exit codes:** 3 (HEAD moved while it ran: a save happened) and exit 1 with `lease-held` or `lease-lost` (another run holds the volume's prune lease) are retried within the hour. Exit 1 with `history-orphaned` stops retention for that volume: `retention_blocked='history-orphaned'` and `retention_error` are set, the hub logs at error level, and a `cloud_home_retention_failed` audit event is written; an operator must look at the volume and clear `retention_blocked`. The hub never passes `--allow-orphaned-history`. Any other failure records a fixed-class `retention_error` and is retried after 6 hours.
  - **Audit:** `cloud_home_retention_run` (with `repository_bytes`) or `cloud_home_retention_failed` (with the class) per run, plus the credential's mint and retirement.
- **Implementation status:** the hub's run is built, behind the site setting `managed_vm_home_retention_enabled` (Admin, Backups & Storage, Cloudflare R2; **off by default**). It waits for an sb-cloud binary with `forget`, `prune`, the last-3 home preset, `--show-policy` and `--no-lock-age` (sagebrush-agent#1131, not merged): the pinned binary doesn't have them, so even with the setting on the hub skips the run with a logged notice. It checks `sb-cloud forget --help` and then `sb-cloud forget --show-policy home --json`, which must be exactly v2 (`v`, `policy`, `last`, `hourly`, `daily`, `weekly`, `monthly`, `grace_hours`, `cli_flags`; any other key refuses), the home preset with `last` 3 and every time tier 0, `grace_hours` at least 48, and `cli_flags` including `--no-lock-age` (the flag the run passes). A yes is remembered per binary, a no for 10 minutes. **Until both the setting and a pinned binary with #1131 are in place, every 15-minute snapshot is kept indefinitely.** Required before the Feb 1 pilot. To enable: pin and install the new binary (see "Updating it"), then turn the setting on, and check the first runs' `stored_bytes` and `retention_error`. The run passes `--no-lock-age` (there is no lock); prune's 48 h grace protects a save uploading while it runs (sb-cloud's DEV row rt15: a prune during an upload keeps the upload's packs, and the restore is byte-identical; rt16, the negative past the grace). **Before enabling:** record the pinned binary's real `sb-cloud forget --help` and `sb-cloud forget --show-policy home --json` output in the release record, with sb-cloud's rt15-rt17 run on DEV and a restore of the previous complete save after an interrupted upload.
- **New cloud /home VMs are refused while retention isn't ready** (the setting is off, or the pinned binary has no forget/prune), with a message saying so, unless an admin sets `managed_vm_home_allow_without_retention` ("Managed VM /home: allow without retention"; for pilots and testing only). Existing VMs keep working. The launch health check "Managed VM cloud /home" (Admin) warns while retention isn't ready (`server/compute/cloud-home/health.ts`).
- **Open:** `retention_blocked` and `retention_error` are visible only in the database and the hub's log; there is no admin UI for them yet.

## When CoCalc ends a VM

Decided by William, Dec 18 2026, ~1:41-2:08 PM PST. One rule for every path; it replaces the 90-day 5b schedule, the fixed 72 h for courses and leases, and the 72 h unpaid deprovision.

- **Stop first, never delete first.** When a lease (the optional deletion deadline, `expires_at`) passes, a course's funding ends, or a payer's credit falls below their cushion, CoCalc stops the VM with a final save of its cloud drive. This is the ordinary stop: a blocked save keeps the server and tells the owner. The VM and its disk or cloud drive are kept and billed to its payer (the owner; for a course, the instructor's course funding).
- **The cushion X is a reserve** (default $5, set per account, and per course in the course configuration). New compute needs `balance - holds - new >= X`. Only storage may draw the balance below X; every other charge (compute, membership and team-license renewals) respects the reserve ("Yes, just protect the cushion.", William, Dec 18 2026, ~2:09 PM PST).
- **At $0, deletion only after a delay:** a notice must have been DELIVERED and at least 24 h must have passed, with CoCalc paying that day. It must not run while the balance is stale or unavailable, under a dispute (a chargeback goes to the notice path), or while a final save is blocked. It runs first in "would delete" mode (audit events only). Course students get their own notices and can switch to their own funding before their drive is deleted.
- **Getting it back:** adding credit at any time before the deletion keeps everything. An owner can extend or clear an expired deadline and start the VM again.
- **Phases:**
  - **Phase 1:** stop-first on every path, nothing deleted automatically. Lease and unpaid VMs stay stopped, their storage billed to whoever pays for the VM. A course VM or course volume is billed to the course's payer only up to the course storage deadline; after it, the instructor is no longer charged and CoCalc keeps the disk at its own cost until Phase 2 (William, Dec 18 2026; the settlement caps the payer's storage at storage_delete_at and records the rest as the platform's storage overrun, which nobody is charged for and which is outside the sponsorship budget (monitored); no other account, such as the student who owns it, is charged instead). A course VM whose deadline passed can be given a new deadline, within the course funding, by the course's payer or an admin (support), on the VM's owning bay only for now, and only where that bay's database holds the course funding (otherwise it is refused, asking for support); cross-bay routing (a compute-VM route owner, including reading a remote course funding authority) and the UI/CLI are follow-ups. Students and agents cannot. Long-unfunded provider volumes are kept too (recorded and alerted, never deleted). Only account deletion and an owner's explicit delete remove data. Deletions the system queued before stop-first become stops.
  - **Phase 2:** the cushion reserve and the deletion at $0, behind would-delete mode.

## Deletion

Built in `server/compute/cloud-home/deletion.ts`.

**Keep /home is removed** (William, Dec 18 2026, 12:09 PM PST: "Let's eliminate that completely ... there's absolutely no need for kept /home"). Deleting a cloud-drive VM deletes its drive; to keep /home, stop the VM (a stopped VM can start on any machine, provider or region). Provider-volume Keep (Hyperstack, RunPod home volumes) is unchanged. The removal is staged (SA 12594, review, vanta):

1. **Done: no new Keep.** `compute.deleteVm` of a cloud-drive VM requires `cloud_home: "delete"` from the owner and from agents alike (an omitted value is refused; it no longer means keep for an agent), and refuses `cloud_home: "keep"` (`CLOUD_HOME_KEEP_REMOVED`) before any authorization or change, so an old client, CLI or Keep approval is never reinterpreted as a delete. The dialog has no Keep option and says plainly that the drive is deleted and that this can't be undone ("Delete VM and drive"); the CLI needs `--delete-home --confirm <name|id>` and refuses `--keep-home` with an explanation. A Keep recorded before (`metadata.cloud_home_on_delete = keep`) still stands: the worker finishes it as recorded, and a later delete of that VM is refused (409), never turned into a shred.
2. **Before step 3:** drain in-flight Keeps (VMs with a recorded Keep not yet detached, queued system deletions) and old workers, then record per bay the counts of live kept rows, attached Keep-pending rows and queued system deletions (numbers only) in the release record.
3. **When every count of user-kept rows is zero:** remove what is left of user Keep only: the owner-facing Kept /home list and the owner's delete of a kept drive (if no system-kept drive needs them; otherwise they stay for system-kept drives), the owner-Keep code in `recordVmDeletion` and the worker, and owner-Keep billing; keep cleanup retries and billing history. **The system-kept state stays** (William, Dec 18 2026, ~1:17 PM PST: "Let's keep exactly our current behavior with no change. It first stops the VM, then deletes it after a while."), with its audited delete path (legacy rows only; no new system-kept rows are created since stop-first).

Superseded (William, Dec 18 2026, ~1:41-2:08 PM PST): the 90-day 5b schedule for system-kept drives, the fixed 72 h before deleting a course or lease VM, and "unpaid deletion after a long notice" are all replaced by stop-first plus the cushion rule; see "When CoCalc ends a VM".

**Deleting a cloud /home VM** (`compute.deleteVm`, `cocalc vm delete <vm> --delete-home --confirm <name|id>`). Deleting the drive is never assumed:

- The API requires `cloud_home: "delete"` (owner or agent); the CLI requires `--delete-home` (with `--confirm <name|id>`); the dialog says what is deleted.
- An agent must say `cloud_home: "delete"` too; an omitted value is refused (see "Keep /home is removed"). An agent's deletion needs the owner's approval, and the approval request shows (and is bound to) the disposition.
- **Decided once**, under the VM's lock, recorded as `compute_vms.metadata.cloud_home_on_delete`: the same request again changes nothing; a different one is refused. A kept /home can be deleted later on its own (below).
- **Kept across the worker's writes:** a write of the VM's metadata keeps `cloud_home_on_delete` as the row has it, and `desired_state='deleted'` is never changed by an update (`updateComputeVm`), so a worker writing from a copy it read before a long step (a restore) can't drop the decision. A start marks the VM ready only if it is still meant to run that server, checked under the lock deletions take (`updateComputeVmIf`); otherwise the deletion (or stop) goes on, saving /home first if it is kept.

- **Delete /home** (the dialog says: "Deleting this VM also deletes its /home in cloud storage: its key is deleted now, so it can't be read or recovered, and the stored data is removed afterwards.").
  - In the same transaction that marks the VM for deletion, every volume of the VM is crypto-shredded: `password_encrypted` is set to NULL, the row becomes `state='deleting'` (with `delete_requested_at`, `delete_requested_by` and `delete_reason`), and an audit event `cloud_home_volume_deleted` is written (volume id, VM id, role and reason only).
  - From that commit on, the live system can't open the repository: the volume password decrypts the repository key, and the hub's copy is gone. The only other copy, in the running server's tmpfs, goes with the server.
  - **Credentials already minted** for the volume can't be revoked one by one (R2): the shred records each one not yet expired as retired (`cloud_home_credential_retired`, reason `shred`), and the server holding it is deleted, but until its expiry (at most 3 h; 1 h for a periodic save's) it would still let its holder read or write the volume's objects. Writing new objects there gains nothing: the cleanup keeps the volume's row until the latest such credential has expired, then lists and deletes the volume's objects once more before the row goes (outcome `waiting`). Reading them needs the password. Rotating the parent key cuts them off at once (see the runbook).
  - **Database backups:** The shred holds for the live database. The bay's PITR and base backups keep the old `password_encrypted` for their retention window, and with the site master key it still decrypts. But a backup holds only the encrypted password; the data is only in R2. So the repository stays openable from a backup until the R2 cleanup has finished (once the server is gone and the volume's last credential has expired; errors retry hourly), given no versioning or replication on the bucket (see the pilot checklist). After that a restored password opens nothing.
  - **Crypto-deletion is complete as soon as EITHER is true:** the R2 cleanup has finished, or every database backup from before the shred has expired. Database backups are kept longer than the cleanup takes, so the R2 cleanup is what ends it: until then, deleted /home data can be recovered by someone holding a database backup and the site master key. No time is promised: cleanup waits for detach/stop/server deletion and for the last credential's expiry (plus 2 minutes), and retries errors hourly.
  - A stop that is still waiting to save treats a deleting volume as having nothing to save.
- **Keep /home**: the volume stays readable and is recorded with an audit event (`cloud_home_volume_kept`). When the provider has confirmed the server's deletion, the worker detaches it (`vm_id` NULL, `detached_from_vm_id` and `detached_at` set).
  - A running VM's /home is saved first, exactly like a stop's final save (quiesce, push, release); only then is the server deleted. If that save can't be done, the server is kept (and billed) and the owner told, as for a stop; their "Stop and discard unsaved changes" lets the deletion go on.
  - Kept volumes are listed for the owner: `compute.listCloudVolumes`, the "Kept /home data" section of the VMs page, and `cocalc vm volume cloud list`. The list comes from every bay (see Multibay).
  - **No expiry:** a kept volume is never deleted automatically (William, Dec 18 2026: like a provider disk, deleted with its VM or never). It stays, and is billed as storage, until its owner deletes it. `expires_at` is no longer set; an expiry set before this changed is cleared by the cleanup sweep (`expiry.ts`), and nothing is deleted for it.
  - The owner can delete a kept volume later: `compute.deleteCloudVolume` (owner only, fresh auth; agents can't), the Delete button in that section, or `cocalc vm volume cloud delete <id> --confirm <id>`. This uses the same crypto-shred and cleanup, with `delete_reason='volume-delete'`.
  - Attaching a kept volume to a new VM is NOT BUILT yet; it is wanted (William, Dec 18 2026: "It can be."), so user-facing text must not say a kept drive can't be attached.
- **Legacy behavior only (before stop-first):** VMs deleted by the system (an expired lease, or billing deprovisioning) didn't ask; their volumes were kept and listed for the owner without an expiry (`kept_by='system'`), as of their last save. Rows created that way keep this handling. Since stop-first (see "When CoCalc ends a VM"), these paths stop the VM with a final save instead and delete nothing.

**Kept volumes don't expire** (`server/compute/cloud-home/expiry.ts`, run by the cleanup sweep):

- The sweep only clears an expiry set before kept volumes stopped expiring (`expires_at`, `expiry_notified_days`). Nothing is deleted automatically; the auto-delete path (`delete_reason='expired'`) is removed, and the value remains only for existing audit rows.
- **Renew** (legacy, owner only, fresh auth; agents can't): `compute.renewCloudVolume`, or `cocalc vm volume cloud renew <id>`. It now only clears such an expiry. Audit: `cloud_home_volume_renewed`.

**Cleanup** (the rows are the durable queue; a worker sweep runs every minute):

- A volume is cleaned up once no server can write to it: it is detached, its VM is deleted, or its VM is stopped (a stopped cloud /home VM has no server).
- The hub mints a credential for exactly the volume's two prefixes, with the R2 admin token, from the VM /home parent key (reason `delete`, logged like every mint). It deletes everything under `vols/<id>/`, then everything under `lock/vols/<id>/`, and lists both prefixes again.
- If both are empty, and no credential minted for the volume (other than the cleanup's own) is still valid, the row is deleted, with an audit event `cloud_home_volume_purged`. If one is still valid (a VM's, or a hub HEAD check or retention run that raced the shred), the row waits until it expired (plus 2 minutes), and the next pass lists and deletes again: nothing written with it is left behind.
- A delete R2 refuses (403, or 409 as under a lock rule, which these buckets no longer have) is an error: the other objects are still deleted, the refusal is recorded (`cleanup_error`, `cleanup_attempts`), and the pass is retried after an hour (`cleanup_next_at`), like any other failure (such as a failed mint). Nothing is expected to wait days.
- **Until the cleanup has finished**, the remaining ciphertext is protected only by the shred (without the password, nothing can be decrypted) and the database backups caveat above. **The exposure of deleted data ends when the R2 cleanup has finished** (the row is purged).

**Account deletion** (`server/accounts/delete.ts`, on the account's home bay), in the transaction that marks the account deleted:

- Every live managed VM of the account on this bay (`owning_bay_id` = this bay, not deleted) is marked for deletion: `desired_state='deleted'`, `state='deleting'`, a `delete` event (reason `account-delete`, actor the deleting admin or system) and `delete` work queued. A cloud /home VM gets `cloud_home_on_delete='delete'`, overriding an earlier "keep". The worker then deletes the server (and with it the volume password in its tmpfs), and its volumes are detached and cleaned up. This includes course-funded VMs, as an owner's own `deleteVm` does; their settlement follows the deletion as usual. The VMs are marked first, so their rows are locked before the shred.
- Every `compute_cloud_volumes` row with that `owner_account_id` is crypto-shredded and queued for cleanup, with `delete_reason='account-delete'`: attached, kept and stopped alike.

**Deleted-account sweep** (`server/compute/cloud-home/account-sweep.ts`, every bay's worker, with the cleanup sweep every minute): any live VM on this bay, or volume not yet deleting, whose owner is deleted gets the same treatment (actor `system`). How a bay learns of the deletion:

- Its own `accounts` row says `deleted=true` (only the deletion sets it; nothing clears it). That is the home bay, as a backstop to the transaction.
- An account homed elsewhere, or without a row here: the bay asks other bays what their `accounts` row says (account facts, `accountDeletionState`): the directory's home bay, following `home_bay_id` across rehomes; once the deletion has removed the directory entry, the bay its own row names (a rehome's source keeps a row naming the new home), then every bay in the registry. Only the **authoritative home bay's** `deleted=true` counts: the bay whose own row names itself as the home (a `deleted=true` from a bay whose row names another home is not believed; that home is asked). Without a directory entry (a deletion removes it; there is no tombstone) and without a usable chain from this bay's row, every bay is asked and exactly one may claim the home. A failed or malformed answer, a chain that ends without a home or loops, or two bays claiming the home deletes nothing and is retried after 15 minutes. `accountDeletionState` is served only on the inter-bay fabric (bay credentials), never on the hub API.
- Each such account is asked about at most hourly, 50 checks per sweep (a minute). The accounts are visited in account id order from a rotating cursor that moves past every account examined, so every one is reached in turn. **Capacity bound:** with N accounts homed elsewhere owning something on this bay, each is checked within max(1 h, N / 50 minutes): an hour up to 3000, two hours at 6000. So on a bay other than the home bay, a deleted account's VMs keep running, and its volumes stay readable, for **up to about an hour** after the deletion (longer only beyond 3000 such accounts). The every-bay fallback asks up to 256 bays, 8 at a time. Not covered: a bay that can't reach the others (retried), and an account no bay has a row for.

**Project removal** doesn't touch cloud /home volumes. They are owned by the account (the VM's owner), not by a project: a project only gets access to a VM.

**Multibay:** volumes live on the bay that owned their VM (`owning_bay_id`), which after a rehome is not the account's home bay. A cloud /home VM can only be created on the account's home bay (`createVm` refuses otherwise).

- `listCloudVolumes`: one page at a time (kept volumes never expire, so the list can grow): at most 500, newest first by the time each was detached, deleted or created, then id. The last volume's opaque `cursor` is `after` for the next page, and `id` looks up one volume. The cursor is `<time>|<id>`: the time in UTC to the microsecond, so cursors from different bays compare as text (timestamps are stored without a time zone and every bay's pool session is UTC, `database/pool`; the query converts from the session's time zone explicitly as well). Each bay returns its next page after the cursor; the home bay merges them in that order and cuts to the limit. A bay's page is rejected unless each row's cursor names the row and follows the previous row (or `after`) strictly in that order, and an `id` request returns only that volume. The CLI and the UI read every page and stop a list that doesn't advance; the CLI resolves a full id directly, and a delete or renew finds the volume's bay by its id. After a delete or renew, the CLI and the UI look the volume up by id when it isn't in the returned first page (gone: deleted). The two-bay suite (`src/scripts/multibay/`) walks pages with ties split at a page boundary and looks up, renews and deletes a remote volume behind the first page. Aggregated from every bay (`server/compute/owner-resource-routing.ts`, inter-bay `computeOwnerResources` with kind `cloud_volume`); each bay reports only the volumes it owns, and a response with another owner, another bay or a duplicate fails the whole list (as for VMs and volumes). An unreachable bay fails the list rather than hiding its volumes. (Server side, `listComputeOwnerCloudVolumesByBay` returns the reachable bays' volumes with the unreachable bays listed; a delete or renew uses it, failing on an unreachable bay only when the volume isn't found elsewhere. The owner's list and UI still use the all-or-nothing list.)
- `deleteCloudVolume` and `renewCloudVolume`: the account's home bay finds the volume's owning bay in that list and forwards the call there (inter-bay `computeOwnerMutate`; the owning bay checks the row's `owner_account_id` and `owning_bay_id`). Fresh auth is checked at the account's home bay, from the forwarded session, as for other owner commands. Agents are refused, and never forwarded.
- Account deletion: the home bay in its transaction, every other bay by the sweep (see Account deletion).
- Single-bay sites: unchanged (no routing; the sweep reads only the local `accounts` row).
- Covered by the two-bay suite (`src/scripts/multibay/multibay.test.mjs`, "cloud /home volumes on a bay other than the owner's home").

## Audit

**Durable audit** (`server/compute/cloud-home/audit.ts`): rows in `compute_resource_events` with `resource_kind='cloud_volume'` and `resource_id` = the volume id. Ids, counts and fixed classes only: never a secret, password, session token, access key id, or sb-cloud's text.

- **Credentials** (`credentials.ts`): `cloud_home_credential_minted`, `cloud_home_credential_mint_failed` and `cloud_home_credential_retired`, each with the VM id, role, reason, permission, `credential_id` (sha256 of the session token, first 16 hex) and expiry. A mint whose audit row can't be written is not used (the start or save fails; the credential expires unused). A retirement whose row can't be written is logged at error level.
- **Restores and saves** (`run.ts`), per volume: `cloud_home_restored`, `cloud_home_restore_failed`, `cloud_home_saved` and `cloud_home_save_failed`, with the VM id, instance, role, trigger (`restore`, `refresh` for periodic and "Save now" saves, `stop` for the final save), HEAD generation, duration and bytes added, or the failure's class (`stale`, `head-problem`, `error`, ...). Restores and final saves are always recorded; periodic saves are sampled to at most one event per volume and action per 15 minutes (at most 96 a day each).
- **Deletion:** `cloud_home_volume_deleted` (the crypto-shred, with its reason: `vm-delete`, `volume-delete`, `account-delete` or `expired`), `cloud_home_volume_kept`, `cloud_home_volume_purged`, `cloud_home_volume_renewed` and `cloud_home_volume_expiry_notified` (see Deletion).
- **Retention:** `cloud_home_retention_run` and `cloud_home_retention_failed` (see Retention policy).
- **Buckets** (`resource_kind='cloud_home_bucket'`, `resource_id` a UUID derived from the bucket name, actor `system`): `cloud_home_bucket_created` (created by this bay's check), `cloud_home_bucket_verified` (first verified, or verified again after being unusable) and `cloud_home_bucket_unusable` (no longer, or never, verified), with the bucket, the region requested, the location R2 reported, whether the configuration was right, the problems, the check's time and the bay. Each bay records its own checks. Kept like the volume events (at least 1 year).
- In the VM's compute event log: `cloud_home_discard_requested`, `cloud_home_unsaved_discarded` and `cloud_home_unsaved_lost` (see Stop).

- Credentials minted by the hub for itself: reason `retention`, `delete` and `verify` (reading R2's HEAD).

**Retention of the audit:** `compute_resource_events` rows with `resource_kind='cloud_volume'` or `'cloud_home_bucket'` are kept for **at least 1 year**. Nothing prunes `compute_resource_events` today (it has no `expire` column, so the generic expiry sweep skips it, and no job deletes from it); any retention job added later must keep these rows for at least a year. Database backups follow the bay's backup retention.

**Also logged** (the hub's application log, through `getLogger`; never a secret, password or session token): every credential event with the access key id, parent key id, bucket and prefixes too, the outcome of every restore and save per VM, and failures of the save sweep. The log is kept only as long as the host's logs are; the rows above are the record.

## Data location

- **While a VM runs,** its /home is in plaintext on the disk of the VM's provider (RunPod, Hyperstack or Nebius), in the VM's region, like any provider disk.
- **At rest,** /home is in Cloudflare R2, encrypted by `sb-cloud` with the volume's password (which the hub keeps encrypted with the site keyring), in the bucket of the volume's R2 region (see Buckets).
- **The location promise:** a volume's data is stored only in the R2 region recorded on it: the one its owner chose when creating the VM, or else the one nearest the VM. The hub places a volume only in a bucket whose location R2 reports as that region, re-checks every bucket hourly, and never moves a volume to another region. What this does not cover: while the VM runs, /home is on the provider's disk in the VM's region, which may be elsewhere; and R2's regions are locations Cloudflare reports, not a jurisdiction (no EU jurisdiction bucket is used).
- **Evidence:** when each region's bucket was created, first verified, and any change between verified and not usable, with the region requested and the location R2 reported, are durable audit events (`cloud_home_bucket_*`, see Audit), not only the hourly cache.
- **Customer-facing statements** (e.g. to a pilot university, or in a DPA) should promise no more than this and Cloudflare's terms support. A legal guarantee that data stays in the EU would need R2's EU jurisdiction buckets, which are not used today: a product and contract decision (William), not a code change.
- **Moves across providers and regions** (allowed for a stopped cloud /home VM) copy /home to the new provider: the next start restores it onto a server of the chosen provider, in the chosen region.
- **Measured throughput** (Dec 17, 2026, 23–32 GB of /home between RunPod US-KS-2 or EU-RO-1 and the test bucket): save about 160–270 MB/s, restore about 200–300 MB/s.

## Billing

- Stored bytes (`stored_bytes`: the repository size the hub measures in its daily retention run, history included) times the R2 rate, billed like volumes today: the VM's funding source, course funding included. Billing on it is not built yet.
- No egress charges.
- History overhead counts too, under the retention policy (gpu3): `repository_bytes` includes it.

## UI

**Create form**, /home storage:

- "Cloud (saved every 15 min and at stop; restored at start; free to move between regions)", recommended;
- "Provider volume";
- "Temporary (erased at every stop)", with the existing red warning.

**VM list and notebook chip:** restore progress, "last saved", and a save error with retry.

**Machine and region change** while stopped: allowed across regions and providers for cloud /home, because nothing is tied to a location.

## Open questions

1. (Settled: `/run` isn't tmpfs on RunPod, so secrets go to `/dev/shm`; see Start.)
2. Restore speed on GPU hosts for 30 GB / 150k files (gpu3, Dec 19+).
3. (Settled: wait up to 30 min, then ask the owner; see Stop.)
4. Serving `base` as a shared read-only volume: per course, prepared by the instructor.
5. Migration of existing provider-volume VMs: a one-time push from the running VM.
