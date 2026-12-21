import {
  is_https_or_loopback_url,
  sessionLimitSettingsError,
  site_settings_conf,
} from "./site-defaults";

describe("sagebrush_origin", () => {
  const conf = site_settings_conf.sagebrush_origin;
  const valid = conf.valid as (val: string) => boolean;

  test("is off unless a site turns it on", () => {
    // Showing a board sends the file to this origin, so a site must choose
    // it; cocalc.ai sets https://sagebrush.space in its site settings.
    expect(conf.default).toBe("");
    expect(valid("")).toBe(true);
  });

  test("must be https, or http on this computer", () => {
    expect(valid("https://sagebrush.space")).toBe(true);
    expect(valid(" https://dev.sagebrush.space ")).toBe(true);
    expect(valid("http://localhost:8907")).toBe(true);
    expect(valid("http://127.0.0.1:8907")).toBe(true);
    expect(valid("http://[::1]:8907")).toBe(true);
    expect(valid("http://sagebrush.space")).toBe(false);
    expect(valid("http://localhost.example.com")).toBe(false);
    expect(valid("ftp://sagebrush.space")).toBe(false);
    expect(valid("javascript:alert(1)")).toBe(false);
    expect(valid("not a url")).toBe(false);
    expect(is_https_or_loopback_url("")).toBe(false);
  });
});

describe("sign-in session limits", () => {
  const valid = site_settings_conf.session_idle_timeout_days.valid as (
    val: string,
  ) => boolean;

  test("are whole days from 1 to 365", () => {
    expect(valid("1")).toBe(true);
    expect(valid("365")).toBe(true);
    expect(valid("0")).toBe(false);
    expect(valid("366")).toBe(false);
    expect(valid("2.5")).toBe(false);
    expect(valid("x")).toBe(false);
    expect(site_settings_conf.session_max_lifetime_days.valid).toBe(valid);
  });

  test("keep the idle timeout at most the maximum lifetime", () => {
    const check = (idle: string, max: string) =>
      sessionLimitSettingsError({
        session_idle_timeout_days: idle,
        session_max_lifetime_days: max,
      });
    expect(check("14", "60")).toBeUndefined();
    expect(check("60", "60")).toBeUndefined();
    expect(check("90", "60")).toMatch(/at most its maximum lifetime/);
    expect(check("14", "400")).toMatch(/from 1 to 365/);
  });
});

describe("nebius_spot_headroom_percent (#684)", () => {
  const conf = site_settings_conf.nebius_spot_headroom_percent;
  const valid = conf.valid as (val: string) => boolean;

  test("defaults to 20% and accepts 0 to 200", () => {
    expect(conf.default).toBe("20");
    for (const value of ["0", "20", "35.5", "200"]) {
      expect(valid(value)).toBe(true);
    }
  });

  test("rejects values the cap computation would silently ignore", () => {
    for (const value of ["-1", "200.1", "1000", "abc"]) {
      expect(valid(value)).toBe(false);
    }
  });
});

describe("commercial_receivables_uk_vat_number", () => {
  const valid = site_settings_conf.commercial_receivables_uk_vat_number
    .valid as (val: string) => boolean;

  test("is off unless set", () => {
    expect(
      site_settings_conf.commercial_receivables_uk_vat_number.default,
    ).toBe("");
    expect(valid("")).toBe(true);
    expect(valid("  ")).toBe(true);
  });

  test("accepts the HMRC formats, with or without group spaces", () => {
    for (const value of [
      "GB123456789",
      "GB 123 4567 89",
      " GB 123 4567 89 ",
      "GB123456789012",
      "GB 123 4567 89 012",
      "GBGD123",
      "GBGD 123",
      "GBHA456",
      "GB HA 456",
    ]) {
      expect(valid(value)).toBe(true);
    }
  });

  test("rejects anything else", () => {
    for (const value of [
      "123456789",
      "gb123456789",
      "GB12345678",
      "GB1234567890",
      "GB  123456789",
      "GBXX123",
      "GBGD1234",
      "DE123456789",
      "GB 123 4567 89\nInjected line",
      "GB 123 4567 89 – x",
    ]) {
      expect(valid(value)).toBe(false);
    }
  });
});
