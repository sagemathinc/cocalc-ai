import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parsePodmanCreatePrefix,
  PODMAN_OPTIONS_VERSION,
  PODMAN_VERB_OPTIONS,
} from "./create-options";

describe("podman create/run options", () => {
  it("the tables are redone when the bundle's Podman changes", () => {
    const script = readFileSync(
      join(__dirname, "build-runtime-bundle.sh"),
      "utf8",
    );
    expect(
      /PODMAN_VERSION="\$\{PODMAN_VERSION:-([^}]+)\}"/.exec(script)?.[1],
    ).toBe(PODMAN_OPTIONS_VERSION);
  });

  it("--runtime is a root flag that create and run accept", () => {
    for (const verb of ["create", "run"] as const) {
      expect(PODMAN_VERB_OPTIONS[verb].longValue.has("--runtime")).toBe(true);
      expect(PODMAN_VERB_OPTIONS[verb].longBoolean.has("--runtime")).toBe(
        false,
      );
    }
  });

  it("finds the image and the options before it", () => {
    expect(
      parsePodmanCreatePrefix(
        [
          "create",
          "-it",
          "-eA=1",
          "-w",
          "/x",
          "--rm",
          "--name=n",
          "img",
          "--runtime",
          "y",
        ],
        1,
        "create",
      ),
    ).toEqual({
      image: 7,
      options: [
        { name: "-i", index: 1 },
        { name: "-t", index: 1 },
        { name: "-e", value: "A=1", index: 2 },
        { name: "-w", value: "/x", index: 3 },
        { name: "--rm", index: 5 },
        { name: "--name", value: "n", index: 6 },
      ],
    });
  });

  it("can't read: unknown, missing value, --, -, no image", () => {
    for (const args of [
      ["create", "--nope", "img"],
      ["create", "--name"],
      ["create", "--", "img"],
      ["create", "-", "img"],
      ["create", "-e"],
      ["create", "--rm"],
      ["create", "-X", "img"],
    ])
      expect(parsePodmanCreatePrefix(args, 1, "create")).toBeUndefined();
    // run-only options are not create's
    expect(
      parsePodmanCreatePrefix(["create", "--detach", "img"], 1, "create"),
    ).toBeUndefined();
    expect(
      parsePodmanCreatePrefix(["run", "--detach", "img"], 1, "run")?.image,
    ).toBe(2);
  });
});
