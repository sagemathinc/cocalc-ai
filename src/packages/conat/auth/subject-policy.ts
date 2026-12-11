import { inboxPrefix } from "@cocalc/conat/names";
import {
  isComputerPrincipal,
  type ComputerPrincipal,
} from "@cocalc/conat/computers/principal";
import {
  isPagePrincipal,
  type PagePrincipal,
} from "@cocalc/conat/auth/page-principal";
import { isValidUUID } from "@cocalc/util/misc";
import { isAcpSubject } from "../ai/acp/subjects";

export type CoCalcUser =
  | ComputerPrincipal
  | PagePrincipal
  | {
      account_id: string;
      project_id?: string;
      hub_id?: string;
      host_id?: string;
      error?: string;
      auth_iat_s?: number;
      auth_session_hash?: string;
      auth_actor?: "account" | "agent";
      auth_agent_id?: string;
      auth_agent_run_id?: string;
      auth_external_installation_id?: string;
      auth_scopes?: string[];
      auth_project_id?: string;
      auth_token_fingerprint?: string;
      auth_exp_s?: number;
      auth_lease_exp_s?: number;
      auth_api_key_reply_prefix?: string;
      auth_method?: "api_key";
      auth_api_key?: import("./project-host-token").ProjectHostApiKeyBinding;
    }
  | {
      account_id?: string;
      project_id?: string;
      hub_id: string;
      cluster_id?: string;
      bay_id?: string;
      bay_credential_id?: string;
      host_id?: string;
      error?: string;
      auth_iat_s?: number;
      auth_session_hash?: string;
      /** The federated token broker (hub_id "federated-broker"). */
      federated_broker_signer_id?: string;
      auth_lease_exp_s?: number;
    }
  | {
      account_id?: string;
      project_id: string;
      hub_id?: string;
      host_id?: string;
      error?: string;
      auth_iat_s?: number;
      auth_session_hash?: string;
    }
  | {
      account_id?: string;
      project_id?: string;
      hub_id?: string;
      host_id: string;
      error?: string;
      auth_iat_s?: number;
      auth_session_hash?: string;
    }
  | {
      account_id?: string;
      project_id?: string;
      hub_id?: string;
      host_id?: string;
      error: string;
      auth_iat_s?: number;
      auth_session_hash?: string;
    };

export type CoCalcUserType = "account" | "project" | "hub" | "host";

export function getCoCalcUserType(user: CoCalcUser): CoCalcUserType {
  // A computer is none of these; callers must handle it before asking.
  if (isComputerPrincipal(user)) {
    throw Error("a computer principal has no CoCalc user type");
  }
  if (isPagePrincipal(user)) {
    throw Error("a page principal has no CoCalc user type");
  }
  const { account_id, project_id, hub_id, host_id } = user;
  if (account_id) {
    if (project_id || hub_id || host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return "account";
  }
  if (project_id) {
    if (hub_id || host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return "project";
  }
  if (hub_id) {
    if (host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return "hub";
  }
  if (host_id) {
    return "host";
  }
  throw Error(
    "account_id or project_id or hub_id or host_id must be specified in user",
  );
}

export function getCoCalcUserId(user: CoCalcUser): string {
  if (isComputerPrincipal(user)) {
    throw Error("a computer principal has no CoCalc user id");
  }
  if (isPagePrincipal(user)) {
    throw Error("a page principal has no CoCalc user id");
  }
  const { account_id, project_id, hub_id, host_id } = user;
  if (account_id) {
    if (project_id || hub_id || host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return account_id;
  }
  if (project_id) {
    if (hub_id || host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return project_id;
  }
  if (hub_id) {
    if (host_id) {
      throw Error(
        "exactly one of account_id or project_id or hub_id or host_id must be specified",
      );
    }
    return hub_id;
  }
  if (host_id) {
    return host_id;
  }
  throw Error(
    "account_id or project_id or hub_id or host_id must be specified in user",
  );
}

export function checkCommonPermissions({
  user,
  userType,
  userId,
  subject,
  type,
}: {
  user: CoCalcUser;
  userType: "account" | "project" | "host";
  userId: string;
  subject: string;
  type: "sub" | "pub";
}): null | boolean {
  // Any authenticated identity can publish requests to its own hub API subject.
  if (subject.startsWith(`hub.${userType}.${userId}.`)) {
    return type === "pub";
  }

  // Request-reply: allow publish to inbox subjects.
  if (type === "pub" && subject.startsWith("_INBOX.")) {
    return true;
  }

  // Only allow subscribing to this identity's inbox.
  if (
    type === "sub" &&
    subject.startsWith("_INBOX.") &&
    "auth_method" in user &&
    user.auth_method === "api_key" &&
    !user.auth_api_key_reply_prefix
  ) {
    return false;
  }
  const replyPrefix = inboxPrefix(user);
  if (
    type === "sub" &&
    (subject === replyPrefix || subject.startsWith(`${replyPrefix}.`))
  ) {
    return true;
  }
  if (type === "sub" && subject.startsWith("_INBOX.")) {
    return false;
  }

  // Public info broadcasts are readable by signed-in users.
  if (type === "sub" && subject.startsWith("public.")) {
    return true;
  }

  return null;
}

export function extractProjectSubject(subject: string): string {
  const parts = subject.split(".");
  if (parts[0] === "project") {
    const project_id = parts[1];
    if (isValidUUID(project_id)) {
      return project_id;
    }
    return "";
  }
  if (parts[0] === "file-server") {
    const project_id = parts[1];
    if (isValidUUID(project_id)) {
      return project_id;
    }
    return "";
  }
  if (parts[0] === "hub" && parts[1] === "project") {
    const project_id = parts[2];
    if (isValidUUID(project_id)) {
      return project_id;
    }
    return "";
  }
  const maybe = parts[1];
  if (maybe?.startsWith("project-")) {
    const project_id = maybe.slice("project-".length);
    if (isValidUUID(project_id)) {
      return project_id;
    }
  }
  return "";
}

export function extractViewerFileSubject(
  subject: string,
): { project_id: string; account_id: string } | undefined {
  const parts = subject.split(".");
  if (parts.length !== 3 || parts[0] !== "fs-viewer") {
    return;
  }
  const project_id = parts[1]?.startsWith("project-")
    ? parts[1].slice("project-".length)
    : "";
  const account_id = parts[2]?.startsWith("account-")
    ? parts[2].slice("account-".length)
    : "";
  if (!isValidUUID(project_id) || !isValidUUID(account_id)) {
    return;
  }
  return { project_id, account_id };
}

export function extractShareFileSubject(
  subject: string,
): { project_id: string; share_id: string; account_id: string } | undefined {
  const parts = subject.split(".");
  if (parts.length !== 4 || parts[0] !== "fs-share") {
    return;
  }
  const project_id = parts[1]?.startsWith("project-")
    ? parts[1].slice("project-".length)
    : "";
  const share_id = parts[2]?.startsWith("share-")
    ? parts[2].slice("share-".length)
    : "";
  const account_id = parts[3]?.startsWith("account-")
    ? parts[3].slice("account-".length)
    : "";
  if (
    !isValidUUID(project_id) ||
    !isValidUUID(share_id) ||
    !isValidUUID(account_id)
  ) {
    return;
  }
  return { project_id, share_id, account_id };
}

export function extractHostSubject(subject: string): string {
  const parts = subject.split(".");
  if (parts[1] === "host") {
    const host_id = parts[2];
    if (isValidUUID(host_id)) {
      return host_id;
    }
  }
  const maybe = parts[1];
  if (maybe?.startsWith("host-")) {
    const host_id = maybe.slice("host-".length, "host-".length + 36);
    if (isValidUUID(host_id)) {
      return host_id;
    }
  }
  return "";
}

export function isProjectAllowed({
  project_id,
  subject,
}: {
  project_id: string;
  subject: string;
}): boolean {
  // ACP requests carry an account identity and are authorized as that account.
  // A project-secret identity must never be able to manufacture an account-bound
  // ACP subject merely because the project segment matches itself.
  if (isAcpSubject(subject)) {
    return false;
  }
  if (subject.startsWith(`project.${project_id}.`)) {
    return true;
  }
  return subject.split(".")[1] === `project-${project_id}`;
}

export function isFileServerManagementSubject(subject: string): boolean {
  return subject === "file-server" || subject.startsWith("file-server.");
}

// The persist fence service (conat/persist/fence.ts) lets its caller stop
// a project's persistent streams: only the host's system account may use it.
export function isPersistControlSubject(subject: string): boolean {
  return (
    subject === "persist-control" || subject.startsWith("persist-control.")
  );
}

export function isHostAllowed({
  host_id,
  subject,
}: {
  host_id: string;
  subject: string;
}): boolean {
  if (subject.startsWith(`host.${host_id}.`)) {
    return true;
  }
  return subject.split(".")[1] === `host-${host_id}`;
}

export function isAccountAllowed({
  account_id,
  subject,
}: {
  account_id: string;
  subject: string;
}): boolean {
  if (subject.startsWith(`account.${account_id}.`)) {
    return true;
  }
  return subject.split(".")[1] === `account-${account_id}`;
}

export function isProjectCollaboratorGroup(group: unknown): boolean {
  return group === "owner" || group === "collaborator";
}
