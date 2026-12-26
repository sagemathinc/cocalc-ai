import { SCHEMA } from "./types";
import "./site-settings";
import {
  course_retention_switch,
  site_settings_conf,
  unfunded_deletion_switch,
} from "./site-defaults";
import { EXTRAS } from "./site-settings-extras";

const queryMock = jest.fn();
const ID = "6f1c1b0e-5a0e-4f0e-9d3a-0f6a5a1b2c3d";

describe("site_settings admin masking", () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it("masks secret values and sets is_set", async () => {
    queryMock.mockImplementationOnce(({ cb }) => {
      cb(undefined, {
        rows: [
          { name: "stripe_secret_key", value: "sk_test_123", readonly: false },
          { name: "help_email", value: "help@example.com", readonly: false },
          { name: "conat_password", value: "", readonly: false },
          ...[`yes ${ID}`, "yes", "no"].map((value) => ({
            name: "compute_vm_course_retention_enabled",
            value,
            readonly: false,
          })),
        ],
      });
    });

    const handler = SCHEMA.site_settings.user_query?.get?.instead_of_query;
    expect(typeof handler).toBe("function");

    const result: any = await new Promise((resolve, reject) => {
      handler?.(
        { _query: queryMock },
        { query: { name: null }, multi: false, options: [] },
        (err, rows) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(rows);
        },
      );
    });

    // on only with an id, which the page doesn't show
    expect(
      result
        .filter(({ name }) => name === "compute_vm_course_retention_enabled")
        .map(({ value }) => value),
    ).toEqual(["yes", "no", "no"]);

    const byName = Object.fromEntries(result.map((row) => [row.name, row]));
    expect(byName.stripe_secret_key.value).toBe("");
    expect(byName.stripe_secret_key.is_set).toBe(true);
    expect(byName.help_email.value).toBe("help@example.com");
    expect(byName.help_email.is_set).toBe(false);
    expect(byName.conat_password.value).toBe("");
    expect(byName.conat_password.is_set).toBe(false);
  });
});

describe("how long course disks are kept", () => {
  const {
    compute_vm_course_retention_enabled: enabled,
    compute_vm_course_retention_days: days,
    compute_vm_course_retention_alert_usd: usd,
  } = EXTRAS;
  const valid = ({ valid }: (typeof EXTRAS)[keyof typeof EXTRAS], value) =>
    (valid as (value) => boolean)(value);

  it("is off by default", () => {
    expect(enabled.default).toBe("no");
    expect(enabled.to_val!(enabled.default)).toBe("no");
  });

  it("is on only with the id of that turning on", () => {
    expect(course_retention_switch(`yes ${ID}`)).toBe(ID);
    expect(enabled.to_val!(`yes ${ID}`)).toBe(`yes ${ID}`);
    for (const bad of [
      ...["yes", "true", "no", "", ID, "yes 1", `no ${ID}`, `yes ${ID} `],
      ...[true, null, undefined],
    ]) {
      expect(course_retention_switch(bad)).toBeUndefined();
      expect(enabled.to_val!(bad as string)).toBe("no");
    }
  });

  it("deletes unfunded disks unless that is turned off", () => {
    const { to_val, default: standard } = EXTRAS.compute_vm_unfunded_deletion;
    for (const [value, on, stored] of [
      [standard, "", "yes"],
      ["", "", "yes"],
      [undefined, "", "yes"],
      ["true", "", "yes"],
      [`yes ${ID}`, ID, `yes ${ID}`],
      ["no", null, "no"],
      [`no ${ID}`, null, "no"],
      ["yes 1", null, "no"],
    ] as [string, string | null, string][]) {
      expect(unfunded_deletion_switch(value)).toBe(on);
      expect(to_val!(value)).toBe(stored);
    }
  });

  it("takes only plain decimal numbers", () => {
    for (const good of ["7", "30", " 365 ", 30]) {
      expect(valid(days, good)).toBe(true);
      expect(days.to_val!(good as string)).toBe(Number(good));
    }
    for (const bad of [
      ...[
        "",
        "6",
        "366",
        "7.5",
        "-30",
        "+30",
        "0x7",
        "0b111",
        "1e1",
        "30 days",
      ],
      ...[[7], ["30"], true, null, undefined, {}, NaN, Infinity],
    ])
      expect(valid(days, bad)).toBe(false);
    for (const good of ["25", "0.5", 2.5]) expect(valid(usd, good)).toBe(true);
    for (const bad of ["", "0", "0x19", [25], "1e2", "25 USD", ".5", null])
      expect(valid(usd, bad)).toBe(false);
    for (const { to_val } of [days, usd])
      for (const bad of ["0x7", [7], "7 days", "1e1"])
        expect(to_val!(bad as string)).toBeNaN();
  });
});

describe("the most that a cloud /home adds in a day", () => {
  it("is a whole decimal number: what only begins with one isn't 0, no limit", () => {
    const { managed_vm_home_max_added_gb_per_day: gb } = EXTRAS;
    const valid = gb.valid as (value) => boolean;
    expect(gb.to_val!(gb.default)).toBe(1000);
    for (const good of ["0", "5", " 2.5 ", 1000]) {
      expect(valid(good)).toBe(true);
      expect(gb.to_val!(good as string)).toBe(Number(good));
    }
    for (const bad of [
      ...["0oops", "0 GB", "5xyz", "0x10", "1e3", "0,5", "1000 GB"],
      ...["", "-5", ".5", "x", null, undefined, [0], NaN, Infinity],
    ]) {
      expect(valid(bad)).toBe(false);
      expect(gb.to_val!(bad as string)).toBeNaN();
    }
  });
});

describe("dangerous project-host provider settings", () => {
  it("keeps self-host creation visibly opt-in", () => {
    const setting = site_settings_conf.project_hosts_self_host_alpha_enabled;

    expect(setting.default).toBe("no");
    expect(setting.hidden).not.toBe(true);
    expect(setting.group).toBe("Compute / Project Hosts");
    expect(setting.subgroup).toBe("Enable Providers");
  });
});

describe("site-funded Codex model setting", () => {
  it("accepts every model with an exact funded price", () => {
    const setting = EXTRAS.site_funded_codex_model;
    expect(setting.default).toBe("gpt-6-luna");
    expect(typeof setting.valid).toBe("function");

    const valid = setting.valid as (value: string) => boolean;
    expect(valid("gpt-6-luna")).toBe(true);
    expect(valid("gpt-5.6-luna")).toBe(true);
    expect(valid("gpt-6-sol")).toBe(false);
  });
});
