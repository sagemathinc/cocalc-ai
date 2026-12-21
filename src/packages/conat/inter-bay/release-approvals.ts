/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */
import type { Client } from "@cocalc/conat/core/client";
import type { ReleaseApprovalsApi } from "@cocalc/conat/hub/api/release-approvals";
import {
  createServiceClient,
  createServiceHandler,
} from "@cocalc/conat/service/typed";
import type { Options } from "@cocalc/conat/service/service";

// Internal requests carry the authenticated actor and its bound session,
// never a caller-supplied authorization decision. The seed verifies admin
// status and fresh auth on the actor's home bay itself.
export type InterBayReleaseApprovalsApi = {
  [K in keyof ReleaseApprovalsApi]: (
    opts: NonNullable<Parameters<ReleaseApprovalsApi[K]>[0]> & {
      account_id: string;
      session_hash?: string | null;
    },
  ) => ReturnType<ReleaseApprovalsApi[K]>;
};

function subject(bayId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(bayId)) throw Error("Invalid bay id");
  return `bay.${bayId}.rpc.release-approvals.v1`;
}

export function createInterBayReleaseApprovalsClient(
  client: Client,
  bayId: string,
): InterBayReleaseApprovalsApi {
  return createServiceClient<InterBayReleaseApprovalsApi>({
    client,
    subject: subject(bayId),
    service: "inter-bay-release-approvals",
    timeout: 15000,
  });
}

export function createInterBayReleaseApprovalsHandler({
  bayId,
  impl,
  ...options
}: {
  bayId: string;
  impl: InterBayReleaseApprovalsApi;
} & Omit<Options, "handler" | "service" | "subject">) {
  return createServiceHandler<InterBayReleaseApprovalsApi>({
    ...options,
    impl,
    subject: subject(bayId),
    service: "inter-bay-release-approvals",
  });
}
