# CoCalc Bay Systemd Starter

This directory contains starter artifacts for the bay-on-one-VM systemd plan:

- `systemd/`: unit templates to install under `/etc/systemd/system/`
- `env/`: example environment files to install under `/etc/cocalc/`
- `bin/`: wrapper scripts to install under `/opt/cocalc/bay/current/bin/`

These files are intentionally conservative starter templates, not a finished
product runtime. They are meant to make the agreed rollout model concrete:

- one bay per VM
- bay-local Postgres, persist, and router
- replicated hub workers under `cocalc-bay-hub@.service`
- worker-only rollout vs full-bay rollout
- explicit drain / replacement workflows above systemd

There is also an installer:

- [install-scaffold.sh](install-scaffold.sh)
- [bay-bootstrap-host.sh](bay-bootstrap-host.sh)
- [bay-bootstrap-release.sh](bay-bootstrap-release.sh)

It copies the units, wrapper scripts, and env templates into a target rootfs so
you can start testing the scaffold on a remote VM without hand-copying every
file.

## Fresh VM Bootstrap

For a fresh Ubuntu VM, the intended first pass is:

1. Prepare the host:

```sh
sudo ./src/scripts/bay-systemd/bay-bootstrap-host.sh --install-nodejs
```

This installs Node.js 26.12.1 via nvm 0.40.4 under `/opt/cocalc/nvm` by default.
The generated bay environment points services at that exact runtime with
`COCALC_BAY_NODE_BIN`, instead of relying on whichever `node` binary systemd
would otherwise find.

On a fresh Ubuntu VM, the host bootstrap also stops and disables the default
package-managed `postgresql` service so it does not collide with the bay-local
Postgres instance on `127.0.0.1:5432`. Use `--preserve-system-postgres` only if
you intentionally want to keep that system service around.

The host bootstrap also installs conservative OS logging limits for Rocket bay
hosts: journald is capped at 1GB with 7-day retention, and the Ubuntu rsyslog
logrotate stanza for `/var/log/syslog` gets `maxsize 512M` so spammy service
logs rotate early instead of filling the root disk. Because bay hosts are
headless, emergency messages remain in syslog and journald but are not sent to
Ubuntu `omusrmsg` or GCP `/dev/console` actions, which otherwise retry forever
when the `syslog` user cannot write `/dev/console`. Use
`--skip-system-logging` only if the VM has an externally managed logging
policy.

Bay services (hub workers, router, persist and so on) log errors and warnings to
journald: each release sets `DEBUG=cocalc:error:*,cocalc:warn:*`,
`DEBUG_CONSOLE=yes` and an empty `DEBUG_FILE` in `bay.env`. The logger writes
nothing when `DEBUG` is unset. When `NODE_ENV` is not `production`, which bay
services do not set, it would also append to an unrotated `$LOGS/log` file
unless `DEBUG_FILE` is empty. To change the level, for example to add
`cocalc:info:server:projects:*` while investigating, set `DEBUG` in
`bay-local.env` and restart the affected units. A release warns if the journald
cap is missing.

2. Install the shared site master key before starting bay services:

```sh
sudo install -o root -g root -m 0600 /path/to/site-master-key /etc/cocalc/site-master-key
```

Use the same key on every bay for one `cocalc.ai` site. Keep an encrypted backup
of this key outside the VM; database/R2/disk backups are not enough without it.
The bay units load it with systemd `LoadCredential=` and expose it to CoCalc only
through `$CREDENTIALS_DIRECTORY/site-master-key`.

3. Stage a built `src/` tree as the active bay release:

```sh
sudo ./src/scripts/bay-systemd/bay-bootstrap-release.sh \
  --source /path/to/built/src \
  --start
```

For a packaged Rocket bay runtime bundle, build the artifact locally:

```sh
pnpm -C src/packages --filter @cocalc/rocket run build:bay-bundle
```

Then copy the generated tarball to the VM and stage it directly:

```sh
sudo ./bay-bootstrap-release.sh \
  --bundle /tmp/cocalc-bay-runtime-linux-x64.tar.xz \
  --start
```

Rocket defaults to one browser-facing hub worker. Production bays can raise
`--worker-count` after deploying the sticky frontdoor: browsers are pinned to
one healthy worker by an affinity cookie, and drained or unhealthy workers are
replaced automatically. This is the intended near-term scale-up path for a
single Rocket bay; a shared hub Conat fabric is still the longer-term design.

For an existing bay, prefer the higher-level upgrade wrapper from the repo
checkout. It stages the release, restarts the bay, runs health checks, upgrades
online project hosts, verifies host software state, and deletes any temporary
CLI auth session it created:

```sh
./src/scripts/bay-systemd/upgrade-bay-release.sh \
  --remote ubuntu@10.206.15.209 \
  --api https://delta.cocalc.ai \
  --build-bundle \
  --admin-email wstein@gmail.com
```

If you already built the bundle, pass it explicitly instead:

```sh
./src/scripts/bay-systemd/upgrade-bay-release.sh \
  --remote ubuntu@10.206.15.209 \
  --api https://delta.cocalc.ai \
  --bundle ./src/packages/rocket/build/cocalc-bay-runtime-linux-x64.tar.xz \
  --admin-account-id 00000000-0000-0000-0000-000000000000
```

The wrapper is intentionally conservative:

- it still uses `bay-bootstrap-release.sh` for the versioned release layout
- it restarts the same systemd service set used in manual validation
- it calls `cocalc host upgrade --all-online --wait` for project hosts, and
  fails if the upgrade reports `"ok": false`
- `--wait` can return before every host reports its new software, so it then
  re-reads the hosts the upgrade reported upgrading (their ids, from the
  upgrade's own JSON output) until every one of them reports exactly the
  version given with `--expect-host-version`, which is required unless
  `--skip-host-upgrade`. The state must then be unchanged on two further
  reads in a row (`--host-settle-tries`, `--host-settle-interval`,
  `--host-settle-confirms`; `--host-settle-tries 0` makes it a single read).
  A stable old or partly upgraded fleet fails. Every read is kept in the
  report directory
- it runs `ssh`/`scp` non-interactively with a 30 second connect timeout and
  keepalives, so a stalled connection fails instead of hanging.
  `BAY_UPGRADE_SSH_OPTS` replaces these options entirely; include them again
  if you only want to add one
- it writes a report directory under `tmp/bay-upgrade-...`
- it accepts `--skip-host-upgrade` for control-plane-only upgrades
- it accepts `--keep-remote-artifacts` when debugging a failed upgrade
- it base64-encodes temporary `remember_me` hashes before inserting them into
  Postgres, so shell `$` expansion cannot corrupt the session hash
- it always attempts to delete the temporary `remember_me` row on exit

This script is currently an operator workflow, not a stable public installer
interface. It assumes SSH access to the bay VM and direct bay-local Postgres
access through the systemd layout.

## Control-Plane Backups

The legacy full backup job is not the production target. It combines a full
PostgreSQL dump, SQLite snapshotting, compression, and Rustic upload on the bay
VM, so one long low-priority job can still contend with the serving control
plane. The replacement deliberately separates the two data stores:

- PostgreSQL uses pgBackRest directly to the R2-compatible object store, with
  continuous WAL archiving, a weekly full backup, and daily differential
  backups.
- Conat persistence SQLite files use SQLite's online backup API only when the
  DB/WAL/SHM signature changes. Rustic snapshots the persistent uncompressed
  mirror so unchanged pages and files deduplicate.
- GCP disk snapshots remain a separate infrastructure recovery layer.

Both application-level backup paths are disabled by default. Do not enable the
legacy full scheduler at the same time.

`COCALC_BACKUP_ROOT` is the canonical local backup path. The shell runtime
forces `COCALC_BAY_BACKUP_DIR` to the same value so the legacy and replacement
implementations cannot silently use different disks. pgBackRest spool data and
SQLite mirror data are automatically rebased from old defaults to this root;
conflicting payload paths fail closed. Configuration/profile files may remain
on the bay filesystem. In production set
`COCALC_BAY_BACKUP_REQUIRE_SEPARATE_FILESYSTEM=1`; backup commands then fail
before creating any path if the dedicated mount is absent, not writable, or on
the same filesystem as its parent. This check affects backup commands only and
does not block normal bay services from booting.

### pgBackRest Binary

Build pgBackRest on a disposable build host, not on a production bay. The
resulting executable is dynamically linked against the runtime libraries that
`bay-bootstrap-host.sh` installs; configuration and PostgreSQL startup fail
closed if the copied executable cannot run:

```sh
./src/scripts/bay-systemd/build-pgbackrest.sh \
  --install-deps \
  --output /tmp/pgbackrest
```

The builder pins pgBackRest 2.59.0, verifies the official release checksum,
and runs the upstream PostgreSQL backup/restore smoke test. Copy the resulting
single executable and its checksum to each bay as
`/usr/local/bin/pgbackrest`; `bay-bootstrap-host.sh` installs its runtime
libraries but intentionally does not install compiler dependencies.

### Activation Order

1. Configure the dedicated R2 credentials and independent pgBackRest/SQLite
   repository passwords in `/etc/cocalc/bay-secrets.env`.
2. Install the verified pgBackRest binary and Rustic.
3. Set `COCALC_BAY_PGBACKREST_ENABLED=1` and run
   `bay-pgbackrest-run stanza-create` while PostgreSQL is still serving. Restart
   PostgreSQL once, then immediately run
   `systemctl start cocalc-bay-pgbackrest-setup.service`. This idempotently
   confirms the stanza and verifies that a WAL segment reaches R2.
4. Run and inspect one full backup manually:
   `systemctl start cocalc-bay-pgbackrest-backup@full.service` and
   `cat $COCALC_BAY_PGBACKREST_STATUS_FILE`.
5. Set `COCALC_BAY_SQLITE_BACKUP_ENABLED=1` and run one SQLite backup manually.
   Keep its recurring backup and prune timers disabled.
6. Run `cocalc bay restore-test <bay-id> --disposable-gcp`. When pgBackRest is
   enabled, this command creates a pre/post transaction boundary, verifies its
   WAL reached the repository, restores the selected pgBackRest backup to the
   boundary, proves the post-boundary row is absent, restores the independent
   SQLite Rustic snapshot, and checks every database. The worker uses
   prefix-scoped temporary read-only R2 credentials. Cleanup attempts VM
   deletion even after a failed run; the boot disk is configured for automatic
   deletion with the VM. A cleanup API failure is reported as an error, so
   inspect the result and confirm that the worker was removed.
7. Enable the full, differential, status, SQLite backup, and SQLite prune timers
   only after that disposable PITR test succeeds.

The backup units have explicit CPU, memory, and I/O limits. The PostgreSQL
status probe records the latest backup age, retained backup bytes, archive
ranges, `pg_stat_archiver`, and pending/error spool state in
`pgbackrest-status.json`. The SQLite status records exactly which databases
were refreshed and Rustic's actual `data_added` result. R2 bucket metrics are
still the authoritative source for total stored bytes, WAL growth, requests,
and cost; pgBackRest's retained-backup byte count intentionally excludes the
WAL repository.

Run a disposable full restore and point-in-time recovery at least weekly. A
backup is not considered healthy solely because upload commands succeeded.
The restore drill must start PostgreSQL, verify application-level probes, and
record the newest replayed transaction and recovery target.

### Production Migration From Legacy Bay Snapshots

Deploying the release is inert: the pgBackRest and changed-only SQLite flags
default to zero and none of their timers are enabled by the release installer.
It does not restart PostgreSQL. The existing dedicated backup disk is reused
through `COCALC_BACKUP_ROOT`; the new payloads live below `pgbackrest/` and
`sqlite-mirror/`, and activation does not remove legacy artifacts.

Before the maintenance window, leave all replacement flags and timers disabled
and verify the release with:

```sh
findmnt -T /mnt/cocalc-backups
df -h /mnt/cocalc-backups
/opt/cocalc/bay/current/bin/bay-backup-storage-check
systemctl is-enabled cocalc-bay-pgbackrest-full.timer \
  cocalc-bay-pgbackrest-diff.timer \
  cocalc-bay-pgbackrest-status.timer \
  cocalc-bay-sqlite-backup.timer \
  cocalc-bay-sqlite-prune.timer
```

The timer check should report `disabled` for every replacement timer. Activation
is a separate operator operation:

1. Set `COCALC_BAY_BACKUP_INTERVAL_MS=0` before restarting the primary hub so
   the legacy in-process scheduler cannot start another full snapshot. Retain
   its latest local and R2 snapshots unchanged for rollback.
2. Set both `COCALC_BACKUP_ROOT` and `COCALC_BAY_BACKUP_DIR` to the dedicated
   backup mount and set
   `COCALC_BAY_BACKUP_REQUIRE_SEPARATE_FILESYSTEM=1`. Run
   `bay-backup-storage-check`, `findmnt -T "$COCALC_BACKUP_ROOT"`, and
   `df -h "$COCALC_BACKUP_ROOT"` before enabling either replacement path.
3. Install the checksum-verified pgBackRest binary and repository credentials
   while pgBackRest remains disabled.
4. Set `COCALC_BAY_SQLITE_BACKUP_ENABLED=1` and run
   `systemctl start cocalc-bay-sqlite-backup.service` manually under
   observation. This first pass snapshots every database; later passes only
   refresh changed databases. Inspect `sqlite-backup-status.json`, but keep the
   recurring backup and prune timers disabled.
5. Before the maintenance interruption, enable pgBackRest and create the stanza
   with `bay-pgbackrest-run stanza-create`. Restart PostgreSQL once to activate
   `archive_mode`, immediately run the setup/check service, force a WAL switch,
   and confirm the status reports no archive backlog.
6. Run one constrained full backup and the disposable GCP PITR/SQLite restore
   drill before enabling any recurring backup or prune timer.
7. Before the first activation, seed the persistent calendar-timer stamps to
   the current time. The migration has already produced and restore-tested a
   manual full backup, so replaying calendar events from before activation is
   both unnecessary and potentially disruptive. Then enable the status,
   SQLite, differential, full, and prune timers one at a time. Confirm each
   unit and status file before proceeding:

```sh
install -d -m 755 /var/lib/systemd/timers
touch \
  /var/lib/systemd/timers/stamp-cocalc-bay-pgbackrest-diff.timer \
  /var/lib/systemd/timers/stamp-cocalc-bay-pgbackrest-full.timer \
  /var/lib/systemd/timers/stamp-cocalc-bay-sqlite-prune.timer
systemctl enable --now cocalc-bay-pgbackrest-status.timer
systemctl enable --now cocalc-bay-sqlite-backup.timer
systemctl enable --now cocalc-bay-pgbackrest-diff.timer
systemctl enable --now cocalc-bay-pgbackrest-full.timer
systemctl enable --now cocalc-bay-sqlite-prune.timer
```

Rollback first disables all five replacement timers, then sets both replacement
enable flags to zero. If PostgreSQL has already been restarted with archiving
enabled, restart only `cocalc-bay-postgres.service` once more after disabling
pgBackRest. Restore the legacy interval only if an operator intentionally wants
to resume the old scheduler. Do not delete either new repository or any legacy
snapshot during rollback.

### Configuration Escrow

The pgBackRest repository is encrypted with `COCALC_BAY_PGBACKREST_CIPHER_PASS`.
That value, the backup R2 credentials, the SQLite repository password, and the
session and cluster secrets live only in `/etc/cocalc/bay-secrets.env` on the
bay. The bay secrets directory (`$SECRETS`, e.g. `/mnt/cocalc/bays/bay-0/secrets`)
holds the project-host auth key pair that every project host trusts, the
project backup shared secret, the Conat password, the host-owner SSH key, and
the Cloudflare tunnel credentials. If the bay VM is lost, a replacement cannot
restore the backups or reconnect to the project hosts without them. Only the
site master key is kept elsewhere (1Password).

`cocalc-bay-config-escrow.timer` runs `bay-config-escrow-run` daily as root:

- it seals `bay.env`, `bay-local.env`, `bay-overlay.env`, `bay-topology.env`,
  `bay-workers.env` and `bay-secrets.env` (root `etc-cocalc`) and the secrets
  directory tree (root `bay-secrets`, without `launchpad-cloudflare/bin`,
  whose binaries are downloadable, and `*.pid` files at any depth) with
  AES-256-GCM, using a key derived from the site master key (HKDF purpose
  `bay-config-escrow:v1`). Every envelope field is authenticated, and file
  names are inside the ciphertext;
- it uploads the result to
  `s3://$COCALC_BAY_PGBACKREST_S3_BUCKET/cocalc-escrow/<bay-id>/bay-config.v1.json`,
  plus a dated copy under `history/`;
- it reads the copy back and verifies that it decrypts to the live files,
  modes and owners;
- it deletes dated copies older than `COCALC_BAY_CONFIG_ESCROW_HISTORY_DAYS`
  (default 30), so superseded secrets do not stay in R2 indefinitely;
- it writes `/var/lib/cocalc-bay-config-escrow/status.json`. The bay backup
  health check (for pgBackRest and SQLite-only bays alike) alerts when that
  file is missing, failed, older than three days, or reports that pruning
  failed.

The master key itself is never escrowed. Enable the timer once, and run it
again after any change to `/etc/cocalc/*.env` or the secrets directory:

```sh
systemctl enable --now cocalc-bay-config-escrow.timer
systemctl start cocalc-bay-config-escrow.service
cat /var/lib/cocalc-bay-config-escrow/status.json
```

**Running as root over a tree the bay account owns.** The release tree under
`/opt/cocalc/bay` and the secrets directory belong to `cocalc-bay`, so the job
must not trust them:

- `install-scaffold.sh` installs the job root-owned in
  `/usr/local/libexec/cocalc-bay`, and the unit runs that copy with
  `ProtectSystem=strict`;
- it refuses to execute `node` or `curl`, or read the master key, from a path
  that `cocalc-bay` owns or that is group- or world-writable;
- it reads the secrets tree through descriptors opened with `O_NOFOLLOW`,
  refusing symbolic links and special files, and bounds file sizes, counts
  and depth while walking;
- downloads, envelopes and decrypted payloads are size-checked and validated
  before anything is parsed further or written.

**Authority.** The site master key together with any escrow object, current
or a history copy, is full-site root authority. It yields every credential
the bay holds: live session forgery, cluster and Conat access, the key every
project host trusts, the host-owner SSH key and the Cloudflare tunnel. The
1Password item holding the master key must be treated accordingly: as few
holders as possible, MFA, and access reviewed with the other critical
infrastructure accounts.

**Recovery needs two things kept off the bay:** the site master key and an R2
credential that can read the bucket. The bay's own R2 keys are inside the
escrow, so they cannot be used to fetch it. Keep a read-only R2 API token,
scoped to this bucket, in 1Password next to the master key, or be ready to
mint one with the Cloudflare account login. Check that it still works at
every restore rehearsal.

The escrow is in the same bucket as the backups. That is fine for
confidentiality, but it is not a separate failure domain: anyone holding the
bay's R2 key can delete both.

To recover the files on any machine with Node.js and a checkout of this
repository:

```sh
curl --aws-sigv4 aws:amz:auto:s3 --user "$R2_ACCESS_KEY:$R2_SECRET_KEY" \
  --max-filesize 8388608 -o bay-config.v1.json \
  "https://<account>.r2.cloudflarestorage.com/<bucket>/cocalc-escrow/<bay-id>/bay-config.v1.json"
node src/scripts/bay-systemd/libexec/bay-config-escrow.mjs info \
  --in bay-config.v1.json --master-key site-master-key
node src/scripts/bay-systemd/libexec/bay-config-escrow.mjs open \
  --master-key site-master-key --in bay-config.v1.json --chown \
  --map etc-cocalc=/etc/cocalc --map bay-secrets=/mnt/cocalc/bays/<bay-id>/secrets
```

Use `--out-dir DIR` instead of `--map` to inspect the files first; each root
is written to `DIR/<root>/`. The behaviour of `open`:

- The parent of each mapped directory must already exist.
- Directories the restore creates get their recorded mode.
- `--chown` (root only, and an error otherwise) gives files and created
  directories their recorded owner and group. Those users and groups must
  exist first; host bootstrap creates `cocalc-bay`. Existing directories are
  left as they are.
- `open` never follows a symbolic link in the destination.
- It refuses to overwrite existing files unless `--force` is given.
- A wrong master key is reported as such, and any modification of the escrow
  fails authentication.
- `info` without `--master-key` shows unauthenticated metadata only.

**Rotation.** Rotate the live credentials after a recovery that used the
escrow, and whenever the master key, an escrow copy, or the bay itself may
have been exposed. Replace the current copy, and also revoke what the history
copies still contain (they persist for up to 30 days):

- the session, cookie, Conat and cluster secrets and the R2 keys in
  `bay-secrets.env`;
- the project-host auth key pair (re-trust it on every project host);
- the host-owner SSH key (remove the old public key from the hosts);
- the Cloudflare tunnel credentials.

Then run the escrow job so the current copy holds the new values. The site
master key also protects database secret settings and project secrets; rotate
it as described in [Site Master Key Rotation](#site-master-key-rotation). Keep
any retired master key for as long as escrow copies or backups sealed with it
are retained.

Tests: `bash src/scripts/bay-systemd/libexec/bay-config-escrow.test.sh`. With
passwordless sudo it also checks `--chown` and the symlink defences as root.

## Site Master Key Rotation

The site master key (`/etc/cocalc/site-master-key`) wraps every
application-level secret in the database:

- secret server settings;
- second factors;
- external credentials;
- project backup repository secrets;
- project secrets;
- invites, registration tokens and connector tokens;
- the configuration escrow, where installed.

Rotate it after a recovery that used it, when someone with access leaves, or
whenever it may have been exposed.

A rotation never makes data unreadable, because a key is never dropped while
anything needs it:

- `/etc/cocalc/site-master-key.keyring` (0600, root) holds a **staged next
  key** and **retired keys**.
- Every service loads the keyring as a systemd credential.
- New data is always encrypted with the active key.
- Decryption, and matching of keyed hashes, accept any key in the keyring.
- Key ids (`smk_…`) are derived from the keys and are not secret; use them to
  name the keys in 1Password.

Run each step on the bay as root with `cocalc-bay-master-key`, which
`install-scaffold.sh` installs root-owned in `/usr/local/sbin`.

- Key-file changes take a lock (`site-master-key.keyring.lock`), so two
  invocations cannot interleave.
- Every rename is synced to disk before the next step starts.

With several bays sharing one site key, finish each step on every bay before
the next one, and compare `cocalc-bay-master-key status` across the bays.

1. **Stage a new key:**

   ```sh
   cocalc-bay-master-key prepare --export /root/new-site-master-key
   ```

   This writes the new key to the export file, durably, then to the keyring
   as `next`. Nothing encrypts with it yet.
   - On every other bay sharing the site key, run
     `cocalc-bay-master-key prepare --import /root/new-site-master-key` with a
     copy of that file. This stages the _same_ key, so `status` shows the same
     next key id everywhere.
   - Store the file's contents in 1Password under the printed key id, then
     delete every copy.

2. **Restart the services:** `cocalc-bay-master-key restart`. This restarts
   the hub workers one at a time, then Conat, frontdoor, billing and
   cloudflared. Every process can now decrypt what the new key will encrypt.
3. **Activate it:**

   ```sh
   cocalc-bay-master-key activate <new key id> --backed-up
   cocalc-bay-master-key restart
   ```

   The previous key stays in the keyring as `retired`. If the configuration
   escrow is installed, run `systemctl start cocalc-bay-config-escrow.service`
   so the escrow is sealed with the new key.

4. **Re-encrypt:**

   ```sh
   cocalc-bay-master-key reencrypt            # dry run: rows per key id
   cocalc-bay-master-key reencrypt --execute
   cocalc-bay-master-key doctor
   ```

   This runs as `cocalc-bay`, with the keys as credentials. Every update is
   compare-and-swap, so it is safe while the site runs and can be run again.
   It also:
   - recomputes invite email hashes;
   - makes project hosts re-sync rewrapped project secrets.

5. **Retire the old key** once it has been retired for 24 hours. Email
   sign-in challenges and connector turns made under it must expire first.
   The command enforces the wait; set
   `COCALC_SITE_MASTER_KEY_RETIRE_MIN_AGE_HOURS` to change it.

   ```sh
   cocalc-bay-master-key retire <old key id>
   cocalc-bay-master-key restart
   ```

   `retire` refuses while any row is still encrypted under that key. It
   also refuses while hash-only registration tokens exist: they cannot be
   attributed to a key or re-encrypted, so recreate them first. `--force`
   skips these checks.
   - Keep the old key in 1Password, marked retired, for as long as backups
     made before the rotation exist. That means the pgBackRest retention, the
     escrow history and offsite copies: at most four calendar months.
   - To restore such a backup, put the old key back in the keyring with
     `cocalc-bay-master-key add-retired --import FILE` (FILE holds the
     base64 key), restart, then run `reencrypt --execute`.

**Rollback** before step 5: run `activate <old key id> --backed-up` and
restart. Both keys are still online, so nothing is lost.

Project hosts keep the last few project-secret keys they were sent, so they
can still start a project from cached secrets across the change.
`cocalc admin master-key rotate prepare|add-retired|activate|retire` and
`cocalc admin master-key reencrypt` do the same for a non-bay deployment.

Tests:

- `bash src/scripts/bay-systemd/cocalc-bay-master-key.test.sh`
- `master-key-lifecycle.test.ts` in `packages/util`
- `settings/master-key-migration.test.ts` in `packages/database`, which runs a
  full rotation over every store

## Broker Fabric TLS Listener

The federated connector broker runs on its own VM and reaches its fabric bay
only over TLS. It accepts the bay by a pinned key: the sha256 of the
certificate's SubjectPublicKeyInfo, set as the broker's
`COCALC_BROKER_FABRIC_SPKI_SHA256`. It does not check a CA chain.

Every other bay listener is plain HTTP on loopback, and public TLS ends off the
bay, at the Cloudflare tunnel or the load balancer. So the bay runs a separate
listener for the broker, `cocalc-bay-broker-tls.service`
(`bin/bay-broker-tls.js`, Node core only):

- **Address.** It listens only on the bay's internal IPv4 address
  (`COCALC_BAY_BROKER_TLS_BIND_HOST`), port `COCALC_BAY_BROKER_TLS_PORT`
  (default 9443). It refuses `0.0.0.0`, loopback and any address that is not
  on a local interface.
- **Sources.** Only two may connect:
  - the broker, `COCALC_BAY_BROKER_TLS_ALLOW_FROM`: one IPv4 address, or a
    `/32`;
  - the bay itself, so that the pin can be checked from the bay.

  Any other source is closed on the raw TCP socket before any TLS.

- **Limits.** At most 4 connections at once. Bounded handshake, header,
  upstream-connect and idle times. 8 KiB of request headers. All of these
  can be set with `COCALC_BAY_BROKER_TLS_*` variables, within fixed
  bounds.
- **TLS.** TLS 1.3 only, with ALPN `http/1.1`. No session resumption and no
  client certificate: the broker authenticates in the conat handshake.
- **Requests.** It forwards only a `GET` websocket upgrade on
  `COCALC_BAY_BROKER_TLS_CONAT_PATH` (for example `/conat/`) with
  `EIO=4&transport=websocket`. The target must be in normal form. Anything
  else gets a 404 and is closed.
- **Forwarding.** The upgrade goes to the frontdoor, which must be on
  loopback, so the hub's own authentication applies:
  - it removes every `X-Forwarded-*`, `Forwarded`, `X-Real-IP`,
    `True-Client-IP`, `CF-*` and `Host` header, in any case and any number;
  - it sets `Host` to `COCALC_BAY_BROKER_TLS_UPSTREAM_HOST_HEADER` (the site's
    host name), `X-Forwarded-For` to the broker's address, and
    `X-Forwarded-Proto: https`;
  - everything else, such as `Authorization`, cookies and the websocket
    handshake, passes unchanged.
- **Logs.** Counts only, plus the served pin at start. No addresses, headers
  or paths.
- **Dormant by default.** The process exits at once unless
  `COCALC_BAY_BROKER_TLS_ENABLE=1`, and the unit cannot start without its key.
  `install-scaffold.sh` installs the unit but does not enable it.

### Key Inventory

| Item                                      | Owner      | Purpose                                                                                        |
| ----------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| `/etc/cocalc/broker-fabric-tls.key`       | root, 0400 | the listener's private key (ECDSA P-256); made on the bay, never copied off it                 |
| `/etc/cocalc/broker-fabric-tls.crt`       | root, 0444 | its self-signed certificate (`CN=cocalc-bay-broker-fabric`, SAN `IP:<bind address>`, 825 days) |
| the pin (`cocalc-bay-broker-tls-key pin`) | public     | the broker's `COCALC_BROKER_FABRIC_SPKI_SHA256`                                                |

- **Where the key lives.** The service reads the key and certificate as
  systemd credentials (`LoadCredential=`). The key is never printed, logged
  or written into an env file.
- **Disk snapshots.** It is in the bay's disk snapshots, like
  `site-master-key`. That is accepted for staging. **Before a production bay
  serves this listener, seal the key to the VM's vTPM with `systemd-creds`
  (tracked: cocalc-ai-private#126).**
- **Rotation.** Rotate it at least every 12 months, on any suspicion of
  exposure, and after an emergency revoke.

`cocalc-bay-broker-tls-key`, which `install-scaffold.sh` installs root-owned
in `/usr/local/sbin`, does every key step. It uses only openssl and
coreutils.

### Enable

1. Set the four required variables in `/etc/cocalc/bay-local.env`:
   `COCALC_BAY_BROKER_TLS_BIND_HOST`, `COCALC_BAY_BROKER_TLS_ALLOW_FROM`,
   `COCALC_BAY_BROKER_TLS_CONAT_PATH` and
   `COCALC_BAY_BROKER_TLS_UPSTREAM_HOST_HEADER`. Then set
   `COCALC_BAY_BROKER_TLS_ENABLE=1`.
2. Make the key with `cocalc-bay-broker-tls-key init`. It prints the pin and
   never replaces an existing key.
3. Start the listener:

   ```sh
   systemctl enable --now cocalc-bay-broker-tls.service
   ```

4. Check it with `cocalc-bay-broker-tls-key check`. This makes a TLS 1.3
   handshake from the bay. The served pin must equal the installed
   certificate's pin. Only exit code 0 with a last line of `ok` is a
   successful check. The tool reads the unit's env files, in the unit's
   order.

Nothing outside the bay can connect until the VPC firewall admits the broker.
The firewall gate is hard:

- the rule allows the listener's port to the bay only from the broker VM;
- the pre-step (A0) lists every other ingress rule that would also admit
  that port, such as a broad `default-allow-internal`;
- if there is one, a higher-priority deny of the port from everything else
  must exist before the broker is pointed at the bay.

### Rotation

Every pin change is a record line, run and kept by the operator:

- the old and new pins;
- the reason;
- the time, from `date -u`;
- a check that the listener serves the new pin.

`activate` prints this line.

- **The reason** must be one line of printable ASCII, at most 200 characters,
  so it cannot forge a second record line. Anything else is refused before
  anything changes. It is the last field of the record line, so it cannot
  imitate the fields the tool writes.
- **A step that fails** prints a `FAILED:` line instead of a record line. It
  says what is still true, for example that the listener may still be
  running.

1. **Stage the next key.** Run `cocalc-bay-broker-tls-key stage`. It prints
   `next_pin`. Nothing serves it yet.
2. **Re-pin the broker** to `next_pin` through its own configuration step.
   From now until step 3 finishes, the broker cannot connect, and its gate
   stays closed.
3. **Activate:**

   ```sh
   cocalc-bay-broker-tls-key activate --expect-pin <next_pin> --reason "<why>"
   ```

   - It refuses unless the staged key's pin is `<next_pin>`.
   - It keeps the current key as `broker-fabric-tls.old.key` and `.old.crt`,
     installs the staged key and restarts the listener.
   - It removes the old key only after a TLS 1.3 handshake shows the new pin
     being served.
   - If that check fails, the tool stops the listener and proves it: the
     stop must succeed; `systemctl show` must succeed and report
     `LoadState=loaded` and `ActiveState` exactly `inactive` or `failed`; and
     a TCP connect to the listener's address must be refused. Any other
     answer, a failed query (whatever it printed), or a connect that succeeds
     or times out is not proof.
     - Proven stopped: both keys stay on disk and the tool prints how to go
       back (exit 1).
     - Not proven: a distinct hard failure (exit 2). The listener may still
       be serving the key it loaded; stop it by hand before anything else.
     - Either way, `stage` and `activate` refuse to run until the `.old`
       files are dealt with.

### Emergency Revoke

```sh
cocalc-bay-broker-tls-key revoke --yes --reason "<why>"
```

This stops and disables the listener, then deletes every key file, and
prints a record line stating the observed `ActiveState` and `UnitFileState`
and that the port is closed.

- The keys are deleted only once the stop and the disable are proven:
  - the stop succeeds, `systemctl show` succeeds and reports
    `LoadState=loaded` and `ActiveState` exactly `inactive` or `failed`, and
    a TCP connect to the listener's address is refused;
  - the disable succeeds, and `systemctl show` succeeds and reports
    `LoadState=loaded` and `UnitFileState` exactly `disabled`.
  - Any other answer, or a failed query (whatever it printed), is not proof.
  - Without a valid bind address and port the port cannot be checked, so
    nothing is stopped or deleted.
- A running listener keeps the key it loaded, so deleting the files alone
  would revoke nothing. If either proof fails, nothing is deleted and the
  tool prints a `FAILED:` line: stop or disable the unit by hand, then run
  `revoke` again.

- The broker can no longer connect, so it cannot register, and its gate stays
  closed.
- To recover, make a new key (`init`), re-pin the broker and record the new
  pin.

## GCP Bootstrap Service Account

Run this in a trusted admin `gcloud` shell to create or update the project
service account used by the GCP bay bootstrap helper:

```sh
PROJECT_ID=projecthosts \
  ./src/scripts/bay-systemd/gcp-rocket-bootstrap-service-account.sh
```

To update IAM roles for an existing service account without creating another
JSON key:

```sh
PROJECT_ID=projecthosts GENERATE_KEY=0 \
  ./src/scripts/bay-systemd/gcp-rocket-bootstrap-service-account.sh
```

The script prints a JSON service account key between explicit markers. Treat
that JSON as a password and store it as a CoCalc project secret before passing
it to `gcp-bootstrap-dogfood-bay.sh --key-file`.

By default the helper grants:

- `roles/compute.instanceAdmin.v1`
- `roles/compute.networkUser`
- a project custom role named `cocalcRocketFirewallAdmin`

Bay VMs are created with `--no-service-account` by default. This avoids
exposing project credentials through the VM metadata server and means the
bootstrap identity does not need `roles/iam.serviceAccountUser`. Rerunning the
service-account helper removes that legacy project-wide role if present.

If a bay intentionally needs an attached VM identity, pass
`--service-account <email>`, define a custom role containing only
`iam.serviceAccounts.actAs`, and bind that role to the bootstrap identity on
that specific target service account. Do not grant project-wide
`roles/iam.serviceAccountUser`.

The custom firewall role is intentionally narrower than
`roles/compute.securityAdmin`. It includes only:

- `compute.firewalls.create`
- `compute.firewalls.delete`
- `compute.firewalls.get`
- `compute.firewalls.list`
- `compute.firewalls.update`
- `compute.networks.updatePolicy`

Set `INCLUDE_FIREWALL_ADMIN=0` to skip the custom role. If custom-role creation
is blocked by organization policy, manually grant `roles/compute.securityAdmin`
to the service account as the broader fallback.

## Direct GCP Bay Ingress

`gcp-reconcile-bay-public-ingress.sh` provisions a regional external HTTPS
Application Load Balancer for a GCP bay. This keeps Cloudflare's normal proxied
DNS, CDN, and WAF path, but removes Cloudflare Tunnel from the request path:

```text
browser -> Cloudflare proxy -> regional GCP HTTPS LB -> bay frontdoor -> hub worker
```

The regional load balancer uses Standard Network Tier. Its frontend has a fixed
regional IP and a regional Google-managed certificate. Cloud Armor permits only
Cloudflare edge source ranges, while VPC firewall rules permit the backend port
only from the regional proxy-only subnet and Google health checks.

The command is plan-only unless `--apply` is passed, and defaults to refusing
any hostname that does not start with `staging.` or any VM without a
`site=staging` label. A staging plan looks like this:

```sh
./src/scripts/bay-systemd/gcp-reconcile-bay-public-ingress.sh \
  --gcp-project projecthosts \
  --zone us-south1-a \
  --instance staging-bay-0 \
  --hostname staging.cocalc.ai \
  --resource-prefix cocalc-staging-hub \
  --proxy-subnet-range 10.100.0.0/23 \
  --cloudflare-token-file /run/secrets/cocalc/cloudflare-token.txt
```

The safe two-pass provisioning and cutover order is:

1. Apply the GCP plan without changing the public hostname. Supply a
   Cloudflare token with `Zone > Config Rules > Edit`; the script creates and
   reads back an exact-host `ssl=full` rule but does not change DNS. On this
   first pass it creates the DNS authorization and reserves the frontend IP,
   but deliberately does not create a certificate yet.
2. Add the printed Certificate Manager CNAME authorization to DNS, verify it is
   public, and apply the reconciler again. The second pass creates the regional
   certificate and HTTPS proxy. Wait for the certificate to become `ACTIVE`.
3. Deploy the frontdoor change, set `COCALC_BAY_FRONTDOOR_HOST=0.0.0.0`, and
   leave `COCALC_BAY_PUBLIC_INGRESS_MODE=cloudflare-tunnel` during validation.
4. Add a temporary `--test-source-cidr`, then test the load-balancer IP with
   `curl --resolve` and a browser-style WebSocket handshake.
5. Set `COCALC_BAY_PUBLIC_INGRESS_MODE=cloudflare-proxy` and temporarily set
   `COCALC_BAY_CLOUDFLARED_ENABLED=1`. Restart the frontdoor and hub workers,
   then verify the still-active, restartable tunnel route.
6. Replace only the bay hostname's Cloudflare record with a proxied A record for
   the reserved IP. Verify HTTP and WebSocket traffic through normal DNS before
   stopping `cocalc-bay-cloudflared.service` and
   `cocalc-bay-cloudflared-2.service` and removing the temporary
   `COCALC_BAY_CLOUDFLARED_ENABLED` override. Remove `--test-source-cidr` and
   reapply the reconciler.

Rollback reverses the last two steps: restore the saved tunnel CNAME, set the
ingress mode to `cloudflare-tunnel`, and start the cloudflared services. Do not
delete the load-balancer resources during an incident; they are inert when DNS
does not reference them and remain useful for diagnosis.

In tunnel mode the bay runs two replicas of the same tunnel:
`cocalc-bay-cloudflared.service` (replica 1, metrics on 127.0.0.1:20241) and
`cocalc-bay-cloudflared-2.service` (replica 2, metrics on 127.0.0.1:20242).
Each keeps its own connections to Cloudflare, and Cloudflare sends public
requests over any of them, so restarting one replica never takes ingress down.
Replica 1 creates and updates the tunnel with Cloudflare; replica 2 reuses
the tunnel replica 1 recorded and waits (failing, and restarted by systemd)
until it exists. Both read `COCALC_BAY_CLOUDFLARED_EXTRA_ENV`, e.g.
`TUNNEL_TRANSPORT_PROTOCOL=http2`. To restart the tunnel, e.g. to apply new
tunnel settings, run `cocalc-bay-cloudflared-ctl restart-all`: it restarts the
replicas one at a time, each ready before the next, never one that may be
serving while no other replica is ready, and replica 1 before the replicas
that load its tunnel state. `upgrade-bay-release.sh
--restart-cloudflared` and the hub's Cloudflare settings do the same.

`cocalc-bay-cloudflared-watchdog.timer` checks each replica every 30 seconds.
A single tunnel connection can stay registered while its edge cancels every
stream: cloudflared logs `Request failed ... canceled by remote` for one
`connIndex`, and only part of the public traffic hangs. The watchdog restarts
a replica in either of two cases:

- in three consecutive checks, each with new failures since the previous
  check, at least 80% of those failures come from one connection (and at least
  20 of them), with two or more connections ready;
- no tunnel connection is ready.

In both cases the local frontdoor must be healthy. Failures spread over all
connections point at the origin or at clients, so they never trigger a restart.
Restarts have a 15-minute cooldown per replica and are logged with the edge
locations in the watchdog unit's journal. A replica is not restarted within
2 minutes of another replica's restart, nor, while it still has a ready
connection, unless another replica is ready: an enabled replica that is not
running is started first, and if none comes back the degraded replica keeps
serving (a degraded tunnel beats none). On a bay configured with one replica
(the other disabled), it is restarted as before. Set
`COCALC_BAY_CLOUDFLARED_WATCHDOG_ENABLED=0` to disable the watchdog, and
`COCALC_BAY_CLOUDFLARED_REPLICAS` (default `1 2`) to change which replicas it
checks.

For frontend/static-only changes, build a smaller artifact locally:

```sh
pnpm -C src/packages --filter @cocalc/rocket run build:bay-static-bundle
```

The operational wrapper can build and deploy that artifact directly:

```sh
./src/scripts/bay-systemd/upgrade-bay-release.sh \
  --remote ubuntu@10.206.15.209 \
  --api https://delta.cocalc.ai \
  --build-bundle \
  --static-only
```

This stages a normal hardlinked release from the current VM release, overlays
the new frontend and CDN assets, flips `/opt/cocalc/bay/current`, checks bay
health, and skips hub restarts, Postgres, migrations, router/persist, and
project-host rollout. Versioned CDN directories from prior releases are kept
for already-open clients. Pass `--restart-hub-workers` only when deliberately
testing the fallback path.

Then copy the generated tarball to the VM and stage a new versioned release
from the current release:

```sh
sudo ./bay-bootstrap-release.sh \
  --static-bundle /tmp/cocalc-bay-static-linux-x64.tar.xz \
  --worker-count 8
sudo /opt/cocalc/bay/current/bin/bay-health
```

This creates a normal release directory under `/opt/cocalc/bay/releases/`,
hardlinks unchanged files from the current release, overlays the new frontend
assets, flips `/opt/cocalc/bay/current`, and preserves rollback semantics.
For Rocket/systemd bay releases, hash-named Rspack chunks from the previous
`/static` tree are retained when the new release does not include them, so
already-open clients can continue lazy loading chunks until they refresh.

The release bootstrap currently:

- stages the built tree under `/opt/cocalc/bay/releases/<release-id>`
- updates `/opt/cocalc/bay/current`
- installs the scaffold and either the current-CoCalc or Rocket bundle overlay
- provisions the bay database if missing
- writes `/etc/cocalc/bay.env`, `bay-workers.env`, `bay-topology.env`, and
  `bay-secrets.env`
- enables `cocalc-bay.target` plus the requested hub worker units
- requires `/etc/cocalc/site-master-key` when `--start` is used

## Suggested Install Layout

1. Run the installer, for example:

```sh
sudo ./src/scripts/bay-systemd/install-scaffold.sh --overlay current-cocalc --daemon-reload
```

2. Edit:
   - `/etc/cocalc/bay.env`
   - `/etc/cocalc/bay-workers.env`
   - `/etc/cocalc/bay-topology.env`
   - `/etc/cocalc/bay-secrets.env`
   - `/etc/cocalc/bay-local.env` for operator-owned settings that must survive
     release bootstrap and generated-overlay replacement
   - optionally `/etc/cocalc/bay-overlay.env`
3. Install `/etc/cocalc/site-master-key` with mode `0600`.
4. Enable whichever worker instances you actually want.
5. Start the bay target:

```sh
sudo systemctl enable cocalc-bay-hub@1.service
sudo systemctl enable cocalc-bay-hub@2.service
sudo systemctl start cocalc-bay.target
```

## Multibay Topology And Peer Health

Standalone bays use a loopback peer-health endpoint by default. For multibay
clusters, render the same topology on every bay and bind peer health to each
VM's internal cloud IP:

```sh
./src/scripts/bay-systemd/render-bay-topology-env.sh \
  --cluster bella \
  --seed-bay bay-0 \
  --local-bay bay-0 \
  --bay bay-0=10.206.0.21 \
  --bay bay-1=10.206.0.22
```

Install that output as `/etc/cocalc/bay-topology.env` on the local bay. Use the
same `COCALC_CLUSTER_SHARED_SECRET` in `/etc/cocalc/bay-secrets.env` on every
bay in the cluster.

Peer health is intentionally an internal control-plane endpoint:

- service: `cocalc-bay-peer-health.service`
- default port: `9402`
- authenticated path: `/peer-health`
- unauthenticated local liveness path: `/healthz`

Check local plus peer health with:

```sh
sudo /opt/cocalc/bay/current/bin/bay-health --peers
```

Public ingress and peer health are separate. Cloudflare tunnels can expose the
public site, but bay-to-bay health and control traffic should use private
internal IPs and firewall rules scoped to bay VMs.

The repeatable wrapper for a small cluster is `bay-cluster.sh`:

```sh
./src/scripts/bay-systemd/bay-cluster.sh install-topology \
  --cluster bella \
  --seed-bay bay-0 \
  --seed-conat-server https://seed.internal.example \
  --restart-hub-workers \
  --bay bay-0=ubuntu@34.0.157.185=10.206.0.21 \
  --bay bay-1=ubuntu@34.0.146.0=10.206.0.22

./src/scripts/bay-systemd/bay-cluster.sh status \
  --bay bay-0=ubuntu@34.0.157.185=10.206.0.21 \
  --bay bay-1=ubuntu@34.0.146.0=10.206.0.22

./src/scripts/bay-systemd/bay-cluster.sh health \
  --bay bay-0=ubuntu@34.0.157.185=10.206.0.21 \
  --bay bay-1=ubuntu@34.0.146.0=10.206.0.22
```

By default `install-topology` rotates `COCALC_CLUSTER_SHARED_SECRET` across all
listed bays using a temporary secret file copied over SSH. Use `--secret-file`
to install a pre-generated shared secret, or `--no-rotate-secret` to only update
topology and preserve existing secrets.

The same command creates a distinct opaque Conat fabric credential for each
bay. Each raw credential is installed only on its owning bay as
`/etc/cocalc/bay-credential`; the seed additionally receives a digest-only
bootstrap manifest. To rotate one bay after installation, use the seed-side
`pnpm --dir packages/server bay-credential` command documented in
`docs/multibay-credentials.md`, install the replacement file on that bay, and
restart only that bay's hub workers before revoking the old credential.

The seed fabric URL must use HTTPS outside loopback. Attached bays never receive
the seed's generic Conat password. Credential files are transferred through
remotely created mode-0700 temporary directories, and the seed consumes the
digest manifest as a one-shot enrollment file. On the first installation use
`--restart-hub-workers`; later enrollment is imported live by the seed watcher.

## Important Constraints

- **Rolling back can delete course disks.** Don't use `bay-rollback-full`,
  `bay-rollback-workers` or a rollout of an older version while a course's VM or
  volume exists, if that version deletes them when their funding ends. The first
  upgrade past it needs a full stop too. See "Upgrading" in
  [`docs/course-sponsored-compute-operations.md`](../../../docs/course-sponsored-compute-operations.md).

- The wrapper scripts expect environment to come from:
  - `/etc/cocalc/bay.env`
  - `/etc/cocalc/bay-workers.env`
  - `/etc/cocalc/bay-topology.env`
  - `/etc/cocalc/bay-secrets.env`
  - `/etc/cocalc/bay-local.env` (loaded last and never regenerated)
  - optionally `/etc/cocalc/bay-overlay.env`
- Production bay services set `COCALC_REQUIRE_SITE_MASTER_KEY=1` and load
  `/etc/cocalc/site-master-key` as a systemd credential. Missing keys fail
  startup instead of creating a new local key.
- The optional `bay-current-cocalc-overlay.env.example` file is intentionally
  transitional. It binds the scaffold to the current repo layout:
  - router and persist from `@cocalc/project-host`
  - hub workers from `@cocalc/hub`
  - migrations through a dedicated `bay-migrate-schema.js` helper that runs the
    current CoCalc schema update path and exits
- The actual bundle entrypoints are intentionally configured through
  `COCALC_BAY_*_CMD` variables instead of being hardcoded here.
- Rollout helpers assume versioned bundles live under
  `/opt/cocalc/bay/releases/<version>` and the active bundle is the symlink
  `/opt/cocalc/bay/current`.
- The release tree under `/opt/cocalc/bay` and the state tree under the bay
  root belong to the bay account, which can replace anything in them. So root
  never reads, writes, follows or executes anything there:
  - **Release and state work runs as the bay account.** Unpacking a bundle
    (root only reads the operator's tarball and pipes it in), hard-link
    copies, asset preservation, the `current` link, the version files,
    pruning, and the postgres and secrets directories all run as
    `cocalc-bay`. The one exception is root's ownership normalisation, a
    `chown -R` that walks physically and never follows links.
  - **The installer runs from a trusted copy.** `install-scaffold.sh` and
    everything it installs as root (units, sudoers, sbin helpers, the
    `needrestart` policy, the overlay environment) come from a root-owned
    copy of `scripts/bay-systemd`, taken straight from the bundle or source
    tree and staged under `/run`. It writes the release's `bin/` as the bay
    account.
  - **Deploy scripts run release commands through `cocalc-bay-run`.** This is
    `/usr/local/sbin/cocalc-bay-run <bay-command>`, root-owned, which runs the
    command as `cocalc-bay` with the services' environment. Migrations use
    `runuser`.
  - **The hub and cloudflared watchdogs run as `cocalc-bay`.** Their only
    privileged actions go through the root-owned `cocalc-bay-hub-ctl` and
    `cocalc-bay-cloudflared-ctl`, which sudoers allows for exactly those
    commands.

## Implementation Scope And Validation

This tree includes rollout helpers, a frontdoor drain/undrain mechanism,
migration execution, and systemd service wrappers. The Rocket overlay in
`env/bay-rocket-bundle-overlay.env.example` supplies bundle-local entrypoints
for the hub, router, persist, schema migration, and cloudflared processes.

The original blanket scaffold backlog no longer describes these helpers.
Their presence does not establish that a particular bay is configured or ready
for production.
Validate the selected bundle, service environment, ingress, monitoring, and
backup/restore workflow on the intended deployment. In particular,
`bin/bay-migrate` runs the configured migration command and records its result;
it does not by itself prove that every schema change is safe to roll back.

## Direct State Handoff

For the first alpha-to-bay cutover, the simplest path is a direct control-plane
state handoff, not a backup restore drill.

On the current launchpad-style source host:

```sh
./src/scripts/bay-systemd/export-launchpad-state.sh \
  --output /tmp/alpha-state \
  --data-dir /home/wstein/cocalc-ai/src/data/app/postgres \
  --pg-host /run/user/1001/cocalc/pg-bef114df \
  --pg-user smc \
  --pg-database smc
```

Copy that directory to the bay VM, then on the bay VM:

```sh
sudo ./src/scripts/bay-systemd/import-bay-state.sh \
  --input /tmp/alpha-state \
  --start
```

By default, import writes a one-shot migration-skip marker because
`postgres.dump` is a full database dump whose schema has already been restored.
Pass `--run-migrations` only when intentionally importing data into a database
that still needs the current release migration step.

This imports:

- the control-plane Postgres DB
- `DATA/sync`
- `DATA/secrets`

By default, `export-launchpad-state.sh` excludes `secrets/launchpad-cloudflare`
so a disposable bay VM does not immediately advertise itself as the existing
public site. Pass `--include-cloudflare` only for an intentional cutover.

It does not attempt a full backup/PITR restore and it does not move
project-host storage.
