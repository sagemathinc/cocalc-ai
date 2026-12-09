# cocalc host bootstrap-update

Operator procedure for moving project hosts to a new `bootstrap.py` through each
host's **host-scope** `bootstrap-environment` selector, followed by a
helpers-scope forced reconcile. It is the reviewed, in-repo form of a manual
procedure: read first, change one host at a time, check the result, and roll
back to the exact previous value on failure.

```
cocalc host bootstrap-update <host...> \
  --desired-version <64-hex sha256 of bootstrap.py> \
  --expect-helper-schema <helper schema version> \
  --require-project-host <version> --require-project-host-running <v1,...> \
  [--apply --record-dir <new private dir>]
```

Without `--apply` the command is a dry run: it does every read and every gate
and writes nothing.

## What it does

Phase A, read-only, for all hosts (also in a dry run):

1. Resolves every host through the **admin** host list. An unknown or ambiguous
   host is a refusal; the command never guesses.
2. Reads each host's deploy status, bootstrap lifecycle and active operations,
   and applies the gates:
   - **project-host-gate**: every effective project-host entry, the observed
     artifact and the running versions match the required project-host;
   - **no-rollback-row**: the host must have exactly one host-scope
     `bootstrap-environment` row with a full sha; this is the rollback value;
   - **lifecycle-unobservable**: the lifecycle must have both the `bootstrap`
     and `helper_schema` items;
   - **pre-state-unstable**: an `in_sync` lifecycle whose installed bootstrap
     is the rollback value; this pre-state is what a rollback restores;
   - **active-op**: no operation may be running on the host.
3. **G0**: every `bootstrap.py` the run could write (the target and each
   rollback value) must download from `https://software.cocalc.ai` with HTTP 200
   and exactly that sha256. A host pointed at a sha the store lacks fetches a 404. Sites that serve bootstrap artifacts from another store are not
   supported.

Phase B, with `--apply`, one host at a time:

1. Fresh reads and gates (the rollback value must equal the one G0 verified).
2. W1: set the host-scope `bootstrap-environment` to the target.
3. W2: `reconcile --force-bootstrap --bootstrap-scope helpers`, waited on.
4. C: read the lifecycle; any read that is not `in_sync` is re-read every
   `--reread-interval` until `--reread-timeout`; only an `in_sync` read is
   judged. The installed bootstrap must be the 12-hex prefix of the target and
   the helper schema must equal `--expect-helper-schema`. An `in_sync` read on
   the old values fails.
5. P: a deploy status read compares the main-service pids with the Phase B
   baseline. P runs on every path after a write, before any rollback decision.
   A changed pid stops the run without a rollback: the helpers scope must not
   restart services.

On a failed check (or a reconcile operation that finished with status
`failed`), the command rolls back: R1 sets the selector back to the pre-read
value, R2 runs the helpers reconcile, R3 checks against the pre-state, and P
runs again. Authentication errors and unclassified errors (network, timeouts,
unknown codes) never lead to more writes: the run stops.

The command never calls `host deploy rollback` (a full reconcile that restarts
project-host), `software deploy`, or `resume-default`.

## Expected skips

A SKIP stops the run unless it is listed in advance with its exact reason:

```
--expect-skip <host>=lifecycle-unobservable
```

The same host skipping for any other reason stops the run, and an expectation
that is never used is an error.

## Without the project-host gate

Off production, the project-host inputs are optional. When they are not given,
the gate is not evaluated and the report carries a loud `NO PH GATE` warning.

## Production

A run is production unless `--non-production` is given **and** the API origin
is on the built-in allowlist of non-production origins (loopback and the
public staging site). No server-side environment signal exists, and there is no
list of production origins: anything else is production. On production,
`--apply` requires the project-host gate inputs.

## Records

`--apply` requires `--record-dir`, a new directory (mode 0700, not inside a git
worktree). Every read and write is one JSON file, created once and made
read-only; a manifest and `SHA256SUMS` are written and verified at the end.
Records contain host ids and account ids: keep them private and never commit
them.

The manifest records the tool version, the full argv, the start and end
times, and per host the outcome, whether a write was attempted, the rollback
value and the pre-state. The helper read's raw ssh result (exit code, stdout,
stderr; never the config or keys) is recorded here and not printed.

A record that cannot be written never skips the pid check or a stop: the
failure is latched, no further write is made, and the failure is reported.
Exit precedence: after a host write, the safety outcome (4, 5 or 7) stands and
the record problem is reported with it; before any write, or after an
otherwise successful run, a record problem is exit 6.

The recorded argv is redacted: the value of any option that names a key,
cookie, token, password, secret or bearer is replaced (paths of `*-file`
options are kept).

If a record failure stops a run after W1 but before W2 (exit 5), the host's
selector may already be on the target without a reconcile: the host applies
the target at its next bootstrap or reconcile unless it is restored. With
finalized records, use `--rollback`. Otherwise do R1 by hand from the
per-step records (`cocalc host deploy set --host <host> --artifact
bootstrap-environment --desired-version <recorded rollback sha>`), then a
helpers reconcile (`cocalc host reconcile <host> --force-bootstrap
--bootstrap-scope helpers --wait`).

`SHA256SUMS` protects against accidental change only: whoever owns the
directory can rewrite it. If the command stops on an internal error (exit 5),
the directory is not finalized (no manifest or `SHA256SUMS`), so `--rollback`
cannot use it; recover by hand from the per-step records, which name every
read and write in order.

## Rollback from records

```
cocalc host bootstrap-update --rollback <record dir> --require-project-host ... [--apply --record-dir <new dir>]
```

The hosts, the target and each pre-state come only from the verified input
records. Before any write, every host gets a fresh project-host gate, lifecycle
gate and active-op gate, and a compare-and-set read: a host is rolled back only
if its selector still equals the target of that run. The API has no server-side
compare-and-set; the read is repeated immediately before the write, and the
remaining window is a known race.

## Helper read over ssh

`--verify-helper-ssh` reads the installed helper's sha256 and its
`RUNTIME_USER` / `ALLOW_LOOPBACK_RUSTIC_REST` lines over ssh and compares the
sha with the value computed from the target `bootstrap.py`. It needs **its own
approval for each use on production**; the command cannot enforce that and
only keeps the read narrow:

- one host only, never with `--batch`, never on by default;
- the ssh config and its known_hosts file are pinned by sha256;
- configs with `Include`, `Match`, global options or several matching blocks
  are refused, so exactly one `Host` block applies;
- the Host block may use only an allowlist of keywords (HostName, User, Port,
  IdentityFile, IdentitiesOnly, UserKnownHostsFile, StrictHostKeyChecking,
  HostKeyAlias, ProxyCommand and a few connection settings); anything else,
  such as KnownHostsCommand, LocalCommand, ProxyJump or ControlMaster, is refused;
- every pin is checked before any write; a failed pin refuses the run (exit 2);
- `/usr/bin/ssh` is spawned without a local shell; an allowed ProxyCommand runs
  via the user's shell as reviewed config;
- ssh reads only the bytes that were checked: the config and known_hosts are
  read and sha-checked once before any write, then staged as 0400 files in a
  private 0700 directory that is removed afterwards, passed with `-F` and
  `-o UserKnownHostsFile=` (command-line options win over the config), plus
  `GlobalKnownHostsFile=/dev/null`, `BatchMode=yes`,
  `StrictHostKeyChecking=yes` and a fixed remote command;
- a pinned config may contain a `ProxyCommand`; it is accepted as reviewed
  operator config because the sha pin covers the whole file.

An unreadable `RUNTIME_USER` line is NOT OBSERVED.

## Limits

- The active-op gate is a read before the writes; an operation started between
  that read and W1 is not detected.
- A host's metadata `bootstrap_version` / `bootstrap_channel`, if set,
  overrides the deployment row and is not visible to this command; the
  post-check is what proves the result.
- Hosts are handled strictly one after another.
- Reconcile waits use the global `--timeout` (default 10 minutes); `--apply`
  refuses a timeout under 180 seconds, because a helpers reconcile takes about
  two minutes.

## Exit status

| code | meaning                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------- |
| 0    | every host passed (or would pass, in a dry run); with --rollback: every host was restored to its pre-state     |
| 1    | CLI startup or login failure, before this command ran                                                          |
| 2    | refused before any write                                                                                       |
| 3    | stopped with no write on the stopping host                                                                     |
| 4    | FAIL with ROLLBACK OK (the forward change still failed)                                                        |
| 5    | ROLLBACK FAILED, a stop after a write, a main-service restart, or an internal error (writes may have happened) |
| 6    | record-integrity failure                                                                                       |
| 7    | ROLLBACK APPLIED, NOT OBSERVABLE                                                                               |
| 8    | every host passed, but the requested helper read was not observed                                              |

Automation must use the exit status, not the JSON contents.
