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
import getLogger from "@cocalc/backend/logger";
import {
  deriveBrowserCookieDomain,
  normalizeHostname,
} from "@cocalc/server/bay-public-origin";
import {
  sagebrushOriginsParent,
  sagebrushOriginsSiteConflict,
  sagebrushProjectOrigin,
} from "@cocalc/util/sagebrush-project-origin";

export const SAGEBRUSH_OFF = "SAGEBRUSH_OFF";

const logger = getLogger("server:sagebrush:project-origins");

// The parent domain, or undefined when Sagebrush is off.  A parent that would
// put project content inside the site's cookie scope (see
// sagebrushOriginsSiteConflict) counts as off, and is logged.
export async function getSagebrushOriginsParent(): Promise<string | undefined> {
  const settings = await getServerSettings();
  const parent = sagebrushOriginsParent(settings.sagebrush_origins);
  if (parent == null) return undefined;
  const site_host = normalizeHostname(settings.dns);
  const conflict = sagebrushOriginsSiteConflict({
    parent,
    site_host,
    cookie_domain: deriveBrowserCookieDomain(site_host),
  });
  if (conflict != null) {
    logger.error(`sagebrush_origins refused, Sagebrush is off: ${conflict}`);
    return undefined;
  }
  return parent;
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
