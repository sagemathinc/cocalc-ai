/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { conat } from "@cocalc/backend/conat";
import getLogger from "@cocalc/backend/logger";
import type { Client } from "@cocalc/conat/core/client";
import type { LroScopeType } from "@cocalc/conat/hub/api/lro";
import { getExplicitProjectRoutedClient } from "@cocalc/server/conat/route-client";

const log = getLogger("server:lro:route");

// How long to wait for a project's route. A lookup is a database query or
// two, so this only matters when the database is stuck. Messages for the same
// project share one lookup, so if it never ends, each of them waits this long.
export const PROJECT_ROUTE_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * The client to use for ALL steps of opening and writing an LRO stream.
 *
 * The hub's default client picks the route of a project anew for every
 * message, and uses the bay itself until the route is cached. If the route
 * arrives in the middle of a stream's handshake, one half goes to the bay and
 * the other half to the project host, and nobody answers. So for a project,
 * wait for its route and return the client of its host.
 *
 * Without a route (no host, host off, project on another bay, or the lookup
 * failed or took too long) this is the default client, which still chooses a
 * route per message. This never rejects because of the lookup.
 */
export async function getLroClient({
  scope_type,
  scope_id,
}: {
  scope_type: LroScopeType;
  scope_id: string;
}): Promise<Client> {
  if (scope_type !== "project") {
    return conat();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      getExplicitProjectRoutedClient({ project_id: scope_id }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timeout looking up project route")),
          PROJECT_ROUTE_LOOKUP_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    log.debug("no project route; using the default client", {
      project_id: scope_id,
      err: `${err}`,
    });
    return conat();
  } finally {
    clearTimeout(timer);
  }
}
