/** @jest-environment jsdom */

jest.mock("@cocalc/frontend/lite", () => ({ lite: false }));

import {
  displayedCodexPaymentSource,
  getCodexModelPayer,
  getCodexPaymentSourceOptions,
  getCodexPaymentSourceShortLabel,
  getCodexPaymentSourceTooltip,
} from "../use-codex-payment-source";

describe("Codex payment source choices", () => {
  const available = {
    source: "subscription" as const,
    preference: "auto" as const,
    hasSubscription: true,
    hasProjectApiKey: false,
    hasAccountApiKey: false,
    hasSiteApiKey: true,
    siteAiUsageLimitPositive: true,
    siteFundedCodex: { enabled: true },
    sharedHomeMode: "disabled" as const,
  };

  it("offers membership usage even when a ChatGPT credential takes precedence", () => {
    const options = getCodexPaymentSourceOptions(available);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "auto" }),
        expect.objectContaining({
          value: "site-api-key",
          disabled: false,
        }),
        expect.objectContaining({ value: "subscription" }),
      ]),
    );
  });

  it("offers replacement subscriptions when the selected credential was deleted", () => {
    const options = getCodexPaymentSourceOptions({
      ...available,
      source: "none",
      preference: "subscription",
      hasSubscription: false,
      credentialId: undefined,
      subscriptions: [
        {
          id: "replacement-credential",
          email: "replacement@example.com",
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "subscription" }),
      ]),
    );
  });

  it("disables membership usage when the site-funded policy is unavailable", () => {
    const options = getCodexPaymentSourceOptions({
      ...available,
      siteFundedCodex: { enabled: false },
    });
    const membership = options.find(({ value }) => value === "site-api-key");
    expect(membership).toEqual(expect.objectContaining({ disabled: true }));
    // site-funded Codex OFF: say AI is bring-your-own, not "upgrade"
    expect(membership?.description).toMatch(
      /AI in CoCalc uses your own ChatGPT plan or OpenAI API key/,
    );
    expect(
      options.find(({ value }) => value === "auto")?.description,
    ).not.toMatch(/Membership/);
  });

  it("with site-funded Codex ON, offers membership usage, not bring-your-own only", () => {
    const options = getCodexPaymentSourceOptions(available);
    expect(
      options.find(({ value }) => value === "site-api-key")?.description,
    ).toBe("Use the Codex allowance provided by your CoCalc membership.");
    expect(options.find(({ value }) => value === "auto")?.description).toMatch(
      /then your CoCalc Membership/,
    );
  });

  it("only describes precedence for automatic selection", () => {
    expect(getCodexPaymentSourceTooltip(available)).toContain(
      "Automatic order",
    );
    expect(
      getCodexPaymentSourceTooltip({
        ...available,
        source: "site-api-key",
        preference: "site-api-key",
      }),
    ).not.toContain("Automatic order");
  });

  it("uses a compact label for membership usage", () => {
    expect(getCodexPaymentSourceShortLabel("site-api-key")).toBe("Membership");
  });

  it("keeps membership tooltip copy concise when ChatGPT is connected", () => {
    const tooltip = getCodexPaymentSourceTooltip({
      ...available,
      source: "site-api-key",
      preference: "site-api-key",
    });
    expect(tooltip).toBe("Source for the next turn: your CoCalc Membership.");
  });

  it("suggests personal credentials only when none are connected", () => {
    const tooltip = getCodexPaymentSourceTooltip({
      ...available,
      source: "site-api-key",
      preference: "site-api-key",
      hasSubscription: false,
    });
    expect(tooltip).toContain(
      "Connect a personal ChatGPT plan or API key to choose other settings.",
    );
  });
});

describe("who pays for each model", () => {
  const membership = {
    source: "site-api-key" as const,
    preference: "auto" as const,
    hasSubscription: false,
    hasProjectApiKey: false,
    hasAccountApiKey: false,
    hasSiteApiKey: true,
    siteAiUsageLimitPositive: true,
    siteFundedCodex: {
      enabled: true,
      policy: { model: "gpt-6-luna", reasoning: "medium" as const },
    },
    sharedHomeMode: "disabled" as const,
  };

  it("marks the membership model as included and asks to connect for others", () => {
    expect(getCodexModelPayer("gpt-6-luna", membership)).toEqual({
      label: "included",
      needsConnection: false,
    });
    expect(getCodexModelPayer("gpt-6-astra", membership)).toEqual({
      label: "your ChatGPT plan or API key",
      needsConnection: true,
      switchTo: undefined,
    });
  });

  it("names the connected credential and switches to it", () => {
    expect(
      getCodexModelPayer("gpt-6-astra", {
        ...membership,
        hasSubscription: true,
      }),
    ).toEqual({
      label: "your ChatGPT plan",
      needsConnection: false,
      switchTo: "subscription",
    });
    expect(
      getCodexModelPayer("gpt-6-astra", {
        ...membership,
        hasAccountApiKey: true,
      }),
    ).toEqual({
      label: "your API key",
      needsConnection: false,
      switchTo: "account-api-key",
    });
  });

  it("adds nothing when the membership allowance is not in effect", () => {
    expect(
      getCodexModelPayer("gpt-6-astra", {
        ...membership,
        source: "subscription",
        hasSubscription: true,
      }),
    ).toBeUndefined();
    expect(
      getCodexModelPayer("gpt-6-luna", {
        ...membership,
        siteFundedCodex: { enabled: false },
      }),
    ).toBeUndefined();
  });
});

describe("the composer's payment label and tooltip follow site-funded Codex", () => {
  const off = {
    preference: "auto" as const,
    hasSubscription: false,
    hasProjectApiKey: false,
    hasAccountApiKey: false,
    hasSiteApiKey: true,
    siteAiUsageLimitPositive: true,
    siteFundedCodex: { enabled: false },
    sharedHomeMode: "disabled" as const,
  };
  const shown = (paymentSource) => ({
    label: getCodexPaymentSourceShortLabel(
      displayedCodexPaymentSource(paymentSource),
    ),
    tooltip: getCodexPaymentSourceTooltip(paymentSource),
  });

  it("OFF, automatic falls back to the site key: no membership promise", () => {
    const { label, tooltip } = shown({ ...off, source: "site-api-key" });
    expect(label).not.toBe("Membership");
    expect(label).toBe("Unconfigured");
    expect(tooltip).not.toMatch(/your CoCalc Membership/);
    expect(tooltip).not.toMatch(/→ CoCalc Membership/);
    expect(tooltip).toMatch(/AI in CoCalc uses your own ChatGPT plan/);
  });

  it("OFF, no source at all: the automatic order leaves out the membership", () => {
    const { tooltip } = shown({ ...off, hasSiteApiKey: false, source: "none" });
    expect(tooltip).not.toMatch(/CoCalc Membership/);
    expect(tooltip).toMatch(/AI in CoCalc uses your own ChatGPT plan/);
  });

  it("OFF, using an account API key: the automatic order leaves out the membership", () => {
    const { label, tooltip } = shown({
      ...off,
      hasAccountApiKey: true,
      source: "account-api-key",
    });
    expect(label).toBe("API Key");
    expect(tooltip).not.toMatch(/CoCalc Membership/);
  });

  it("ON, a paid membership: shows and orders the membership", () => {
    const { label, tooltip } = shown({
      ...off,
      siteFundedCodex: { enabled: true },
      source: "site-api-key",
    });
    expect(label).toBe("Membership");
    expect(tooltip).toMatch(/Source for the next turn: your CoCalc Membership/);
    expect(tooltip).toMatch(/→ CoCalc Membership/);
  });
});
