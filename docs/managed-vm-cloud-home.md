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

Until the pin moves to a build with all of these, nothing that a production or
staging site can reach may run sb-cloud: no caller, API method, maintenance task
or worker step. As part of moving it:

- record the new build's real `--json` output as test fixtures, and test the
  parser in `sb-cloud.ts` against them: `head`, `summary.data_added`,
  `skipped_total`, `refused`, `key_problem`;
- remove the notes about the old build in `sb-cloud.ts` and `sb-cloud-binary.ts`.

## Rules for callers

Pull and push:

- Always pull into and push from `/home/user` itself, and never rename a folder
  after a pull. sb-cloud remembers a folder by its canonical path, so a renamed
  one has nothing to push from.
- Push only after a pull on this server ended with exit 0. If a pull failed or
  was stopped, pull again; never push.
- Every push has `--fail-on-empty` and `--fail-on-skip`. Never use `--force`,
  `--delete-gone` or `sync`.
- Never run `repair-head --apply` automatically: a person decides.
- sb-cloud's state (`HOME=/var/lib/sb-cloud/home`) is the same for every command
  and stays outside `/home/user`. Keys are never cached
  (`SBCLOUD_NO_KEY_CACHE=1`). If the state is lost, the next push exits 3. That
  is safe, and needs a pull or a person.

Results:

- A save counts only if sb-cloud reports success with a newer HEAD and no
  skipped files. An explicit failure in its output wins over exit 0.
- Do not repeat these, but alert: exit 2 (wrong build or arguments), exit 3
  (someone else pushed), exit 5 (a problem with HEAD), a password that opens
  nothing, a refused or emptied folder, skipped files.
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

SSH: nothing may call `vm-ssh.ts` before its host keys are pinned.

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
  read-only credential. A save needs a read-write one for as long as a save may
  take, not for 3 hours.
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
