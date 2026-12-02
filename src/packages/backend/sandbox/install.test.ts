/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { SPEC } from "./install";

describe("sandbox tool install scripts", () => {
  it("installs Blit at the path checked by the installer", () => {
    const script = SPEC.blit.script();
    expect(script).toContain(
      `install -m 0755 "$tmp/bin/blit" "${SPEC.blit.path}"`,
    );
  });

  it("installs xwayland-satellite at the path checked by the installer", () => {
    const script = SPEC.xwaylandSatellite.script();
    expect(script).toContain(
      `bin/xwayland-satellite" "${SPEC.xwaylandSatellite.path}"`,
    );
  });

  it("verifies all upstream Codex binaries before replacing installed files", () => {
    const script = SPEC.codex.script();
    expect(script).toContain(
      "https://github.com/openai/codex/releases/download/rust-v0.173.0/",
    );
    expect(script).toMatch(
      /codex-(?:x86_64|aarch64)-unknown-linux-musl\.tar\.gz/,
    );
    expect(script).toMatch(
      /codex-code-mode-host-(?:x86_64|aarch64)-unknown-linux-musl\.tar\.gz/,
    );
    expect(script).toMatch(
      /bwrap-(?:x86_64|aarch64)-unknown-linux-musl\.tar\.gz/,
    );
    expect(script).toContain("codex-resources/bwrap");
    expect(script).toContain("sha256sum -c -");
    expect(script.match(/sha256sum -c -/g)).toHaveLength(9);
    expect(script).toContain("tar -xzOf");
    expect(script).not.toContain("sagemathinc/codex");
    expect(script).toContain(
      "https://raw.githubusercontent.com/openai/codex/fcff6f6317b59220fa4a928b10c8f75cc706960d/LICENSE",
    );
    expect(script).toContain("codex-rs/vendor/bubblewrap/COPYING");
    expect(script).toContain("share/licenses/codex/NOTICE");
    expect(script).toContain("share/licenses/codex/SOURCE");
    expect(script).toMatch(/chmod 0644 "[^"]*share\/licenses\/codex\/SOURCE"/);
    expect(script.lastIndexOf("sha256sum -c -")).toBeLessThan(
      script.indexOf("mv "),
    );
    expect(script).toContain(
      `mv \"${SPEC.codex.path}.tmp\" \"${SPEC.codex.path}\"`,
    );
  });
});
