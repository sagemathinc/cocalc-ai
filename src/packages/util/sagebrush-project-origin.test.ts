import { createHash } from "node:crypto";
import {
  isValidSagebrushOriginsSetting,
  sagebrushOriginsParent,
  sagebrushProjectLabel,
  sagebrushProjectOrigin,
} from "./sagebrush-project-origin";

const PROJECT = "252d2640-3c43-49b0-bc34-7aa215908f38";

// Reference: RFC 4648 base32 (lowercase, no padding) of node's sha256.
function referenceLabel(project_id: string): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = createHash("sha256").update(project_id, "utf8").digest();
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    out += alphabet[parseInt(bits.slice(i, i + 5), 2)];
  }
  return `p-${out.slice(0, 26)}`;
}

describe("sagebrush project origin", () => {
  it("derives p-<26 base32 chars> from sha256(project_id)", () => {
    const label = sagebrushProjectLabel(PROJECT);
    expect(label).toMatch(/^p-[a-z2-7]{26}$/);
    expect(label).toBe(referenceLabel(PROJECT));
    expect(sagebrushProjectLabel(PROJECT)).toBe(label);
    expect(
      sagebrushProjectLabel("00000000-0000-4000-8000-000000000000"),
    ).not.toBe(label);
  });

  it("builds the origin under the configured parent domain", () => {
    expect(sagebrushProjectOrigin(PROJECT, " SagebrushUserContent.com ")).toBe(
      `https://${referenceLabel(PROJECT)}.sagebrushusercontent.com`,
    );
  });

  it("is off when the setting is blank (the kill switch) or not a plain hostname", () => {
    for (const value of [
      "",
      "  ",
      undefined,
      null,
      "https://sagebrushusercontent.com",
      "sagebrushusercontent.com/",
      "sagebrushusercontent.com:443",
      "localhost",
      "*.sagebrush.space",
      "bad_label.sagebrush.space",
    ]) {
      expect(sagebrushOriginsParent(value)).toBeUndefined();
      expect(sagebrushProjectOrigin(PROJECT, value)).toBeUndefined();
    }
  });

  it("accepts a blank setting or a hostname, and rejects anything else", () => {
    expect(isValidSagebrushOriginsSetting("")).toBe(true);
    expect(isValidSagebrushOriginsSetting("sagebrushusercontent.com")).toBe(
      true,
    );
    expect(
      isValidSagebrushOriginsSetting("https://sagebrushusercontent.com"),
    ).toBe(false);
    expect(isValidSagebrushOriginsSetting("localhost")).toBe(false);
  });
});
