// Run after `pnpm build`: node --test acp/__tests__/harness-client.test.cjs
// Compiled tests exercise the real ESM SDK, not a mocked Jest transform.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  AcpHarnessClient,
  isClaudeSubscriptionStatus,
  claudeAccountApiKeySessionMeta,
  DEFAULT_SESSION_LOAD_TIMEOUT_MS,
  resolveSessionLoadTimeoutMs,
} = require("../../dist/acp/harness-client.js");
const { parseAcpHarnessProfile } = require("@cocalc/util/ai/runtime");
const { turnFailureOf } = require("@cocalc/conat/ai/acp/turn-outcome");
const { HarnessAgent } = require("../../dist/acp/harness-agent.js");
const { setAgentTurnUsageRecorder } = require("../../dist/acp/turn-usage.js");
const {
  harnessPrompt,
  harnessSessionGuidance,
} = require("../../dist/acp/harness-context.js");
const {
  harnessQuestionForm,
  QUESTION_POSTED_NOTICE,
} = require("../../dist/acp/harness-questions.js");
const { PassThrough, Writable } = require("node:stream");
const {
  harnessTransport,
  ACP_MAX_FRAME_BYTES,
} = require("../../dist/acp/harness-transport.js");
const {
  ACP_MAX_IMAGE_BYTES,
  ACP_MAX_TOTAL_IMAGE_BYTES,
  ACP_MAX_IMAGES,
  ACP_MAX_PROMPT_BYTES,
  ACP_MAX_OUTBOUND_FRAME_BYTES,
} = require("@cocalc/util/ai/harness-limits");

const claudeAgentAcpBin = process.env.CLAUDE_AGENT_ACP_BIN;

test(
  "qualified Claude recommended-value extension resolves exact models and concrete effort",
  { skip: !claudeAgentAcpBin },
  async () => {
    const directory = path.dirname(realpathSync(claudeAgentAcpBin));
    const { clientSupportsAirCapability } = await import(
      pathToFileURL(path.join(directory, "air-extension.js")).href
    );
    const { buildModelConfigOption } = await import(
      pathToFileURL(path.join(directory, "session-model.js")).href
    );
    const { buildEffortConfigOption } = await import(
      pathToFileURL(path.join(directory, "session-effort.js")).href
    );
    assert.equal(
      clientSupportsAirCapability(
        {
          _meta: {
            jetbrains: {
              air: { version: 1, capabilities: ["recommendedValue"] },
            },
          },
        },
        "recommendedValue",
      ),
      true,
    );
    const infos = [
      {
        value: "default",
        resolvedModel: "claude-opus-test",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
      { value: "opus", resolvedModel: "claude-opus-test" },
    ];
    const models = {
      currentModelId: "default",
      availableModels: [
        { modelId: "default", name: "Default (recommended)" },
        { modelId: "opus", name: "Opus Test" },
      ],
    };
    const model = buildModelConfigOption(models, infos, true);
    assert.equal(model.currentValue, "opus");
    assert.deepEqual(
      model.options.map(({ value }) => value),
      ["opus"],
    );
    assert.equal(
      buildEffortConfigOption(infos, "default", undefined, true).currentValue,
      "medium",
    );
    assert.equal(
      buildEffortConfigOption(infos, "default", "high", true).currentValue,
      "high",
    );
    assert.ok(
      buildEffortConfigOption(infos, "default", undefined, true).options.every(
        ({ value }) => value !== "default",
      ),
    );
    assert.equal(
      buildModelConfigOption(
        models,
        [{ ...infos[0], resolvedModel: "different-model" }, infos[1]],
        true,
      ).currentValue,
      "default",
    );
  },
);

async function probeClaudeAuthMethods(args, remote) {
  const home = await mkdtemp(path.join(os.tmpdir(), "cocalc-claude-auth-"));
  const child = spawn(claudeAgentAcpBin, args, {
    detached: process.platform !== "win32",
    env: {
      HOME: home,
      XDG_CONFIG_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      ...(remote ? { NO_BROWSER: "1" } : {}),
    },
    stdio: "pipe",
  });
  child.stderr.resume();
  const closed = new Promise((resolve) => child.once("close", resolve));
  let response;
  let killError;
  try {
    response = await new Promise((resolve, reject) => {
      let buffer = "";
      const timeout = setTimeout(
        () => reject(Error("ACP auth probe timed out")),
        15000,
      );
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.stdin.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("close", () => {
        clearTimeout(timeout);
        reject(Error("ACP auth probe exited before initialize"));
      });
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            clearTimeout(timeout);
            reject(Error("ACP auth probe returned malformed JSON"));
            return;
          }
          if (message.id !== 1) continue;
          clearTimeout(timeout);
          if (message.error) reject(Error("ACP initialize failed"));
          else resolve(message.result);
        }
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientInfo: { name: "cocalc-qualification", version: "1" },
            clientCapabilities: { auth: { terminal: true } },
          },
        })}\n`,
      );
    });
  } finally {
    if (child.pid) {
      try {
        process.kill(
          process.platform === "win32" ? child.pid : -child.pid,
          "SIGKILL",
        );
      } catch (error) {
        if (error.code !== "ESRCH") killError = error;
      }
    }
    // A failed kill must not prevent filesystem cleanup or mask the probe error.
    if (!killError) await closed;
    await rm(home, { recursive: true, force: true });
  }
  if (killError) throw killError;
  return response.authMethods;
}

test(
  "qualified Claude adapter advertises subscription login only without the API-key guard",
  { skip: !claudeAgentAcpBin },
  async () => {
    const local = await probeClaudeAuthMethods([], false);
    assert.deepEqual(
      local.map(({ id }) => id),
      ["claude-ai-login", "console-login"],
    );
    assert.ok(local.every(({ type }) => type === "terminal"));
    assert.deepEqual(local[0].args, ["--cli", "auth", "login", "--claudeai"]);
    const guarded = await probeClaudeAuthMethods(["--hide-claude-auth"], false);
    assert.deepEqual(
      guarded.map(({ id }) => id),
      ["console-login"],
    );
    const remote = await probeClaudeAuthMethods([], true);
    assert.deepEqual(
      remote.map(({ id }) => id),
      ["claude-login"],
    );
    assert.deepEqual(remote[0].args, ["--cli"]);
  },
);

test(
  "qualified Claude adapter reports API-key billing ahead of a stored subscription",
  { skip: !claudeAgentAcpBin },
  async () => {
    const adapterDirectory = path.dirname(realpathSync(claudeAgentAcpBin));
    const { fromCliStatus } = await import(
      pathToFileURL(path.join(adapterDirectory, "auth-status.js")).href
    );
    const subscription = {
      loggedIn: true,
      apiProvider: "firstParty",
      subscriptionType: "max",
    };
    assert.equal(fromCliStatus(JSON.stringify(subscription)).kind, "account");
    assert.equal(
      fromCliStatus(
        JSON.stringify({
          ...subscription,
          apiKeySource: "ANTHROPIC_API_KEY",
        }),
      ).kind,
      "api_key",
    );
    assert.equal(fromCliStatus("not-json"), undefined);
  },
);

test(
  "qualified Claude adapter negotiates ACP v1 without subscription auth",
  { skip: !claudeAgentAcpBin },
  async (t) => {
    const probeProfile = {
      version: 1,
      kind: "acp",
      id: "claude-code",
      revision: "0.119.0",
      executable: claudeAgentAcpBin,
      args: ["--hide-claude-auth"],
      cwd: "/tmp",
      credentialMode: "project-managed",
      executionPolicy: "full-access",
    };
    const start = (profile) =>
      AcpHarnessClient.start(
        {
          projectId: "qualification-project",
          accountId: "qualification-account",
          profile,
        },
        async ({ profile }) => {
          const child = spawn(claudeAgentAcpBin, ["--hide-claude-auth"], {
            cwd: profile.cwd,
            env: {
              HOME:
                process.env.CLAUDE_AGENT_ACP_PROBE_HOME ??
                "/tmp/cocalc-claude-agent-acp-probe",
              PATH: process.env.PATH,
              LANG: "C.UTF-8",
            },
            stdio: "pipe",
          });
          const closed = new Promise((resolve) => {
            child.once("close", resolve);
            child.once("error", resolve);
          });
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            closed,
            stop: async () => {
              child.kill("SIGKILL");
              await closed;
            },
          };
        },
      );
    const client = await start(probeProfile);
    t.after(() => client.dispose());

    const info = client.capabilities;
    assert.equal(info.protocolVersion, 1);
    assert.deepEqual(info.agentInfo, {
      name: "@agentclientprotocol/claude-agent-acp",
      title: "Claude Agent",
      version: "0.119.0",
    });
    assert.deepEqual(info.authMethods, []);
    assert.equal(info.agentCapabilities.loadSession, true);
    assert.equal(info.agentCapabilities.promptCapabilities.image, true);
    // The adapter advertises its subagents capability only to a client that
    // negotiates the AIR extension (claude-agent-acp dist/v1/acp-agent.js,
    // sessionCapabilities): this version 1 profile does not, a version 2
    // Claude Code profile does.
    assert.equal(
      info.agentCapabilities.sessionCapabilities.subagents,
      undefined,
    );
    const air = await start({
      version: 2,
      kind: "acp",
      id: "claude-code",
      revision: "0.119.0",
      cwd: "/tmp",
      credentialMode: "project-managed",
      executionPolicy: "full-access",
    });
    t.after(() => air.dispose());
    assert.deepEqual(
      air.capabilities.agentCapabilities.sessionCapabilities.subagents,
      {},
    );
  },
);

function questionForm() {
  return {
    mode: "form",
    sessionId: "native-session",
    message: "Which target?",
    requestedSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: { type: "string", title: "Target", enum: ["staging", "local"] },
      },
    },
  };
}
test("ACP form questions retain exact choice values and decline explicitly", () => {
  const source = questionForm();
  const form = harnessQuestionForm(source);
  source.requestedSchema.properties.target.enum[0] = "changed";
  assert.equal(form.sessionId, "native-session");
  assert.equal(form.questions[0].isOther, false);
  assert.match(form.questions[0].question, /Do not enter passwords/);
  assert.deepEqual(form.response({ target: { answers: ["staging"] } }), {
    action: "accept",
    content: { target: "staging" },
  });
  assert.deepEqual(form.response({ target: { answers: [] } }), {
    action: "decline",
  });
  for (const answers of [
    {},
    { target: { answers: ["changed"] } },
    { target: { answers: ["staging", "local"] } },
    { target: { answers: ["local"] }, extra: { answers: ["ignored"] } },
  ])
    assert.throws(() => form.response(answers));
});
test("ACP form questions enforce Unicode length and reject partial required answers", () => {
  const source = questionForm();
  source.requestedSchema.properties = {
    target: { type: "string", minLength: 1, maxLength: 2 },
    reason: { type: "string" },
  };
  source.requestedSchema.required.push("reason");
  const form = harnessQuestionForm(source);
  assert.deepEqual(
    form.response({
      target: { answers: ["\u{1f30e}"] },
      reason: { answers: ["test"] },
    }),
    {
      action: "accept",
      content: { target: "\u{1f30e}", reason: "test" },
    },
  );
  assert.throws(() =>
    form.response({
      target: { answers: ["abc"] },
      reason: { answers: ["test"] },
    }),
  );
  assert.throws(() =>
    form.response({ target: { answers: ["ok"] }, reason: { answers: [] } }),
  );
});
// Claude Code's AskUserQuestion, exactly as its ACP adapter (0.93) asks it.
function askUserQuestionForm() {
  const option = (label, description) => ({
    const: label,
    title: label,
    description,
  });
  const other = (text) => ({
    type: "string",
    title: "Other",
    description: text,
  });
  return {
    mode: "form",
    sessionId: "native-session",
    toolCallId: "toolu_1",
    message: "Please answer the following questions.",
    requestedSchema: {
      type: "object",
      properties: {
        question_0: {
          type: "string",
          title: "Focus",
          description: "What would you like to focus on first?",
          oneOf: [option("Code work", "Write code"), option("Files")],
        },
        question_0_custom: other("Type your own answer (optional)."),
        question_1: {
          type: "array",
          title: "Areas",
          description: "Which areas?",
          items: { anyOf: [option("Docs"), option("Tests")] },
        },
        question_1_custom: other("Add your own (optional)."),
      },
    },
  };
}
test("a posted question answers every Other field with the notice; other forms decline", () => {
  assert.deepEqual(harnessQuestionForm(askUserQuestionForm()).posted(), {
    action: "accept",
    content: {
      question_0_custom: QUESTION_POSTED_NOTICE,
      question_1_custom: QUESTION_POSTED_NOTICE,
    },
  });
  const noOther = askUserQuestionForm();
  for (const id of ["question_1", "question_1_custom", "question_0_custom"])
    delete noOther.requestedSchema.properties[id];
  assert.deepEqual(harnessQuestionForm(noOther).posted(), {
    action: "decline",
  });
  assert.deepEqual(harnessQuestionForm(questionForm()).posted(), {
    action: "decline",
  });
});
test("Claude's AskUserQuestion becomes question cards with Other, and answers map back", () => {
  const form = harnessQuestionForm(askUserQuestionForm());
  assert.equal(form.sessionId, "native-session");
  assert.deepEqual(
    form.questions.map(({ id, header, isOther }) => ({ id, header, isOther })),
    [
      { id: "question_0", header: "Focus", isOther: true },
      { id: "question_1", header: "Areas", isOther: true },
    ],
  );
  assert.match(
    form.questions[0].question,
    /^What would you like to focus on first\?/,
  );
  assert.match(form.questions[0].question, /Do not enter passwords/);
  assert.deepEqual(form.questions[0].options, [
    { label: "Code work", description: "Write code" },
    { label: "Files", description: undefined },
  ]);
  // A choice goes to its field (an array for a multiple choice); other text
  // to the question's Other field.
  assert.deepEqual(
    form.response({
      question_0: { answers: ["Code work"] },
      question_1: { answers: ["Benchmarks"] },
    }),
    {
      action: "accept",
      content: { question_0: "Code work", question_1_custom: "Benchmarks" },
    },
  );
  assert.deepEqual(form.response({ question_1: { answers: ["Docs"] } }), {
    action: "accept",
    content: { question_1: ["Docs"] },
  });
  assert.deepEqual(form.response({}), { action: "decline" });
  for (const answers of [
    { question_0_custom: { answers: ["x"] } },
    { question_0: { answers: ["a", "b"] } },
    { question_0: { answers: [" "] } },
  ])
    assert.throws(() => form.response(answers));
});
test("Claude's AskUserQuestion: a single question is asked by the message; without Other, only choices", () => {
  const source = askUserQuestionForm();
  delete source.requestedSchema.properties.question_1;
  delete source.requestedSchema.properties.question_1_custom;
  delete source.requestedSchema.properties.question_0_custom;
  source.message = "What would you like to focus on first?";
  delete source.requestedSchema.properties.question_0.description;
  const form = harnessQuestionForm(source);
  assert.equal(form.questions[0].isOther, false);
  assert.match(
    form.questions[0].question,
    /^What would you like to focus on first\?/,
  );
  assert.throws(() =>
    form.response({ question_0: { answers: ["Something else"] } }),
  );
});
test("a generic form that only uses question_N names keeps the generic check", () => {
  const form = harnessQuestionForm({
    mode: "form",
    sessionId: "native-session",
    message: "Proceed?",
    requestedSchema: {
      type: "object",
      required: ["question_0"],
      properties: {
        question_0: { type: "string", title: "Proceed", enum: ["yes", "no"] },
      },
    },
  });
  assert.deepEqual(
    form.questions[0].options.map(({ label }) => label),
    ["yes", "no"],
  );
  assert.deepEqual(form.response({ question_0: { answers: ["yes"] } }), {
    action: "accept",
    content: { question_0: "yes" },
  });
});
test("Claude's AskUserQuestion: anything beyond its shape is refused", () => {
  for (const mutate of [
    (x) => (x.requestedSchema.required = ["question_0"]),
    (x) => (x.requestedSchema.properties.question_0.default = "Files"),
    (x) => (x.requestedSchema.properties.question_0.oneOf[0].extra = 1),
    (x) => (x.requestedSchema.properties.question_0.oneOf = []),
    (x) =>
      (x.requestedSchema.properties.question_0.oneOf[1].const = "Code work"),
    (x) => (x.requestedSchema.properties.question_0_custom.format = "password"),
    (x) => (x.requestedSchema.properties.question_0_custom.type = "number"),
    (x) =>
      (x.requestedSchema.properties.question_2_custom = { type: "string" }),
    (x) => {
      delete x.requestedSchema.properties.question_0;
      delete x.requestedSchema.properties.question_0_custom;
    },
    (x) => (x.unexpected = true),
  ]) {
    const source = askUserQuestionForm();
    mutate(source);
    assert.throws(() => harnessQuestionForm(source));
  }
});
test("ACP form questions reject unsupported schema constraints and non-session elicitation", () => {
  for (const mutate of [
    (x) => (x.mode = "url"),
    (x) => delete x.sessionId,
    (x) => (x.requestId = "auth-start"),
    (x) => (x.requestedSchema.required = []),
    (x) => (x.requestedSchema.properties.target.type = "object"),
    (x) => (x.requestedSchema.properties.target.format = "password"),
    (x) => (x.requestedSchema.properties.target.pattern = "local"),
    (x) => (x.requestedSchema.properties.target.default = "local"),
    (x) => (x.requestedSchema.properties.target.enum = ["same", "same"]),
    (x) => (x.requestedSchema.properties.target.maxLength = 9000),
    (x) => (x.message = "x".repeat(4097)),
    (x) => (x.requestedSchema.additionalProperties = true),
  ]) {
    const source = questionForm();
    mutate(source);
    assert.throws(
      () => harnessQuestionForm(source),
      /Unsupported ACP question form/,
    );
  }
});

const profile = {
  version: 1,
  kind: "acp",
  id: "fixture",
  revision: "1",
  executable: process.execPath,
  args: [path.join(__dirname, "fixtures/acp-harness.cjs")],
  cwd: "/tmp",
  credentialMode: "project-managed",
  executionPolicy: "full-access",
};

test("subscription status accepts only an explicit Claude account identity", () => {
  assert.equal(
    isClaudeSubscriptionStatus({ kind: "account", account: { plan: "max" } }),
    true,
  );
  assert.equal(
    isClaudeSubscriptionStatus({
      kind: "account",
      account: { plan: "Claude Pro" },
    }),
    true,
  );
  for (const status of [
    undefined,
    null,
    {},
    { kind: "account" },
    { kind: "account", account: { plan: "free" } },
    { kind: "api_key" },
    { kind: "gateway" },
    { kind: "none" },
  ])
    assert.equal(isClaudeSubscriptionStatus(status), false);
});

// A Claude subscription binding (the qualified Claude Code profile).
function subscriptionBinding(cwd) {
  return {
    projectId: "project-a",
    accountId: "account-a",
    profile: {
      version: 2,
      kind: "acp",
      id: "claude-code",
      revision: "0.119.0",
      cwd,
      credentialMode: "project-managed",
      executionPolicy: "full-access",
    },
    credential: {
      version: 1,
      provider: "anthropic",
      mode: "account-subscription",
      credentialId: "11111111-1111-4111-8111-111111111111",
    },
  };
}

const PINNED_RELAY = "http://host.containers.internal:9301";
const pinnedRelayEnv = {
  ANTHROPIC_BASE_URL: PINNED_RELAY,
  NO_PROXY: "localhost,127.0.0.1,::1,host.containers.internal",
  no_proxy: "localhost,127.0.0.1,::1,host.containers.internal",
  HTTP_PROXY: "",
  HTTPS_PROXY: "",
  ALL_PROXY: "",
  http_proxy: "",
  https_proxy: "",
  all_proxy: "",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_ENABLE_TELEMETRY: "0",
};

async function inProjectClient(t, { flags = [], pinned } = {}) {
  const child = spawn(
    process.execPath,
    [...profile.args, "--claude-adapter", "--in-project", ...flags],
    { env: {}, stdio: "pipe" },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  const client = await AcpHarnessClient.start(
    {
      projectId: "project-a",
      accountId: "account-a",
      profile: {
        version: 2,
        kind: "acp",
        id: "claude-code",
        revision: "0.119.0",
        cwd: "/home/user/work",
        credentialMode: "project-managed",
        executionPolicy: "full-access",
      },
      credential: {
        version: 1,
        provider: "anthropic",
        mode: "account-subscription",
        credentialId: "11111111-1111-4111-8111-111111111111",
      },
    },
    async () => ({
      subscriptionAuth: "oauth-token",
      ...(pinned ? { pinnedSettingsEnv: pinned } : {}),
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      closed,
      stop: async () => {
        child.kill("SIGKILL");
        await closed;
      },
    }),
    30_000,
  );
  t.after(() => client.dispose());
  return client;
}

test("a Claude subscription in the project pins its relay route on new and resumed sessions", async (t) => {
  for (const resume of [undefined, "fixture-session"]) {
    const client = await inProjectClient(t, {
      flags: ["--subscription-status", `--expect-pin=${PINNED_RELAY}`],
      pinned: pinnedRelayEnv,
    });
    await client.open(resume);
    const events = [];
    await client.prompt("hello", async (event) => events.push(event));
    assert.ok(events.some((event) => event.type === "message"));
    await client.dispose();
  }
  // the fixture refuses a session with any one pin missing or weakened
  for (const weakened of [
    { ANTHROPIC_BASE_URL: "http://elsewhere.example" },
    { NO_PROXY: "" },
    { no_proxy: "" },
    { HTTP_PROXY: "http://proxy.example" },
    { HTTPS_PROXY: "http://proxy.example" },
    { ALL_PROXY: "http://proxy.example" },
    { http_proxy: "http://proxy.example" },
    { https_proxy: "http://proxy.example" },
    { all_proxy: "http://proxy.example" },
    { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0" },
    { CLAUDE_CODE_ENABLE_TELEMETRY: "1" },
    { CLAUDE_CODE_OAUTH_TOKEN: "fake-relay-token" },
  ]) {
    const unpinned = await inProjectClient(t, {
      flags: ["--subscription-status", `--expect-pin=${PINNED_RELAY}`],
      pinned: { ...pinnedRelayEnv, ...weakened },
    });
    // the fixture's refusal (-32602), surfaced by the harness's own message;
    // the only difference from the accepted session is the weakened pin
    await assert.rejects(() => unpinned.open(), /code -32602/);
    await unpinned.dispose();
  }
});

test("a Claude subscription in the project without a pinned relay route refuses to start", async (t) => {
  const client = await inProjectClient(t, { flags: ["--subscription-status"] });
  await assert.rejects(() => client.open(), /no pinned relay route/);
  await client.dispose();
});

test("an account API-key session is unchanged: no pinned route, no apiKeyHelper override", () => {
  const meta = claudeAccountApiKeySessionMeta("guidance");
  // Only the notice that a model request is sent again.
  assert.deepEqual(meta.claudeCode.emitRawSDKMessages, [
    { type: "system", subtype: "api_retry" },
  ]);
  assert.deepEqual(meta.claudeCode.options.settings, {
    env: { CLAUDE_CODE_USE_FOUNDRY: "0" },
  });
  // the merged flag settings: apiKeyHelper is a top-level setting, the
  // pins sit beside CLAUDE_CODE_USE_FOUNDRY, and no token is among them
  const pinned = claudeAccountApiKeySessionMeta("guidance", pinnedRelayEnv);
  assert.deepEqual(pinned.claudeCode.options.settings, {
    env: { CLAUDE_CODE_USE_FOUNDRY: "0", ...pinnedRelayEnv },
    apiKeyHelper: "",
  });
});

test("a Claude subscription run in the project is a normal session whose billing is still verified", async (t) => {
  for (const [flag, permitted] of [
    ["--subscription-status", true],
    // A relay token reports no plan.
    ["--none-status", true],
    ["--api-key-status", false],
  ]) {
    const child = spawn(
      process.execPath,
      [...profile.args, "--claude-adapter", "--in-project", flag],
      { env: {}, stdio: "pipe" },
    );
    const closed = new Promise((resolve) => child.once("close", resolve));
    const client = await AcpHarnessClient.start(
      {
        projectId: "project-a",
        accountId: "account-a",
        profile: {
          version: 2,
          kind: "acp",
          id: "claude-code",
          revision: "0.119.0",
          cwd: "/home/user/work",
          credentialMode: "project-managed",
          executionPolicy: "full-access",
        },
        credential: {
          version: 1,
          provider: "anthropic",
          mode: "account-subscription",
          credentialId: "11111111-1111-4111-8111-111111111111",
        },
      },
      async () => ({
        subscriptionAuth: "oauth-token",
        pinnedSettingsEnv: pinnedRelayEnv,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        closed,
        stop: async () => {
          child.kill("SIGKILL");
          await closed;
        },
      }),
      30_000,
    );
    t.after(() => client.dispose());
    await client.open();
    if (permitted) {
      const events = [];
      await client.prompt("hello", async (event) => events.push(event));
      assert.ok(events.some((event) => event.type === "message"));
    } else {
      await assert.rejects(
        () => client.prompt("hello", async () => {}),
        /different billing method/,
      );
    }
    await client.dispose();
  }
});

// The host's proof for one turn, as the in-project launcher answers it.
function hostProof(overrides = {}) {
  return async ({ nonce }) => ({
    kind: "in-project-relay",
    projectId: "project-a",
    accountId: "account-a",
    credentialId: "11111111-1111-4111-8111-111111111111",
    nonce,
    ...overrides,
  });
}

async function inProjectProofClient(t, flags, extra, sessionId) {
  const child = spawn(
    process.execPath,
    [...profile.args, "--claude-adapter", "--in-project", ...flags],
    { env: {}, stdio: "pipe" },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  const client = await AcpHarnessClient.start(
    {
      projectId: "project-a",
      accountId: "account-a",
      profile: {
        version: 2,
        kind: "acp",
        id: "claude-code",
        revision: "0.119.0",
        cwd: "/home/user/work",
        credentialMode: "project-managed",
        executionPolicy: "full-access",
      },
      credential: {
        version: 1,
        provider: "anthropic",
        mode: "account-subscription",
        credentialId: "11111111-1111-4111-8111-111111111111",
      },
    },
    async () => ({
      subscriptionAuth: "oauth-token",
      pinnedSettingsEnv: pinnedRelayEnv,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      closed,
      stop: async () => {
        child.kill("SIGKILL");
        await closed;
      },
      ...extra,
    }),
    // like the other identity tests: the identity wait is min(timeout, 6 s),
    // and the whole file must finish within harness-integration's 90 s
    1500,
  );
  t.after(() => client.dispose());
  await client.open(sessionId);
  return client;
}

test("in the project, a silent agent's turn runs on the host's proof for this turn, asked again each turn", async (t) => {
  const nonces = [];
  const client = await inProjectProofClient(t, [], {
    hostSubscriptionIdentity: async ({ nonce }) => {
      nonces.push(nonce);
      return hostProof()({ nonce });
    },
  });
  for (let turn = 0; turn < 2; turn++) {
    const events = [];
    await client.prompt("hello", async (event) => events.push(event));
    assert.ok(events.some((event) => event.type === "message"));
  }
  // asked once per turn, with a fresh nonce each time: never cached
  assert.equal(nonces.length, 2);
  assert.notEqual(nonces[0], nonces[1]);
});

for (const [label, flags] of [
  ["a silent agent", []],
  // the relay token's normal report
  ['an agent reporting "none"', ["--none-status"]],
]) {
  test(`in the project, ${label}: a turn after the host's credential is revoked fails, though the turn before ran`, async (t) => {
    let revoked = false;
    const client = await inProjectProofClient(t, flags, {
      hostSubscriptionIdentity: async ({ nonce }) => {
        if (revoked)
          throw Error(
            "Claude subscription credential is unavailable or revoked",
          );
        return hostProof()({ nonce });
      },
    });
    const events = [];
    await client.prompt("hello", async (event) => events.push(event));
    assert.ok(events.some((event) => event.type === "message"));
    revoked = true;
    const after = [];
    await assert.rejects(
      () => client.prompt("hello again", async (event) => after.push(event)),
      /could not be verified for this turn/,
    );
    assert.ok(!after.some((event) => event.type === "message"));
  });
}

// An "account" the agent reports in the project is a reporting artefact (it
// can come from config in the project): billing goes through the relay with
// the host's credential, so with the host's proof the turn runs.
test("in the project, an agent reporting an account runs on the host's proof", async (t) => {
  const client = await inProjectProofClient(t, ["--subscription-status"], {
    hostSubscriptionIdentity: hostProof(),
  });
  const events = [];
  await client.prompt("hello", async (event) => events.push(event));
  assert.ok(events.some((event) => event.type === "message"));
});

test('in the project, an agent reporting "none" runs on the host\'s proof', async (t) => {
  const client = await inProjectProofClient(t, ["--none-status"], {
    hostSubscriptionIdentity: hostProof(),
  });
  const events = [];
  await client.prompt("hello", async (event) => events.push(event));
  assert.ok(events.some((event) => event.type === "message"));
});

for (const [name, extra, flags, rejected] of [
  // no host proof at all: silence still fails closed
  ["no host proof", {}, [], /not reported a verifiable subscription identity/],
  [
    "a proof for another project",
    { hostSubscriptionIdentity: hostProof({ projectId: "project-b" }) },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a proof for another account",
    { hostSubscriptionIdentity: hostProof({ accountId: "account-b" }) },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a proof for another credential",
    {
      hostSubscriptionIdentity: hostProof({
        credentialId: "22222222-2222-4222-8222-222222222222",
      }),
    },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a proof for another turn (stale nonce)",
    { hostSubscriptionIdentity: hostProof({ nonce: "an-earlier-turn" }) },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a proof of another kind",
    { hostSubscriptionIdentity: hostProof({ kind: "controller" }) },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a host that cannot resolve the credential now",
    {
      hostSubscriptionIdentity: async () => {
        throw Error("Claude subscription credential is unavailable or revoked");
      },
    },
    [],
    /could not be verified for this turn/,
  ],
  [
    "a valid proof with a different billing method reported by the agent",
    { hostSubscriptionIdentity: hostProof() },
    ["--api-key-status"],
    /different billing method/,
  ],
]) {
  test(`in the project, ${name} does not pass a turn`, async (t) => {
    const client = await inProjectProofClient(t, flags, extra);
    const events = [];
    await assert.rejects(
      () => client.prompt("hello", async (event) => events.push(event)),
      rejected,
    );
    assert.ok(!events.some((event) => event.type === "message"));
  });
}

test("the project's instructions cancel the former controller's and name the built-in tools", () => {
  const {
    harnessSessionGuidance,
    harnessProjectSessionInstructions,
    PROJECT_MODE_SESSION_NOTE,
  } = require("../../dist/acp/harness-context");
  // what a new session in the project starts with: no controller tools
  const guidance = harnessSessionGuidance();
  assert.doesNotMatch(
    guidance,
    /mcp__|cocalc_project_|project_exec|\/workspace/,
  );
  const instructions = harnessProjectSessionInstructions();
  assert.ok(instructions.startsWith(`${guidance}\n\n`));
  assert.ok(instructions.endsWith(PROJECT_MODE_SESSION_NOTE));
  // the controller's rule, named as no longer valid
  const rule =
    "Project files and CLI commands are accessible only through the project tools described in these instructions.";
  assert.ok(
    PROJECT_MODE_SESSION_NOTE.includes(`"${rule}" None of that applies`),
  );
  assert.match(PROJECT_MODE_SESSION_NOTE, /those tools are not attached/);
  assert.match(
    PROJECT_MODE_SESSION_NOTE,
    /built-in tools \(Bash, Read, Edit, Write\)/,
  );
  // no release-specific server name is presented as available
  assert.doesNotMatch(PROJECT_MODE_SESSION_NOTE, /cocalc_project_[0-9a-f]{12}/);
});

test("in the project, a session moved from the controller gets the project's instructions once", async (t) => {
  const { createHash } = require("node:crypto");
  const {
    harnessProjectSessionInstructions,
  } = require("../../dist/acp/harness-context");
  const current = createHash("sha256")
    .update(harnessProjectSessionInstructions())
    .digest("hex");
  // the controller recorded its own instructions for this session
  const versions = new Map([["fixture-session", "controller-version"]]);
  const sets = [];
  const store = {
    get: (id) => versions.get(id),
    set: (id, version) => {
      sets.push([id, version]);
      versions.set(id, version);
    },
  };
  const firstLine = async (client) => {
    const events = [];
    await client.prompt("hello", async (event) => events.push(event));
    return events
      .filter((event) => event.type === "message")
      .map((event) => event.text)
      .join("");
  };
  const resumeOnce = async () => {
    const client = await inProjectProofClient(
      t,
      ["--subscription-status", "--echo-prompt-start"],
      { hostSubscriptionIdentity: hostProof(), sessionInstructions: store },
      "fixture-session",
    );
    const lines = [await firstLine(client), await firstLine(client)];
    await client.dispose();
    return lines;
  };
  // the first turn after the move carries them; the next is plain
  assert.deepEqual(await resumeOnce(), [
    "[CoCalc session instructions update]",
    "hello",
  ]);
  assert.deepEqual(sets, [["fixture-session", current]]);
  // resumed again: recorded, so not sent again
  assert.deepEqual(await resumeOnce(), ["hello", "hello"]);
  assert.deepEqual(sets, [["fixture-session", current]]);
});

test("a session whose process stopped mid-turn is told so with its next resumed turn, once", async (t) => {
  // The host's marks (sessionOpenTurns): a turn the agent never ended.
  const open = new Map();
  const calls = [];
  let unreadable = false;
  const sessionOpenTurns = {
    get: (id) => {
      if (unreadable) throw Error("SQLITE_BUSY");
      return open.get(id);
    },
    set: (id, turn) => {
      calls.push([turn, id]);
      open.set(id, turn);
    },
    close: (id) => {
      calls.push(["close", id]);
      open.delete(id);
    },
  };
  const client = async (sessionId, echo = true) =>
    await inProjectProofClient(
      t,
      ["--subscription-status", ...(echo ? ["--echo-prompt-start"] : [])],
      { hostSubscriptionIdentity: hostProof(), sessionOpenTurns },
      sessionId,
    );
  const text = async (c, prompt = "hello") => {
    const events = [];
    await c.prompt(prompt, async (event) => events.push(event));
    return events
      .filter((event) => event.type === "message")
      .map((event) => event.text)
      .join("");
  };

  // A turn the agent ends closes its mark.
  const first = await client("fixture-session", false);
  await text(first);
  assert.deepEqual(calls, [
    ["open", "fixture-session"],
    ["close", "fixture-session"],
  ]);
  // The process stops mid-turn (a restart, say): the mark stays.
  calls.length = 0;
  await assert.rejects(first.prompt("heap-exhaustion", async () => {}));
  await first.dispose();
  assert.deepEqual(calls, [["open", "fixture-session"]]);
  assert.ok(open.has("fixture-session"));

  // Resumed: its next turn says what happened, before the message; then the
  // mark is gone and later turns are plain.
  const resumed = await client("fixture-session");
  const told = await text(resumed);
  assert.ok(told.startsWith("[CoCalc note]"), told);
  // (the fixture echoes a prompt's first line; the note is all of this)
  const { interruptedTurnPrompt } = require("../../dist/acp/harness-client");
  // No Stop is recorded: the agent goes on. Only that is said, not that nobody
  // wanted one.
  assert.equal(
    interruptedTurnPrompt(),
    "[CoCalc note]\nYour previous turn was cut off before it ended. CoCalc has recorded no Stop for it. Tool calls cut off then may show as rejected or interrupted by the user, with an instruction to wait: that text is written automatically. Check what the cut-off commands did before you repeat any of them, then go on with your work, unless the person's latest message says otherwise. If you can't tell whether a costly, destructive or externally visible action took effect, ask before you repeat that one. If a cut-off command may itself have been the cause, don't run it again the same way.\n[/CoCalc note]\n\n",
  );
  // The sender took the message back: not to be gone on with.
  assert.match(
    interruptedTurnPrompt("withdrawn"),
    /has withdrawn that message/,
  );
  assert.match(interruptedTurnPrompt("withdrawn"), /Do not go on/);
  assert.doesNotMatch(interruptedTurnPrompt("withdrawn"), /go on with your/);
  // Neither is one of which it isn't known what happened.
  for (const turn of ["unknown", "anything else"]) {
    assert.match(
      interruptedTurnPrompt(turn),
      /isn't known here why\. Do not go/,
    );
    assert.doesNotMatch(interruptedTurnPrompt(turn), /recorded no Stop/);
  }
  assert.ok(!open.has("fixture-session"));
  assert.equal(await text(resumed), "hello");
  await resumed.dispose();
  // ... and the session's next resume says nothing.
  const again = await client("fixture-session");
  assert.equal(await text(again), "hello");
  await again.dispose();

  // Never before a native command (it must come first); a store that can't
  // be read claims nothing; a new session has no previous turn.
  open.set("fixture-session", "open");
  const native = await client("fixture-session");
  assert.ok(!(await text(native, "/compact")).startsWith("[CoCalc note]"));
  await native.dispose();
  unreadable = true;
  const unknown = await client("fixture-session");
  assert.equal(await text(unknown), "hello");
  await unknown.dispose();
  unreadable = false;
  open.set("fixture-session", "open");
  const fresh = await client(undefined);
  assert.equal(await text(fresh), "hello");
  await fresh.dispose();
});

test("after a turn that Claude answered with an error, the next one isn't told of a restart", async (t) => {
  let mark;
  const sessionOpenTurns = {
    get: () => mark,
    set: (_id, turn) => (mark = turn),
    close: () => (mark = undefined),
  };
  const client = async (...flags) =>
    await inProjectProofClient(
      t,
      ["--subscription-status", ...flags],
      { hostSubscriptionIdentity: hostProof(), sessionOpenTurns },
      "fixture-session",
    );
  const refused = await client();
  await assert.rejects(
    refused.prompt("reject-revoked", async () => {}),
    (error) => turnFailureOf(error)?.kind === "sign-in",
  );
  await refused.dispose();
  assert.equal(mark, "open");

  // What is sent next in that session: the note, then the message.
  const resumed = await client("--echo-prompt");
  let sent = "";
  await resumed.prompt("hello", async (event) => {
    sent += event.text ?? "";
  });
  assert.match(
    sent,
    /^\[CoCalc note\]\nYour previous turn was cut off before it ended\. CoCalc has recorded no Stop for it\./,
  );
  assert.match(sent, /go on with your work[^]*\[\/CoCalc note\]\n\nhello$/);
  assert.doesNotMatch(sent, /restart/);
  assert.equal(mark, undefined);
});

test("a turn cut off because the agent's program ended is not a person's Stop", async (t) => {
  const { interruptedTurnPrompt } = require("../../dist/acp/harness-client");
  let mark;
  const sessionOpenTurns = {
    get: () => mark,
    set: (_id, turn) => (mark = turn),
    close: () => (mark = undefined),
  };
  const client = async (...flags) =>
    await inProjectProofClient(
      t,
      ["--subscription-status", ...flags],
      { hostSubscriptionIdentity: hostProof(), sessionOpenTurns },
      "fixture-session",
    );

  // SIGTERM in the middle of a tool call: "cancelled", though nobody asked.
  const ended = await client();
  let output = "";
  await assert.rejects(
    ended.prompt("sigterm", async (event) => {
      output += event.text ?? "";
    }),
    (error) => {
      assert.equal(error.ended, true);
      assert.equal(error.killed, false);
      assert.equal(error.code, "outcome_unknown");
      assert.match(error.message, /program ended while it was working/);
      return true;
    },
  );
  assert.equal(output, "working");
  assert.equal(mark, "ended");
  // The next turn says so, once.
  const resumed = await client("--echo-prompt-start");
  const events = [];
  await resumed.prompt("hello", async (event) => events.push(event));
  assert.match(events[0].text, /^\[CoCalc note\]/);
  assert.equal(mark, undefined);
  const note = interruptedTurnPrompt("ended");
  assert.match(note, /had received no Stop for it/);
  assert.match(note, /go on with your work/);
  assert.match(note, /ask before you repeat that one\. If a cut-off command/);
  assert.doesNotMatch(note, /Do not resume/);

  // The agent cancels a turn itself, and is still there: as before.
  const alive = await client();
  const began = Date.now();
  const result = await alive.prompt("cancels-itself", async () => {});
  assert.equal(result.stopReason, "cancelled");
  assert.ok(Date.now() - began < 10_000);
  assert.equal(mark, undefined);
  await alive.dispose();

  // A person's Stop, confirmed: the turn is over, and nothing is claimed.
  const stopped = await client();
  const run = stopped.prompt("hang", async () => stopped.cancel());
  assert.equal((await run).stopReason, "cancelled");
  assert.equal(mark, undefined);
  await stopped.dispose();
  // Not confirmed: the next turn says that a person pressed Stop.
  const ignored = await client("--ignore-cancel");
  await assert.rejects(ignored.prompt("hang", async () => ignored.cancel()));
  assert.equal(mark, "stopped");
  assert.match(interruptedTurnPrompt("stopped"), /the person pressed Stop/);
  assert.match(interruptedTurnPrompt("stopped"), /Do not resume them/);
  // CoCalc ends the agent (before it stops a project, say): not claimed.
  mark = undefined;
  const disposed = await client();
  await assert.rejects(disposed.prompt("hang", async () => disposed.dispose()));
  assert.equal(mark, "open");
});

test("in the project, a new session starts with the project's instructions recorded", async (t) => {
  const { createHash } = require("node:crypto");
  const {
    harnessProjectSessionInstructions,
  } = require("../../dist/acp/harness-context");
  const sets = [];
  const client = await inProjectProofClient(
    t,
    ["--subscription-status", "--echo-prompt-start"],
    {
      hostSubscriptionIdentity: hostProof(),
      sessionInstructions: {
        get: () => undefined,
        set: (id, version) => sets.push([id, version]),
      },
    },
  );
  const events = [];
  await client.prompt("hello", async (event) => events.push(event));
  assert.equal(
    events
      .filter((event) => event.type === "message")
      .map((event) => event.text)
      .join(""),
    "hello",
  );
  assert.deepEqual(sets, [
    [
      "fixture-session",
      createHash("sha256")
        .update(harnessProjectSessionInstructions())
        .digest("hex"),
    ],
  ]);
});

test("a resumed session gets newer CoCalc instructions with its next turn, once", async (t) => {
  const { createHash } = require("node:crypto");
  const {
    harnessProjectSessionInstructions,
  } = require("../../dist/acp/harness-context");
  // The version is the hash of the instructions the session is given.
  const current = createHash("sha256")
    .update(harnessProjectSessionInstructions())
    .digest("hex");
  for (const [resume, stored, expectUpdate] of [
    [true, undefined, true], // a session from before versions were recorded
    [true, "an older version", true],
    [true, "current", false],
    [true, "unreadable", true], // a store that cannot be read: unknown
    [false, undefined, false], // a new session starts with them
  ]) {
    const versions = new Map();
    const sets = [];
    if (stored && stored !== "current" && stored !== "unreadable")
      versions.set("fixture-session", stored);
    const client = await inProjectProofClient(
      t,
      ["--subscription-status", "--echo-prompt-start"],
      {
        hostSubscriptionIdentity: hostProof(),
        sessionInstructions: {
          get: (id) => {
            if (stored === "unreadable") throw Error("SQLITE_BUSY");
            return stored === "current" ? current : versions.get(id);
          },
          set: (id, version) => {
            sets.push([id, version]);
            versions.set(id, version);
          },
        },
      },
      resume ? "fixture-session" : undefined,
    );
    const firstLines = async () => {
      const events = [];
      await client.prompt("hello", async (event) => events.push(event));
      return events
        .filter((event) => event.type === "message")
        .map((event) => event.text)
        .join("");
    };
    const first = await firstLines();
    assert.equal(
      first.startsWith("[CoCalc session instructions update]"),
      expectUpdate,
      `resume=${resume} stored=${stored}`,
    );
    // Recorded: the next turn is plain.
    assert.equal(await firstLines(), "hello");
    if (expectUpdate || !resume)
      assert.deepEqual(sets, [["fixture-session", current]]);
    else assert.deepEqual(sets, []);
    await client.dispose();
  }
});

test("subscription policy refuses an unqualified adapter", async () => {
  const child = spawn(process.execPath, profile.args, {
    env: {},
    stdio: "pipe",
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  await assert.rejects(
    () =>
      AcpHarnessClient.start(
        subscriptionBinding("/tmp"),
        async () => ({
          pinnedSettingsEnv: pinnedRelayEnv,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          closed,
          stop: async () => {
            child.kill("SIGKILL");
            await closed;
          },
        }),
        30_000,
      ),
    /qualified Claude adapter/,
  );
});

test("subscription waits for delayed identity before sending a prompt", async (t) => {
  const client = await start(
    t,
    ["--claude-adapter", "--delayed-status", "--steering"],
    undefined,
    [],
    undefined,
    undefined,
    {},
    true,
  );
  await client.open();
  const events = [];
  const result = client.prompt("hello", async (event) => events.push(event));
  assert.equal(client.running, true);
  assert.equal(events.length, 0);
  assert.equal(await client.steer("wait for verification"), "idle");
  await assert.rejects(
    client.prompt("concurrent", async () => {}),
    /idle and open/,
  );
  assert.equal((await result).stopReason, "end_turn");
  assert.ok(events.some((event) => event.type === "message"));
});

for (const action of ["cancel", "dispose"]) {
  test(`${action} interrupts the subscription identity wait without sending`, async (t) => {
    const client = await start(
      t,
      ["--claude-adapter", "--no-status"],
      undefined,
      [],
      undefined,
      undefined,
      {},
      true,
    );
    await client.open();
    const events = [];
    const rejected = assert.rejects(
      client.prompt("hello", async (e) => events.push(e)),
      /startup was interrupted/,
    );
    await client[action]();
    await rejected;
    assert.deepEqual(events, []);
  });
}

for (const [flag, message] of [
  ["--no-status", /not reported a verifiable subscription identity/],
  ["--none-status", /Reconnect Claude/],
  ["--missing-plan", /not reported a verifiable subscription identity/],
  ["--unknown-plan", /Unsupported Claude subscription plan/],
]) {
  test(`${flag} gives an accurate subscription error without inference`, async (t) => {
    const client = await start(
      t,
      ["--claude-adapter", flag],
      undefined,
      [],
      undefined,
      undefined,
      {},
      true,
    );
    await client.open();
    const events = [];
    await assert.rejects(
      client.prompt("hello", async (event) => events.push(event)),
      message,
    );
    assert.ok(!events.some((event) => event.type === "message"));
  });
}

function adapter(
  t,
  flags = [],
  attention,
  cleanupFails = false,
  validateAuthority,
  subscription = false,
  connector,
  processExtras = {},
) {
  let launches = 0;
  const launchedSessions = [];
  let stops = 0;
  const agent = new HarnessAgent(
    {
      projectId: "project-a",
      accountId: "account-a",
      profile: subscription
        ? {
            version: 2,
            kind: "acp",
            id: "claude-code",
            revision: "0.119.0",
            cwd: "/tmp",
            credentialMode: "project-managed",
            executionPolicy: "full-access",
          }
        : { ...profile, args: [...profile.args, ...flags] },
      ...(subscription
        ? {
            credential: {
              version: 1,
              provider: "anthropic",
              mode: "account-subscription",
              credentialId: "11111111-1111-4111-8111-111111111111",
            },
          }
        : {}),
    },
    { path: "a.chat", threadId: "conversation-a" },
    async ({ profile: launchProfile }, sessionId) => {
      launches++;
      launchedSessions.push(sessionId);
      const child = spawn(
        subscription ? profile.executable : launchProfile.executable,
        subscription ? [...profile.args, ...flags] : launchProfile.args,
        {
          env: {},
          stdio: "pipe",
        },
      );
      const closed = new Promise((resolve) => {
        child.once("close", resolve);
        child.once("error", resolve);
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        closed,
        stop: async () => {
          stops++;
          child.kill("SIGKILL");
          await closed;
          if (cleanupFails) throw Error("test launcher stop failed");
        },
        ...(subscription ? { pinnedSettingsEnv: pinnedRelayEnv } : {}),
        ...(connector
          ? {
              beginConnectorTurn: connector.begin,
              endConnectorTurn: connector.end,
            }
          : {}),
        ...processExtras,
      };
    },
    attention,
    validateAuthority,
  );
  t.after(() =>
    agent.dispose().catch((error) => {
      if (!cleanupFails) throw error;
    }),
  );
  const events = [];
  const request = {
    project_id: "project-a",
    account_id: "account-a",
    prompt: "hello",
    ...(subscription
      ? {
          harness_credential: {
            version: 1,
            provider: "anthropic",
            mode: "account-subscription",
            credentialId: "11111111-1111-4111-8111-111111111111",
          },
        }
      : {}),
    chat: {
      project_id: "project-a",
      path: "a.chat",
      thread_id: "conversation-a",
    },
    stream: async (event) => {
      events.push(event);
    },
  };
  return {
    agent,
    request,
    events,
    launches: () => launches,
    launchedSessions,
    stops: () => stops,
  };
}

test("retained harnesses revalidate credential authority before every turn", async (t) => {
  let checks = 0;
  const { agent, request, launches, stops } = adapter(
    t,
    [],
    undefined,
    false,
    async () => {
      checks++;
      if (checks === 2) throw Error("credential revoked");
    },
  );
  await agent.evaluate(request);
  await assert.rejects(() => agent.evaluate(request), /credential revoked/);
  assert.equal(checks, 2);
  assert.equal(launches(), 1);
  assert.equal(stops(), 1);
});

test("harness adapter posts questions without waiting, bound to the current account, chat and execution", async (t) => {
  const asked = [],
    closed = [];
  const attention = {
    createAsyncQuestion: async (q) => {
      asked.push(q);
      return {};
    },
    requestSyncQuestion: async () => {
      throw Error("questions must never wait for an answer");
    },
    runtimeClosed: async (context) => closed.push(context),
  };
  const { agent, request, events } = adapter(t, [], attention);
  await agent.evaluate({ ...request, prompt: "question-ask" });
  await agent.evaluate({
    ...request,
    prompt: "question-ask",
    session_id: "fixture-session",
  });
  assert.equal(asked.length, 2);
  assert.deepEqual(
    asked[0].questions.map(({ id }) => id),
    ["question_0"],
  );
  assert.notEqual(asked[0].itemId, asked[1].itemId);
  assert.equal(asked[0].context.accountId, "account-a");
  assert.equal(asked[0].context.chat.thread_id, "conversation-a");
  assert.equal(asked[0].context.threadId, "fixture-session");
  assert.equal(asked[0].context.chat.harness_session_id, "fixture-session");
  assert.equal(request.chat.harness_session_id, undefined);
  assert.notEqual(asked[0].context.turnId, asked[1].context.turnId);
  assert.equal(closed[0].turnId, asked[0].context.turnId);
  // Both turns finished on their own; the agent read the notice.
  assert.equal(events.filter((event) => event.type === "summary").length, 2);
  assert.ok(
    events.some(
      (event) =>
        event.event?.type === "message" &&
        event.event.text.includes("Not answered yet"),
    ),
  );
});

test("agent adapter persists streaming and stop before summary and reuses its session", async (t) => {
  const { agent, request, events, launches } = adapter(t);
  await agent.evaluate(request);
  assert.equal(events.at(-1).finalResponse, "Hello world 1");
  assert.equal(events.at(-2).event.data.stopReason, "end_turn");
  assert.equal(events.at(-1).usage, undefined);
  assert.equal(events[0].threadId, "fixture-session");
  await agent.evaluate({ ...request, session_id: "fixture-session" });
  assert.equal(events.at(-1).finalResponse, "Hello world 2");
  assert.equal(launches(), 1);
});

test("a completed turn's summary names its last assistant message, for copies", async (t) => {
  const { agent, request, events } = adapter(t, ["--message-ids"]);
  await agent.evaluate(request);
  assert.match(events.at(-1).lastMessageId, /^msg_fixture_\d+$/);
  // Without message ids from the harness, there is none.
  const plain = adapter(t);
  await plain.agent.evaluate(plain.request);
  assert.equal("lastMessageId" in plain.events.at(-1), false);
});

test("explicit context reset retires the warm harness before opening a fresh session", async (t) => {
  const { agent, request, events, launches, stops, launchedSessions } =
    adapter(t);
  await agent.evaluate(request);
  await agent.evaluate(request); // Missing is not an explicit reset.
  assert.equal(events.at(-1).finalResponse, "Hello world 2");
  assert.equal(launches(), 1);
  await agent.evaluate({ ...request, session_id: "" });
  assert.equal(stops(), 1);
  assert.equal(launches(), 2);
  assert.deepEqual(launchedSessions, [undefined, ""]);
  assert.equal(events.at(-1).finalResponse, "Hello world 1");
  await agent.evaluate({ ...request, session_id: "fixture-session" });
  assert.equal(events.at(-1).finalResponse, "Hello world 2");
  assert.equal(launches(), 2);
});

test(
  "adapter next turn preserves idle-exit diagnostic through configure",
  { timeout: 5000 },
  async (t) => {
    const logger = require("@cocalc/backend/logger").default(
      "ai:acp:harness-diagnostics",
    );
    const records = [];
    let recorded;
    const diagnostic = new Promise((resolve) => {
      recorded = resolve;
    });
    t.mock.method(logger, "warn", (_label, json) => {
      const record = JSON.parse(json);
      records.push(record);
      recorded(record);
    });
    const { agent, request, events, launches } = adapter(t, ["--idle-exit"]);
    await agent.evaluate(request);
    assert.equal(events.at(-1).finalResponse, "Hello world 1");
    const record = await diagnostic;
    assert.equal(record.method, "runtime/failure");
    await assert.rejects(
      agent.evaluate({ ...request, session_id: "fixture-session" }),
      (error) => {
        assert.equal(error.code, "unavailable");
        assert.ok(error.message.includes(record.diagnostic_id));
        return true;
      },
    );
    assert.equal(records.length, 1);
    assert.equal(launches(), 1);
  },
);

test("launcher receives the admitted saved session for transcript resolution", async (t) => {
  const { agent, request, launchedSessions } = adapter(t);
  await agent.evaluate({ ...request, session_id: "fixture-session" });
  assert.deepEqual(launchedSessions, ["fixture-session"]);
});

test("context reset cannot launch a replacement after unconfirmed cleanup", async (t) => {
  const { agent, request, launches } = adapter(t, [], undefined, true);
  await agent.evaluate(request);
  await assert.rejects(
    agent.evaluate({ ...request, session_id: "" }),
    /cleanup|stop failed/i,
  );
  assert.equal(launches(), 1);
  await assert.rejects(agent.evaluate(request), /not idle/);
});

test("a cold harness honors an explicit reset without attempting session load", async (t) => {
  const { agent, request, events, launches } = adapter(t, ["--no-resume"]);
  await agent.evaluate({ ...request, session_id: "" });
  assert.equal(events.at(-1).finalResponse, "Hello world 1");
  assert.equal(launches(), 1);
});

test("failed first sign-in never publishes an unresumable native session ID", async (t) => {
  const failed = adapter(
    t,
    ["--claude-adapter", "--none-status"],
    undefined,
    false,
    undefined,
    true,
  );
  await assert.rejects(
    failed.agent.evaluate(failed.request),
    /Claude is not signed in/,
  );
  assert.equal(
    failed.events.some((event) => event.threadId),
    false,
  );
  assert.equal(
    failed.events.some((event) => event.type === "summary"),
    false,
  );

  // A reconnect can start the same chat without trying to load an empty session.
  const reconnected = adapter(
    t,
    ["--claude-adapter", "--subscription-status"],
    undefined,
    false,
    undefined,
    true,
  );
  await reconnected.agent.evaluate(reconnected.request);
  assert.equal(reconnected.events.at(-1).type, "summary");
});

test("a model request that is sent again is reported, without the agent's own text", async (t) => {
  const { agent, request, events } = adapter(
    t,
    ["--claude-adapter", "--subscription-status"],
    undefined,
    false,
    undefined,
    true,
  );
  await agent.evaluate({ ...request, prompt: "retries" });
  assert.deepEqual(
    events
      .filter(
        ({ event }) => event?.type === "harness" && event.kind === "retry",
      )
      .map(({ event }) => event.data),
    [
      {
        type: "retry",
        attempt: 2,
        maxRetries: 10,
        delayMs: 8000,
        status: 529,
        reason: "overloaded",
      },
      { type: "retry", attempt: 3, maxRetries: 10, delayMs: 8000 },
    ],
  );
  assert.equal(events.at(-1).type, "summary");
  assert.equal(events.at(-1).finalResponse, "Answered.");
  assert.doesNotMatch(JSON.stringify(events), /private detail|secret text/);
});

test("a Claude limit rejection is the failure of the turn it ended", async (t) => {
  const { turnFailureOf } = require("@cocalc/conat/ai/acp/turn-outcome");
  for (const [prompt, limited] of [
    ["limit-rejected", true],
    ["limit-warning", false],
  ]) {
    const { agent, request } = adapter(
      t,
      ["--claude-adapter", "--subscription-status"],
      undefined,
      false,
      undefined,
      true,
    );
    const before = Date.now();
    const error = await agent.evaluate({ ...request, prompt }).then(
      () => assert.fail("the turn should fail"),
      (error) => error,
    );
    const failure = turnFailureOf(error);
    if (!limited) {
      // A warning is not a rejection: the error stays unclassified here.
      assert.equal(failure, undefined);
      continue;
    }
    assert.equal(failure.kind, "limit");
    assert.equal(failure.scope, "credential");
    assert.equal(failure.credential_id, "11111111-1111-4111-8111-111111111111");
    assert.equal(failure.window, "seven_day");
    assert.ok(
      failure.resets_at > before && failure.resets_at <= before + 3_700_000,
    );
  }
});

const textChunk = (text, messageId) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
  ...(messageId ? { messageId } : {}),
});
const textTool = {
  sessionUpdate: "tool_call",
  toolCallId: "inspect",
  title: "Inspect project",
  status: "in_progress",
};
const textToolDone = {
  sessionUpdate: "tool_call_update",
  toolCallId: "inspect",
  status: "completed",
};

for (const [name, updates, expected, expectedFinal = expected] of [
  [
    "Claude messages around tools",
    [
      textChunk("I'll restart it det", "one"),
      textChunk("ached.", "one"),
      textTool,
      textToolDone,
      textChunk("Now the implementation.", "two"),
      textChunk(" First, check utilities:", "two"),
      textTool,
      textToolDone,
      textChunk("Writing the new module:", "three"),
    ],
    "I'll restart it detached.\n\nNow the implementation. First, check utilities:\n\nWriting the new module:",
    "Writing the new module:",
  ],
  [
    "distinct IDs without tools",
    [textChunk("First.", "one"), textChunk("Second.", "two")],
    "First.\n\nSecond.",
    "Second.",
  ],
  [
    "same-ID tokens and markdown with interleaved tool updates",
    [
      textChunk("`add-collab", "one"),
      textToolDone,
      textChunk("orators.tsx`", "one"),
    ],
    "`add-collaborators.tsx`",
  ],
  [
    "anonymous chunks stay verbatim",
    [textChunk("```ts\n  con"), textChunk("st x = 1;\n"), textChunk("```\n")],
    "```ts\n  const x = 1;\n```\n",
  ],
  [
    "anonymous messages separated by tool calls",
    [
      textChunk("First:"),
      textTool,
      textToolDone,
      textChunk("Now "),
      textChunk("tests:"),
    ],
    "First:\n\nNow tests:",
    "Now tests:",
  ],
  [
    "tools before the first message do not add leading space",
    [textTool, textToolDone, textChunk("First.")],
    "First.",
  ],
  [
    "empty chunks do not consume boundaries or change IDs",
    [
      textChunk("First.", "one"),
      textChunk("", "two"),
      textChunk(" Still first.", "one"),
      textTool,
      textChunk(""),
      textChunk("Next."),
    ],
    "First. Still first.\n\nNext.",
    "Next.",
  ],
  [
    "thinking does not split message tokens",
    [
      textChunk("hel"),
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
        messageId: "thought",
      },
      textChunk("lo"),
    ],
    "hello",
  ],
  [
    "config updates do not split message tokens",
    [
      textChunk("hel"),
      { sessionUpdate: "config_option_update", configOptions: [] },
      textChunk("lo"),
    ],
    "hello",
  ],
  [
    "existing paragraph breaks are not doubled",
    [textChunk("First.\n", "one"), textTool, textChunk("\nNext.", "two")],
    "First.\n\nNext.",
    "\nNext.",
  ],
  [
    "only missing newlines are inserted and indentation survives",
    [textChunk("First.\n", "one"), textChunk("    code", "two")],
    "First.\n\n    code",
    "    code",
  ],
  [
    "trailing tool events add no trailing whitespace",
    [textChunk("Done.", "one"), textToolDone],
    "Done.",
  ],
]) {
  test(`adapter preserves text boundaries: ${name}`, async (t) => {
    const { agent, request, events } = adapter(t);
    // The retained session must reset message assembly for each prompt.
    for (let turn = 0; turn < 2; turn++) {
      const start = events.length;
      await agent.evaluate({
        ...request,
        prompt: `text-sequence:${JSON.stringify(updates)}`,
      });
      const streamed = events
        .slice(start)
        .filter((event) => event.event?.type === "message")
        .map((event) => {
          assert.equal(event.event.delta, true);
          return event.event.text;
        })
        .join("");
      assert.equal(streamed, expected);
      assert.equal(events.at(-1).finalResponse, expectedFinal);
    }
  });
}

test("thinking is streamed as deltas, with a blank line between two thoughts", async (t) => {
  const { agent, request, events } = adapter(t);
  const thought = (text, messageId) => ({
    ...textChunk(text, messageId),
    sessionUpdate: "agent_thought_chunk",
  });
  await agent.evaluate({
    ...request,
    prompt: `text-sequence:${JSON.stringify([
      thought('It says "', "one"),
      thought('busy".', "one"),
      thought("Next.", "two"),
      textChunk("Done.", "three"),
    ])}`,
  });
  assert.deepEqual(
    events
      .filter((event) => event.event?.type === "thinking")
      .map((event) => event.event),
    ['It says "', 'busy".', "\n\nNext."].map((text) => ({
      type: "thinking",
      text,
      delta: true,
    })),
  );
});

test("final response excludes intermediate commentary without losing the activity transcript", async (t) => {
  const { agent, request, events } = adapter(t);
  const updates = [
    textChunk("I'll inspect the code.", "inspect-commentary"),
    textTool,
    textToolDone,
    textChunk("The build is still running.", "build-commentary"),
    textTool,
    textToolDone,
    textChunk("All tests pass.", "test-commentary"),
    textTool,
    textToolDone,
    textChunk("Implemented the fix.\n\n", "final"),
    textChunk("- Preserves unsaved text.\n", "final"),
    textChunk("- Verified with 159 tests.", "final"),
  ];
  await agent.evaluate({
    ...request,
    prompt: `text-sequence:${JSON.stringify(updates)}`,
  });
  const final =
    "Implemented the fix.\n\n- Preserves unsaved text.\n- Verified with 159 tests.";
  assert.equal(events.at(-1).finalResponse, final);
  const activity = events
    .filter((event) => event.event?.type === "message")
    .map((event) => event.event.text)
    .join("");
  assert.equal(
    activity,
    `I'll inspect the code.\n\nThe build is still running.\n\nAll tests pass.\n\n${final}`,
  );
});

test("harness sends pasted images as ACP image blocks", async (t) => {
  const { agent, request, events } = adapter(t);
  await agent.evaluate({
    ...request,
    prompt: "images",
    image_attachments: [
      {
        mimeType: "image/png",
        data: Buffer.from("fixture").toString("base64"),
      },
    ],
  });
  assert.equal(
    events.at(-1).finalResponse,
    JSON.stringify([{ type: "image", mimeType: "image/png", bytes: 7 }]),
  );
});

for (const sizes of [
  [1024 * 1024],
  [ACP_MAX_IMAGE_BYTES],
  [ACP_MAX_IMAGE_BYTES, ACP_MAX_IMAGE_BYTES],
  Array(ACP_MAX_IMAGES).fill(ACP_MAX_TOTAL_IMAGE_BYTES / ACP_MAX_IMAGES),
]) {
  test(`real ACP stdio delivers supported image sizes ${sizes}`, async (t) => {
    const client = await start(t);
    await client.open();
    const events = [];
    await client.prompt(
      "images",
      async (event) => events.push(event),
      sizes.map((size) => ({
        mimeType: "image/png",
        data: Buffer.alloc(size).toString("base64"),
      })),
    );
    const text = events
      .filter((event) => event.type === "message")
      .map((event) => event.text)
      .join("");
    assert.deepEqual(
      JSON.parse(text).map((image) => image.bytes),
      sizes,
    );
    await client.prompt("hello", async () => {});
  });
}

test("oversized images are rejected before tool execution and leave the session usable", async (t) => {
  const client = await start(t);
  await client.open();
  const image = (size) => ({
    mimeType: "image/png",
    data: Buffer.alloc(size).toString("base64"),
  });
  for (const images of [
    [image(ACP_MAX_IMAGE_BYTES + 1)],
    [image(ACP_MAX_IMAGE_BYTES), image(ACP_MAX_IMAGE_BYTES), image(1)],
    Array(ACP_MAX_IMAGES + 1).fill(image(1)),
    [{ mimeType: "image/png", data: "not base64" }],
  ]) {
    const events = [];
    await assert.rejects(
      client.prompt("images", async (event) => events.push(event), images),
      (error) => error.code === "rejected",
    );
    assert.deepEqual(events, []);
  }
  const events = [];
  await client.prompt("hello", async (event) => events.push(event));
  assert.ok(events.some((event) => event.type === "message"));
});

test("outbound bound fits maximum images and JSON-escaped text without raising the inbound bound", async () => {
  const input = new PassThrough();
  let written = 0;
  const output = new Writable({
    write(chunk, _encoding, done) {
      written += chunk.length;
      done();
    },
  });
  const failures = [];
  const transport = harnessTransport(input, output, (error) =>
    failures.push(error),
  );
  const writer = transport.writable.getWriter();
  try {
    const data = Buffer.alloc(ACP_MAX_IMAGE_BYTES).toString("base64");
    await writer.write({
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
      params: {
        sessionId: "fixture-session",
        prompt: [
          { type: "text", text: "\0".repeat(ACP_MAX_PROMPT_BYTES) },
          { type: "image", mimeType: "image/png", data },
          { type: "image", mimeType: "image/png", data },
        ],
      },
    });
    assert.ok(written > 16 * 1024 * 1024);
    assert.ok(written <= ACP_MAX_OUTBOUND_FRAME_BYTES);
    assert.equal(ACP_MAX_FRAME_BYTES, 1024 * 1024);
    assert.equal(failures.length, 0);
    const before = written;
    await assert.rejects(
      writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: "fixture",
        params: { text: "x".repeat(ACP_MAX_OUTBOUND_FRAME_BYTES) },
      }),
      /Outgoing ACP frame exceeds/,
    );
    assert.equal(written, before);
  } finally {
    input.destroy();
    output.destroy();
  }
});

test("harness guidance carries pasted images into the running turn", async (t) => {
  const { agent, request, events } = adapter(t, ["--steering"]);
  let ready;
  const started = new Promise((resolve) => (ready = resolve));
  const run = agent.evaluate({
    ...request,
    prompt: "hang",
    stream: async (event) => {
      events.push(event);
      if (event.event?.text === "working") ready();
    },
  });
  await started;
  assert.deepEqual(
    await agent.steer("fixture-session", {
      ...request,
      prompt: "See [Attached image 1]",
      image_attachments: [
        {
          mimeType: "image/png",
          data: Buffer.from("fixture").toString("base64"),
        },
      ],
    }),
    { state: "steered", threadId: "fixture-session" },
  );
  await run;
  assert.equal(
    events.at(-1).finalResponse,
    "workingsteered: See [Attached image 1] [1 image]",
  );
});

test("harness guidance injects into a running turn and never starts an idle one", async (t) => {
  const { agent, request, events } = adapter(t, ["--steering"]);
  let ready;
  const started = new Promise((resolve) => (ready = resolve));
  const run = agent.evaluate({
    ...request,
    prompt: "hang",
    stream: async (event) => {
      events.push(event);
      if (event.event?.text === "working") ready();
    },
  });
  await started;
  const guidance = { ...request, prompt: "use the safer path" };
  await assert.rejects(
    agent.steer("fixture-session", { ...guidance, account_id: "other" }),
    { code: "principal_mismatch" },
  );
  assert.deepEqual(
    await agent.steer("fixture-session", {
      ...guidance,
      prompt: "See ![image](/blobs/paste.png?uuid=123)",
    }),
    { state: "not_steerable", threadId: "fixture-session" },
  );
  assert.deepEqual(await agent.steer("fixture-session", guidance), {
    state: "steered",
    threadId: "fixture-session",
  });
  await run;
  assert.equal(
    events.at(-1).finalResponse,
    "workingsteered: use the safer path",
  );
  assert.deepEqual(await agent.steer("fixture-session", guidance), {
    state: "not_steerable",
    threadId: "fixture-session",
  });
});

test("fixture recognizes settings commands after the worker queue-delay note", async (t) => {
  const { agent, request, events } = adapter(t);
  await agent.evaluate({
    ...request,
    prompt:
      "System note: this message was queued for 30 seconds while another turn was active, and is being sent automatically now.\n\nsettings",
  });
  assert.equal(events.at(-1).finalResponse, "fast/code");
});

test("agent adapter rejects mismatched authority and unsupported options before launching", async (t) => {
  const { agent, request, launches } = adapter(t);
  for (const change of [
    { account_id: "other" },
    { project_id: "other" },
    { chat: { ...request.chat, thread_id: "other" } },
    { local_images: ["image.png"] },
    { config: { model: "codex" } },
    { runtime_env: { SECRET: "not-forwarded" } },
  ])
    await assert.rejects(agent.evaluate({ ...request, ...change }));
  assert.equal(launches(), 0);
  await agent.evaluate(request);
  await assert.rejects(agent.evaluate({ ...request, session_id: "other" }));
  assert.equal(launches(), 1);
});

test("adapter preserves generic tool lifecycle updates for activity rendering", async (t) => {
  const { agent, request, events } = adapter(t);
  await agent.evaluate({ ...request, prompt: "tools" });
  const updates = events
    .filter((event) => event.event?.kind === "update")
    .map((event) => event.event.data);
  assert.deepEqual(
    updates.map((update) => update.status),
    ["in_progress", "completed"],
  );
  assert.equal(updates[1].toolCallId, "inspect");
  assert.equal(
    updates[1].content[0].content.text,
    "Fixture tool output verified.",
  );
});

test("Claude's Agent tool calls become subagent events; subagent text stays out of the reply", async (t) => {
  const { agent, request, events } = adapter(t);
  await agent.evaluate({ ...request, prompt: "subagents" });
  const subagents = events
    .filter((event) => event.event?.type === "subagent")
    .map((event) => event.event);
  assert.deepEqual(
    subagents.map(({ threadId, state, tool }) => [threadId, state, tool]),
    [
      ["agent-1", "running", "spawn"],
      ["agent-1", "running", "activity"],
      ["agent-1", "running", "activity"],
      ["agent-1", "completed", "activity"],
    ],
  );
  assert.equal(subagents[2].task, "Count .conf files under /etc");
  assert.equal(subagents[3].task, "Count .conf files under /etc");
  assert.equal(subagents[3].message, "There are 43.");
  // The child tool call keeps its parent stamp for grouping in the activity.
  const child = events.find(
    (event) =>
      event.event?.kind === "update" &&
      event.event.data.toolCallId === "child-1",
  );
  assert.equal(child.event.data._meta.claudeCode.parentToolUseId, "agent-1");
  // The subagent's narration is activity, not part of Claude's reply.
  const replies = events
    .filter((event) => event.event?.type === "message")
    .map((event) => event.event.text)
    .join("");
  assert.equal(replies, "Both subagents finished.");
  assert.equal(events.at(-1).finalResponse, "Both subagents finished.");
  assert.ok(
    events.some(
      (event) =>
        event.event?.kind === "update" &&
        event.event.data.sessionUpdate === "agent_message_chunk" &&
        event.event.data.content.text === "subagent narration",
    ),
  );
});

test("a failed turn doesn't leave its Claude subagents working", async (t) => {
  const { agent, request, events } = adapter(t);
  await assert.rejects(
    agent.evaluate({ ...request, prompt: "subagent-crash" }),
  );
  const states = events
    .filter((event) => event.event?.type === "subagent")
    .map((event) => [event.event.threadId, event.event.state]);
  assert.deepEqual(states, [
    ["agent-crash", "running"],
    ["agent-crash", "unknown"],
  ]);
});

test("agent applies admitted settings and publishes controls while retaining its process", async (t) => {
  const { agent, request, events, launches } = adapter(t, ["--config-options"]);
  const runtime = {
    version: 1,
    kind: "acp",
    profile,
    settings: { configOptions: [{ id: "model", value: "deep" }] },
  };
  await agent.evaluate({ ...request, prompt: "settings", runtime });
  assert.equal(events.at(-1).finalResponse, "deep/code");
  const controls = events.find((event) => event.event?.kind === "controls")
    .event.data.controls;
  assert.equal(controls.configOptions[0].currentValue, "deep");
  await agent.evaluate({
    ...request,
    prompt: "settings",
    runtime: {
      ...runtime,
      settings: { configOptions: [{ id: "model", value: "fast" }] },
    },
  });
  assert.equal(events.at(-1).finalResponse, "fast/code");
  assert.equal(launches(), 1);
});

test("invalid saved settings publish the live catalog without starting inference", async (t) => {
  const { agent, request, events, stops } = adapter(t, ["--config-options"]);
  await assert.rejects(
    agent.evaluate({
      ...request,
      runtime: {
        version: 1,
        kind: "acp",
        profile,
        settings: { configOptions: [{ id: "model", value: "opus[1m]" }] },
      },
    }),
    (error) => {
      assert.equal(error.code, "unsupported");
      assert.match(error.message, /"model" value "opus\[1m\]"/);
      return true;
    },
  );
  const controls = events.find((event) => event.event?.kind === "controls")
    .event.data.controls;
  assert.deepEqual(controls.configOptions[0].options, [
    { value: "fast", name: "Fast" },
    { value: "deep", name: "Deep" },
  ]);
  assert.ok(
    !events.some(
      (event) => event.type === "summary" || event.event?.type === "message",
    ),
  );
  assert.equal(stops(), 1);
});

test("agent adapter never summarizes or relaunches an uncertain prompt", async (t) => {
  const { agent, request, events, launches } = adapter(t);
  await assert.rejects(agent.evaluate({ ...request, prompt: "crash" }), {
    code: "outcome_unknown",
  });
  assert.ok(!events.some((event) => event.type === "summary"));
  await assert.rejects(agent.evaluate(request));
  assert.equal(launches(), 1);
});

test("cleanup failure preserves uncertain delivery and warns that termination is unconfirmed", async (t) => {
  const { agent, request, events, launches, stops } = adapter(
    t,
    [],
    undefined,
    true,
  );
  await assert.rejects(
    agent.evaluate({ ...request, prompt: "crash" }),
    (error) => {
      assert.equal(error.code, "outcome_unknown");
      assert.match(error.message, /do not automatically resend/);
      assert.match(error.message, /cleanup could not be confirmed/);
      assert.ok(!error.message.includes("test launcher"));
      return true;
    },
  );
  assert.ok(!events.some((event) => event.type === "summary"));
  await assert.rejects(agent.evaluate(request), /not idle/);
  assert.equal(launches(), 1);
  assert.equal(stops(), 1);
});

test("attention cleanup failure does not replace uncertain delivery", async (t) => {
  let closes = 0;
  const { agent, request, events, stops } = adapter(t, [], {
    requestSyncQuestion: async () => ({}),
    runtimeClosed: async (context) => {
      if (!context) return;
      closes++;
      throw Error("test attention store unavailable");
    },
  });
  await assert.rejects(
    agent.evaluate({ ...request, prompt: "crash" }),
    (error) => {
      assert.equal(error.code, "outcome_unknown");
      assert.match(error.message, /do not automatically resend/);
      assert.match(error.message, /cleanup could not be confirmed/);
      return true;
    },
  );
  assert.equal(closes, 1);
  assert.equal(stops(), 1);
  assert.ok(!events.some((event) => event.type === "summary"));
  await assert.rejects(agent.evaluate(request), /not idle/);
});

test("failed attention finalization does not publish a successful summary or retain the runtime", async (t) => {
  const { agent, request, events, stops } = adapter(t, [], {
    requestSyncQuestion: async () => ({}),
    runtimeClosed: async (context) => {
      if (context) throw Error("test attention store unavailable");
    },
  });
  await assert.rejects(agent.evaluate(request));
  assert.ok(!events.some((event) => event.type === "summary"));
  assert.equal(stops(), 1);
  await assert.rejects(agent.evaluate(request), /not idle/);
});

test("process cleanup failure still finalizes the current attention context", async (t) => {
  const closed = [];
  const { agent, request } = adapter(
    t,
    [],
    {
      requestSyncQuestion: async () => ({}),
      runtimeClosed: async (context) => {
        if (context) closed.push(context);
      },
    },
    true,
  );
  await assert.rejects(agent.evaluate({ ...request, prompt: "crash" }), {
    code: "outcome_unknown",
  });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].chat.thread_id, "conversation-a");
  assert.equal(closed[0].accountId, "account-a");
});

for (const phase of ["startup", "retained rejection"]) {
  test(`cleanup failure preserves ${phase} classification`, async (t) => {
    const { agent, request, events, launches, stops } = adapter(
      t,
      phase === "startup" ? ["--wrong-version"] : [],
      undefined,
      true,
    );
    if (phase !== "startup") {
      await agent.evaluate(request);
      events.length = 0;
    }
    await assert.rejects(
      agent.evaluate({ ...request, prompt: "reject" }),
      (error) => {
        assert.equal(
          error.code,
          phase === "startup" ? "unsupported" : "rejected",
        );
        assert.match(error.message, /cleanup could not be confirmed/);
        assert.ok(!error.message.includes("test launcher"));
        return true;
      },
    );
    assert.ok(!events.some((event) => event.type === "summary"));
    await assert.rejects(agent.evaluate(request), /not idle/);
    assert.equal(launches(), 1);
    assert.equal(stops(), 1);
  });
}

for (const phase of [
  "status",
  "initial controls",
  "message",
  "final controls",
  "stop",
  "summary",
]) {
  for (const retained of [false, true]) {
    test(`${retained ? "retained" : "new"} adapter stops without relaunch after persistence failure at ${phase}`, async (t) => {
      const { agent, request, events, launches, stops } = adapter(t);
      if (retained) {
        await agent.evaluate(request);
        assert.equal(events.at(-1).finalResponse, "Hello world 1");
        events.length = 0;
      }
      let controls = 0;
      let failed = false;
      let callsAfterFailure = 0;
      const error = new Error(`storage unavailable at ${phase}`);
      await assert.rejects(
        agent.evaluate({
          ...request,
          stream: async (event) => {
            if (failed) callsAfterFailure++;
            if (event.event?.kind === "controls") controls++;
            const current =
              event.type === "status" || event.type === "summary"
                ? event.type
                : event.event?.kind === "controls"
                  ? controls === 1
                    ? "initial controls"
                    : "final controls"
                  : event.event?.kind === "stop"
                    ? "stop"
                    : event.event?.type;
            if (current === phase) {
              failed = true;
              throw error;
            }
            events.push(event);
          },
        }),
        phase === "message" ? { code: "outcome_unknown" } : error,
      );
      assert.equal(
        failed,
        true,
        "the selected persistence boundary was reached",
      );
      assert.equal(callsAfterFailure, 0);
      assert.ok(!events.some((event) => event.type === "summary"));
      assert.equal(
        stops(),
        1,
        "the failed process was stopped before returning",
      );
      assert.equal(agent.hasRunningTurn("fixture-session"), false);
      await assert.rejects(agent.evaluate(request), /not idle/);
      assert.equal(
        launches(),
        1,
        "a failed turn cannot silently create a new process",
      );
      await agent.dispose();
      assert.equal(stops(), 1, "cleanup remains idempotent");
    });
  }
}

for (const stopReason of ["max_tokens", "max_turn_requests", "refusal"]) {
  for (const partial of [false, true]) {
    test(`adapter preserves ${stopReason}, partial=${partial}, without reporting success`, async (t) => {
      const { agent, request, events, launches, stops } = adapter(t);
      await assert.rejects(
        agent.evaluate({
          ...request,
          prompt: `stop:${stopReason}${partial ? ":partial" : ""}`,
        }),
        (error) =>
          error.code === "rejected" &&
          error.message === `ACP prompt stopped: ${stopReason}`,
      );
      assert.deepEqual(
        events
          .filter((e) => e.event?.type === "message")
          .map((e) => e.event.text),
        partial ? ["Partial output before stopping."] : [],
      );
      assert.deepEqual(
        events.filter((e) => e.event?.kind === "stop").map((e) => e.event.data),
        [{ stopReason }],
      );
      assert.ok(!events.some((e) => e.type === "summary"));
      assert.equal(stops(), 1);
      assert.equal(agent.hasRunningTurn("fixture-session"), false);
      await assert.rejects(agent.evaluate(request), /not idle/);
      assert.equal(
        launches(),
        1,
        "non-success must not trigger an implicit retry",
      );
    });
  }
}

test("retained harness receives exact current-turn publication context without a relaunch", async (t) => {
  const { agent, request, events, launches } = adapter(t);
  for (const date of ["2026-09-21T14:00:00.000Z", "2026-09-21T14:01:00.000Z"]) {
    events.length = 0;
    await agent.evaluate({
      ...request,
      prompt: "turn-context",
      chat: { ...request.chat, message_date: date },
    });
    const summary = events.find((e) => e.type === "summary");
    assert.deepEqual(JSON.parse(summary.finalResponse), {
      project_id: request.project_id,
      path: request.chat.path,
      thread_id: request.chat.thread_id,
      message_date: date,
    });
  }
  assert.equal(launches(), 1);
  assert.equal(request.chat.message_date, undefined);
});

test("harness context preserves user input and does not invent missing attribution", () => {
  const request = {
    project_id: "project",
    prompt: "Please publish my report.",
    chat: {
      path: 'a"\n.chat',
      thread_id: "thread",
      message_date: "2026-09-21T14:00:00.000Z",
    },
  };
  const prompt = harnessPrompt(request);
  assert.ok(prompt.endsWith("\n\n" + request.prompt));
  assert.ok(
    prompt.includes(JSON.stringify({ project_id: "project", ...request.chat })),
  );
  assert.ok(
    harnessPrompt({
      ...request,
      runtime: { profile: { cwd: "/home/user/work" } },
    }).includes('Project working directory for this turn: "/home/user/work"'),
  );
  // Static guidance is in the session's system prompt, once.
  const guidance = harnessSessionGuidance();
  assert.ok(
    guidance.includes(
      '"/opt/cocalc/bin/node" "/opt/cocalc/bin2/cocalc-cli.js"',
    ),
  );
  assert.ok(guidance.includes("not an authorization grant"));
  // Waiting is done with watchers, not by keeping the turn open.
  assert.ok(guidance.includes("does not wake you"));
  assert.ok(
    guidance.includes(
      '`"/opt/cocalc/bin/node" "/opt/cocalc/bin2/cocalc-cli.js" sensor watch ...`',
    ),
  );
  assert.ok(!prompt.includes("sensor watch"));
  assert.ok(guidance.includes("/home/user/.claude/skills/cocalc/SKILL.md"));
  assert.ok(!guidance.includes("request_user_input_async"));
  assert.equal(harnessPrompt({ ...request, prompt: "/compact" }), "/compact");
  assert.equal(harnessPrompt({ ...request, chat: undefined }), request.prompt);
  assert.equal(
    harnessPrompt({
      ...request,
      chat: { ...request.chat, message_date: undefined },
    }),
    request.prompt,
  );
});

test("agent adapter preserves permission policy events and cancellation stop reason", async (t) => {
  const { agent, request, events } = adapter(t);
  await agent.evaluate({ ...request, prompt: "permission" });
  assert.ok(events.some((event) => event.event?.kind === "permission"));
  events.length = 0;
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const run = agent.evaluate({
    ...request,
    prompt: "hang",
    stream: async (event) => {
      events.push(event);
      if (event.event?.type === "message") started();
    },
  });
  const rejected = assert.rejects(run, /cancelled/);
  await ready;
  assert.equal(await agent.interruptOutstanding("other"), false);
  assert.equal(await agent.interruptOutstanding("fixture-session"), true);
  await rejected;
  assert.ok(
    events.some((event) => event.event?.data?.stopReason === "cancelled"),
  );
  assert.ok(!events.some((event) => event.type === "summary"));
});
test("an agent whose program ended mid-turn isn't shown as interrupted by a person", async (t) => {
  const { agent, request, events } = adapter(t);
  await assert.rejects(
    agent.evaluate({ ...request, prompt: "sigterm" }),
    (error) => error.ended === true,
  );
  assert.ok(!events.some((event) => event.event?.kind === "stop"));
  assert.ok(!events.some((event) => event.type === "summary"));
});
test("normal completion after interruption is uncertain, not a successful summary", async (t) => {
  const { agent, request, events } = adapter(t, ["--cancel-as-completed"]);
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const run = agent.evaluate({
    ...request,
    prompt: "hang",
    stream: async (event) => {
      events.push(event);
      if (event.event?.type === "message") started();
    },
  });
  const rejected = assert.rejects(run, (error) => {
    assert.equal(error.code, "outcome_unknown");
    assert.match(error.message, /cancellation was not confirmed/);
    return true;
  });
  await ready;
  assert.equal(await agent.interruptOutstanding("fixture-session"), true);
  await rejected;
  assert.ok(
    events.some((event) => event.event?.data?.stopReason === "end_turn"),
  );
  assert.ok(!events.some((event) => event.type === "summary"));
  await assert.rejects(agent.evaluate(request), /not idle/);
});

test("interruption before prompt submission does not send inference", async (t) => {
  const { agent, request, events, stops } = adapter(t);
  await assert.rejects(
    agent.evaluate({
      ...request,
      stream: async (event) => {
        events.push(event);
        if (event.type === "status" && event.state === "running")
          assert.equal(
            await agent.interruptOutstanding("fixture-session"),
            true,
          );
      },
    }),
    /interrupted before submission/,
  );
  assert.ok(!events.some((event) => event.event?.type === "message"));
  assert.ok(!events.some((event) => event.type === "summary"));
  assert.equal(stops(), 1);
});

test("interruption during attention finalization cannot publish success", async (t) => {
  const { agent, request, events, stops } = adapter(t, [], {
    requestSyncQuestion: async () => ({}),
    runtimeClosed: async (context) => {
      if (context) await agent.interruptOutstanding("fixture-session");
    },
  });
  await assert.rejects(agent.evaluate(request), { code: "outcome_unknown" });
  assert.ok(!events.some((event) => event.type === "summary"));
  assert.equal(stops(), 1);
});

async function start(
  t,
  args = [],
  questionHandler,
  nodeArgs = [],
  onExit,
  beforeStop,
  processExtras = {},
  subscription = false,
) {
  let child;
  const command = { ...profile, args: [...nodeArgs, ...profile.args, ...args] };
  const client = await AcpHarnessClient.start(
    subscription
      ? subscriptionBinding(profile.cwd)
      : { projectId: "project-a", accountId: "account-a", profile: command },
    async () => {
      child = spawn(command.executable, command.args, {
        cwd: command.cwd,
        env: {},
        stdio: "pipe",
      });
      if (onExit)
        child.once("exit", (code, signal) => onExit({ code, signal }));
      const closed = new Promise((resolve) => {
        child.once("close", resolve);
        child.once("error", resolve);
      });
      t.after(async () => {
        child.kill("SIGKILL");
        await closed;
      });
      return {
        ...(subscription ? { pinnedSettingsEnv: pinnedRelayEnv } : {}),
        ...processExtras,
        stdout: child.stdout,
        stdin: child.stdin,
        stderr: child.stderr,
        closed,
        stop: async () => {
          await beforeStop?.();
          child.kill("SIGKILL");
          await closed;
        },
      };
    },
    1500,
    questionHandler,
  );
  t.after(() => client.dispose());
  return client;
}
test("failed process cleanup can be retried without reusing the disposed client", async (t) => {
  let attempts = 0;
  const client = await start(t, [], undefined, [], undefined, async () => {
    if (++attempts === 1) throw Error("Temporary removal failure");
  });
  await client.open();
  await assert.rejects(client.dispose(), /Temporary removal failure/);
  await assert.rejects(
    client.prompt("hello", async () => {}),
    { code: "unavailable" },
  );
  const retry = client.dispose();
  assert.equal(
    client.dispose(),
    retry,
    "concurrent cleanup shares one attempt",
  );
  await retry;
  assert.equal(attempts, 2);
  await client.dispose();
  assert.equal(attempts, 2, "successful cleanup remains idempotent");
});
test("ACP task questions are posted and answered at once, never waiting for the person", async (t) => {
  const posted = [];
  const client = await start(t, [], async (questions) => {
    posted.push(questions.map(({ id }) => id));
  });
  await client.open();
  // Claude Code's AskUserQuestion: the agent reads the notice as the answer.
  const asked = [];
  await client.prompt("question-ask", async (e) => {
    if (e.type === "message") asked.push(e.text);
  });
  assert.deepEqual(JSON.parse(asked.join("")), {
    action: "accept",
    content: { question_0_custom: QUESTION_POSTED_NOTICE },
  });
  assert.match(QUESTION_POSTED_NOTICE, /Not answered yet/);
  assert.match(QUESTION_POSTED_NOTICE, /new message/);
  assert.match(QUESTION_POSTED_NOTICE, /do not assume an answer/i);
  // A generic form (a tool's input) is declined at once.
  const generic = [];
  await client.prompt("question", async (e) => {
    if (e.type === "message") generic.push(e.text);
  });
  assert.deepEqual(JSON.parse(generic.join("")), { action: "decline" });
  await client.prompt("question-wrong-session", async () => {});
  assert.deepEqual(posted, [["question_0"], ["target"]]);
  assert.equal(client.running, false);
});
test("unavailable ACP question callbacks fail explicitly instead of hanging", async (t) => {
  const client = await start(t);
  await client.open();
  const chunks = [];
  await client.prompt("question", async (e) => {
    if (e.type === "message") chunks.push(e.text);
  });
  assert.deepEqual(JSON.parse(chunks.join("")), { rejected: true });
});
test("a question that cannot be posted is rejected and the next one still works", async (t) => {
  let calls = 0;
  const client = await start(t, [], async () => {
    if (++calls === 1) throw Error("Private handler detail");
  });
  await client.open();
  const rejected = [];
  await client.prompt("question-ask", async (event) => {
    if (event.type === "message") rejected.push(event.text);
  });
  assert.deepEqual(JSON.parse(rejected.join("")), { rejected: true });
  assert.doesNotMatch(rejected.join(""), /Private handler detail/);
  const accepted = [];
  await client.prompt("question-ask", async (event) => {
    if (event.type === "message") accepted.push(event.text);
  });
  assert.equal(calls, 2);
  assert.equal(JSON.parse(accepted.join("")).action, "accept");
});

for (const variant of ["optional", "pattern", "boolean"]) {
  test(`unsupported ${variant} form never opens QA and leaves valid follow-up usable`, async (t) => {
    let questions = 0;
    const client = await start(t, [], async () => {
      questions++;
    });
    await client.open();
    const rejected = [];
    await client.prompt(`question-${variant}`, async (event) => {
      if (event.type === "message") rejected.push(event.text);
    });
    assert.deepEqual(JSON.parse(rejected.join("")), { rejected: true });
    assert.equal(questions, 0);
    assert.equal(client.running, false);
    const accepted = [];
    await client.prompt("question", async (event) => {
      if (event.type === "message") accepted.push(event.text);
    });
    // The valid form is posted, and declined at once (a tool's input).
    assert.equal(questions, 1);
    assert.deepEqual(JSON.parse(accepted.join("")), { action: "decline" });
  });
}
test("advertised grouped config options apply before inference and survive follow-up", async (t) => {
  const client = await start(t, ["--config-options"]);
  await client.open();
  assert.deepEqual(client.controls.configOptions[0].options, [
    { value: "fast", name: "Fast" },
    { value: "deep", name: "Deep" },
  ]);
  await assert.rejects(
    client.configure({ configOptions: [{ id: "model", value: "invented" }] }),
    { code: "unsupported" },
  );
  await client.configure({ configOptions: [{ id: "model", value: "deep" }] });
  const events = [];
  await client.prompt("settings", async (event) => {
    events.push(event);
  });
  assert.equal(events[0].text, "deep/code");
  assert.equal(client.controls.configOptions[0].currentValue, "deep");
  const clone = client.controls;
  clone.configOptions[0].options.length = 0;
  assert.equal(client.controls.configOptions[0].options.length, 2);
});

test("legacy modes are session-scoped and cannot change during a prompt", async (t) => {
  const client = await start(t, ["--modes"]);
  await client.open("fixture-session");
  await client.configure({ modeId: "plan" });
  assert.equal(client.controls.mode.currentValue, "plan");
  let ready;
  const started = new Promise((resolve) => (ready = resolve));
  const run = client.prompt("hang", async () => ready());
  await started;
  await assert.rejects(client.configure({ modeId: "code" }), {
    code: "unavailable",
  });
  await client.cancel();
  await run;
  assert.equal(client.controls.mode.currentValue, "plan");
});

test("unconfirmed model selection prevents inference and closes the adapter", async (t) => {
  const { agent, request, events, launches, stops } = adapter(t, [
    "--config-options",
    "--ignore-config",
  ]);
  await assert.rejects(
    agent.evaluate({
      ...request,
      runtime: {
        version: 1,
        kind: "acp",
        profile,
        settings: { configOptions: [{ id: "model", value: "deep" }] },
      },
    }),
    (error) => {
      assert.equal(error.code, "rejected");
      assert.match(error.message, /did not apply/);
      return true;
    },
  );
  assert.equal(launches(), 1);
  assert.equal(stops(), 1);
  assert.ok(
    !events.some(
      (event) => event.type === "summary" || event.event?.type === "message",
    ),
  );
  await assert.rejects(agent.evaluate(request), /not idle/);
  assert.equal(launches(), 1);
});

test("unsupported controls are not silently accepted", async (t) => {
  const client = await start(t);
  await client.open();
  assert.deepEqual(client.controls, { configOptions: [] });
  await assert.rejects(
    client.configure({ configOptions: [{ id: "fast", value: "off" }] }),
    { code: "unsupported" },
  );
  await assert.rejects(client.configure({ modeId: "plan" }), {
    code: "unsupported",
  });
  await assert.rejects(
    client.configure({ configOptions: [{ id: "model", value: "deep" }] }),
    { code: "unsupported" },
  );
});

test("a later model change cannot silently reset an earlier admitted choice", async (t) => {
  const { agent, request, events, stops } = adapter(t, [
    "--config-options",
    "--dependent-config",
  ]);
  await assert.rejects(
    agent.evaluate({
      ...request,
      runtime: {
        version: 1,
        kind: "acp",
        profile,
        settings: {
          configOptions: [
            { id: "thinking", value: "high" },
            { id: "model", value: "deep" },
          ],
        },
      },
    }),
    { code: "rejected" },
  );
  assert.equal(stops(), 1);
  assert.ok(
    !events.some(
      (event) => event.type === "summary" || event.event?.type === "message",
    ),
  );
});

test("dependent choices work when the final catalog retains the entire selection", async (t) => {
  const client = await start(t, ["--config-options", "--dependent-config"]);
  await client.open();
  await client.configure({
    configOptions: [
      { id: "model", value: "deep" },
      { id: "thinking", value: "high" },
    ],
  });
  assert.deepEqual(
    client.controls.configOptions.map(({ id, currentValue }) => [
      id,
      currentValue,
    ]),
    [
      ["thinking", "high"],
      ["model", "deep"],
    ],
  );
  const result = await client.prompt("hi", async () => {});
  assert.equal(result.stopReason, "end_turn");
});

test("strict profile validation and defensive copy", () => {
  const parsed = parseAcpHarnessProfile(profile);
  assert.deepEqual(parsed, profile);
  parsed.args.push("different");
  assert.notDeepEqual(parsed.args, profile.args);
  for (const changes of [
    { version: 2 },
    { executionPolicy: "read-only" },
    { executable: "sh" },
    { cwd: "relative" },
    { credentialMode: "account" },
    { env: { SECRET: "secret" } },
    { args: ["\0"] },
  ]) {
    assert.throws(() => parseAcpHarnessProfile({ ...profile, ...changes }));
  }
});
test("qualified Claude negotiates concrete values on new and resumed sessions and migrates saved defaults", async (t) => {
  for (const resume of [false, true]) {
    const child = spawn(
      process.execPath,
      [
        ...profile.args,
        "--config-options",
        "--recommended-values",
        "--fast-config",
      ],
      {
        env: {},
        stdio: "pipe",
      },
    );
    const closed = new Promise((resolve) => child.once("close", resolve));
    const client = await AcpHarnessClient.start(
      {
        projectId: "project-a",
        accountId: "account-a",
        profile: {
          version: 2,
          kind: "acp",
          id: "claude-code",
          revision: "0.119.0",
          cwd: "/home/user",
          executionPolicy: "full-access",
          credentialMode: "project-managed",
        },
      },
      async () => ({
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        closed,
        stop: async () => {
          child.kill("SIGKILL");
          await closed;
        },
      }),
    );
    t.after(() => client.dispose());
    await client.open(resume ? "fixture-session" : undefined);
    // Inherited Standard speed must not prevent new or resumed turns when the
    // selected model does not advertise fast mode. Explicit fast still fails.
    await client.configure({ configOptions: [{ id: "fast", value: "off" }] });
    await assert.rejects(
      client.configure({ configOptions: [{ id: "fast", value: "on" }] }),
      /not advertised/,
    );
    await assert.rejects(
      client.configure({ configOptions: [{ id: "unknown", value: "off" }] }),
      /not advertised/,
    );
    const settings = {
      configOptions: [
        { id: "model", value: "deep" },
        { id: "effort", value: "default" },
        { id: "fast", value: "off" },
      ],
    };
    await client.configure(settings);
    assert.equal(
      client.controls.configOptions.find(({ id }) => id === "fast")
        .currentValue,
      "off",
    );
    assert.equal(settings.configOptions[1].value, "default");
    assert.equal(
      client.controls.configOptions.find(({ id }) => id === "model")
        .currentValue,
      "deep",
    );
    assert.equal(
      client.controls.configOptions.find(({ id }) => id === "effort")
        .currentValue,
      "high",
    );
    await client.configure({
      configOptions: [
        { id: "model", value: "default" },
        { id: "effort", value: "default" },
      ],
    });
    assert.equal(
      client.controls.configOptions.find(({ id }) => id === "model")
        .currentValue,
      "fast",
    );
    assert.equal(
      client.controls.configOptions.find(({ id }) => id === "effort")
        .currentValue,
      "low",
    );
    await assert.rejects(
      client.configure({ configOptions: [{ id: "model", value: "invented" }] }),
      /not advertised/,
    );
    await client.dispose();
  }
});

test("Claude runs the newest Opus unless a model was chosen", async (t) => {
  for (const id of ["claude-code", "other"]) {
    const child = spawn(
      process.execPath,
      [...profile.args, "--config-options", "--opus"],
      { env: {}, stdio: "pipe" },
    );
    const closed = new Promise((resolve) => child.once("close", resolve));
    const client = await AcpHarnessClient.start(
      {
        projectId: "project-a",
        accountId: "account-a",
        profile:
          id === "claude-code"
            ? {
                version: 2,
                kind: "acp",
                id,
                revision: "0.119.0",
                cwd: "/home/user",
                executionPolicy: "full-access",
                credentialMode: "project-managed",
              }
            : profile,
      },
      async () => ({
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        closed,
        stop: async () => {
          child.kill("SIGKILL");
          await closed;
        },
      }),
    );
    t.after(() => client.dispose());
    await client.open();
    const model = () =>
      client.controls.configOptions.find(({ id }) => id === "model")
        .currentValue;
    await client.configure({});
    assert.equal(model(), id === "claude-code" ? "opus" : "fast");
    await client.configure({ configOptions: [{ id: "model", value: "deep" }] });
    assert.equal(model(), "deep");
    await client.dispose();
  }
});

test("native session forks negotiate support, preserve the source and never load or prompt", async (t) => {
  for (const [flags, subscription, code] of [
    [["--fork"], false, undefined],
    [["--fork", "--claude-adapter"], true, undefined],
    [[], false, "unsupported"],
    [["--fork", "--fork-same-id"], false, "rejected"],
    [["--fork", "--fork-reject"], false, "rejected"],
    [["--fork", "--fork-hang"], false, "outcome_unknown"],
  ]) {
    const child = spawn(process.execPath, [...profile.args, ...flags], {
      env: {},
      stdio: "pipe",
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    const client = await AcpHarnessClient.start(
      subscription
        ? subscriptionBinding(profile.cwd)
        : { projectId: "project", accountId: "account", profile },
      async () => ({
        ...(subscription ? { pinnedSettingsEnv: pinnedRelayEnv } : {}),
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        closed,
        stop: async () => {
          child.kill("SIGKILL");
          await closed;
        },
      }),
      1500,
    );
    t.after(() => client.dispose());
    if (code) await assert.rejects(client.fork("source-session"), { code });
    else {
      assert.deepEqual(await client.fork("source-session"), {
        sessionId: "forked-fixture-session",
      });
      assert.equal(client.sessionId, undefined);
      // Up to a message: the fork point goes in the adapter's _meta field.
      assert.deepEqual(
        await client.fork("source-session", { upToMessageId: "msg_01abc" }),
        { sessionId: "forked-at-1-msg_01abc" },
      );
    }
    await client.dispose();
  }
});

test("qualified profiles accept only pinned catalog identity", () => {
  const qualified = {
    version: 2,
    kind: "acp",
    id: "claude-code",
    revision: "0.119.0",
    cwd: "/home/user",
    executionPolicy: "full-access",
    credentialMode: "project-managed",
  };
  assert.deepEqual(parseAcpHarnessProfile(qualified), qualified);
  for (const changes of [
    { id: "unknown" },
    { revision: "latest" },
    { executable: "/tmp/claude" },
    { args: [] },
  ]) {
    assert.throws(() => parseAcpHarnessProfile({ ...qualified, ...changes }));
  }
});
test("negotiates, opens, streams in order, drains before completion, reuses session", async (t) => {
  const client = await start(t);
  assert.equal(client.capabilities.agentInfo.name, "cocalc-fixture");
  await client.open();
  const events = [];
  const collect = async (event) => {
    await new Promise((r) => setTimeout(r, 5));
    events.push(event);
  };
  assert.equal((await client.prompt("hi", collect)).stopReason, "end_turn");
  assert.deepEqual(
    events.map((e) => e.text),
    ["Hello ", "world 1"],
  );
  await client.prompt("hi again", collect);
  assert.equal(events.at(-1).text, "world 2");
  assert.equal(client.sessionId, "fixture-session");
});
test("cancellation returns confirmed stop reason without resubmission", async (t) => {
  const client = await start(t);
  await client.open();
  let observed;
  const ready = new Promise((r) => {
    observed = r;
  });
  const turn = client.prompt("hang", async () => observed());
  await ready;
  await assert.rejects(
    client.prompt("parallel", async () => {}),
    /idle/,
  );
  await client.cancel();
  assert.equal((await turn).stopReason, "cancelled");
});
test("full-access permission chooses only offered allow-once", async (t) => {
  const client = await start(t);
  await client.open();
  const events = [];
  await client.prompt("permission", async (e) => {
    events.push(e);
  });
  assert.equal(events[0].outcome, "allowed");
  assert.match(events[1].text, /"optionId":"allow"/);
});
for (const variant of ["deny-only", "persistent-only", "wrong-session"]) {
  test(`permission ${variant} is cancelled without breaking the next prompt`, async (t) => {
    const client = await start(t);
    await client.open();
    const events = [];
    const response = await client.prompt(`permission-${variant}`, async (e) => {
      events.push(e);
    });
    assert.equal(response.stopReason, "end_turn");
    assert.deepEqual(JSON.parse(events.at(-1).text), {
      outcome: { outcome: "cancelled" },
    });
    assert.ok(
      !events.some((e) => e.type === "permission" && e.outcome === "allowed"),
    );
    if (variant === "wrong-session") {
      assert.ok(!events.some((e) => e.type === "permission"));
    }
    const followup = [];
    await client.prompt("hello", async (e) => followup.push(e));
    assert.equal(followup.map((e) => e.text ?? "").join(""), "Hello world 1");
  });
}

for (const callback of [
  "terminal",
  "terminal-output",
  "terminal-release",
  "terminal-wait",
  "terminal-kill",
  "file-read",
  "file-write",
]) {
  test(`unadvertised ${callback} callback fails explicitly and leaves the session usable`, async (t) => {
    const client = await start(t);
    await client.open();
    const events = [];
    await client.prompt(`unsupported-${callback}`, async (e) => events.push(e));
    const error = JSON.parse(events.at(-1).text);
    assert.equal(error.code, -32601);
    const followup = [];
    await client.prompt("hello", async (e) => followup.push(e));
    assert.equal(followup.map((e) => e.text ?? "").join(""), "Hello world 1");
  });
}

test("resume does not append replayed history as a new answer", async (t) => {
  const client = await start(t);
  await client.open("fixture-session");
  const events = [];
  await client.prompt("hi", async (e) => {
    events.push(e);
  });
  assert.deepEqual(
    events.map((e) => e.text),
    ["Hello ", "world 1"],
  );
});
test("unsupported resume never silently creates a new session", async (t) => {
  const client = await start(t, ["--no-resume"]);
  await assert.rejects(client.open("old"), (e) => e.code === "unsupported");
  assert.equal(client.sessionId, undefined);
});
for (const [flag, code] of [
  ["--reject-resume", "rejected"],
  ["--missing-resume", "rejected"],
  ["--crash-resume", "unavailable"],
]) {
  test(`${flag} discards replay and closes the adapter without fallback`, async (t) => {
    const { agent, request, events, launches, stops } = adapter(t, [flag]);
    await assert.rejects(
      agent.evaluate({ ...request, session_id: "fixture-session" }),
      (error) => {
        assert.equal(error.code, code);
        assert.ok(!error.message.includes("private fixture resume detail"));
        assert.ok(!error.message.includes("Retry once"));
        if (flag === "--missing-resume") {
          assert.match(
            error.message,
            /Reconnecting will not recreate a missing session/,
          );
          assert.match(error.message, /session\/load, code -32002/);
        }
        return true;
      },
    );
    assert.equal(launches(), 1);
    assert.equal(stops(), 1);
    assert.ok(!events.some((event) => event.type === "summary"));
    assert.ok(!events.some((event) => event.event?.type === "message"));
    await assert.rejects(agent.evaluate(request), /not idle/);
    assert.equal(launches(), 1);
  });
}
// The same failures through session/resume (an agent that offers it): the
// errors name session/resume, and a missing session is still never recreated.
for (const [flag, code] of [
  ["--reject-resume", "rejected"],
  ["--missing-resume", "rejected"],
  ["--crash-resume", "unavailable"],
]) {
  test(`${flag} through session/resume closes the adapter without fallback`, async (t) => {
    const { agent, request, events, launches, stops } = adapter(t, [
      "--resume-cap",
      flag,
    ]);
    await assert.rejects(
      agent.evaluate({ ...request, session_id: "fixture-session" }),
      (error) => {
        assert.equal(error.code, code);
        assert.ok(!error.message.includes("private fixture resume detail"));
        assert.ok(!error.message.includes("session/load"));
        if (flag === "--missing-resume") {
          assert.match(
            error.message,
            /Reconnecting will not recreate a missing session/,
          );
          assert.match(error.message, /chat history has been kept/);
          assert.match(error.message, /session\/resume, code -32002/);
        }
        if (flag === "--reject-resume")
          assert.match(error.message, /session\/resume, code -32603/);
        return true;
      },
    );
    assert.equal(launches(), 1);
    assert.equal(stops(), 1);
    assert.ok(!events.some((event) => event.event?.type === "message"));
    await assert.rejects(agent.evaluate(request), /not idle/);
    assert.equal(launches(), 1);
  });
}
for (const prompt of [
  "crash",
  "malformed",
  "oversized",
  "truncated",
  "wrong-session",
]) {
  test(`${prompt} is outcome unknown, redacted, and never retried`, async (t) => {
    const client = await start(t);
    await client.open();
    await assert.rejects(
      client.prompt(prompt, async () => {}),
      (e) => e.code === "outcome_unknown" && !e.message.includes("secret"),
    );
    await assert.rejects(
      client.prompt("hi", async () => {}),
      (e) => e.code === "unavailable",
    );
  });
}
test("bounded harness heap exhaustion preserves partial output and prevents reuse", async (t) => {
  let observeExit;
  const exited = new Promise((resolve) => {
    observeExit = resolve;
  });
  const client = await start(
    t,
    [],
    undefined,
    ["--max-old-space-size=32", "--max-semi-space-size=1"],
    observeExit,
  );
  await client.open();
  const events = [];
  await assert.rejects(
    client.prompt("heap-exhaustion", async (event) => events.push(event)),
    (error) => {
      assert.equal(error.code, "outcome_unknown");
      assert.ok(!error.message.includes("FATAL ERROR"));
      return true;
    },
  );
  assert.deepEqual(
    events.filter((e) => e.type === "message").map((e) => e.text),
    ["working before heap exhaustion"],
  );
  assert.equal((await exited).signal, "SIGABRT");
  await assert.rejects(
    client.prompt("hi", async () => {}),
    { code: "unavailable" },
  );
});

test("provider rejection is distinct from ambiguous delivery and is redacted", async (t) => {
  const logger = require("@cocalc/backend/logger").default(
    "ai:acp:harness-diagnostics",
  );
  const records = [];
  t.mock.method(logger, "warn", (_label, record) =>
    records.push(JSON.parse(record)),
  );
  const client = await start(t);
  await client.open();
  await assert.rejects(
    client.prompt("reject", async () => {}),
    (e) => {
      assert.equal(e.code, "rejected");
      assert.match(e.message, /Authentication is required/);
      assert.match(e.message, /Open agent settings/);
      assert.match(e.message, /ACP session\/prompt, code -32000/);
      assert.ok(!e.message.includes("secret"));
      const id = e.message.match(/Diagnostic ID: ([0-9a-f-]{36})/)?.[1];
      assert.ok(id);
      assert.equal(records.length, 1);
      assert.equal(records[0].diagnostic_id, id);
      assert.equal(records[0].method, "session/prompt");
      assert.deepEqual(records[0].error.protocol_codes, [-32000]);
      assert.ok(!JSON.stringify(records).includes("secret"));
      return true;
    },
  );
});
for (const kind of ["server_error", "overloaded"])
  test(`a prompt that failed with ${kind} after a tool ran asks to check the activity first, not to sign in`, async (t) => {
    const client = await start(
      t,
      ["--claude-adapter", "--subscription-status"],
      undefined,
      [],
      undefined,
      undefined,
      {},
      true,
    );
    await client.open();
    const events = [];
    await assert.rejects(
      client.prompt(`reject-${kind}`, async (event) => events.push(event)),
      (error) => {
        assert.equal(error.code, "rejected");
        assert.match(error.message, /temporary problem/);
        // Not "send it again": that could repeat what the tool did.
        assert.match(
          error.message,
          /Check the agent activity to see what finished\. Wait a minute, then ask the agent to continue from there\./,
        );
        assert.match(error.message, /ACP session\/prompt, code -32603/);
        assert.doesNotMatch(
          error.message,
          /sign[- ]?in|reconnect|subscription|secret/i,
        );
        return true;
      },
    );
    assert.ok(JSON.stringify(events).includes("Send the report"));
  });
for (const [kind, signIn] of [
  ["revoked", true],
  // A gateway or firewall: reconnecting would not help.
  ["forbidden", false],
]) {
  test(`a prompt Claude refuses (${kind}) says whether to reconnect`, async (t) => {
    const client = await start(
      t,
      ["--claude-adapter", "--subscription-status"],
      undefined,
      [],
      undefined,
      undefined,
      {},
      true,
    );
    await client.open();
    await assert.rejects(
      client.prompt(`reject-${kind}`, async () => {}),
      (error) => {
        assert.equal(
          turnFailureOf(error)?.kind,
          signIn ? "sign-in" : undefined,
        );
        if (signIn) {
          assert.equal(typeof turnFailureOf(error).credential_id, "string");
          assert.match(error.message, /reconnect your Claude subscription/);
          assert.match(error.message, /Check the agent activity/);
        } else assert.doesNotMatch(error.message, /reconnect/i);
        assert.doesNotMatch(error.message, /secret/);
        return true;
      },
    );
  });
}
test("an agent process killed mid-turn is reported as killed, not as a generic rejection", async (t) => {
  const client = await start(t);
  await client.open();
  await assert.rejects(
    client.prompt("killed", async () => {}),
    (error) => {
      assert.equal(error.killed, true);
      assert.equal(error.code, "outcome_unknown");
      assert.match(error.message, /process was killed \(SIGKILL\)/);
      assert.match(error.message, /Diagnostic ID: [0-9a-f-]{36}/);
      assert.doesNotMatch(error.message, /could not process/);
      return true;
    },
  );
});
test("internal rejection correlates stderr and nested error hints only in operator logs", async (t) => {
  const logger = require("@cocalc/backend/logger").default(
    "ai:acp:harness-diagnostics",
  );
  const records = [];
  t.mock.method(logger, "warn", (_label, record) =>
    records.push(JSON.parse(record)),
  );
  const client = await start(t);
  await client.open();
  const events = [];
  await assert.rejects(
    client.prompt("diagnostic-reject", async (event) => events.push(event)),
    (error) => {
      const id = error.message.match(/Diagnostic ID: ([0-9a-f-]{36})/)?.[1];
      assert.ok(id);
      assert.equal(error.code, "rejected");
      assert.equal(records.length, 1);
      assert.equal(records[0].diagnostic_id, id);
      assert.deepEqual(records[0].error.protocol_codes, [-32603]);
      assert.deepEqual(records[0].error.http_statuses, [429]);
      assert.deepEqual(records[0].stderr.http_statuses, [503]);
      assert.deepEqual(records[0].stderr.signals, ["overloaded"]);
      assert.doesNotMatch(
        JSON.stringify({ error: error.message, events, records }),
        /private-|Bearer/,
      );
      assert.doesNotMatch(error.message, /503|429|overloaded/);
      return true;
    },
  );
  await assert.rejects(
    client.prompt("hi", async () => {}),
    { code: "unavailable" },
  );
});

test(
  "idle harness exit records once and closed prompts reuse its diagnostic ID",
  { timeout: 5000 },
  async (t) => {
    const logger = require("@cocalc/backend/logger").default(
      "ai:acp:harness-diagnostics",
    );
    const records = [];
    let recorded;
    const diagnostic = new Promise((resolve) => {
      recorded = resolve;
    });
    t.mock.method(logger, "warn", (_label, json) => {
      const record = JSON.parse(json);
      records.push(record);
      recorded(record);
    });
    const client = await start(t, ["--idle-exit"]);
    await client.open();
    const record = await diagnostic;
    assert.equal(record.method, "runtime/failure");
    assert.deepEqual(record.stderr.reported_exit_codes, [7]);
    assert.ok(
      record.error.signals.includes("process_exit") ||
        record.error.signals.includes("transport_closed"),
    );
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        client.prompt("hi", async () => {}),
        (error) => {
          assert.equal(error.code, "unavailable");
          assert.ok(error.message.includes(record.diagnostic_id));
          assert.doesNotMatch(error.message, /private-idle-detail/);
          return true;
        },
      );
    await client.dispose();
    assert.equal(records.length, 1);
    assert.doesNotMatch(JSON.stringify(records), /private-idle-detail/);
    for (const action of [
      () => client.configure({}),
      () => client.open(),
      () => client.fork("source-session"),
    ]) {
      await assert.rejects(action(), (error) => {
        assert.equal(error.code, "unavailable");
        assert.ok(error.message.includes(record.diagnostic_id));
        return true;
      });
    }
  },
);

test("normal disposal does not create a failure diagnostic", async (t) => {
  const logger = require("@cocalc/backend/logger").default(
    "ai:acp:harness-diagnostics",
  );
  const records = [];
  t.mock.method(logger, "warn", (...args) => records.push(args));
  const client = await start(t);
  await client.open();
  await client.dispose();
  assert.equal(records.length, 0);
});

test("session rejection identifies the failed operation without exposing process output", async (t) => {
  const client = await start(t, ["--reject-session"]);
  await assert.rejects(client.open(), (error) => {
    assert.equal(error.code, "rejected");
    assert.match(error.message, /load models and settings/);
    assert.match(error.message, /site administrator/);
    assert.match(error.message, /ACP session\/new, code -32603/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
});
test("invalid project directory has actionable guidance without exposing the returned path", async (t) => {
  const client = await start(t, ["--reject-cwd"]);
  await assert.rejects(client.open(), (error) => {
    assert.equal(error.code, "rejected");
    assert.match(error.message, /folder control/);
    assert.match(error.message, /existing project directory/);
    assert.match(error.message, /ACP session\/new, code -32602/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
});
test("an unavailable directory on session/resume gets the directory guidance", async (t) => {
  const client = await start(t, ["--resume-cap", "--reject-cwd"]);
  await assert.rejects(client.open("fixture-session"), (error) => {
    assert.equal(error.code, "rejected");
    assert.match(error.message, /existing project directory/);
    assert.match(error.message, /ACP session\/resume, code -32602/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
});
for (const [flag, guidance] of [
  ["--reject-cwd", /existing project directory/],
  ["--reject-auth", /reconnect your Claude subscription/],
  ["--reject-params", /site administrator to update the agent runtime/],
]) {
  test(`subscription startup ${flag} gives safe recovery instructions`, async (t) => {
    const client = await start(
      t,
      ["--claude-adapter", flag],
      undefined,
      [],
      undefined,
      undefined,
      {},
      true,
    );
    await assert.rejects(client.open(), (error) => {
      assert.equal(error.code, "rejected");
      assert.match(error.message, /Claude could not open a session/);
      assert.match(error.message, guidance);
      assert.match(error.message, /ACP session\/new, code -/);
      assert.ok(!error.message.includes("secret"));
      assert.ok(!error.message.includes("check its project configuration"));
      return true;
    });
    assert.equal(client.sessionId, undefined);
  });
}
test("failed output persistence does not report success", async (t) => {
  const client = await start(t);
  await client.open();
  await assert.rejects(
    client.prompt("hi", async () => {
      throw Error("db unavailable");
    }),
    (e) => e.code === "outcome_unknown",
  );
});
test(
  "disk-full persistence preserves saved output and prevents session reuse",
  { skip: process.platform !== "linux", timeout: 10000 },
  async (t) => {
    const {
      mkdtemp,
      open,
      readFile,
      rm,
      writeFile,
    } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const root = await mkdtemp(path.join(tmpdir(), "acp-persistence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Linux's full device produces a real ENOSPC without filling any disk.
    const full = await open("/dev/full", "w");
    t.after(() => full.close());
    const saved = path.join(root, "output");
    const client = await start(t);
    await client.open();
    let chunks = 0;
    let storageError;
    await assert.rejects(
      client.prompt("hi", async (event) => {
        if (event.type !== "message") return;
        if (++chunks === 1) {
          await writeFile(saved, event.text);
          return;
        }
        try {
          await full.write(event.text);
        } catch (error) {
          storageError = error;
          throw error;
        }
      }),
      (error) =>
        error.code === "outcome_unknown" &&
        !error.message.includes(root) &&
        !error.message.includes("/dev/full"),
    );
    assert.equal(storageError?.code, "ENOSPC");
    assert.equal(chunks, 2);
    assert.equal(await readFile(saved, "utf8"), "Hello ");
    await assert.rejects(
      client.prompt("hi", async () =>
        assert.fail("dead session emitted output"),
      ),
      { code: "unavailable" },
    );
  },
);
test("protocol mismatch fails closed", async (t) => {
  await assert.rejects(
    start(t, ["--wrong-version"]),
    (e) => e.code === "unsupported",
  );
});
test("startup has a timeout, not an unlimited wait", async (t) => {
  await assert.rejects(start(t, ["--hang"]), (e) => e.code === "unavailable");
});

test("a launch refused for a busy host says so, not that setup timed out", async (t) => {
  await assert.rejects(start(t, ["--busy-launch"]), (error) => {
    assert.equal(error.code, "unavailable");
    assert.match(
      error.message,
      /^The project's host was too busy to start the agent; try again in a moment\. \[Diagnostic ID: [0-9a-f-]{36}\]$/,
    );
    assert.doesNotMatch(error.message, /SECURITY_DENY|setup timed out/);
    return true;
  });
});

test(
  "quiet prompts and idle sessions outlast the setup timeout",
  { timeout: 15000 },
  async (t) => {
    const client = await start(t);
    await client.open();
    const sessionId = client.sessionId;
    const events = [];
    const started = performance.now();
    const result = await client.prompt("quiet", async (e) => events.push(e));
    assert.ok(performance.now() - started >= 3000);
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(
      events.map((e) => e.text),
      ["Quiet turn completed."],
    );
    // start() uses a 1500ms setup timeout, not a prompt or idle deadline.
    await new Promise((resolve) => setTimeout(resolve, 1700));
    events.length = 0;
    await client.prompt("hi", async (e) => events.push(e));
    assert.equal(client.sessionId, sessionId);
    assert.deepEqual(
      events.map((e) => e.text),
      ["Hello ", "world 1"],
    );
  },
);

test(
  "large stderr output is drained separately without poisoning reuse",
  { timeout: 10000 },
  async (t) => {
    const client = await start(t);
    await client.open();
    const events = [];
    const result = await client.prompt("stderr-flood", async (e) =>
      events.push(e),
    );
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(
      events.map((e) => e.text),
      ["Diagnostics drained."],
    );
    await client.prompt("hi", async (e) => events.push(e));
    assert.deepEqual(
      events.map((e) => e.text),
      ["Diagnostics drained.", "Hello ", "world 1"],
    );
  },
);

test("concurrent session opens cannot replace the native session", async (t) => {
  const client = await start(t);
  const opening = client.open();
  await assert.rejects(client.open(), /opening/);
  await opening;
});

test("ignored cancellation terminates runtime and reports uncertainty", async (t) => {
  const client = await start(t, ["--ignore-cancel"]);
  await client.open();
  let seen;
  const ready = new Promise((resolve) => {
    seen = resolve;
  });
  const turn = client.prompt("hang", async () => seen());
  const assertion = assert.rejects(turn, (e) => e.code === "outcome_unknown");
  await ready;
  await client.cancel();
  await assertion;
});

test("a stalled output consumer cannot buffer unlimited events", async (t) => {
  const client = await start(t);
  await client.open();
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  try {
    await assert.rejects(
      client.prompt("flood", () => blocked),
      (e) => e.code === "outcome_unknown",
    );
  } finally {
    release();
  }
});

test("canceling while a permission event is pending never grants permission", async (t) => {
  const client = await start(t);
  await client.open();
  let release, seen;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const ready = new Promise((resolve) => {
    seen = resolve;
  });
  const events = [];
  const turn = client.prompt("permission", async (event) => {
    if (event.type === "permission") {
      seen();
      await blocked;
    }
    events.push(event);
  });
  await ready;
  await client.cancel();
  release();
  await turn;
  assert.match(events.at(-1).text, /cancelled/);
});

test("each Claude Code turn holds the CoCalc connector credential only while it runs", async (t) => {
  const calls = [];
  const connector = {
    begin: async (chat) => calls.push(["begin", chat.thread_id]),
    end: async () => calls.push(["end"]),
  };
  const { agent, request, events } = adapter(
    t,
    ["--claude-adapter", "--delayed-status"],
    undefined,
    false,
    undefined,
    true,
    connector,
  );
  await agent.evaluate(request);
  assert.deepEqual(calls, [["begin", "conversation-a"], ["end"]]);
  assert.equal(events.at(-1).type, "summary");
  await agent.evaluate({ ...request, session_id: "fixture-session" });
  assert.deepEqual(calls.slice(2), [["begin", "conversation-a"], ["end"]]);
});

test("a Claude connector credential that cannot be issued fails the turn and is still revoked", async (t) => {
  let ended = 0;
  const connector = {
    begin: async () => {
      throw Error("connector unavailable");
    },
    end: async () => {
      ended++;
    },
  };
  const { agent, request } = adapter(
    t,
    ["--claude-adapter"],
    undefined,
    false,
    undefined,
    true,
    connector,
  );
  await assert.rejects(() => agent.evaluate(request), /connector unavailable/);
  assert.equal(ended, 1);
});

test("an arbitrary ACP harness never begins a CoCalc connector turn", async (t) => {
  const calls = [];
  const connector = {
    begin: async () => calls.push("begin"),
    end: async () => calls.push("end"),
  };
  const { agent, request } = adapter(
    t,
    [],
    undefined,
    false,
    undefined,
    false,
    connector,
  );
  await agent.evaluate(request);
  assert.deepEqual(calls, []);
});

test("a token-authenticated subscription agent is admitted without a reported plan", async (t) => {
  const client = await start(
    t,
    ["--claude-adapter", "--none-status"],
    undefined,
    [],
    undefined,
    undefined,
    { subscriptionAuth: "oauth-token" },
    true,
  );
  await client.open();
  const events = [];
  await client.prompt("hello", async (event) => events.push(event));
  assert.ok(events.some((event) => event.type === "message"));
});

test("a token-authenticated subscription agent still refuses API-key billing", async (t) => {
  const client = await start(
    t,
    ["--claude-adapter", "--api-key-status"],
    undefined,
    [],
    undefined,
    undefined,
    { subscriptionAuth: "oauth-token" },
    true,
  );
  await client.open();
  await assert.rejects(
    client.prompt("hello", async () => {}),
    /different billing method/,
  );
});

test("session/load has its own budget: default, configured and never below the request timeout", () => {
  assert.equal(DEFAULT_SESSION_LOAD_TIMEOUT_MS, 180_000);
  assert.equal(resolveSessionLoadTimeoutMs(30_000, {}), 180_000);
  assert.equal(
    resolveSessionLoadTimeoutMs(30_000, {
      COCALC_ACP_SESSION_LOAD_TIMEOUT_MS: "600000",
    }),
    600_000,
  );
  for (const bad of ["", "abc", "0", "-5"]) {
    assert.equal(
      resolveSessionLoadTimeoutMs(30_000, {
        COCALC_ACP_SESSION_LOAD_TIMEOUT_MS: bad,
      }),
      180_000,
      bad,
    );
  }
  // Above the largest timer delay Node would fire at once: capped instead.
  for (const huge of ["2147483648", "9999999999", "1e12"]) {
    assert.equal(
      resolveSessionLoadTimeoutMs(30_000, {
        COCALC_ACP_SESSION_LOAD_TIMEOUT_MS: huge,
      }),
      2_147_483_647,
      huge,
    );
  }
  // A configured value below the general request timeout never shortens it.
  assert.equal(
    resolveSessionLoadTimeoutMs(30_000, {
      COCALC_ACP_SESSION_LOAD_TIMEOUT_MS: "1000",
    }),
    30_000,
  );
});

async function startDelayedLoad(t, timeoutMs, loadDelayMs, extra = []) {
  const child = spawn(
    process.execPath,
    [...profile.args, `--load-delay-ms=${loadDelayMs}`, ...extra],
    { env: {}, stdio: "pipe" },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  const client = await AcpHarnessClient.start(
    { projectId: "project-a", accountId: "account-a", profile },
    async () => ({
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      closed,
      stop: async () => {
        child.kill("SIGKILL");
        await closed;
      },
    }),
    timeoutMs,
  );
  t.after(() => client.dispose());
  return client;
}

test("resuming a session whose replay outlasts the request timeout still succeeds", async (t) => {
  // The general bound is 300 ms; replaying the saved history takes 1.2 s.
  const client = await startDelayedLoad(t, 300, 1200);
  await client.open("fixture-session");
  await client.dispose();
});

test("session/load still times out at its own configured budget", async (t) => {
  const previous = process.env.COCALC_ACP_SESSION_LOAD_TIMEOUT_MS;
  process.env.COCALC_ACP_SESSION_LOAD_TIMEOUT_MS = "500";
  t.after(() => {
    if (previous === undefined)
      delete process.env.COCALC_ACP_SESSION_LOAD_TIMEOUT_MS;
    else process.env.COCALC_ACP_SESSION_LOAD_TIMEOUT_MS = previous;
  });
  // Request timeout 300 ms, load budget 500 ms, replay 3 s: the load must fail.
  const client = await startDelayedLoad(t, 300, 3000);
  await assert.rejects(client.open("fixture-session"));
  await client.dispose();
});

test("only session/load gets the longer budget: a slow session/new still fails at the request timeout", async (t) => {
  // Request timeout 300 ms; session/new answers after 1.2 s (no replay involved).
  const client = await startDelayedLoad(t, 300, 0, ["--new-delay-ms=1200"]);
  await assert.rejects(client.open());
  await client.dispose();
});

test("an agent that offers session/resume is resumed without the history replay", async (t) => {
  // session/load would take 5 s (a long replay); session/resume answers at once.
  const client = await startDelayedLoad(t, 300, 5000, ["--resume-cap"]);
  const started = Date.now();
  await client.open("fixture-session");
  assert.ok(
    Date.now() - started < 1000,
    `resume took ${Date.now() - started} ms`,
  );
  await client.dispose();
});

test("a slow session/resume gets the session/load budget, not the request timeout", async (t) => {
  // Request timeout 300 ms; session/resume answers after 1.2 s (slow storage).
  const client = await startDelayedLoad(t, 300, 0, [
    "--resume-cap",
    "--resume-delay-ms=1200",
  ]);
  await client.open("fixture-session");
  await client.dispose();
});

test("without session/resume the client still falls back to session/load", async (t) => {
  // No --resume-cap: the 1.2 s load is used (within its own budget).
  const client = await startDelayedLoad(t, 300, 1200);
  const started = Date.now();
  await client.open("fixture-session");
  assert.ok(
    Date.now() - started >= 1000,
    "expected the slow session/load path",
  );
  await client.dispose();
});

test("a Claude turn reports what it used, by model, with its subscription", async (t) => {
  const recorded = [];
  setAgentTurnUsageRecorder((account_id, usage) => {
    recorded.push({ account_id, usage });
  });
  t.after(() => setAgentTurnUsageRecorder());
  const { agent, request } = adapter(
    t,
    ["--claude-adapter", "--subscription-status"],
    undefined,
    false,
    undefined,
    true,
  );
  await agent.evaluate({
    ...request,
    prompt: "report-usage",
    harness_pool: {},
  });
  assert.equal(recorded.length, 1);
  const [{ account_id, usage }] = recorded;
  assert.equal(account_id, "account-a");
  assert.equal(usage.provider, "claude");
  assert.equal(usage.payment, "account-subscription");
  assert.equal(usage.credential_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(usage.pool, true);
  assert.equal(usage.path, "a.chat");
  assert.equal(usage.thread_id, "conversation-a");
  assert.equal(usage.outcome, "completed");
  assert.ok(usage.ended_at >= usage.started_at);
  // One identity per turn, so a resent report is stored once.
  assert.match(usage.turn_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(usage.models, [
    {
      model: "claude-opus-5-5",
      input_tokens: 10,
      cached_input_tokens: 1000,
      cache_write_tokens: 200,
      output_tokens: 50,
      reasoning_output_tokens: 0,
    },
    {
      model: "claude-haiku-5-5",
      input_tokens: 5,
      cached_input_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
    },
  ]);
});

test("project-configured ACP agents report no usage", async (t) => {
  const recorded = [];
  setAgentTurnUsageRecorder((account_id, usage) => {
    recorded.push(usage);
  });
  t.after(() => setAgentTurnUsageRecorder());
  const { agent, request } = adapter(t);
  await agent.evaluate({ ...request, prompt: "report-usage" });
  assert.deepEqual(recorded, []);
});
