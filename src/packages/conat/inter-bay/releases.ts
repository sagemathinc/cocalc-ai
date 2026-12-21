/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */
import type { Client } from "@cocalc/conat/core/client";
import type { ReleasesApi } from "@cocalc/conat/hub/api/releases";
import {
  createServiceClient,
  createServiceHandler,
} from "@cocalc/conat/service/typed";
import type { Options } from "@cocalc/conat/service/service";

// As release approvals: requests carry the authenticated actor and its bound
// session, and the seed authorizes every call itself.
export type InterBayReleasesApi = {
  [K in keyof ReleasesApi]: (
    opts: NonNullable<Parameters<ReleasesApi[K]>[0]> & {
      account_id: string;
      session_hash?: string | null;
    },
  ) => ReturnType<ReleasesApi[K]>;
};

function subject(bayId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(bayId)) throw Error("Invalid bay id");
  return `bay.${bayId}.rpc.releases.v1`;
}

export function createInterBayReleasesClient(
  client: Client,
  bayId: string,
): InterBayReleasesApi {
  return createServiceClient<InterBayReleasesApi>({
    client,
    subject: subject(bayId),
    service: "inter-bay-releases",
    timeout: 15000,
  });
}

export function createInterBayReleasesHandler({
  bayId,
  impl,
  ...options
}: {
  bayId: string;
  impl: InterBayReleasesApi;
} & Omit<Options, "handler" | "service" | "subject">) {
  return createServiceHandler<InterBayReleasesApi>({
    ...options,
    impl,
    subject: subject(bayId),
    service: "inter-bay-releases",
  });
}
