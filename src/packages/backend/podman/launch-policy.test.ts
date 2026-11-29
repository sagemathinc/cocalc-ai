import {
  checkPodmanLaunch,
  PodmanLaunchRefused,
  podmanExecTarget,
  podmanLaunchVerb,
  setPodmanPinnedRuntime,
  setPodmanQuarantine,
  withPinnedRuntime,
} from "./launch-policy";
import { mintPodmanLaunchPolicy } from "./launch-policy-mint";
import { PodmanLaunchPolicy } from "./launch-policy";

const KEEP_ID = ["--userns=keep-id:uid=2001,gid=2001", "--user", "2001:2001"];

const policy = (
  verb: "create" | "run" | "exec" | "build",
  usernsArgs: string[] = KEEP_ID,
  container?: string,
) => mintPodmanLaunchPolicy({ kind: "codex", verb, usernsArgs, container });

describe("podmanLaunchVerb", () => {
  it("finds the verb after global options, and container/image forms", () => {
    expect(podmanLaunchVerb(["run", "x"])).toBe("run");
    expect(podmanLaunchVerb(["--log-level=debug", "create", "x"])).toBe(
      "create",
    );
    expect(podmanLaunchVerb(["--log-level", "debug", "exec", "c", "ls"])).toBe(
      "exec",
    );
    expect(podmanLaunchVerb(["container", "run", "x"])).toBe("run");
    expect(podmanLaunchVerb(["image", "build", "."])).toBe("build");
    expect(podmanLaunchVerb(["buildx", "build", "."])).toBe("build");
    for (const args of [
      ["ps", "-a"],
      ["rm", "-f", "x"],
      ["start", "--attach", "x"],
      ["unshare", "cat", "/proc/self/uid_map"],
      ["inspect", "x"],
      [],
    ])
      expect(podmanLaunchVerb(args)).toBeUndefined();
  });
});

describe("checkPodmanLaunch", () => {
  it("lets other verbs through without a policy", () => {
    expect(() => checkPodmanLaunch(["ps", "-a"], undefined)).not.toThrow();
  });

  it("refuses a launch without a policy, or with one for another verb", () => {
    expect(() =>
      checkPodmanLaunch(["run", ...KEEP_ID, "x"], undefined),
    ).toThrow(/needs a launch policy/);
    expect(() =>
      checkPodmanLaunch(["run", ...KEEP_ID, "x"], policy("create")),
    ).toThrow(/policy for create/);
  });

  it("refuses a policy that wasn't minted by the gate", () => {
    expect(
      () => new (PodmanLaunchPolicy as any)(Symbol("fake"), { verb: "run" }),
    ).toThrow(/minted only by the launch gate/);
    // an object that only claims the prototype is not a policy
    const fake = Object.create(PodmanLaunchPolicy.prototype);
    Object.assign(fake, { verb: "run", usernsArgs: [] });
    expect(() => checkPodmanLaunch(["run", "x"], fake)).toThrow(
      /needs a launch policy/,
    );
  });

  it("allows exactly the policy's user namespace flags, once, contiguously", () => {
    expect(() =>
      checkPodmanLaunch(
        ["create", "--name", "a", ...KEEP_ID, "img"],
        policy("create"),
      ),
    ).not.toThrow();
    for (const args of [
      // missing
      ["create", "--name", "a", "img"],
      // split
      ["create", KEEP_ID[0], "--name", "a", KEEP_ID[1], KEEP_ID[2], "img"],
      // twice
      ["create", ...KEEP_ID, ...KEEP_ID, "img"],
      // extra flags beside them
      ["create", ...KEEP_ID, "--userns=host", "img"],
      ["create", ...KEEP_ID, "--uidmap", "0:0:1", "img"],
      ["create", ...KEEP_ID, "--gidmap=0:0:1", "img"],
      ["create", ...KEEP_ID, "-u", "0", "img"],
      ["create", ...KEEP_ID, "--user=0", "img"],
      ["create", ...KEEP_ID, "--subuidname", "x", "img"],
    ])
      expect(() => checkPodmanLaunch(args, policy("create"))).toThrow(
        /user namespace flags/,
      );
  });

  describe("a policy with a runtime binds create/run to exactly that runtime", () => {
    const P = "/usr/local/libexec/cocalc/crun";
    const pinned = (verb: "create" | "run") =>
      mintPodmanLaunchPolicy({
        kind: "project",
        verb,
        usernsArgs: KEEP_ID,
        runtime: P,
      });
    const ok = (verb: "create" | "run", args: string[]) =>
      expect(() =>
        checkPodmanLaunch([verb, ...args], pinned(verb)),
      ).not.toThrow();
    const refused = (verb: "create" | "run", args: string[]) =>
      expect(() =>
        checkPodmanLaunch(
          args[0] === verb ? args : [verb, ...args],
          pinned(verb),
        ),
      ).toThrow(/exactly the launch policy's OCI runtime/);

    for (const verb of ["create", "run"] as const) {
      it(`${verb}: the runtime before the image`, () => {
        ok(verb, [...KEEP_ID, "--runtime", P, "img"]);
        ok(verb, [
          "--runtime",
          P,
          ...KEEP_ID,
          "--name",
          "x",
          "-e",
          "A=1",
          "img",
        ]);
        ok(verb, [...KEEP_ID, `--runtime=${P}`, "img"]);
      });

      it(`${verb}: (a) the runtime only after the image is refused`, () => {
        refused(verb, [...KEEP_ID, "img", "--runtime", P]);
        refused(verb, [...KEEP_ID, "img", `--runtime=${P}`]);
      });

      it(`${verb}: (b) one before the image, another value after it, is allowed`, () => {
        ok(verb, [
          ...KEEP_ID,
          "--runtime",
          P,
          "img",
          "--runtime",
          "/usr/bin/runc",
        ]);
      });

      it(`${verb}: (c) a global --runtime before the verb is refused`, () => {
        expect(() =>
          checkPodmanLaunch(
            [
              "--runtime",
              "/usr/bin/runc",
              verb,
              ...KEEP_ID,
              "img",
              "--runtime",
              P,
            ],
            pinned(verb),
          ),
        ).toThrow(/global option --runtime/);
      });

      it(`${verb}: (d) two in the prefix are refused`, () => {
        refused(verb, [...KEEP_ID, "--runtime", P, "--runtime", P, "img"]);
        refused(verb, [...KEEP_ID, "--runtime", P, `--runtime=${P}`, "img"]);
        refused(verb, [
          "--runtime",
          "/usr/bin/runc",
          ...KEEP_ID,
          "--runtime",
          P,
          "img",
        ]);
      });

      it(`${verb}: (e) a container command containing --runtime is allowed`, () => {
        ok(verb, [
          ...KEEP_ID,
          "--runtime",
          P,
          "img",
          "sh",
          "-c",
          "x --runtime=y",
        ]);
      });

      it(`${verb}: a wrong or missing runtime, or by name, is refused`, () => {
        for (const runtime of [
          [],
          ["--runtime", "crun"],
          ["--runtime", "runc"],
          ["--runtime", "/usr/bin/crun"],
          ["--runtime=/opt/x/crun"],
        ])
          refused(verb, [...KEEP_ID, ...runtime, "img"]);
      });

      it(`${verb}: an unreadable prefix, or a root flag that changes what runs, is refused`, () => {
        for (const extra of [
          ["--mystery"],
          ["--name"],
          ["--"],
          ["-"],
          ["-Z"],
          ["--rm=maybe"],
          ["--conmon", "/tmp/x"],
          ["--runtime-flag", "debug"],
          ["--root", "/tmp/x"],
          ["--remote"],
        ])
          refused(verb, [...KEEP_ID, "--runtime", P, ...extra, "img"]);
        // the value of an option is not an option, and no image at all
        refused(verb, [...KEEP_ID, "--label", "--runtime", "img"]);
        refused(verb, [...KEEP_ID, "--runtime", P]);
      });
    }

    it("without a pinned runtime (keep-id) nothing changes", () => {
      expect(() =>
        checkPodmanLaunch(
          ["create", ...KEEP_ID, "--runtime", "crun", "img"],
          policy("create"),
        ),
      ).not.toThrow();
      expect(() =>
        checkPodmanLaunch(
          ["create", ...KEEP_ID, "img", "--runtime", "x"],
          policy("create"),
        ),
      ).not.toThrow();
    });
  });

  it("an empty policy allows no user namespace flags at all", () => {
    expect(() =>
      checkPodmanLaunch(["run", "--rm", "img"], policy("run", [])),
    ).not.toThrow();
    expect(() =>
      checkPodmanLaunch(["run", "--userns=keep-id", "img"], policy("run", [])),
    ).toThrow(/user namespace flags/);
  });

  it("an exec must target its policy's container", () => {
    const p = policy("exec", ["-u", "2001:2001"], "project-1");
    expect(() =>
      checkPodmanLaunch(["exec", "-u", "2001:2001", "project-1", "ls"], p),
    ).not.toThrow();
    expect(() =>
      checkPodmanLaunch(["exec", "-u", "2001:2001", "codex-2", "ls"], p),
    ).toThrow(/must target/);
  });

  it("binds the exec to its actual container operand, not any argument", () => {
    const p = policy("exec", ["-u", "2001:2001"], "project-1");
    // the allowed name later, as a command argument
    expect(() =>
      checkPodmanLaunch(
        ["exec", "-u", "2001:2001", "other", "sh", "-c", "project-1"],
        p,
      ),
    ).toThrow(/must target/);
    // ... or as an option's value
    expect(() =>
      checkPodmanLaunch(
        ["exec", "-e", "project-1", "-u", "2001:2001", "other", "ls"],
        p,
      ),
    ).toThrow(PodmanLaunchRefused);
    // options whose target can't be bound are refused
    for (const extra of [["--latest"], ["-l"], ["--privileged"], ["-x"]])
      expect(() =>
        checkPodmanLaunch(
          ["exec", ...extra, "-u", "2001:2001", "project-1", "ls"],
          p,
        ),
      ).toThrow(PodmanLaunchRefused);
  });

  it("refuses an extra attached short user option (-u0, -itu0)", () => {
    const p = policy("exec", ["-u", "2001:2001"], "project-1");
    expect(() =>
      checkPodmanLaunch(["exec", "-u", "2001:2001", "project-1", "id"], p),
    ).not.toThrow();
    expect(() =>
      checkPodmanLaunch(
        ["exec", "-it", "-u", "2001:2001", "project-1", "id"],
        p,
      ),
    ).not.toThrow();
    for (const extra of ["-u0", "-itu0", "-du0:0", "-u=0"])
      expect(() =>
        checkPodmanLaunch(
          ["exec", "-u", "2001:2001", extra, "project-1", "id"],
          p,
        ),
      ).toThrow(/didn't come from the launch policy/);
    // and on run, against a keep-id policy
    const r = policy("run");
    expect(() =>
      checkPodmanLaunch(["run", "--rm", ...KEEP_ID, "-itu0", "img"], r),
    ).toThrow(/didn't come from the launch policy/);
    // a value that merely contains a u is not a user option
    expect(() =>
      checkPodmanLaunch(
        ["exec", "-u", "2001:2001", "-eUSER=x", "project-1", "id"],
        p,
      ),
    ).not.toThrow();
  });

  it("finds the exec target through every option form", () => {
    const cases: [string[], string | undefined][] = [
      [["exec", "c", "ls"], "c"],
      [["container", "exec", "-it", "c", "sh"], "c"],
      [["--log-level=debug", "exec", "-e", "A=1", "--env=B=2", "c"], "c"],
      // a global option that isn't allowed: no target
      [["--root", "/r", "exec", "c"], undefined],
      [["exec", "-eA=1", "-u2001", "--workdir", "/w", "-d", "c"], "c"],
      [["exec", "-ie", "A=1", "c"], "c"],
      [["exec", "--interactive", "--user", "0:0", "--", "c", "x"], "c"],
      [["exec", "-u"], undefined],
      [["run", "c"], undefined],
    ];
    for (const [args, target] of cases)
      expect([args, podmanExecTarget(args)]).toEqual([args, target]);
  });

  it("refuses user namespace flags on a verb it doesn't gate, without a policy", () => {
    expect(() =>
      checkPodmanLaunch(["image", "ls", "--userns=host"], undefined),
    ).toThrow(/need a launch policy/);
  });
});

describe("checkPodmanLaunch: allow-lists and placement (podman 5.8.6)", () => {
  const refused = (args: string[], p?: PodmanLaunchPolicy) =>
    expect(() => checkPodmanLaunch(args, p)).toThrow(PodmanLaunchRefused);

  it("refuses any global option but the allowed ones, whatever follows", () => {
    // values that would otherwise be read as the verb, and booleans taken
    // as taking one
    for (const args of [
      ["--out", "X", "run", "img"],
      ["--transient-store", "run", "img"],
      ["--db-backend", "X", "create", "img"],
      ["--cdi-spec-dir", "X", "run", "img"],
      ["-H", "X", "run", "img"],
      ["--registries-conf", "X", "build", "."],
      ["--transient-store", "exec", "other", "id"],
      ["--out", "X", "exec", "other", "id"],
      ["--module", "m.conf", "ps"],
      ["--connection", "c", "ps"],
      ["--root", "/r", "ps"],
    ])
      refused(args);
    expect(() =>
      checkPodmanLaunch(["--log-level=debug", "ps", "-a"], undefined),
    ).not.toThrow();
    expect(() => checkPodmanLaunch(["--version"], undefined)).not.toThrow();
  });

  it("refuses every verb that isn't allowed, launch-capable ones included", () => {
    for (const args of [
      ["kube", "play", "x.yaml"],
      ["play", "kube", "x.yaml"],
      ["container", "runlabel", "install", "img"],
      ["container", "clone", "--run", "c"],
      ["container", "restore", "--import", "c.tar"],
      ["system", "service", "--time=0"],
      ["healthcheck", "run", "c"],
      ["compose", "up"],
      ["pod", "create"],
    ])
      refused(args);
    for (const args of [
      ["ps", "-a"],
      ["rm", "-f", "c"],
      ["container", "exists", "c"],
      ["image", "inspect", "i"],
      ["system", "migrate"],
      ["unshare", "cat", "/proc/self/uid_map"],
    ])
      expect(() => checkPodmanLaunch(args, undefined)).not.toThrow();
  });

  it("requires the policy's flags before the image (not in the container's command)", () => {
    const p = policy("run");
    expect(() =>
      checkPodmanLaunch(
        [
          "run",
          "--runtime",
          "/r/crun",
          "--cgroups=disabled",
          "--rm",
          ...KEEP_ID,
          "img",
        ],
        p,
      ),
    ).not.toThrow();
    // after the image: podman would hand them to the container's command
    refused(["run", "img", ...KEEP_ID], p);
    refused(["run", "--rm", "img", ...KEEP_ID, "sh"], p);
    // an unknown option before them can't be shown not to be the image
    refused(["run", "--mystery", "img", ...KEEP_ID], p);
  });

  it("refuses sharing a pid namespace or a pod on a launch", () => {
    const p = policy("run");
    for (const extra of [
      ["--pid=host"],
      ["--pid", "host"],
      ["--pidns=host"],
      ["--pod=x"],
      ["--pod", "x"],
      ["--pod-id-file=/f"],
      ["--pod-id-file", "/f"],
    ]) {
      // before or after the policy's flags
      refused(["run", ...KEEP_ID, ...extra, "img"], p);
      refused(["run", "--rm", ...extra, ...KEEP_ID, "img"], p);
    }
    // --pids-limit is not --pid
    expect(() =>
      checkPodmanLaunch(["run", ...KEEP_ID, "--pids-limit=10", "img"], p),
    ).not.toThrow();
  });
});

describe("checkPodmanLaunch: every --userns* option is a user namespace flag", () => {
  it("refuses build's --userns-uid-map and friends that the policy didn't give", () => {
    const b = mintPodmanLaunchPolicy({
      kind: "rootfs-build",
      verb: "build",
      usernsArgs: [],
    });
    for (const flag of [
      "--userns-uid-map=0:1:1",
      "--userns-gid-map=0:1:1",
      "--userns-uid-map-user=u",
      "--userns-gid-map-group=g",
    ]) {
      expect(() => checkPodmanLaunch(["build", flag, "."], b)).toThrow(
        PodmanLaunchRefused,
      );
      expect(() =>
        checkPodmanLaunch(["build", flag.split("=")[0], "x", "."], b),
      ).toThrow(PodmanLaunchRefused);
    }
  });
});

describe("the OCI runtime quarantine", () => {
  afterEach(() => setPodmanQuarantine([]));
  const q = "project-11111111-2222-4333-8444-555555555555";
  const refusedWhileHeld = [
    ["rm", "-f", q],
    ["rm", "-f", "project-another"],
    ["stop", "--latest"],
    ["rm", "-l"],
    ["kill", "--cidfile", "/tmp/cid"],
    ["rm", "-f", "0123456789ab"],
    ["stop", "--all"],
    ["rm", "-a"],
    ["start", q],
    ["wait", q],
    ["container", "stop", q],
    ["container", "inspect", q],
    ["system", "migrate"],
    ["images"],
    ["pull", "img"],
    ["unshare", "true"],
  ];
  const reads = [
    ["ps", "-a"],
    ["inspect", q],
    ["logs", q],
    ["logs", "-l"],
  ];

  for (const unknown of [false, true]) {
    it(`while ${unknown ? "the quarantine is unknown" : "a container is held"}, only ps, inspect and logs run, for every container`, () => {
      setPodmanQuarantine(unknown ? [] : [q], { unknown });
      for (const args of refusedWhileHeld)
        expect(() => checkPodmanLaunch(args, undefined)).toThrow(
          /OCI runtime mismatch/,
        );
      expect(() =>
        checkPodmanLaunch(["create", ...KEEP_ID, "img"], policy("create")),
      ).toThrow(/OCI runtime mismatch/);
      for (const args of reads)
        expect(() => checkPodmanLaunch(args, undefined)).not.toThrow();
    });
  }

  it("cleared, everything is as before", () => {
    setPodmanQuarantine([q]);
    setPodmanQuarantine([]);
    for (const args of [
      ["rm", "-f", q],
      ["system", "migrate"],
      ["stop", "--all"],
    ])
      expect(() => checkPodmanLaunch(args, undefined)).not.toThrow();
  });
});

describe("the pinned runtime on start and exec (separate hosts)", () => {
  const P = "/usr/local/libexec/cocalc/crun";
  const c = "project-11111111-2222-4333-8444-555555555555";
  const execPolicy = () => policy("exec", ["-u", "2001"], c);
  afterEach(() => setPodmanPinnedRuntime(undefined));

  it("unpinned (keep-id), every argv is unchanged and a global --runtime is refused", () => {
    for (const args of [
      ["start", c],
      ["exec", "-u", "2001", c, "ls"],
      ["create", ...KEEP_ID, "img"],
      ["rm", "-f", c],
    ])
      expect(withPinnedRuntime(args)).toEqual(args);
    expect(() =>
      checkPodmanLaunch(["--runtime", P, "start", c], undefined),
    ).toThrow(/global option --runtime/);
  });

  it("pinned, start and exec get --runtime P in front; nothing else changes", () => {
    setPodmanPinnedRuntime(P);
    expect(withPinnedRuntime(["start", c])).toEqual([
      "--runtime",
      P,
      "start",
      c,
    ]);
    expect(withPinnedRuntime(["container", "start", c])).toEqual([
      "--runtime",
      P,
      "container",
      "start",
      c,
    ]);
    expect(withPinnedRuntime(["exec", "-u", "2001", c, "ls"])).toEqual([
      "--runtime",
      P,
      "exec",
      "-u",
      "2001",
      c,
      "ls",
    ]);
    for (const args of [
      ["create", ...KEEP_ID, "img"],
      ["run", ...KEEP_ID, "img"],
      ["rm", "-f", c],
      ["stop", c],
      ["ps", "-a"],
    ])
      expect(withPinnedRuntime(args)).toEqual(args);
    // one already there is not added twice
    expect(withPinnedRuntime(["--runtime", P, "start", c])).toEqual([
      "--runtime",
      P,
      "start",
      c,
    ]);
    expect(() =>
      checkPodmanLaunch(withPinnedRuntime(["start", c]), undefined),
    ).not.toThrow();
    expect(() =>
      checkPodmanLaunch(
        withPinnedRuntime(["exec", "-u", "2001", c, "ls"]),
        execPolicy(),
      ),
    ).not.toThrow();
  });

  it("pinned, any other global --runtime is refused", () => {
    setPodmanPinnedRuntime(P);
    for (const args of [
      ["--runtime", "/usr/bin/runc", "start", c],
      ["--runtime", P, "--runtime", P, "start", c],
      [`--runtime=${P}`, "start", c],
      ["--runtime", P, "rm", "-f", c],
      ["--runtime", P, "stop", c],
    ])
      expect(() => checkPodmanLaunch(args, undefined)).toThrow(/global option/);
    // create and run take the runtime from their policy, never globally
    expect(() =>
      checkPodmanLaunch(
        ["--runtime", P, "create", ...KEEP_ID, "img"],
        policy("create"),
      ),
    ).toThrow(/global option --runtime/);
  });
});
