/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The hub reads a volume's HEAD in R2 itself (sb-cloud status on the hub):
// a read-only credential for the volume's prefixes, secrets only in files
// of a private directory removed afterwards, nothing of the hub's
// environment, and only a well-formed answer believed.

import { existsSync, readFileSync, statSync } from "node:fs";
import {
  readCloudVolumeHeadOnHub,
  resetHubHeadCredentialCache,
  type HubHeadDeps,
} from "./hub-head";

beforeEach(() => resetHubHeadCredentialCache());

jest.mock("@cocalc/backend/logger", () => {
  const logger = () => ({ info() {}, warn() {}, debug() {}, error() {} });
  return { __esModule: true, default: logger, getLogger: logger };
});

const volume = {
  id: "0f8a2c1e-1111-4111-8111-111111111111",
  role: "home" as const,
  bucket: "vm-home",
  owning_bay_id: "bay-0",
};
const SNAPSHOT = "ab".repeat(32);

function deps(
  answer: { exit_code: number; stdout: string },
  seen: any = {},
): Partial<HubHeadDeps> {
  return {
    config: async () => ({
      r2: { account_id: "acct", api_token: "t", parent_access_key_id: "p" },
      bucket: "vm-home",
    }),
    binary: async () => ({ path: "/opt/sb-cloud" }),
    mint: (async (opts: any) => {
      seen.mint = opts;
      seen.mints = (seen.mints ?? 0) + 1;
      return {
        access_key_id: "AK",
        secret_access_key: "SECRET-KEY",
        session_token: "SESSION",
        endpoint: "https://acct.r2.cloudflarestorage.com",
        expires_in_seconds: 900,
        prefixes: [],
        expires_at: new Date(Date.now() + 900_000),
        credential_id: "c1",
      };
    }) as any,
    retire: (async (opts: any) => {
      seen.retired = opts;
    }) as any,
    password: async () => "volume-password",
    runner: async ({ binary, args, env }) => {
      seen.binary = binary;
      seen.args = args;
      seen.env = env;
      seen.creds = readFileSync(env.SBCLOUD_CREDS, "utf8");
      seen.password = readFileSync(env.SBCLOUD_PASSWORD_FILE, "utf8");
      seen.mode = statSync(env.SBCLOUD_CREDS).mode & 0o777;
      return answer;
    },
  };
}

describe("readCloudVolumeHeadOnHub", () => {
  it("reads R2's HEAD with a read-only credential, secrets in private files only", async () => {
    const seen: any = {};
    const head = await readCloudVolumeHeadOnHub(
      volume,
      "vm-1",
      deps(
        {
          exit_code: 0,
          stdout: JSON.stringify({
            head: { generation: 7, snapshot: SNAPSHOT },
          }),
        },
        seen,
      ),
    );
    expect(head).toEqual({ kind: "head", generation: 7, snapshot: SNAPSHOT });
    expect(seen.mint).toMatchObject({
      volume_id: volume.id,
      reason: "verify",
      permission: "object-read-only",
    });
    expect(seen.args).toEqual(["status", "--json"]);
    expect(JSON.stringify(seen.args)).not.toMatch(/SECRET|password|SESSION/);
    expect(seen.env.SBCLOUD_HUB_KEY_FILE).toBeUndefined();
    expect(seen.env.SBCLOUD_NAME).toBe(volume.id);
    expect(Object.keys(seen.env).sort()).toEqual(
      [
        "HOME",
        "PATH",
        "SBCLOUD_BUCKET",
        "SBCLOUD_CREDS",
        "SBCLOUD_HOST",
        "SBCLOUD_NAME",
        "SBCLOUD_NO_KEY_CACHE",
        "SBCLOUD_PASSWORD_FILE",
      ].sort(),
    );
    expect(seen.creds).toContain("secret_access_key=SECRET-KEY");
    expect(seen.password).toBe("volume-password");
    expect(seen.mode).toBe(0o600);
    // removed afterwards; the credential is kept for the next read
    expect(existsSync(seen.env.SBCLOUD_CREDS)).toBe(false);
    expect(seen.retired).toBeUndefined();
    // (a private directory on tmpfs where there is one)
    if (existsSync("/dev/shm")) {
      expect(seen.env.SBCLOUD_CREDS).not.toMatch(/^\/tmp\//);
    }
  });

  it("reuses the verify credential while it has time left; a failed run retires it", async () => {
    const seen: any = {};
    const ok = deps({ exit_code: 0, stdout: '{"head": null}' }, seen);
    for (let i = 0; i < 3; i++) {
      expect(await readCloudVolumeHeadOnHub(volume, "vm-1", ok)).toEqual({
        kind: "none",
      });
    }
    expect(seen.mints).toBe(1);
    expect(seen.retired).toBeUndefined();
    const failing = deps({ exit_code: 1, stdout: "" }, seen);
    expect(await readCloudVolumeHeadOnHub(volume, "vm-1", failing)).toEqual({
      kind: "unknown",
    });
    expect(seen.retired).toMatchObject({ reason: "verify" });
    await readCloudVolumeHeadOnHub(volume, "vm-1", ok);
    expect(seen.mints).toBe(2);
  });

  it("a credential cached under one issuer is never reused under another: the gateway turned on, changed, or the mint refused", async () => {
    const seen: any = { runs: 0 };
    const direct = {
      account_id: "acct",
      api_token: "t",
      parent_access_key_id: "p",
    };
    const gateway = (id: string) => ({
      ...direct,
      store: {
        url: "https://store.test",
        adminKey: Buffer.alloc(32, 1),
        adminKeyId: id,
      },
    });
    let r2: any = direct;
    let refuse = false;
    const d: Partial<HubHeadDeps> = {
      ...deps({ exit_code: 0, stdout: '{"head": null}' }, seen),
      config: async () => ({ r2, bucketPrefix: "pfx" }) as any,
      mint: (async (opts: any) => {
        if (refuse) throw new Error("storage gateway /v1/tokens: AccessDenied");
        seen.mints = (seen.mints ?? 0) + 1;
        seen.mintedWith = opts.r2;
        return {
          access_key_id: `AK${seen.mints}`,
          secret_access_key: "S",
          session_token: "",
          endpoint: opts.r2.store
            ? "https://store.test/s3"
            : "https://acct.r2.cloudflarestorage.com",
          expires_in_seconds: 900,
          prefixes: [],
          expires_at: new Date(Date.now() + 900_000),
          credential_id: `c${seen.mints}`,
        };
      }) as any,
      runner: async ({ env }) => {
        seen.runs++;
        seen.creds = readFileSync(env.SBCLOUD_CREDS, "utf8");
        return { exit_code: 0, stdout: '{"head": null}' };
      },
    };
    await readCloudVolumeHeadOnHub(volume, "vm-1", d);
    expect(seen.mints).toBe(1);
    expect(seen.creds).toContain(
      "s3_endpoint=https://acct.r2.cloudflarestorage.com",
    );
    // the gateway turned on, and it refuses: no read with the direct credential
    r2 = gateway("hub1");
    refuse = true;
    const runsBefore = seen.runs;
    expect(await readCloudVolumeHeadOnHub(volume, "vm-1", d)).toEqual({
      kind: "unknown",
    });
    expect(seen.runs).toBe(runsBefore);
    expect(seen.retired).toMatchObject({ reason: "verify" });
    // it answers: a fresh credential from it, its endpoint in the file
    refuse = false;
    await readCloudVolumeHeadOnHub(volume, "vm-1", d);
    expect(seen.mints).toBe(2);
    expect(seen.mintedWith.store.adminKeyId).toBe("hub1");
    expect(seen.creds).toContain("s3_endpoint=https://store.test/s3");
    // the same configuration: reused
    await readCloudVolumeHeadOnHub(volume, "vm-1", d);
    expect(seen.mints).toBe(2);
    // the gateway's key changed: a fresh one again
    r2 = gateway("hub2");
    await readCloudVolumeHeadOnHub(volume, "vm-1", d);
    expect(seen.mints).toBe(3);
    // and for another bucket of the same volume id: never the cached one, and the
    // old one's retirement names the bucket it was minted for
    await readCloudVolumeHeadOnHub(
      { ...volume, bucket: "other-bucket" },
      "vm-1",
      d,
    );
    expect(seen.mints).toBe(4);
    expect(seen.retired).toMatchObject({ bucket: volume.bucket });
    // the same key id with new key bytes (a rotation): a fresh one again
    r2 = {
      ...gateway("hub2"),
      store: { ...gateway("hub2").store, adminKey: Buffer.alloc(32, 9) },
    };
    await readCloudVolumeHeadOnHub(
      { ...volume, bucket: "other-bucket" },
      "vm-1",
      d,
    );
    expect(seen.mints).toBe(5);
  });

  it("an explicit 'no HEAD' is none; anything else is unknown, never none", async () => {
    expect(
      await readCloudVolumeHeadOnHub(
        volume,
        "vm-1",
        deps({ exit_code: 0, stdout: '{"head": null}' }),
      ),
    ).toEqual({ kind: "none" });
    for (const answer of [
      { exit_code: 1, stdout: '{"head": null}' },
      { exit_code: 0, stdout: '{"head": {"generation": 1}}' },
      { exit_code: 0, stdout: "not json" },
      { exit_code: -1, stdout: "" },
    ]) {
      expect(
        await readCloudVolumeHeadOnHub(volume, "vm-1", deps(answer)),
      ).toEqual({ kind: "unknown" });
    }
  });

  it("a failure before the run (e.g. the mint) is unknown, and nothing is left behind", async () => {
    const seen: any = {};
    const d = deps({ exit_code: 0, stdout: '{"head": null}' }, seen);
    d.mint = (async () => {
      throw new Error("mint refused");
    }) as any;
    expect(await readCloudVolumeHeadOnHub(volume, "vm-1", d)).toEqual({
      kind: "unknown",
    });
    expect(seen.args).toBeUndefined();
    expect(seen.retired).toBeUndefined();
  });
});
