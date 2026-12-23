# Managed Compute VM Operations

Runbook for the admin alerts the managed compute worker sends about provider
instances whose identity it could not confirm (it never stops or deletes such
an instance on a guess), and about billing it does not correct on a guess.
These steps are for the cases it leaves to an operator.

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
course-funded VM is charged only until it was last seen running, but its
reservation is held.

Check the instance at the provider. If it runs, stop it there: the worker finds
that, and ends the charge. If it stopped earlier, refund the time since, from the
provider's log. The owner sees that the stop is not confirmed, and can stop the
VM again (3 more tries) or delete it.

If the provider's stop fails, a delete that a person asked for goes on without it
once the tries are used up, or an hour after the stop was first seen to fail (the
stop is sent once more before). What the VM has not written to its disks yet is
lost then, also on a home volume that is kept.

A VM that is deleted automatically (it expired, or its funding ended), or whose
reason isn't known (a delete through an earlier version), goes on in the same way
only if it has no home volume. With one it waits until its stop works: the stop is
sent again and again, the alert comes after the hour and says that the VM is to
be deleted automatically, and the VM is charged meanwhile as described above.
(If this stop had its alert already, before the delete, there is no second one.)
Its owner sees that too, and can delete the VM: that goes on at the next try. So
stop the instance at the provider, or ask the owner.

A stop after provision failures has its own alert, "stop after provision
failures still unfinished".

## A deleted VM whose billing can't be closed

Alert: "Managed compute VM is deleted, but its billing can't be closed".

The provider confirmed the deletion at least a day ago, and closing the VM's
billing still fails, with the error in the alert. It is charged until this is
solved, and then only until the deletion: the worker keeps trying. Usually the
owner's home bay can't be reached, or refuses the owner's billing.
