# Managed Compute VM Operations

Runbook for the admin alerts the managed compute worker sends about provider
instances whose identity it could not confirm (it never stops or deletes such
an instance on a guess), and about billing it does not correct on a guess.
These steps are for the cases it leaves to an operator.

It also covers the billing of home volumes: the upgrade that needs all old hubs to
be stopped, and the alert about a change that isn't billed yet.

## A create that stays unresolved

Alert: "Managed compute VM create has no confirmed provider instance".

The worker sent a create to the provider, and never learned the id of the
instance it made (the answer, or the write of the id, was lost). Until it does,
it sends no other create, and does not stop, start or delete the VM: each
reconcile looks the instance up by its name, where the create was sent (the
alert names the provider account, region, zone, instance name and when the
create was sent). The create resolves by itself once a lookup succeeds:

- found: the instance becomes the VM's, and the VM follows its intent (it is
  stopped if it should not run);
- not found by a lookup that started 10 minutes or more after the create was
  sent: the create is taken as never made (a second alert says so).

To clear it, make the lookup succeed; do not edit the VM's metadata:

1. Read the alert's account, region and zone. Check that the worker's provider
   credentials for that region are configured, valid, and for that same
   account (a lookup in another account fails on purpose: "not found" there
   says nothing about the instance).
2. Fix the credentials or the provider's configuration if needed. The next
   reconcile retries the lookup (within a minute or so).
3. In the provider console, in exactly that account, region and zone, look for
   an instance with the alert's instance name:
   - if there is one, leave it: once the lookup works, it becomes the VM's,
     and the VM stops or keeps it as its owner wants;
   - if there are two with that name (the lookup refuses to guess), see "A
     second provider instance" below for the one that is not the VM's.
4. If the provider account itself is gone for good, the VM cannot be reconciled
   by the worker; escalate to engineering rather than changing the VM row.

## A second provider instance

Alert: "Managed compute VM has a second provider instance" (repeated daily as
"still has a second provider instance" while the worker's check finds it).

The check runs with the worker's current credentials. If they are now for
another provider account, or fail there, the record is kept but no reminder is
sent (only a log line, "could not check a conflicting managed compute
instance"). So the absence of a reminder does not mean the instance is gone:
the first alert stays open until someone has checked that account.

A create answered late, after another create's instance had become the VM's.
The late one has the VM's name, and the worker does NOT stop or delete it: it
could still become the VM's own (a later create or lookup by name can adopt
it). It runs, unbilled, until an operator removes it.

Before deleting it by hand, check at the provider, against the alert:

1. the instance id is the one in the alert, in exactly the alert's provider
   account, region and zone;
2. it is NOT the VM's current instance: read the VM again (its
   `provider_instance_id`, and for GCP its zone) right before deleting, since
   the VM may have adopted this instance since the alert;
3. delete only the instance (keep the VM's disks: the boot disk and /home
   volume belong to the VM).

The worker drops its record of the instance, and the daily reminder stops, once
the provider says it is gone (the record of an instance the worker could not
check is kept).

The protection lasts as long as the VM's row: the provider inventory protects
an instance named like a VM only while that VM is not deleted. Once the VM row
is deleted (as for any deleted VM), a leftover instance with its name is an
orphan: the inventory stops it at once and deletes it after the orphan grace
period (24 hours), and the reminders end with the row.

## A stopped VM that was billed as running

Alert: "Managed compute VM was billed as running while stopped".

Either the VM was stopped by a version of the worker that did not record a stop
as owed, and its stopped billing failed; or a running charge was opened after
the VM's instance had already stopped. The worker ends the running charge at the
time it found this (also if that billing takes several tries), and sends the
alert once. The running charge from the stop until then is not corrected
automatically: the alert has both times. Check them against the VM's events and
the provider's log, then refund that part of the purchase.

## A VM whose stop is not confirmed

Alert: "Managed compute VM's stop is not confirmed".

The VM was asked to stop, and for at least an hour the provider has not confirmed
that its instance stopped: it answers with an error, or still "stopping", or
"running", or can't be asked, or its stop fails or is incomplete. The time in the
alert is when the worker first saw this, normally seconds after the request. For
a VM that was already stopping when this check was installed it is later than the
request: see the VM's events.

The worker goes on looking. While the provider says that the instance runs, it
sends the stop again at every look, at most every 15 seconds. For the other
answers it sends the stop up to 3 more times ("stopping": only after the hour),
and none if the provider can't be asked. The alert is sent once per stop,
however the answers change. The stop is open until the instance is found stopped
or gone, or the VM is started: a stop that returned without an error is not
enough. So a VM that has been stopped for long is alerted too if the provider
answers with an error for an hour.

The VM is charged as running until the provider confirms the stop: the charge is
not ended automatically without that. (If the provider's stop returned without an
error, the charge ended then: the alert says how the VM is billed.) A
course-funded VM, also one that its owner continued on their own money, is charged
only until it was last seen running, but its reservation is held.

Check the instance at the provider. If it runs, stop it there: the worker finds
that, and ends the charge. If it stopped earlier, refund the time since, from the
provider's log. The owner sees that the stop is not confirmed, and can stop the
VM again (3 more tries) or delete it.

If the provider's stop fails, a delete that a person asked for goes on without it
once the tries are used up, or an hour after the stop was first seen to fail (the
stop is sent once more before). What the VM has not written to its disks yet is
lost then, also on a home volume that is kept.

A VM that is deleted automatically (it expired, or its funding ended), or whose
reason isn't known (its delete was asked for before the upgrade to this version),
goes on in the same way only if it has no home volume. With one it waits until its stop works: the stop is
sent again and again, the alert comes after the hour and says that the VM is to
be deleted automatically, and the VM is charged meanwhile as described above.
(If this stop had its alert already, before the delete, there is no second one.)
Its owner sees that too, and can delete the VM: that goes on at the next try. So
stop the instance at the provider, or ask the owner.

The tries of a delete that fails, for whatever reason, get less frequent: the next one
comes after a tenth of the time since the first failure, and after 10 minutes at most
(`retry_at` in `metadata.unconfirmed_delete`). A delete that a person asks for is tried
at once.

Once the stop worked, a VM that is being deleted is charged for its disk only, until
the provider has deleted it. When it has, the charge ends, also if the cleanup after
that (its address, DNS name, volume) still fails.

If the provider refuses the delete, the worker keeps trying, and the charge goes on.
An hour after the first refusal there is one alert, "Managed compute VM is not deleted
by its provider", with what the provider's support needs to know. The VM's owner reads
that it isn't deleted on the VM page, with what is charged, and after about 15 minutes
is asked to make a support request. For such a request, look why the provider refuses,
delete the instance there, and refund what was charged since the delete was first
refused. (A course's VM that its owner continued on their own money is
charged to them too, but only within the limit that they approved, and for nothing
after the end of that funding, `storage_delete_at` in its binding. The notice gives
that time.) The notice doesn't have the provider's error.

The owner can change their mind and start the VM, which ends the delete: ask them
before you delete the instance by hand. That is possible only while nothing that CoCalc
sent can still delete the instance (`metadata.delete_unsent`): the provider clearly
refused every delete so far, or it wasn't asked for one because the stop before it
failed. Once it gave no clear answer to one, that one may still be carried out, so the
VM can't be started any more, whatever later tries are answered. The same goes for a VM
whose delete was begun by a version of CoCalc without this. Nor can an expired VM, or a
course's, be started, and an agent can't do this.

A version without this doesn't know that a delete can end, and doesn't note what it
sends. So no hub may run it beside one that does: stop **all** hubs of the bay before
the first one starts the new version, and likewise before going back. Before going back:

1. While the new version still runs, wait until this has no rows. An older version
   would delete these VMs, although their owners have started them again:

   ```sql
   SELECT w.id, w.state, w.resource_id, v.desired_state
     FROM compute_resource_work w JOIN compute_vms v ON v.id=w.resource_id
    WHERE w.action='delete' AND w.state IN ('queued','in_progress')
      AND v.desired_state<>'deleted' AND v.deleted_at IS NULL;
   ```

2. Stop all hubs, and run it again. If it has rows now, start the new version again and
   go back to step 1.
3. Before the older version starts, take the marks away. Otherwise, after the next
   upgrade, a VM could be started that the older version has asked the provider to
   delete:

   ```sql
   UPDATE compute_vms SET metadata=metadata-'delete_unsent'
    WHERE metadata ? 'delete_unsent' AND deleted_at IS NULL;
   ```

   VMs whose delete is still refused stay in it, and can't be started any more.

The VMs whose delete was refused, since when, and the last error:

```sql
SELECT id, name, owner_account_id, provider, region, billing_state,
       metadata->'unconfirmed_delete' AS refused
  FROM compute_vms
 WHERE desired_state='deleted' AND deleted_at IS NULL
   AND metadata ? 'unconfirmed_delete' AND NOT metadata ? 'provider_deleted_at';
```

A stop after provision failures has its own alert, "stop after provision
failures still unfinished".

## A deleted VM whose billing can't be closed

Alert: "Managed compute VM is deleted, but its billing can't be closed".

The provider confirmed the deletion at least a day ago, and closing the VM's
billing still fails, with the error in the alert. It is charged until this is
solved, and then only until the deletion: the worker keeps trying. Usually the
owner's home bay can't be reached, or refuses the owner's billing.

## Upgrading to versioned volume billing

A home volume's purchase has a version: which rate and funding it is for. The
account's bay keeps which of them are over in the table `resource_billing_ends`.
Hubs from before this don't send a version, and bays from before it don't keep
what is over. **If old and new hubs run side by side, a charge can stay wrong for
good**, however short the time is:

- An old hub's request to open a purchase arrives late, at a new bay, after a new
  hub has deleted the volume and closed its billing. Without a version it isn't
  refused, and a purchase stays open for a volume that no longer exists.
- A new hub ends a volume's billing on an account at an old bay. The old bay
  answers nothing, which counts as done, but it hasn't kept what is over. A late
  request can then open a purchase again.

So no old hub may run once the first new one starts, on any bay. If the bays can't
all be stopped, don't upgrade: a version that works beside the old one has to be
made and tested first.

1. Start no account moves between bays, and wait until none is running. A move
   expects the new table on both bays.
2. Some days before, run the queries of step 5 as well, so that nothing in them is a
   surprise. Only the run after the stop counts.
3. Stop everything that runs the old server code on **every** bay, the watchdog first,
   and keep it stopped, as in step 1 of "Upgrading" in
   [course-sponsored compute](course-sponsored-compute-operations.md#course-resources-kept-after-funding-ends).
   This also stops volume changes, volume work and the account services. No setting
   does that: the modes of managed compute and its emergency stop don't pause the work
   on existing volumes. If that upgrade is due too, one stop serves both: do its
   steps 2 to 4 after the stop in step 4 here, with only the database running, and install
   as in step 6 here, not in the full mode that it names.
4. On every bay, check that no hub runs, as described there. Then stop the target too:
   `systemctl stop cocalc-bay.target`. While it is active, installing a version starts
   the watchdog, and that starts the hubs. Stopping the watchdog after the installation
   is too late, as the script then still waits up to 90 seconds for each stopped worker.

   The bay is then fully down: this also stops the database, the migrations unit, both
   Conat services, billing and peer health. Only the front door isn't part of the
   target. For the queries, start only the database again, which starts nothing else,
   and leave it running: `systemctl start cocalc-bay-postgres.service`.

   From here until step 7, on every bay, **nothing of this may be active, activating or
   reloading**: `cocalc-bay.target`, `cocalc-bay-hub-workers.target`, the watchdog's
   timer and service, and any hub. This shows them:

   ```sh
   systemctl list-units --all cocalc-bay.target 'cocalc-bay-hub*'
   ```

   A reboot starts them all; if one happens, start over at step 3. Once this holds on
   every bay, no old work and no old billing call can still be on its way, also not to
   another bay.

5. Before any new hub starts, run these three on **every** bay that has volumes. Until
   the stop, a resize or a deletion could still add rows.

   Growth that is still pending. An older request has only its new rate on the row, so
   the new version could bill that rate before the disk has grown:

   ```sql
   -- volume billing: pending growth
   SELECT id, provider, size_gb, desired_size_gb, effective_size_gb, state, error
     FROM compute_volumes
    WHERE deleted_at IS NULL AND desired_state='ready'
      AND desired_size_gb > size_gb
      AND metadata#>>'{billing,course_funding}' IS NULL;
   ```

   Deleted volumes whose billing isn't closed. The first new pass closes them,
   however old they are. One left in the middle of a funding switch (`transitioning`),
   or with a rate not yet billed, is then charged to its owner up to its deletion:

   ```sql
   -- volume billing: deleted, not closed
   SELECT id, billing_state, funding_mode, ready_at, billing_updated_at, deleted_at
     FROM compute_volumes
    WHERE deleted_at IS NOT NULL AND billing_state <> 'closed'
      AND metadata#>>'{billing,course_funding}' IS NULL
    ORDER BY deleted_at;
   ```

   Volume work that isn't done. It survives the stop, and the new version does it:

   ```sql
   -- volume billing: unfinished work
   SELECT w.id, w.resource_id, w.action, w.state, w.attempt, w.created_at, w.error
     FROM compute_resource_work w
    WHERE w.resource_kind='volume' AND w.state IN ('queued','in_progress')
      AND w.action <> 'reconcile_volume'
    ORDER BY w.created_at;
   ```

   (`reconcile_volume` is left out: it is queued all the time, looks at the disk, and
   finishes a volume that was being made.) **Any row stops the upgrade.** A person looks at each one.
   Either start the old version again on every bay, unless the course runbook forbids
   it, let it finish or let the owner cancel the growth by requesting the current size;
   or keep everything stopped and let a developer decide on the row. Whenever an old
   hub ran again, for whatever reason, start over at step 3. A row may stay only if the
   developer has decided that what the new version does with it is right.

6. On every bay, install the new version without starting a hub, and create the table.
   **Run this step on a test bay first**, together with the stop before it and the start
   after it: it was worked out by reading the scripts and unit files, and hasn't been
   tried on a bay.

   In its full mode `upgrade-bay-release.sh` starts the target, and with it the hubs,
   before it runs the migrations, so don't use that mode here:
   - `upgrade-bay-release.sh` with its usual options for the bay and the bundle, and
     `--scaffold-only --skip-host-upgrade`. This unpacks the version and makes it the
     current one. Its health check at the end takes a few minutes and has to fail,
     because only the database runs: `health=failed`, and then a line with `"ok":false`,
     `"postgres_ok":true`, `"persist_ok":false`, `"router_ok":false` and
     `"healthy_workers":0`. Any other error, or `"postgres_ok":false`, stops the upgrade.
   - Check that `readlink -f /opt/cocalc/bay/current` is the new version: the "Target
     release" that the script printed. If it isn't, stop here.
   - Check with the command of step 4 that nothing was started. This look alone proves
     nothing, as the watchdog restarts a hub only after some time, so step 7 looks again.
   - `systemctl restart cocalc-bay-migrations.service` (not `start`: that does nothing
     if it ran before and is still counted as active). It needs only the database, and
     starts nothing else. `systemctl status cocalc-bay-migrations.service` must show that
     it succeeded.
   - The table must be there: `SELECT to_regclass('resource_billing_ends');` shows its
     name, not an empty row.

7. When all of this has succeeded on **every** bay that is to run, check once more with
   the command of step 4 that nothing was started, and that no hub ran in between:
   `journalctl -u 'cocalc-bay-hub@*' --since '<time of the stop>'` shows no start. If one
   ran, start over at step 3. Then, on each bay:
   - `systemctl start cocalc-bay.target` starts the hubs, billing, the Conat services and
     the watchdog.
   - `systemctl restart cocalc-bay-frontdoor.service`: it isn't part of the target, so it
     still runs the old version, or doesn't run if it was stopped.
   - `/usr/local/sbin/cocalc-bay-run bay-health` must succeed.

   A bay that can't be upgraded doesn't hold up the others, as long as it stays stopped,
   also after a reboot, until it has the new version. Upgrade the project hosts
   separately afterwards.

8. Run the query for open purchases below on every bay, and then the one for disks
   smaller than what is billed. Only then allow account moves again.

Going back to an older version needs the same: stop every hub on every bay before
the first old one starts. The older version ignores the table, and what ends
meanwhile isn't in it. So after going forward again, do all steps again.

### Open purchases that should be closed

This lists open volume purchases on a bay. Put in the id of that bay:

```sql
-- volume billing: open purchases
SELECT p.id, p.account_id, p.description->>'host_id' AS volume_id,
       p.description->>'host_bay_id' AS volume_bay, p.period_start,
       a.home_bay_id AS account_home, f.state AS authority,
       CASE WHEN a.account_id IS NOT NULL
             AND (f.payer_account_id IS NULL
                  OR (f.state='active' AND f.home_bay_id='THIS_BAY_ID'))
             AND COALESCE(NULLIF(BTRIM(a.home_bay_id),''),'THIS_BAY_ID')='THIS_BAY_ID'
            THEN 'yes' ELSE 'UNKNOWN' END AS charged_here
  FROM purchases p
  LEFT JOIN accounts a ON a.account_id=p.account_id
  LEFT JOIN account_funding_authorities f ON f.payer_account_id=p.account_id
 WHERE p.service='dedicated-host' AND p.period_end IS NULL
   AND p.description->>'resource_kind'='compute-volume'
   AND f.state IS DISTINCT FROM 'retired'
 ORDER BY p.id;
```

An account that moved to another bay leaves copies of its purchases on the old one.
They stay open there, but nothing is charged for them: the query leaves them out
(`retired`), and the account's present bay has the real ones. An account that never
moved usually has no authority at all, and is charged here. `UNKNOWN` means that a
move isn't finished (`frozen`), that this bay says the account's home is another
one, or that this bay doesn't have the account. Don't count such a row and don't call it a wrong charge before engineering has
found out where the account is charged.

For each row with `yes`, look the volume up on its own bay (`volume_bay`):

```sql
-- volume billing: its volume
SELECT id, state, desired_state, billing_state, funding_mode, deleted_at
  FROM compute_volumes WHERE id='VOLUME_ID';
```

The purchase is a wrong charge if

- the volume is deleted, or isn't there. (Within some minutes of a deletion it can
  still be about to be closed; `billing_state` is then not `closed`.);
- the volume's `funding_mode` is `site-funded`: then the site pays, and the account
  has no open purchase. (Also here, some minutes after a switch.);
- the volume has another row with `yes`, on this or another bay.

Don't edit the purchase. Give engineering the bay, the account and the id of the
purchase (ids are only unique on their bay). They end it at the right time and
correct the account.

### Disks smaller than what is billed

The version before this could record a requested size as the disk's size without
reading it back from the provider. So this lists only candidates, among them every
volume that was resized by it, also if both sizes are the same. Put in the time of
the upgrade:

```sql
-- volume billing: sizes to check
SELECT id, provider, provider_disk_id, size_gb, effective_size_gb, resized_at,
       attached_vm_id
  FROM compute_volumes
 WHERE deleted_at IS NULL AND desired_state='ready'
   AND (effective_size_gb IS NULL OR effective_size_gb <= 0
        OR effective_size_gb < size_gb
        OR resized_at < 'TIME_OF_UPGRADE');
```

Look up each disk at the provider. If it is smaller than `size_gb`, enlarge it there to
`size_gb`; the next reconcile records it. Then refund the difference in rate for the
time it was smaller.

## A volume's billing change that isn't applied

Alert: "A compute volume's billing change isn't applied yet".

A new size, rate or funding of a live volume hasn't been billed for over an hour. The
volume works, and can be deleted, but other changes to it are refused meanwhile.
Until it succeeds, the old rate goes on, or nothing is charged. It is tried again
every minute, and once a try succeeds, it is billed from its own start. An error that
doesn't pass, such as a refusal, never succeeds by itself, so don't only wait:

1. Find the reason in the log of the hub that runs the compute worker, with the
   volume's id from the alert.
2. If the account's bay can't be reached, or another passing error is the reason,
   fix that. The next try bills the volume.
3. "the purchase for compute volume '...' was refused: its billing terms are over"
   means that the account's bay already has an end for these terms, or a purchase
   for newer ones, although the volume is live. That shouldn't happen, and nothing is
   billed until a person has solved it. Collect this, read-only, and give it to
   engineering:

   ```sql
   -- volume billing: refused, on the volume's bay
   SELECT id, owner_account_id, owning_bay_id, state, desired_state, funding_mode,
          billing_state, billing_updated_at, created_at, ready_at, resized_at,
          metadata->'billing' AS billing
     FROM compute_volumes WHERE id='VOLUME_ID';
   ```

   ```sql
   -- volume billing: refused, on the account's present bay
   SELECT terms_version, updated_at FROM resource_billing_ends
    WHERE account_id='ACCOUNT_ID' AND resource_id='VOLUME_ID';
   SELECT id, period_start, period_end, cost_per_hour,
          description->>'terms_version' AS terms_version
     FROM purchases
    WHERE account_id='ACCOUNT_ID' AND tag='dedicated-host:VOLUME_ID' ORDER BY id;
   ```

   Don't delete the row in `resource_billing_ends`, and don't edit the volume's
   metadata or a purchase: that row is what keeps an ended volume from being
   charged again.
