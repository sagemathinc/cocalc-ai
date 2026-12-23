# Managed Compute VM Operations

Runbook for the admin alerts the managed compute worker sends about provider
instances whose identity it could not confirm. The worker never stops or
deletes such an instance on a guess; these steps are for the cases it leaves
to an operator.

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

So no old hub may run once the first new one starts, on any bay:

1. The database schema goes first, on every bay, also for the roles that write
   there. `upgrade-bay-release.sh` starts the new hubs before it runs the
   migrations, so the table has to be created before that.
2. Start no account moves between bays, and wait until none is running. A move
   expects the new table on both bays.
3. Run the read-only queries for the time before the upgrade that came with the
   release. A person looks at each deleted volume whose billing isn't closed.
4. Stop every hub on **every** bay, as in step 1 of "Upgrading" in
   [course-sponsored compute](course-sponsored-compute-operations.md). This also
   stops volume changes, volume work and the account services. No setting does
   that: the modes of managed compute and its emergency stop don't pause the work
   on existing volumes. If that upgrade is due too, one stop serves both.
5. Check on every bay that no hub runs. Then nothing old can still be on its way.
6. Upgrade every bay. If one can't be upgraded, its hubs stay stopped.
7. Run the query below. Only then allow account moves again.

Going back to an older version needs the same: stop every hub on every bay before
the first old one starts. The older version ignores the table, and after going
forward again what ended meanwhile isn't in it, so run the query then too.

If this stop isn't possible, don't upgrade: a version that works beside the old one
has to be made and tested first.

This lists open volume purchases on the bay of the accounts:

```sql
-- volume billing: open purchases
SELECT id, account_id, description->>'host_id' AS volume_id,
       description->>'host_bay_id' AS volume_bay, period_start
  FROM purchases
 WHERE service='dedicated-host' AND period_end IS NULL
   AND description->>'resource_kind'='compute-volume'
 ORDER BY id;
```

Look each volume up on its own bay. There must be one that isn't deleted, and each
volume may be in the list only once:

```sql
-- volume billing: its volume
SELECT id, state, desired_state, billing_state, funding_mode, deleted_at
  FROM compute_volumes WHERE id='VOLUME_ID';
```

A purchase for a deleted volume is a wrong charge. (Within some minutes of a
deletion it can still be about to be closed; `billing_state` is then not `closed`.)
Don't edit the purchase: give its id to engineering, who end it at the volume's
`deleted_at` and correct the account.

## A volume's billing change that isn't applied

Alert: "A compute volume's billing change isn't applied yet".

A new size, rate or funding of a live volume hasn't been billed for over an hour. The
volume works, and can be deleted, but other changes to it are refused meanwhile.
Until it succeeds, the old rate goes on, or nothing is charged. It is tried again
every minute, and then billed from its own start, so nothing is lost by waiting.

1. Find the reason in the log of the hub that runs the compute worker, with the
   volume's id from the alert.
2. If the account's bay can't be reached, or another passing error is the reason,
   fix that. The next try bills the volume.
3. "the purchase for compute volume '...' was refused: its billing terms are over"
   means that the account's bay already has an end for these terms, or a purchase
   for newer ones, although the volume is live. That shouldn't happen, and it
   doesn't go away by itself. Collect this, read-only, and give it to engineering:

   ```sql
   -- volume billing: refused, on the volume's bay
   SELECT id, owner_account_id, owning_bay_id, state, desired_state, funding_mode,
          billing_state, billing_updated_at, created_at, ready_at, resized_at,
          metadata->'billing' AS billing
     FROM compute_volumes WHERE id='VOLUME_ID';
   ```

   ```sql
   -- volume billing: refused, on the account's bay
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
