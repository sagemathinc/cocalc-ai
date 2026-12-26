# Cloud /home for managed VMs

The code is in `src/packages/server/compute/cloud-home/`. The compute worker calls it
for a VM that has one ([In the life of a VM](#in-the-life-of-a-vm)). People see it as the
VM's **cloud drive**. It is off until an admin offers it ([Offering it](#offering-it)).

A managed VM with a cloud /home keeps `/home/user` in Cloudflare R2, as one
encrypted `sb-cloud` volume. The VM's own disk is a working copy: restored when
a server starts, saved on a timer, and saved again before the server is
deleted. A stopped VM then needs no provider disk.

A volume holds the whole home and nothing else. There are no separate volumes
for folders inside it: they would be saved twice. The `role` column of
`compute_cloud_volumes` is always `home`; any other value is refused. It stays
because the encryption of the volume's password binds it.

## Offering it

The site setting `managed_vm_home_offered` (Backups & Storage, Cloudflare R2, with "Show
hidden") says who may create such a VM: `no` (the default), `admins` or `yes`. It changes
nothing for VMs that exist: they start, are saved and are charged as before.

`cloudHomeOffer` (`offer.ts`) offers it only if a price, the storage, a bucket and the hub's
sb-cloud binary are in order, and the account's limit isn't 0. If one of them is missing,
nobody sees the choice, and the hub's log says why.

`requireCloudHomeOffer` checks the VM itself. It is refused:

- with a provider that can't confirm that a stopped VM's server is gone for good, and for Windows;
- for Spot, also as a fallback: such a server can be taken away before its last save;
- together with a persistent home volume, or with a time at which the VM is deleted;
- if a course pays for the VM;
- if an agent asks for it, as each VM that an agent creates has a time at which it is
  deleted. The VM's owner has to create it;
- above the account's limit of drives, or twice that many new ones within 24 hours, also
  if they were deleted.

It can't be changed later: a VM is created with it or without it.

## The build of sb-cloud

No build is part of CoCalc, and no build is pinned yet; a site names one in its settings.
An operator

1. puts the binary on the disk of every hub (`<data>/sb-cloud/sb-cloud`, or the path in
   `COCALC_SB_CLOUD_BINARY`);
2. sets `managed_vm_home_sb_cloud_sha256` to its sha256, after comparing that with the
   release of the tool.

A hub installs it on VMs and runs it itself only if the two agree. If they don't, or the
setting is empty, no VM with a cloud `/home` starts. One that runs goes on being saved with
the build that it has, but the hub can't confirm those saves. So it isn't stopped, nothing
on it is deleted, and admins are told once a day for each hub. Once the setting is right
again, all of that goes on by itself.

The build must know `push --fail-on-empty`, `push --fail-on-skip`, `pull --rev` and
`pull --record-as`, and report `key_problem` and `key_file`. An older one refuses what it
doesn't know, and changes nothing.

**Never go back to an older build.** Once a server has restored its `/home` with
`--record-as`, only builds that know this option can save it.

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
one. There are two exceptions. No `rules` at all in an otherwise empty answer is
taken for no rules. And the `conditions` of a lifecycle rule may have no `prefix`:
R2 leaves it out for a rule for the whole bucket, also for the one that every new
bucket has. (Seen with a real bucket, whose other answers were as documented. Not yet
seen: a real lock rule, and a rule with a date.)

If nothing was found but not all could be read, the bucket keeps its
last result, good or bad, until that expires. Only one check runs at a time on a
bay, so a result never replaces that of a check which looked later.

The check runs every hour, and within minutes for a bucket that was just listed.
`alertCloudHomeBuckets`, a task of its own, tells the admins if a bucket isn't as
required, or has had no complete check for 3 hours. It looks only at the stored
results, so it also notices a check that throws, hangs or doesn't run.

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
- Files are restored into a new folder, never into `/home/user`. It may take the place of
  `/home/user` only if `confirmSbCloudRestore` says so: the pull ended with exit 0, both
  its `head` and its `restored` are the version that the hub read in R2 before, and no file
  was restored at an older version (`stale`, `stale_total`, `stale_incomplete`), and only
  with a grant ([How a restore ends](#how-a-restore-ends)).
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

- A save counts only if sb-cloud reports success with a newer HEAD, or that nothing
  changed since HEAD (next point), and nothing in its output speaks against it: any
  failure marker, unreadable files, skipped files. That wins over exit 0, and a marker
  counts by being there, also as `null`.
- A push that saves something makes a new generation of HEAD. One that finds nothing
  new says `"unchanged": true` and names HEAD as it is, after reading it again. That
  is a good save too: `/home` is what R2 has. `confirmCloudVolumeSave` accepts it only
  for exactly the save the hub confirmed last, or a newer one that the hub couldn't
  confirm at the time, and only if the hub reads the same HEAD in R2. It adds no
  bytes. A success that names the HEAD before the push without saying `unchanged`
  isn't a save. Each push is recorded once, however often it is confirmed
  (`push_confirmed_attempt`).
- Output that was cut is a failure, never a success, and is never retried,
  whatever the exit code, and also if the run was killed later: the next run would
  print as much. Only exit 5 still says that HEAD is broken. `vm-ssh.ts` keeps the
  first 1,000,000 characters (JavaScript's, not bytes), `hub-run.ts` 16 times as
  many, and a result lists every index file of the repository. Every way of running
  sb-cloud must say in `stdout_cut` whether it cut any.
- Do not repeat these, but alert: exit 2 (wrong build or arguments), exit 3
  (someone else pushed), exit 5 (a problem with HEAD), a password that opens
  nothing, a refused or emptied folder, skipped files, output that was cut.
- Any other failure says nothing about the volume or its password; an sb-cloud
  without `key_problem` doesn't say when the password is wrong. Nothing here
  retries by itself. A caller that does must count its attempts, stop when
  `sbCloudRetryMayHelp` says so, and alert then. (The timer's saves go on once an
  hour after that, see [Restoring and saving](#restoring-and-saving).)
- No failure means that a volume is new. Neither does `"head": null`, which
  `status` also reports for a repository that exists but has no save, and for a
  bucket or name without any repository. It may not even open the repository, so
  it doesn't show that the password is right. Create a repository only if the
  hub's own record says that the volume was never saved.
- Only a confirmed HEAD is a save. A push that failed can leave a snapshot
  behind that HEAD doesn't name.

`--fail-on-empty` protects a saved home from being replaced by an empty one. It
refuses only that: an empty _first_ save is made, and if HEAD is empty already, the push
says `unchanged`. So the check before a push refuses every empty folder, before sb-cloud
runs (see [What the check before a push covers](#what-the-check-before-a-push-covers)).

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

If someone else did save meanwhile, the push exits 3. It doesn't replace HEAD, but
it may leave a snapshot behind that it had already uploaded.

## The hub's record and its own runs

The hub reads each volume's HEAD in R2 itself (`hub-head.ts`) and doesn't rely on
what a VM reports. The volume's row in the database of the VM's owning bay
(`volumes.ts`) changes only on that basis.

- Every push is recorded before it starts (`startCloudVolumeSave`), with a number
  and the server it runs on. That is what "no push was ever started" in the rule for
  the first save means.
- The commands that write to R2 can't be built from data, only from a permit that
  `volumes.ts` issues after its check on the locked row: `startCloudVolumeSave` for
  one push, `startCloudVolumeInit` for one init. A permit is used once and ends with
  the hub's process. After a restart of the hub, or for a repeated push, start
  again. Each is numbered on the row (`push_attempt`, `init_attempt`), and only the
  latest one can be recorded. That doesn't stop an older command that is still on its
  way to the VM: the caller must run one at a time, and on the VM a run waits until an
  earlier one has ended ([Restoring and saving](#restoring-and-saving)).
- An init is recorded only by `recordCloudVolumeInitialized`, after the hub has read
  once more that there is no HEAD. Both init functions say what to do if they didn't
  permit or record it. `superseded`: stop, the VM has another server, is being
  deleted or doesn't have this volume. `problem`: alert, the volume is new, but R2 or
  its row says otherwise. `decide-again`: the row has changed, so decide again what
  the server starts from.
- What a server starts from is decided in `volume-start.ts` and nowhere else: a
  new repository, an empty folder or the last save. If the record and R2
  disagree, nothing is created or restored, and a person must look.
- A save is recorded only by `confirmCloudVolumeSave`, with the permit of that very
  push, after the hub has read the same HEAD as the VM reported. Only the server
  that restored the volume may save it, and only its latest push counts. Call it only
  for a push whose outcome is `ok`.
- Which save a server starts from, or that it starts with an empty folder, is recorded
  before anything is put on its disk (`beginRestore`). A later try on the same server may
  only use the same one. If HEAD is another one by then, the restore fails, and the next
  start is a new server.
- A server's start is recorded by `recordCloudVolumeStart`. The hub reads HEAD once more
  before: it must still be what was restored, or still not exist.
- A HEAD that couldn't be read is `unknown`: not an empty volume, and not a
  failed save. Each of these functions then returns the reason, and has recorded
  nothing. Ask again only as `hubHeadRetryMayHelp` allows, with a stored count
  of the attempts: 3 in all while the volume is still opening, 5 when the hub
  was busy or for a general failure. Then alert. `paused` is no attempt, because
  nothing was run: wait until `paused_until`. A password that doesn't open the
  volume, a broken HEAD (exit 5, `head-problem`), output that was cut and wrong
  arguments (exit 2) alert at once.
- One volume can't keep the hub busy. A VM's user can add many key files, also ones
  that are costly to try, and sb-cloud has no option to try only some. So a run gets
  2 minutes of CPU time and 3 minutes in all, which is enough for about a hundred
  usual ones. A volume has one run at a time, and the volumes of one account have at
  most 2 of a hub's 4 places. A volume that used up its run isn't opened
  again for 10 minutes (`paused`), then 20 and so on, up to 6 hours. That is on its
  row (`head_paused_until`), so it outlasts a restart of the hub.
- A run that a signal killed also counts as used up, such as one that was killed because
  the hub had no memory left. So trouble on a hub can pause volumes that are fine. A
  pause ends by itself, but the next one is longer until HEAD could be read once. To end
  one at once, after the cause is gone, an operator resets it in the database of the
  volume's owning bay:

  ```sql
  UPDATE compute_cloud_volumes
     SET head_pauses = 0, head_paused_until = NULL
   WHERE id = '<volume id>';
  ```

- The limit of 2 places per account holds in each hub process, so two accounts can take
  all 4 places of one. Others then wait, or get `busy`.
- A run's password and credential are in the hub's private tmpfs until it ends. If they
  can't be removed then, that is logged, and they stay there until that hub has ended
  and another one starts.

sb-cloud on the hub parses data that a VM can write, so `hub-run.ts` runs it only
in a sandbox: `COCALC_SB_CLOUD_SANDBOX`, a JSON array of arguments put before the
binary. Without it the hub refuses. `COCALC_SB_CLOUD_ALLOW_UNSANDBOXED=1` is for
development only, and refused with `NODE_ENV=production`. The hub also needs
`setpriv`, `prlimit` and a private tmpfs. `startHubSbCloudRunner` checks all of this
when the hub's worker starts, before any credential is made.

## Restoring and saving

`run.ts` has the steps on a VM: `restoreCloudHome` on a new server, `saveCloudHome`
from then on. Each makes one try and records how it ended.
Only one of them may run for a VM at a time: that is up to the caller. `nextSaveAt`
doesn't say it: during a long save its time is already past.

**All of `/home/user` is saved**, caches included. There is no list of files to leave
out.

**Restore.** The VM may become ready only after `restored`. That answer is about this
server at that moment. So the write that makes the VM ready must check, on the locked
row, that the VM still has this server and is meant to run. Everything else means that
there is no `/home` yet, never an empty one:

- `not-yet`: R2 couldn't be asked yet, or the volume takes long to open. Nothing is
  known to be wrong. Show the VM as still starting, and ask again, not before
  `retry_at`. The tries are counted on the row, and too many become `failed`;
- `failed`: stop the VM and show the message. The same server isn't tried again; the
  next start is a new server;
- `superseded`: the VM has another server now, or is being deleted. Do nothing.

Before the pull, what the files take on a disk (`home_bytes`, measured on the server with
`du` right after the last save) is compared with the room on this one. There must be room for them and a tenth more, at least 2 GB. Otherwise nothing
is restored, and the message says how much room is needed. If the size isn't known
(the hub never confirmed that save; the size of an older one says nothing about it),
the tool's own check remains. It also refuses before it changes anything, but asks for
no room to spare. If the hub's check was made, the tool's is left out
(`--no-space-check`): it counts the holes of sparse files, so it can refuse what fits.

So a home can be saved well and still be too large for the next start on a disk of the same
size. The room on the server's disk is recorded at its start (`disk_room_bytes`), and
`cloudHomeSaveHealth` says after each save whether that would be so (`needs_larger_disk`).
The owner must be told while the VM still runs.

### How a restore ends

The files are copied into a new folder, `/home/.cocalc-restore` (`vm-restore.ts`). Only
when all of them are there, complete and written to the disk, are that folder and
`/home/user` exchanged, in one step of the file system. So `/home/user` is always one of
the two, whole. The server then notes which folder it is, outside `/home`; without that note
nothing is saved from it. What was in `/home/user` before stays beside it, as
`/home/.cocalc-before-…`, and is deleted with the server. Until then it needs room on the disk.
So if a try left much of a copy there that the next one can't go on with, that one can end for
lack of room. A new server has all its room: stop the VM and start it again.

From the exchange on, the server may have the only copy of something. So the hub always has
to know whether it happened (`restore-grant.ts`):

- every try has a number, on the volume's row and on the server, and a server does nothing
  for a lower one than it has seen;
- the exchange needs a grant on the row. It is written only while the VM is meant to run and
  wasn't stopped since the try began;
- the grant stays until the server has said how that try ended. While it is there, the server
  isn't deleted and nothing else is restored;
- after a lost connection, a restart of the hub, or a stop, the hub takes a new number to
  the server and asks. From then on no earlier try can change the answer.

If the server doesn't answer, the VM neither starts nor stops. That doesn't go on without end:
the server is held, as below, once it has given no usable answer for 30 minutes if it has
`/home`, or for 3 hours if it isn't known whether its restore ended. The time counts from the
first time on (`no_answer` on the row), through other starts and stops, until the server has
said whether it has `/home`, or that all of the save is on it, or until its files were saved.
An earlier copy that doesn't end within the 3 hours is a failed restore: nothing on that server
is needed. So with a restore under way, the admins' alert comes up to 3 hours after the first
silence.

Two cases aren't silence, and have limits of their own:

- **A start whose exchange isn't done, try after try**, because it fails or because the command
  never got there. After each try the server says that it hasn't happened, and that no late one
  can still do it, so nothing on it is the only copy. After five such answers, and at least 10
  minutes after the first of them, the start has failed: the VM is stopped, its server deleted,
  and admins are told. So a short fault of its disk doesn't end a start. A try without an
  answer doesn't count, and doesn't begin the count anew; only a new server does
  (`not_exchanged` on the row).
- **A stop while the hub can't read the bucket.** The server says that it has `/home`, but the
  hub can't read which save that came from, so it doesn't know what the final save has to be
  based on. The stop waits, and asks again every minute. Nothing is given up without a person,
  also if nobody pays. Admins are told after an hour. A daily list has it too, if the
  restore has been undecided for an hour (`alertUndecidedStops`).

Each restore and save is recorded with its time, its size and where the VM and the drive are
(`compute_resource_events`, `cloud_home_restored` and `cloud_home_saved`; of the regular
saves of a VM at most one every 15 minutes).

### A held server

If what a server says about its `/home` isn't what its volume's row says, or it says nothing for
too long, the server is **held**: nothing on it is read, saved, restored or deleted before an admin has looked. That is
so whatever its owner or CoCalc does meanwhile: a stop, a start, an account that is closed or
can't pay. Only an owner who deletes the VM together with its files ends it. Its owner reads
that admins have been told. The admins get a list each day.

A held server is **switched off** at the provider, with its disk as it is, and its charge ends
then, as by any stop. So its programs don't go on for days, for nothing or at its owner's cost.
Until it is off it is charged like any server, the stop is tried again, and the list says that
it isn't off yet. (Every provider that a VM with a cloud `/home` can have keeps the disk of a
server that is switched off. One that doesn't needs another rule here first.)

1. `cocalc vm held-servers` lists them. `why` is the first thing that didn't agree:
   `mark` (the note that the server has `/home` names another volume, server or save),
   `note`, `half` or `record` (its notes about the restore), `folder` (`/home/user` isn't the
   folder that was noted), `unreadable` (the identity of a folder can't be read), `no-answer`.
2. Look at its disk from another machine, read-only: then nothing on it changes, and none of
   its owner's programs run. The places: `/home/user`, `/home/.cocalc-restore`,
   `/home/.cocalc-before-*`, `/var/lib/sb-cloud/restored-home.json`,
   `/var/lib/sb-cloud/restore/`. If the provider allows that only with a copy of the disk, make
   one. Don't switch the server on to look: its owner has access to it then, and the hub
   switches it off again a few minutes later.
   A start that its owner asks for isn't sent to the provider: it ends at once, with the same
   message.
3. Decide with `cocalc vm held-server-decide <vm id>` and these options: `--decision keep` or
   `--decision give-up`, and `--instance` and `--since` with what the list says there. Add
   `--decided-keep` if `decided` was `keep` in it: `give-up` then takes that back. If the list
   isn't right any more (another server is held, the same one is held anew, or another admin
   has decided), the decision is refused and nothing is done: look at the list again.
   - `keep`: `/home/user` is right as it is now. (Put it right before.) It is saved from then
     on: when its owner starts the VM, or by the stop that waits. CoCalc switches the server
     on for that, also if its owner's account can't pay. It has 30 minutes from the decision
     on to say that it has marked the folder. If it doesn't, it is held again (`no-answer`),
     admins are told, and it can be decided again.
   - `give-up`: nothing on the server is needed. It is deleted, and what wasn't saved is
     lost. If the VM was in use, its owner is told so. The next start restores the last save.

   Who decided what is recorded in the same step (`cloud_home_server_hold_ended`, with the
   status `success`). A decision that was refused is recorded as `failure`, with the reason. (A
   second `keep` isn't recorded: that was decided before.)

The list and the decision are about the bay that is asked. With more than one bay, ask the one
that the daily alert names.

A volume that is being deleted (its owner's account is closed) can't be saved any more, so
`keep` is refused then.

**One run at a time, with an end of its own** (`sbCloudRunCommand`). The hub's SSH
connection can be lost, or end at its time limit, while sb-cloud goes on. So the limit is
also kept on the VM, up to half a minute shorter than the hub's, and then the whole
process group is killed. A run holds a lock until everything it started has ended. The next
one waits for that within its own time. It doesn't end the earlier one, because what that
saves is needed too.

A push may be killed at any moment: HEAD moves in one step. Only if that happens in the
instant between that step and sb-cloud's own note of it does the next push take HEAD for
someone else's (exit 3), and an operator has to look. A push that is refused in the same way
while the newest save is still the one it is based on is only tried again: see "Cleaning up".

**Save.** A running VM is saved every 15 minutes (`nextSaveAt`), and when its owner
asks. The 15 minutes count from the end of the last save, or from the start of a push
if the hub couldn't confirm it or never learned how it ended. One save may take up to an
hour. After a failed save the next one comes after 5 minutes, and after 5 failures in a
row once an hour.
They don't end, because each saves what changed since: a storage that was down for two
hours must not end all saving. If a failure doesn't pass by itself, the row says who has to
act (`save_waits_for`). What the owner can repair is tried once an hour: nobody has to tell
CoCalc that a file was deleted. What only an operator can repair isn't tried:

| `save_waits_for` | Why                                                                                                                                              | What tries again                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `owner`          | a file is too large, `/home` is larger than the membership allows, is empty or isn't the restored folder                                         | the owner's request, the timer once an hour, and the final save |
| `operator`       | someone else saved the volume, its HEAD is damaged or isn't what the VM reported, the password opens nothing, the tool or its output is not ours | the final save, once. A person at CoCalc looks at it            |

A confirmed save ends both, and so does a restore on a new server. After looking at a
volume whose VM still runs, an operator lets it save again in the database of the
volume's owning bay:

```sql
UPDATE compute_cloud_volumes
   SET save_waits_for = NULL, attempts = 0
 WHERE id = '<volume id>';
```

A push that worked but that the hub couldn't check yet is `unconfirmed`: not a save,
and not a failure. The next save comes at the usual time, also while the hub's own look
at R2 is paused for longer. It saves what changed since, or finds nothing new, and
confirming it covers the earlier one. Too many in a row count as a failure. What it has
stored is counted at once (`pushed_bytes_since_measured`), since it costs storage.

**What the owner is told** is in `cloudHomeSaveHealth`: from the first failed save on,
since when saves fail, why (without anything secret), and when the last good save was.
`lasting` says when that isn't enough and the owner and the admins must be notified:
after 5 failures in a row, if someone has to act, or if nothing was saved for 2 hours
(`overdue`: no save has to have failed for that, the hub may be unable to check any). It is
read from the row, so a
notice that couldn't be sent can be sent later. The notices (`notices.ts`) and the VM's
page show it. They matter: one file that is too large ends all timed saves, and without a
notice the owner would learn of it only at the stop.

### The most that is added in a day

The limit of the membership is for the files. What a program writes again and again adds
to the history with each save, and is measured only once a day. So a site setting,
`managed_vm_home_max_added_gb_per_day` (1000 if unset, `0`: no limit), is for what the saves
of one volume add on one UTC day (`added_day_bytes`, for a good save raised in the
transaction that confirms it). Once it is reached, the next saves wait until the day is over
(`save_waits_until`): the page and `cocalc vm drive status` say so, and the owner and the
admins get the notice about saves that fail. One save can go beyond the limit, as nobody
knows its size before. **The save at a stop is always made**, and so is any other while the
VM is being stopped. An upload that stored something counts also if it isn't a save, e.g.
because files were left out. Only if it ended without a result, nobody knows how much.

### Limits of the membership

`limits.ts` has two limits, both of the membership of the VM's owner, also if a course
pays for the VM. An admin sets them per tier, or for one account. A rule for an account
("at least", "at most") works on the tier's number, or on the default if it has none:

- `cloud_home_max_gb` (200 if unset): what the files in one `/home` may use on the disk.
  That is not what is stored in R2, which is compressed and has older saves too: the owner
  can see it with `du`, and gets below it by deleting files. It is measured before each
  save. Above it nothing is saved, neither by the timer nor at the owner's request, and
  the save waits for the owner like one with a file that is too large. **The save at a stop
  is still made**, whatever the size. If the limit or the size can't be found out, `/home`
  is saved. So one whose size can't be counted within a minute is saved whatever its size.
- `cloud_home_max_volumes` (10 if unset): how many volumes the account may have, those of
  stopped VMs too. One more is refused when the VM is created, and again by `ensureCloudVolume` at
  its first start. Lowering a limit deletes nothing,
  and an existing volume can always be used.

## The final save

Before a server is deleted, `finalSaveCloudHome` (`final-save.ts`) makes one try to save
`/home`. It ends the user's programs first, and lets nobody but the hub in, so that
nothing changes while it is saved. Before that it waits for an earlier save that still
runs, because ending the user's programs would end that one too. **Only the answer `stop`
allows the server to be deleted.**

What it can't end is what doesn't run as the VM's user: a program started with `sudo`,
and a container. If one of them writes to `/home` during the last save, those last
changes may be missing from it. The owner must be told so where stopping a VM is
explained: end them first.

| What failed          | Someone pays for the server                                                                                                                                | Nobody pays for it                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| may pass             | It runs on. Tried again every 2 minutes, after 5 failures every hour, without an end                                                                       | Tried again every 2 minutes, for at most 1 hour or $5 of server time. Then stop                   |
| the owner can fix    | It runs on until a save works, or the owner agrees to stop it. Tried again every hour, and at once after a save that the owner asked for has worked        | The same: it may be repaired in that time                                                         |
| only an operator can | It runs on until a save works again (see [Restoring and saving](#restoring-and-saving)), or until the owner agrees to stop it. The admins are told at once | The same, and the admins are told at once that they have that time, and again when it has stopped |

Every stop begins with one real try, also if the volume waited for someone before: the
cause may be repaired by now. For the same reason there is one real try once nobody pays
any more, however long the stop has waited before. Nothing is given up without it, but see
[the limit](#the-limit-without-credit) for a second one on the same day.

The disk of a stopped server isn't kept for a save that failed: not every provider can do
that. So what isn't saved within that time is lost, whoever caused the failure. The last
good save is kept.

**`stop` is final.** `/home` is let go then: this server saves no more and must not be
used again. So the answer stays the same whatever comes after it, `stillWanted` isn't
asked any more, and `cancelFinalSave` says `too-late`: a start waits until the server is
deleted, and gets a new one. Why it was let go is written with it
(`released_because`), and if changes were lost, so is the audit event: without that record
nothing is given up.

The tries of a stop are counted by themselves (`stop_attempts`): a save that works while
the stop waits doesn't begin the count anew. If the owner asked for that save while the
server is paid, the next try is due at once: whoever has repaired the cause doesn't go on
paying until it would be. A save by the timer doesn't do that. After 5 of them, or if the stop takes 2 hours
for whatever reason, `cloudHomeSaveHealth` says
`stop_fails`, and the owner and the admins must be told that the VM still runs and costs.

In every case the last good save is kept.

**The owner's agreement** (`agreeToLoseUnsaved`) stops a paid server although its save
fails. The owner must be shown the time of the last good save, and it is stored what
time that was (`discard_shown_save_at`), and for which stop it was shown (`stop_id`;
`cloudHomeSaveHealth` has both). If one of them isn't the right one any more, nothing is
stored, and the owner has to be asked again. An agreement holds for the stop that is
under way and until the next good save, and for nothing else. So whatever cancels a stop
must call `cancelFinalSave`.

### The limit without credit

It is per VM and UTC day (`UNPAID_MAX_MS`, `UNPAID_MAX_USD`), and counts all time that the
server runs for its final save while nobody pays: the first try, the waits and the time that
a hub was down, also if the save works in the end or the stop is cancelled. A try is ended
when the limit is reached. So on an expensive server a large save may not be finished: $5
are 15 minutes of a server that costs $20 an hour. Its owner then loses what changed since
the last good save.

- **From when it counts.** While a paid stop waits, the end of the paid time is stored
  (`stop_paid_until`), and the time to call again is never later than that. The unpaid time
  counts from there, however late the call comes, and also if the stop is cancelled or the
  owner agrees to it before anybody looked. Whoever ends the stop asks first who pays. If
  somebody has added credit by then, nothing was unpaid. If that can't be found out, only
  the time counts that was known to be unpaid before.
- **Midnight.** A stop that goes on over midnight stays with the day when its unpaid time
  began.
- **One extra try a day.** A second stop on the same day goes on where the first one ended.
  If the time is used up, it still gets one try of at most 10 minutes (and at most $5), so
  that a save that works is made. That is once per VM and day (`unpaid_try_day`), else each
  small credit that is added and used up would bring another one. **After that, a further
  stop on that day that nobody pays for ends without any try**, and what changed since the
  timer's last good save is lost. The owner is told so in advance (`no-last-save`, see
  [Notices](#notices)). A try that begins just before the credit ends goes on
  after it for as long.
- **Nobody can say who pays:** the server isn't stopped, and that is asked again within
  2 minutes. An error, or no answer within 10 seconds, is the same.

This relies on the caller: a server that nobody pays for must not be started again.

### What the caller must do

- say how long the server is paid (`paidTimeLeft`; `undefined` if that can't be found out)
  and what it costs its payer;
- answer `stillWanted` under the lock that a start takes. After that, a start waits
  until the server is deleted, or until the result isn't `stop`. It is asked before the
  first `stop`, also when the owner has agreed or nobody pays: the owner may have started
  the VM again since. If a `cancelFinalSave` comes in between all the same, the server keeps
  `/home`, and the result is `cancelled`;
- after `keep-running`, let the user in again. The timer makes no saves then, since the
  tries of the stop are saves, but one that the owner asks for is made. After a failed
  try, the next one begins with a save that throws nobody out, and only if that works
  the user's programs are ended again;
- give `cancelFinalSave` its `paidTimeLeft` too. After it, let the user in again if it
  says `cancelled`, and delete the server if it says `too-late`;
- check before it deletes a disk that the volume's `restored_instance` isn't its server,
  whatever the answer was;
- call only for a VM that has a cloud `/home`, and for its present server. Anything else
  throws, because "nothing to save" would allow a deletion;
- keep the deletion of a volume apart from a normal stop: a volume that is being deleted
  has nothing to save, and is not let go;
- tell the owner, and the admins, when changes were lost (`because: "no-credit"`), and the
  owner in advance that this can happen (see [the limit](#the-limit-without-credit)).

## Deleting the server

A stop keeps nothing but the cloud `/home`, also on a provider whose other stopped VMs
keep their boot disk. `deleteCloudHomeServer` (`delete-server.ts`) deletes the server and
that disk.

- It refuses while a server still has `/home` (`restored_instance`). Only the final save,
  or whoever records that the server was lost, lets go of it
  (`releaseCloudVolumeInstance`). A volume whose deletion was requested can't be saved any
  more, so it holds up nothing.
- The server is deleted by its recorded id, and is gone only if the provider itself says
  so, in the account it was created in. The account is checked once, on the credentials
  that are then used for everything. An unknown account is refused. A second server with the VM's name is never
  deleted.
- The disk is looked up by its recorded id and by its name, so one that a failed start
  left is found too. A recorded disk with another name isn't deleted.
- `left`: the server is gone, its disk isn't. The disk still costs money, so the caller
  must call again, and must not say that the VM is stopped.
- **Before every start, too:** a new server may be created only after `gone`. Otherwise it
  would get the old disk by its name, and the restore would mix the files of two saves.
- **After `gone`, read the VM again.** The row that the caller had still has the id of the
  deleted disk, and a server created from it would ask for that disk.
- **Before a create makes the disk, its account must be on the VM's row**
  (`cloud_home_server_scope`): Nebius makes the boot disk first, and a start can fail in
  between. A VM without it never had a server or a disk.
- **One at a time.** It looks at the VM and its volume once, before it deletes anything. If
  a restore reports after that look that it is done, a server that has just got `/home` is
  deleted, and every later call refuses, because the volume says that this server has it.
  So for the whole time, from the look to the answer, only one worker may work on the VM,
  or the volume needs a mark that makes such a report fail. This is up to the caller.

## In the life of a VM

`metadata.cloud_home` says that a VM has a cloud `/home`. It is set when the VM is made, and
never changed. `lifecycle.ts` has what the compute worker does for such a VM. One worker
works on a VM at a time, by the lease of its work.

**Whatever sets `cloud_home` must refuse** Spot, also with a fallback to Standard (the
provider takes a Spot server away without a last save), and a provider that can't delete a
server together with its boot disk (`bootDisk` of its adapter; today only Nebius can). A
start refuses both, too, before it makes anything, and so does the owner's change of a
stopped VM to Spot.

- **Start.** Nothing may be left of the last server, or the start waits. Every server gets a
  new generation of the VM, so a server's name (`<vm>:g<generation>`) stands for one disk.
  The volume is made, or refused, before the server is. The VM becomes ready once `/home`
  is restored. If that fails, the VM is stopped with the reason and its files are safe.
  A stop during the restore ends it within seconds.
- **Stop and delete.** `finalSaveCloudHome` is tried as often as it says. Until it says
  `stop`, the VM runs on, in state "stopping". Then the server and its disk are deleted. The
  run has ended with the server, also in the bill. But the VM isn't "stopped" before the disk
  is gone too.
- **Start while a stop waits.** The same server goes on, if it still has `/home`. Else it is
  deleted, and the VM gets a new one.
- **A server that was shut down** by its user or the provider is started again to be saved,
  unless nobody pays for that. It is saved at the address that the provider says it has now.
  Without one, that is a failed save.
- **A server that is gone** at the provider, without a stop, has lost what wasn't saved.
  That is recorded (`server-lost`) only after the provider was asked again, in the account
  where the server was made. The owner and the admins are told.
- **Never for such a VM:** a stop that keeps the server, and a server that is replaced
  because of its machine type, its price model or its SSH access.
- **A stop that hangs.** Admins are told of every stop that isn't confirmed for an hour
  (`docs/managed-compute-operations.md`). For such a VM, and for each delete of one, the hour
  begins before anything is done for the final save. It begins again as long as that save
  goes on or gives an answer; if it fails, the notices below tell it. So the alert means that
  the save can't even be tried: the provider doesn't answer, the server that was shut down
  doesn't start, it can't be found out who pays, or the hub can't read the bucket right after a
  restore. The server may run, and its disk exists.
  If the save works after that alert, and then the server can't be deleted, admins are told
  once more an hour later.
- **Saves while it runs** (`runCloudHomeSaves`): one hub process looks every 15 seconds which
  are due, and makes up to 8 at once.

A restore and a final save can take an hour. Meanwhile their work keeps its lease, but takes
none of the worker's 4 slots (`outsideWorkSlots`), up to 32 at once.

## Notices

`tellCloudHomeOwners` (`notices.ts`) tells owners, and the admins, what is wrong with a
cloud `/home` before they stop the VM. It is one pass over the next 200 volumes of this
bay. The compute worker makes one every minute, in one hub process at a time.

| Notice         | When                                                                                                                                                                 | Again                                                           | Admins too                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `save-fails`   | the running VM's saves fail and that doesn't pass by itself, or none was made for 2 hours                                                                            | once a day; if they work and fail again, after 4 hours at least | unless only the owner can repair it                                    |
| `stop-waits`   | the final save fails, so the VM runs on: after 5 tries, or at the first one if nobody pays                                                                           | once a day, and for each stop; once more if the credit ends     | unless it waits for somebody (`final-save.ts` tells them, if they can) |
| `no-last-save` | the day's extra try is used, and somebody pays again: a further unpaid stop may have none                                                                            | no, once for each such day                                      | no                                                                     |
| `changes-lost` | it was stopped without that save (it failed, or there was no time left for a try) because nobody paid, or by an agreement not the owner's own; or its server is gone | no                                                              | unless by an agreement                                                 |
| `larger-disk`  | the next start needs a larger disk than the VM has                                                                                                                   | no, once for each server                                        | no                                                                     |

Everything is decided from the volume's row, and what was told is noted there
(`owner_told`), for the owner only after it was delivered. So a hub that was down, or a
notice that couldn't be sent, makes a notice later. What has passed by then isn't told any
more, except lost changes. It goes to the owner's home bay, where the same one is stored once. Each
says when the last good save was, why it fails, and who has to do something.

- **Lost changes** are kept in a field of their own (`lost_changes`), written together with
  `released_because`: the VM's next start clears that, and nobody may have been reached until
  then. Each loss has what was true at the time, and stays until its owner was told, also if
  the VM is deleted or the volume detached from it. Only the deletion of the volume ends that.
  That the admins were told is noted on each loss (`admins_told`), and each has its own
  subject: a second alert with the same one within a day would be dropped.
- **The admins** are told by themselves, before the owner, and that is noted by itself: if the
  owner's bay doesn't answer for days, they don't hear the same again. If their message can't
  be stored, it is not repeated.
- **A bay that doesn't answer** is left alone for the rest of the pass, so it costs one wait
  (5 s) and not one for each of its owners. So is the directory that knows the home bays; this
  bay's own accounts don't need it. An answer that is an error is about one notice,
  and holds up no other. In each hub process only one pass goes on at a time.

The texts send the owner to the VM's page to save, or to stop without a save.

## On the VM's page

Each VM that has a cloud `/home` comes with its state (`cloud_home` of `ComputeVm`, made by
`cloud-home/status.ts` from the volume's row). It is about the VM's present server; an
earlier one's failures aren't shown. The list says when `/home` was last saved. If saves fail
and that lasts, or a stop waits for one, there is an alert with the reason and who has to do
something. Everyone who sees the VM sees that; only its owner has the buttons:

- **Save now** (`saveVmHome`) notes the time (`save_requested_at`) and returns. From then on
  `nextSaveAt` says that a save is due, until one was tried: the next push clears the time
  when it starts, and so does a save that fails before its push could start. One that is
  under way when the owner asks doesn't, however it ends: it may lack the latest changes.
  Whoever runs the timer gives `saveCloudHome` the trigger `owner` if `saveRequested` says
  so.
  While a stop waits, a save that worked also makes its next try due, and the page says that
  the VM is being stopped. It is refused if only an operator can help; then the page offers a support request.
- **Stop without saving** (`stopVmWithoutSaving`) is offered while a stop waits because its
  save fails. The owner first sees when the last good save was and that all later changes are
  lost. The stop and that time are sent along, so if either has changed, it is refused
  (`agreeToLoseUnsaved`). It needs a fresh sign-in, like deleting a VM, and an agent can't
  do it for its owner. The VM's reconcile is queued,
  but not if one is queued already or runs. So a stop that waits looks at the row at every
  reconcile, whatever `try_again_at` says.

It also shows what is stored and what that costs for a month, and that files are being
copied while a start restores them.

**For programs** the CLI has the same:

| Command                                    |                                                                                                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cocalc vm drive status [vm] --json`       | one VM, or all with a cloud drive: last good save, what goes on or fails, why and who has to act, size and price. `status_available` is false while nothing of that is known, e.g. before the first start |
| `cocalc vm drive watch <vm> --until saved` | JSONL: one line now and one for each change. The last line has `event: "done"` and the reason. Also `ready`, `stopped` and `deleted`. The exit code is 1 if it didn't happen                              |
| `cocalc vm drive save <vm>`                | asks for a save, like **Save now**                                                                                                                                                                        |
| `cocalc vm catalog --json`                 | `cloud_home`: whether it is offered, its price and limits                                                                                                                                                 |
| `cocalc vm create --cloud-home`            | creates a VM with one                                                                                                                                                                                     |
| `cocalc vm delete --delete-home`           | required for such a VM: its files go with it                                                                                                                                                              |

`--until saved` waits for a save later than the one in the first status that there is. If the
watch begins without a status, a save made before the status is there doesn't count.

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

## Storage: size and price

`runCloudStorageMeter` (`storage-meter.ts`) measures each saved volume once a day and
records what the next day costs, one row per volume and UTC day in
`compute_cloud_volume_storage_days`. `chargeCloudHomes` (`charge.ts`) charges it, every
5 minutes, like a persistent disk: one open purchase for each volume, closed and replaced
when its size, its price or who pays changes. One that is billed monthly is also divided
at the start of each month (UTC), so that each month is on its own statement. Whether the
owner has credit makes no difference to that. What couldn't be charged is made up for later, and admins are told after
a day.

- **The size** is the sum of the volume's objects in R2 (1 GB is 10^9 bytes):
  compressed and encrypted, with its history. It is read with a credential that can
  only read, and only this volume. A list that isn't whole is an error, never a
  smaller size.
- **The billed size** is never above the measured one. It goes down at once, and up
  only by at least 1 GB and 10%, or in a new month. So there are few changes, and
  each can be one purchase.
- **The price** is the site setting `managed_vm_home_usd_per_gb_month`. Only
  `getCloudHomeUsdPerGbMonth` reads it; whatever charges, estimates or shows it asks
  there, and a client gets it from the hub. It has no default. While it is empty or
  invalid there is no price: sizes are measured, but no day is recorded, so nothing is
  billed for that time, also not later. That alerts if there are volumes.
- **Nothing is retroactive.** A day's row is written before the day begins and never
  changed. It keeps its size and price. A new price counts from the first day that
  has no row yet.
- **The first day** is the only one whose row is written while it runs: at the first
  measurement, a few minutes after the first save. The volume is billed from that time on
  (`charge_from`). It is measured again in the last two hours of that day, for the second
  one, as its first files may be only a part of what comes.
- **A day without a row isn't billed**, now or later. If a volume can't be measured,
  its last size and the time of it stay, `measure_error` says why, and it is tried
  again after an hour. `alertUnmeteredCloudVolumes` alerts once the last size is 36
  hours old.

`getCloudVolumeStorageBilling` is the one place that says what a volume costs in an
interval. It leaves out the time before the volume's `charge_from`,
after its deletion was requested, and after its VM was deleted: nothing can attach
a /home that stayed. Whether the VM runs makes no difference, as for a disk.

An admin sets the price in the site settings (Backups & Storage, Cloudflare R2, with
"Show hidden") or with
`cocalc admin settings set managed_vm_home_usd_per_gb_month --value-file <file>`. It
goes to every bay.

Every bay runs the meter every 10 minutes, and the alert as a task of its own.

## Cleaning up

Each save makes a new version of the volume. What only replaced versions need goes on being
stored, and is part of the size that is charged. The hub removes it once a day
(`retention.ts`); a VM can't. **The last 3 saves stay.** They make a save that breaks off
harmless. They aren't a backup: all 3 can be from the last 45 minutes, and a file that was
deleted before that is gone.

Data that no version needs any more is deleted by a later run, 2 days later or more, because
a save that goes on may still use it. So what is replaced counts for about 2 to 4 days in the
size.

The site setting `managed_vm_home_cleanup`:

| Value  | What the hub does                                   |
| ------ | --------------------------------------------------- |
| `no`   | nothing (the default)                               |
| `look` | finds out what it would remove, and records numbers |
| `yes`  | the same, and then removes it                       |

Turn it on with `look` first. The numbers are in `compute_resource_events`
(`cloud_home_retention_run`): `forgotten` and `unused_bytes` are what would be removed. A
later `no` ends it before the next step; a run that has begun to remove goes on to its end.

**Which build.** The pinned sb-cloud is asked what it keeps (`forget --show-policy home`). It
is used only if it says exactly the last 3 saves, a grace of at least 48 hours and
`--no-lock-age`. A VM's saves go on during a clean-up, so its server must have such a build
too: which one it has is recorded at its start (`sb_cloud_build`). A server with another
build is left alone until the VM's next start.

The answer doesn't say everything: a build from before commit `a2b47a2df0` of sb-cloud must
never be pinned on a site that cleans up, because a save beside a clean-up isn't safe with it.
A person has to look at that when a build is pinned.

**Memory.** Each run reads the index of a volume, which a VM can write, and no limit of
sb-cloud's own holds the memory it uses. So both `look` and `yes` are only for a site whose
`COCALC_SB_CLOUD_SANDBOX` gives each run a limit of memory in use. Without one the setting
stays `no`.

**All workers of a site have to be new** before it is set to `yes`: an older one takes a save
that a clean-up made fail for one by somebody else, and waits for an operator. Before going
back to an older version, set it to `no`, and wait until no volume has a `retention_run_id`.

**Which volumes.** Those of a VM that runs and has restored its `/home`, or of one that is
stopped or deleted. One whose start, stop or last save isn't clear, whose saves wait for an
operator, or whose server is held, is left alone. Right before anything is removed, the
newest version in R2 must be the save that the hub recorded last, and no save may be under
way, else the volume's turn is 3 hours later. A save that was made meanwhile makes the
clean-up stop.

**What it does to saves.** While the hub removes something, the next timed save waits, for up
to 30 minutes, and begins right after that: until then a crash loses what was changed since
the last save. (While the hub only looks, nothing waits.) The save at a stop and "Save now"
never wait. One that begins during a removal can fail once: it is tried again after 5 minutes,
a stop's after 2, and a stop is never tried less often because of that.
If that is the last save of a stop that nobody pays for, it gets one more whole try, with the
time and the money that the failed one took, but no more than a stop may use (`giveBackTry`).
The hub decides that by what it has recorded itself (`retention_removal_began`,
`retention_removal_ended`), not by what the server says, and only once for each clean-up. What
a save that failed had sent stays in the storage, and is charged: the next one uses it again
if it comes from the same server within 36 hours, and the clean-up doesn't remove the rest.
(`sb-cloud prune --reclaim` would; the hub doesn't run it yet.)

**One run at a time.** A hub claims a volume for 4 hours (`retention_run_id`,
`retention_next_at`), longer than a run can take, and a run ends with its hub.
If a run was killed, sb-cloud can refuse others for up to 6 hours (`lease-held`). That passes
by itself: never remove its lock.

**When it fails.** It is tried again after 3 hours; `retention_error` says why, in one word,
also if it only wasn't the time for it. If it had begun to remove something, the event
`cloud_home_retention_failed` says so (`removed: "in part"`). A run that was killed or took too
long gives no report: then `retention_removal_began` only says that it was allowed to.
Nothing depends on it: the volume only takes more room. Admins get a list once a day of what
wasn't cleaned up for 3 days, with the reason of each. One failure isn't tried again:
`history-orphaned`, at least two stored versions aren't reached from the newest one, and they
are more than its history has. No file is missing because of that. A person has to find out why:
saves that were refused during a clean-up leave such versions, and are harmless; for anything
else ask the developers of sb-cloud. Only then:

```sql
UPDATE compute_cloud_volumes SET retention_blocked = NULL WHERE id = '<volume id>';
```

Time alone doesn't end it, but good saves do: each makes the history longer. (Not if more than half
of the history that the last clean-up recorded isn't reached any more: that isn't from refused
saves.) Cleared too early, the
next run is refused again, and nothing is lost by that. It can come back until those versions are
older than 7 days and a run has removed them. A volume that isn't saved any more, as its VM is
stopped or deleted, stays as it is.

No option of sb-cloud that shortens the grace or skips one of its checks is ever used.

## Deleting a volume

A volume is treated like a persistent disk. It is deleted only if its owner deletes
the VM together with its /home, or deletes the /home that a deleted VM left, or if
the owner's account is deleted. **Not because funding ended or is missing**, for a
course or anyone else, and not because the system deletes the VM. The table
refuses a deletion without a reason of these three, a time and, except for an
account that the system deletes, a person. If disks get a rule that ends their
storage after a time and notices, a volume needs the same rule and a reason of its
own.

Whether /home goes with the VM is one argument of `decideCloudHomeOfDeletedVm`
(`delete_home`). A person can only delete both together: `deleteVm` refuses without
`delete_home`, and says that stopping the VM keeps the files. If the system deletes the VM,
/home stays and remains its owner's. It isn't charged from then on, as nothing can attach
it. The owner can delete it later (`deleteCloudVolumeOfDeletedVm`), once the provider has
confirmed the VM's deletion.

1. **The request** (`deletion-request.ts`), in one transaction with the deletion of
   the VM or the account. It erases the hub's copy of the password, so the hub can't
   open the volume from then on. This can't be undone. So the VM's deletion can't be
   either, also if its provider refuses it at first (`deleteCanBeCancelled`). No new save or restore can
   start. Older backups of the database still have the encrypted password until they
   expire.
2. **The objects in R2** (`deletion.ts`), only once the provider's deletion of the VM
   is confirmed and every credential that could write to the volume has expired
   (up to 3 hours after it was issued, and 5 minutes for clocks that differ:
   `ended_by` in its event). Both lists are read and checked before the first object
   is deleted: each must be whole (`volume-list.ts`), and each object under
   `vols/<id>/` or `lock/vols/<id>/`. The credential is limited to these as well.
3. **The row**, only once no object is left and its billing is closed. Deleting a volume
   opens its billing until `charge.ts` has charged its last hours. For an account that was
   deleted, it only ends what was already bought, at the time of the deletion.

Neither of the first two is enough alone: someone who had a shell on the VM may
still have the password, and until the objects are gone they exist, only encrypted.
A VM that still runs keeps the password and its credential. The credential can write
until it expires. That is why the objects wait for both.

**Locks** are taken in one order: the account's fence (`rehome-fence.ts`), the VM,
the volume. A volume is created only under the fence, and an account's deletion holds
it until it is committed. So the deletion finds every volume, and it locks no VM.

`cleanUpDeletedCloudVolumes` does steps 2 and 3. It goes on where a hub that died
left off. A try that fails is repeated after 5 minutes, then 10, 20 and so on up to a
day, 10 times in all. `cleanup_error` says why. To try again, set
`cleanup_attempts=0, cleanup_next_at=NOW()` on the row.

`alertStuckCloudVolumeDeletions` alerts every day about deletions whose tries are
used up, or that aren't finished after 3 days, whatever the reason. It fails if no
admin can be told.

Every bay runs both, as two separate maintenance tasks: a cleanup that hangs
doesn't hold up the alert. Before it is offered:

- `volume-list.ts` accepts only the form of S3's documentation, and it was never run
  against R2. First, an operator runs `check-volume-list.ts` on staging, for a prefix
  with more than one page. It only reads, and prints the form of the answers without
  names, keys or tokens. That form becomes a fixture of the tests.
- An account's deletion marks its volumes only on the account's home bay. A volume is
  created only there, but an account can move to another bay later. So before a drive is
  offered on a site with two or more bays, closing an account must also end its drives on the
  other bays, and the account's home bay must be able to end the purchase of a closed account.
- It doesn't delete the account's VMs, and the objects of a volume stay until its VM
  is gone.
- Whatever gives a VM a credential that can write must do so under the same fence, and
  not for a volume that is being deleted.

**Before the deploy**, the schema update comes first, as always: deleting an
account reads `compute_cloud_volumes`. (A hub whose database doesn't have the table
yet still deletes accounts: there is no volume then.) The update adds the
constraint `compute_cloud_volumes_deletion_request`. So before it, an operator
confirms that no row violates it. Otherwise the schema update fails when the hub
starts.

An upload that was cut off can leave parts in R2 that no list shows. R2 removes them
if the bucket has a lifecycle rule that aborts unfinished uploads.
