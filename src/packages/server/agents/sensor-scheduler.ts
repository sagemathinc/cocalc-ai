/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Runs due sensors on this bay. Each hub process polls; row leases with
// SKIP LOCKED make sure only one of them runs a given sensor.
// - script sensors and ci/file watchers: the project's host runs the code in
//   the project's own software, with credentials issued for this run only
//   (sensor-credentials.ts), and the hub alone decides whether the result
//   wakes the agent, so limits never depend on host or project state;
// - scheduled prompts and reminders: no code runs; the hub starts the turn.

import getLogger from "@cocalc/backend/logger";
import { createHash, randomBytes } from "node:crypto";
import {
  SENSOR_CONNECTOR_LABELS,
  SENSOR_LIMITS,
  combineSensorWakes,
  parseSensorWake,
  reminderText,
  scheduledPromptText,
  sensorRunReplyTimeoutMs,
  sensorKind,
  sensorUses,
  sensorDelivery,
  sensorWakePrompt,
  sensorWatchScript,
  SENSOR_WAKE_CLAIM_WINDOW_MINUTES,
  validateSensorSpec,
  type SensorConnector,
  type SensorRunOutcome,
  type SensorSpec,
  type SensorWake,
} from "@cocalc/conat/agents/sensors";
import { nextSensorRunAt } from "@cocalc/util/ai/sensor-schedule";
import { assertActor } from "./access";
import { hostFor } from "./rpc";
import { issueSensorRunCredentials } from "./sensor-credentials";
import { sensorBudget, sensorConnectors } from "./cocalc-connector-routing";
import { pruneSensorEvents } from "./sensor-budget";
import { notifySensorPausedBestEffort } from "./sensor-notify";
import {
  projectHasInternet,
  projectImage,
  releaseWatcher,
  sensorLimits,
  sensorPermitHash,
  sensorSpecHash,
  utcDay,
} from "./sensors";
import { setSensorSchedulerKick } from "./sensor-kick";
import { agentStore } from "./store";

const logger = getLogger("agents:sensors");
const POLL_MS = 30_000;
const CLAIM_BATCH = 20;
const CONCURRENCY = 4;
/** Longer than the longest script plus container start and wake delivery. */
const LEASE_MINUTES = 20;

interface ClaimedSensor {
  sensor_id: string;
  project_id: string;
  agent_id: string;
  spec: SensorSpec;
  script_hash: string;
  approved_by: string;
  /** Exact (microsecond) text, to compare in SQL. */
  approved_at_text: string;
  approved_image: string | null;
  revision: number;
  lease_id: string;
  wakes_day: string | null;
  wakes_today: number;
  consecutive_failures: number;
  manual_by: string | null;
}

export async function claimDueSensors(
  limit = CLAIM_BATCH,
): Promise<ClaimedSensor[]> {
  const { rows } = await agentStore().query<ClaimedSensor>(
    `WITH due AS (
       SELECT sensor_id, run_requested_by FROM agent_sensors
       WHERE status='active' AND next_run_at<=now()
         AND (lease_until IS NULL OR lease_until<now())
       ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE agent_sensors s SET lease_id=gen_random_uuid(),
       lease_until=now()+make_interval(mins => $2), run_requested_by=NULL
     FROM due WHERE s.sensor_id=due.sensor_id
     RETURNING s.*, s.approved_at::text AS approved_at_text,
       due.run_requested_by AS manual_by`,
    [limit, LEASE_MINUTES],
  );
  return rows;
}

/** Why this sensor may not run now, if it may not; pausing it is the fix. */
async function pauseReason(row: ClaimedSensor): Promise<string | undefined> {
  if (!row.spec || sensorSpecHash(row.spec) !== row.script_hash)
    return "The approved spec failed its integrity check. Approve it again.";
  const agent = await agentStore()
    .get(row.agent_id)
    .catch(() => undefined);
  if (!agent || agent.disabled_at) return "The agent was disabled.";
  try {
    await assertActor(row.approved_by, row.project_id);
  } catch {
    return "The person who approved this sensor can no longer use the project. A current collaborator must resume it.";
  }
  const limits = await sensorLimits(row.approved_by);
  const kind = sensorKind(row.spec);
  // Watchers come with any membership that allows wakes; approved scripts
  // and scheduled prompts with ones that include sensors.
  if (
    limits.maxWakesPerDay === 0 ||
    (kind !== "watch" && limits.maxActive === 0)
  )
    return "The approver's membership no longer includes sensors.";
  if (kind !== "watch") {
    try {
      // Memberships change: the approved schedule must still fit them.
      validateSensorSpec(row.spec, {
        minIntervalMinutes: limits.minIntervalMinutes,
        maxWakesPerDay: Math.max(1, limits.maxWakesPerDay),
      });
    } catch (err) {
      return `The sensor no longer fits the approver's membership: ${errorText(err)}`;
    }
    // Over the active limit after a downgrade, the earliest approved keep
    // running. Watchers are short-lived and limited per agent instead.
    const { rows: kept } = await agentStore().query(
      `SELECT sensor_id FROM agent_sensors WHERE project_id=$1 AND status='active'
         AND COALESCE(spec->>'kind', 'script') <> 'watch'
       ORDER BY approved_at, sensor_id LIMIT $2`,
      [row.project_id, limits.maxActive],
    );
    if (!kept.some((r) => r.sensor_id === row.sensor_id))
      return `This project has more active sensors than the approver's membership allows (${limits.maxActive}).`;
  }
  if (
    kind === "script" &&
    row.approved_image != null &&
    row.approved_image !== (await projectImage(row.project_id))
  )
    return "The project's software (its RootFS image) changed since this sensor was approved. Review it and resume it to run it in the new software.";
  if (!(await projectHasInternet(row.project_id)))
    return "The project no longer has internet access.";
  return undefined;
}

/**
 * The sensor as claimed is still what may run: active, the same approved
 * spec, approver and approval, and (for scripts) the project's software is
 * still the approved image. One statement, checked right before credentials
 * are issued and again right before dispatch; returns the image to run.
 */
async function currentDispatch(
  row: ClaimedSensor,
): Promise<{ image: string } | undefined> {
  const { rows } = await agentStore().query<{ image: string }>(
    `SELECT COALESCE(p.rootfs_image, '') AS image
     FROM agent_sensors s JOIN projects p ON p.project_id=s.project_id
     WHERE s.sensor_id=$1 AND s.lease_id=$2 AND s.status='active'
       AND s.script_hash=$3 AND s.approved_by=$4 AND s.approved_at::text=$5
       AND p.deleted IS NOT TRUE
       AND (COALESCE(s.spec->>'kind', 'script') <> 'script'
            OR s.approved_image IS NULL
            OR s.approved_image = COALESCE(p.rootfs_image, ''))`,
    [
      row.sensor_id,
      row.lease_id,
      row.script_hash,
      row.approved_by,
      row.approved_at_text,
    ],
  );
  return rows[0];
}

/** Why the claimed sensor may no longer run: pause it if that is the fix. */
async function changedReason(row: ClaimedSensor): Promise<string | undefined> {
  const { rows } = await agentStore().query(
    "SELECT *, approved_at::text AS approved_at_text FROM agent_sensors WHERE sensor_id=$1",
    [row.sensor_id],
  );
  const current = rows[0];
  if (!current || current.status !== "active") return undefined;
  return await pauseReason({ ...row, ...current });
}

let beforeDispatchHook: (() => Promise<void>) | undefined;
/** Tests only: run something between credential issuance and dispatch. */
export function setSensorDispatchHookForTests(
  hook: (() => Promise<void>) | undefined,
) {
  beforeDispatchHook = hook;
}

/**
 * Issuing a wake first rewrites its sensor row: only while this run's lease is
 * live, which it renews. Locking the row would not be enough: a delete that
 * waits behind a lock proceeds once it is released unless the row changed. A
 * delete that waits behind this update re-checks the new row, sees the live
 * lease and refuses; a run whose lease ran out cannot issue at all.
 */
export const ISSUE_HOLD_SQL = `UPDATE agent_sensors
     SET lease_until=GREATEST(lease_until, now() + interval '5 minutes')
   WHERE sensor_id=$1 AND lease_id=$2 AND lease_until > now()
   RETURNING sensor_id`;

let beforeIssueHook: (() => Promise<void>) | undefined;
/** Tests only: run something between the last dispatch check and issuing a wake. */
export function setSensorIssueHookForTests(
  hook: (() => Promise<void>) | undefined,
) {
  beforeIssueHook = hook;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : `${error}`;
  return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

function logOutput(stdout: string, stderr: string): string {
  const half = Math.floor(SENSOR_LIMITS.maxLogBytes / 2);
  const tail = (text: string) =>
    text.length > half ? `…${text.slice(text.length - half)}` : text;
  return [
    stdout && `stdout:\n${tail(stdout)}`,
    stderr && `stderr:\n${tail(stderr)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** `podman run` exits 125, with an "Error: " line, when podman itself fails
 * (the command never ran). */
const PODMAN_FAILED = 125;

export async function runClaimedSensor(row: ClaimedSensor): Promise<void> {
  const db = agentStore();
  const started = new Date();
  const run_id = row.lease_id;
  let outcome: SensorRunOutcome = "failed";
  let failed = true;
  let woke = 0;
  let exit_code: number | null = null;
  let summary: string | null = null;
  let output: string | null = null;
  let error: string | null = null;
  let pause: string | undefined;
  // A watcher that has fired (or expired) is done: never scheduled again.
  let finished = false;
  let connectors: SensorConnector[] = [];
  // Wakes held earlier that this run's wake includes.
  let combinedRuns: string[] = [];
  let missingNow: SensorConnector[] = [];
  // This run is a watcher giving up after its check kept failing.
  let failedOut = false;
  // The check never ran: the host or its container runtime failed.
  let runnerFailed = false;
  let deliveryStarted = false;
  try {
    await db.query(
      // Database time, comparable with approved_at when the wake executes.
      `INSERT INTO agent_sensor_runs (run_id, sensor_id, project_id,
         script_hash, started_at, manual) VALUES ($1,$2,$3,$4,now(),$5)`,
      [run_id, row.sensor_id, row.project_id, row.script_hash, !!row.manual_by],
    );
    pause = await pauseReason(row);
    if (pause) {
      outcome = "skipped";
      failed = false;
      error = pause;
      return;
    }
    const spec = row.spec;
    // A watcher cannot be resumed, so when a connector it uses is missing it
    // gives up and its agent is told why, rather than pausing with a notice
    // to a person who cannot act on it.
    const giveUpWatcher = (): string => {
      const names = missingNow
        .map((c) => SENSOR_CONNECTOR_LABELS[c])
        .join(" and ");
      const wake: SensorWake = {
        summary: `Gave up: "${spec.title}" needs ${names}, which this agent no longer has (the person who owns it turns it on in the agent's Connectors menu).`,
      };
      summary = wake.summary;
      finished = true;
      return sensorWakePrompt({
        title: spec.title,
        sensor_id: row.sensor_id,
        ran_at: started,
        wake,
      });
    };
    const giveUpAfterFailures = (
      reason: string,
      log: string | null,
      runner: boolean,
    ): string => {
      const times = row.consecutive_failures + 1;
      const wake: SensorWake = {
        // Say when the check never ran, so the agent does not read a host
        // problem as a result of what it watches (a failed CI, say).
        summary: runner
          ? `Gave up: "${spec.title}" could not run ${times} times in a row, because of a problem running it (not a result of what it watches). Last error: ${reason}`
          : `Gave up: "${spec.title}" failed ${times} times in a row. Last error: ${reason}`,
        data: log ? { output: log } : undefined,
      };
      summary = wake.summary;
      finished = true;
      failedOut = true;
      return sensorWakePrompt({
        title: spec.title,
        sensor_id: row.sensor_id,
        ran_at: started,
        wake,
      });
    };
    const changed = async () => {
      pause = await changedReason(row);
      outcome = "skipped";
      failed = false;
      error = pause ?? "The sensor changed before it ran.";
      finished = false;
    };
    if (!(await currentDispatch(row))) {
      await changed();
      return;
    }
    const agent = await db.get(row.agent_id);
    // One host for a run's credentials and the run itself. A script may take
    // its whole limit: its calls wait that long for the host's reply (the
    // default call timeout is far shorter).
    const host = await hostFor(
      { project_id: row.project_id, agent_id: row.agent_id },
      spec.kind === "prompt"
        ? undefined
        : {
            timeout: sensorRunReplyTimeoutMs(
              spec.kind === "watch"
                ? SENSOR_LIMITS.defaultTimeoutSeconds
                : (spec as any).timeout_seconds,
            ),
          },
    );
    let prompt: string | undefined;
    if (spec.kind === "prompt") {
      // The previous scheduled turn is still waiting: one is enough.
      if (await hasQueuedWake(row, run_id)) {
        outcome = "wake-coalesced";
        failed = false;
        summary = "Skipped: the previous scheduled turn has not started yet.";
        return;
      }
      prompt = scheduledPromptText({
        title: spec.title,
        sensor_id: row.sensor_id,
        prompt: spec.prompt,
      });
      summary = "Scheduled prompt";
    } else if (spec.kind === "watch" && spec.watch.type === "at") {
      prompt = reminderText({
        sensor_id: row.sensor_id,
        note: spec.watch.note,
        at: spec.watch.at,
      });
      summary = spec.watch.note;
      finished = true;
    } else if (
      spec.kind === "watch" &&
      Date.now() >= Date.parse(spec.expires_at)
    ) {
      const wake: SensorWake = {
        summary: `Gave up: "${spec.title}" did not happen before ${spec.expires_at}.`,
      };
      prompt = sensorWakePrompt({
        title: spec.title,
        sensor_id: row.sensor_id,
        ran_at: started,
        wake,
      });
      summary = wake.summary;
      finished = true;
    } else {
      // Code runs: an approved script, or a ci/file watcher's built-in one.
      const watch = spec.kind === "watch" ? spec.watch : undefined;
      const script = watch ? sensorWatchScript(watch) : (spec as any).script;
      if (!script) throw new Error("this watcher has nothing to run");
      const timeout_seconds = watch
        ? SENSOR_LIMITS.defaultTimeoutSeconds
        : (spec as any).timeout_seconds;
      let result;
      // The check could not be set up or run at all (a connector or
      // credential request, the host or its container failed): a failed run,
      // like a failing check.
      let runError: string | undefined;
      try {
        if (watch) missingNow = await missingWatcherConnectors(row, spec);
        if (missingNow.length === 0) {
          const lease = await issueSensorRunCredentials({
            agent,
            account_id: row.approved_by,
            host_id: host.host_id,
            run_id,
            uses: sensorUses(spec),
          });
          connectors = lease.given;
          try {
            if (lease.missing.length > 0 && !watch) {
              const names = lease.missing
                .map((c) => SENSOR_CONNECTOR_LABELS[c])
                .join(" and ");
              pause = `This sensor uses ${names}, which the person who approved it has not turned on for this agent (its Connectors menu). Turn it on, then resume the sensor.`;
              outcome = "skipped";
              failed = false;
              error = pause;
              return;
            }
            // Turned off (or its connection lost) since the check above.
            if (lease.missing.length > 0) missingNow = lease.missing;
            else {
              const renewal = setInterval(
                () =>
                  void lease.renew().catch((err) =>
                    logger.warn("sensor connector renewal failed", {
                      run_id,
                      err: errorText(err),
                    }),
                  ),
                60_000,
              );
              try {
                await beforeDispatchHook?.();
                // Checked again now that credentials exist, and the exact
                // image checked is the one run.
                const dispatch = await currentDispatch(row);
                if (!dispatch) {
                  await changed();
                  return;
                }
                result = await host.api.runAgentSensor({
                  project_id: row.project_id,
                  sensor_id: row.sensor_id,
                  run_id,
                  language: watch ? "python" : (spec as any).language,
                  script,
                  timeout_seconds,
                  path: agent.path,
                  image: dispatch.image,
                  credentials: lease.credentials,
                });
              } finally {
                clearInterval(renewal);
              }
            }
          } finally {
            await lease.release();
          }
        }
      } catch (err) {
        runError = errorText(err);
      }
      let wake: SensorWake | undefined;
      if (missingNow.length > 0) prompt = giveUpWatcher();
      else {
        if (runError != null) {
          error = runError;
          runnerFailed = true;
        } else {
          exit_code = result.exit_code;
          output = logOutput(result.stdout, result.stderr);
          if (result.timed_out) {
            outcome = "timeout";
            error = `The script ran longer than ${timeout_seconds} seconds.`;
          } else if (
            exit_code === PODMAN_FAILED &&
            /^Error: /m.test(result.stderr ?? "")
          ) {
            // podman's own error (e.g. a container name in use): the script
            // never started.
            runnerFailed = true;
            error = `The sensor's container could not start on the project's host (podman exit ${exit_code}).`;
          } else if (exit_code !== 0) {
            error = `The script exited with code ${exit_code}.`;
          } else {
            try {
              wake = parseSensorWake(result.stdout);
            } catch (err) {
              error = errorText(err);
            }
          }
        }
        if (error != null) {
          // A watcher whose check keeps failing would pause, which an agent
          // waiting on it never hears about. On the failure that would pause
          // it, it gives up instead and tells its agent why.
          if (
            !watch ||
            row.consecutive_failures + 1 < SENSOR_LIMITS.maxConsecutiveFailures
          )
            return;
          prompt = giveUpAfterFailures(error, output, runnerFailed);
        }
      }
      if (prompt == null) {
        failed = false;
        if (!watch) {
          // While an earlier wake still waits for the agent, hold this one;
          // the next wake (even from a quiet run) includes what was held.
          const next = await coalesceScriptWake({ row, run_id, started, wake });
          if (next.kind === "deferred") {
            outcome = "wake-coalesced";
            summary = wake?.summary ?? null;
            return;
          }
          wake = next.kind === "deliver" ? next.wake : undefined;
          combinedRuns = next.kind === "deliver" ? next.runs : [];
        }
        if (!wake) {
          outcome = "quiet";
          return;
        }
        summary = wake.summary;
        prompt = sensorWakePrompt({
          title: spec.title,
          sensor_id: row.sensor_id,
          ran_at: started,
          wake,
        });
        finished = !!watch;
      }
    }
    failed = false;
    if (!(await currentDispatch(row))) {
      await changed();
      return;
    }
    const day = utcDay(started);
    const today = row.wakes_day === day ? row.wakes_today : 0;
    // This sensor's own limit, and the approver's budget across all their
    // sensors and watchers, kept on their home bay (which a deleted or
    // finished sensor cannot reset). Keyed by this run.
    const budget = { account_id: row.approved_by, run_id };
    const { reserved } =
      today < spec.max_wakes_per_day
        ? await sensorBudget.reserveWake({
            ...budget,
            project_id: row.project_id,
            agent_id: row.agent_id,
            sensor_id: row.sensor_id,
          })
        : { reserved: false };
    if (!reserved) {
      outcome = "wake-limited";
      finished = false;
      return;
    }
    // A one-time secret for exactly this wake: the turn it starts must run
    // this prompt, in this thread, as the approver. Only its hash is kept.
    const permit = randomBytes(32).toString("base64url");
    await beforeIssueHook?.();
    let gone = false;
    try {
      await db.transaction(async (client) => {
        // Still this run's sensor, under a live lease (see ISSUE_HOLD_SQL):
        // a delete either happened already (then nothing is sent) or
        // refuses, now and once this commits.
        const { rows: held } = await client.query(ISSUE_HOLD_SQL, [
          row.sensor_id,
          row.lease_id,
        ]);
        if (held.length !== 1) {
          gone = true;
          throw new Error("the sensor changed before its wake was issued");
        }
        const { rows: issued } = await client.query(
          `UPDATE agent_sensor_runs SET wake_permit_hash=$2,
             wake_prompt_sha256=$3, wake_account_id=$4, wake_path=$5,
             wake_thread_id=$6, wake_state='issued'
           WHERE run_id=$1
           RETURNING run_id`,
          [
            run_id,
            sensorPermitHash(permit),
            createHash("sha256").update(prompt).digest("hex"),
            row.approved_by,
            agent.path,
            agent.thread_id,
          ],
        );
        if (issued.length !== 1) {
          gone = true;
          throw new Error("the run changed before its wake was issued");
        }
        // The held wakes this one carries, durably before it is sent, so a
        // later run can never choose them again.
        if (combinedRuns.length > 0) {
          const { rowCount } = await client.query(
            `UPDATE agent_sensor_runs SET wake_state='combining', combined_into=$2
             WHERE run_id = ANY($1::uuid[]) AND wake_state='deferred'`,
            [combinedRuns, run_id],
          );
          if (rowCount !== combinedRuns.length)
            throw new Error("the held wakes changed before they were sent");
        }
      });
    } catch (err) {
      // Nothing was sent, so the wake is unused.
      await sensorBudget.releaseWake(budget).catch(() => undefined);
      if (gone) {
        await changed();
        return;
      }
      throw err;
    }
    let delivered;
    deliveryStarted = true;
    const delivery = await wakeDelivery(row, run_id, spec);
    try {
      delivered = await host.api.deliverAgentSensorWake({
        account_id: row.approved_by,
        path: agent.path,
        thread_id: agent.thread_id,
        title: spec.title,
        prompt,
        delivery,
        authorization: {
          version: 1,
          sensor_id: row.sensor_id,
          project_id: row.project_id,
          agent_id: row.agent_id,
          script_hash: row.script_hash,
          run_id,
          permit,
        },
      });
    } catch (err) {
      // Ambiguous: a lost acknowledgement or timeout, and the turn may be
      // queued. It stays counted, and its permit can still start that one
      // turn. A watcher does not try again, so it never wakes the agent twice.
      outcome = "wake-failed";
      failed = true;
      finished = spec.kind === "watch";
      error = `The wake may not have started a turn: ${errorText(err)}${finished ? " This watcher will not try again." : ""}`;
      // Held wakes are in that turn's prompt; never repeat them.
      await settleCombined(run_id, true);
      return;
    }
    if ("not_sent" in delivered) {
      // The host wrote nothing. Void the permit first; only a wake whose
      // permit was still unused is given back.
      const { rows: voided } = await db.query(
        `UPDATE agent_sensor_runs SET wake_permit_hash=NULL, wake_state='not-sent'
         WHERE run_id=$1 AND wake_state='issued' RETURNING run_id`,
        [run_id],
      );
      if (voided.length > 0) {
        await sensorBudget.releaseWake(budget).catch(() => undefined);
        // Held for the next wake again.
        await settleCombined(run_id, false);
        outcome = "wake-failed";
        failed = true;
        finished = false;
        error = `The wake could not start a turn: ${delivered.not_sent}`;
        return;
      }
    }
    outcome =
      "effective_delivery" in delivered &&
      delivered.effective_delivery === "live-guidance"
        ? "wake-guidance"
        : "wake";
    woke = 1;
    await settleCombined(run_id, true);
  } catch (err) {
    error = errorText(err);
    // Nothing was sent: a watcher giving up must try again.
    if (failedOut && !deliveryStarted) finished = false;
  } finally {
    // Delivering a give-up wake is never a check failure, which would pause
    // the watcher, nor a success, which would reset the count. If it was not
    // sent (not_sent, over the wake limit, an error before sending), the
    // watcher stays scheduled and the next failed check gives up again; if
    // its delivery was ambiguous, the watcher is done, like any other.
    const keepFailures = failedOut;
    await finishRun(row, {
      run_id,
      started,
      outcome,
      failed,
      woke,
      exit_code,
      summary,
      output,
      error,
      pause,
      finished,
      connectors,
      keepFailures,
    });
  }
}

/**
 * Runs of this sensor under its current approval (spec and approval time):
 * wakes from an earlier approval never block, join or ride along.
 */
const CURRENT_APPROVAL =
  "sensor_id=$1 AND script_hash=$2 AND started_at >= $3::timestamptz";

/**
 * An earlier wake of this sensor is queued and its turn has not started, or
 * it is joining a running turn right now (a claim that is not stale).
 */
async function hasQueuedWake(
  row: ClaimedSensor,
  run_id: string,
): Promise<boolean> {
  const { rows } = await agentStore().query(
    `SELECT 1 FROM agent_sensor_runs WHERE ${CURRENT_APPROVAL}
       AND run_id<>$4 AND (wake_state='issued'
         OR (wake_state='claimed' AND wake_claimed_at > now() - interval '10 minutes'))
       AND started_at > now() - make_interval(hours => $5) LIMIT 1`,
    [
      row.sensor_id,
      row.script_hash,
      row.approved_at_text,
      run_id,
      SENSOR_LIMITS.coalesceWindowHours,
    ],
  );
  return rows.length > 0;
}

/**
 * A script's wake while an earlier one may still be queued: hold it, or
 * deliver it together with what was held before (even after a quiet run).
 */
async function coalesceScriptWake({
  row,
  run_id,
  started,
  wake,
}: {
  row: ClaimedSensor;
  run_id: string;
  started: Date;
  wake: SensorWake | undefined;
}): Promise<
  | { kind: "quiet" }
  | { kind: "deferred" }
  | { kind: "deliver"; wake: SensorWake; runs: string[] }
> {
  const db = agentStore();
  const approval = [row.sensor_id, row.script_hash, row.approved_at_text];
  if (await hasQueuedWake(row, run_id)) {
    if (!wake) return { kind: "quiet" };
    await db.query(
      "UPDATE agent_sensor_runs SET wake_state='deferred', wake_data=$2 WHERE run_id=$1",
      [run_id, wake],
    );
    // Only the newest held wakes keep their data; older ones their summary.
    await db.query(
      `UPDATE agent_sensor_runs SET wake_data=jsonb_build_object('summary', wake_data->'summary')
       WHERE ${CURRENT_APPROVAL} AND wake_state='deferred' AND wake_data ? 'data'
         AND run_id NOT IN (SELECT run_id FROM agent_sensor_runs
           WHERE ${CURRENT_APPROVAL} AND wake_state='deferred'
           ORDER BY started_at DESC LIMIT $4)`,
      [...approval, SENSOR_LIMITS.maxCoalescedWakes],
    );
    return { kind: "deferred" };
  }
  const { rows } = await db.query<{
    run_id: string;
    started_at: Date;
    wake_data: SensorWake;
  }>(
    `SELECT run_id, started_at, wake_data FROM agent_sensor_runs
     WHERE ${CURRENT_APPROVAL} AND wake_state='deferred' ORDER BY started_at`,
    approval,
  );
  if (rows.length === 0)
    return wake ? { kind: "deliver", wake, runs: [] } : { kind: "quiet" };
  const held = rows.map((r) => ({ ran_at: r.started_at, wake: r.wake_data }));
  return {
    kind: "deliver",
    wake: combineSensorWakes(
      wake ? [...held, { ran_at: started, wake }] : held,
    ),
    runs: rows.map((r) => r.run_id),
  };
}

/**
 * After a delivery: held wakes it carried are done (combined). If the host
 * certainly sent nothing, they are held again for the next wake. Either way
 * a failure here never repeats them: only held rows are ever chosen.
 */
async function settleCombined(run_id: string, sent: boolean): Promise<void> {
  await agentStore()
    .query(
      sent
        ? `UPDATE agent_sensor_runs SET wake_state='combined', wake_data=NULL
           WHERE combined_into=$1 AND wake_state='combining'`
        : `UPDATE agent_sensor_runs SET wake_state='deferred', combined_into=NULL
           WHERE combined_into=$1 AND wake_state='combining'`,
      [run_id],
    )
    .catch((err) =>
      logger.warn("could not settle held sensor wakes", {
        run_id,
        err: errorText(err),
      }),
    );
}

async function finishRun(
  row: ClaimedSensor,
  r: {
    run_id: string;
    started: Date;
    outcome: SensorRunOutcome;
    failed: boolean;
    woke: number;
    exit_code: number | null;
    summary: string | null;
    output: string | null;
    error: string | null;
    pause: string | undefined;
    finished: boolean;
    connectors: SensorConnector[];
    /** Neither count this run as a failure nor reset the count. */
    keepFailures?: boolean;
  },
): Promise<void> {
  const db = agentStore();
  let pause = r.pause;
  const failures = r.keepFailures
    ? row.consecutive_failures
    : r.failed
      ? row.consecutive_failures + 1
      : 0;
  if (!pause && failures >= SENSOR_LIMITS.maxConsecutiveFailures)
    pause = `Paused after ${failures} failed runs in a row. Last error: ${r.error ?? r.outcome}`;
  await db
    .query(
      `UPDATE agent_sensor_runs SET finished_at=now(), outcome=$2,
         exit_code=$3, summary=$4, output=$5, error=$6, connectors=$7
       WHERE run_id=$1`,
      [
        r.run_id,
        r.outcome,
        r.exit_code,
        r.summary,
        r.output,
        r.error,
        r.connectors,
      ],
    )
    .catch(() => undefined);
  // A watcher fires once. It stays active (its queued wake is authorized
  // against it) with no next run, and is removed a day later.
  const next = r.finished
    ? null
    : (nextSensorRunAt(row.spec.schedule, Date.now()) ??
      Date.now() + 24 * 60 * 60_000);
  const day = utcDay(r.started);
  type Recorded = {
    next_run_at: Date | null;
    status: string;
    revision: number;
    prev_status: string;
  };
  const { rows: recorded } = await db
    .query<Recorded>(
      // prev is the row as it was, so the result says whether this run
      // is the one that paused it.
      `UPDATE agent_sensors s SET lease_id=NULL, lease_until=NULL,
         last_run_at=$3, last_outcome=$4, consecutive_failures=$5,
         wakes_today=(CASE WHEN wakes_day=$6 THEN wakes_today ELSE 0 END)+$7,
         wakes_day=$6,
         last_wake_at=CASE WHEN $7=1 THEN now() ELSE last_wake_at END,
         next_run_at=CASE WHEN revision=$8 THEN $9 ELSE next_run_at END,
         status=CASE WHEN $10::text IS NOT NULL AND status='active'
           THEN 'paused' ELSE status END,
         pause_reason=CASE WHEN $10::text IS NOT NULL AND status='active'
           THEN $10 ELSE pause_reason END,
         revision=CASE WHEN $10::text IS NOT NULL AND status='active'
           THEN revision+1 ELSE revision END,
         updated=now()
       FROM (SELECT status AS prev_status FROM agent_sensors
             WHERE sensor_id=$1) prev
       WHERE s.sensor_id=$1 AND s.lease_id=$2
       RETURNING s.next_run_at, s.status, s.revision, prev.prev_status`,
      [
        row.sensor_id,
        r.run_id,
        r.started,
        r.outcome,
        failures,
        day,
        r.woke,
        row.revision,
        next == null ? null : new Date(next),
        pause ?? null,
      ],
    )
    .catch((err) => {
      logger.warn("could not record sensor run", {
        sensor_id: row.sensor_id,
        err: errorText(err),
      });
      return { rows: [] as Recorded[] };
    });
  await db
    .query(
      // Held wakes stay until a later wake includes them.
      `DELETE FROM agent_sensor_runs WHERE sensor_id=$1
         AND wake_state IS DISTINCT FROM 'deferred' AND run_id NOT IN
       (SELECT run_id FROM agent_sensor_runs WHERE sensor_id=$1
        ORDER BY started_at DESC LIMIT $2)`,
      [row.sensor_id, SENSOR_LIMITS.keepRuns],
    )
    .catch(() => undefined);
  // A watcher that fired or gave up no longer counts as active, but only
  // once this bay has recorded it as done (under this run's lease): if that
  // failed, it could run again, so it stays counted until it expires. A
  // delete that won the race releases it itself.
  if (
    r.finished &&
    row.spec.kind === "watch" &&
    recorded.length > 0 &&
    recorded[0].next_run_at == null
  )
    await releaseWatcher(row.approved_by, row.sensor_id);
  if (
    pause &&
    recorded[0]?.prev_status === "active" &&
    recorded[0]?.status === "paused"
  ) {
    logger.info("sensor paused", { sensor_id: row.sensor_id, pause });
    // A watcher cannot be resumed, so a paused one would only hold its place
    // in the account's budget until it expires (e.g. a ci watcher whose
    // agent has no GitHub connector).
    if (row.spec.kind === "watch")
      await releaseWatcher(row.approved_by, row.sensor_id);
    // The person it runs as should know, or a broken sensor goes unnoticed.
    await notifySensorPausedBestEffort({
      account_id: row.approved_by,
      project_id: row.project_id,
      sensor_id: row.sensor_id,
      revision: recorded[0].revision,
      title: row.spec.title,
      reason: pause,
    });
  }
}

/** The connectors a watcher uses that its agent does not have now. */
async function missingWatcherConnectors(
  row: { approved_by: string; agent_id: string; project_id: string },
  spec: SensorSpec,
): Promise<SensorConnector[]> {
  const missing: SensorConnector[] = [];
  for (const connector of sensorUses(spec)) {
    if (
      !(await sensorConnectors.hasCli({
        account_id: row.approved_by,
        agent_id: row.agent_id,
        source_project_id: row.project_id,
        connector,
      }))
    )
      missing.push(connector);
  }
  return missing;
}

/**
 * Watchers that fired more than a day ago (their wakes have long run), and
 * paused watchers more than a day past their give-up time: they can never
 * run again, and only clutter the agent's Sensors list. Never one with a
 * pending proposal: that replacement still awaits the person's review.
 */
export async function removeDoneWatchers(): Promise<void> {
  await agentStore().query(
    `DELETE FROM agent_sensors WHERE spec->>'kind'='watch'
       AND lease_id IS NULL AND pending_spec IS NULL
       AND ((next_run_at IS NULL AND last_run_at < now() - interval '1 day')
         OR (status='paused'
           AND (spec->>'expires_at')::timestamptz < now() - interval '1 day'))`,
  );
  // The budgets of accounts whose home is this bay.
  await pruneSensorEvents();
}

export function startSensorScheduler(pollMs: number = POLL_MS): () => void {
  if (process.env.COCALC_SENSORS_DISABLED === "1") return () => {};
  let stopped = false;
  let running = false;
  // Kicked during a tick: look again as soon as it ends.
  let again = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (ms: number) => {
    timer = setTimeout(tick, ms);
    timer.unref();
  };
  const tick = async () => {
    if (stopped) return;
    running = true;
    try {
      await removeDoneWatchers();
      const due = await claimDueSensors();
      const queue = [...due];
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          for (let row = queue.shift(); row; row = queue.shift()) {
            await runClaimedSensor(row).catch((err) =>
              logger.warn("sensor run failed", {
                sensor_id: row?.sensor_id,
                err: errorText(err),
              }),
            );
          }
        }),
      );
    } catch (err) {
      logger.warn("sensor scheduler tick failed", { err: errorText(err) });
    } finally {
      running = false;
      if (!stopped) {
        schedule(again ? 0 : pollMs);
        again = false;
      }
    }
  };
  setSensorSchedulerKick(() => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    clearTimeout(timer);
    schedule(0);
  });
  schedule(pollMs);
  return () => {
    stopped = true;
    setSensorSchedulerKick(undefined);
    clearTimeout(timer);
  };
}

/**
 * Wakes join the running turn (see sensorDelivery), but at most one per
 * sensor every GUIDANCE_INTERVAL, counted from when a wake actually joined a
 * turn, or while one may still be joining one: a claim counts however old it
 * is, since its steer attempt (a prompt request with no timeout) can still
 * inject it until it is consumed or released. A sensor that did, or still
 * may, sends this one as a turn of its own, after the running one, and wakes
 * after that are held and combined into it as before. A chatty sensor never
 * floods a turn; queued wakes do not count. (A claim whose attempt died makes
 * this sensor's wakes queued turns until the sensor is approved again: never
 * lost, and never a second injection.) Approving it again supersedes its
 * claims, but one claimed under the old approval still counts for
 * SENSOR_WAKE_CLAIM_WINDOW_MINUTES: its attempt starts no injection after
 * the claim's lease (SENSOR_WAKE_CLAIM_LEASE_MS) ends.
 */
export const GUIDANCE_INTERVAL_MINUTES = 10;

async function wakeDelivery(
  row: ClaimedSensor,
  run_id: string,
  spec: Parameters<typeof sensorDelivery>[0],
): Promise<"guidance" | "queued"> {
  if (sensorDelivery(spec) !== "guidance") return "queued";
  // A claim counts however old it is, until consumed or released: its
  // attempt can inject it until then. One an approval since superseded
  // counts until its lease, and so any attempt to inject it, has ended.
  const { rows } = await agentStore().query(
    `SELECT 1 FROM agent_sensor_runs
     WHERE sensor_id=$1 AND run_id<>$4
       AND (wake_guided_at > now() - make_interval(mins => $5)
         OR (wake_state='claimed' AND ${CURRENT_APPROVAL.replace(
           "sensor_id=$1 AND ",
           "",
         )})
         OR (wake_state='superseded'
           AND wake_claimed_at > now() - make_interval(mins => $6)))
     LIMIT 1`,
    [
      row.sensor_id,
      row.script_hash,
      row.approved_at_text,
      run_id,
      GUIDANCE_INTERVAL_MINUTES,
      SENSOR_WAKE_CLAIM_WINDOW_MINUTES,
    ],
  );
  return rows.length ? "queued" : "guidance";
}
