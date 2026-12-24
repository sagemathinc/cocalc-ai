import { Button, Modal, Select, Space, Tag, Typography } from "antd";
import { AgentMemoryButton } from "@cocalc/frontend/account/agent-memory-settings";
import { ClaudeUsageRefreshSetting } from "@cocalc/frontend/account/claude-usage-refresh-setting";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import {
  defaultClaudeModel,
  orderClaudeModelOptions,
  parseHarnessSessionControls,
  resolveClaudeConfigValue,
} from "@cocalc/util/ai/harness-controls";
import type {
  HarnessSessionControls,
  HarnessSessionSettings,
} from "@cocalc/util/ai/harness-controls";
import {
  parseAcpHarnessProfile,
  parseAcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import type {
  AcpHarnessProfile,
  AcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import {
  getQualifiedHarnessCandidate,
  isQualifiedHarnessRevision,
} from "@cocalc/util/ai/qualified-harnesses";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { redux, useTypedRedux } from "@cocalc/frontend/app-framework";
import type { ExternalCredentialInfo } from "@cocalc/conat/hub/api/system";
import { CLAUDE_SUBSCRIPTION_KIND } from "@cocalc/util/ai/external-credential-profiles";
import { onAgentSettingsRequest } from "./agent-settings-request";
import { ClaudeProjectSecretModal } from "./claude-project-secret-modal";
import type { AcpHarnessCredential } from "@cocalc/util/ai/runtime";
import {
  HARNESS_CREDENTIAL_SELECTION_EVENT,
  readClaudePoolSelection,
  readHarnessCredentialSelection,
  writeClaudePoolSelection,
  writeHarnessCredentialSelection,
} from "./harness-credential-selection";
import { CLAUDE_POOL_VALUE } from "./claude-pool";
import { ClaudeSubscriptionManage } from "./claude-subscription-manage";
import { ClaudeCredentialList } from "./claude-credential-list";
import { DocsLink } from "@cocalc/frontend/docs/link";
import {
  ClaudePaymentStatus,
  listClaudeCredentials,
  onClaudeCredentialsChanged,
  setClaudeCredentials,
  useClaudePaymentLabel,
  LITE_CLAUDE_DESCRIPTION,
} from "./claude-payment-status";
import { lite } from "@cocalc/frontend/lite";
import {
  ClaudeConnectorPreference,
  claudeConnectorsAvailable,
} from "./claude-connector-preference";
import { Icon } from "@cocalc/frontend/components/icon";
import { AgentSpeedControl } from "./agent-speed-control";
import {
  newAgentClaudeCredentialValue,
  preferredClaudeCredential,
  claudeCredentialFromValue,
  SITE_FUNDED_CLAUDE_VALUE,
} from "@cocalc/frontend/agents/claude-credential-options";
import { useSiteFundedClaudeAvailable } from "@cocalc/frontend/agents/site-funded-claude";

const HARNESS_LIMITATIONS =
  "Text and image prompts. Live guidance works when the harness advertises it; otherwise messages queue.";

function harnessErrorMessage(error: unknown): string {
  // RPC layers can wrap an already stringified Error more than once.
  return (error instanceof Error ? error.message : String(error)).replace(
    /^(?:Error:\s*)+/,
    "",
  );
}

/** The picker value of a stored selection (the project secret when none). */
function claudeSelectionValue(
  selection: AcpHarnessCredential | undefined,
): string {
  return selection
    ? newAgentClaudeCredentialValue(selection)
    : "project-secret";
}

export function claudeCredentialTrustWarning(
  mode: "project-secret" | "account-api-key" | "account-subscription",
): string {
  if (mode === "account-subscription")
    return "Claude Pro/Max: sign-in is account-owned and runs in a separate controller. Project commands run through a private tool bridge, not inside the controller. Credential isolation and subscription billing still require live qualification; use only with trusted project code.";
  return mode === "account-api-key"
    ? "Full project trust: CoCalc does not expose the account-stored key value to project code for reading or copying. However, project code can use the key through Claude's active relay and incur Anthropic charges. Use only with trusted collaborators and code."
    : "Full project trust: the project secret can be read, copied, or used by project collaborators and code Claude runs. Anthropic bills the key owner. Use only with trusted collaborators and code.";
}

const CATALOG_TTL_MS = 30 * 60_000;

/** A release's [major, minor, patch], or undefined for anything else. */
function releaseVersion(
  revision: string,
): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(revision);
  return match ? [+match[1], +match[2], +match[3]] : undefined;
}

/** Whether release `a` is strictly newer than release `b`. */
function newerRelease(a: string, b: string): boolean {
  const [x, y] = [releaseVersion(a), releaseVersion(b)];
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * Whether a model catalog reported for `revision` describes this profile.
 * A custom profile needs its exact revision. A qualified one runs the host's
 * own pin, which differs from this client's while a release rolls out: a
 * catalog the host just reported live describes what it runs, and a stored
 * one is usable only from a release strictly newer than this client's pin
 * (a host ahead of this client). A stored catalog from an older pin describes
 * an older adapter's models, so the picker asks the host live instead.
 */
export function catalogRevisionMatches(
  profile: AcpHarnessProfile,
  revision: unknown,
  live: boolean,
): boolean {
  if (revision === profile.revision) return true;
  if (profile.version !== 2 || !isQualifiedHarnessRevision(revision))
    return false;
  if (!getQualifiedHarnessCandidate(profile.id)) return false;
  return live || newerRelease(revision as string, profile.revision);
}

// How often a mounted picker rediscovers on its own after a changed report
// left it without a usable catalog (e.g. a turn on an older host): at most
// this many times in any window of this length, so a long session keeps
// recovering while a stream of changing reports cannot loop.
const AUTO_REDISCOVERY_LIMIT = 3;
const AUTO_REDISCOVERY_WINDOW_MS = 60_000;
const discoveredCatalogs = new Map<
  string,
  { profile: unknown; controls: unknown; at: number }
>();

export function clearHarnessCatalogsForTests(): void {
  discoveredCatalogs.clear();
}

interface HarnessRuntimeSummaryProps {
  compact?: boolean;
  // With compact: one chip summarizing the settings (for phones); it opens
  // the full settings dialog.
  summary?: boolean;
  runtime: unknown;
  reported?: unknown;
  projectId?: string;
  threadKey?: string;
  onSettings?: (settings: HarnessSessionSettings) => void;
  onDiscover?: () => Promise<{ profile: unknown; controls: unknown }>;
  configuration?: ReactNode;
  configureLabel?: string;
  configureButtonRef?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  discoveryKey?: string;
  // Reuse a discovered catalog under this key (everything it depends on),
  // so switching away and back does not start another discovery session.
  catalogKey?: string;
  unavailableLabel?: string;
  discoveryPending?: boolean;
  inlinePayment?: string;
  inlineSetup?: ReactNode;
  leadingControl?: ReactNode;
}

// The account credentials a Claude agent can pay with.
function claudeAccountCredentials(
  rows: ExternalCredentialInfo[],
): ExternalCredentialInfo[] {
  return rows.filter(
    (row) =>
      !row.revoked &&
      (row.kind === "anthropic-api-key" ||
        row.kind === CLAUDE_SUBSCRIPTION_KIND),
  );
}

function ClaudeCredentialControl({
  projectId,
  threadKey,
}: {
  projectId: string;
  threadKey: string;
}) {
  const accountId = redux.getStore("account")?.get("account_id") as
    | string
    | undefined;
  const [credentials, setCredentials] = useState<ExternalCredentialInfo[]>([]);
  const [credentialsLoaded, setCredentialsLoaded] = useState(false);
  // Set when the list came from the shared cache, so it isn't pushed back.
  const fromSharedRef = useRef(false);
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [error, setError] = useState("");
  const membership = useSiteFundedClaudeAvailable();
  const selection = readHarnessCredentialSelection({
    accountId,
    projectId,
    threadKey,
  });
  const pool = readClaudePoolSelection({ accountId, projectId, threadKey });
  const [value, setValue] = useState(
    pool ? CLAUDE_POOL_VALUE : claudeSelectionValue(selection),
  );
  const [connectorsEnabled, setConnectorsEnabled] = useState(
    pool
      ? pool.claude_ai_connectors !== false
      : selection?.mode !== "account-subscription" ||
          selection.claudeAiConnectors !== false,
  );
  useEffect(() => {
    let disposed = false;
    setCredentials([]);
    setCredentialsLoaded(false);
    setError("");
    const refresh = () => {
      const current = readHarnessCredentialSelection({
        accountId,
        projectId,
        threadKey,
      });
      const currentPool = readClaudePoolSelection({
        accountId,
        projectId,
        threadKey,
      });
      setConnectorsEnabled(
        currentPool
          ? currentPool.claude_ai_connectors !== false
          : current?.mode !== "account-subscription" ||
              current.claudeAiConnectors !== false,
      );
      setValue(currentPool ? CLAUDE_POOL_VALUE : claudeSelectionValue(current));
    };
    refresh();
    // The same list (and usage) as the footer's payment popover: reloaded
    // now, then kept current whenever anything reloads or edits it, because
    // this dialog stays mounted between openings.
    const showShared = (rows: ExternalCredentialInfo[]) => {
      if (disposed) return;
      fromSharedRef.current = true;
      setCredentials(claudeAccountCredentials(rows));
      setCredentialsLoaded(true);
    };
    const stopListening = onClaudeCredentialsChanged(
      () =>
        void listClaudeCredentials()
          .then(showShared)
          .catch(() => {}),
    );
    void listClaudeCredentials(true)
      .then((rows) => {
        if (!disposed) {
          showShared(rows);
          // A disconnected account credential: use the preferred current one.
          const current = readHarnessCredentialSelection({
            accountId,
            projectId,
            threadKey,
          });
          if (
            current?.mode === "account-subscription" ||
            current?.mode === "account-api-key"
          ) {
            const next = preferredClaudeCredential(current, rows);
            if (next !== current && next.mode !== "project-secret")
              writeHarnessCredentialSelection({
                accountId,
                projectId,
                threadKey,
                credential: next,
                automatic: true,
              });
          }
        }
      })
      .catch((err) => {
        if (!disposed) setError(harnessErrorMessage(err));
      });
    window.addEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, refresh);
    return () => {
      disposed = true;
      stopListening();
      window.removeEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, refresh);
    };
  }, [accountId, projectId, threadKey]);
  // Renames and disconnects here show in the footer at once.
  useEffect(() => {
    if (!credentialsLoaded) return;
    if (fromSharedRef.current) {
      fromSharedRef.current = false;
      return;
    }
    setClaudeCredentials(credentials);
  }, [credentials, credentialsLoaded]);
  const selectedSubscription = value.startsWith("account-subscription:")
    ? credentials.find(
        (row) =>
          row.kind === CLAUDE_SUBSCRIPTION_KIND &&
          row.id === value.slice("account-subscription:".length),
      )
    : undefined;
  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      <ClaudeCredentialList
        credentials={credentials}
        value={value}
        loaded={credentialsLoaded}
        membership={membership || value === SITE_FUNDED_CLAUDE_VALUE}
        onCredentials={setCredentials}
        onChange={(next) => {
          if (next === CLAUDE_POOL_VALUE) {
            writeClaudePoolSelection({
              accountId,
              projectId,
              threadKey,
              connectors: connectorsEnabled,
            });
          } else {
            writeHarnessCredentialSelection({
              accountId,
              projectId,
              threadKey,
              credential: claudeCredentialFromValue(next),
            });
          }
          setValue(next);
        }}
      />
      {value === "project-secret" && (
        <Button onClick={() => setSecretsOpen(true)}>
          Manage project secret
        </Button>
      )}
      <ClaudeSubscriptionManage
        projectId={projectId}
        credentials={credentials}
        selectedId={
          value.startsWith("account-subscription:")
            ? value.slice("account-subscription:".length)
            : undefined
        }
        onRenamed={(id, label) =>
          setCredentials((rows) =>
            rows.map((row) => {
              if (row.id !== id) return row;
              const metadata = { ...row.metadata };
              if (label) metadata.label = label;
              else delete metadata.label;
              return { ...row, metadata };
            }),
          )
        }
        onDisconnected={(id) => {
          const remaining = credentials.filter((row) => row.id !== id);
          setCredentials(remaining);
          // Auto just stops using it.
          if (value === CLAUDE_POOL_VALUE) return;
          // Fall back to another subscription, never to the project secret:
          // with none left, the user chooses (connect or pick a key).
          const next = preferredClaudeCredential(undefined, remaining);
          if (next.mode === "project-secret") return;
          writeHarnessCredentialSelection({
            accountId,
            projectId,
            threadKey,
            credential: next,
          });
          setValue(newAgentClaudeCredentialValue(next));
        }}
        onConnected={async (credentialId) => {
          writeHarnessCredentialSelection({
            accountId,
            projectId,
            threadKey,
            credential: {
              version: 1,
              provider: "anthropic",
              mode: "account-subscription",
              credentialId,
              ...(connectorsEnabled ? {} : { claudeAiConnectors: false }),
            },
          });
          setValue(`account-subscription:${credentialId}`);
          // Reloads the shared list, which this control (and the footer) show.
          await listClaudeCredentials(true);
        }}
      >
        {value === CLAUDE_POOL_VALUE &&
          credentials.some(
            (row) =>
              row.kind === CLAUDE_SUBSCRIPTION_KIND &&
              claudeConnectorsAvailable(credentials, row.id),
          ) && (
            <ClaudeConnectorPreference
              enabled={connectorsEnabled}
              onChange={(enabled) => {
                writeClaudePoolSelection({
                  accountId,
                  projectId,
                  threadKey,
                  connectors: enabled,
                });
                setConnectorsEnabled(enabled);
              }}
            />
          )}
        {value.startsWith("account-subscription:") &&
          claudeConnectorsAvailable(
            credentials,
            value.slice("account-subscription:".length),
          ) && (
            <ClaudeConnectorPreference
              enabled={connectorsEnabled}
              onChange={(enabled) => {
                writeHarnessCredentialSelection({
                  accountId,
                  projectId,
                  threadKey,
                  credential: {
                    version: 1,
                    provider: "anthropic",
                    mode: "account-subscription",
                    credentialId: value.slice("account-subscription:".length),
                    ...(enabled ? {} : { claudeAiConnectors: false }),
                  },
                });
                setConnectorsEnabled(enabled);
              }}
            />
          )}
      </ClaudeSubscriptionManage>
      {credentialsLoaded &&
        value.startsWith("account-subscription:") &&
        !selectedSubscription && (
          <div role="alert">
            This Claude subscription is unavailable or revoked. Reconnect or
            choose another credential.
          </div>
        )}
      <DocsLink projectId={projectId} slug="ai/claude-code">
        Claude Code: setup, security model, and billing
      </DocsLink>
      {error && (
        <div role="alert">Unable to load account credentials: {error}</div>
      )}
      {secretsOpen && (
        <ClaudeProjectSecretModal
          open
          projectId={projectId}
          onClose={() => setSecretsOpen(false)}
          warning={claudeCredentialTrustWarning("project-secret")}
        />
      )}
    </Space>
  );
}

export function HarnessRuntimeControl(props: HarnessRuntimeSummaryProps) {
  return <HarnessRuntimeSummary {...props} />;
}

export function qualifiedHarnessRuntime(
  id: string,
  cwd: string,
  settings?: HarnessSessionSettings,
): AcpHarnessRuntime {
  const candidate = getQualifiedHarnessCandidate(id);
  if (!candidate || candidate.status === "disabled") {
    throw Error("This qualified ACP harness is unavailable");
  }
  return parseAcpHarnessRuntime({
    version: 1,
    kind: "acp",
    ...(settings ? { settings } : {}),
    profile: {
      version: 2,
      kind: "acp",
      id: candidate.id,
      revision: candidate.package.version,
      cwd,
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    },
  });
}

export function HarnessRuntimeSummary(props: HarnessRuntimeSummaryProps) {
  const accountId = useTypedRedux("account", "account_id");
  let runtime: AcpHarnessRuntime;
  try {
    runtime = parseAcpHarnessRuntime(props.runtime);
  } catch {
    return (
      <div role="alert">
        Invalid ACP runtime configuration. This thread cannot run.
      </div>
    );
  }
  // Directory changes refresh discovery without replacing its focused trigger.
  const { cwd, ...profileIdentity } = runtime.profile;
  return (
    <HarnessRuntimeSummaryContent
      key={JSON.stringify([
        profileIdentity,
        accountId,
        props.projectId,
        props.threadKey,
      ])}
      {...props}
      discoveryKey={JSON.stringify([props.discoveryKey, cwd])}
      runtime={runtime}
    />
  );
}

function HarnessRuntimeSummaryContent({
  runtime,
  reported,
  projectId,
  threadKey,
  onSettings,
  onDiscover,
  compact,
  summary,
  configuration,
  configureLabel,
  configureButtonRef,
  disabled,
  discoveryKey,
  catalogKey,
  unavailableLabel,
  discoveryPending,
  inlinePayment,
  inlineSetup,
  leadingControl,
}: Omit<HarnessRuntimeSummaryProps, "runtime"> & {
  runtime: AcpHarnessRuntime;
}) {
  const id = useId();
  const [error, setError] = useState("");
  const [discoveryError, setDiscoveryError] = useState<{
    message: string;
    reportedAtStart: string | undefined;
  }>();
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  // e.g. from a message whose turn failed on its sign-in
  useEffect(() => {
    if (disabled || !projectId || !threadKey) return;
    return onAgentSettingsRequest(projectId, threadKey, () => setOpen(true));
  }, [disabled, projectId, threadKey]);
  const [autoDiscovered, setAutoDiscovered] = useState(false);
  const generation = useRef(0);
  const [ignoredReported, setIgnoredReported] = useState<string>();
  const cachedCatalog = () => {
    const hit = catalogKey ? discoveredCatalogs.get(catalogKey) : undefined;
    if (!hit || Date.now() - hit.at > CATALOG_TTL_MS) return undefined;
    const { profile, controls } = hit;
    return { profile, controls, reportedAtLoad: JSON.stringify(reported) };
  };
  const [discovered, setDiscovered] = useState<
    | {
        profile: unknown;
        controls: unknown;
        reportedAtLoad: string | undefined;
      }
    | undefined
  >(cachedCatalog);
  const { profile, settings = {} } = runtime;
  const claude = profile.id === "claude-code";
  const name = claude ? "Claude Code" : `ACP: ${profile.id}`;
  const paymentLabel = useClaudePaymentLabel(
    claude && summary ? projectId : undefined,
    threadKey,
  );
  let controls: HarnessSessionControls | undefined;
  for (const [candidate, live] of [
    [
      discovered?.reportedAtLoad === JSON.stringify(reported)
        ? discovered
        : undefined,
      true,
    ],
    [
      JSON.stringify(reported) !== ignoredReported ? reported : undefined,
      false,
    ],
  ] as const) {
    try {
      const snapshot = candidate as {
        profile: unknown;
        controls: unknown;
      };
      if (
        // A catalog from a superseded harness pin describes other models,
        // even though its profile now parses as the current one.
        catalogRevisionMatches(
          profile,
          (snapshot.profile as { revision?: unknown })?.revision,
          live,
        ) &&
        JSON.stringify(parseAcpHarnessProfile(snapshot.profile)) ===
          JSON.stringify(profile)
      ) {
        controls = parseHarnessSessionControls(snapshot.controls);
        break;
      }
    } catch {
      /* Missing, stale or invalid metadata is not a usable catalog. */
    }
  }
  // A real turn can supply fresh controls while a separate discovery fails.
  // Keep settings errors and failures of refreshes of the current catalog.
  const visibleError =
    error ||
    (discoveryError &&
    !(controls && JSON.stringify(reported) !== discoveryError.reportedAtStart)
      ? discoveryError.message
      : "");
  const change = (next: HarnessSessionSettings) => {
    try {
      onSettings?.(next);
      setError("");
    } catch (err) {
      setError(harnessErrorMessage(err));
    }
  };
  const discover = async () => {
    if (!onDiscover || loading) return;
    setLoading(true);
    setError("");
    setDiscoveryError(undefined);
    const started = generation.current;
    try {
      const result = await onDiscover();
      if (started !== generation.current) return;
      parseHarnessSessionControls(result.controls);
      if (
        JSON.stringify(parseAcpHarnessProfile(result.profile)) !==
        JSON.stringify(profile)
      )
        throw Error(
          "Harness profile changed; reload its settings before discovery",
        );
      if (catalogKey)
        discoveredCatalogs.set(catalogKey, { ...result, at: Date.now() });
      setDiscovered({ ...result, reportedAtLoad: JSON.stringify(reported) });
    } catch (err) {
      if (started === generation.current)
        setDiscoveryError({
          message: harnessErrorMessage(err),
          reportedAtStart: JSON.stringify(reported),
        });
    } finally {
      if (started === generation.current) setLoading(false);
    }
  };
  const invalidateCredential = useEffectEvent(() => {
    generation.current++;
    setLoading(false);
    setIgnoredReported(JSON.stringify(reported));
    setDiscovered(cachedCatalog());
    setAutoDiscovered(false);
    setError("");
    setDiscoveryError(undefined);
  });
  const previousDiscoveryKey = useRef(discoveryKey);
  useEffect(() => {
    if (previousDiscoveryKey.current === discoveryKey) return;
    previousDiscoveryKey.current = discoveryKey;
    invalidateCredential();
  }, [discoveryKey]);
  useEffect(() => {
    if (!claude || !projectId || !threadKey) return;
    const read = () =>
      JSON.stringify(
        readHarnessCredentialSelection({
          accountId: redux.getStore("account")?.get("account_id"),
          projectId,
          threadKey,
        }),
      );
    let previous = read();
    const refresh = () => {
      const next = read();
      if (next === previous) return;
      previous = next;
      invalidateCredential();
    };
    window.addEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(HARNESS_CREDENTIAL_SELECTION_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [claude, projectId, threadKey]);
  const autoDiscover = useEffectEvent(discover);
  // A changed report (a turn publishes its catalog, also when configuring
  // failed) invalidates an earlier live discovery. If the new report is not
  // usable either, e.g. from an older host pin, ask the host again: once per
  // changed report, a few times a minute, and only while idle. Refresh stays
  // available beyond that, e.g. after a failure that left the report as it
  // was.
  const rediscovered = useRef<{ at: number[]; reported: string }>({
    at: [],
    reported: "",
  });
  useEffect(() => {
    const now = JSON.stringify(reported);
    if (
      !compact ||
      !claude ||
      controls ||
      !onDiscover ||
      loading ||
      !autoDiscovered ||
      !discovered ||
      discovered.reportedAtLoad === now ||
      rediscovered.current.reported === now
    )
      return;
    const time = Date.now();
    const recent = rediscovered.current.at.filter(
      (at) => time - at < AUTO_REDISCOVERY_WINDOW_MS,
    );
    if (recent.length >= AUTO_REDISCOVERY_LIMIT) return;
    rediscovered.current = { at: [...recent, time], reported: now };
    if (catalogKey) discoveredCatalogs.delete(catalogKey);
    setAutoDiscovered(false);
  }, [
    compact,
    claude,
    !!controls,
    !!onDiscover,
    loading,
    autoDiscovered,
    discovered,
    JSON.stringify(reported),
  ]);
  useEffect(() => {
    if (
      !compact ||
      !claude ||
      controls ||
      !onDiscover ||
      autoDiscovered ||
      loading
    )
      return;
    setAutoDiscovered(true);
    void autoDiscover();
  }, [compact, claude, !!controls, !!onDiscover, autoDiscovered, loading]);
  const selectedLabel = (
    control: NonNullable<typeof controls>["configOptions"][number],
  ): string => {
    const value =
      (control === controls?.mode
        ? settings.modeId
        : settings.configOptions?.find(({ id }) => id === control.id)?.value) ??
      (claude ? defaultClaudeModel(control) : undefined) ??
      control.currentValue;
    const selectedValue = claude
      ? resolveClaudeConfigValue(control, value)
      : value;
    const option = control.options.find(
      (option) => option.value === selectedValue,
    );
    if (!option) return `${selectedValue ?? control.name}`;
    return claude && option.value === "default" ? "Default" : option.name;
  };
  const select = (
    control: NonNullable<typeof controls>["configOptions"][number],
    inline = false,
  ) => {
    const legacy = control === controls?.mode;
    const value =
      (legacy
        ? settings.modeId
        : settings.configOptions?.find(({ id }) => id === control.id)?.value) ??
      (claude ? defaultClaudeModel(control) : undefined) ??
      control.currentValue;
    const selectedValue = claude
      ? resolveClaudeConfigValue(control, value)
      : value;
    const unavailable = !control.options.some(
      (option) => option.value === selectedValue,
    );
    return (
      <Select
        id={`${id}-${inline ? "inline-" : ""}${control.id}`}
        aria-label={inline ? `${name} ${control.name}` : undefined}
        value={selectedValue}
        status={unavailable ? "error" : undefined}
        aria-invalid={unavailable || undefined}
        disabled={disabled || !onSettings}
        size={inline ? "small" : undefined}
        variant={inline ? "borderless" : undefined}
        popupMatchSelectWidth={false}
        style={inline ? { minWidth: 90, maxWidth: "100%" } : { width: "100%" }}
        options={[
          ...(unavailable
            ? [
                {
                  value: selectedValue,
                  label: `${selectedValue} (unavailable)`,
                  disabled: true,
                },
              ]
            : []),
          ...(claude && control.id === "model"
            ? orderClaudeModelOptions(control.options)
            : control.options
          ).map((option) => ({
            value: option.value,
            label:
              claude && option.value === "default" ? "Default" : option.name,
          })),
        ]}
        onChange={(value: string) =>
          change(
            legacy
              ? { ...settings, modeId: value }
              : {
                  ...settings,
                  configOptions: [
                    ...(settings.configOptions ?? []).filter(
                      ({ id }) => id !== control.id,
                    ),
                    { id: control.id, value },
                  ],
                },
          )
        }
      />
    );
  };
  const information = (
    <>
      <details>
        <summary>
          {claude ? "Runtime details" : `${name} · Full project access`}
        </summary>
        <dl style={{ overflowWrap: "anywhere", margin: 8 }}>
          {!claude && (
            <>
              <dt>Credentials</dt>
              <dd>Project-managed (not CoCalc billing)</dd>
            </>
          )}
          <dt>
            {claude
              ? "Claude integration version (ACP adapter, this app's pin)"
              : "Revision"}
          </dt>
          <dd>{profile.revision}</dd>
          {profile.version === 1 ? (
            <>
              <dt>Executable</dt>
              <dd>{profile.executable}</dd>
              <dt>Arguments</dt>
              <dd>{JSON.stringify(profile.args)}</dd>
            </>
          ) : null}
          <dt>Working directory</dt>
          <dd>{profile.cwd}</dd>
        </dl>
      </details>
    </>
  );
  const form = (
    <Space
      orientation="vertical"
      size={12}
      style={{ width: "100%", minWidth: 0 }}
    >
      {/* Custom ACP harnesses are experimental; Claude Code is not a
          preview (William, 2026-10-27). */}
      {!claude && <Tag>Experimental preview</Tag>}
      {configuration}
      {onDiscover && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Button
            type={claude ? "text" : "default"}
            size={claude ? "small" : undefined}
            loading={loading}
            disabled={disabled}
            onClick={() => void discover()}
          >
            {claude ? "Refresh" : "Load model and mode options"}
          </Button>
          <span role="status">{loading ? "Loading..." : ""}</span>
        </div>
      )}
      {onSettings && controls && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, minWidth: 0 }}>
          {[
            ...(controls.mode ? [controls.mode] : []),
            ...controls.configOptions,
          ].map((control) => {
            if (claude && (control.id === "mode" || control === controls.mode))
              return null;
            const speed =
              claude &&
              ["fast", "fastMode", "fast_mode"].includes(control.id) &&
              control.options.length === 2 &&
              control.options.some(({ value }) => value === "on") &&
              control.options.some(({ value }) => value === "off");
            const speedValue =
              settings.configOptions?.find(({ id }) => id === control.id)
                ?.value ?? control.currentValue;
            return (
              <div
                key={control.id}
                style={{ flex: "1 1 180px", minWidth: 0, maxWidth: "100%" }}
              >
                <label
                  htmlFor={`${id}-${control.id}`}
                  style={{ display: "block", overflowWrap: "anywhere" }}
                >
                  {speed ? "Speed" : control.name}
                </label>
                {speed && ["on", "off"].includes(speedValue) ? (
                  <AgentSpeedControl
                    id={`${id}-${control.id}`}
                    value={speedValue === "on" ? "fast" : "standard"}
                    disabled={disabled || !onSettings}
                    onChange={(value) =>
                      change({
                        ...settings,
                        configOptions: [
                          ...(settings.configOptions ?? []).filter(
                            ({ id }) => id !== control.id,
                          ),
                          {
                            id: control.id,
                            value: value === "fast" ? "on" : "off",
                          },
                        ],
                      })
                    }
                  />
                ) : (
                  select(control)
                )}
              </div>
            );
          })}
        </div>
      )}
      <details>
        <summary>How access, billing, and settings work</summary>
        <p>{HARNESS_LIMITATIONS}</p>
        {lite ? (
          <p>
            {claude ? "Claude" : "The harness"} runs on your computer as you,
            with access to your files and network. CoCalc does not pause for
            per-tool approval: it may run commands and change files during a
            turn.
          </p>
        ) : (
          <p>
            Full project access: CoCalc does not pause for per-tool approval.{" "}
            {claude ? "Claude" : "The harness"} may run project commands and
            change files during an admitted turn.
          </p>
        )}
        {claude && !lite && (
          <p>
            Credential selection is private to your account. Project code and
            authorized Agent Network turns can consume the selected billing
            authority. Anthropic controls subscription limits and extra usage.
          </p>
        )}
        <p>
          Changes apply to the next submitted turn, not running or already
          queued turns.
          {lite ? "" : " Harness modes do not change container isolation."}
        </p>
        <p>
          Loading options starts a temporary session with project access,
          without sending a prompt.
        </p>
      </details>
      {profile.version === 2 &&
        profile.id === "claude-code" &&
        projectId &&
        threadKey && (
          <section aria-label="Payment">
            <Typography.Text
              strong
              style={{ display: "block", marginBottom: 8 }}
            >
              Payment
            </Typography.Text>
            {lite ? (
              <Typography.Paragraph style={{ margin: 0 }}>
                {LITE_CLAUDE_DESCRIPTION}
              </Typography.Paragraph>
            ) : (
              <ClaudeCredentialControl
                projectId={projectId}
                threadKey={threadKey}
              />
            )}
          </section>
        )}
      {onSettings && (
        <Typography.Text type="secondary">
          {controls && (controls.mode || controls.configOptions.length)
            ? "Applies to your next turn."
            : "Model and mode selectors appear after the harness advertises them. Until then, it uses its project configuration."}
        </Typography.Text>
      )}
      {information}
      {visibleError && <div role="alert">{visibleError}</div>}
    </Space>
  );
  if (!compact) return form;
  const inlineControls =
    controls?.configOptions.filter(
      ({ id }) => id === "model" || id === "effort",
    ) ?? [];
  const fast = controls?.configOptions.find(
    ({ id }) => id === "fast" || id === "fastMode" || id === "fast_mode",
  );
  const fastValue =
    fast &&
    (settings.configOptions?.find(({ id }) => id === fast.id)?.value ??
      fast.currentValue);
  const modelLoading =
    !inlineControls.some(({ id }) => id === "model") &&
    (loading || discoveryPending || (!!onDiscover && !autoDiscovered));
  const summaryText = [
    ...(inlineControls.length
      ? inlineControls.map(selectedLabel)
      : [name, modelLoading ? "Loading model" : undefined]),
    fast && ["on", "true", "enabled"].includes(fastValue ?? "")
      ? "Fast"
      : undefined,
    paymentLabel,
  ]
    .filter(Boolean)
    .join(" · ");
  const settingsButton = (
    <Button
      ref={configureButtonRef}
      size="small"
      type={configureLabel && error ? "primary" : "text"}
      disabled={disabled}
      aria-label={configureLabel ?? `${name} settings`}
      title={configureLabel ?? `${name} settings`}
      aria-haspopup="dialog"
      icon={configureLabel ? <Icon name="sliders" /> : undefined}
      onClick={() => setOpen(true)}
    >
      {configureLabel ? undefined : name}
    </Button>
  );
  return (
    <>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 4,
          minWidth: 0,
        }}
      >
        {summary ? (
          <Button
            size="small"
            type="text"
            disabled={disabled}
            aria-haspopup="dialog"
            aria-label={`${name} settings: ${summaryText}`}
            title={summaryText}
            onClick={() => setOpen(true)}
            style={{ minWidth: 0, maxWidth: "100%", overflow: "hidden" }}
          >
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {summaryText}
            </span>
          </Button>
        ) : null}
        {!summary && leadingControl}
        {!summary && !configureLabel && settingsButton}
        {!summary && claude && (
          <>
            {!inlineSetup &&
              inlineControls.map((control) => (
                <span
                  key={control.id}
                  style={{ minWidth: 0, maxWidth: "100%" }}
                >
                  {select(control, true)}
                </span>
              ))}
            {inlineSetup ||
              (!inlineControls.some(({ id }) => id === "model") && (
                <Button
                  size="small"
                  type="text"
                  loading={loading || discoveryPending}
                  onClick={() => void discover()}
                  disabled={disabled || !onDiscover}
                >
                  {loading ||
                  discoveryPending ||
                  (onDiscover && !autoDiscovered)
                    ? "Loading model"
                    : onDiscover
                      ? "Model unavailable - retry"
                      : (unavailableLabel ?? "Model unavailable")}
                </Button>
              ))}
            {fast && ["on", "true", "enabled"].includes(fastValue ?? "") && (
              <Button
                disabled={disabled}
                size="small"
                type="text"
                onClick={() => setOpen(true)}
              >
                Fast on
              </Button>
            )}
            {projectId && threadKey && (
              <ClaudePaymentStatus
                projectId={projectId}
                threadKey={threadKey}
                onConfigure={() => setOpen(true)}
              />
            )}
          </>
        )}
        {!summary && inlinePayment && (
          <Button
            type="text"
            size="small"
            disabled={disabled}
            aria-label="Claude payment settings"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
            style={{
              maxWidth: 180,
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {inlinePayment}
          </Button>
        )}
        {!summary && configureLabel && settingsButton}
      </div>
      {visibleError && !inlineSetup && <div role="alert">{visibleError}</div>}
      <Modal
        open={open}
        title={
          configureLabel ??
          (claude ? "Claude Code settings" : "ACP harness settings")
        }
        footer={null}
        onCancel={() => setOpen(false)}
        afterOpenChange={(opened) => {
          // Subscription usage changes with every turn: show the latest.
          if (opened && claude)
            void listClaudeCredentials(true).catch(() => {});
        }}
        modalRender={(modal) => <KeyboardBoundary>{modal}</KeyboardBoundary>}
        styles={{
          container: { paddingInlineEnd: 8 },
          header: { paddingInlineEnd: 16 },
          body: {
            maxHeight: "70vh",
            overflowY: "auto",
            paddingInlineEnd: 16,
          },
        }}
      >
        {claude && (
          <div style={{ marginBottom: 12 }}>
            <AgentMemoryButton />
          </div>
        )}
        {claude && !lite && (
          <div style={{ marginBottom: 12 }}>
            <ClaudeUsageRefreshSetting />
          </div>
        )}
        {form}
      </Modal>
    </>
  );
}
