/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import {
  execFile as realExecFile,
  spawn as realSpawn,
} from "node:child_process";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import {
  MANAGED_POLICY_MESSAGE,
  PROJECT_SECRET_MESSAGE,
  claudeInProjectBackgroundWorkScript,
  claudeInProjectScript,
  claudeInProjectStopScript,
  claudeManagedPolicyCheck,
  claudeProjectSecretCheck,
  superviseInProjectProcess,
  claudeProjectsKey,
  launchClaudeInProject,
  migrateClaudeSession,
} from "./claude-subscription-in-project";
import { createProjectCliTokenLease } from "../codex/codex-project";
import { startProviderRelaySession } from "../codex/site-funded-proxy";
import { getClaudeSubscriptionCredential } from "./claude-subscription-registry";
import { CredentialRevokedError } from "./credential-http-relay";
import {
  getAnthropicAccountCredential,
  touchAnthropicAccountCredential,
} from "./anthropic-credential-relay";
import { startClaudeRestrictedEgress } from "./claude-restricted-egress";
import { localPath } from "@cocalc/project-runner/run/filesystem";
import { podmanEnv } from "@cocalc/backend/podman/env";
import {
  getSessionInstructionsVersion,
  setSessionInstructionsVersion,
} from "@cocalc/lite/hub/sqlite/acp-session-instructions";

jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process");
  return { ...actual, execFile: jest.fn(), spawn: jest.fn() };
});
jest.mock("@cocalc/lite/hub/sqlite/acp-session-instructions", () => ({
  getSessionInstructionsVersion: jest.fn(),
  setSessionInstructionsVersion: jest.fn(),
}));
jest.mock("../codex/codex-project", () => ({
  createProjectCliTokenLease: jest.fn(),
  ensureProjectContainerRunning: jest.fn(async () => {}),
  applyProjectRuntimeCliEnv: jest.fn(),
  resolveProjectRuntimeApiUrl: () => "http://project-hub",
  pushPodmanEnv: (args: string[], env: Record<string, string>) => {
    const spawnEnv: Record<string, string> = {};
    for (const key in env) {
      if (/(KEY|TOKEN|SECRET|PASSWORD|PROXY)/i.test(key)) {
        args.push("-e", key);
        spawnEnv[key] = env[key];
      } else args.push("-e", `${key}=${env[key]}`);
    }
    return spawnEnv;
  },
}));
jest.mock("../codex/site-funded-proxy", () => ({
  startProviderRelaySession: jest.fn(),
}));
jest.mock("./claude-subscription-registry", () => ({
  getClaudeSubscriptionCredential: jest.fn(),
}));
jest.mock("./anthropic-credential-relay", () => ({
  getAnthropicAccountCredential: jest.fn(),
  touchAnthropicAccountCredential: jest.fn(),
}));
jest.mock("./claude-restricted-egress", () => ({
  startClaudeRestrictedEgress: jest.fn(),
}));
jest.mock("./claude-subscription-token", () => ({
  claudeSubscriptionToken: (payload: string) =>
    payload.startsWith("token:") ? payload.slice(6) : undefined,
}));
jest.mock("@cocalc/project-runner/run/filesystem", () => ({
  localPath: jest.fn(),
}));
jest.mock("@cocalc/project-runner/run/podman", () => ({
  PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS: jest.requireActual(
    "@cocalc/project-runner/run/podman",
  ).PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS,
  projectPoolPodmanLauncher: () =>
    require("@cocalc/backend/podman/launcher-mint").mintPodmanLauncher(
      "podman",
      [],
    ),
}));
jest.mock("@cocalc/backend/podman/env", () => ({
  podmanEnv: () => ({
    PATH: "/opt/cocalc/container-runtime/current/bin:/usr/bin:/bin",
    CONTAINERS_CONF_OVERRIDE:
      "/opt/cocalc/container-runtime/current/etc/containers/containers.conf",
    XDG_RUNTIME_DIR: "/run/user/2001",
  }),
}));

const run = promisify(
  jest.requireActual("node:child_process").execFile as typeof realExecFile,
);

const projectId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";
const credentialId = "33333333-3333-4333-8333-333333333333";
const otherCredentialId = "44444444-4444-4444-8444-444444444444";
const sessionId = "55555555-5555-4555-8555-555555555555";
const REAL_TOKEN = "sk-ant-oat01-REAL-subscription-token";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-in-project-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  jest.clearAllMocks();
});

describe("claudeProjectsKey", () => {
  it("matches Claude Code's directory naming", () => {
    expect(claudeProjectsKey("/home/user")).toBe("-home-user");
    expect(claudeProjectsKey("/tmp/k w.x_y/sub")).toBe("-tmp-k-w-x-y-sub");
    expect(claudeProjectsKey("/workspace")).toBe("-workspace");
  });
});

describe("migrateClaudeSession", () => {
  const old = (cred: string) =>
    join(
      root,
      ".local/share/cocalc/claude-sessions",
      accountId,
      cred,
      "-workspace",
    );
  const target = () => join(root, ".claude/projects/-home-user");

  it("copies a controller session and its directory into ~/.claude", async () => {
    await mkdir(join(old(credentialId), sessionId, "subagents"), {
      recursive: true,
    });
    await writeFile(join(old(credentialId), `${sessionId}.jsonl`), "line\n");
    await writeFile(
      join(old(credentialId), sessionId, "subagents", "a.jsonl"),
      "sub\n",
    );
    const opts = {
      projectHome: root,
      accountId,
      sessionId,
      cwd: "/home/user",
    };
    expect(await migrateClaudeSession(opts)).toBe("migrated");
    expect(await readFile(join(target(), `${sessionId}.jsonl`), "utf8")).toBe(
      "line\n",
    );
    expect(
      await readFile(join(target(), sessionId, "subagents", "a.jsonl"), "utf8"),
    ).toBe("sub\n");
    // Once there, it is Claude Code's: never copied over again.
    await writeFile(join(old(credentialId), `${sessionId}.jsonl`), "older\n");
    expect(await migrateClaudeSession(opts)).toBe("present");
    expect(await readFile(join(target(), `${sessionId}.jsonl`), "utf8")).toBe(
      "line\n",
    );
  });

  it("reports a session it cannot find", async () => {
    expect(
      await migrateClaudeSession({
        projectHome: root,
        accountId,
        sessionId,
        cwd: "/home/user",
      }),
    ).toBe("missing");
  });

  it("refuses a session found under two subscriptions", async () => {
    for (const cred of [credentialId, otherCredentialId]) {
      await mkdir(old(cred), { recursive: true });
      await writeFile(join(old(cred), `${sessionId}.jsonl`), cred);
    }
    await expect(
      migrateClaudeSession({
        projectHome: root,
        accountId,
        sessionId,
        cwd: "/home/user",
      }),
    ).rejects.toThrow(/Ambiguous Claude transcript/);
  });

  it("does not follow a symlinked target", async () => {
    await mkdir(old(credentialId), { recursive: true });
    await writeFile(join(old(credentialId), `${sessionId}.jsonl`), "line\n");
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await mkdir(join(root, ".claude"));
    await symlink(elsewhere, join(root, ".claude/projects"));
    await expect(
      migrateClaudeSession({
        projectHome: root,
        accountId,
        sessionId,
        cwd: "/home/user",
      }),
    ).rejects.toThrow();
    await expect(
      lstat(join(elsewhere, "-home-user", `${sessionId}.jsonl`)),
    ).rejects.toThrow();
  });

  it("rejects ids that are not UUIDs", async () => {
    await expect(
      migrateClaudeSession({
        projectHome: root,
        accountId,
        sessionId: "../x",
        cwd: "/home/user",
      }),
    ).rejects.toThrow(/Invalid/);
  });
});

describe("in-project scripts", () => {
  // The start script up to the adapter: the skill link and the pid file.
  const prelude = (pidFile: string) =>
    claudeInProjectScript(pidFile).replace(/\nexec [^\n]*$/, "\nexit 0");

  it("links the CoCalc skill, replacing only an empty leftover directory", async () => {
    const home = join(root, "home");
    await mkdir(join(home, ".claude/skills/cocalc"), { recursive: true });
    const pid = join(root, "pid");
    await run("/bin/sh", ["-c", prelude(pid)], {
      env: { HOME: home, PATH: process.env.PATH },
    });
    expect(await readlink(join(home, ".claude/skills/cocalc"))).toBe(
      "/opt/cocalc/project-bundle/skills/cocalc",
    );
    expect((await readFile(pid, "utf8")).trim()).toMatch(/^\d+ \d+$/);
    // Running again keeps the link.
    await run("/bin/sh", ["-c", prelude(pid)], {
      env: { HOME: home, PATH: process.env.PATH },
    });
    expect(await readlink(join(home, ".claude/skills/cocalc"))).toBe(
      "/opt/cocalc/project-bundle/skills/cocalc",
    );
  });

  it("keeps the project's own cocalc skill", async () => {
    const home = join(root, "home");
    const own = join(home, ".claude/skills/cocalc");
    await mkdir(own, { recursive: true });
    await writeFile(join(own, "SKILL.md"), "mine");
    await run("/bin/sh", ["-c", prelude(join(root, "pid"))], {
      env: { HOME: home, PATH: process.env.PATH },
    });
    expect((await lstat(own)).isDirectory()).toBe(true);
    expect(await readFile(join(own, "SKILL.md"), "utf8")).toBe("mine");
  });

  it("does not let a project API key reach Claude Code", () => {
    expect(claudeInProjectScript("/tmp/p")).toContain(
      "unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN",
    );
  });

  it("with an account API key, keeps the project's keys and tokens from Claude Code", () => {
    expect(
      claudeInProjectScript("/tmp/p", undefined, {
        credential: "account-api-key",
      }),
    ).toContain("unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("with the project's own key, gives Claude Code the project secret, or refuses", async () => {
    const home = join(root, "home");
    const secrets = join(root, "secrets");
    await mkdir(home, { recursive: true });
    await mkdir(secrets, { recursive: true });
    const script = claudeInProjectScript(join(root, "pid"), undefined, {
      credential: "project-secret",
      secretsRoot: secrets,
    }).replace(
      /\nexec [^\n]*$/,
      '\necho "key=$ANTHROPIC_API_KEY auth=${ANTHROPIC_AUTH_TOKEN-unset} oauth=${CLAUDE_CODE_OAUTH_TOKEN-unset}"',
    );
    const start = async () => {
      try {
        const { stdout } = await run("/bin/sh", ["-c", script], {
          env: {
            HOME: home,
            PATH: process.env.PATH,
            ANTHROPIC_API_KEY: "from-image",
            ANTHROPIC_AUTH_TOKEN: "token-from-image",
            CLAUDE_CODE_OAUTH_TOKEN: "oauth-from-image",
          },
        });
        return stdout.trim();
      } catch (err) {
        return (err as { code?: number }).code;
      }
    };
    // missing, empty, or too large: refused
    expect(await start()).toBe(79);
    await writeFile(join(secrets, "ANTHROPIC_API_KEY"), " \n");
    expect(await start()).toBe(79);
    await writeFile(join(secrets, "ANTHROPIC_API_KEY"), "x".repeat(16385));
    expect(await start()).toBe(79);
    // the secret, trimmed, wins over the image's environment, and no other
    // Claude credential from it is left to override it or go along with it
    await writeFile(join(secrets, "ANTHROPIC_API_KEY"), "sk-ant-project\n");
    expect(await start()).toBe("key=sk-ant-project auth=unset oauth=unset");
  });

  it("does not pass on settings-location overrides", () => {
    expect(claudeInProjectScript("/tmp/p")).toContain(
      "unset CLAUDE_CODE_MANAGED_SETTINGS_PATH CLAUDE_CODE_REMOTE_SETTINGS_PATH CLAUDE_CODE_MOCK_REMOTE_SETTINGS CLAUDE_CODE_MANAGED_CONFIG_PREFETCH",
    );
  });

  describe("refuses a Claude Code managed policy before the adapter starts", () => {
    // the start script up to the adapter, with the policy root in `root`
    const start = async (policy: string) => {
      const home = join(root, "home");
      await mkdir(home, { recursive: true });
      const pid = join(root, "pid");
      const script = claudeInProjectScript(pid, policy).replace(
        /\nexec [^\n]*$/,
        "\nexit 0",
      );
      const code = await run("/bin/sh", ["-c", script], {
        env: { HOME: home, PATH: process.env.PATH },
      }).then(
        () => 0,
        (error) => error.code,
      );
      const started = await lstat(pid).then(
        () => true,
        () => false,
      );
      return { code, started };
    };
    const policy = () => join(root, "etc-claude-code");

    it("starts when there is none", async () => {
      expect(await start(policy())).toEqual({ code: 0, started: true });
    });

    it("refuses a policy created after the launch preflight passed", async () => {
      await run("/bin/sh", ["-c", claudeManagedPolicyCheck(policy())]);
      await mkdir(policy());
      expect(await start(policy())).toEqual({ code: 78, started: false });
    });

    it.each([
      ["an empty policy directory", async () => {}],
      [
        "an unknown file in the policy directory",
        async (p: string) => writeFile(join(p, "README"), ""),
      ],
      [
        "managed-settings.json",
        async (p: string) => writeFile(join(p, "managed-settings.json"), "{}"),
      ],
      [
        "an empty managed-settings.d",
        async (p: string) => mkdir(join(p, "managed-settings.d")),
      ],
      [
        "a managed-settings.d entry",
        async (p: string) => {
          await mkdir(join(p, "managed-settings.d"));
          await writeFile(join(p, "managed-settings.d/10-x.json"), "{}");
        },
      ],
      [
        "managed-mcp.json",
        async (p: string) => writeFile(join(p, "managed-mcp.json"), "{}"),
      ],
      [
        "a symlinked managed-settings.json",
        async (p: string) => {
          await writeFile(join(root, "elsewhere.json"), "{}");
          await symlink(
            join(root, "elsewhere.json"),
            join(p, "managed-settings.json"),
          );
        },
      ],
      [
        "a dangling managed-settings.json symlink",
        async (p: string) =>
          symlink(join(root, "missing.json"), join(p, "managed-settings.json")),
      ],
      [
        "a dangling managed-settings.d symlink",
        async (p: string) =>
          symlink(join(root, "missing.d"), join(p, "managed-settings.d")),
      ],
    ])("%s", async (_name, plant) => {
      await mkdir(policy());
      await plant(policy());
      expect(await start(policy())).toEqual({ code: 78, started: false });
    });

    it.each([
      [
        "a symlinked policy directory",
        async () => {
          await mkdir(join(root, "real"));
          await symlink(join(root, "real"), policy());
        },
      ],
      [
        "a dangling policy directory symlink",
        async () => symlink(join(root, "missing"), policy()),
      ],
      ["a file at the policy path", async () => writeFile(policy(), "{}")],
    ])("%s", async (_name, plant) => {
      await plant();
      expect(await start(policy())).toEqual({ code: 78, started: false });
    });
  });

  const startTimeFn = claudeInProjectScript("/tmp/p")
    .split("\n")
    .find((line) => line.startsWith("st() "))!;
  const startOf = async (pid: number) => {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  };

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("stop ends the adapter's whole process tree", async () => {
    const pidFile = join(root, "pid");
    const childFile = join(root, "child");
    // A stand-in adapter (its command line names claude-agent-acp) that
    // starts a grandchild ignoring TERM.
    const fake = jest.requireActual("node:child_process")
      .spawn as typeof realSpawn;
    const adapter = fake(
      "/bin/sh",
      [
        "-c",
        `${startTimeFn}\necho "$$ $(st $$)" > ${pidFile}; exec ${process.execPath} -e 'const c=require("child_process").spawn("/bin/sh",["-c","trap \\"\\" TERM; sleep 60 & echo $! > ${childFile}; wait"],{stdio:"ignore"}); setInterval(()=>{},1000)' claude-agent-acp`,
      ],
      { stdio: "ignore" },
    );
    try {
      let grandchild = 0;
      for (let i = 0; i < 100 && !grandchild; i++) {
        await new Promise((r) => setTimeout(r, 50));
        grandchild = parseInt(
          await readFile(childFile, "utf8").catch(() => ""),
        );
      }
      expect(grandchild).toBeGreaterThan(0);
      const [adapterPid, adapterStart] = (await readFile(pidFile, "utf8"))
        .trim()
        .split(" ")
        .map(Number);
      expect(adapterStart).toBeGreaterThan(0);
      expect(alive(adapterPid)).toBe(true);
      await run("/bin/sh", ["-c", claudeInProjectStopScript(pidFile)]);
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(grandchild)).toBe(false);
      expect(adapter.exitCode !== null || adapter.signalCode !== null).toBe(
        true,
      );
    } finally {
      adapter.kill("SIGKILL");
    }
  }, 20_000);

  describe("the agent's jobs", () => {
    // A stand-in adapter (its command line names claude-agent-acp) in a run
    // marked like the launcher's: an MCP server of its own (node), a shell
    // still running a command (as a background Bash call keeps it), and a
    // job whose shell exited (`cmd &`), reparented away from the adapter.
    // each start its own run, so an earlier test's leftovers never count
    const start = async () => {
      const RUN = randomUUID();
      const pidFile = join(root, "pid");
      const script = join(root, "adapter.js");
      await writeFile(
        script,
        `const { spawn } = require("child_process");
const fs = require("fs");
const dir = ${JSON.stringify(root)};
spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
  .on("spawn", function () { fs.writeFileSync(dir + "/mcp", String(this.pid)); });
// an own process whose environ the probe can read (node's is not: it has
// file capabilities, so it is not dumpable)
spawn("sleep", ["60"], { stdio: "ignore" })
  .on("spawn", function () { fs.writeFileSync(dir + "/ownsleep", String(this.pid)); });
const shell = spawn("/bin/sh", ["-c", "sleep 60; true"], { stdio: "ignore" });
fs.writeFileSync(dir + "/shell", String(shell.pid));
spawn("/bin/sh", ["-c", "sleep 60 & echo $! > " + dir + "/job; exit 0"], { stdio: "ignore" });
setInterval(() => {}, 1000);
`,
      );
      const fake = jest.requireActual("node:child_process")
        .spawn as typeof realSpawn;
      const adapter = fake(
        "/bin/sh",
        [
          "-c",
          `${startTimeFn}\necho "$$ $(st $$)" > ${pidFile}; exec ${process.execPath} ${script} claude-agent-acp`,
        ],
        { stdio: "ignore", env: { ...process.env, COCALC_AGENT_RUN: RUN } },
      );
      const pidOf = async (name: string) => {
        for (let i = 0; i < 100; i++) {
          const pid = parseInt(
            await readFile(join(root, name), "utf8").catch(() => ""),
          );
          if (pid > 0) return pid;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw Error(`no ${name}`);
      };
      const pids = {
        mcp: await pidOf("mcp"),
        ownSleep: await pidOf("ownsleep"),
        shell: await pidOf("shell"),
        job: await pidOf("job"),
      };
      const adapterPid = parseInt(await readFile(pidFile, "utf8"));
      const cleanup = () => {
        // the shell's own command too, which killing the shell would orphan
        try {
          jest
            .requireActual("node:child_process")
            .execFileSync("pkill", ["-KILL", "-P", `${pids.shell}`]);
        } catch {}
        for (const pid of [adapterPid, ...Object.values(pids)])
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
      };
      return { pidFile, adapter, adapterPid, pids, cleanup, run: RUN };
    };
    const probe = async (pidFile: string, runId: string) =>
      (
        await run("/bin/sh", [
          "-c",
          claudeInProjectBackgroundWorkScript(pidFile, runId),
        ])
      ).stdout.trim();

    it("finds a running job, also once reparented, and none when they end", async () => {
      const { pidFile, pids, cleanup, run: runId } = await start();
      try {
        // the precondition this test relies on: an own process whose
        // environment the probe can read, carrying this run's marker (if it
        // were unreadable, a probe counting own processes would go unseen)
        const ownEnv = (
          await readFile(`/proc/${pids.ownSleep}/environ`, "utf8")
        )
          .split("\0")
          .filter((entry) => entry.startsWith("COCALC_AGENT_RUN="));
        expect(ownEnv).toEqual([`COCALC_AGENT_RUN=${runId}`]);
        expect(await probe(pidFile, runId)).toBe("busy");
        // another run's marker is not this one's
        expect(
          await probe(pidFile, "99999999-2222-4333-8444-555555555555"),
        ).toBe("idle");
        // the shell's command, then the shell: both done
        await run("pkill", ["-KILL", "-P", `${pids.shell}`]).catch(() => {});
        try {
          // the shell may already have exited once its command was killed
          process.kill(pids.shell, "SIGKILL");
        } catch (err: any) {
          if (err?.code !== "ESRCH") throw err;
        }
        for (let i = 0; i < 50 && alive(pids.shell); i++)
          await new Promise((r) => setTimeout(r, 20));
        expect(alive(pids.shell)).toBe(false);
        expect(alive(pids.job)).toBe(true);
        expect(await probe(pidFile, runId)).toBe("busy"); // the reparented job
        process.kill(pids.job, "SIGKILL");
        // killed processes leave the process table asynchronously
        let state = "busy";
        for (let i = 0; i < 100 && state !== "idle"; i++) {
          await new Promise((r) => setTimeout(r, 50));
          state = await probe(pidFile, runId);
        }
        // the agent's own processes (its MCP servers, one of them with a
        // readable environ carrying the marker) are no job
        expect(alive(pids.mcp)).toBe(true);
        expect(alive(pids.ownSleep)).toBe(true);
        expect(state).toBe("idle");
      } finally {
        cleanup();
      }
    }, 20_000);

    it("between turns, stop ends the agent and leaves its jobs running", async () => {
      const { pidFile, adapterPid, pids, cleanup } = await start();
      try {
        await run("/bin/sh", [
          "-c",
          claudeInProjectStopScript(pidFile, { jobs: false }),
        ]);
        await new Promise((r) => setTimeout(r, 200));
        expect(alive(adapterPid)).toBe(false);
        expect(alive(pids.mcp)).toBe(false);
        expect(alive(pids.ownSleep)).toBe(false);
        expect(alive(pids.shell)).toBe(true);
        expect(alive(pids.job)).toBe(true);
      } finally {
        cleanup();
      }
    }, 20_000);

    it("during a turn, stop ends the commands the agent is running too", async () => {
      const { pidFile, adapterPid, pids, cleanup } = await start();
      try {
        await run("/bin/sh", ["-c", claudeInProjectStopScript(pidFile)]);
        await new Promise((r) => setTimeout(r, 200));
        expect(alive(adapterPid)).toBe(false);
        expect(alive(pids.mcp)).toBe(false);
        expect(alive(pids.shell)).toBe(false);
      } finally {
        cleanup();
      }
    }, 20_000);
  });

  it("stop never signals a pid whose start time changed (pid reuse)", async () => {
    const fake = jest.requireActual("node:child_process")
      .spawn as typeof realSpawn;
    // A comm with spaces and parentheses, to exercise the stat parsing.
    const odd = join(root, "x) (y z");
    await copyFile("/bin/sh", odd);
    await chmod(odd, 0o755);
    const other = fake(odd, ["-c", "while :; do sleep 1; done"], {
      stdio: "ignore",
    });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const helpers = claudeInProjectStopScript("/nonexistent")
        .split("\n")
        .filter((line) => /^(st|signal)\(\) /.test(line))
        .join("\n");
      expect(helpers.split("\n")).toHaveLength(2);
      const stat = await readFile(`/proc/${other.pid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const { stdout } = await run("/bin/sh", [
        "-c",
        `${helpers}\nst ${other.pid}`,
      ]);
      expect(stdout.trim()).toBe(start);
      // Recorded with another start time: that pid is now someone else.
      await run("/bin/sh", [
        "-c",
        `${helpers}\nprocs="${other.pid}:${Number(start) + 1}"\nsignal KILL`,
      ]);
      await new Promise((r) => setTimeout(r, 100));
      expect(alive(other.pid!)).toBe(true);
      // The same process: signaled.
      await run("/bin/sh", [
        "-c",
        `${helpers}\nprocs="${other.pid}:${start}"\nsignal KILL`,
      ]);
      await new Promise((r) => setTimeout(r, 100));
      expect(other.exitCode !== null || other.signalCode !== null).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("stop leaves the adapter's pid alone when its start time is not the recorded one", async () => {
    // The recorded adapter exited and its pid now belongs to another process
    // (here: one whose command line would even pass the adapter check).
    const fake = jest.requireActual("node:child_process")
      .spawn as typeof realSpawn;
    const other = fake(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", "claude-agent-acp"],
      { stdio: "ignore" },
    );
    try {
      await new Promise((r) => setTimeout(r, 200));
      const pidFile = join(root, "pid");
      const start = Number(await startOf(other.pid!));
      await writeFile(pidFile, `${other.pid} ${start - 1}\n`);
      await run("/bin/sh", ["-c", claudeInProjectStopScript(pidFile)]);
      expect(alive(other.pid!)).toBe(true);
      // With its own identity it is the adapter, and is stopped.
      await writeFile(pidFile, `${other.pid} ${start}\n`);
      await run("/bin/sh", ["-c", claudeInProjectStopScript(pidFile)]);
      await new Promise((r) => setTimeout(r, 100));
      expect(other.exitCode !== null || other.signalCode !== null).toBe(true);
    } finally {
      other.kill("SIGKILL");
    }
  }, 20_000);

  it("stop leaves a process that is not the adapter alone", async () => {
    const fake = jest.requireActual("node:child_process")
      .spawn as typeof realSpawn;
    const other = fake("sleep", ["30"], { stdio: "ignore" });
    try {
      const pidFile = join(root, "pid");
      await writeFile(pidFile, `${other.pid} ${await startOf(other.pid!)}\n`);
      await run("/bin/sh", ["-c", claudeInProjectStopScript(pidFile)]);
      expect(alive(other.pid!)).toBe(true);
      await expect(lstat(pidFile)).rejects.toThrow();
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("launchClaudeInProject", () => {
  const binding = {
    projectId,
    accountId,
    profile: {
      version: 2,
      kind: "acp",
      executionPolicy: "full-access",
      credentialMode: "project-managed",
      id: "claude-code",
      revision:
        require("@cocalc/util/ai/qualified-harnesses").getQualifiedHarnessCandidate(
          "claude-code",
        ).package.version,
      cwd: "/home/user/work",
    },
    credential: {
      mode: "account-subscription",
      provider: "anthropic",
      credentialId,
    },
  } as any;
  const conversation = { path: "a.chat", threadId: "thread-1" };

  let relay: {
    baseUrl: string;
    token: string;
    beginTurn: jest.Mock;
    endTurn: jest.Mock;
    close: jest.Mock;
  };
  let lease: any;
  let child: any;

  beforeEach(() => {
    (localPath as jest.Mock).mockResolvedValue({
      home: root,
      scratch: join(root, "scratch"),
    });
    (getClaudeSubscriptionCredential as jest.Mock).mockResolvedValue({
      payload: `token:${REAL_TOKEN}`,
    });
    relay = {
      baseUrl: "http://host.containers.internal:9301",
      token: "sk-ant-oat01-cocalc-RELAY",
      beginTurn: jest.fn(),
      endTurn: jest.fn(),
      close: jest.fn(),
    };
    (startProviderRelaySession as jest.Mock).mockResolvedValue(relay);
    lease = {
      containerPath: "/tmp/.cocalc-agent-x/token",
      close: jest.fn(async () => {}),
      beginConnectorTurn: jest.fn(),
      endConnectorTurn: jest.fn(),
      applyCliConnectorEnv: jest.fn(),
    };
    (createProjectCliTokenLease as jest.Mock).mockResolvedValue(lease);
    (spawn as unknown as jest.Mock).mockImplementation(() => {
      child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = jest.fn(() => child.emit("close"));
      return child;
    });
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) => cb(null, "", ""),
    );
  });

  it("records each session's instructions where the controller does", async () => {
    // A session moved here from the controller keeps its record: the
    // project's instructions then differ from it and go with the next turn.
    const proc = await launchClaudeInProject(binding, conversation);
    expect(proc.sessionInstructions?.get).toBe(getSessionInstructionsVersion);
    expect(proc.sessionInstructions?.set).toBe(setSessionInstructionsVersion);
    await proc.stop();
  });

  it("execs the adapter in the project with only a relay token", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    expect(proc.subscriptionAuth).toBe("oauth-token");
    // the host's proof for a turn: this binding, the turn's nonce
    await expect(
      proc.hostSubscriptionIdentity!({ nonce: "turn-1" }),
    ).resolves.toEqual({
      kind: "in-project-relay",
      projectId,
      accountId,
      credentialId,
      nonce: "turn-1",
    });
    // the route pinned at the flag-settings tier; never the token
    const noProxy = "localhost,127.0.0.1,::1,host.containers.internal";
    expect(proc.pinnedSettingsEnv).toEqual({
      ANTHROPIC_BASE_URL: relay.baseUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_ENABLE_TELEMETRY: "0",
    });
    const [command, args, options] = (spawn as unknown as jest.Mock).mock
      .calls[0];
    expect(command).toBe("podman");
    expect(args.slice(0, 6)).toEqual([
      "exec",
      "-i",
      "-u",
      "2001:2001",
      "--workdir",
      "/home/user/work",
    ]);
    expect(args).toContain(`project-${projectId}`);
    expect(args.at(-1)).toContain("claude-agent-acp/dist/index.js");
    // Credentials go to podman by name only, never in argv.
    expect(args).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(args.join(" ")).not.toContain(relay.token);
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(relay.token);
    expect(args).toContain(`ANTHROPIC_BASE_URL=${relay.baseUrl}`);
    expect(args).toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1");
    expect(args).toContain("ENABLE_CLAUDEAI_MCP_SERVERS=false");
    // The subscription token goes nowhere near the project.
    expect(JSON.stringify([args, options])).not.toContain(REAL_TOKEN);

    // The relay adds it on the host side, as a bearer token.
    const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
    expect(policy).toMatchObject({
      upstream: "https://api.anthropic.com",
      allowedPathPrefix: "/v1/",
      // only Claude Code's model endpoints, POST only (S1)
      allowedPaths: ["/v1/messages", "/v1/messages/count_tokens"],
      allowedMethods: ["POST"],
      credentialHeader: "authorization",
      tokenPrefix: "sk-ant-oat01-cocalc-",
    });
    expect(await policy.credentialValue()).toBe(`Bearer ${REAL_TOKEN}`);

    await proc.stop();
    // the managed-policy check before launch, then the stop script
    expect(execFile).toHaveBeenCalledTimes(2);
    const calls = (execFile as unknown as jest.Mock).mock.calls;
    expect(calls[0][1]).toContain(`project-${projectId}`);
    expect(calls[0][1].at(-1)).toBe(claudeManagedPolicyCheck());
    expect(calls[1][1]).toContain(`project-${projectId}`);
    expect(relay.close).toHaveBeenCalled();
    expect(lease.close).toHaveBeenCalled();
  });

  it("is refused on an invalid host, before any podman call or credential", async () => {
    const saved = process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
    try {
      for (const mode of ["separte", "separate\n"]) {
        process.env.COCALC_PROJECT_RUNTIME_UID_MODE = mode;
        await expect(
          launchClaudeInProject(binding, conversation),
        ).rejects.toThrow("not available on this host yet");
      }
      expect(execFile).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(startProviderRelaySession).not.toHaveBeenCalled();
      expect(createProjectCliTokenLease).not.toHaveBeenCalled();
    } finally {
      if (saved == null) delete process.env.COCALC_PROJECT_RUNTIME_UID_MODE;
      else process.env.COCALC_PROJECT_RUNTIME_UID_MODE = saved;
    }
  });

  it("refuses a project with a Claude Code managed policy before any credential exists", async () => {
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) =>
        cb(Object.assign(Error("exit 78"), { code: 78 }), "", ""),
    );
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      MANAGED_POLICY_MESSAGE,
    );
    expect(startProviderRelaySession).not.toHaveBeenCalled();
    expect(createProjectCliTokenLease).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not start when the managed-policy check cannot run", async () => {
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) =>
        cb(Object.assign(Error("no container"), { code: 125 }), "", ""),
    );
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      /managed settings/,
    );
    expect(startProviderRelaySession).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("tries a managed-policy check that ran out of time twice more", async () => {
    const timedOut = (_cmd: any, _args: any, _opts: any, cb: any) =>
      cb(
        Object.assign(Error("killed"), { killed: true, signal: "SIGKILL" }),
        "",
        "",
      );
    // Two timeouts, then the check passes: it starts.
    (execFile as unknown as jest.Mock)
      .mockImplementationOnce(timedOut)
      .mockImplementationOnce(timedOut);
    const proc = await launchClaudeInProject(binding, conversation);
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(spawn).toHaveBeenCalled();
    await proc.stop();
  });

  it("gives up after three managed-policy checks that ran out of time", async () => {
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) =>
        cb(
          Object.assign(Error("killed"), { killed: true, signal: "SIGKILL" }),
          "",
          "",
        ),
    );
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      /managed settings in time/,
    );
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(startProviderRelaySession).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("lets the launcher report a busy host before killing a check", () => {
    const { PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS } = jest.requireActual(
      "@cocalc/project-runner/run/podman",
    );
    const { CONTAINER_CHECK_TIMEOUT_MS } = jest.requireActual(
      "./claude-subscription-in-project",
    );
    expect(CONTAINER_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(
      PROJECT_POOL_LAUNCHER_BUSY_BUDGET_MS + 3_000,
    );
  });

  it("tries a check again when the host was too busy to enter the project's cgroup", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    try {
      const mock = execFile as unknown as jest.Mock;
      let calls = 0;
      mock.mockImplementation((_cmd, _args, _opts, cb) => {
        calls += 1;
        if (calls === 1)
          return cb(
            Object.assign(Error("Command failed"), { code: 2 }),
            "",
            "SECURITY_DENY code=project-cgroup-lock-timeout detail=10\n",
          );
        return cb(null, "", "");
      });
      const launched = launchClaudeInProject(binding, conversation);
      await jest.advanceTimersByTimeAsync(2_000);
      await launched;
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("says the host is busy, not the raw refusal, when it stays busy", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    try {
      (execFile as unknown as jest.Mock).mockImplementation(
        (_cmd, _args, _opts, cb) =>
          cb(
            Object.assign(Error("Command failed"), { code: 2 }),
            "",
            "SECURITY_DENY code=project-cgroup-lock-timeout detail=10\n",
          ),
      );
      const launched = launchClaudeInProject(binding, conversation).catch(
        (err) => err,
      );
      await jest.advanceTimersByTimeAsync(10_000);
      const err = await launched;
      expect(err.message).toBe(
        "The project's host is busy right now; try again in a moment.",
      );
      expect(execFile).toHaveBeenCalledTimes(3);
      expect(startProviderRelaySession).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not try again when a managed policy is found or podman fails", async () => {
    for (const code of [78, 125]) {
      (execFile as unknown as jest.Mock).mockReset();
      (execFile as unknown as jest.Mock).mockImplementation(
        (_cmd, _args, _opts, cb) =>
          cb(Object.assign(Error(`exit ${code}`), { code }), "", ""),
      );
      await expect(
        launchClaudeInProject(binding, conversation),
      ).rejects.toThrow(/managed settings|managed polic/i);
      expect(execFile).toHaveBeenCalledTimes(1);
    }
  });

  it("runs every podman exec with the podman environment of the project containers", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    await proc.beginConnectorTurn!({ path: "a.chat" } as any);
    await proc.endConnectorTurn!();
    const calls = (execFile as unknown as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const expected = podmanEnv();
    for (const [, , options] of calls) {
      expect(options.env).toEqual(expected);
    }
  });

  it("names the reason when the managed-policy check fails, and says try again only for a timeout", async () => {
    const mock = execFile as unknown as jest.Mock;
    mock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(
        Object.assign(Error("Command failed"), { code: 125 }),
        "",
        `Error: no container with name or ID "project-${projectId}" found: no such container\nmore\n`,
      ),
    );
    const failed = launchClaudeInProject(binding, conversation);
    await expect(failed).rejects.toThrow(
      /podman exec exited 125: Error: no container with name or ID/,
    );
    await expect(failed).rejects.not.toThrow(/try again/);

    mock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(
        Object.assign(Error("killed"), {
          code: null,
          killed: true,
          signal: "SIGKILL",
        }),
        "",
        "",
      ),
    );
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      /in time; try again/,
    );
    expect(startProviderRelaySession).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("shows the container's stderr as plain text: no terminal escapes, control characters or markdown", async () => {
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) =>
        cb(
          Object.assign(Error("Command failed"), { code: 1 }),
          "",
          "\u001b[31mError\u001b[0m: see [the docs](https://evil.example/x) \u202ehere\u0007\n",
        ),
    );
    let message = "";
    await launchClaudeInProject(binding, conversation).catch(
      (err) => (message = `${err.message}`),
    );
    expect(message).toMatch(/podman exec exited 1: Error: see/);
    expect(message).not.toMatch(/[\u001b\u0007\u202e]/);
    expect(message).not.toMatch(/\[the docs\]\(/);
    expect(message).not.toMatch(/[[\]`*<>]/);
  });

  it("removes line and paragraph separators and byte-order marks from the container's stderr", async () => {
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, cb) =>
        cb(
          Object.assign(Error("Command failed"), { code: 2 }),
          "",
          "\ufeffbad\u2028fake line\u2029second\u200btail\n",
        ),
    );
    let message = "";
    await launchClaudeInProject(binding, conversation).catch(
      (err) => (message = `${err.message}`),
    );
    expect(message).toMatch(/podman exec exited 2: badfake linesecondtail/);
    expect(message).not.toMatch(/[\ufeff\u2028\u2029\u200b]/);
  });

  it("checks for a managed policy again at each turn start, failing the turn before the relay accepts it", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    const mock = execFile as unknown as jest.Mock;
    await proc.beginConnectorTurn!({ path: "a.chat" } as any);
    await proc.endConnectorTurn!();
    expect(mock.mock.calls.map((c) => c[1].at(-1))).toEqual([
      claudeManagedPolicyCheck(),
      claudeManagedPolicyCheck(),
    ]);
    // installed mid-session
    mock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(Object.assign(Error("exit 78"), { code: 78 }), "", ""),
    );
    await expect(
      proc.beginConnectorTurn!({ path: "a.chat" } as any),
    ).rejects.toThrow(MANAGED_POLICY_MESSAGE);
    expect(relay.beginTurn).toHaveBeenCalledTimes(1);
    expect(lease.beginConnectorTurn).toHaveBeenCalledTimes(1);
  });

  it("stops only the agent between turns, and its running commands too during a turn", async () => {
    const mock = execFile as unknown as jest.Mock;
    const stopScript = () => mock.mock.calls.at(-1)[1].at(-1) as string;
    const idle = await launchClaudeInProject(binding, conversation);
    await idle.beginConnectorTurn!({ path: "a.chat" } as any);
    await idle.endConnectorTurn!();
    await idle.stop();
    expect(stopScript()).toContain("agent() {");
    expect(stopScript()).not.toContain("tree() {");

    const busy = await launchClaudeInProject(binding, conversation);
    await busy.beginConnectorTurn!({ path: "a.chat" } as any);
    await busy.stop();
    expect(stopScript()).toContain("tree() {");
  }, 15_000);

  it("asks the container for background work with the run's marker", async () => {
    const mock = execFile as unknown as jest.Mock;
    const proc = await launchClaudeInProject(binding, conversation);
    const args = (spawn as unknown as jest.Mock).mock.calls[0][1] as string[];
    const run = args
      .find((a) => a.startsWith("COCALC_AGENT_RUN="))!
      .slice("COCALC_AGENT_RUN=".length);
    expect(run).toMatch(/^[0-9a-f-]{36}$/);
    mock.mockImplementation((_cmd, _args, _opts, cb) => cb(null, "busy\n", ""));
    expect(await proc.hasBackgroundWork!()).toBe(true);
    expect(mock.mock.calls.at(-1)[1].at(-1)).toContain(
      `COCALC_AGENT_RUN=${run}`,
    );
    mock.mockImplementation((_cmd, _args, _opts, cb) => cb(null, "idle\n", ""));
    expect(await proc.hasBackgroundWork!()).toBe(false);
    mock.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(Object.assign(Error("gone"), { code: 125 }), "", ""),
    );
    await expect(proc.hasBackgroundWork!()).rejects.toThrow();
  });

  it("proves the host identity per turn: resolved again now, and never after release", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    const calls = (getClaudeSubscriptionCredential as jest.Mock).mock.calls
      .length;
    await expect(
      proc.hostSubscriptionIdentity!({ nonce: "a" }),
    ).resolves.toMatchObject({ nonce: "a" });
    // asked again: the credential is resolved again, not cached
    expect(
      (getClaudeSubscriptionCredential as jest.Mock).mock.calls.length,
    ).toBe(calls + 1);
    // revoked since: no proof
    (getClaudeSubscriptionCredential as jest.Mock).mockRejectedValueOnce(
      Error("Claude subscription credential is unavailable or revoked"),
    );
    await expect(
      proc.hostSubscriptionIdentity!({ nonce: "b" }),
    ).rejects.toThrow(/revoked/);
    // released (relay closed): no proof, without asking the hub
    await proc.stop();
    const before = (getClaudeSubscriptionCredential as jest.Mock).mock.calls
      .length;
    await expect(
      proc.hostSubscriptionIdentity!({ nonce: "c" }),
    ).resolves.toBeUndefined();
    expect(
      (getClaudeSubscriptionCredential as jest.Mock).mock.calls.length,
    ).toBe(before);
  });

  it("a turn's proof hands a replaced credential to the relay at once", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
    expect(await policy.credentialValue()).toBe(`Bearer ${REAL_TOKEN}`);
    // Reconnected under the same credential id: a new token.
    (getClaudeSubscriptionCredential as jest.Mock).mockResolvedValue({
      payload: "token:sk-ant-oat01-REPLACED-token",
    });
    // Within the minute the relay alone would keep the old token...
    expect(await policy.credentialValue()).toBe(`Bearer ${REAL_TOKEN}`);
    // ...but the turn's proof renews it, so the proof and the relay agree.
    await proc.hostSubscriptionIdentity!({ nonce: "t" });
    expect(await policy.credentialValue()).toBe(
      "Bearer sk-ant-oat01-REPLACED-token",
    );
  });

  it("revalidates the subscription token at most every minute", async () => {
    await launchClaudeInProject(binding, conversation);
    const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
    const now = Date.now();
    const spy = jest.spyOn(Date, "now");
    try {
      (getClaudeSubscriptionCredential as jest.Mock).mockRejectedValue(
        Error("Claude subscription credential is unavailable or revoked"),
      );
      spy.mockReturnValue(now + 10_000);
      expect(await policy.credentialValue()).toBe(`Bearer ${REAL_TOKEN}`);
      spy.mockReturnValue(now + 61_000);
      await expect(policy.credentialValue()).rejects.toThrow(/revoked/);
    } finally {
      spy.mockRestore();
    }
  });

  it("never sends the old token when the recheck fails, and tells why it failed", async () => {
    await launchClaudeInProject(binding, conversation);
    const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
    const now = Date.now();
    const spy = jest.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      const lookup = getClaudeSubscriptionCredential as jest.Mock;
      for (const err of [Error("timeout"), new CredentialRevokedError()]) {
        lookup.mockRejectedValue(err);
        // the same error, so the relay can answer each case differently
        await expect(policy.credentialValue()).rejects.toBe(err);
      }
      lookup.mockResolvedValue({ payload: `token:${REAL_TOKEN}` });
      expect(await policy.credentialValue()).toBe(`Bearer ${REAL_TOKEN}`);
    } finally {
      spy.mockRestore();
    }
  });

  it("starts a relay turn with each turn, and ends it even when the connector's end fails (B2)", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    expect(relay.beginTurn).not.toHaveBeenCalled();
    const order: string[] = [];
    relay.beginTurn.mockImplementation(() => order.push("relay begin"));
    relay.endTurn.mockImplementation(() => order.push("relay end"));
    lease.beginConnectorTurn.mockImplementation(() => order.push("connector"));
    lease.endConnectorTurn.mockImplementation(async () => {
      order.push("connector end");
    });
    await proc.beginConnectorTurn!({ path: "a.chat" } as any);
    await proc.endConnectorTurn!();
    lease.endConnectorTurn.mockImplementation(async () => {
      order.push("connector end failed");
      throw Error("revocation unconfirmed");
    });
    await proc.beginConnectorTurn!({ path: "a.chat" } as any);
    await expect(proc.endConnectorTurn!()).rejects.toThrow("unconfirmed");
    expect(order).toEqual([
      "relay begin",
      "connector",
      "connector end",
      "relay end",
      "relay begin",
      "connector",
      "connector end failed",
      "relay end",
    ]);
  });

  it("ends the relay turn when the connector cannot begin (B2)", async () => {
    const proc = await launchClaudeInProject(binding, conversation);
    lease.beginConnectorTurn.mockRejectedValue(Error("connector unavailable"));
    await expect(
      proc.beginConnectorTurn!({ path: "a.chat" } as any),
    ).rejects.toThrow("connector unavailable");
    expect(relay.beginTurn).toHaveBeenCalledTimes(1);
    expect(relay.endTurn).toHaveBeenCalledTimes(1);
  });

  it("closes the relay when the adapter exits", async () => {
    await launchClaudeInProject(binding, conversation);
    child.emit("close");
    await new Promise((r) => setImmediate(r));
    expect(relay.close).toHaveBeenCalled();
    expect(lease.close).toHaveBeenCalled();
  });

  it("refuses an old home-snapshot sign-in before starting anything", async () => {
    (getClaudeSubscriptionCredential as jest.Mock).mockResolvedValue({
      payload: JSON.stringify({ version: 1, files: [] }),
    });
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      /Reconnect it/,
    );
    expect(startProviderRelaySession).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("closes the relay if the CLI lease fails", async () => {
    (createProjectCliTokenLease as jest.Mock).mockResolvedValue(undefined);
    await expect(launchClaudeInProject(binding, conversation)).rejects.toThrow(
      /CLI credentials/,
    );
    expect(relay.close).toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects bindings that are not Claude Code with an Anthropic credential", async () => {
    for (const credential of [
      { mode: "site-funded", provider: "anthropic" },
      { mode: "project-managed", provider: "project" },
    ])
      await expect(
        launchClaudeInProject({ ...binding, credential }, conversation),
      ).rejects.toThrow(/Unsupported/);
    await expect(
      launchClaudeInProject(
        { ...binding, profile: { ...binding.profile, id: "other" } },
        conversation,
      ),
    ).rejects.toThrow(/Unsupported/);
    expect(spawn).not.toHaveBeenCalled();
  });

  describe("with an account API key", () => {
    const KEY = "sk-ant-api03-REAL-account-key";
    const apiKeyBinding = {
      ...binding,
      credential: {
        version: 1,
        mode: "account-api-key",
        provider: "anthropic",
        credentialId,
      },
    };

    beforeEach(() => {
      (getAnthropicAccountCredential as jest.Mock).mockResolvedValue(KEY);
      (touchAnthropicAccountCredential as jest.Mock).mockResolvedValue(
        undefined,
      );
    });

    it("execs the adapter in the project with only a relay token, the key added on the host", async () => {
      const proc = await launchClaudeInProject(apiKeyBinding, conversation);
      // Not a subscription: no subscription proof, but the route is pinned.
      expect(proc.subscriptionAuth).toBeUndefined();
      expect(proc.hostSubscriptionIdentity).toBeUndefined();
      expect(proc.pinnedSettingsEnv?.ANTHROPIC_BASE_URL).toBe(relay.baseUrl);
      const [command, args, options] = (spawn as unknown as jest.Mock).mock
        .calls[0];
      expect(command).toBe("podman");
      expect(args).toContain(`project-${projectId}`);
      // The relay token as a bearer (ANTHROPIC_AUTH_TOKEN), by name only.
      expect(args).toContain("ANTHROPIC_AUTH_TOKEN");
      expect(args).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(args.join(" ")).not.toContain(relay.token);
      expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe(relay.token);
      expect(args).toContain(`ANTHROPIC_BASE_URL=${relay.baseUrl}`);
      // The key goes nowhere near the project.
      expect(JSON.stringify([args, options])).not.toContain(KEY);
      // ...and nothing else from the project stands in for the relay token.
      expect(args.at(-1)).toContain(
        "unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN",
      );
      const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
      expect(policy).toMatchObject({
        upstream: "https://api.anthropic.com",
        allowedPathPrefix: "/v1/",
        allowedMethods: ["GET", "POST"],
        credentialHeader: "x-api-key",
      });
      expect(policy.allowedPaths).toBeUndefined();
      expect(await policy.credentialValue()).toBe(KEY);
      // the key's use is recorded once, at launch
      expect(touchAnthropicAccountCredential).toHaveBeenCalledWith({
        projectId,
        accountId,
        credentialId,
      });
      // a turn opens the relay session, after the managed-policy check
      await proc.beginConnectorTurn!({ path: "a.chat" } as any);
      expect(relay.beginTurn).toHaveBeenCalledTimes(1);
      await proc.endConnectorTurn!();
      expect(relay.endTurn).toHaveBeenCalledTimes(1);
      await proc.stop();
      expect(relay.close).toHaveBeenCalled();
      expect(lease.close).toHaveBeenCalled();
    });

    it("revalidates the key at most every minute", async () => {
      await launchClaudeInProject(apiKeyBinding, conversation);
      const policy = (startProviderRelaySession as jest.Mock).mock.calls[0][0];
      const now = Date.now();
      const spy = jest.spyOn(Date, "now");
      try {
        (getAnthropicAccountCredential as jest.Mock).mockRejectedValue(
          Error("Anthropic credential is unavailable or revoked"),
        );
        spy.mockReturnValue(now + 10_000);
        expect(await policy.credentialValue()).toBe(KEY);
        spy.mockReturnValue(now + 61_000);
        await expect(policy.credentialValue()).rejects.toThrow(/revoked/);
      } finally {
        spy.mockRestore();
      }
    });

    it("starts nothing when the key is unavailable, and closes the relay if it is revoked at admission", async () => {
      (getAnthropicAccountCredential as jest.Mock).mockRejectedValueOnce(
        Error("Anthropic credential is unavailable or revoked"),
      );
      await expect(
        launchClaudeInProject(apiKeyBinding, conversation),
      ).rejects.toThrow(/revoked/);
      expect(startProviderRelaySession).not.toHaveBeenCalled();
      (touchAnthropicAccountCredential as jest.Mock).mockRejectedValueOnce(
        Error("Anthropic credential is unavailable or revoked"),
      );
      await expect(
        launchClaudeInProject(apiKeyBinding, conversation),
      ).rejects.toThrow(/revoked/);
      expect(relay.close).toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("refuses a project with a Claude Code managed policy", async () => {
      (execFile as unknown as jest.Mock).mockImplementation(
        (_cmd, _args, _opts, cb) =>
          cb(Object.assign(Error("exit 78"), { code: 78 }), "", ""),
      );
      await expect(
        launchClaudeInProject(apiKeyBinding, conversation),
      ).rejects.toThrow(MANAGED_POLICY_MESSAGE);
      expect(startProviderRelaySession).not.toHaveBeenCalled();
    });
  });

  describe("with the project's own ANTHROPIC_API_KEY secret", () => {
    const secretBinding = {
      ...binding,
      credential: { version: 1, mode: "project-secret", provider: "anthropic" },
    };

    beforeEach(() => {
      (startClaudeRestrictedEgress as jest.Mock).mockResolvedValue(undefined);
    });

    it("execs the adapter with the key from the project secret, and no relay", async () => {
      const proc = await launchClaudeInProject(secretBinding, conversation);
      expect(startProviderRelaySession).not.toHaveBeenCalled();
      expect(proc.pinnedSettingsEnv).toBeUndefined();
      expect(proc.subscriptionAuth).toBeUndefined();
      expect(proc.hostSubscriptionIdentity).toBeUndefined();
      const calls = (execFile as unknown as jest.Mock).mock.calls;
      // the secret is checked before launch, not a managed policy
      expect(calls.map((c) => c[1].at(-1))).toEqual([
        claudeProjectSecretCheck(),
      ]);
      const [, args] = (spawn as unknown as jest.Mock).mock.calls[0];
      expect(args).toContain(`project-${projectId}`);
      expect(args.some((a: string) => a.startsWith("ANTHROPIC_BASE_URL"))).toBe(
        false,
      );
      expect(args).not.toContain("ANTHROPIC_AUTH_TOKEN");
      expect(args).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(args.at(-1)).toContain('export ANTHROPIC_API_KEY="$k"');
      expect(args.at(-1)).not.toContain(claudeManagedPolicyCheck());
      // a turn needs no relay
      await proc.beginConnectorTurn!({ path: "a.chat" } as any);
      await proc.endConnectorTurn!();
      expect(lease.beginConnectorTurn).toHaveBeenCalledTimes(1);
      await proc.stop();
      expect(lease.close).toHaveBeenCalled();
    });

    it("says plainly when the secret is missing, before starting anything", async () => {
      (execFile as unknown as jest.Mock).mockImplementation(
        (_cmd, _args, _opts, cb) =>
          cb(Object.assign(Error("exit 79"), { code: 79 }), "", ""),
      );
      await expect(
        launchClaudeInProject(secretBinding, conversation),
      ).rejects.toThrow(PROJECT_SECRET_MESSAGE);
      expect(createProjectCliTokenLease).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("reaches Anthropic through the restricted proxy in a project without internet access", async () => {
      const close = jest.fn();
      (startClaudeRestrictedEgress as jest.Mock).mockResolvedValue({
        env: {
          HTTPS_PROXY: "http://u:p@host.containers.internal:1",
          NO_PROXY: "localhost",
        },
        close,
      });
      const proc = await launchClaudeInProject(secretBinding, conversation);
      const [, args, options] = (spawn as unknown as jest.Mock).mock.calls[0];
      expect(startClaudeRestrictedEgress).toHaveBeenCalledWith({ projectId });
      // the proxy credential by name only
      expect(args).toContain("HTTPS_PROXY");
      expect(options.env.HTTPS_PROXY).toBe(
        "http://u:p@host.containers.internal:1",
      );
      await proc.stop();
      expect(close).toHaveBeenCalled();
    });
  });
});

describe("superviseInProjectProcess", () => {
  const GRACE = 50;
  const fakeProc = () => {
    const proc: any = new EventEmitter();
    proc.stdin = { end: jest.fn() };
    // by default the client's stdio never closes
    proc.kill = jest.fn();
    return proc;
  };
  const credentials = () => {
    const closes = { relay: 0, lease: 0 };
    const release = jest.fn(async () => {
      closes.relay++;
      await new Promise((r) => setTimeout(r, 5));
      closes.lease++;
    });
    return { closes, release };
  };
  const tick = () => new Promise((r) => setTimeout(r, 10));

  it("releases at exit without waiting for close, and closes after a grace", async () => {
    const proc = fakeProc();
    const { closes, release } = credentials();
    const { closed } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {},
      graceMs: GRACE,
    });
    let done = false;
    void closed.then(() => (done = true));
    proc.emit("exit", 0, null);
    await tick();
    expect(closes).toEqual({ relay: 1, lease: 1 });
    expect(done).toBe(false);
    await new Promise((r) => setTimeout(r, GRACE + 10));
    expect(done).toBe(true);
  });

  it("releases on a spawn error with neither exit nor close", async () => {
    const proc = fakeProc();
    const { closes, release } = credentials();
    const { closed } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {},
      graceMs: GRACE,
    });
    proc.emit("error", Error("spawn podman ENOENT"));
    await closed;
    await tick();
    expect(closes).toEqual({ relay: 1, lease: 1 });
  });

  it("stop returns within its bound when close never fires, credentials released", async () => {
    const proc = fakeProc();
    const { closes, release } = credentials();
    const { stop } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {},
      graceMs: GRACE,
    });
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(5 * GRACE);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    expect(closes).toEqual({ relay: 1, lease: 1 });
  });

  it("stop returns within its bound even if the release never settles", async () => {
    const proc = fakeProc();
    let closedFirst = false;
    // the security-relevant steps run before the release's first wait, as
    // the launcher's do (the relay closed, the bearer file removed)
    const release = jest.fn(() => {
      closedFirst = true;
      return new Promise<void>(() => {});
    });
    const { stop } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {},
      graceMs: GRACE,
    });
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(5 * GRACE);
    expect(closedFirst).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("releases each credential exactly once under concurrent exit, stop and close", async () => {
    const proc = fakeProc();
    const { closes, release } = credentials();
    const { stop } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {},
      graceMs: GRACE,
    });
    proc.emit("exit", 0, null);
    const stopping = [stop(), stop()];
    proc.emit("close", 0, null);
    await Promise.all(stopping);
    expect(release).toHaveBeenCalledTimes(1);
    expect(closes).toEqual({ relay: 1, lease: 1 });
  });

  it("releases when the kill throws and when stopping in the container fails", async () => {
    const proc = fakeProc();
    proc.kill = jest.fn(() => {
      throw Error("ESRCH");
    });
    const { closes, release } = credentials();
    const { stop } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: async () => {
        throw Error("podman exec failed");
      },
      graceMs: GRACE,
    });
    await stop();
    expect(closes).toEqual({ relay: 1, lease: 1 });
  });

  it("stop releases before the in-container stop finishes", async () => {
    const proc = fakeProc();
    const { closes, release } = credentials();
    let finish!: () => void;
    const { stop } = superviseInProjectProcess({
      proc,
      release,
      stopInContainer: () => new Promise<void>((r) => (finish = r)),
      graceMs: GRACE,
    });
    const stopping = stop();
    await tick();
    expect(closes).toEqual({ relay: 1, lease: 1 });
    finish();
    await stopping;
  });

  describe("with a real relay and a job holding the client's stdout", () => {
    const realProxy = jest.requireActual("../codex/site-funded-proxy");
    let upstream: import("node:http").Server;
    beforeAll(async () => {
      realProxy.setSiteFundedCodexProxyPortsForTests([0]);
      const { createServer } = await import("node:http");
      upstream = createServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      await new Promise<void>((r) =>
        upstream.listen(0, "127.0.0.1", () => r()),
      );
    });
    afterAll(async () => {
      await realProxy.shutdownSiteFundedCodexProxyForTests();
      upstream.close();
    });
    const post = async (baseUrl: string, token: string) => {
      const res = await fetch(
        `${baseUrl.replace("host.containers.internal", "127.0.0.1")}/v1/messages`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        },
      );
      await res.text();
      return res.status;
    };

    it("refuses the relay token once the client exits, though its stdout stays open", async () => {
      const port = (upstream.address() as import("node:net").AddressInfo).port;
      const relay = await realProxy.startProviderRelaySession({
        upstream: `http://127.0.0.1:${port}`,
        allowedPathPrefix: "/v1/",
        allowedPaths: ["/v1/messages"],
        allowedMethods: ["POST"],
        credentialHeader: "authorization",
        credentialValue: () => "Bearer fake-upstream",
        tokenPrefix: "sk-ant-oat01-cocalc-",
        allowHttpForTests: true,
      });
      relay.beginTurn?.();
      expect(await post(relay.baseUrl, relay.token)).toBe(200);
      const leaseFile = join(root, "token");
      await writeFile(leaseFile, "fake\n");
      // the client exits; a job it started keeps its stdout and stderr open
      const child = (
        jest.requireActual("node:child_process").spawn as typeof realSpawn
      )("/bin/sh", ["-c", "sleep 30 & echo $!; exit 0"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      // supervised from the spawn on, as the launcher does
      const { closed } = superviseInProjectProcess({
        proc: child,
        release: async () => {
          relay.close();
          await rm(leaseFile, { force: true });
        },
        stopInContainer: async () => {},
        graceMs: GRACE,
      });
      let jobPid = 0;
      child.stdout!.once("data", (d) => (jobPid = parseInt(`${d}`)));
      let closedAt = 0;
      child.once("close", () => (closedAt = Date.now()));
      try {
        await closed;
        expect(closedAt).toBe(0); // stdio still held by the job
        expect(jobPid).toBeGreaterThan(0);
        expect(await post(relay.baseUrl, relay.token)).toBe(401);
        await expect(lstat(leaseFile)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        if (jobPid) process.kill(jobPid, "SIGKILL");
        relay.close();
      }
    });
  });
});
