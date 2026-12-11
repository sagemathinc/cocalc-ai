/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Sagebrush inside a cocalc.ai project (plan v3.24, 2.1).

Each project gets its own Sagebrush origin, https://p-<k>.<parent>, where
<k> = base32(sha256(project_id))[:26] and <parent> is the site setting
`sagebrush_origins` (sagebrushusercontent.com on PROD, sagebrushusercontent.dev
on DEV and staging: a root no Sagebrush UI session shares). An empty setting
turns the whole entry off: the kill switch.

Used by the hub (mint, exchange and renew check the Origin against this) and
by the frontend (it opens the tab), so no node:crypto.
*/

import { sha256Utf8 } from "./sha256-utf8";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const LABEL_LENGTH = 26;

// A DNS name of at least two labels, lowercase, no scheme, port or path.
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// The parent domain from the setting, or undefined when Sagebrush is off (the
// setting is empty) or the value isn't a plain hostname.
export function sagebrushOriginsParent(
  setting: string | undefined | null,
): string | undefined {
  const value = `${setting ?? ""}`.trim().toLowerCase();
  if (!value || !HOSTNAME.test(value)) return undefined;
  return value;
}

function sameOrUnder(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

// Why a parent domain can't hold per-project origins on this site, or
// undefined if it can.  Project content there must never receive the site's
// cookies: so not the site's host, not a parent or a child of it, and not
// under the domain the site sets its cookies on.  This does not compute
// registrable domains (no public suffix list): a parent that only shares the
// site's registrable domain (uc.example.org for app.example.org) passes, but
// is same-site, so SameSite=Lax cookies of that registrable domain would
// reach it.  Use a domain of its own, as PROD and DEV do
// (sagebrushusercontent.com / .dev).
export function sagebrushOriginsSiteConflict({
  parent,
  site_host,
  cookie_domain,
}: {
  parent: string;
  site_host?: string;
  cookie_domain?: string;
}): string | undefined {
  const site = `${site_host ?? ""}`.trim().toLowerCase();
  const cookies = `${cookie_domain ?? ""}`.trim().toLowerCase();
  if (site && (sameOrUnder(parent, site) || sameOrUnder(site, parent))) {
    return `${parent} is the site's host or a parent or child of it (${site})`;
  }
  if (cookies && sameOrUnder(parent, cookies)) {
    return `${parent} is under the site's cookie domain (${cookies})`;
  }
  return undefined;
}

export function isValidSagebrushOriginsSetting(value: string): boolean {
  const trimmed = `${value ?? ""}`.trim();
  return !trimmed || sagebrushOriginsParent(trimmed) != null;
}

function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) {
    out += BASE32[(buffer << (5 - bits)) & 31];
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes;
}

// The DNS label for a project: "p-" plus 26 base32 characters (130 bits).
// The project id is lowercased first, so every caller (hub, frontend) derives
// the same origin whatever the case of the id it holds.
export function sagebrushProjectLabel(project_id: string): string {
  // No maxBytes, so this is always defined.
  const { sha256 } = sha256Utf8(`${project_id}`.trim().toLowerCase())!;
  return `p-${base32(hexToBytes(sha256)).slice(0, LABEL_LENGTH)}`;
}

// The project's Sagebrush origin, or undefined when Sagebrush is off.
export function sagebrushProjectOrigin(
  project_id: string,
  setting: string | undefined | null,
): string | undefined {
  const parent = sagebrushOriginsParent(setting);
  if (parent == null) return undefined;
  return `https://${sagebrushProjectLabel(project_id)}.${parent}`;
}
