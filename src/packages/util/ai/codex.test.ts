import {
  codexServiceTierForAppServer,
  DEFAULT_CODEX_MODELS,
  DEFAULT_CODEX_MODEL_INFO,
  isCodexModelName,
  resolveCurrentCodexModel,
  resolveCodexServiceTier,
} from "./codex";

describe("DEFAULT_CODEX_MODELS", () => {
  it.each(DEFAULT_CODEX_MODELS.map(({ name }) => name))(
    "accepts current launch model %s",
    (name) => expect(resolveCurrentCodexModel(name)).toBe(name),
  );

  it("canonicalizes current aliases for launch", () => {
    expect(resolveCurrentCodexModel(" GPT-5.6 ")).toBe("gpt-5.6-sol");
  });

  it.each([undefined, "", "codex-agent", "gpt-5-codex", "gpt-4o"])(
    "does not launch non-catalog model %s",
    (name) => expect(resolveCurrentCodexModel(name)).toBeUndefined(),
  );

  it.each(["gpt-6-sol", "gpt-6-luna"])(
    "recognizes %s with max reasoning and medium default",
    (name) => {
      expect(isCodexModelName(name)).toBe(true);
      expect(
        DEFAULT_CODEX_MODELS.find((model) => model.name === name),
      ).toMatchObject({
        reasoning: expect.arrayContaining([
          expect.objectContaining({ id: "medium", default: true }),
          expect.objectContaining({ id: "max" }),
        ]),
      });
    },
  );

  it.each(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.2"])(
    "recognizes historical %s threads without offering it",
    (name) => {
      expect(isCodexModelName(name)).toBe(true);
      expect(resolveCurrentCodexModel(name)).toBeUndefined();
      expect(DEFAULT_CODEX_MODELS.some((model) => model.name === name)).toBe(
        false,
      );
    },
  );

  it("offers exactly the current ten Codex models", () => {
    expect(DEFAULT_CODEX_MODELS.map((model) => model.name)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
  });

  it("recognizes Astra and exposes its upstream reasoning and Fast mode", () => {
    expect(isCodexModelName("gpt-6-astra")).toBe(true);
    const astra = DEFAULT_CODEX_MODELS.find(
      ({ name }) => name === "gpt-6-astra",
    );
    expect(astra?.reasoning?.map(({ id }) => id)).toEqual([
      "low",
      "medium",
      "high",
      "extra_high",
      "max",
      "ultra",
    ]);
    expect(
      astra?.reasoning?.filter(({ default: selected }) => selected),
    ).toEqual([expect.objectContaining({ id: "low" })]);
    expect(
      resolveCodexServiceTier({ model: "gpt-6-astra", serviceTier: "fast" }),
    ).toBe("fast");
  });

  it("recognizes gpt-5.6 models as codex model names", () => {
    expect(isCodexModelName("gpt-5.6")).toBe(true);
    expect(isCodexModelName("gpt-5.6-sol")).toBe(true);
    expect(isCodexModelName("gpt-5.6-terra")).toBe(true);
    expect(isCodexModelName("gpt-5.6-luna")).toBe(true);
    expect(isCodexModelName("gpt-5.5")).toBe(true);
  });

  it("defaults new chats to GPT-6.2 Sol with upstream low reasoning", () => {
    expect(DEFAULT_CODEX_MODEL_INFO).toMatchObject({
      name: "gpt-6.2-sol",
      reasoning: expect.arrayContaining([
        expect.objectContaining({ id: "low", default: true }),
        expect.objectContaining({ id: "max" }),
        expect.objectContaining({ id: "ultra" }),
      ]),
    });
    expect(isCodexModelName("gpt-6.2-sol")).toBe(true);
    expect(
      resolveCodexServiceTier({ model: "gpt-6.2-sol", serviceTier: "fast" }),
    ).toBe("fast");
  });

  // The 0.172.0 bundled catalog (codex-rs/models-manager/models.json) gives
  // each of these low..ultra reasoning, a low default and a Fast tier.
  it.each(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol"])(
    "offers %s with low..ultra reasoning, a low default and Fast mode",
    (name) => {
      const model = DEFAULT_CODEX_MODELS.find((entry) => entry.name === name);
      expect(model?.reasoning?.map(({ id }) => id)).toEqual([
        "low",
        "medium",
        "high",
        "extra_high",
        "max",
        "ultra",
      ]);
      expect(
        model?.reasoning?.filter(({ default: selected }) => selected),
      ).toEqual([expect.objectContaining({ id: "low" })]);
      expect(resolveCodexServiceTier({ model: name, serviceTier: "fast" })).toBe(
        "fast",
      );
    },
  );

  it("exposes the newly advertised ultra effort on GPT-6 Sol", () => {
    expect(
      DEFAULT_CODEX_MODELS.find(
        ({ name }) => name === "gpt-6-sol",
      )?.reasoning?.map(({ id }) => id),
    ).toContain("ultra");
  });

  it("exposes upstream max reasoning on gpt-5.6 family models", () => {
    const modelReasoning = new Map(
      DEFAULT_CODEX_MODELS.map((model) => [
        model.name,
        model.reasoning?.map((reasoning) => reasoning.id) ?? [],
      ]),
    );
    expect(modelReasoning.get("gpt-5.6-sol")).toEqual([
      "low",
      "medium",
      "high",
      "extra_high",
      "max",
      "ultra",
    ]);
    expect(modelReasoning.get("gpt-5.6-terra")).toEqual([
      "low",
      "medium",
      "high",
      "extra_high",
      "max",
      "ultra",
    ]);
    expect(modelReasoning.get("gpt-5.6-luna")).toEqual([
      "low",
      "medium",
      "high",
      "extra_high",
      "max",
    ]);
  });

  it("only enables fast service tier for models that support it", () => {
    expect(
      resolveCodexServiceTier({
        model: "gpt-5.6-sol",
        serviceTier: "fast",
      }),
    ).toBe("fast");
    expect(
      resolveCodexServiceTier({
        model: "gpt-5.6",
        serviceTier: "fast",
      }),
    ).toBe("fast");
    expect(
      codexServiceTierForAppServer({
        model: "gpt-5.6-sol",
        serviceTier: "fast",
      }),
    ).toBe("fast");
    expect(
      resolveCodexServiceTier({
        model: "gpt-6-luna",
        serviceTier: "standard",
      }),
    ).toBe("standard");
    expect(
      resolveCodexServiceTier({
        model: "newly-advertised-model",
        serviceTier: "fast",
      }),
    ).toBe("fast");
    expect(
      codexServiceTierForAppServer({
        model: "newly-advertised-model",
        serviceTier: "fast",
      }),
    ).toBe("fast");
    expect(codexServiceTierForAppServer({ model: "gpt-5.6-sol" })).toBe(null);
  });
});
