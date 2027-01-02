# Course-Sponsored Compute Operations

Status: development runbook. Independent accounting/security review and a
reconciled named pilot are release gates, not implied by this document.

## Attesting The Deployment

Production admission fails closed without a signed operator manifest, except in
the one-bay `co-resident-advisory` mode described below, which alerts instead. The
manifest is an attestation of a completed deployment, not a deployment command.
It does not revoke cloud credentials or upgrade workers. Before signing, inventory
all bays, database writers, worker builds, provider credentials, and retired
credentials. Complete the rollout and retain evidence of revocation. In particular,
a configured credential matching the manifest does not prove that an old cloud
credential has been revoked: confirm that separately with the provider.

The typed contract is
`src/packages/server/compute/funding/production-rollout-contract.ts`. Include each
bay's PostgreSQL system identifier, database name, writer and operator roles,
worker identity/build/protocol/capabilities, and deployment resource namespace.
The manifest must state the database trust model honestly:

- `isolated-writers` means request-serving writers use dedicated
  non-superuser, non-`BYPASSRLS` credentials that cannot impersonate an
  operator. This is the target defense-in-depth architecture.
- `co-resident-operator-writer` is accepted only for a one-bay deployment. It
  means the hub and PostgreSQL share a host/operating-system trust domain and
  the application writer has administrative database authority. A hub or host
  compromise can therefore fully alter the database. The signed manifest
  inventories the deployed writers and release, but does not claim process or
  database isolation.

For the co-resident model, put every application writer identity in
`writer_roles`, even when that role is also operationally privileged. Put other
privileged login roles that can mutate funding state in `operator_roles`; a role
must not appear in both lists. A rotation must name the previous credential
epoch and evidence for retired database and provider credentials; bootstrap is
only for a genuinely new credential inventory.

For multiple bays, include a fixed exposure allocation with one quota per bay.
Their sum cannot exceed the site ceiling. Its digest is pinned independently of
manifest renewal. Changing that allocation requires draining/fencing the previous
fleet, not a rolling increase on individual bays.

Build the server package before using the offline utility. Keep the Ed25519
private key on the operator's signing machine, never on a hub or project host:

```sh
node src/scripts/compute/funding-rollout.cjs sign \
  --manifest /operator/unsigned.json --private-key /operator/signing.pem \
  --output /operator/signed.json
node src/scripts/compute/funding-rollout.cjs verify \
  --manifest /operator/signed.json --public-key /operator/signing.pub.pem
```

Both commands validate the complete schema and signature without contacting a
hub. Signing refuses to overwrite an existing output. JSON output reports the
manifest digest, exposure-allocation digest, bay coverage, and expiration, not
release readiness. Install the signed envelope and public key as regular files
owned by the trusted operator/runtime user, not group/world writable.

Configure each hub/worker with absolute paths and matching identities:

```text
COCALC_FUNDING_ROLLOUT_MANIFEST=/operator/signed.json
COCALC_FUNDING_ROLLOUT_PUBLIC_KEY=/operator/signing.pub.pem
COCALC_FUNDING_ROLLOUT_ID=<manifest rollout_id>
COCALC_COMPUTE_DEPLOYMENT_ID=<manifest deployment_id>
COCALC_FUNDING_WRITER_ID=<this writer's manifest id>
COCALC_FUNDING_WRITER_BUILD_ID=<this writer's manifest build_id>
COCALC_FUNDING_EXPOSURE_ALLOCATION_SHA256=<reported allocation digest, when allocated>
```

Current one-bay deployments that explicitly accept the co-resident operator
trust boundary may instead set:

```text
COCALC_FUNDING_ROLLOUT_MODE=co-resident-advisory
```

In this mode the two default-off site settings, live writer protocol checks,
transaction-time admission recheck, and configured site exposure ceiling remain
enforced. A missing, expired, or mismatched signed manifest produces a deduplicated
admin alert but does not block new sponsorship. This mode refuses multi-bay
topologies. It is a temporary risk acceptance for deployments where the hub and
database operator are already one trust domain; it must not be used to weaken an
`isolated-writers` deployment.

`isolated-writers` manifests have at most 15 minutes of validity and need renewal
while admitting new work. A one-bay `co-resident-operator-writer` manifest is a
deployment attestation and may be valid for up to 366 days; replace it when the
deployed build, database, writer inventory, namespace, or provider credentials
change. It does not require an online signing loop. Renew either model only from
current verified deployment evidence; do not extend stale attestations blindly.
Install replacement files atomically. Outside explicit one-bay advisory mode, an
expired or mismatched manifest blocks new commitments; existing stop, deletion,
and settlement obligations must continue. The runtime also checks bay inventory,
actual database privileges,
compiled worker capabilities and credential identities. Exposure verification
persists an allocation policy pin: unlike the offline utility and payer audit,
runtime admission verification is not wholly read-only.

The co-resident model is a documented risk acceptance for a bounded one-bay
pilot, not completion of the database-isolation roadmap. Compensating controls
are exact writer/build inventory, retired-session fencing, transaction and
idempotency invariants, small payer/resource limits, provider reconciliation,
and the ability to disable new sponsorship while cleanup and settlement keep
running.

Do not enable a production pilot merely because offline verification succeeds.
Review the live capability results across all bays and complete the independent
review, bounded pilot authorization, and reconciliation gates first.

## Monthly Collection

Normal postpaid enrollment now has explicit account consent in Balance settings.
The application can propose consent but only the isolated financial approval
service can enable or disable it. Both actions are versioned and emit a durable
financial receipt/email event. An explicit opt-out supersedes legacy enrollment.
Existing trusted manual-collection overrides remain distinct from this opt-in.
Membership spending windows and course backing limits remain authoritative.

The existing automatic-payment maintenance loop calls the consent-aware collector.
It claims a monthly statement under account-home, spending and rehome locks before
contacting Stripe. The claim retains a UUID, consent version and amount; every
provider mutation uses that UUID as its idempotency prefix. Applicable taxes are
calculated through the normal invoice flow, which requires a billing address.
The normal payment processor records the payment and marks the statement paid.
The initial collector uses saved cards, not delayed bank-payment methods.

Failed or unknown attempts are retained, not reissued on the next sweep or hidden
by a newer cumulative statement. Failed attempts and attempts unconfirmed after
ten minutes suspend normal postpaid eligibility until settlement is confirmed.
Already-claimed work can complete after opt-out. A later deposit that partially
covers a closed statement prevents automatic collection of its stale full amount;
it remains for explicit settlement or the next statement.

For an uncertain attempt, inspect the authoritative statement's
\`monthly_collection\`, \`automatic_payment_intent_id\`, and \`paid_purchase_id\`,
then compare the matching Stripe invoice/payment. Invoice metadata includes
\`monthly_collection_attempt\`, account, site, purpose and tax-exclusive amount.
Do not clear the claim or start another invoice merely because an HTTP response
was lost. Use the existing payment-processing path for a confirmed paid invoice;
an unbound/unfinished provider attempt requires operator reconciliation first.
Account rehome is blocked while provider work is in flight or its payment identity
is unresolved. A bound payment identity and consent survive financial rehome.

The first implementation deliberately does not automatically retry failed cards
or infer that an absent local payment ID proves there is no provider invoice.
Operations must inspect and resolve these cases before a production pilot.

## Payer Audit

Use an account-authenticated administrator CLI against the payer's authoritative
bay. The explicit bay argument prevents accidentally treating a projection on
another bay as the ledger of record.

```sh
cocalc --api <payer-bay-api> computeFunding audit \
  --payer <payer-account-uuid> --bay <payer-home-bay-id>
```

The command is read-only. Its consistent database snapshot includes backing by
lane, open resource reservations, and discrepancies between:

- A pool and its account hold.
- A pool's spent/committed totals and its grants.
- Grant ceilings and the authorized pool when overcommit is disabled.
- Grant commitments and resource reservations.
- Reservation spending and purchase attribution.
- Purchase attribution and the actual purchase payer/amount.

It also reports uncertain provider work and stale active reservations. A stale
reservation needs investigation; it is not evidence that the VM is stopped.
Reports are bounded to 1,000 findings and 1,000 open reservations. A truncated
report is explicitly incomplete. Rehoming or inactive funding authority fails
closed rather than returning a misleading healthy snapshot. Audit requests and
completion are logged with the actor and payer identifiers.

This does **not** reconcile provider invoices, remote-bay worker state, pending
transfer deliveries, or actual cloud inventory. No findings in this report alone
are sufficient to declare a pilot reconciled.

## Investigating Reserved Credit

Account rehome does not move compute resources or copy disk contents. A new VM
using an existing home disk is placed on that disk's owning bay, with normal
provider/region/zone compatibility and funding checks. The account home still
authorizes the session and its personal funds; sponsored reservations still
belong to the instructor's payer bay. Inspect all three authorities when they
differ. The existing operation key is preserved across forwarding and retry.

1. Inspect the pool and student allowance in the course Compute budget view.
2. Run the payer audit and identify the reservation/resource UUID holding credit.
3. Inspect the resource on its owning bay, its current provider identity and
   generation, metering timestamp, financial stop, and the end of its storage
   reserve.
4. Compare the provider's observed state with the durable operation and billing
   history. Resolve lost replies through the existing worker's idempotent retry
   path, not by creating a replacement VM under the same identity.
5. Allow settlement and closure workers to release backing only after the
   corresponding obligations finish. An unreachable provider is not proof that
   liability has ended.

Never repair a discrepancy by deleting a hold, zeroing reservations, editing
course-file amounts, marking an uncertain operation successful, or billing the
student instead of the committed payer. Preserve the evidence and investigate
the originating operation before attempting a correction.

## Course Resources Kept After Funding Ends

The end of course funding stops a VM. The storage reserve pays for the stopped
disk until the binding's `storage_delete_at` (up to 72 hours). Settlement then
releases the rest of the hold, so the pool can close, and the site pays, for a
limited time (next section). Nothing more is charged to the instructor or the
student.

**The site's cost is shown, not booked.** There are no rows for it in
`compute_site_funded_usage` or `purchases`. Once a day, admins get an alert with
the course VMs and volumes past the end of a hold, their estimated cost per month
and so far, and the total. If there are more than 200, the message has the first
200 and the total of all, and the hub's log has all of them. The estimate uses
the confirmed size of a volume, never a growth that was only requested. A grown
volume has a hold for each growth: it is listed when the first of them ends, at
its whole cost, marked `THE COURSE STILL PAYS FOR A PART` until the last one ends.
"So far" is today's full cost for all the time since then, so it is too high for a
volume that grew or was partly paid by the course. An unknown cost counts as 0.
The provider's invoice has the exact amounts.

A resource is listed until the provider confirms its deletion, whether or not
its settlement works. These problems are marked and listed first:

- `SETTLEMENT FAILING`: not settled for an hour.
- `HOLD STILL OPEN`: settled, but the instructor's credit is still held, for
  example because the network usage of the last run isn't measured yet.
- `NOT CONFIRMED AS STOPPED`: priced at its running rate.
- `CREATION NOT CONFIRMED`: a VM's create was interrupted, or nothing says what
  became of it, so there may be a disk; or a volume was never seen ready. This
  includes volumes that the provider never got a request for.
- `NO RESERVATION`: a VM or volume exists whose course reservation failed or whose
  answer was lost, so nothing meters it. Its cost is counted from its creation.
- `DELETION NOT CONFIRMED`, `FAILED`, `COST UNKNOWN`, `FUNDING CAN'T BE READ`.
- `COST MORE THAN $25`: so far, for one disk. The admin setting _Course Disk
  Cost Alert USD_ changes the amount.

If no admin can be told, the worker logs an error and tries again after ten
minutes.

### How long they are kept

The admin setting _Limit How Long Course Disks Are Kept_
(`compute_vm_course_retention_enabled`, off by default) switches this on. See "The
switch" below for what it does while it is off.

If the course can still pay for the disk, the site keeps it without a time limit
(it doesn't charge the course for this time yet). "Can pay" means that the pool
and the grant are active and within their dates, and that they have unreserved
credit, at the current rates, for a whole retention period: the grant for all disks
that this bay keeps for it, and the pool for all disks that this bay keeps for the
pool. So the disks of one grant get the same answer. After one is deleted, the
credit can be enough for the others. The disks that another bay keeps for the same
course are not in the sum, so there the same credit can count again. A volume counts
with the size that the provider confirmed, not with a growth that never happened.

If the rate of one of these disks is missing, nobody can tell if the pool can pay,
and none of its disks gets a date or is deleted. The daily alert shows that disk with
`COST UNKNOWN`: correct its `metadata.billing`, or have its owner delete it.

Once the course can't pay, one row in `compute_course_retentions`, on the bay of
the resource, is one period of time that is left:

- A disk with `NO RESERVATION` gets such a row too, from the first time that the
  worker sees it, but not in the first hour after its creation. The worker asks the
  payer's bay first if there is a reservation. If one is found later, the row goes
  on, or its clock stops while that reservation pays. Without one the user can only
  ask support for the data: a restart and personal funding need a reservation. The
  first statement below gives support more time.
- The disk is deleted 30 days after the row starts. The admin setting _Course Disk
  Retention Days_ (a whole number from 7 to 365) changes this for rows that start
  later. Any other value means 30.
- The student and the instructor are sent a notice at the start, 7 days before and 1
  day before. A notice counts as delivered when it is stored in the CoCalc
  notifications of the account, at its home bay, also for a deleted account. That
  doesn't mean that anybody read it, or that an email arrived. A late one moves the
  date, so that 7 days or 1 day remain. So after a long outage of the workers nothing
  is deleted before its notices were stored.
- The row ends (`state='ended'`, with the `reason`) if the course can pay again,
  the VM starts, the owner moves the disk to personal funding, or it is deleted.
  If the course could pay for a while and then can't again, the next row gets only
  the days that were left, but at least 7. A restart, and everything in the next
  paragraphs, gives a full period again. A row's own period never starts again:
  there is always a new row, with all three notices.
- The deletion is what the owner's own would be. Its event in
  `compute_resource_events` has the reason `retention-expired`. A volume attached
  to a stopped VM waits until the VM's own time is over.
- If the resource or the course's credit can't be read, nothing changes. The
  worker tries every hour and logs `course retention unchanged`. If the credit or the
  seed took more than 5 seconds to answer, or the seed has another setting, it logs
  `course disk not deleted`. The daily alert marks a disk that is still there a day
  after its date with `DELETION OVERDUE`.
- A bay runs one sweep at a time, and what is due first goes first. A disk that can't
  be deleted at its date doesn't hold up the others.

**Held disks.** A row with `state='held'` waits for an admin, for any length of
time, and the site pays meanwhile. So a person has to follow the daily alert. It
lists these first, with the id of the row and the cause (`hold`):

- `terms`: nobody accepted this rule when the VM or volume was made: its
  `metadata.billing.course_funding.retention_agreement` isn't version 2. That is
  every course VM from before this rule, whose owner was told that it isn't deleted,
  and every volume with version 1. Tell its owner about the rule first.
- `instructor`: it isn't known which instructor to tell. It goes on by itself, with a
  full period, when the worker finds the instructor.
- `undelivered`: a notice can't be stored for 3 days. The `reason` has the error.
  Fix its cause first, or the next period is held too.

There is one decision, to go on: a new full period starts at the next sweep, within an
hour, with all three notices to both. No statement deletes a disk at once. If one has
to go sooner, its owner deletes it. On the database of that bay, fill in your own
account id:

```sql
-- retention: go on
UPDATE compute_course_retentions
   SET decided_by='YOUR_ACCOUNT_ID', decided_at=NOW()
 WHERE id='RETENTION_ID' AND state IN ('active','held');
```

If the instructor isn't known, name them too. The database refuses a decision
without this. If the course's funding names an instructor, that one gets the notices:

```sql
-- retention: go on, this is the instructor
UPDATE compute_course_retentions
   SET decided_by='YOUR_ACCOUNT_ID', decided_at=NOW(),
       payer_account_id='INSTRUCTOR_ACCOUNT_ID'
 WHERE id='RETENTION_ID' AND state='held';
```

Each must report `UPDATE 1`. They only record the decision, for this row and so for
this period. The sweep does the rest, and nothing if the row ended before it: a
decision never counts for a later period. Write nothing else to this table. A
disk's terms have to be decided only once.

**The switch.** While _Limit How Long Course Disks Are Kept_ is off:

- nothing is deleted because its course can't pay, no notice is sent, and no date is
  shown. Held rows stay, and a decision about one waits;
- no course VM or volume can be created and no course volume can grow, because the
  site might have to keep each of them without a limit. A course VM that exists can
  still restart: that adds no disk, and the student needs it for their data;
- the daily alert goes on, and says that nothing limits the cost.

Turn it on in the admin settings or with the CLI. Each time, the seed stores a new id
with the value (`yes <id>`) and sends both to all bays, and each row has the id that it
began under (`switched_on`). A row with another id is over: the next sweep ends it
(`turned-off`), and a disk that the course can't pay for gets a new full period with all
three notices, whatever was left before. This doesn't depend on how long the setting was
off, or on whether a worker or a bay saw that. Saving it as on again also does this.

_Delete Unfunded Disks_ (`compute_vm_unfunded_deletion`, on by default) is for all disks
that nobody pays for, also those of a course: while it is off, everything above holds as
if both were off, and turning it on starts a new full period too.

The setting is asked again when the work of an order begins, and for a volume once more
right before the provider is asked. If it was turned off since CoCalc ordered that, the
order is taken back, and the VM or volume is kept. A course's volume may have been detached
from its VM by then: a person has to attach it again. A VM isn't looked at again after its
work has begun, so one that is just being stopped to be deleted can still be deleted. A
deletion that a person asked for goes on, and so does one at the date that the
owner of a VM set for it. So does that of a VM with a cloud drive: its drive is deleted with
the same order, which can't be taken back.

A hub of a version without this setting doesn't know that it is off. So don't run one any
more once it is turned off; going back to such a version deletes unpaid disks again. What
such a hub ordered and hadn't sent to the provider yet isn't carried out by a newer hub:
the disk is kept, admins are told, and its owner gets the full time with all notices.
After going back to such a version and forward again, don't change the setting before you
have looked at the VMs and volumes whose `metadata` has `unpaid_delete`, and at the volumes
in state `deleting`: the earlier hub may have asked the provider without a trace in the row.

Also right before an order, the bay asks the seed, as described below for the course's
setting. If the seed doesn't answer or has another value, nothing is ordered.

A value without an id counts as off. So the environment variable for this setting, or
`yes` written into the database, turns nothing on. Never write an id by hand: with an old
one, old dates and notices count again.

Right before a deletion the setting is read from the bay's own database, not from a
cache, and an attached bay also asks the seed. If the seed doesn't answer or has another
value, nothing is deleted. So a bay that can't reach the seed deletes nothing, also if
its own copy still says on. It still sends notices then, and creates course VMs and
volumes by its own copy. It gets the seed's value within some minutes after it can be
reached again.

If the pool or grant has less reserved than its holds (its accounting is wrong),
settlement still charges all recorded usage, but takes from the reserve only
what other reservations don't need, and closes the hold at its end. The payer
audit reports this as `settlement_release_short`; the amounts are in the
reservation's `pricing_snapshot.meter.release_short`. Any other failure, such as
missing backing, stays marked until its cause is corrected.

**Upgrading.** A worker from before this rule may have queued deletions because
funding ended, and new workers do what is queued. So before the first upgrade to a
version with this rule, and again if an older version ran since, do this on every
bay. Run the query of step 3 some days before as well, so that nothing in it is a
surprise; only the run after the stop counts.

**If the upgrade to versioned volume billing is due too, start with
[its steps](managed-compute-operations.md#upgrading-to-versioned-volume-billing)**,
which stop every bay at once. Do steps 2 to 4 here after the stop in its step 4, and
install as in its step 6. **Never use the full mode of step 5 then:** it starts the
hubs before the migrations, and that upgrade needs its table before any hub starts.

1. Stop everything that runs the old server code, and keep it stopped:
   - First the watchdog, which restarts stopped hubs:
     `systemctl stop cocalc-bay-hub-watchdog.timer cocalc-bay-hub-watchdog.service`.
   - List the hubs: `systemctl list-units --all 'cocalc-bay-hub@*.service'`. An
     empty list or an error stops the upgrade: something is wrong with the
     command or the bay. Compare the list with the configured number of workers. A
     unit left over from an earlier deployment runs old code too.
   - Stop **every** hub in the list, and any other unit or process that runs
     CoCalc server code.
   - List them again: none may be `active`, `activating` or `reloading`. Look for
     hub processes without a unit too (`pgrep -af bay-hub-worker`, and the hub's
     own command from `COCALC_BAY_HUB_CMD`).

   Until the new version is installed, don't reboot, and don't start or restart
   `cocalc-bay.target` or `cocalc-bay-hub-workers.target`: they start the hubs,
   and the first one the watchdog too.

2. Wait for deletions that the provider is still doing.
3. Check once more that no hub runs, then run this query on the bay's database. It
   lists VMs and volumes that aren't deleted yet and
   - belong to a course and are to be deleted, or have deletion work that isn't
     done (queued, claimed or failed);
   - have deletion work from a funding deadline that isn't done, whatever their
     funding says;
   - have course funding data without a readable binding, for example because the
     answer to its reservation was lost, or data that names two kinds of funding.

```sql
WITH resource AS (
  SELECT 'vm' AS kind, id, state, desired_state, deleted_at,
         metadata#>'{billing,course_funding}' AS funding FROM compute_vms
  UNION ALL
  SELECT 'volume', id, state, desired_state, deleted_at,
         metadata#>'{billing,course_funding}' FROM compute_volumes
), deletion AS (
  SELECT id AS work_id, resource_id, idempotency_key, state
    FROM compute_resource_work
   WHERE state IS DISTINCT FROM 'done' AND action IN ('delete','delete_volume')
), checked AS (
  SELECT kind, COALESCE(resource.id, deletion.resource_id) AS id,
         resource.state, desired_state, funding,
         funding#>>'{binding,source,kind}' AS source,
         funding#>>'{source,kind}' AS other_source,
         work_id, idempotency_key AS work, deletion.state AS work_state
    FROM resource FULL JOIN deletion ON deletion.resource_id=resource.id
   WHERE deleted_at IS NULL
)
SELECT kind, id, state, desired_state, source, other_source,
       work_id, work, work_state
  FROM checked
 WHERE (source='course' AND (desired_state='deleted' OR work_id IS NOT NULL))
    OR work LIKE 'course-delete:%' OR work LIKE 'course-volume-delete:%'
    OR (jsonb_typeof(funding) <> 'null'
        AND COALESCE(source,'') NOT IN ('course','personal'))
    OR source <> other_source;
```

4. Any row or error stops the upgrade, also if a user asked for the deletion. A row
   can be right only if a user asked for that deletion, or set its date. With this rule
   the end of **personal** funding (`source` is `personal`) deletes nothing, also not a
   home volume that its owner keeps without a VM (`alone`). So an older version's
   deletions for that reason are never right, whatever mark the volume has. **Do not
   start the old version again to finish a deletion:** its sweeps run first, and can
   queue the deletion of other resources whose funding ended meanwhile. Keep everything
   stopped, let a developer decide on each row and correct only that one, and run the
   query again. A row may stay only if the developer has decided that it is right.
5. (Not if both upgrades are due, see above.) Install the new version with
   `upgrade-bay-release.sh` in its full mode, with
   `--skip-host-upgrade`: without that, the script first asks the stopped hubs for
   the hosts and fails. Upgrade the hosts separately afterwards. None of these
   modes completes this upgrade: `--static-only` doesn't install new hub code.
   `--scaffold-only` and `--restart-bay-service` do: they switch to the new version
   without restarting running hubs, and any later restart runs it.
   `--restart-bay-service` also starts hubs that are stopped. Use these two only
   after steps 1 to 4.
   - Right before the command, list the hubs once more, and check that none ran
     since the query: `journalctl -u 'cocalc-bay-hub@*' --since '<time of the query>'`
     shows no start. If one ran, start over at step 1.
   - The script switches `/opt/cocalc/bay/current` to the new version and only then
     starts the hubs and the watchdog, so nothing is started by hand. The new hubs
     start before the script runs the migrations.
   - Afterwards check that every hub, also one above the configured number, started
     after the switch or is stopped:
     `systemctl show 'cocalc-bay-hub@*.service' -p Id -p ActiveState -p ExecMainStartTimestamp`
     against `stat -c %y /opt/cocalc/bay/current`.

   If the upgrade is given up before the switch, start the old version as usual. Its
   deadlines apply again, and the next try starts at step 1.

6. Record who ran the query, when, and that there were 0 rows, or the decision on
   each row that stayed.

**Never go back to a version without this rule** while a course's VM or volume
exists: its first sweep would delete the ones that are kept. That includes
`bay-rollback-full` and `bay-rollback-workers`, whose default is the previous
version.

**Before a release that has this rule but no limit on how long a disk is kept**, a
person records for each site, with their name and the time:

- whether course funding is available there: `compute_sponsorship_enabled`,
  `compute_vm_course_funding_enabled`, and the proof that all bays allow it;
- by the release coordinator: every migration in the release, and for each whether
  the new hubs can start before it. If one can't, the release needs its own plan, as
  the hubs start first here;
- everything that is still funded this way: course VMs, home volumes with or
  without a VM, reservations being made, and VMs and volumes that were switched to
  personal funding.

If nothing is, turn both settings off until the release with the limit runs
everywhere. If something is, change no setting until a developer has decided on
each: either setting can stop its renewal, and an older version can delete when the
funding ends, a course's and personal.

A kept VM without a home volume can start again when its original pool and grant
have credit and have not ended; the hold of its new run is a normal reservation.
A closed pool cannot be reopened. The owner can also switch a kept resource to
personal funding, or delete it. A user's deletion and an explicit VM deletion
deadline still delete. The end of personal funding doesn't, also not a home volume
that its owner keeps without a VM.

**A VM that its owner continued with personal funding** runs within the limit and until
the end time that they approved. Once it has stopped, it is an ordinary VM of its owner's:

- The worker stores the end of the agreement (`ended_at` in
  `metadata.billing.course_funding`), settles the agreement's reservations and those of
  the course up to that time, and releases what they still hold. Then it moves the
  agreement to `metadata.billing.past_course_funding`, and the usual stopped charge
  begins at that same time. Until then the VM can't be started.
- That takes about a minute, but on a provider with charged network use as long as it
  takes to measure that use (about as long as after any stop). It is tried again every
  minute if a payer's bay doesn't answer. Nothing is deleted meanwhile, and the time is
  charged once it is done.
- A home volume that moved with the VM (`with_vm`) follows in the same way, also if the
  VM is deleted.
- So does a home volume that its owner keeps without a VM (`alone` is `kept`), once its
  own agreement is over. A VM that uses it runs on.
- The disk is charged by the agreement until `storage_delete_at` in its binding at most.
  If the worker looks for the first time after that, `ended_at` is that time, and the
  usual charge begins there.

That is only so if the owner approved it: `stopped_vm` is `kept` in the terms of their
approval (`compute_vm_personal_consents`), and from there in the VM's funding. Requests
with earlier terms can't be approved any more. For a home volume without a VM the same
is `after_end` in the terms, and `alone` in the volume's funding. **An approval from
before that** said that its limit covers everything. So for such a VM, and for a home
volume without `with_vm` whose `alone` is missing or anything else than `kept` (an
earlier version wrote `alone: true`):

- nothing is charged after `storage_delete_at`, and what was still reserved is released;
- the VM can't be started, and nothing deletes it or the volume. The site pays from then
  on, and the daily alert lists it;
- its owner can review personal funding again on the VM's page, which has the new text.
  A volume that moved with the VM under the earlier approval moves with it again;
- any other volume with an approval of its own keeps that one, and the page shows until
  when it is charged. The VM can't start once the volume's own funding has ended. After
  the VM is deleted, the owner can approve new funding for the volume;
- an admin who wants to delete one first tells the owner the date, and gives them time to
  copy their files.

This lists them:

```sql
SELECT 'vm' AS kind, id, owner_account_id, state,
       metadata#>>'{billing,course_funding,binding,storage_delete_at}' AS paid_until
  FROM compute_vms
 WHERE deleted_at IS NULL
   AND COALESCE(metadata#>>'{billing,course_funding,binding,source,kind}',
         metadata#>>'{billing,course_funding,source,kind}')='personal'
   AND metadata#>'{billing,course_funding,stopped_vm}' IS NULL
UNION ALL
SELECT 'volume', id, owner_account_id, state,
       metadata#>>'{billing,course_funding,binding,storage_delete_at}'
  FROM compute_volumes
 WHERE deleted_at IS NULL
   AND COALESCE(metadata#>>'{billing,course_funding,binding,source,kind}',
         metadata#>>'{billing,course_funding,source,kind}')='personal'
   AND metadata#>'{billing,course_funding,with_vm}' IS NULL
   AND metadata#>>'{billing,course_funding,alone}' IS DISTINCT FROM 'kept';
```

**Going back from this rule.** A version without it deletes such a VM, and its volume, 72
hours after the funding of its last run, whatever was approved, also if its agreement is
only half ended. It can delete a home volume that its owner keeps without a VM at the
`storage_delete_at` of its agreement. It leaves those alone that are ordinary already. So:

1. Turn off _Course Compute: New Sponsorship_ and _Managed Compute VMs: Course Funding_,
   so that no new course VM is created. The owner of an existing one can still take it
   over: that is why the query is run again in step 3.
2. Wait until this query has no rows on any bay. A stopped VM of the new kind leaves it
   by itself within minutes, or once its network use is measured. A running one has to
   stop first, by its owner or at the end time they approved. A volume that its owner
   keeps without a VM leaves it once its agreement is over. For one with an earlier
   approval see above. An approval (`consent`) that isn't used yet has to be used, cancelled
   by its owner, or reach its end time: the older version would apply it by its own rule.
   One that was used is listed too, whatever its state, while the bay of its VM or volume
   hasn't confirmed the switch (`handoff` is `pending`). The workers finish that, so the
   hubs have to run until then.
3. Stop **all** hubs of all bays (as in steps 1 and 2 of "Upgrading" above), run the query
   again, and only then start the older version. No two versions may run side by side.

```sql
SELECT 'vm' AS kind, id, owner_account_id, state,
       metadata#>>'{billing,course_funding,ended_at}' AS ended_at
  FROM compute_vms
 WHERE deleted_at IS NULL
   AND COALESCE(metadata#>>'{billing,course_funding,binding,source,kind}',
         metadata#>>'{billing,course_funding,source,kind}')='personal'
UNION ALL
SELECT 'volume', id, owner_account_id, state,
       metadata#>>'{billing,course_funding,ended_at}'
  FROM compute_volumes
 WHERE deleted_at IS NULL
   AND COALESCE(metadata#>>'{billing,course_funding,binding,source,kind}',
         metadata#>>'{billing,course_funding,source,kind}')='personal'
UNION ALL
SELECT 'consent', id, payer_account_id, state, NULL
  FROM compute_vm_personal_consents
 WHERE (state IN ('pending','approved','preparing')
        AND (terms ? 'stopped_vm' OR terms ? 'after_end'))
    OR handoff#>>'{remote_vm,state}'='pending'
    OR handoff#>>'{remote_volume,state}'='pending';
```

**Turning course funding on.** Three settings are off by default: _Limit How Long
Course Disks Are Kept_ (`compute_vm_course_retention_enabled`), _Course Compute: New
Sponsorship_ (`compute_sponsorship_enabled`) and _Managed Compute VMs: Course Funding_
(`compute_vm_course_funding_enabled`). In this order:

1. The site's terms say that a disk is deleted some time after CoCalc sent these
   notices. They must not promise that anybody is reached: CoCalc stores each notice in
   the account's notifications, and doesn't know if it is read or if an email arrives.
2. A person has decided about every course VM and volume that exists and whose owner
   didn't accept this rule. This lists them on each bay:

   ```sql
   -- retention: not accepted
   SELECT kind, id, owner_account_id, name FROM (
     SELECT 'vm' AS kind, id, owner_account_id, name, deleted_at,
            metadata#>'{billing,course_funding}' AS funding FROM compute_vms
     UNION ALL
     SELECT 'volume', id, owner_account_id, name, deleted_at,
            metadata#>'{billing,course_funding}' FROM compute_volumes
   ) resource
    WHERE deleted_at IS NULL
      AND COALESCE(funding#>>'{binding,source,kind}', funding#>>'{source,kind}')='course'
      AND COALESCE(funding#>>'{retention_agreement,version}','0')::int < 2;
   ```

   Tell the owner about the rule, or have them delete it or move it to personal
   funding. One that stays is held (`terms`) once the course can't pay for it, and
   goes on only after the first statement above.

3. Every hub and worker of every bay runs a version with this retention rule, and the
   query under "Upgrading" had 0 rows on every bay.
4. No bay can go back to an older version: remove older releases from the candidates
   for a rollback. An older version either deletes at once when funding ends, or never
   deletes, and doesn't know the notices.
5. Turn on the limit, and decide who reads the daily alert. Without the limit the
   server refuses course VMs and volumes.
6. Then turn on the other two.

If a bay has to go back to an older version, turn the last two off again first. This
refuses new allowances, VMs and volumes, and running course VMs stop when what is
already reserved for them ends. It doesn't stop the retention of what exists: that is
the first setting.

## Safe Disablement And Rollback

**Never roll back to a version whose funding deadlines delete** while a course's VM or
volume exists: it would delete the ones that are kept. See "Upgrading" above.

Disable new sponsorship before a rollback. Do not roll back to an old worker
which interprets VM ownership as financial responsibility. Keep all financial
tables, metering, deadline enforcement, stop/delete work, and settlement running
until existing liabilities have been resolved. Turning off a frontend or an
admission flag does not cancel authorized obligations or refund incurred costs.

For a pilot, restrict the test payer and resource budgets, record all created VM,
disk, and network resource identifiers, and compare both the payer ledger and
provider inventory before widening access. Keep original project notebooks in
the project. Confirm cleanup of VM-only data without claiming that it was backed
up or synchronized.

## Isolated Development Cloud Resources

An isolated database is not enough when two development hubs share cloud
credentials. Set a distinct, stable `COCALC_COMPUTE_DEPLOYMENT_ID` **before**
creating any resources; provider and DNS ownership must be scoped so neither
hub's orphan reconciler can claim the other's resources. Do not change that
identifier while resources exist. It is an ownership identity, not a display
name or a per-restart token.

Do not enable cloud credentials until the inventory filters and destructive
cleanup paths for the configured namespace have been checked. Keep deployment
identity and bay identity stable across hub restarts, and retain the resource
inventory until cloud deletion has been confirmed.
