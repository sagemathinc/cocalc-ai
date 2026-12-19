/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Account facts answered by the account's home bay for code running on other
// bays (e.g., the owning bay of a routed project call).

import type { Client } from "@cocalc/conat/core/client";
import type { Options } from "@cocalc/conat/service/service";
import {
  createServiceClient,
  createServiceHandler,
} from "@cocalc/conat/service/typed";

export interface InterBayAccountFactsApi {
  isAdmin(opts: { account_id: string }): Promise<boolean>;
  /** The account's product-access trust result, as computed on its home bay. */
  productAccessTrust(opts: { account_id: string }): Promise<any>;
  /** Sagebrush's admin page (server/sagebrush/admin-grant.ts): a grant minted
   * from the approving session's live state, or null. */
  sagebrushAdminMint(opts: {
    account_id: string;
    approval_id: string;
  }): Promise<any>;
  /** Sagebrush's admin check, read live on the home bay. */
  sagebrushAdminAnswer(opts: {
    account_id: string;
    grant: string | null;
  }): Promise<any>;
  /** Whether this bay's accounts row says the account is deleted, and the
   * home bay that row names (null: no row here). Answered by any bay, not
   * only the home bay: after a deletion the directory entry is gone, so a
   * bay holding compute resources of an account homed elsewhere asks the
   * bay it last knew as home and follows home_bay_id after a rehome.
   * Inter-bay fabric only (bay.<id>.rpc.account-facts.v1, reachable only by
   * bays): never exposed to browsers, projects or the hub API, since it
   * answers about any account id. A caller believes deleted=true only from
   * the bay whose row names itself as the home (cloud-home/account-sweep). */
  accountDeletionState(opts: { account_id: string }): Promise<{
    deleted: boolean;
    home_bay_id: string | null;
    /** when the account was deleted (ISO), if known (an older bay omits it) */
    deleted_at?: string | null;
  }>;
}

const SERVICE = "inter-bay-account-facts";

export function accountFactsSubject(bay_id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(bay_id)) throw new Error("invalid bay_id");
  return `bay.${bay_id}.rpc.account-facts.v1`;
}

export function createInterBayAccountFactsClient({
  client,
  bay_id,
}: {
  client: Client;
  bay_id: string;
}): InterBayAccountFactsApi {
  return createServiceClient<InterBayAccountFactsApi>({
    service: SERVICE,
    subject: accountFactsSubject(bay_id),
    client,
    timeout: 15_000,
  });
}

export function createInterBayAccountFactsHandler({
  bay_id,
  impl,
  ...options
}: {
  bay_id: string;
  impl: InterBayAccountFactsApi;
} & Omit<Options, "handler" | "service" | "subject">) {
  return createServiceHandler<InterBayAccountFactsApi>({
    ...options,
    service: SERVICE,
    subject: accountFactsSubject(bay_id),
    impl,
  });
}
