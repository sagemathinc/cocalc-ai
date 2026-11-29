import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostRuntimeUidMode } from "@cocalc/project-runner/run/podman-launch";
import { parseEnvFile } from "./daemon";

// The runtime uid mode as project-host reads it from its env files
// (project-host.env, then project-host.local.env, which wins). bootstrap.py's
// project-exec helper must read the same mode from the same files: the table
// is shared with server/cloud/bootstrap/bootstrap.test.py, which runs the
// helper on each case.
describe("the runtime uid mode from the env files (shared with project-exec)", () => {
  const cases: {
    name: string;
    base: string | null;
    local: string | null;
    mode: string;
  }[] = JSON.parse(
    readFileSync(
      join(__dirname, "../server/cloud/bootstrap/project-exec-mode-cases.json"),
      "utf8",
    ),
  );

  it("the table covers every mode", () => {
    expect(new Set(cases.map((c) => c.mode))).toEqual(
      new Set(["keep-id", "separate", "invalid"]),
    );
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const env = {
      ...(c.base == null ? {} : parseEnvFile(c.base)),
      ...(c.local == null ? {} : parseEnvFile(c.local)),
    };
    expect(hostRuntimeUidMode(env).state).toBe(c.mode);
  });
});
