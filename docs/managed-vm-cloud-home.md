# Cloud /home for managed VMs

**In development.** The code is in `src/packages/server/compute/cloud-home/`.
Nothing calls it yet, and nothing offers or accepts a cloud /home.

A managed VM with a cloud /home keeps `/home/user` in Cloudflare R2, as one
encrypted `sb-cloud` volume. The VM's own disk is a working copy: restored when
a server starts, saved on a timer, and saved again before the server is
deleted. A stopped VM then needs no provider disk.

A volume holds the whole home and nothing else. There are no separate volumes
for folders inside it: they would be saved twice. The `role` column of
`compute_cloud_volumes` is always `home`; any other value is refused. It stays
because the encryption of the volume's password binds it.

## Before anything runs sb-cloud

**The pinned build is not yet the one the code needs.** `SB_CLOUD_SHA256` is the
build of sagebrush-agent `2a7cff2`. It lacks these flags and checks:

| Missing in the pinned build                            | Until the pin moves                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------ |
| `push --fail-on-empty`, `push --fail-on-skip`          | every push is refused (exit 2) and saves nothing                   |
| `key_problem`                                          | a wrong password is a general error, like any other failure        |
| `key_file`, `SBCLOUD_KEY_FILE`                         | a volume with many key files can take minutes to open              |
| the check for a HEAD that names an incomplete snapshot | that HEAD problem isn't reported (other HEAD problems are: exit 5) |

Its checksum can't be verified independently either: nobody can rebuild that exact
file. The new pin must come from a reproducible build of the tool, with the
checksum committed in the tool's repository. The same goes for a site that
overrides the binary (`managed_vm_home_sb_cloud_sha256`).

Until the pin moves to a build with all of these, nothing that a production or
staging site can reach may run sb-cloud: no caller, API method, maintenance task
or worker step. As part of moving it:

- record the real `--json` output of that very binary as test fixtures, and test
  the parser in `sb-cloud.ts` against them: `head`, `summary.data_added`,
  `skipped_total`, `refused`, `key_problem`;
- remove the notes about the old build in `sb-cloud.ts` and `sb-cloud-binary.ts`.

## Buckets

An operator creates one private R2 bucket per location where it is needed, and
lists them in the site setting `managed_vm_home_buckets`, e.g.
`weur=example-vmhome-weur, enam=example-vmhome-enam`. The hub only reads buckets
(`buckets.ts`). It never creates, configures or deletes one.

The check reads each listed bucket with the site's R2 API token. A bucket is as
required if R2 says that:

- it exists in the account, under this name, in the listed location, and in the
  default jurisdiction;
- no active lifecycle rule does anything but abort unfinished uploads. A `/home`
  that hasn't changed for long is live data, so nothing but the hub may delete a
  save;
- it has no active lock rule, which would refuse a new HEAD or the deletion of a
  `/home`;
- its public `r2.dev` address is off, and so is every domain attached to it. An
  answer that doesn't say so doesn't count as off.

The result is kept in `compute_cloud_volume_buckets` for 26 hours, and counts only
for the same account and location. The check makes several requests. A problem that
one of them shows counts at once, whatever happens to the others. "As required"
needs a usable answer to each. An answer in another form than Cloudflare documents
isn't usable, down to the last part of each lifecycle and lock rule, also of a disabled
one, except that no `rules` at all in an otherwise empty answer is taken for no rules.
(To be confirmed with real buckets before the launch, and also that they send no
`null` for a part that isn't there: that would make every check unusable.) If nothing was found but not all could be read, the bucket keeps its
last result, good or bad, until that expires. Only one check runs at a time on a
bay, so a result never replaces that of a check which looked later.

Nothing runs the check yet. It should run every hour, and alert if a bucket isn't as
required or couldn't be read (`problems`, `unread`). It must also alert if no check
of this bay was completed lately. The check may have thrown, may hang, or may have been
skipped because another one was running (`undefined`). Look at the stored `checked_at`
for this, not only at what the check returns: a result that is older than the stored one
isn't stored, but it is still returned.

A new volume goes to the listed bucket nearest to its VM, by a fixed order of all
locations, so there are no ties. Where the VM is, is told by the start of its region's
name. The name isn't looked up, so any `us-...` is in North America. A name that says
nothing is refused. If the nearest bucket isn't
verified, the volume is refused rather than put farther away: a volume never
moves. Its row records the bucket, and nothing looks at the list again for it. So
removing a bucket from the list only stops new volumes, and the check no longer
covers it: keep a bucket listed while it holds any, or check it by hand.

With several bays, the seed bay owns the list, and the others get a copy, as for
every site setting. Each bay checks the buckets itself and uses only its own
results. The bay that owns a VM places its volume.

What the check can't see:

- whether the parent key (`managed_vm_home_r2_access_key_id`) may use the bucket,
  or is allowed more than these buckets. The operator limits it to them. If it may
  not use a bucket, the first command of a new volume fails, before anything is
  saved;
- a change made after the check, or a bucket that was deleted and created again
  in the same location since;
- that Cloudflare keeps the data where it says: a location isn't a legal
  guarantee.

## Rules for callers

Pull and push:

- Always pull into and push from `/home/user` itself, and never rename a folder
  after a pull. sb-cloud remembers a folder by its canonical path, so a renamed
  one has nothing to push from.
- A volume that was ever saved, or may have been: push only after a pull on this
  server finished and was checked (next point). If a pull failed or was stopped,
  pull again; never push.
- Mark a folder as restored (`markRestoredCommand`) only if the pull ended with
  exit 0, its result names a well-formed HEAD that is the version to restore, and
  it has no `stale_total` (files restored at an older version).
- A volume that was never saved has nothing to pull: see
  [The first save](#the-first-save).
- Every push has `--fail-on-empty` and `--fail-on-skip`. Never use `--force`,
  `--delete-gone` or `sync`.
- Never run `repair-head --apply` automatically: a person decides.
- sb-cloud's state (`HOME=/var/lib/sb-cloud/home`) is the same for every command
  and stays outside `/home/user`. Keys are never cached
  (`SBCLOUD_NO_KEY_CACHE=1`). If the state is lost, the next push exits 3. That
  is safe, and needs a pull or a person.

Results:

- A save counts only if sb-cloud reports success with a newer HEAD, and nothing
  in its output speaks against it: any failure marker, unreadable files, skipped
  files. That wins over exit 0, and a marker counts by being there, also as
  `null`.
- Output that was cut is a failure, never a success, also with exit 0. `vm-ssh.ts`
  keeps 1 MB, and a result lists every index file of the repository. Pass
  `stdout_cut` on to the parser.
- Do not repeat these, but alert: exit 2 (wrong build or arguments), exit 3
  (someone else pushed), exit 5 (a problem with HEAD), a password that opens
  nothing, a refused or emptied folder, skipped files, output that was cut.
- Any other failure says nothing about the volume or its password; an sb-cloud
  without `key_problem` doesn't say when the password is wrong. Nothing here
  retries by itself. A caller that does must count its attempts, stop when
  `sbCloudRetryMayHelp` says so, and alert then.
- No failure means that a volume is new. Neither does `"head": null`, which
  `status` also reports for a repository that exists but has no save, and for a
  bucket or name without any repository. It may not even open the repository, so
  it doesn't show that the password is right. Create a repository only if the
  hub's own record says that the volume was never saved.
- Only a confirmed HEAD is a save. A push that failed can leave a snapshot
  behind that HEAD doesn't name.

`--fail-on-empty` protects a saved home from being replaced by an empty one. It
doesn't refuse an empty _first_ save.

SSH: nothing may call `vm-ssh.ts` before its host keys are pinned.

## The first save

HEAD doesn't exist before the first push, and a pull then fails with "nothing
pushed yet". So the first save has no pull before it. It is allowed only if all of
these hold:

1. the hub's own durable record says that the volume was never saved, and that no
   push of it was ever started;
2. `init` succeeded (it may be repeated: it leaves an existing repository alone);
3. R2 explicitly reports that there is no HEAD (`"head": null` in a result that
   has nothing against it).

Then the folder is marked, and pushed. A pull that failed, for whatever reason, is
never a sign of a new volume. Neither is a save that may have happened: once a
first push was started, the record no longer says "never saved". If a HEAD is
found then, it is restored with a pull like any other. If none is found on a new
server, a person must look.

If someone else did save meanwhile, the push exits 3 and changes nothing.

## What the check before a push covers

Right before a push the VM checks that `/home/user` is still the folder this
server restored (`vm-home-guard.ts`). It catches a home that is unmounted,
replaced or empty, but it has limits:

- It looks once. A folder replaced after the check isn't noticed. One emptied
  after it is refused by `--fail-on-empty`, unless files go while the push is
  already reading.
- A folder is recognized by its filesystem, inode and creation time. Where the
  filesystem doesn't tell the creation time, a new folder that got the old
  one's inode number passes.
- The VM's user is root there, so this protects from accidents, not attacks.

## Credentials and the password

A VM gets a temporary R2 credential, limited to its volume, and the volume's
password. Both are in memory-backed files that the VM's user can read. So
**everyone with a shell on the VM can copy them**, a collaborator included.
Removing that collaborator later doesn't take them back:

- The R2 credential can't be revoked by itself. A read-write one stays valid
  until it expires, up to 3 hours. Rotating the parent key ends it, together
  with those of all other VMs.
- The password stays the same. Without a credential it opens nothing in R2, but
  it does open any copy of the repository's files made earlier.

A PR that puts these on a VM must first settle:

- **Shorter credentials.** One must outlive the command that uses it, because
  sb-cloud reads it only at the start. A restore only reads, so it can use a
  read-only credential. A pull then can't do its one write, the record of what
  the folder was restored from (`bases/` in the volume). sb-cloud ignores that
  failure, so retention must not depend on those records. A save needs a
  read-write credential for as long as a save may take, not for 3 hours.
- **A new password after a collaborator is removed**, as an option. sb-cloud has
  no command for it yet. It also wouldn't help against someone who copied the
  volume's key file together with the old password: the two still open whatever
  that person can read. Only a new volume does.

The credential for the hub's own reading of HEAD (`verify`) is always read-only.

## Deleting a volume

The hub deletes its copy of the volume's password first, and then the volume's
objects in R2. Neither step alone is enough: someone who had a shell on the VM
may still have the password, and until the objects are gone they exist, only
encrypted.
