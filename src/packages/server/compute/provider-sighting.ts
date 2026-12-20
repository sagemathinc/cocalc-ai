/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Keeping a provider's sighting of a volume when the volume's own record of
// it can't be written (or its write no longer applies, e.g. its lease was
// lost): carried by the volume's one sighting carrier, a work row that
// records it first when it runs, and that a settlement waits for in any
// state. Any future retention or pruning of compute_resource_work must keep
// rows carrying provider_seen_unrecorded.

import getLogger from "@cocalc/backend/logger";
import adminAlert from "@cocalc/server/messages/admin-alert";
import { upsertProviderSightingWork } from "./db";
import { PROVIDER_SEEN_UNRECORDED_KEY } from "./retryable-error";
import { recordComputeVolumeProviderSeen } from "./volume-db";

const logger = getLogger("server:compute:provider-sighting");

export type VolumeSighting = {
  state: string;
  id?: string;
  name?: string;
  at: string;
};

/** Records the sighting on the volume, or else (or with recordFirst false:
 * its record already failed) carries it by the volume's sighting carrier.
 * Never throws; alerts an operator if nothing durable could be written. */
export async function keepVolumeSighting(
  volumeId: string,
  sighting: VolumeSighting,
  { recordFirst = true }: { recordFirst?: boolean } = {},
): Promise<void> {
  if (recordFirst) {
    try {
      if (await recordComputeVolumeProviderSeen(volumeId, sighting)) return;
    } catch (err) {
      logger.warn("couldn't record a provider sighting; carried", {
        volume_id: volumeId,
        err: `${err}`,
      });
    }
  }
  await carryVolumeSighting(volumeId, sighting);
}

/** The volume's one sighting carrier, written with this sighting. */
export async function carryVolumeSighting(
  volumeId: string,
  sighting: VolumeSighting,
): Promise<void> {
  let written = false;
  let failure: unknown;
  try {
    written = await upsertProviderSightingWork(volumeId, {
      [PROVIDER_SEEN_UNRECORDED_KEY]: sighting,
    });
  } catch (err) {
    failure = err;
  }
  if (!written) {
    void adminAlert({
      subject: `A provider's sighting of compute volume ${volumeId} couldn't be kept`,
      body: `The provider reported the disk of volume ${volumeId}, but neither recording that nor writing the work that carries it worked${failure ? `: ${failure}` : ""}. Don't settle this volume as never created; check the database.`,
      dedupMinutes: 60,
    });
  }
}
