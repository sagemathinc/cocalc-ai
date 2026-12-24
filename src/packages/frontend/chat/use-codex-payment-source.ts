import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "@cocalc/frontend/app-framework";
import { lite } from "@cocalc/frontend/lite";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { CodexPaymentSourceInfo } from "@cocalc/conat/hub/api/system";
import type { CodexPaymentSourcePreference } from "@cocalc/util/ai/codex";

export type CodexPaymentSourceOption = {
  value: CodexPaymentSourcePreference;
  label: string;
  description: string;
  disabled?: boolean;
};

// Whether the CoCalc Membership can pay for Codex for this account: the site
// funds Codex (site-funded Codex on) and the membership includes AI usage.
// The payment choices, the composer's label, its tooltip and its accessible
// name all use this, so none promises membership funding that is not there.
export function membershipCodexAvailable(
  paymentSource?: CodexPaymentSourceInfo,
): boolean {
  return (
    paymentSource?.hasSiteApiKey === true &&
    paymentSource.siteFundedCodex?.enabled === true &&
    paymentSource.siteAiUsageLimitPositive !== false
  );
}

// The payment source to show for the next turn. The server reports the site
// key as the automatic fallback even when the membership cannot pay (the
// turn is then refused before it starts), so that is shown as no source.
export function displayedCodexPaymentSource(
  paymentSource?: CodexPaymentSourceInfo,
): CodexPaymentSourceInfo["source"] | undefined {
  if (paymentSource == null) return undefined;
  if (
    !lite &&
    paymentSource.source === "site-api-key" &&
    !membershipCodexAvailable(paymentSource)
  ) {
    return "none";
  }
  return paymentSource.source;
}

// Why the membership cannot pay, and what to do instead.
function membershipUnavailableText(
  paymentSource?: CodexPaymentSourceInfo,
): string {
  return paymentSource?.siteFundedCodex?.enabled === true
    ? "Your CoCalc Membership cannot pay for Codex for this account. Connect your own ChatGPT plan or OpenAI API key in AI settings."
    : "No membership includes AI on this site. AI in CoCalc uses your own ChatGPT plan or OpenAI API key; connect one in AI settings.";
}

export function getCodexPaymentSourceOptions(
  paymentSource?: CodexPaymentSourceInfo,
): CodexPaymentSourceOption[] {
  const includedAvailable = membershipCodexAvailable(paymentSource);
  return [
    {
      value: "auto",
      label: "Automatic",
      description: lite
        ? "Use the designated local ChatGPT subscription, then configured API keys."
        : includedAvailable
          ? "Prefer your ChatGPT Plan, then project or account API keys, then your CoCalc Membership."
          : "Prefer your ChatGPT Plan, then project or account API keys.",
    },
    ...(lite
      ? paymentSource?.hasSiteApiKey
        ? [
            {
              value: "site-api-key" as const,
              label: "Site OpenAI API key",
              description: "Charge the locally configured site OpenAI API key.",
            },
          ]
        : []
      : [
          {
            value: "site-api-key" as const,
            label: "CoCalc Membership",
            description: includedAvailable
              ? "Use the Codex allowance provided by your CoCalc membership."
              : paymentSource?.siteFundedCodex?.enabled === false
                ? "No membership includes AI on this site. AI in CoCalc uses your own ChatGPT plan or OpenAI API key."
                : paymentSource?.siteAiUsageLimitPositive === false
                  ? "Not included with your membership. AI in CoCalc uses your own ChatGPT plan or OpenAI API key."
                  : "CoCalc Membership usage is unavailable right now.",
            disabled: !includedAvailable,
          },
        ]),
    ...(paymentSource?.hasSubscription || paymentSource?.subscriptions?.length
      ? [
          {
            value: "subscription" as const,
            label: "ChatGPT Plan",
            description:
              "Use the ChatGPT subscription connected to your CoCalc account.",
          },
        ]
      : []),
    ...(paymentSource?.hasProjectApiKey
      ? [
          {
            value: "project-api-key" as const,
            label: "Project OpenAI API key",
            description: "Charge this project's configured OpenAI API key.",
          },
        ]
      : []),
    ...(paymentSource?.hasAccountApiKey
      ? [
          {
            value: "account-api-key" as const,
            label: "Account OpenAI API key",
            description: "Charge your account's configured OpenAI API key.",
          },
        ]
      : []),
    ...(lite &&
    paymentSource?.sharedHomeMode &&
    paymentSource.sharedHomeMode !== "disabled"
      ? [
          {
            value: "shared-home" as const,
            label: "Local Codex auth",
            description: "Use the API key in the local Codex auth file.",
          },
        ]
      : []),
  ];
}

export type CodexModelPayer = {
  // Short suffix for a model menu entry, e.g. "included".
  label: string;
  // Choosing this model needs a ChatGPT plan or API key that is not connected.
  needsConnection: boolean;
  // Payment source to switch to when choosing this model leaves the
  // membership allowance.
  switchTo?: CodexPaymentSourcePreference;
};

// Who pays for a model, shown only while the CoCalc Membership allowance is
// in effect: it covers one fixed model, and every other model needs the
// user's own ChatGPT plan or API key.
export function getCodexModelPayer(
  model: string,
  paymentSource?: CodexPaymentSourceInfo,
): CodexModelPayer | undefined {
  const policy = paymentSource?.siteFundedCodex?.policy;
  if (
    lite ||
    paymentSource?.source !== "site-api-key" ||
    paymentSource.siteFundedCodex?.enabled !== true ||
    !policy
  ) {
    return undefined;
  }
  if (model === policy.model) {
    return { label: "included", needsConnection: false };
  }
  const plan = !!(
    paymentSource.hasSubscription || paymentSource.subscriptions?.length
  );
  const switchTo: CodexPaymentSourcePreference | undefined = plan
    ? "subscription"
    : paymentSource.hasProjectApiKey
      ? "project-api-key"
      : paymentSource.hasAccountApiKey
        ? "account-api-key"
        : undefined;
  const key = paymentSource.hasProjectApiKey || paymentSource.hasAccountApiKey;
  return {
    label:
      plan && !key
        ? "your ChatGPT plan"
        : key && !plan
          ? "your API key"
          : "your ChatGPT plan or API key",
    needsConnection: switchTo == null,
    switchTo,
  };
}

const CACHE_TTL_MS = 15_000;
type PaymentSourceCacheEntry = {
  paymentSource?: CodexPaymentSourceInfo;
  error?: string;
  fetchedAt: number;
};

const paymentSourceCache = new Map<string, PaymentSourceCacheEntry>();
const paymentSourceInflight = new Map<
  string,
  Promise<PaymentSourceCacheEntry>
>();
let paymentSourceGeneration = 0;
const paymentSourceListeners = new Set<() => void>();

/**
 * Something was connected or removed: forget what was loaded before, including
 * answers still on their way, and reload it in every open conversation.
 */
export function invalidateCodexPaymentSources(): void {
  paymentSourceGeneration++;
  paymentSourceCache.clear();
  paymentSourceInflight.clear();
  for (const reload of [...paymentSourceListeners]) reload();
}

function cacheKey(
  projectId?: string,
  preference: CodexPaymentSourcePreference = "auto",
  credentialId?: string,
): string {
  return `${projectId?.trim() || ""}:${preference}:${credentialId ?? ""}`;
}

function getCachedPaymentSource(
  projectId?: string,
  preference: CodexPaymentSourcePreference = "auto",
  credentialId?: string,
): PaymentSourceCacheEntry | undefined {
  return paymentSourceCache.get(cacheKey(projectId, preference, credentialId));
}

async function fetchPaymentSourceCached({
  projectId,
  force = false,
  preference = "auto",
  credentialId,
}: {
  projectId?: string;
  force?: boolean;
  preference?: CodexPaymentSourcePreference;
  credentialId?: string;
}): Promise<PaymentSourceCacheEntry> {
  const key = cacheKey(projectId, preference, credentialId);
  const cached = paymentSourceCache.get(key);
  const now = Date.now();
  if (!force && cached && now - cached.fetchedAt <= CACHE_TTL_MS) {
    return cached;
  }
  const existing = paymentSourceInflight.get(key);
  if (existing) return existing;

  const generation = paymentSourceGeneration;
  const save = (entry: PaymentSourceCacheEntry) => {
    if (generation === paymentSourceGeneration)
      paymentSourceCache.set(key, entry);
  };
  const promise = (async (): Promise<PaymentSourceCacheEntry> => {
    try {
      const result =
        await webapp_client.conat_client.hub.system.getCodexPaymentSource({
          project_id: projectId?.trim() || undefined,
          preference,
          credential_id: credentialId,
        });
      const entry: PaymentSourceCacheEntry = {
        paymentSource: result as CodexPaymentSourceInfo,
        fetchedAt: Date.now(),
      };
      save(entry);
      return entry;
    } catch (err) {
      const previousPaymentSource = paymentSourceCache.get(key)?.paymentSource;
      const entry: PaymentSourceCacheEntry = {
        paymentSource: previousPaymentSource,
        error: `${err}`,
        fetchedAt: Date.now(),
      };
      save(entry);
      return entry;
    } finally {
      if (generation === paymentSourceGeneration)
        paymentSourceInflight.delete(key);
    }
  })();

  paymentSourceInflight.set(key, promise);
  return promise;
}

/** As loaded in the last few seconds, else loaded now. Undefined on failure. */
export async function fetchCodexPaymentSourceRecent(opts: {
  projectId?: string;
  preference?: CodexPaymentSourcePreference;
  credentialId?: string;
}): Promise<CodexPaymentSourceInfo | undefined> {
  const entry = await fetchPaymentSourceCached(opts);
  return entry.error ? undefined : entry.paymentSource;
}

export async function fetchCodexPaymentSourceForSubmit({
  projectId,
  preference = "auto",
  credentialId,
}: {
  projectId?: string;
  preference?: CodexPaymentSourcePreference;
  credentialId?: string;
}): Promise<CodexPaymentSourceInfo> {
  const entry = await fetchPaymentSourceCached({
    projectId,
    preference,
    force: true,
    credentialId,
  });
  if (entry.error) {
    throw new Error(entry.error);
  }
  if (!entry.paymentSource) {
    throw new Error("CoCalc could not determine the Codex payment source.");
  }
  return entry.paymentSource;
}

export function getCodexPaymentSourceShortLabel(
  source: CodexPaymentSourceInfo["source"] | undefined,
): string {
  if (source == null) {
    return "Unknown";
  }
  if (lite) {
    if (source === "subscription") return "ChatGPT Plan";
    if (
      source === "project-api-key" ||
      source === "account-api-key" ||
      source === "site-api-key"
    ) {
      return "OpenAI API Key";
    }
    if (source === "shared-home") {
      return "Local Codex auth";
    }
    return "Unconfigured";
  }
  switch (source) {
    case "subscription":
      return "ChatGPT Plan";
    case "project-api-key":
    case "account-api-key":
      return "API Key";
    case "site-api-key":
      return "Membership";
    case "shared-home":
      return "Shared Home";
    case "none":
    default:
      return "Unconfigured";
  }
}

export function getCodexPaymentSourceLongLabel(
  source: CodexPaymentSourceInfo["source"] | undefined,
): string {
  if (source == null) {
    return "Unknown source";
  }
  if (lite) {
    if (source === "subscription") return "ChatGPT Plan";
    if (
      source === "project-api-key" ||
      source === "account-api-key" ||
      source === "site-api-key"
    ) {
      return "OpenAI API Key";
    }
    if (source === "shared-home") {
      return "Local Codex auth";
    }
    return "Not configured";
  }
  switch (source) {
    case "subscription":
      return "ChatGPT Plan";
    case "project-api-key":
      return "Project OpenAI API Key";
    case "account-api-key":
      return "Account OpenAI API Key";
    case "site-api-key":
      return "your CoCalc Membership";
    case "shared-home":
      return "Shared ~/.codex";
    case "none":
    default:
      return "No configured source";
  }
}

export function getCodexPaymentSourceTooltip(
  paymentSource?: CodexPaymentSourceInfo,
): string {
  if (lite) {
    if (!paymentSource) {
      return "Checking local Codex configuration...";
    }
    switch (paymentSource.source) {
      case "subscription":
        return "Codex will use your ChatGPT Plan. ChatGPT shows the exact plan and remaining Codex usage.";
      case "project-api-key":
      case "account-api-key":
      case "site-api-key":
        return "Codex will use your OpenAI API key.";
      case "shared-home":
        return "Codex will use local auth from ~/.codex.";
      case "none":
      default:
        return "Configure either a ChatGPT Plan or an OpenAI API key.";
    }
  }
  if (!paymentSource) {
    return "Checking likely payment source for the next Codex turn...";
  }
  const membership = membershipCodexAvailable(paymentSource);
  const source = displayedCodexPaymentSource(paymentSource);
  const parts = [
    `Source for the next turn: ${getCodexPaymentSourceLongLabel(source)}.`,
  ];
  if ((paymentSource.preference ?? "auto") === "auto") {
    parts.push(
      membership
        ? "Automatic order: ChatGPT Plan → Project OpenAI API key → Account OpenAI API key → CoCalc Membership."
        : "Automatic order: ChatGPT Plan → Project OpenAI API key → Account OpenAI API key.",
    );
  }
  if (paymentSource.unavailableReason) {
    parts.push(paymentSource.unavailableReason);
  }
  if (source === "site-api-key") {
    if (
      !paymentSource.hasSubscription &&
      !paymentSource.hasProjectApiKey &&
      !paymentSource.hasAccountApiKey
    ) {
      parts.push(
        "Connect a personal ChatGPT plan or API key to choose other settings.",
      );
    }
  } else if (
    source === "none" ||
    (paymentSource.preference ?? "auto") === "site-api-key"
  ) {
    if (!membership) parts.push(membershipUnavailableText(paymentSource));
  }
  return parts.join(" ");
}

export function useCodexPaymentSource({
  projectId,
  preference = "auto",
  credentialId,
  enabled = true,
  pollMs = 60_000,
}: {
  projectId?: string;
  preference?: CodexPaymentSourcePreference;
  credentialId?: string;
  enabled?: boolean;
  pollMs?: number;
}) {
  const [paymentSource, setPaymentSource] = useState<
    CodexPaymentSourceInfo | undefined
  >(undefined);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [refreshToken, setRefreshToken] = useState<number>(0);
  const [resolvedKey, setResolvedKey] = useState<string>();
  const currentKey = cacheKey(projectId, preference, credentialId);

  const refresh = useCallback(() => setRefreshToken((x) => x + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setResolvedKey(currentKey);
    const cached = getCachedPaymentSource(projectId, preference, credentialId);
    if (cached?.paymentSource) {
      setPaymentSource(cached.paymentSource);
      setError(cached.error ?? "");
    } else if (cached?.error) {
      setPaymentSource(undefined);
      setError(cached.error);
    } else {
      setPaymentSource(undefined);
      setError("");
    }
    const load = async () => {
      setLoading(true);
      try {
        const entry = await fetchPaymentSourceCached({
          projectId,
          force: refreshToken > 0,
          preference,
          credentialId,
        });
        if (cancelled) return;
        if (entry.paymentSource) {
          setPaymentSource(entry.paymentSource);
          setError(entry.error ?? "");
        } else {
          setPaymentSource(undefined);
          setError(entry.error ?? "");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [credentialId, currentKey, enabled, preference, projectId, refreshToken]);

  useEffect(() => {
    if (!enabled) return;
    paymentSourceListeners.add(refresh);
    return () => {
      paymentSourceListeners.delete(refresh);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const interval = setInterval(
      () => {
        setRefreshToken((x) => x + 1);
      },
      Math.max(10_000, pollMs),
    );
    return () => clearInterval(interval);
  }, [enabled, pollMs]);

  const currentPaymentSource =
    resolvedKey === currentKey && enabled ? paymentSource : undefined;
  const currentError = resolvedKey === currentKey && enabled ? error : "";
  const currentLoading = enabled && (loading || resolvedKey !== currentKey);
  const displayedSource = displayedCodexPaymentSource(currentPaymentSource);
  const isSiteBilled = displayedSource === "site-api-key";

  const shortLabel = useMemo(
    () => getCodexPaymentSourceShortLabel(displayedSource),
    [displayedSource],
  );

  const tooltip = useMemo(
    () => getCodexPaymentSourceTooltip(currentPaymentSource),
    [currentPaymentSource],
  );

  return {
    paymentSource: currentPaymentSource,
    loading: currentLoading,
    error: currentError,
    refresh,
    isSiteBilled,
    shortLabel,
    tooltip,
  };
}
