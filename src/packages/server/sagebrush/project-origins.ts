/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The Sagebrush-in-project allowlist and kill switch (plan v3.24, 2.1 and 2.5).

`sagebrush_origins` holds the parent domain of the per-project origins. Mint,
exchange and renew call assertSagebrushInProjectsEnabled first, so blanking
the setting refuses all three, and open tabs stop syncing when their 15-minute
page token can't be renewed.
*/

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  sagebrushOriginsParent,
  sagebrushProjectOrigin,
} from "@cocalc/util/sagebrush-project-origin";

export const SAGEBRUSH_OFF = "SAGEBRUSH_OFF";

export async function getSagebrushOriginsParent(): Promise<string | undefined> {
  const settings = await getServerSettings();
  return sagebrushOriginsParent(settings.sagebrush_origins);
}

// The parent domain, or an error with code SAGEBRUSH_OFF when the kill switch
// is on.
export async function assertSagebrushInProjectsEnabled(): Promise<string> {
  const parent = await getSagebrushOriginsParent();
  if (parent == null) {
    throw Object.assign(new Error("Sagebrush is turned off on this site"), {
      code: SAGEBRUSH_OFF,
    });
  }
  return parent;
}

// The origin a request for this project must come from (exchange and renew
// compare the Origin header with it exactly).
export async function expectedSagebrushOrigin(
  project_id: string,
): Promise<string> {
  const parent = await assertSagebrushInProjectsEnabled();
  return sagebrushProjectOrigin(project_id, parent)!;
}
