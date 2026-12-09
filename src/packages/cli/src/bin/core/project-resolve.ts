import type { HubApi } from "@cocalc/conat/hub/api";
import { displayNameFromAccount } from "@cocalc/util/accounts/display-name";
import type { UserSearchResult } from "@cocalc/util/db-schema/accounts";
import { isValidUUID } from "@cocalc/util/misc";
import { normalizeUrl } from "../../core/utils";
import {
  getProjectHostAccessWithApiKey,
  listProjectsWithApiKey,
} from "./api-key-hub";
import {
  apiKeyForProject,
  type ManagedConnectorCredential,
} from "./managed-connector-auth";

export type ProjectLike = {
  project_id: string;
  title: string;
  host_id: string | null;
  state?: { state?: string } | null;
  last_edited?: string | Date | null;
  deleted?: string | Date | boolean | null;
  users?: Record<string, any> | null;
  users_summary?: Record<string, any> | null;
};

export type HostLike = {
  id: string;
  name: string;
  // Host rows never have a kind; ResolvedHostTarget does, so a target can
  // never be passed where a host row is required.
  kind?: never;
};

export type ProjectCacheContext<W extends ProjectLike = ProjectLike> = {
  projectCache: Map<string, { expiresAt: number; project: W }>;
  accountId?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  globals?: { disableEnvAuthDefaults?: boolean };
  managedConnector?: ManagedConnectorCredential;
  hub: Pick<HubApi, "db" | "system" | "hosts">;
};

type ProjectListReadMode = "off" | "prefer" | "only";

type AccountProjectIndexRow = {
  account_id: string;
  project_id: string;
  owning_bay_id?: string | null;
  host_id: string | null;
  title: string;
  description?: string | null;
  users_summary?: Record<string, any> | null;
  state_summary?: { state?: string } | null;
  last_edited?: string | Date | null;
  last_activity_at?: string | Date | null;
  last_opened_at?: string | Date | null;
  is_hidden?: boolean | null;
  sort_key?: string | Date | null;
  updated_at?: string | Date | null;
};

function getProjectListReadMode(): ProjectListReadMode {
  const raw =
    `${process.env.COCALC_ACCOUNT_PROJECT_INDEX_PROJECT_LIST_READS ?? ""}`
      .trim()
      .toLowerCase();
  if (!raw) {
    const role = `${process.env.COCALC_CLUSTER_ROLE ?? ""}`
      .trim()
      .toLowerCase();
    if (role === "seed" || role === "attached") {
      return "prefer";
    }
    return "off";
  }
  const value = raw;
  if (
    value === "1" ||
    value === "true" ||
    value === "on" ||
    value === "prefer"
  ) {
    return "prefer";
  }
  if (value === "only" || value === "strict" || value === "required") {
    return "only";
  }
  return "off";
}

function projectCacheKey(identifier: string): string {
  const value = identifier.trim();
  if (isValidUUID(value)) {
    return `id:${value.toLowerCase()}`;
  }
  return `title:${value}`;
}

function getCachedProject<W extends ProjectLike>(
  ctx: ProjectCacheContext<W>,
  identifier: string,
): W | undefined {
  const key = projectCacheKey(identifier);
  const cached = ctx.projectCache.get(key);
  if (!cached) return undefined;
  if (Date.now() >= cached.expiresAt) {
    ctx.projectCache.delete(key);
    return undefined;
  }
  return cached.project;
}

function setCachedProject<W extends ProjectLike>(
  ctx: ProjectCacheContext<W>,
  project: W,
  projectCacheTtlMs: number,
): void {
  const expiresAt = Date.now() + projectCacheTtlMs;
  ctx.projectCache.set(projectCacheKey(project.project_id), {
    project,
    expiresAt,
  });
  if (project.title) {
    ctx.projectCache.set(projectCacheKey(project.title), {
      project,
      expiresAt,
    });
  }
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return `${err}`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:.,=+@%-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isProjectBayPermissionDenied(err: unknown): boolean {
  const message = messageOf(err);
  const code = (err as { code?: unknown } | null)?.code;
  return (
    (code === 403 ||
      code === "403" ||
      message.includes("code='403'") ||
      message.includes("code=403")) &&
    message.includes("permission denied publishing") &&
    message.includes("system.getProjectBay")
  );
}

function projectBayPermissionDeniedError(
  ctx: ProjectCacheContext,
  project_id: string,
  err: unknown,
): Error {
  const api = `${ctx.apiBaseUrl ?? ""}`.trim();
  const authCommand = api
    ? `cocalc --api ${shellQuote(api)} auth login --email <you@example.com>`
    : "cocalc --api <api-url> auth login --email <you@example.com>";
  const error = new Error(
    [
      `Cannot resolve project ${project_id} with these credentials.`,
      "This command needs an account-level project routing lookup before it can connect to the project host.",
      "The current API key appears to be project-scoped, so it can run project operations but cannot call the account-level routing API.",
      `Use an account API key or create a browser-authenticated CLI session with \`${authCommand}\`, complete the browser approval, then retry the same command without COCALC_API_KEY so the CLI uses that login session.`,
      `Original error: ${messageOf(err)}`,
    ].join("\n"),
  );
  (error as { code?: unknown }).code = (err as { code?: unknown } | null)?.code;
  return error;
}

async function getProjectBayWithHelpfulError<W extends ProjectLike>(
  ctx: ProjectCacheContext<W>,
  project_id: string,
) {
  try {
    return await ctx.hub.system.getProjectBay({ project_id });
  } catch (err) {
    if (isProjectBayPermissionDenied(err)) {
      throw projectBayPermissionDeniedError(ctx, project_id, err);
    }
    throw err;
  }
}

export function projectState(value: ProjectLike["state"]): string {
  return typeof value?.state === "string" ? value.state : "";
}

function isDeleted(value: ProjectLike["deleted"]): boolean {
  return value != null && value !== false;
}

export async function userQueryTable<T>(
  ctx: ProjectCacheContext,
  table: string,
  row: Record<string, unknown>,
  options: any[] = [],
): Promise<T[]> {
  const query = {
    [table]: [row],
  };
  const result = (await ctx.hub.db.userQuery({
    query,
    options,
  })) as Record<string, T[]>;
  const rows = result?.[table];
  return Array.isArray(rows) ? rows : [];
}

function mapProjectedProjectRow<W extends ProjectLike>(
  row: AccountProjectIndexRow,
): W {
  const project = {
    project_id: row.project_id,
    title: row.title,
    host_id: row.host_id ?? null,
    state: row.state_summary ?? null,
    last_edited: row.last_edited ?? row.updated_at ?? null,
    deleted: false,
  };
  if (row.users_summary != null) {
    (project as ProjectLike).users_summary = row.users_summary;
  }
  return project as W;
}

async function queryProjectedProjects<W extends ProjectLike = ProjectLike>({
  ctx,
  project_id,
  title,
  host_id,
  limit,
}: {
  ctx: ProjectCacheContext<W>;
  project_id?: string;
  title?: string;
  host_id?: string | null;
  limit: number;
}): Promise<{ rows: W[]; matchedRowCount: number }> {
  const row: Record<string, unknown> = {
    account_id: ctx.accountId ?? null,
    project_id: null,
    host_id: null,
    title: null,
    state_summary: null,
    users_summary: null,
    last_edited: null,
    sort_key: null,
    updated_at: null,
    is_hidden: null,
  };
  if (project_id != null) {
    row.project_id = project_id;
  }
  if (title != null) {
    row.title = title;
  }
  if (host_id != null) {
    row.host_id = host_id;
  }
  const rows = await userQueryTable<AccountProjectIndexRow>(
    ctx,
    "account_project_index",
    row,
    [{ limit, order_by: "-sort_key" }],
  );
  return {
    rows: rows
      .filter((x) => x.is_hidden !== true)
      .map((x) => mapProjectedProjectRow<W>(x)),
    matchedRowCount: rows.length,
  };
}

export async function queryProjects<W extends ProjectLike = ProjectLike>({
  ctx,
  project_id,
  title,
  host_id,
  limit,
}: {
  ctx: ProjectCacheContext<W>;
  project_id?: string;
  title?: string;
  host_id?: string | null;
  limit: number;
}): Promise<W[]> {
  const apiKey = apiKeyForProject(ctx, project_id);
  if (apiKey) {
    if (!ctx.apiBaseUrl) throw Error("missing API URL for API key access");
    if (project_id && isValidUUID(project_id)) {
      try {
        const access = await getProjectHostAccessWithApiKey({
          apiBaseUrl: ctx.apiBaseUrl,
          apiKey,
          project_id,
        });
        return [
          {
            project_id,
            title: access.title,
            host_id: access.host_id,
          } as W,
        ];
      } catch {
        // A list-only key can resolve a UUID without host access.
      }
    }
    const rows: W[] = [];
    let offset = 0;
    while (rows.length < limit) {
      const page = await listProjectsWithApiKey({
        apiBaseUrl: ctx.apiBaseUrl,
        apiKey,
        project_id,
        limit: 500,
        offset,
        search: title,
      });
      for (const item of page.projects) {
        if (project_id && item.project_id !== project_id) continue;
        if (title != null && item.title !== title) continue;
        if (host_id != null && item.host_id !== host_id) continue;
        rows.push({
          project_id: item.project_id,
          title: item.title,
          host_id: item.host_id,
          state: item.state ? { state: item.state } : null,
          last_edited: item.last_edited,
        } as W);
        if (rows.length >= limit) break;
      }
      if (page.next_offset == null) break;
      if (page.next_offset <= offset) throw Error("invalid project list page");
      offset = page.next_offset;
    }
    return rows;
  }
  const readMode = getProjectListReadMode();
  if (readMode !== "off") {
    try {
      const { rows: projectedRows, matchedRowCount } =
        await queryProjectedProjects<W>({
          ctx,
          project_id,
          title,
          host_id,
          limit,
        });
      if (
        readMode === "only" ||
        projectedRows.length > 0 ||
        matchedRowCount > 0
      ) {
        return projectedRows;
      }
    } catch (err) {
      if (readMode === "only") {
        throw err;
      }
    }
  }
  const row: Record<string, unknown> = {
    project_id: null,
    title: null,
    host_id: null,
    state: null,
    users: null,
    last_edited: null,
    deleted: null,
  };
  if (project_id != null) {
    row.project_id = project_id;
  }
  if (title != null) {
    row.title = title;
  }
  if (host_id != null) {
    row.host_id = host_id;
  }
  let rows: W[] = [];
  let localErr: unknown;
  try {
    rows = await userQueryTable<W>(ctx, "projects", row, [
      { limit, order_by: "-last_edited" },
    ]);
  } catch (err) {
    localErr = err;
  }
  const visibleRows = rows.filter((x) => !isDeleted(x.deleted));
  if (visibleRows.length || !project_id || title != null || host_id != null) {
    if (
      !visibleRows.length &&
      localErr &&
      (!project_id || title != null || host_id != null)
    ) {
      throw localErr;
    }
    return visibleRows;
  }
  if (!isValidUUID(project_id)) {
    if (localErr) {
      throw localErr;
    }
    return visibleRows;
  }
  const located = await getProjectBayWithHelpfulError(ctx, project_id);
  if (!located?.project_id) {
    if (localErr) {
      throw localErr;
    }
    return visibleRows;
  }
  return [
    {
      project_id: located.project_id,
      title: `${located.title ?? ""}`.trim() || located.project_id,
      host_id: located.host_id ?? null,
      state: null,
      last_edited: null,
      deleted: false,
    } as W,
  ];
}

export async function resolveProject<W extends ProjectLike = ProjectLike>(
  ctx: ProjectCacheContext<W>,
  identifier: string,
  projectCacheTtlMs: number,
): Promise<W> {
  const cached = getCachedProject(ctx, identifier);
  if (cached) {
    return cached;
  }

  // Project-scoped agent sessions cannot use account-wide project discovery.
  // The API still authorizes the requested operation against the token scope.
  if (
    isValidUUID(identifier) &&
    identifier === process.env.COCALC_PROJECT_ID &&
    !!process.env.COCALC_AGENT_TOKEN_FILE &&
    !ctx.apiKey &&
    !ctx.globals?.disableEnvAuthDefaults
  ) {
    const project = {
      project_id: identifier,
      title: identifier,
      host_id: null,
      state: null,
      deleted: false,
    } as W;
    setCachedProject(ctx, project, projectCacheTtlMs);
    return project;
  }

  if (isValidUUID(identifier)) {
    let queryErr: unknown;
    let rows: W[] = [];
    try {
      rows = await queryProjects({
        ctx,
        project_id: identifier,
        limit: 3,
      });
    } catch (err) {
      queryErr = err;
    }
    if (rows[0]) {
      setCachedProject(ctx, rows[0], projectCacheTtlMs);
      return rows[0];
    }
    if (apiKeyForProject(ctx, identifier)) {
      if (queryErr) throw queryErr;
      throw new Error(`project '${identifier}' not found`);
    }
    try {
      const located = await getProjectBayWithHelpfulError(ctx, identifier);
      if (located?.project_id) {
        const remoteProject = {
          project_id: located.project_id,
          title: `${located.title ?? ""}`.trim() || located.project_id,
          host_id: located.host_id ?? null,
          state: null,
          last_edited: null,
          deleted: false,
        } as W;
        setCachedProject(ctx, remoteProject, projectCacheTtlMs);
        return remoteProject;
      }
    } catch (err) {
      if (queryErr) throw queryErr;
      throw err;
    }
    if (queryErr) throw queryErr;
  }

  const rows = await queryProjects({
    ctx,
    title: identifier,
    limit: 25,
  });
  if (!rows.length) {
    throw new Error(`project '${identifier}' not found`);
  }
  if (rows.length > 1) {
    throw new Error(
      `project name '${identifier}' is ambiguous: ${rows.map((x) => x.project_id).join(", ")}`,
    );
  }
  setCachedProject(ctx, rows[0], projectCacheTtlMs);
  return rows[0];
}

export async function resolveProjectFromArgOrContext<
  W extends ProjectLike = ProjectLike,
>({
  ctx,
  identifier,
  cwd,
  projectCacheTtlMs,
  readProjectContext,
  projectContextPath,
}: {
  ctx: ProjectCacheContext<W>;
  identifier?: string;
  cwd?: string;
  projectCacheTtlMs: number;
  readProjectContext: (
    cwd?: string,
  ) => { project_id?: string; title?: string } | undefined;
  projectContextPath: (cwd?: string) => string;
}): Promise<W> {
  const value = identifier?.trim();
  if (value) {
    return await resolveProject(ctx, value, projectCacheTtlMs);
  }
  const currentDir = cwd;
  const context = readProjectContext(currentDir);
  const projectId =
    (process.env.COCALC_AGENT_TOKEN_FILE
      ? process.env.COCALC_PROJECT_ID
      : undefined) || context?.project_id;
  if (!projectId) {
    throw new Error(
      `missing --project and no project context is set at ${projectContextPath(currentDir)}; run 'cocalc project use --project <project>'`,
    );
  }
  return await resolveProject(ctx, projectId, projectCacheTtlMs);
}

export function normalizeUserSearchName(row: UserSearchResult): string {
  return displayNameFromAccount(row) || row.email_address || row.account_id;
}

export async function resolveAccountByIdentifier(
  ctx: ProjectCacheContext,
  identifier: string,
): Promise<UserSearchResult> {
  const value = `${identifier ?? ""}`.trim();
  if (!value) {
    throw new Error("user identifier must be non-empty");
  }
  if (isValidUUID(value)) {
    return {
      account_id: value,
    };
  }

  const queryIsEmail = value.includes("@");
  const rows = await ctx.hub.system.userSearch({
    query: value,
    limit: 50,
    ...(queryIsEmail ? { only_email: true } : undefined),
  });
  if (!rows?.length) {
    throw new Error(`user '${value}' not found`);
  }

  const lowerValue = value.toLowerCase();
  const exact = rows.filter((row) => {
    if (`${row.account_id}`.toLowerCase() === lowerValue) return true;
    if (`${row.email_address ?? ""}`.toLowerCase() === lowerValue) return true;
    const full = displayNameFromAccount(row).toLowerCase();
    return full === lowerValue;
  });

  const candidates = exact.length ? exact : rows;
  if (candidates.length > 1) {
    const preview = candidates
      .slice(0, 8)
      .map((row) => `${normalizeUserSearchName(row)} (${row.account_id})`)
      .join(", ");
    throw new Error(`user '${value}' is ambiguous: ${preview}`);
  }
  return candidates[0];
}

/**
 * Raised when a host id or name is not in the host list this account can
 * see. It is raised only after a list loaded successfully; a failing list
 * call propagates its own error instead.
 */
export class HostNotFoundError extends Error {
  readonly code = "HOST_NOT_FOUND";
  readonly identifier: string;
  constructor(identifier: string) {
    super(`host ${identifier} not found (or not visible to this account)`);
    this.name = "HostNotFoundError";
    this.identifier = identifier;
  }
}

/** Raised by "admin-required" lookups when the account is not an admin. */
export class HostAdminViewRequiredError extends Error {
  readonly code = "HOST_ADMIN_VIEW_REQUIRED";
  constructor(identifier: string) {
    super(
      `host ${identifier}: this command requires admin access to the host list`,
    );
    this.name = "HostAdminViewRequiredError";
  }
}

/**
 * "admin-preferred" (the default): the admin host list, falling back to the
 * account's own and granted hosts only when the hub refuses admin_view.
 * "admin-required": the admin host list only; a refusal is an error.
 */
export type HostLookupMode = "admin-preferred" | "admin-required";

export type HostListVisibility = "admin" | "owner";

// call-hub appends this context to errors from the hub.
const CALL_HUB_ERROR_CONTEXT =
  / - callHub: subject='[^']*', name='([^']*)', code='[^']*'$/;

/**
 * True only for the hub's exact answer to admin_view by a non-admin
 * (listHosts throws Error("not authorized")). Session and auth failures
 * must not match, even when their text mentions authorization.
 */
export function isAdminViewNotAuthorizedError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  let message = `${err.message ?? ""}`;
  const context = CALL_HUB_ERROR_CONTEXT.exec(message);
  if (context) {
    if (context[1] !== "hosts.listHosts") {
      return false;
    }
    message = message.slice(0, context.index);
  }
  if (message.startsWith("Error: ")) {
    message = message.slice("Error: ".length);
  }
  return message === "not authorized";
}

// Command contexts whose account the hub refused admin_view for. A context
// lives for one command, so a non-admin pays that round trip once per command.
const adminViewDenied = new WeakSet<object>();

async function loadHostList<H extends HostLike>(
  ctx: ProjectCacheContext,
  identifier: string,
  opts: { include_deleted?: boolean; lookup?: HostLookupMode },
): Promise<{ hosts: H[]; visibility: HostListVisibility }> {
  const lookup = opts.lookup ?? "admin-preferred";
  if (lookup !== "admin-preferred" && lookup !== "admin-required") {
    throw new Error(`unknown host lookup mode '${lookup}'`);
  }
  const base = {
    include_deleted: !!opts.include_deleted,
    catalog: !opts.include_deleted,
  };
  const asList = (hosts: unknown): H[] => {
    if (!Array.isArray(hosts)) {
      throw new Error("host list returned an unexpected response");
    }
    return hosts as H[];
  };
  if (!adminViewDenied.has(ctx)) {
    try {
      return {
        hosts: asList(
          await ctx.hub.hosts.listHosts({ ...base, admin_view: true }),
        ),
        visibility: "admin",
      };
    } catch (err) {
      if (!isAdminViewNotAuthorizedError(err)) {
        throw err;
      }
      adminViewDenied.add(ctx);
    }
  }
  if (lookup === "admin-required") {
    throw new HostAdminViewRequiredError(identifier);
  }
  return {
    hosts: asList(await ctx.hub.hosts.listHosts(base)),
    visibility: "owner",
  };
}

function matchHost<H extends HostLike>(hosts: H[], identifier: string): H {
  if (isValidUUID(identifier)) {
    const match = hosts.find((x) => x.id === identifier);
    if (!match) {
      throw new HostNotFoundError(identifier);
    }
    return match;
  }
  const matches = hosts.filter((x) => x.name === identifier);
  if (!matches.length) {
    throw new HostNotFoundError(identifier);
  }
  if (matches.length > 1) {
    throw new Error(
      `host name '${identifier}' is ambiguous: ${matches.map((x) => x.id).join(", ")}`,
    );
  }
  return matches[0];
}

export type ResolveHostOptions = {
  include_deleted?: boolean;
  lookup?: HostLookupMode;
};

function checkHostIdentifier(identifier: string, opts: object): string {
  if (opts != null && "admin_view" in opts) {
    throw new Error(
      "resolveHost: the admin_view option was replaced by lookup ('admin-preferred' or 'admin-required')",
    );
  }
  const value = `${identifier ?? ""}`;
  if (!value.trim()) {
    throw new Error("host identifier must be non-empty");
  }
  return value;
}

/**
 * A real host row from the host list this account can see, together with
 * which list it came from. Never fabricates a row: an id or name that is not
 * listed is a HostNotFoundError, and a failing list call propagates.
 */
export async function resolveHostWithVisibility<H extends HostLike = HostLike>(
  ctx: ProjectCacheContext,
  identifier: string,
  opts: ResolveHostOptions = {},
): Promise<{ host: H; visibility: HostListVisibility }> {
  const value = checkHostIdentifier(identifier, opts);
  const { hosts, visibility } = await loadHostList<H>(ctx, value, opts);
  return { host: matchHost(hosts, value), visibility };
}

export async function resolveHost<H extends HostLike = HostLike>(
  ctx: ProjectCacheContext,
  identifier: string,
  opts: ResolveHostOptions = {},
): Promise<H> {
  return (await resolveHostWithVisibility<H>(ctx, identifier, opts)).host;
}

/**
 * The id-only result of resolveHostTarget. It deliberately has no host row
 * fields, so it cannot stand in for a row.
 */
export type ResolvedHostTarget = {
  kind: "host-target";
  id: string;
  name: string;
  bay_id: string | null;
  visible: boolean;
  visibility: HostListVisibility | "directory";
};

export const NOT_VISIBLE_HOST_LABEL = "(not visible to you)";

/**
 * For commands that only need a host id (and at most its name) and whose hub
 * calls are routed to the host's own bay. A listed host resolves from the
 * list. A UUID that is not listed is accepted only when the cross-bay
 * directory confirms it; it is then reported as not visible, and the server
 * still authorizes every action. Names are never resolved by the directory.
 */
export async function resolveHostTarget(
  ctx: ProjectCacheContext,
  identifier: string,
): Promise<ResolvedHostTarget> {
  const value = checkHostIdentifier(identifier, {});
  const { hosts, visibility } = await loadHostList<HostLike>(ctx, value, {
    lookup: "admin-preferred",
  });
  if (!isValidUUID(value)) {
    const host = matchHost(hosts, value);
    return {
      kind: "host-target",
      id: host.id,
      name: host.name,
      bay_id: (host as { bay_id?: string | null }).bay_id ?? null,
      visible: true,
      visibility,
    };
  }
  const listed = hosts.find((x) => x.id === value);
  if (listed) {
    return {
      kind: "host-target",
      id: listed.id,
      name: listed.name,
      bay_id: (listed as { bay_id?: string | null }).bay_id ?? null,
      visible: true,
      visibility,
    };
  }
  let location: { host_id?: string; bay_id?: string } | undefined;
  try {
    location = await ctx.hub.system.getHostBay({ host_id: value });
  } catch {
    // "not found", "not authorized" and transport errors are reported the
    // same way. (resolveHostBayAcrossCluster also turns per-bay errors into
    // "not found", so a directory failure fails closed.)
    throw new HostNotFoundError(value);
  }
  if (!location?.bay_id || (location.host_id && location.host_id !== value)) {
    throw new HostNotFoundError(value);
  }
  return {
    kind: "host-target",
    id: value,
    name: `${value} ${NOT_VISIBLE_HOST_LABEL}`,
    bay_id: location.bay_id,
    visible: false,
    visibility: "directory",
  };
}

/**
 * For a command that resolves a target first and later reads the host's row
 * (for example, a version check after a deploy): refuse a target this account
 * cannot list before any write, so the later row read cannot fail after it.
 */
export function requireListedHostTarget(
  target: ResolvedHostTarget,
): ResolvedHostTarget {
  if (!target.visible) {
    throw new HostNotFoundError(target.id);
  }
  return target;
}

/**
 * Display-only lookup of a project's host: a real row when the account can
 * list the host; otherwise null (observed: false). Only HostNotFoundError is
 * absorbed; every other error propagates.
 */
export async function resolveHostForDisplay<H extends HostLike = HostLike>(
  ctx: ProjectCacheContext,
  host_id: string,
): Promise<H | null> {
  try {
    return await resolveHost<H>(ctx, host_id);
  } catch (err) {
    if (err instanceof HostNotFoundError) {
      return null;
    }
    throw err;
  }
}

/**
 * The connection to a project's assigned host, authorized by the hub through
 * the project (project_id is always passed). An explicit host must be that
 * same host: a UUID is compared directly; a name must resolve to a real row
 * with that id. Lists hosts only to resolve an explicit host name.
 */
export async function resolveProjectHostConnection(
  ctx: ProjectCacheContext,
  opts: {
    project_id: string;
    host_id: string | null | undefined;
    explicitHost?: string | null;
  },
): Promise<{
  host_id: string;
  connection: Awaited<ReturnType<HubApi["hosts"]["resolveHostConnection"]>>;
}> {
  const host_id = `${opts.host_id ?? ""}`.trim();
  if (!host_id) {
    throw new Error(
      "project has no assigned host; start or move the project first",
    );
  }
  const explicit = `${opts.explicitHost ?? ""}`.trim();
  if (explicit) {
    const explicitId = isValidUUID(explicit)
      ? explicit
      : (await resolveHost(ctx, explicit)).id;
    if (explicitId !== host_id) {
      throw new Error(
        `host '${explicit}' is not this project's host (${host_id})`,
      );
    }
  }
  const connection = await ctx.hub.hosts.resolveHostConnection({
    host_id,
    project_id: opts.project_id,
  });
  return { host_id, connection };
}

/**
 * The legacy public-IP fallback for a project host URL: only from a real
 * host row. A host this account cannot list has no fallback (null); every
 * other error propagates.
 */
export async function resolveLegacyHostPublicIp(
  ctx: ProjectCacheContext,
  host_id: string,
): Promise<string | null> {
  const row = await resolveHostForDisplay<
    HostLike & {
      public_ip?: string | null;
      machine?: { metadata?: { public_ip?: string | null } } | null;
    }
  >(ctx, host_id);
  if (!row) {
    return null;
  }
  const publicIp = row.public_ip ?? row.machine?.metadata?.public_ip;
  return publicIp ? String(publicIp) : null;
}

export async function listHosts<H extends HostLike = HostLike>(
  ctx: ProjectCacheContext,
  opts: {
    include_deleted?: boolean;
    catalog?: boolean;
    admin_view?: boolean;
  } = {},
): Promise<H[]> {
  const hosts = (await ctx.hub.hosts.listHosts({
    include_deleted: !!opts.include_deleted,
    catalog: !!opts.catalog,
    admin_view: !!opts.admin_view,
  })) as unknown as H[];
  if (!Array.isArray(hosts)) return [];
  return hosts;
}

/**
 * The base URL of a project's host for its proxy: the scoped connection's
 * URL, or the hub when the host is reached through the local proxy. Only
 * when neither gives a base does it look for the legacy public IP, and only
 * in a real host row.
 */
export async function resolveProjectHostProxyBase(
  ctx: ProjectCacheContext,
  opts: {
    project_id: string;
    host_id: string | null | undefined;
    explicitHost?: string | null;
    apiBaseUrl?: string;
  },
): Promise<{ host_id: string; local_proxy: boolean; base: string }> {
  const { host_id, connection } = await resolveProjectHostConnection(ctx, opts);
  let base = connection.connect_url ? normalizeUrl(connection.connect_url) : "";
  if (!base && connection.local_proxy) {
    base = opts.apiBaseUrl ?? "";
  }
  if (!base) {
    const publicIp = await resolveLegacyHostPublicIp(ctx, host_id);
    if (publicIp) {
      base = normalizeUrl(publicIp);
    }
  }
  if (!base) {
    throw new Error("unable to determine host base url");
  }
  return { host_id, local_proxy: !!connection.local_proxy, base };
}
