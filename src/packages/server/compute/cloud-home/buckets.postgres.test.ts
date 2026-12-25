/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which buckets may take a new cloud /home, on a real database with the real
// schema. Cloudflare's API is a double, with the replies its documentation
// describes.

import { after, before, getPool } from "@cocalc/server/test";
import {
  alertCloudHomeBuckets,
  BUCKET_CHECK_MAX_AGE_MS,
  checkCloudHomeBuckets,
  checkCloudHomeBucketsWhenDue,
  CloudVolumePlacementError,
  placeCloudVolume,
} from "./buckets";

let mockSettings: Record<string, unknown>;
jest.mock("@cocalc/database/settings/server-settings", () => ({
  ...jest.requireActual("@cocalc/database/settings/server-settings"),
  getServerSettings: async () => mockSettings,
}));

const mockAlert = jest.fn(async (_: { subject: string; body: string }) => {});
const mockCleared = jest.fn(async (_: string) => {});
jest.mock("@cocalc/server/hosts/condition-alert", () => ({
  conditionAlert: (opts) => mockAlert(opts),
  conditionCleared: (subject) => mockCleared(subject),
}));

// (some tests try each of the many unusable answers in each state of a bucket)
jest.setTimeout(60_000);

beforeAll(async () => {
  await before({ noConat: true });
}, 60_000);
afterAll(after);

const WEUR = "site-vmhome-weur";
const ENAM = "site-vmhome-enam";
/** a bucket's replies, by path; a number is an HTTP error */
type Replies = Record<string, any>;
let r2: Record<string, Replies>;
let requests: { url: string; init: RequestInit }[];

const good = (name: string, location: string): Replies => ({
  "": {
    name,
    location,
    jurisdiction: "default",
    storage_class: "Standard",
    creation_date: "2026-12-01T00:00:00Z",
  },
  "/lifecycle": {
    rules: [
      {
        id: "Default Multipart Abort Rule",
        enabled: true,
        // (as R2 really answers; its documentation says that there is a prefix)
        conditions: {},
        abortMultipartUploadsTransition: {
          condition: { type: "Age", maxAge: 604800 },
        },
      },
    ],
  },
  "/lock": { rules: [] },
  "/domains/managed": { bucketId: "b", domain: "x.r2.dev", enabled: false },
  "/domains/custom": { domains: [] },
});

beforeEach(async () => {
  await getPool().query("DELETE FROM compute_cloud_volume_buckets");
  mockSettings = {
    r2_account_id: "acct",
    r2_api_token: "TOKEN",
    managed_vm_home_buckets: `weur=${WEUR}, enam=${ENAM}`,
  };
  r2 = { [WEUR]: good(WEUR, "WEUR"), [ENAM]: good(ENAM, "enam") };
  requests = [];
});

const fetch_impl = (async (url: string, init: RequestInit) => {
  requests.push({ url, init });
  const m = /\/accounts\/acct\w*\/r2\/buckets\/([^/]+)(.*)$/.exec(url)!;
  const reply = r2[m[1]] ? r2[m[1]][m[2]] : 404;
  if (reply instanceof Error) throw reply;
  if (reply instanceof Response) return reply;
  return typeof reply === "number"
    ? Response.json(
        { success: false, errors: [{ code: 10006, message: "no" }] },
        { status: reply },
      )
    : Response.json({ success: true, errors: [], result: reply });
}) as typeof fetch;

const check = async () => (await checkCloudHomeBuckets({ fetch_impl }))!;
/** what is wrong with the bucket in Western Europe */
const problems = async () =>
  (await check()).find((b) => b.region === "weur")!.problems;
const place = (vm_region: string | null = "eu-north1") =>
  placeCloudVolume(vm_region);
const refused = async (reason: RegExp, vm_region?: string | null) => {
  const error = await place(vm_region).then(
    () => undefined,
    (err) => err,
  );
  expect(error).toBeInstanceOf(CloudVolumePlacementError);
  expect(error.message).toMatch(reason);
};
/** the row of the bucket in Western Europe */
const result = async () =>
  (
    await getPool().query(
      `SELECT *, checked_at::text AS checked
         FROM compute_cloud_volume_buckets WHERE bucket=$1`,
      [WEUR],
    )
  ).rows[0];
const age = (ms: number) =>
  getPool().query(
    `UPDATE compute_cloud_volume_buckets
        SET checked_at = NOW() - $1 * interval '1 millisecond'`,
    [ms],
  );

test("a bucket that is as required takes new volumes, once checked", async () => {
  await refused(/wasn't checked recently/);
  expect(await check()).toEqual([
    { region: "weur", bucket: WEUR, problems: [] },
    { region: "enam", bucket: ENAM, problems: [] },
  ]);
  expect(await place()).toEqual({ bucket: WEUR, region: "weur" });
  // it only reads
  expect(requests).toHaveLength(10);
  for (const { url, init } of requests) {
    expect(url).toMatch(/^https:\/\/api\.cloudflare\.com\/client\/v4\//);
    expect(init).toMatchObject({
      redirect: "error",
      headers: {
        authorization: "Bearer TOKEN",
        "cf-r2-jurisdiction": "default",
      },
    });
    expect(init.method).toBeUndefined();
  }
});

test("rules that do no harm, or are disabled, or left out", async () => {
  const expire = { condition: { type: "Age", maxAge: 60 } };
  r2[WEUR]["/lock"] = {
    rules: [
      { type: "Indefinite" },
      { type: "Age", maxAgeSeconds: 60 },
      { type: "Date", date: "2028-02-29T23:59:59.5+01:00" },
    ].flatMap((condition, i) => [
      { id: `l${i}`, enabled: false, condition },
      { id: `p${i}`, enabled: false, condition, prefix: "vols/" },
    ]),
  };
  r2[WEUR]["/lifecycle"].rules.push(
    ...[
      { enabled: false, deleteObjectsTransition: expire },
      {
        enabled: false,
        deleteObjectsTransition: {
          condition: { type: "Date", date: "2030-01-01T00:00:00Z" },
        },
        storageClassTransitions: [
          { ...expire, storageClass: "InfrequentAccess" },
        ],
      },
      { storageClassTransitions: [] },
      { abortMultipartUploadsTransition: {} },
      { conditions: { prefix: "vols/" }, somethingNew: null },
    ].map((rule, i) => ({
      id: `r${i}`,
      enabled: true,
      conditions: { prefix: "" },
      ...rule,
    })),
  );
  r2[WEUR]["/domains/custom"] = { domains: [{ domain: "x", enabled: false }] };
  expect(await problems()).toEqual([]);
  r2[WEUR]["/lock"] = {};
  r2[WEUR]["/lifecycle"] = {};
  expect(await problems()).toEqual([]);
});

const condition = { type: "Age", maxAge: 60 };
const lifecycle = (rule: any) => ({ rules: [rule] });
const wrong: [string, string, any, RegExp][] = [
  ["missing", "", 404, /doesn't exist/],
  ["elsewhere", "", { name: WEUR, location: "ENAM" }, /location is ENAM/],
  ["of no location", "", { name: WEUR, location: "" }, /location is unknown/],
  ["another one", "", { name: "x", location: "weur" }, /another bucket/],
  [
    "in another jurisdiction",
    "",
    { name: WEUR, location: "weur", jurisdiction: "eu" },
    /jurisdiction is eu/,
  ],
  [
    "expiring objects",
    "/lifecycle",
    lifecycle({
      id: "x",
      enabled: true,
      deleteObjectsTransition: { condition },
    }),
    /rule x deletes/,
  ],
  [
    "expiring objects under a prefix, by a rule that doesn't say it is on",
    "/lifecycle",
    lifecycle({
      id: "x",
      conditions: { prefix: "vols/" },
      deleteObjectsTransition: { condition },
    }),
    /rule x deletes/,
  ],
  [
    "moving objects",
    "/lifecycle",
    lifecycle({
      id: "x",
      enabled: true,
      storageClassTransitions: [
        { condition, storageClass: "InfrequentAccess" },
      ],
    }),
    /rule x deletes or moves/,
  ],
  [
    "with a rule of a kind we don't know",
    "/lifecycle",
    lifecycle({ id: "x", enabled: true, archiveObjects: { condition } }),
    /rule x/,
  ],
  [
    "locked",
    "/lock",
    lifecycle({
      id: "l",
      enabled: true,
      prefix: "lock/",
      condition: { type: "Age", maxAgeSeconds: 60 },
    }),
    /lock rule/,
  ],
  ["public on r2.dev", "/domains/managed", { enabled: true }, /r2\.dev/],
  ["maybe public on r2.dev", "/domains/managed", {}, /r2\.dev/],
  [
    "public on a domain",
    "/domains/custom",
    { domains: [{ enabled: false }, { enabled: true }] },
    /domain of its own/,
  ],
  [
    "maybe public on a domain",
    "/domains/custom",
    { domains: [{ domain: "x" }] },
    /domain of its own/,
  ],
  ["without a list of domains", "/domains/custom", {}, /domain of its own/],
  [
    "expiring objects, beside a rule that makes no sense",
    "/lifecycle",
    { rules: [true, { id: "x", deleteObjectsTransition: { condition } }] },
    /rule x deletes/,
  ],
  [
    "with a rule that may do anything",
    "/lifecycle",
    lifecycle({ id: "x", enabled: true, archiveObjects: [] }),
    /rule x/,
  ],
  [
    "elsewhere, with a name that makes no sense",
    "",
    { name: [WEUR], location: "ENAM" },
    /location is ENAM/,
  ],
  [
    "expiring objects, by a rule that makes no sense otherwise",
    "/lifecycle",
    lifecycle({
      id: 5,
      enabled: "yes",
      conditions: { prefix: 42 },
      deleteObjectsTransition: { condition },
      storageClassTransitions: {},
    }),
    /rule 5 deletes/,
  ],
  [
    "moving objects, beside a deletion that makes no sense",
    "/lifecycle",
    lifecycle({
      id: "x",
      enabled: true,
      deleteObjectsTransition: [],
      storageClassTransitions: [{ condition }, 42],
    }),
    /rule x deletes or moves/,
  ],
  [
    "locked, beside a rule that makes no sense",
    "/lock",
    { rules: [42, {}] },
    /lock rule/,
  ],
];
test.each(wrong)("a bucket %s is refused", async (_, path, reply, reason) => {
  await check();
  r2[WEUR][path] = reply;
  expect(await problems()).toEqual([expect.stringMatching(reason)]);
  // also right after a good check, and not replaced by one farther away
  await refused(reason);
  expect(await place("us-central1")).toEqual({ bucket: ENAM, region: "enam" });
  // put right
  r2[WEUR] = good(WEUR, "weur");
  await check();
  expect((await place()).bucket).toBe(WEUR);
});

/** conditions in another form than documented; `age` is the name of its seconds */
const oddConditions = (age: string) => [
  42,
  null,
  "Age",
  [],
  {},
  { type: "Age" },
  { type: "Age", [age]: "604800" },
  { type: "Age", [age]: 0.5 },
  { type: "Age", [age]: -1 },
  { type: "Age", [age]: null },
  { type: "age", [age]: 60 },
  { [age]: 60 },
  { type: "Date" },
  { type: "Date", date: 5 },
  { type: "Date", date: "soon" },
  { type: "Date", date: "2030" },
  { type: "Date", date: "2030-01-01T00:00:00" },
  { type: "Date", date: "2030-13-01T00:00:00Z" },
  // (Date.parse takes these for March 2, March 1 and the next day)
  { type: "Date", date: "2030-02-30T00:00:00Z" },
  { type: "Date", date: "2030-02-29T12:00:00+01:00" },
  { type: "Date", date: "2030-01-01T24:00:00Z" },
  { type: "Date", date: "2030-01-01T23:60:00Z" },
  { type: "Date", date: "2030-01-01T00:00:00+24:00" },
  { type: "Forever" },
];

/** a harmless lifecycle rule, but for one part in another form than documented */
const oddRules = [
  { id: undefined },
  { id: null },
  { id: 5 },
  { enabled: undefined },
  { enabled: "no" },
  { enabled: null },
  { conditions: undefined },
  { conditions: 5 },
  { conditions: null },
  { conditions: [] },
  { conditions: { prefix: 42 } },
  { conditions: { prefix: null } },
  { conditions: { prefix: [""] } },
  { abortMultipartUploadsTransition: [] },
  { deleteObjectsTransition: [] },
  { deleteObjectsTransition: [{ condition }] },
  { deleteObjectsTransition: null },
  { deleteObjectsTransition: "never" },
  { storageClassTransitions: {} },
  { storageClassTransitions: { condition } },
  { storageClassTransitions: null },
  { storageClassTransitions: [42] },
  { storageClassTransitions: [[]] },
  ...[
    ...oddConditions("maxAge"),
    { type: "Date", date: "2030-01-01T00:00:00Z" },
    { type: "Indefinite" },
  ].map((condition) => ({
    abortMultipartUploadsTransition: { condition },
  })),
  // also one that is off
  { enabled: false, conditions: { prefix: 42 } },
  { enabled: false, deleteObjectsTransition: [] },
  ...[...oddConditions("maxAge"), { type: "Indefinite" }].flatMap(
    (condition) => [
      { enabled: false, deleteObjectsTransition: { condition } },
      {
        enabled: false,
        storageClassTransitions: [
          { condition, storageClass: "InfrequentAccess" },
        ],
      },
    ],
  ),
  ...[
    { condition },
    { storageClass: "InfrequentAccess" },
    { condition, storageClass: 5 },
    { condition, storageClass: "Standard" },
  ].map((transition) => ({
    enabled: false,
    storageClassTransitions: [transition],
  })),
].map((odd) => ({
  id: "x",
  enabled: true,
  conditions: { prefix: "" },
  ...odd,
}));

/** the same for a lock rule that is off (one that is on is a problem anyway) */
const oddLocks = [
  { id: undefined },
  { id: 5 },
  { prefix: 42 },
  { prefix: null },
  { condition: undefined },
  ...oddConditions("maxAgeSeconds").map((condition) => ({ condition })),
  { condition: { type: "Age", maxAge: 60 } },
].map((odd) => ({
  id: "l",
  enabled: false,
  condition: { type: "Indefinite" },
  ...odd,
}));

/** answers that say nothing, not even that nothing is wrong */
const unusable: [string, () => any][] = [
  // the bucket itself, but for one part in another form than documented
  ...[
    { name: undefined },
    { name: [WEUR] },
    { location: undefined },
    { location: null },
    { location: ["WEUR"] },
    { location: { name: "WEUR" } },
    { jurisdiction: null },
    { jurisdiction: ["default"] },
  ].map((odd): [string, () => any] => [
    "",
    () => ({ ...good(WEUR, "weur")[""], ...odd }),
  ]),
  ...oddRules.map((rule): [string, () => any] => [
    "/lifecycle",
    () => lifecycle(rule),
  ]),
  ...oddLocks.map((rule): [string, () => any] => [
    "/lock",
    () => lifecycle(rule),
  ]),
  ["", () => 500],
  ["", () => 403],
  ["", () => new Error("no network")],
  ["", () => null],
  ["", () => [good(WEUR, "weur")[""]]],
  ["/lifecycle", () => 404],
  ["/lock", () => 500],
  ["/domains/managed", () => 500],
  ["/domains/managed", () => [{ enabled: false }]],
  ["/domains/custom", () => 500],
  ["/domains/custom", () => []],
  // not as documented, though R2 calls it a success
  ...["/lifecycle", "/lock"].flatMap((path) =>
    [
      null,
      true,
      "none",
      [],
      [{ rules: [] }],
      { rules: null },
      { rules: {} },
      { rules: "none" },
      { rules: [null] },
      { rules: [true] },
      { rules: [42] },
      { rules: [[]] },
      { rules: [{ id: "x", enabled: false }, "x"] },
      // no rules, but something else
      { items: [] },
    ].map((reply): [string, () => any] => [path, () => reply]),
  ),
  // a failure, though it comes with an answer
  ["/lock", () => Response.json({ success: false, result: { rules: [{}] } })],
  [
    "/lock",
    () =>
      Response.json(
        { success: true, result: { rules: [{}] } },
        { status: 500 },
      ),
  ],
];

test("an answer that says nothing makes no bucket good: neither a new one nor a bad one", async () => {
  for (const [path, reply] of unusable) {
    const label = `${path} ${JSON.stringify(reply())}`;
    // never checked before
    await getPool().query("DELETE FROM compute_cloud_volume_buckets");
    r2[WEUR] = { ...good(WEUR, "weur"), [path]: reply() };
    expect([label, await problems()]).toEqual([label, undefined]);
    await refused(/wasn't checked recently/);
    // known to be bad: it stays so, also if what was wrong isn't there any more
    r2[WEUR] = { ...good(WEUR, "weur"), "/domains/managed": { enabled: true } };
    await check();
    r2[WEUR] = { ...good(WEUR, "weur"), [path]: reply() };
    expect([label, await problems()]).toEqual([label, undefined]);
    await refused(/r2\.dev/);
    // until all of it is read again
    r2[WEUR] = good(WEUR, "weur");
    expect(await problems()).toEqual([]);
    expect((await place()).bucket).toBe(WEUR);
  }
});

test("a problem that was found counts at once, whatever can't be read before or after it", async () => {
  const bad: Replies = {
    "": { name: WEUR, location: "ENAM" },
    "/lifecycle": lifecycle({
      id: "x",
      enabled: true,
      conditions: { prefix: "" },
      deleteObjectsTransition: { condition },
    }),
    "/lock": lifecycle({
      id: "l",
      enabled: true,
      condition: { type: "Indefinite" },
    }),
    "/domains/managed": { enabled: true },
    "/domains/custom": { domains: [{ enabled: true }] },
  };
  for (const path of Object.keys(bad)) {
    for (const failing of Object.keys(bad)) {
      if (failing === path) continue;
      // good until now
      r2[WEUR] = good(WEUR, "weur");
      await check();
      expect((await place()).bucket).toBe(WEUR);
      r2[WEUR] = { ...good(WEUR, "weur"), [path]: bad[path], [failing]: 500 };
      const [weur, enam] = await check();
      expect(weur).toEqual({
        region: "weur",
        bucket: WEUR,
        problems: [expect.any(String)],
        unread: [expect.stringContaining(`${failing || "/"}: 500`)],
      });
      await refused(new RegExp(weur.problems![0].slice(0, 20)));
      // the other bucket was checked all the same
      expect(enam.problems).toEqual([]);
    }
  }
  // one that is gone has no other problems
  const { [WEUR]: gone, ...others } = r2;
  r2 = others;
  expect((await check())[0]).toEqual({
    region: "weur",
    bucket: WEUR,
    problems: ["it doesn't exist"],
  });
  r2[WEUR] = gone;
  await check();
  // the rest of it fails too: still bad
  r2[WEUR] = Object.fromEntries(Object.keys(bad).map((path) => [path, 500]));
  expect((await check())[0].unread).toHaveLength(5);
  await refused(/wrong|domain/);
  r2[WEUR] = good(WEUR, "weur");
  await check();
  expect((await place()).bucket).toBe(WEUR);
});

test("one that can't be read keeps its last result, until that expires", async () => {
  await check();
  await age(BUCKET_CHECK_MAX_AGE_MS - 60_000);
  const last = await result();
  for (const [path, reply] of unusable) {
    r2[WEUR] = { ...good(WEUR, "weur"), [path]: reply() };
    // the other one is still checked
    expect(await check()).toEqual([
      {
        region: "weur",
        bucket: WEUR,
        unread: [expect.stringContaining(`${path || "/"}: `)],
      },
      { region: "enam", bucket: ENAM, problems: [] },
    ]);
    expect(await result()).toEqual(last);
    expect((await place()).bucket).toBe(WEUR);
  }
  await getPool().query(
    `UPDATE compute_cloud_volume_buckets
        SET checked_at = checked_at - interval '2 minutes' WHERE bucket=$1`,
    [WEUR],
  );
  await refused(/wasn't checked recently/);
  expect((await place("us-central1")).bucket).toBe(ENAM);
});

test("a problem counts beside an answer in another form than documented", async () => {
  for (const [path, reply] of unusable) {
    if (path === "/domains/managed") continue;
    r2[WEUR] = good(WEUR, "weur");
    await check();
    r2[WEUR] = {
      ...good(WEUR, "weur"),
      "/domains/managed": { enabled: true },
      [path]: reply(),
    };
    expect((await check())[0]).toEqual({
      region: "weur",
      bucket: WEUR,
      problems: [expect.stringMatching(/r2\.dev/)],
      unread: [expect.any(String)],
    });
    await refused(/r2\.dev/);
  }
});

test("one check at a time: what a slow one sees last isn't lost to a later one", async () => {
  let second: unknown = "none";
  let asked = 0;
  const [weur] = (await checkCloudHomeBuckets({
    fetch_impl: (async (url: string, init: RequestInit) => {
      if (second === "none") {
        // started later, it would have seen a good bucket
        second = await checkCloudHomeBuckets({ fetch_impl });
        asked = requests.length;
        r2[WEUR]["/domains/custom"] = { domains: [{ enabled: true }] };
      }
      return await fetch_impl(url, init);
    }) as typeof fetch,
  }))!;
  expect(second).toBeUndefined();
  expect(asked).toBe(0);
  expect(weur.problems).toEqual([expect.stringMatching(/domain of its own/)]);
  await refused(/domain of its own/);
  // it is over: the next one runs
  r2[WEUR] = good(WEUR, "weur");
  mockSettings.managed_vm_home_buckets = `weur=${WEUR}`;
  expect(await check()).toHaveLength(1);
  expect((await place()).bucket).toBe(WEUR);
});

test("a check that lost its lock doesn't replace a newer result", async () => {
  let stored = false;
  await checkCloudHomeBuckets({
    fetch_impl: (async (url: string, init: RequestInit) => {
      if (!stored) {
        stored = true;
        await getPool().query(
          `INSERT INTO compute_cloud_volume_buckets
             (bucket, account_id, region, problems, checked_at)
           VALUES ($1, 'acct', 'weur', '["newer"]', NOW() + interval '1 second')`,
          [WEUR],
        );
      }
      return await fetch_impl(url, init);
    }) as typeof fetch,
  });
  await refused(/newer/);
  await getPool().query("DELETE FROM compute_cloud_volume_buckets");
  await check();
  expect((await place()).bucket).toBe(WEUR);
});

test("a result counts only for the account and the location it was checked for", async () => {
  await check();
  mockSettings.r2_account_id = "acct2";
  await refused(/wasn't checked recently/);
  mockSettings.r2_account_id = "acct";
  mockSettings.managed_vm_home_buckets = `eeur=${WEUR}`;
  await refused(/wasn't checked recently/);
  // checked again for what the list says now
  expect((await check())[0].problems).toEqual(["its location is WEUR"]);
  await refused(/location is WEUR/);
});

test("a new volume goes to the listed bucket nearest to the VM", async () => {
  await check();
  for (const [vm_region, region] of [
    ["eu-north1", "weur"],
    ["eu-west1", "weur"],
    ["uk-south1", "weur"],
    ["me-west1", "weur"],
    ["NORWAY-1", "weur"],
    ["us-central1", "enam"],
    ["us-west1", "enam"],
    ["CANADA-1", "enam"],
    ["US-1", "enam"],
    // (only the start of a name counts: it isn't looked up)
    ["us-unknown", "enam"],
  ]) {
    expect([vm_region, (await place(vm_region)).region]).toEqual([
      vm_region,
      region,
    ]);
  }
  // never a guess: its place is for good
  for (const unknown of [null, "", "mars-1"]) {
    await refused(/can't tell where/, unknown);
  }
});

test("the order of the list makes no difference", async () => {
  await check();
  const near = async () => {
    const found: string[] = [];
    for (const region of [
      "eu-north1",
      "asia-east1",
      "australia-1",
      "us-west1",
    ]) {
      found.push((await place(region)).bucket);
    }
    return found;
  };
  const before = await near();
  expect(before).toEqual([WEUR, WEUR, ENAM, ENAM]);
  mockSettings.managed_vm_home_buckets = `enam=${ENAM} weur=${WEUR}`;
  expect(await near()).toEqual(before);
});

test("without a list, or with a wrong one, nothing is checked or placed", async () => {
  await check();
  requests = [];
  mockSettings.managed_vm_home_buckets = "";
  expect(await check()).toEqual([]);
  await refused(/no bucket is configured/);
  mockSettings.managed_vm_home_buckets = `weur=${WEUR}, enam`;
  await expect(check()).rejects.toThrow("not region=bucket: enam");
  await expect(place()).rejects.toThrow("not region=bucket: enam");
  mockSettings.managed_vm_home_buckets = `weur=${WEUR}`;
  mockSettings.r2_api_token = "";
  await expect(check()).rejects.toThrow("API token");
  expect(requests).toEqual([]);
});

/** the stored results are older by this much */
const makeOlder = async (ms: number, bucket?: string) =>
  await getPool().query(
    `UPDATE compute_cloud_volume_buckets
        SET checked_at = checked_at - $1 * interval '1 millisecond'
      WHERE $2::text IS NULL OR bucket=$2`,
    [ms, bucket ?? null],
  );
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("checking when it is due", () => {
  const run = async () => {
    requests = [];
    await checkCloudHomeBucketsWhenDue({ fetch_impl });
    return requests.length > 0;
  };

  it("checks every hour", async () => {
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    await makeOlder(59 * MINUTE);
    expect(await run()).toBe(false);
    await makeOlder(2 * MINUTE);
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
  });

  it("checks at once if a bucket was just listed, or the account or location changed", async () => {
    mockSettings.managed_vm_home_buckets = `weur=${WEUR}`;
    await run();
    mockSettings.managed_vm_home_buckets = `weur=${WEUR}, enam=${ENAM}`;
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    mockSettings.r2_account_id = "acct2";
    expect(await run()).toBe(true);
    mockSettings.managed_vm_home_buckets = `eeur=${WEUR}, enam=${ENAM}`;
    expect(await run()).toBe(true);
  });

  it("does nothing on a site without buckets", async () => {
    mockSettings = {};
    expect(await run()).toBe(false);
  });
});

describe("telling admins", () => {
  let now: number;
  let clock: jest.SpyInstance;
  beforeEach(async () => {
    now = Date.now();
    clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    await check();
    await alertCloudHomeBuckets(); // (forgets what earlier tests left)
    mockAlert.mockClear();
    mockCleared.mockClear();
  });
  afterEach(() => clock.mockRestore());

  it("says nothing while all is as required, or without buckets", async () => {
    expect(await alertCloudHomeBuckets()).toEqual([]);
    mockSettings = {};
    expect(await alertCloudHomeBuckets()).toEqual([]);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockCleared).toHaveBeenCalledTimes(2);
  });

  it("tells at once of a bucket that isn't as required", async () => {
    r2[WEUR]["/domains/managed"].enabled = true;
    await check();
    const wrong = await alertCloudHomeBuckets();
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatch(new RegExp(`^${WEUR}: .`));
    expect(mockAlert.mock.calls[0][0].body).toContain(wrong[0]);
    expect(mockCleared).not.toHaveBeenCalled();
  });

  it("tells of a bucket without a complete check for 3 hours, but not before a check could run", async () => {
    await makeOlder(3 * HOUR - MINUTE, ENAM);
    expect(await alertCloudHomeBuckets()).toEqual([]);
    now += 16 * MINUTE;
    expect(await alertCloudHomeBuckets()).toEqual([]);
    await makeOlder(2 * MINUTE, ENAM);
    expect(await alertCloudHomeBuckets()).toEqual([]);
    now += 14 * MINUTE;
    expect(await alertCloudHomeBuckets()).toEqual([]);
    now += MINUTE;
    const line = `${ENAM}: not checked completely for more than 3 hours`;
    expect(await alertCloudHomeBuckets()).toEqual([line]);
    // a check clears it, and the time counts anew
    await check();
    expect(await alertCloudHomeBuckets()).toEqual([]);
    await makeOlder(4 * HOUR, ENAM);
    expect(await alertCloudHomeBuckets()).toEqual([]);
  });

  it("tells of a bucket that was never checked", async () => {
    await getPool().query("DELETE FROM compute_cloud_volume_buckets");
    expect(await alertCloudHomeBuckets()).toEqual([]);
    now += 15 * MINUTE;
    expect(await alertCloudHomeBuckets()).toHaveLength(2);
  });

  it("tells of a list that can't be read", async () => {
    mockSettings.managed_vm_home_buckets = "nowhere=x";
    const wrong = await alertCloudHomeBuckets();
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatch(/^managed_vm_home_buckets: /);
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });
});
