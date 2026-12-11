/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
A Sagebrush page end to end on a project host: a real page token (signed and
verified), the project host's conat authorization, the file facade, and the
browser client.  Only the host's sqlite facts are faked.
*/

import { generateKeyPairSync } from "node:crypto";

const keys = generateKeyPairSync("ed25519");
const mockPublicKey = keys.publicKey
  .export({ format: "pem", type: "spki" })
  .toString();
const privateKey = keys.privateKey
  .export({ format: "pem", type: "pkcs8" })
  .toString();

const ACCOUNT_ID = "00000000-1000-4000-8000-000000000001";
const PROJECT_ID = "00000000-1000-4000-8000-000000000000";
const OTHER_PROJECT = "00000000-1000-4000-8000-000000000002";
const HOST_ID = "00000000-1000-4000-8000-000000000099";
const SID = "00000000-1000-4000-8000-000000000003";

let mockPlacement = 5;
let mockGroup: string | undefined = "collaborator";
const mockProject = (id: string) =>
  id === PROJECT_ID || id === OTHER_PROJECT
    ? {
        project_id: id,
        runtime_lifecycle_revision: mockPlacement,
        users: mockGroup ? { [ACCOUNT_ID]: { group: mockGroup } } : {},
      }
    : undefined;

jest.mock("./auth-public-key", () => ({
  getProjectHostAuthPublicKey: () => mockPublicKey,
}));
let mockExam = false;
jest.mock("@cocalc/lite/hub/sqlite/database", () => ({
  getRow: (table: string) =>
    table === "accounts" && mockExam
      ? { exam_mode: true, exam_project_id: OTHER_PROJECT }
      : { users: {} },
}));
jest.mock("@cocalc/conat/hub/call-hub", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("./sqlite/projects", () => ({
  getProject: (id: string) => mockProject(id),
  projectUsersGeneration: () => 0,
}));
jest.mock("./sqlite/account-revocations", () => ({
  getAccountRevokedBeforeMs: () => undefined,
}));
jest.mock("./master-status", () => ({
  getMasterConatClient: () => undefined,
}));
jest.mock("./managed-egress-runtime", () => ({
  getProjectHostManagedEgressBlockedMessage: () => undefined,
}));

import { SandboxedFilesystem } from "@cocalc/backend/sandbox";
import { issueProjectHostPageToken } from "@cocalc/conat/auth/project-host-token";
import { Client, connect } from "@cocalc/conat/core/client";
import { ConatServer, init } from "@cocalc/conat/core/server";
import {
  connectProjectFiles,
  type ProjectFiles,
} from "@cocalc/conat/files/sagebrush-client";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectHostConatAuth } from "./conat-auth";
import { initSagebrushFilesService } from "./sagebrush-files";

jest.setTimeout(30_000);

describe("a Sagebrush page on a project host, end to end", () => {
  let home: string;
  let address: string;
  const open: ProjectFiles[] = [];

  beforeEach(async () => {
    mockPlacement = 5;
    mockGroup = "collaborator";
    mockExam = false;
    home = await mkdtemp(join(tmpdir(), "cocalc-sb-page-"));
    await writeFile(join(home, "a.ipynb"), "{}");
    const hostAuth = createProjectHostConatAuth({ host_id: HOST_ID });
    const server = init({
      port: 0,
      getUser: async (socket, ...rest) =>
        socket.handshake.auth?.service
          ? { hub_id: "service" }
          : await hostAuth.getUser(socket, ...rest),
      isAllowed: async (opts) =>
        (opts.user as any)?.hub_id === "service" || hostAuth.isAllowed(opts),
    });
    address = server.address();
    const service = connect({
      address,
      noCache: true,
      auth: { service: true },
    });
    await service.waitUntilSignedIn({ timeout: 5000 });
    const sandbox = new SandboxedFilesystem(home);
    await initSagebrushFilesService({
      client: service,
      deps: { filesystemOf: async () => sandbox },
    });
  });

  afterEach(async () => {
    for (const files of open.splice(0)) files.close();
    Client.closeAllForTests();
    await ConatServer.closeAllForTests();
    await rm(home, { recursive: true, force: true });
  });

  const pageToken = (extra: object = {}) =>
    issueProjectHostPageToken({
      host_id: HOST_ID,
      account_id: ACCOUNT_ID,
      project_id: PROJECT_ID,
      sid: SID,
      placement_revision: 5,
      write: false,
      private_key: privateKey,
      ...extra,
    }).token;

  const files = (token: string, project_id = PROJECT_ID) => {
    const f = connectProjectFiles({
      connect_url: address,
      project_id,
      token,
      timeout_ms: 5000,
    });
    open.push(f);
    return f;
  };

  it("reads its project's files with a page token", async () => {
    const f = files(pageToken());
    expect((await f.list("")).entries.map((e) => e.name)).toEqual(["a.ipynb"]);
    const r = await f.read("a.ipynb");
    expect(new TextDecoder().decode(r.bytes)).toBe("{}");
  });

  it("can't reach another project's files, or anything but the facade", async () => {
    const token = pageToken();
    await expect(files(token, OTHER_PROJECT).list("")).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
      sent: true,
    });
    // a full conat client with the same token: no fs, no inbox
    const raw = connect({ address, noCache: true, auth: { bearer: token } });
    await raw.waitUntilSignedIn({ timeout: 5000 });
    await expect(
      raw.request(`fs.project-${PROJECT_ID}`, ["readFile", ["a.ipynb"]], {
        timeout: 2000,
      }),
    ).rejects.toThrow();
  });

  it("is refused at sign-in when the placement moved, or the token is not a page token for this host", async () => {
    mockPlacement = 6;
    await expect(files(pageToken()).list("")).rejects.toMatchObject({
      code: "PLACEMENT_STALE",
      sent: false,
    });
    mockPlacement = 5;
    await expect(
      files(
        pageToken({ host_id: "00000000-1000-4000-8000-000000000098" }),
      ).list(""),
    ).rejects.toMatchObject({ code: "TOKEN_EXPIRED", sent: false });
  });

  it("refuses calls once the placement moves mid-session", async () => {
    const f = files(pageToken());
    await f.list("");
    mockPlacement = 6;
    await expect(f.list("")).rejects.toMatchObject({
      code: "PLACEMENT_STALE",
      sent: true,
    });
  });

  it("refuses calls once the account is no longer a collaborator", async () => {
    const f = files(pageToken());
    await f.list("");
    mockGroup = undefined;
    await expect(f.list("")).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
      sent: true,
    });
  });

  it("stops a page with EXAM_MODE, at sign-in and mid-session", async () => {
    const f = files(pageToken());
    await f.list("");
    mockExam = true;
    await expect(f.list("")).rejects.toMatchObject({
      code: "EXAM_MODE",
      sent: true,
    });
    await expect(files(pageToken()).list("")).rejects.toMatchObject({
      code: "EXAM_MODE",
      sent: false,
    });
  });
});
