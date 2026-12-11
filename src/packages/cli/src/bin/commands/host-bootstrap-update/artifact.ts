/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// G0: before any write, every bootstrap.py sha the run can write must be
// downloadable from the public software store with exactly that content. A
// host that is pointed at a sha the store does not have fetches a 404.

import { createHash } from "node:crypto";

import { errorMessage } from "./errors";
import { isFullSha } from "./gates";

// Fixed and compiled in: the origin is not caller-controlled. Sites that serve
// bootstrap artifacts from another store are not supported by this command.
export const SOFTWARE_STORE_ORIGIN = "https://software.cocalc.ai";
const MAX_SAME_ORIGIN_REDIRECTS = 3;

export function bootstrapArtifactUrl(sha: string): string {
  return `${SOFTWARE_STORE_ORIGIN}/software/bootstrap/${sha}/bootstrap.py`;
}

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type FetchLike = (
  url: string,
  init: { redirect: "manual" },
) => Promise<FetchResponseLike>;

export interface ArtifactCheck {
  sha: string;
  ok: boolean;
  url: string;
  final_url?: string;
  status?: number;
  redirects: string[];
  body_sha256?: string;
  reason?: string;
  // the verified body, kept in memory only for the helper-sha computation
  body?: Buffer;
}

export async function verifyBootstrapArtifact(
  sha: string,
  fetchImpl: FetchLike,
): Promise<ArtifactCheck> {
  const url = bootstrapArtifactUrl(sha);
  const result: ArtifactCheck = { sha, ok: false, url, redirects: [] };
  if (!isFullSha(sha)) {
    result.reason = "not a full 64-hex sha";
    return result;
  }
  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      const response = await fetchImpl(current, { redirect: "manual" });
      result.status = response.status;
      result.final_url = current;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          result.reason = `redirect ${response.status} without a location`;
          return result;
        }
        const next = new URL(location, current);
        result.redirects.push(next.toString());
        if (next.origin !== SOFTWARE_STORE_ORIGIN) {
          result.reason = `redirect to another origin (${next.origin}) refused`;
          return result;
        }
        if (hop >= MAX_SAME_ORIGIN_REDIRECTS) {
          result.reason = "too many redirects";
          return result;
        }
        current = next.toString();
        continue;
      }
      if (response.status !== 200) {
        result.reason = `HTTP ${response.status}`;
        return result;
      }
      const body = Buffer.from(await response.arrayBuffer());
      result.body_sha256 = createHash("sha256").update(body).digest("hex");
      if (result.body_sha256 !== sha) {
        result.reason = "downloaded content does not match the sha";
        return result;
      }
      result.ok = true;
      result.body = body;
      return result;
    }
  } catch (error) {
    result.reason = `fetch failed: ${errorMessage(error)}`;
    return result;
  }
}

// The recorded form: never the body.
export function artifactRecord(check: ArtifactCheck) {
  const { body: _body, ...rest } = check;
  return rest;
}
