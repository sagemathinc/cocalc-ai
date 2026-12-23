/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// For an operator, before anything deletes volumes: does R2 really answer in the form
// that volume-list.ts requires? Lists one existing prefix, in small pages, with the
// site's R2 settings, and prints only the form of the answers: no names, keys, tokens
// or credentials. It changes nothing. On a hub, in its environment:
//
//   node dist/compute/cloud-home/check-volume-list.js <bucket> <prefix> [page size]
//
// The prefix needs more objects than one page (3) and should have few: each page is
// a request.

import { getServerSettings } from "@cocalc/database/settings/server-settings";
import {
  listVolumeObjects,
  UnusableListError,
  type XmlElement,
} from "./volume-list";

/** How often each part is there, and how often it is empty. */
type Parts = Record<string, { present: number; empty: number }>;

function count(parts: Parts, elements: XmlElement[]) {
  for (const { name, text, children } of elements) {
    // (a name that isn't one of S3's could be anything)
    const known = /^[A-Za-z]{1,40}$/.test(name) ? name : "(another name)";
    const part = (parts[known] ??= { present: 0, empty: 0 });
    part.present += 1;
    if (!text && !children.length) part.empty += 1;
  }
}

export interface ListForm {
  ok: boolean;
  /** why not */
  problem?: string;
  pages: { root: string; parts: Parts; object_parts: Parts }[];
  objects?: number;
}

/** The form of a list, without anything of what is in it. */
export async function describeVolumeList(
  opts: Omit<Parameters<typeof listVolumeObjects>[0], "inspect">,
): Promise<ListForm> {
  const pages: ListForm["pages"] = [];
  const inspect = (root: XmlElement) => {
    const page: ListForm["pages"][0] = {
      root: root.name === "ListBucketResult" ? root.name : "(another name)",
      parts: {},
      object_parts: {},
    };
    count(page.parts, root.children);
    for (const { name, children } of root.children) {
      if (name === "Contents") count(page.object_parts, children);
    }
    pages.push(page);
  };
  try {
    const objects = await listVolumeObjects({ ...opts, inspect });
    if (pages.length < 2) {
      return { ok: false, problem: "it has only one page", pages };
    }
    return { ok: true, pages, objects: objects.length };
  } catch (err) {
    // (another error could name the bucket, or quote the answer)
    const problem =
      err instanceof UnusableListError ? err.message : "the request failed";
    return { ok: false, problem, pages };
  }
}

async function main() {
  const [bucket, prefix, pageSize = "3"] = process.argv.slice(2);
  if (!bucket || !prefix || !/^[1-9]\d{0,2}$/.test(pageSize)) {
    throw new Error("usage: check-volume-list <bucket> <prefix> [page size]");
  }
  const settings = (await getServerSettings()) as Record<string, unknown>;
  const setting = (name: string) => `${settings[name] ?? ""}`.trim();
  const form = await describeVolumeList({
    auth: {
      endpoint: `https://${setting("r2_account_id")}.r2.cloudflarestorage.com`,
      accessKey: setting("r2_access_key_id"),
      secretKey: setting("r2_secret_access_key"),
      bucket,
    },
    prefix,
    pageSize: Number(pageSize),
  });
  console.log(JSON.stringify(form, null, 2));
  process.exit(form.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      `${err?.message}`.startsWith("usage:")
        ? err.message
        : "could not read the site settings",
    );
    process.exit(2);
  });
}
