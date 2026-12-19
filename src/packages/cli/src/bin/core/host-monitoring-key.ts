/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

/*
`cocalc --api-key-file F host list --admin-view --json` with a host monitoring
key: one HTTP call (no session, no Conat connection), exactly
[{admin_view: true}], and the reply checked row by row. Anything else fails.
*/

import {
  chmodSync,
  closeSync,
  fchmodSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { callHubWithApiKey } from "./api-key-hub";

export interface MonitoringHostRow {
  id: string;
  name: string;
  status: string;
  funding_mode: string | null;
  bay_id: string | null;
}

const FIELDS = ["bay_id", "funding_mode", "id", "name", "status"];

function malformed(): Error {
  return Object.assign(new Error("malformed host inventory"), {
    code: "host_inventory_malformed",
  });
}

/** The reply must be an array of rows with exactly the five fields, of the
 * right types; anything else (including a non-array) fails, never []. */
export function checkMonitoringHostRows(value: unknown): MonitoringHostRow[] {
  if (!Array.isArray(value)) throw malformed();
  return value.map((row) => {
    if (row == null || typeof row !== "object" || Array.isArray(row)) {
      throw malformed();
    }
    const keys = Object.keys(row).sort();
    if (keys.join(",") !== FIELDS.join(",")) throw malformed();
    const r = row as Record<string, unknown>;
    const optional = (v: unknown) => v === null || typeof v === "string";
    if (
      typeof r.id !== "string" ||
      typeof r.name !== "string" ||
      typeof r.status !== "string" ||
      !optional(r.funding_mode) ||
      !optional(r.bay_id)
    ) {
      throw malformed();
    }
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      funding_mode: r.funding_mode as string | null,
      bay_id: r.bay_id as string | null,
    };
  });
}

/** The options `host list` accepts with a monitoring key: --admin-view
 * (required) and the output flags; any other is refused. */
export function assertMonitoringListOptions(opts: Record<string, unknown>) {
  if (!opts.adminView) {
    throw Object.assign(
      new Error("with an API key, host list needs --admin-view"),
      { code: "usage" },
    );
  }
  for (const flag of ["includeDeleted", "catalog", "routeHealth"]) {
    if (opts[flag]) {
      throw Object.assign(
        new Error(
          `--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} isn't available with an API key`,
        ),
        { code: "usage" },
      );
    }
  }
}

export async function listHostsWithMonitoringKey({
  apiBaseUrl,
  apiKey,
  timeoutMs,
}: {
  apiBaseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}): Promise<Array<MonitoringHostRow & { host_id: string }>> {
  const value = await callHubWithApiKey<unknown>({
    apiBaseUrl,
    apiKey,
    name: "hosts.listHosts",
    args: [{ admin_view: true }],
    timeoutMs: timeoutMs ?? 60_000,
  });
  // (id is also given as host_id, the name `host list` uses)
  return checkMonitoringHostRows(value).map((row) => ({
    host_id: row.id,
    ...row,
  }));
}

/** A file only its owner can read, created now (0600, never through a
 * symlink, never over an existing file) and written later; remove() deletes
 * it only if this run created it. */
export function reservePrivateFile(path: string): {
  write: (content: string) => void;
  remove: () => void;
} {
  const fd = openSync(path, "wx", 0o600);
  fchmodSync(fd, 0o600);
  let open = true;
  const close = () => {
    if (open) {
      open = false;
      closeSync(fd);
    }
  };
  return {
    write: (content: string) => {
      try {
        // (the whole buffer, or an error)
        writeFileSync(fd, content);
      } finally {
        close();
      }
    },
    remove: () => {
      close();
      try {
        unlinkSync(path);
      } catch {
        // (already gone)
      }
    },
  };
}

/** Write a file only its owner can read (created 0600, never through a
 * symlink, never over an existing file). */
export function writePrivateFile(path: string, content: string): void {
  reservePrivateFile(path).write(content);
  chmodSync(path, 0o600);
}
