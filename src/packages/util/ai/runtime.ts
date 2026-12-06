import type { CodexSessionConfig } from "./codex";
import { parseHarnessSessionSettings } from "./harness-controls";
import type { HarnessSessionSettings } from "./harness-controls";
import { getQualifiedHarnessCandidate } from "./qualified-harnesses";
import { isValidUUID } from "../misc";

/** Project-managed configuration only. Never store credential values here. */
export interface CustomAcpHarnessProfile {
  version: 1;
  kind: "acp";
  id: string;
  revision: string;
  executable: string;
  args: string[];
  cwd: string;
  executionPolicy: "full-access";
  credentialMode: "project-managed";
}

/** Catalog identity only. Launch details are resolved from trusted code. */
export interface QualifiedAcpHarnessProfile {
  version: 2;
  kind: "acp";
  id: string;
  revision: string;
  cwd: string;
  executionPolicy: "full-access";
  credentialMode: "project-managed";
}

export type AcpHarnessProfile =
  | CustomAcpHarnessProfile
  | QualifiedAcpHarnessProfile;

export type AgentRuntimeConfig =
  | { version: 1; kind: "codex-native"; codex: CodexSessionConfig }
  | {
      version: 1;
      kind: "acp";
      profile: AcpHarnessProfile;
      settings?: HarnessSessionSettings;
    };

export type AcpHarnessRuntime = Extract<AgentRuntimeConfig, { kind: "acp" }>;

/** Request-local credential choice. Never persist this in shared chat config. */
export type AcpHarnessCredential =
  | {
      version: 1;
      provider: "project";
      mode: "project-managed";
    }
  | {
      version: 1;
      provider: "anthropic";
      mode: "project-secret";
    }
  | {
      version: 1;
      provider: "anthropic";
      mode: "account-api-key";
      credentialId: string;
    }
  | {
      version: 1;
      provider: "anthropic";
      mode: "account-subscription";
      credentialId: string;
      /** Account-local preference; omitted/true keeps provider connectors enabled. */
      claudeAiConnectors?: boolean;
    }
  | {
      version: 1;
      provider: "anthropic";
      /** Paid by the site from the account's included AI (CoCalc
       * membership), one admitted turn at a time. */
      mode: "site-funded";
    };

export function parseAcpHarnessCredential(
  value: unknown,
  profile: AcpHarnessProfile,
): AcpHarnessCredential {
  if (profile.version !== 2 || profile.id !== "claude-code") {
    if (value === undefined)
      return { version: 1, provider: "project", mode: "project-managed" };
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error("This ACP harness does not support account credentials");
    const project = value as Record<string, unknown>;
    if (
      project.version !== 1 ||
      project.provider !== "project" ||
      project.mode !== "project-managed" ||
      Object.keys(project).some(
        (key) => !["version", "provider", "mode"].includes(key),
      )
    )
      throw Error("This ACP harness does not support account credentials");
    return { version: 1, provider: "project", mode: "project-managed" };
  }
  if (value === undefined) {
    return { version: 1, provider: "anthropic", mode: "project-secret" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("Invalid ACP harness credential selection");
  }
  const obj = value as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    obj.provider !== "anthropic" ||
    (obj.mode !== "project-secret" &&
      obj.mode !== "site-funded" &&
      obj.mode !== "account-api-key" &&
      obj.mode !== "account-subscription")
  ) {
    throw Error("Unsupported ACP harness credential selection");
  }
  if (obj.mode === "project-secret" || obj.mode === "site-funded") {
    if (
      Object.keys(obj).some(
        (key) => !["version", "provider", "mode"].includes(key),
      )
    ) {
      throw Error("Unsupported ACP harness credential field");
    }
    return { version: 1, provider: "anthropic", mode: obj.mode };
  }
  if (
    Object.keys(obj).some(
      (key) =>
        ![
          "version",
          "provider",
          "mode",
          "credentialId",
          ...(obj.mode === "account-subscription"
            ? ["claudeAiConnectors"]
            : []),
        ].includes(key),
    ) ||
    (obj.claudeAiConnectors !== undefined &&
      typeof obj.claudeAiConnectors !== "boolean") ||
    typeof obj.credentialId !== "string" ||
    !isValidUUID(obj.credentialId)
  ) {
    throw Error("Invalid Anthropic account credential selection");
  }
  return {
    version: 1,
    provider: "anthropic",
    mode: obj.mode,
    credentialId: obj.credentialId,
    ...(obj.mode === "account-subscription" && obj.claudeAiConnectors === false
      ? { claudeAiConnectors: false }
      : {}),
  };
}

export function parseAcpHarnessRuntime(value: unknown): AcpHarnessRuntime {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Unsupported agent runtime");
  const obj = value as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    obj.kind !== "acp" ||
    Object.keys(obj).some(
      (key) => !["version", "kind", "profile", "settings"].includes(key),
    )
  )
    throw Error("Unsupported agent runtime");
  return {
    version: 1,
    kind: "acp",
    profile: parseAcpHarnessProfile(obj.profile),
    ...(obj.settings === undefined
      ? {}
      : { settings: parseHarnessSessionSettings(obj.settings) }),
  };
}

/**
 * The runtime a client stores or sends to a project host. Parsing rewrites a
 * qualified profile's revision to this code's pin, but project hosts running
 * an older release only accept a revision they know, and they reject the
 * whole turn otherwise. So a qualified profile leaves the client with the
 * harness's `hostCompatibleRevision`, which every host still in service
 * accepts. The host runs its own pin either way.
 */
export function hostCompatibleHarnessRuntime(
  runtime: AcpHarnessRuntime,
): AcpHarnessRuntime {
  const { profile } = runtime;
  if (profile.version !== 2) return runtime;
  const candidate = getQualifiedHarnessCandidate(profile.id);
  if (!candidate) return runtime;
  return {
    ...runtime,
    profile: {
      ...profile,
      revision:
        candidate.package.hostCompatibleRevision ?? candidate.package.version,
    },
  };
}

/**
 * A clear message for a host that rejected a qualified harness profile. Hosts
 * from before the revision rule was relaxed reject a revision newer than
 * their own pin, which means the project's host runs older CoCalc software.
 */
export function harnessHostVersionMessage(
  error: string | undefined,
): string | undefined {
  if (!error?.includes("Unsupported qualified ACP harness or revision")) return;
  return "This project's server runs an older version of CoCalc than this page, so it cannot run this agent. Upgrading the project's server to the current CoCalc release fixes this; resubmitting does not.";
}

// A semantic version, as npm package versions are (e.g. 0.113.0, 1.2.3-rc.1).
const QUALIFIED_REVISION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Fail closed instead of interpreting an unknown runtime as native Codex. */
export function parseAcpHarnessProfile(value: unknown): AcpHarnessProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("ACP profile must be an object");
  }
  const obj = value as Record<string, unknown>;
  const commonKeys = [
    "version",
    "kind",
    "id",
    "revision",
    "cwd",
    "executionPolicy",
    "credentialMode",
  ];
  const keys = new Set(
    obj.version === 2 ? commonKeys : [...commonKeys, "executable", "args"],
  );
  if (Object.keys(obj).some((key) => !keys.has(key))) {
    throw Error("Unsupported ACP profile field");
  }
  if (
    (obj.version !== 1 && obj.version !== 2) ||
    obj.kind !== "acp" ||
    obj.executionPolicy !== "full-access" ||
    obj.credentialMode !== "project-managed"
  ) {
    throw Error("Unsupported ACP profile version or policy");
  }
  const text = (key: string, max: number): string => {
    const v = obj[key];
    if (
      typeof v !== "string" ||
      !v.trim() ||
      v.length > max ||
      /[\x00-\x1f]/.test(v)
    ) {
      throw Error(`Invalid ACP profile ${key}`);
    }
    return v;
  };
  const cwd = text("cwd", 4096);
  if (!cwd.startsWith("/")) {
    throw Error("ACP working directory must be an absolute container path");
  }
  const id = text("id", 128);
  const revision = text("revision", 128);
  if (obj.version === 2) {
    const candidate = getQualifiedHarnessCandidate(id);
    // The revision does not choose what runs: a host installs and runs only
    // its own pin. So any revision of a known harness is accepted. Clients and
    // hosts are upgraded at different times, and a revision this code does
    // not know yet comes from a newer client.
    if (!candidate || candidate.status === "disabled") {
      throw Error("Unsupported qualified ACP harness or revision");
    }
    // A revision names a release of the adapter; words like "latest" do not.
    if (!QUALIFIED_REVISION.test(revision)) {
      throw Error("Invalid ACP profile revision");
    }
    return {
      version: 2,
      kind: "acp",
      id,
      // The current pin is what runs, whatever revision was saved.
      revision: candidate.package.version,
      cwd,
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    };
  }
  const executable = text("executable", 4096);
  if (!executable.startsWith("/")) {
    throw Error("ACP executable must be an absolute container path");
  }
  if (
    !Array.isArray(obj.args) ||
    obj.args.length > 128 ||
    obj.args.some(
      (arg) =>
        typeof arg !== "string" || arg.length > 8192 || arg.includes("\0"),
    ) ||
    JSON.stringify(obj.args).length > 32768
  ) {
    throw Error("Invalid ACP arguments");
  }
  return {
    version: 1,
    kind: "acp",
    id,
    revision,
    executable,
    args: [...obj.args],
    cwd,
    executionPolicy: "full-access",
    credentialMode: "project-managed",
  };
}
