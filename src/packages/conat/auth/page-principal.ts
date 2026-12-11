/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A Sagebrush page (plan v3.24 H) as a conat principal on its project's host
// (project-host/conat-auth.ts): a browser tab holding a page token for one
// project.  Tagged by auth_actor "page" and carrying none of the account,
// project, hub or host ids, so code that keys authority on those finds
// nothing; the host's isAllowed handles it first and allows exactly one thing:
// publishing to that project's file facade, files.project-<id> (each call is a
// fast-rpc, so it needs no inbox and subscribes to nothing).

export interface PagePrincipal {
  auth_actor: "page";
  /** The account the page acts for. */
  page_account_id: string;
  /** The one project whose files it may use. */
  page_project_id: string;
  /** The project's placement on this host when the token was issued. */
  page_placement_revision: number;
  page_write: boolean;
  /** Its page token's expiry: the socket is closed then. */
  auth_lease_exp_s: number;
  auth_iat_s: number;
  account_id?: never;
  project_id?: never;
  hub_id?: never;
  host_id?: never;
  error?: never;
  auth_api_key?: never;
  auth_api_key_reply_prefix?: never;
  auth_session_hash?: never;
}

export function isPagePrincipal(user: unknown): user is PagePrincipal {
  return (
    user != null &&
    typeof user === "object" &&
    (user as { auth_actor?: unknown }).auth_actor === "page"
  );
}

export function pageFilesSubject(project_id: string): string {
  return `files.project-${project_id}`;
}

// Whether a page may do this on its socket ("" is the server's periodic
// recheck of the socket itself, allowed while the page is).
export function pagePrincipalAllows(
  user: PagePrincipal,
  subject: string,
  type: "pub" | "sub",
): boolean {
  if (subject === "") return true;
  return type === "pub" && subject === pageFilesSubject(user.page_project_id);
}
