/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export const CLOUD_DRIVE_BODY = String.raw`
## What the cloud drive is

On managed VMs from GPU providers such as Hyperstack and Nebius,
\`/home/user\` can live on CoCalc's **cloud drive** (shown as "cloud /home" when
you create a VM). It works like a cloud provider's persistent disk, with one
difference: it isn't tied to a machine, a region, or a provider. Stop a VM, start
it on a different GPU in another region or at another provider, and
\`/home/user\` is there.

We built it because the GPU you need is often sold out where your disk is. The
price for that freedom is time: your files are copied at every start and stop.
This page says how it works, how long it takes, what it doesn't keep, and what
can go wrong, so that you can decide whether it suits your work.

**In short:**

| Question | Answer |
| --- | --- |
| Is it a network disk or a mounted bucket? | No. While the VM runs, \`/home/user\` is an ordinary directory on the VM's own disk, at that disk's full speed. |
| Where is it kept while the VM is stopped? | In Cloudflare R2 object storage, encrypted. |
| When is it saved? | About every 15 minutes, when you ask, and when the VM stops. |
| What survives a stop? | All of \`/home/user\`. **Nothing outside it**, such as packages installed with \`apt\`. |
| Can it move between regions and providers? | Yes, while the VM is stopped. Nothing needs to be moved by hand. |
| How long does a start take? | Creating the server, plus about 2 to 3 minutes to restore 30 GB. See [How long it takes](#how-long-it-takes). |
| Is it a backup? | **No.** See [It is not a backup](#it-is-not-a-backup). |

## Is it right for you?

| Good fit | Better with something else |
| --- | --- |
| You need a GPU, and take it wherever one is available | You always use the same machine in the same region |
| Up to about 100 GB in your home | Several hundred GB, or many starts a day |
| Courses, notebooks, fine-tuning smaller models | Several machines that must share files at the same time |
| You stop the VM when you don't use it | Databases that can't lose anything if a server fails |

**An example:** a class fine-tunes small language models in Jupyter notebooks,
with PyTorch and Hugging Face. Each home has 20 to 30 GB. GPUs of one kind in one
region would run out, so each VM starts where one is free, and is ready a few
minutes later with the same files.

## How it works

1. **Start.** CoCalc creates a server and copies \`/home/user\` from R2 to its
   disk. The VM is ready only after the whole copy has finished. If the copy
   fails, the VM doesn't start with a partial or empty home.
2. **While it runs.** Programs read and write the local disk. About every 15
   minutes, CoCalc sends what changed to R2. **Save /home now** does it at once.
3. **Stop.** CoCalc stops your programs, saves a last time, and checks in R2 that
   the save is complete. Only then is the server deleted, with its disk. A
   stopped VM costs only the storage of its drive.

A save counts only once CoCalc has confirmed it in R2. An interrupted save changes
nothing: the previous complete save stays the current one. Only one server can
use a drive at a time, and a save is refused if the drive was changed by anyone
else since this server restored it, so an old server can't overwrite newer work.

## How long it takes

**Data has gravity.** Every start copies the whole home, so a larger home means a
slower start. This is inherent in the approach.

We measured homes of 23 to 32 GB on GPU servers in the US and in Europe in
December 2026: **200 to 300 MB/s for a restore, 160 to 270 MB/s for a first
save**. At those speeds:

| Size of \`/home/user\` | Restore at start | First full save |
| --- | --- | --- |
| 10 GB | under 1 minute | about 1 minute |
| 30 GB | 2 to 3 minutes | 2 to 3 minutes |
| 100 GB | 6 to 8 minutes | 6 to 10 minutes |
| 200 GB | 11 to 17 minutes | 12 to 21 minutes |

- The rows other than 30 GB are calculated from the measured speeds.
- Add the time to create the server, which depends on the provider.
- Later saves send only what changed. The save at a stop is usually short, unless
  you just wrote a lot, such as a new model checkpoint.
- Hundreds of thousands of small files are slower than a few large ones of the
  same total size.
- The VM page shows the progress of a restore, and how long the last save took.

**To keep it fast,** keep what you use at most starts in \`/home/user\`, and leave
out what you rarely need and can download again. Delete old checkpoints. For a
home of hundreds of GB that you start every day, a provider's own persistent disk
is the better choice: it starts faster, but only in one place.

## What is kept, and what isn't

| Kept | Not kept |
| --- | --- |
| Files, directories and symbolic links in \`/home/user\` | Everything outside \`/home/user\`: \`/etc\`, \`/usr\`, \`/opt\`, \`/tmp\` |
| Permissions and modification times | Packages installed with \`apt\`, and system services |
| Python environments in your home (venv, uv, conda, \`pip install --user\`) | Docker images and containers |
| Notebooks, checkpoints, downloaded models | Running programs and the contents of memory |

**Caches count too.** Everything in \`/home/user\` is saved, including download
caches, which can grow to many GB. To keep a cache out of the drive, put it on
the server's own disk, where it is erased at every stop. For example, in
\`~/.bashrc\`:

~~~sh
export PIP_CACHE_DIR=/var/tmp/pip-cache
export UV_CACHE_DIR=/var/tmp/uv-cache
~~~

The packages you installed in your home are still kept. Hugging Face models are
in \`~/.cache/huggingface\`. Keep the models that you use at most starts:
restoring one from the drive is usually no slower than downloading it again.
Delete the others, as each of them makes every start slower.

## Install software at every start

A new server has a fresh operating system. There are two ways to have your
software on it:

**Install into your home.** It is then saved and restored with everything else.
For Python, we recommend [uv](https://docs.astral.sh/uv/) with a Python of its
own:

~~~sh
curl -LsSf https://astral.sh/uv/install.sh | sh
~/.local/bin/uv venv --managed-python --python 3.12 ~/venv
~/.local/bin/uv pip install --python ~/venv/bin/python torch transformers
~~~

Python itself is then in your home too. An environment made with
\`python3 -m venv\` uses the Python of the operating system instead, and can break
when the next server has another version of it. Compiled programs and packages
also need the same kind of processor: what you installed on an x86-64 server
doesn't run on an ARM server.

**Use the startup script** for anything that must go elsewhere. It works like the
startup script of a CoCalc project, at the same place:
\`~/.local/share/cocalc/startup.sh\`. It runs at every start, once
\`/home/user\` has been restored. Write it in the form when you create the VM, or
edit the file later. For example:

~~~sh
#!/usr/bin/env bash
set -euo pipefail
sudo apt-get update
sudo apt-get install -y ffmpeg graphviz
~~~

It runs as \`user\`, who can use \`sudo\`. Its output goes to \`startup.log\` and
\`startup.err\` beside it, and the VM page shows whether it is running, done, or
failed. The VM can be used while it runs, so software that it installs may take a
moment to appear, and a failing script doesn't stop the VM from starting. Write it
so that it can run any number of times. As it is in your home, it moves with your
drive.

We don't save the whole system disk. That would make every start slower and tie
the drive to one kind of machine: a system set up for one provider's GPU
drivers may not start at another.

## If a save fails

A save can fail: a full disk, a file that can't be read, a network problem.

- **You are told at once,** not only when you stop the VM. The VM page and the
  notebooks that use the VM show the problem and the time of the last good save.
  If the problem lasts, you also get a notification.
- **A stop doesn't discard your work.** If the last save fails, the server keeps
  running, and CoCalc keeps trying. **You keep paying for the server** during
  this time. You see when the last good save was, and choose: fix the problem,
  copy your files elsewhere, or **Stop and discard unsaved changes**, if you don't
  need them.
- **When the money runs out,** CoCalc keeps trying to save for at most 1 hour or
  $5 of server time per VM and day, whichever comes first, and then stops the
  server, even if no save has succeeded. The drive then has the last good save,
  and changes after it are lost. If the limit is already used up, one more stop on
  that day gets a single try, of at most 10 minutes or $5.
- **On an expensive server, that limit is short.** At $25 an hour, $5 pays for 12
  minutes. That is enough for the usual save at a stop, but maybe not for a
  hundred GB of new files. Before your credit runs out, click **Save /home now**
  and wait until it is done, or add credit.
- **If the server itself is lost,** for example because its hardware failed, the
  next start restores the last good save, and you lose what changed after it. A
  save begins about 15 minutes after the last one ended, and counts only when it
  is complete. So you usually lose at most 15 minutes of work plus the time that a
  save takes. That is longer after you wrote a lot, such as a large checkpoint,
  and if saves were failing or postponed.

A save made while programs are writing can contain a half-written file. The save
at a stop doesn't have this problem, as your programs are stopped first. When you
train a model, keep at least the last two checkpoints.

## It is not a backup

The cloud drive is not backed up. It is one copy of your files, like any disk.

- The drive keeps its last 3 complete saves, so that a broken save never leaves
  it without a good one. That isn't a history you can browse: if you delete a
  file, the next save records that it is gone.
- Someone with sudo on the VM can also delete the earlier saves. The 3 saves
  protect against a broken save, not against an attacker.
- Anyone with access to the VM can delete files, even by mistake.
- Copy what you can't lose to your CoCalc project or elsewhere, for example:

~~~sh
cocalc vm rsync -a my-vm:/home/user/results/ ./results/
~~~

## Where the data is, and who can read it

- **At rest:** in a Cloudflare R2 bucket in one region. The region is chosen when
  the VM is created (by default the one nearest the VM) and doesn't change, even
  if the VM later runs elsewhere. A start far from that region can be slower.
- **While the VM runs:** also unencrypted on the server's own disk, at the
  provider and in the region where you started it, as with any VM.
- **Format:** a [restic](https://restic.net) repository: files are cut into
  chunks, deduplicated, compressed, and encrypted. Each drive has its own key.
- **CoCalc holds the keys,** so this is not end-to-end encryption: CoCalc could
  technically read your data, as a cloud provider can with its disks. If you need
  more, encrypt files yourself before you store them.
- **The VM gets a credential for its own drive only,** valid for at most 3 hours.
  Anyone with sudo on the VM can read the drive's storage credential and its
  password. The password does not expire, so give sudo only to people you trust
  with everything on the drive, including its earlier versions.
  Without a valid credential, the password doesn't give access to the storage,
  but it still opens any copy of the stored files that was made earlier.

## What it costs

- You pay for the GB stored, per month, at the rate shown when you create the VM.
  What counts is the stored size: after compression and deduplication, and with
  the older saves that are still kept. It can be smaller or larger than what
  \`du\` shows.
- You pay for storage while the VM runs and while it is stopped, until you delete
  the VM, as with a persistent disk.
- There is no charge for the data transferred by saves and restores.
- The size of a drive is limited. The limit depends on your membership. Above it,
  the saves while the VM runs stop, and the VM page says so. **The save at a stop
  is still made,** so a normal stop loses nothing. But until then nothing new is
  saved: if the server fails, you lose everything since the last good save. So
  delete what you don't need.

## How it is deleted

Deleting a VM deletes its drive. This can't be undone: CoCalc destroys the
drive's key in its live database at once, and removes the stored data afterward.
Older backups of the database still have the key, encrypted, until they expire.
**To keep your files, stop the VM instead of deleting it.**

If CoCalc deletes the VM, for example at a deletion deadline that you set, the
drive stays, and you still pay for it, until you delete it yourself.

If nobody pays for a drive any more, it isn't kept forever. As for other disks, the
time begins with a notification to you that has the date of the deletion and says
what you can do. You get another one 7 days before and 1 day before, if the time is
that long. Nothing is deleted once your account can pay for it again. For a course
that can no longer pay, the drive is kept for 30 more days, and the student and the
instructor are told three times.

## Read the code

All of this is public:

- [sb-cloud](https://github.com/sagemathinc/sagebrush-agent/tree/main/cloud), the
  program that saves and restores. It is based on
  [rustic](https://github.com/rustic-rs/rustic), an implementation of the restic
  format in Rust. We changed it to upload to R2 in parallel, which made saves many
  times faster, and to refuse a save over someone else's.
- [The part of CoCalc](https://github.com/sagemathinc/cocalc-ai/tree/main/src/packages/server/compute/cloud-home)
  that decides when to save, restore and delete, and
  [its design notes](https://github.com/sagemathinc/cocalc-ai/blob/main/docs/managed-vm-cloud-home.md).

## Agent notes

- Before you rely on a file, check that it is under \`/home/user\`. Everything
  else is gone after a stop.
- Before you stop a VM, check the last save. After a long write, save first.
- Never choose **Stop and discard unsaved changes** for someone. Tell them the
  time of the last good save, and let them decide.
- To estimate a start, divide the size of the home by 200 MB/s and add the time to
  create the server.
- Don't present the drive as a backup.

## Related docs

- [Virtual machines](/docs/projects/virtual-machines)
- [Remote Jupyter kernels](/docs/jupyter/remote-kernels)
- [Choose compute](/docs/hosts/choose-compute)
`;
