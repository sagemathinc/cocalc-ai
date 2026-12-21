import type { CodexPaymentSourceInfo } from "@cocalc/conat/hub/api/system";
import {
  buildCodexOnboardingPrompt,
  codexAvailableForOnboarding,
  codexOnboardingFundingDescription,
  codexOnboardingUnavailableMessage,
} from "./codex";

function source(
  value: Partial<CodexPaymentSourceInfo>,
): CodexPaymentSourceInfo {
  return {
    source: "none",
    hasSubscription: false,
    hasProjectApiKey: false,
    hasAccountApiKey: false,
    hasSiteApiKey: false,
    sharedHomeMode: "disabled",
    ...value,
  };
}

describe("Codex onboarding availability", () => {
  it("turns a first-project goal into an action-oriented hidden prompt", () => {
    const prompt = buildCodexOnboardingPrompt(
      "  See benchmarks of some basic number theory algorithms.  ",
    );

    expect(prompt).toContain(
      "<user_goal>\nSee benchmarks of some basic number theory algorithms.\n</user_goal>",
    );
    expect(prompt).toContain("project was just created");
    expect(prompt).toContain("Prefer a runnable Jupyter notebook");
    expect(prompt).toContain("Actually run or otherwise validate");
    expect(prompt).toContain("Do not search browser tabs");
    expect(prompt).toContain("Begin by creating the deliverable");
  });

  it.each<[string, string, boolean]>([
    ["Write my first LaTeX paper with BibTeX", "compile-ready LaTeX", true],
    ["Teach me Linux terminal commands", "terminal-first workflow", true],
    ["Build a small TypeScript app", "appropriate source files", true],
    ["Help me organize my research ideas", "best fits", false],
  ])(
    "uses request-specific guidance for %s",
    (request, expected, excludesNotebook) => {
      const prompt = buildCodexOnboardingPrompt(request);
      expect(prompt).toContain(expected);
      if (excludesNotebook) {
        expect(prompt).toContain("Do not create a notebook");
      } else {
        expect(prompt).not.toContain("Prefer a runnable Jupyter notebook");
      }
    },
  );

  it("points Codex at the starter artifact for contextual onboarding", () => {
    const prompt = buildCodexOnboardingPrompt("Add a chart of the results", {
      kind: "jupyter-python",
      artifact: "/home/user/Welcome.ipynb",
    });
    expect(prompt).toContain("/home/user/Welcome.ipynb");
    expect(prompt).toContain("opening and improving that artifact");
    expect(prompt).toContain("Only the onboarding artifact named above");
  });

  it("requires both a positive allowance and enabled site funding", () => {
    expect(
      codexAvailableForOnboarding(
        source({
          source: "site-api-key",
          hasSiteApiKey: true,
          siteAiUsageLimitPositive: false,
          siteFundedCodex: { enabled: true },
        }),
      ),
    ).toBe(false);
    expect(
      codexAvailableForOnboarding(
        source({
          source: "site-api-key",
          hasSiteApiKey: true,
          siteAiUsageLimitPositive: true,
          siteFundedCodex: { enabled: true },
        }),
      ),
    ).toBe(true);
  });

  it("allows connected personal sources without site funding", () => {
    expect(
      codexAvailableForOnboarding(
        source({ source: "subscription", hasSubscription: true }),
      ),
    ).toBe(true);
    expect(
      codexAvailableForOnboarding(
        source({ source: "account-api-key", hasAccountApiKey: true }),
      ),
    ).toBe(true);
  });

  it("makes the absence of per-prompt CoCalc charges explicit", () => {
    expect(
      codexOnboardingFundingDescription(
        source({ source: "subscription", hasSubscription: true }),
      ),
    ).toContain("will not charge you per prompt");
    expect(
      codexOnboardingFundingDescription(
        source({ source: "site-api-key", hasSiteApiKey: true }),
      ),
    ).toContain("no per-prompt CoCalc charges");
  });
});

describe("Codex onboarding when Codex cannot start", () => {
  it("OFF: says AI uses your own subscription or API key", () => {
    for (const value of [
      source({ siteFundedCodex: { enabled: false } as any }),
      source({}),
      undefined,
    ]) {
      expect(codexOnboardingUnavailableMessage(value)).toMatch(
        /^AI in CoCalc uses your own subscription or API key\./,
      );
    }
  });

  it("ON: does not say AI is bring-your-own only", () => {
    const message = codexOnboardingUnavailableMessage(
      source({ siteFundedCodex: { enabled: true } as any }),
    );
    expect(message).not.toMatch(/uses your own subscription/);
    expect(message).toMatch(/not available for this account/);
  });
});
