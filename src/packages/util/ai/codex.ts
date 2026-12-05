export interface CodexReasoningLevel {
  id: "low" | "medium" | "high" | "extra_high" | "max" | "ultra";
  label: string;
  description: string;
  default?: boolean;
}

export interface CodexModelInfo {
  name: string;
  description?: string;
  reasoning?: CodexReasoningLevel[];
  serviceTiers?: CodexServiceTierInfo[];
}

export type CodexReasoningId = CodexReasoningLevel["id"];
export type CodexServiceTier = "standard" | "fast";

export type CodexPaymentSourcePreference =
  | "auto"
  | "subscription"
  // Internal wire value for an explicitly selected credential. Older hosts do
  // not recognize it as the legacy subscription default and therefore fail
  // instead of silently running a turn with a different account.
  | "subscription-credential"
  | "project-api-key"
  | "account-api-key"
  | "site-api-key"
  | "shared-home";

export interface CodexServiceTierInfo {
  id: CodexServiceTier;
  label: string;
  description: string;
  default?: boolean;
}

export type CodexSessionMode =
  | "auto"
  | "read-only"
  | "workspace-write"
  | "full-access";

export interface CodexSessionConfig {
  workingDirectory?: string;
  sessionId?: string;
  model?: string;
  reasoning?: CodexReasoningId;
  serviceTier?: CodexServiceTier;
  allowWrite?: boolean;
  sessionMode?: CodexSessionMode;
  env?: Record<string, string>;
  codexPathOverride?: string;
  paymentSource?: CodexPaymentSourcePreference;
  /** Opaque account-owned credential selector for subscription turns. */
  credentialId?: string;
  // Account-wide limit for spawned workers. The manager thread is not counted.
  maxConcurrentSubagents?: number;
}

export function normalizeCodexSessionId(
  sessionId?: string | null,
): string | undefined {
  const trimmed = `${sessionId ?? ""}`.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveCodexSessionMode(
  config?: CodexSessionConfig,
): CodexSessionMode {
  const mode = config?.sessionMode;
  if (
    mode === "auto" ||
    mode === "read-only" ||
    mode === "workspace-write" ||
    mode === "full-access"
  ) {
    return mode;
  }
  if (typeof config?.allowWrite === "boolean") {
    return config.allowWrite ? "auto" : "read-only";
  }
  return "auto";
}

export const DEFAULT_CODEX_MODEL_NAME = "gpt-6.2-sol";
export const CODEX_FAST_SERVICE_TIER_REQUEST_VALUE = "fast";
// These 0.151 features are disabled by default upstream. Keep every CoCalc
// app-server launch path on the same rollout format and maintenance policy.
export const CODEX_APP_SERVER_FEATURE_ARGS = [
  "--enable",
  "image_generation",
  "--enable",
  "background_paginated_rollout_migration",
  "--enable",
  "local_thread_store_compression",
] as const;

const GPT_5_6_SOL_REASONING_LEVELS: CodexReasoningLevel[] = [
  {
    id: "low",
    label: "Low",
    description: "Fast responses with lighter reasoning.",
    default: true,
  },
  {
    id: "medium",
    label: "Medium",
    description: "Balances speed and reasoning depth for everyday tasks.",
  },
  {
    id: "high",
    label: "High",
    description: "Greater reasoning depth for complex problems.",
  },
  {
    id: "extra_high",
    label: "Extra high",
    description: "Extra high reasoning depth for complex problems.",
  },
  {
    id: "max",
    label: "Max",
    description: "Maximum reasoning depth for the hardest problems.",
  },
  {
    id: "ultra",
    label: "Ultra",
    description: "Maximum reasoning with automatic task delegation.",
  },
];

const GPT_5_6_REASONING_LEVELS: CodexReasoningLevel[] = [
  {
    id: "low",
    label: "Low",
    description: "Fast responses with lighter reasoning.",
  },
  {
    id: "medium",
    label: "Medium",
    description: "Balances speed and reasoning depth for everyday tasks.",
    default: true,
  },
  {
    id: "high",
    label: "High",
    description: "Greater reasoning depth for complex problems.",
  },
  {
    id: "extra_high",
    label: "Extra high",
    description: "Extra high reasoning depth for complex problems.",
  },
  {
    id: "max",
    label: "Max",
    description: "Maximum reasoning depth for the hardest problems.",
  },
  {
    id: "ultra",
    label: "Ultra",
    description: "Maximum reasoning with automatic task delegation.",
  },
];

const GPT_5_6_LUNA_REASONING_LEVELS: CodexReasoningLevel[] = [
  {
    id: "low",
    label: "Low",
    description: "Fast responses with lighter reasoning.",
  },
  {
    id: "medium",
    label: "Medium",
    description: "Balances speed and reasoning depth for everyday tasks.",
    default: true,
  },
  {
    id: "high",
    label: "High",
    description: "Greater reasoning depth for complex problems.",
  },
  {
    id: "extra_high",
    label: "Extra high",
    description: "Extra high reasoning depth for complex problems.",
  },
  {
    id: "max",
    label: "Max",
    description: "Maximum reasoning depth for the hardest problems.",
  },
];

const FAST_SERVICE_TIER: CodexServiceTierInfo = {
  id: "fast",
  label: "Fast",
  description: "1.5x speed with higher Codex credit usage.",
};

// Credential-specific model/list responses override these fallback capabilities.
// Match the 0.172.0 bundled catalog, including its reasoning defaults.
export const DEFAULT_CODEX_MODELS: CodexModelInfo[] = [
  {
    name: DEFAULT_CODEX_MODEL_NAME,
    description: "Latest workhorse model for coding and everyday work.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [
      {
        ...FAST_SERVICE_TIER,
        description: "2x speed with higher Codex credit usage.",
      },
    ],
  },
  {
    name: "gpt-6.2-astra",
    description: "Frontier intelligence for the most demanding work.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [
      {
        ...FAST_SERVICE_TIER,
        description: "2x speed with higher Codex credit usage.",
      },
    ],
  },
  {
    name: "gpt-6.1-terra",
    description: "Efficient model for visual understanding and computer use.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
  {
    name: "gpt-6.1-sol",
    description: "Previous generation workhorse model.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [
      {
        ...FAST_SERVICE_TIER,
        description: "2x speed with higher Codex credit usage.",
      },
    ],
  },
  {
    name: "gpt-6-astra",
    description: "Previous generation frontier model.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [
      {
        ...FAST_SERVICE_TIER,
        description: "2x speed with higher Codex credit usage.",
      },
    ],
  },
  {
    name: "gpt-6-sol",
    description: "Older generation workhorse model.",
    reasoning: GPT_5_6_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
  {
    name: "gpt-6-luna",
    description: "Fast and affordable model for easier tasks.",
    reasoning: GPT_5_6_LUNA_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
  {
    name: "gpt-5.6-sol",
    description: "Older generation workhorse model.",
    reasoning: GPT_5_6_SOL_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
  {
    name: "gpt-5.6-terra",
    description: "Older balanced model for straightforward work.",
    reasoning: GPT_5_6_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
  {
    name: "gpt-5.6-luna",
    description: "Older fast and efficient model.",
    reasoning: GPT_5_6_LUNA_REASONING_LEVELS,
    serviceTiers: [FAST_SERVICE_TIER],
  },
];

// Display order is independent of the default for new or unconfigured chats.
export const DEFAULT_CODEX_MODEL_INFO = DEFAULT_CODEX_MODELS.find(
  ({ name }) => name === DEFAULT_CODEX_MODEL_NAME,
)!;

const CODEX_MODEL_NAME_SET = new Set(
  DEFAULT_CODEX_MODELS.map((model) => model.name.toLowerCase()),
);

const CODEX_MODEL_ALIASES = new Set([
  "codex-agent",
  "gpt-5.6",
  "openai-codex-agent",
  // Recognize historical thread metadata without offering retired models.
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.2",
]);

const CODEX_MODEL_CANONICAL_ALIASES = new Map([["gpt-5.6", "gpt-5.6-sol"]]);

// For launches without a live credential catalog, not historical thread routing.
export function resolveCurrentCodexModel(model?: string): string | undefined {
  if (typeof model !== "string") return undefined;
  const raw = model.trim().toLowerCase();
  if (!raw) return undefined;
  const canonical = CODEX_MODEL_CANONICAL_ALIASES.get(raw) ?? raw;
  return CODEX_MODEL_NAME_SET.has(canonical) ? canonical : undefined;
}

export function isCodexModelName(model?: string): boolean {
  if (typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  if (CODEX_MODEL_ALIASES.has(normalized)) return true;
  if (CODEX_MODEL_NAME_SET.has(normalized)) return true;
  // Backward-compatible fallback for custom codex-style slugs.
  return normalized.includes("codex");
}

export function normalizeCodexServiceTier(
  serviceTier?: string | null,
): CodexServiceTier {
  return serviceTier === "fast" ? "fast" : "standard";
}

export function codexModelSupportsFastMode(model?: string): boolean {
  const raw = `${model ?? ""}`.trim().toLowerCase();
  const normalized = CODEX_MODEL_CANONICAL_ALIASES.get(raw) ?? raw;
  return (
    DEFAULT_CODEX_MODELS.find(
      (entry) => entry.name === normalized,
    )?.serviceTiers?.some((tier) => tier.id === "fast") === true
  );
}

export function resolveCodexServiceTier(
  config?: Pick<CodexSessionConfig, "model" | "serviceTier"> | null,
): CodexServiceTier {
  const serviceTier = normalizeCodexServiceTier(config?.serviceTier);
  if (serviceTier !== "fast") return "standard";
  const rawModel = `${config?.model ?? ""}`.trim().toLowerCase();
  if (!rawModel) return "standard";
  const model = CODEX_MODEL_CANONICAL_ALIASES.get(rawModel) ?? rawModel;
  const knownModel = DEFAULT_CODEX_MODELS.find((entry) => entry.name === model);
  // Dynamic account catalogs can advertise models before this fallback list is
  // updated. Preserve an explicit Fast selection for those models; Codex is the
  // final authority and will reject a stale or unsupported capability.
  return knownModel == null || codexModelSupportsFastMode(model)
    ? "fast"
    : "standard";
}

export function codexServiceTierForAppServer(
  config?: Pick<CodexSessionConfig, "model" | "serviceTier"> | null,
): string | null {
  return resolveCodexServiceTier(config) === "fast"
    ? CODEX_FAST_SERVICE_TIER_REQUEST_VALUE
    : null;
}
