// Deterministic stdio harness: no model, credentials or network calls.
const readline = require("node:readline");
// The project pool launcher refusing because the host's cgroup lock stayed
// busy: the storage helper's line on stderr, and no agent at all.
if (process.argv.includes("--busy-launch")) {
  process.stderr.write(
    "SECURITY_DENY code=project-cgroup-lock-timeout detail=10\n",
  );
  process.exit(2);
}
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const result = (id, value) => send({ id, result: value });
let pendingPrompt;
let permissionPrompt;
let questionPrompt;
let counter = 0;
let selectedModel = "fast";
let selectedThinking = "low";
let selectedMode = "code";
let selectedSpeed = "on";
const recommended = (value) => ({
  _meta: { jetbrains: { air: { version: 1, recommendedValue: value } } },
});
const controls = () =>
  process.argv.includes("--config-options")
    ? {
        configOptions: [
          ...(process.argv.includes("--fast-config") && selectedModel === "deep"
            ? [
                {
                  id: "fast",
                  name: "Speed",
                  type: "select",
                  currentValue: selectedSpeed,
                  options: [
                    { value: "on", name: "Fast" },
                    { value: "off", name: "Standard" },
                  ],
                },
              ]
            : []),
          ...(process.argv.includes("--recommended-values")
            ? [
                {
                  id: "effort",
                  name: "Effort",
                  type: "select",
                  currentValue: selectedThinking,
                  ...recommended(selectedModel === "deep" ? "high" : "low"),
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
                },
              ]
            : []),
          ...(process.argv.includes("--dependent-config")
            ? [
                {
                  id: "thinking",
                  name: "Thinking",
                  type: "select",
                  currentValue: selectedThinking,
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
                },
              ]
            : []),
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: selectedModel,
            ...(process.argv.includes("--recommended-values")
              ? recommended("fast")
              : {}),
            options: [
              {
                group: "fixture",
                name: "Fixture",
                options: [
                  { value: "fast", name: "Fast" },
                  { value: "deep", name: "Deep" },
                  ...(process.argv.includes("--opus")
                    ? [{ value: "opus", name: "Opus 5.5" }]
                    : []),
                ],
              },
            ],
          },
        ],
      }
    : process.argv.includes("--modes")
      ? {
          modes: {
            currentModeId: selectedMode,
            availableModes: [
              { id: "code", name: "Code" },
              { id: "plan", name: "Plan" },
            ],
          },
        }
      : {};
const update = (text, sessionId = "fixture-session") =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        // --message-ids: tag chunks with an ACP message id, as
        // Claude Code's adapter does (its API message id).
        ...(process.argv.includes("--message-ids")
          ? { messageId: `msg_fixture_${counter}` }
          : {}),
      },
    },
  });
const lineReader = readline.createInterface({ input: process.stdin });
// --load-delay-ms=N: answer session/load only after N ms, like an agent that
// replays a long saved history before it can respond.
const loadDelayMs = Number(
  (
    process.argv.find((arg) => arg.startsWith("--load-delay-ms=")) ?? "=0"
  ).split("=")[1],
);
// --new-delay-ms=N: the same for session/new (a slow agent that is not replaying).
const newDelayMs = Number(
  (process.argv.find((arg) => arg.startsWith("--new-delay-ms=")) ?? "=0").split(
    "=",
  )[1],
);
// --resume-delay-ms=N: the same for session/resume (reading the saved session
// on slow storage, without a replay).
const resumeDelayMs = Number(
  (
    process.argv.find((arg) => arg.startsWith("--resume-delay-ms=")) ?? "=0"
  ).split("=")[1],
);
lineReader.on("line", (line) => {
  const message = JSON.parse(line);
  const delayMs =
    message.method === "session/load"
      ? loadDelayMs
      : message.method === "session/new"
        ? newDelayMs
        : message.method === "session/resume"
          ? resumeDelayMs
          : 0;
  if (delayMs > 0 && !message.delayedLoad) {
    setTimeout(
      () =>
        lineReader.emit(
          "line",
          JSON.stringify({ ...message, delayedLoad: true }),
        ),
      delayMs,
    );
    return;
  }
  if (message.id === "question") {
    if (questionPrompt == null) return;
    update(JSON.stringify(message.result ?? { rejected: true }));
    result(questionPrompt, { stopReason: "end_turn" });
    questionPrompt = undefined;
    pendingPrompt = undefined;
    return;
  }
  if (message.id === "permission") {
    update(JSON.stringify(message.error ?? message.result));
    result(permissionPrompt, { stopReason: "end_turn" });
    return;
  }
  switch (message.method) {
    case "initialize":
      if (process.argv.includes("--hang")) return;
      if (process.argv.includes("--recommended-values")) {
        require("node:assert/strict").deepEqual(
          message.params.clientCapabilities._meta,
          {
            jetbrains: {
              air: { version: 1, capabilities: ["recommendedValue"] },
            },
          },
        );
      }
      return result(message.id, {
        protocolVersion: process.argv.includes("--wrong-version") ? 999 : 1,
        agentInfo: {
          name: process.argv.includes("--claude-adapter")
            ? "@agentclientprotocol/claude-agent-acp"
            : "cocalc-fixture",
          version: process.argv.includes("--claude-adapter") ? "0.119.0" : "1",
        },
        agentCapabilities: {
          loadSession: !process.argv.includes("--no-resume"),
          ...(process.argv.includes("--fork") ||
          process.argv.includes("--resume-cap")
            ? {
                sessionCapabilities: {
                  ...(process.argv.includes("--fork") ? { fork: {} } : {}),
                  // --resume-cap: offers session/resume (no history replay).
                  ...(process.argv.includes("--resume-cap")
                    ? { resume: {} }
                    : {}),
                },
              }
            : {}),
        },
        ...(process.argv.includes("--steering")
          ? { _meta: { steering: { supported: true } } }
          : {}),
        authMethods: [],
      });
    case "session/fork":
      if (process.argv.includes("--fork-hang")) return;
      if (process.argv.includes("--fork-reject"))
        return send({
          id: message.id,
          error: { code: -32602, message: "no source transcript" },
        });
      require("node:assert/strict").equal(message.params.cwd, "/tmp");
      {
        // A fork point, as Claude Code's adapter takes it.
        const upTo = message.params._meta?.jetbrains?.air?.fork;
        return result(message.id, {
          sessionId: process.argv.includes("--fork-same-id")
            ? message.params.sessionId
            : upTo
              ? `forked-at-${upTo.version}-${upTo.messageId}`
              : "forked-fixture-session",
        });
      }
    case "session/new":
    case "session/load":
    case "session/resume":
      if (
        process.argv.includes("--reject-auth") ||
        process.argv.includes("--reject-params")
      )
        return send({
          id: message.id,
          error: {
            code: process.argv.includes("--reject-auth") ? -32000 : -32602,
            message: "private startup secret",
            data: { private: "secret" },
          },
        });
      if (process.argv.includes("--reject-cwd"))
        return send({
          id: message.id,
          error: {
            code: -32602,
            message: "private cwd diagnostic secret",
            data: { cwd: "/private-secret-path" },
          },
        });
      if (process.argv.includes("--reject-session"))
        return send({
          id: message.id,
          error: { code: -32603, message: "private startup secret" },
        });
      if (process.argv.includes("--claude-adapter")) {
        const options = message.params._meta?.claudeCode?.options;
        // A Claude session runs in the project: a normal session there,
        // without tools or settings overrides from CoCalc (--in-project: in
        // the in-project tests' working directory).
        if (
          (process.argv.includes("--in-project") &&
            message.params.cwd !== "/home/user/work") ||
          message.params.mcpServers.length !== 0 ||
          options?.tools !== undefined ||
          options?.settingSources !== undefined ||
          // no parent managed-settings tier from the client
          options?.managedSettings !== undefined ||
          options?.settings?.env?.CLAUDE_CODE_USE_FOUNDRY !== "0" ||
          !message.params._meta?.systemPrompt?.append?.startsWith(
            "[CoCalc session guidance]",
          )
        )
          return send({
            id: message.id,
            error: { code: -32602, message: "in-project policy missing" },
          });
        // The relay route pinned at the flag-settings tier, on session/new
        // and session/load alike; never the token itself.
        const pin = process.argv
          .find((arg) => arg.startsWith("--expect-pin="))
          ?.slice("--expect-pin=".length);
        const env = options?.settings?.env ?? {};
        if (
          pin &&
          (env.ANTHROPIC_BASE_URL !== pin ||
            options.settings.apiKeyHelper !== "" ||
            !`${env.NO_PROXY}`.includes("host.containers.internal") ||
            !`${env.no_proxy}`.includes("host.containers.internal") ||
            env.HTTPS_PROXY !== "" ||
            env.https_proxy !== "" ||
            env.HTTP_PROXY !== "" ||
            env.http_proxy !== "" ||
            env.ALL_PROXY !== "" ||
            env.all_proxy !== "" ||
            env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== "1" ||
            env.CLAUDE_CODE_ENABLE_TELEMETRY !== "0" ||
            JSON.stringify(message).includes("CLAUDE_CODE_OAUTH_TOKEN"))
        )
          return send({
            id: message.id,
            error: { code: -32602, message: "relay route not pinned" },
          });
        if (process.argv.includes("--delayed-status"))
          setTimeout(
            () =>
              send({
                method: "_auth/status_update",
                params: {
                  authStatus: { kind: "account", account: { plan: "pro" } },
                },
              }),
            100,
          );
        for (const [flag, authStatus] of [
          ["--none-status", { kind: "none" }],
          ["--unknown-plan", { kind: "account", account: { plan: "team" } }],
          ["--missing-plan", { kind: "account" }],
        ])
          if (process.argv.includes(flag))
            send({ method: "_auth/status_update", params: { authStatus } });
        if (process.argv.includes("--subscription-status"))
          send({
            method: "_auth/status_update",
            params: {
              authStatus: {
                kind: "account",
                label: "Claude Max",
                account: { plan: "max" },
              },
            },
          });
        if (process.argv.includes("--api-key-status"))
          send({
            method: "_auth/status_update",
            params: { authStatus: { kind: "api_key", label: "API key" } },
          });
      }
      if (process.argv.includes("--idle-exit"))
        setTimeout(() => {
          process.stderr.write(
            "private-idle-detail: process exited with code 7\n",
            () => process.exit(7),
          );
        }, 100);
      if (message.method === "session/new")
        return result(message.id, {
          sessionId: "fixture-session",
          ...controls(),
        });
      // session/load replays the saved history first; session/resume does not.
      if (message.method === "session/load") update("old replayed answer");
      if (process.argv.includes("--crash-resume")) return process.exit(2);
      if (
        process.argv.includes("--reject-resume") ||
        process.argv.includes("--missing-resume")
      )
        return send({
          id: message.id,
          error: {
            code: process.argv.includes("--missing-resume") ? -32002 : -32603,
            message: "private fixture resume detail",
          },
        });
      return result(message.id, controls());
    case "session/set_config_option":
      if (
        process.argv.includes("--fast-config") &&
        message.params.configId === "fast"
      ) {
        selectedSpeed = message.params.value;
        return result(message.id, controls());
      }
      if (
        process.argv.includes("--recommended-values") &&
        message.params.configId === "effort"
      ) {
        selectedThinking = message.params.value;
        return result(message.id, controls());
      }
      if (process.argv.includes("--ignore-config"))
        return result(message.id, controls());
      if (
        process.argv.includes("--dependent-config") &&
        message.params.configId === "thinking"
      ) {
        selectedThinking = message.params.value;
        return result(message.id, controls());
      }
      if (
        message.params.configId !== "model" ||
        !["fast", "deep", "opus"].includes(message.params.value)
      )
        return result(message.id, {});
      selectedModel = message.params.value;
      if (process.argv.includes("--dependent-config")) selectedThinking = "low";
      return result(message.id, controls());
    case "session/set_mode":
      selectedMode = message.params.modeId;
      return result(message.id, {});
    case "session/prompt": {
      const rawText = message.params.prompt[0].text;
      const contextEnd = "[/CoCalc turn context]\n\n";
      const contextualText =
        /^(\[CoCalc session guidance\][^]*?\n)?\[CoCalc turn context\]\n/.test(
          rawText,
        )
          ? rawText.slice(rawText.indexOf(contextEnd) + contextEnd.length)
          : rawText;
      const text = contextualText.replace(
        /^System note: this message was queued for [^\n]+ while another turn was active, and is being sent automatically now\.\n\n/,
        "",
      );
      if (text.startsWith("text-sequence:")) {
        for (const update of JSON.parse(text.slice("text-sequence:".length))) {
          send({
            method: "session/update",
            params: { sessionId: "fixture-session", update },
          });
        }
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "report-usage") {
        // claude-agent-acp's prompt response: tokens by model for the turn.
        return result(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 15, outputTokens: 51, totalTokens: 1266 },
          _meta: {
            quota: {
              model_usage: [
                {
                  model: "claude-opus-5-5",
                  token_count: {
                    inputTokens: 10,
                    cachedInputTokens: 1000,
                    cachedWriteTokens: 200,
                    outputTokens: 50,
                  },
                },
                {
                  model: "claude-haiku-5-5",
                  token_count: { inputTokens: 5, outputTokens: 1 },
                },
              ],
            },
          },
        });
      }
      if (text === "retries") {
        // Claude Code sends a failed model request again by itself.
        const sdk = (sdkMessage, sessionId = "fixture-session") =>
          send({
            method: "_claude/sdkMessage",
            params: { sessionId, message: sdkMessage },
          });
        const retry = {
          type: "system",
          subtype: "api_retry",
          attempt: 2,
          max_retries: 10,
          retry_delay_ms: 8000.4,
          error_status: 529,
          error: "overloaded",
          private: "private detail",
        };
        sdk(retry);
        sdk({ ...retry, attempt: 3, error_status: null, error: "secret text" });
        sdk({ ...retry, subtype: "other" });
        sdk({ ...retry, attempt: "4" });
        sdk(null);
        sdk({ ...retry, attempt: 5 }, "another-session");
        update("Answered.");
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "limit-rejected" || text === "limit-warning") {
        // Claude reports the credential's limits with the turn, then fails
        // the prompt with a generic internal error (as for a weekly limit).
        send({
          method: "session/update",
          params: {
            sessionId: "fixture-session",
            update: {
              sessionUpdate: "usage_update",
              used: 1,
              size: 100,
              _meta: {
                "_claude/rateLimit": {
                  status:
                    text === "limit-rejected" ? "rejected" : "allowed_warning",
                  resetsAt: Math.floor(Date.now() / 1000) + 3600,
                  rateLimitType: "seven_day",
                },
              },
            },
          },
        });
        return send({
          id: message.id,
          error: { code: -32603, message: "Internal error" },
        });
      }
      if (text === "images") {
        update(
          JSON.stringify(
            message.params.prompt.slice(1).map(({ type, mimeType, data }) => ({
              type,
              mimeType,
              bytes: Buffer.from(data ?? "", "base64").length,
            })),
          ),
        );
        return result(message.id, { stopReason: "end_turn" });
      }
      if (process.argv.includes("--echo-prompt")) {
        // The whole prompt, as sent.
        update(rawText);
        return result(message.id, { stopReason: "end_turn" });
      }
      if (process.argv.includes("--echo-prompt-start")) {
        // What the prompt starts with, as sent (before any stripping).
        update(rawText.split("\n")[0]);
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "turn-context") {
        const contextLine = rawText
          .split("\n")
          .find((line) =>
            line.startsWith('Publication context: {"project_id":'),
          )
          ?.slice("Publication context: ".length);
        update(contextLine ?? "No publication context");
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "heap-exhaustion") {
        const { getHeapStatistics } = require("node:v8");
        if (getHeapStatistics().heap_size_limit > 96 * 1024 * 1024) {
          return send({
            id: message.id,
            error: {
              code: -32603,
              message: "Set a small Node heap limit first",
            },
          });
        }
        update("working before heap exhaustion");
        // Yield so the protocol output reaches the client before V8 aborts.
        return setTimeout(() => {
          const allocations = [];
          for (let i = 0; i < 128; i++)
            allocations.push(new Array(256 * 1024).fill(i));
          process.exit(3);
        }, 50);
      }
      if (
        [
          "question",
          "question-wrong-session",
          "question-optional",
          "question-pattern",
          "question-boolean",
        ].includes(text)
      ) {
        questionPrompt = message.id;
        pendingPrompt = message.id;
        return send({
          id: "question",
          method: "elicitation/create",
          params: {
            mode: "form",
            sessionId:
              text === "question-wrong-session" ? "wrong" : "fixture-session",
            message: "Choose the target.",
            requestedSchema: {
              type: "object",
              required: text === "question-optional" ? [] : ["target"],
              properties: {
                target: {
                  type: text === "question-boolean" ? "boolean" : "string",
                  title: "Target",
                  ...(text === "question-boolean"
                    ? {}
                    : { enum: ["local", "staging"] }),
                  ...(text === "question-pattern"
                    ? { pattern: "^local$" }
                    : {}),
                },
              },
            },
          },
        });
      }
      if (text === "question-ask") {
        // Claude Code's AskUserQuestion, as claude-agent-acp asks it.
        questionPrompt = message.id;
        pendingPrompt = message.id;
        return send({
          id: "question",
          method: "elicitation/create",
          params: {
            mode: "form",
            sessionId: "fixture-session",
            message: "Which target?",
            requestedSchema: {
              type: "object",
              properties: {
                question_0: {
                  type: "string",
                  title: "Target",
                  oneOf: [
                    { const: "local", title: "local" },
                    { const: "staging", title: "staging" },
                  ],
                },
                question_0_custom: { type: "string", title: "Other" },
              },
            },
          },
        });
      }
      if (text === "tools") {
        for (const tool of [
          {
            sessionUpdate: "tool_call",
            toolCallId: "inspect",
            title: "Inspect fixture",
            status: "in_progress",
            kind: "read",
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "inspect",
            status: "completed",
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Fixture tool output verified.",
                },
              },
            ],
          },
        ])
          send({
            method: "session/update",
            params: { sessionId: "fixture-session", update: tool },
          });
        update("Tool activity completed.");
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "subagent-crash") {
        // An Agent call starts, then the adapter dies mid-turn.
        send({
          method: "session/update",
          params: {
            sessionId: "fixture-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "agent-crash",
              title: "Task",
              kind: "think",
              status: "pending",
              _meta: { claudeCode: { toolName: "Agent" } },
            },
          },
        });
        return setTimeout(() => process.exit(2), 50);
      }
      if (text === "subagents") {
        // The shape claude-agent-acp 0.93 sends for an Agent (subagent) tool
        // call, recorded on staging2: the launch, its description, a child
        // tool call stamped with parentToolUseId, and the completion.
        const agentMeta = {
          claudeCode: { toolName: "Agent" },
          jetbrains: { air: { version: 1, subagent: true } },
        };
        const child = {
          claudeCode: { toolName: "Bash", parentToolUseId: "agent-1" },
        };
        for (const item of [
          {
            sessionUpdate: "tool_call",
            toolCallId: "agent-1",
            title: "Task",
            kind: "think",
            status: "pending",
            content: [],
            _meta: agentMeta,
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "agent-1",
            title: "Count .conf files under /etc",
            _meta: {},
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "agent-1",
            rawInput: {
              description: "Count .conf files under /etc",
              subagent_type: "general-purpose",
              prompt: "Read-only task.",
            },
            _meta: {},
          },
          {
            sessionUpdate: "tool_call",
            toolCallId: "child-1",
            title: "find /etc -name '*.conf' | wc -l",
            kind: "execute",
            status: "pending",
            _meta: child,
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "subagent narration" },
            _meta: child,
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "child-1",
            status: "completed",
            _meta: {},
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "agent-1",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: "There are 43." },
              },
            ],
            _meta: {},
          },
        ])
          send({
            method: "session/update",
            params: { sessionId: "fixture-session", update: item },
          });
        update("Both subagents finished.");
        return result(message.id, { stopReason: "end_turn" });
      }
      if (text === "settings") {
        update(`${selectedModel}/${selectedMode}`);
        return result(message.id, { stopReason: "end_turn" });
      }
      const stopped =
        /^stop:(max_tokens|max_turn_requests|refusal)(:partial)?$/.exec(text);
      if (stopped) {
        if (stopped[2]) update("Partial output before stopping.");
        return result(message.id, { stopReason: stopped[1] });
      }
      if (text === "quiet" || text === "quiet-long") {
        pendingPrompt = message.id;
        setTimeout(
          () => {
            if (pendingPrompt !== message.id) return;
            pendingPrompt = undefined;
            update("Quiet turn completed.");
            result(message.id, { stopReason: "end_turn" });
          },
          text === "quiet-long" ? 35000 : 3200,
        );
        return;
      }
      if (text === "stderr-flood") {
        const diagnostic = "private diagnostic ".padEnd(65536, "x");
        let remaining = 128;
        const write = () => {
          if (remaining-- > 0) return process.stderr.write(diagnostic, write);
          update("Diagnostics drained.");
          result(message.id, { stopReason: "end_turn" });
        };
        write();
        return;
      }
      if (text === "flood") {
        for (let i = 0; i < 100; i++) update("x".repeat(65536));
        return;
      }
      if (text === "crash") return process.exit(2);
      if (text === "malformed")
        return process.stdout.write("secret-not-json\n");
      if (text === "oversized")
        return process.stdout.write("x".repeat(1024 * 1024 + 10));
      if (text === "truncated") {
        process.stdout.write('{"jsonrpc":');
        return process.exit(0);
      }
      if (text === "reject")
        return send({
          id: message.id,
          error: { code: -32000, message: "secret rejection details" },
        });
      // As the Claude adapter reports a 5xx that outlasted its own retries.
      if (text === "reject-server_error" || text === "reject-overloaded") {
        // The turn had already run a tool: only its last request failed.
        send({
          method: "session/update",
          params: {
            sessionId: "fixture-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "before-reject",
              title: "Send the report",
              kind: "execute",
              status: "completed",
            },
          },
        });
        return send({
          id: message.id,
          error: {
            code: -32603,
            message: "Internal error: API Error: 503 secret detail",
            data: { errorKind: text.slice("reject-".length) },
          },
        });
      }
      // As the Claude adapter reports a sign-in Claude refused.
      if (text === "reject-revoked" || text === "reject-forbidden")
        return send({
          id: message.id,
          error: {
            code: -32603,
            message:
              text === "reject-revoked"
                ? "Internal error: Failed to authenticate: OAuth token revoked. secret detail"
                : "Internal error: Failed to authenticate. API Error: 403 secret detail",
            data: { errorKind: "authentication_failed" },
          },
        });
      if (text === "killed") {
        // As the Claude adapter reports its child being OOM-killed.
        process.stderr.write(
          "Claude Code process terminated by signal SIGKILL\n",
        );
        return setTimeout(
          () =>
            send({
              id: message.id,
              error: { code: -32603, message: "Internal error" },
            }),
          50,
        );
      }
      if (text === "diagnostic-reject") {
        process.stderr.write(
          "Authorization: Bearer private-stderr; HTTP 503 overloaded\n",
        );
        return setTimeout(
          () =>
            send({
              id: message.id,
              error: {
                code: -32603,
                message: "private-message",
                data: {
                  error: { status: 429, message: "rate limit private-data" },
                },
              },
            }),
          50,
        );
      }
      if (text === "wrong-session") {
        update("wrong", "another-session");
        return;
      }
      if (text === "sigterm" || text === "cancels-itself") {
        // claude-agent-acp ended by SIGTERM in the middle of a tool call: it
        // cancels its turn, cleans up and exits with 0. Or it cancels a turn
        // for another reason, and goes on.
        update("working");
        process.once("SIGTERM", () => {
          result(message.id, { stopReason: "cancelled" });
          setTimeout(() => process.exit(0), 100);
        });
        if (text === "sigterm") return process.kill(process.pid, "SIGTERM");
        return result(message.id, { stopReason: "cancelled" });
      }
      if (text === "hang") {
        pendingPrompt = message.id;
        update("working");
        return;
      }
      const unsupportedCallbacks = {
        "unsupported-terminal": ["terminal/create", { command: "echo" }],
        "unsupported-terminal-output": [
          "terminal/output",
          { terminalId: "missing" },
        ],
        "unsupported-terminal-release": [
          "terminal/release",
          { terminalId: "missing" },
        ],
        "unsupported-terminal-wait": [
          "terminal/wait_for_exit",
          { terminalId: "missing" },
        ],
        "unsupported-terminal-kill": [
          "terminal/kill",
          { terminalId: "missing" },
        ],
        "unsupported-file-read": [
          "fs/read_text_file",
          { path: "/not-a-real-file" },
        ],
        "unsupported-file-write": [
          "fs/write_text_file",
          { path: "/not-a-real-file", content: "test" },
        ],
      };
      if (unsupportedCallbacks[text]) {
        permissionPrompt = message.id;
        const [method, params] = unsupportedCallbacks[text];
        return send({
          id: "permission",
          method,
          params: { sessionId: "fixture-session", ...params },
        });
      }
      if (text.startsWith("permission")) {
        permissionPrompt = message.id;
        return send({
          id: "permission",
          method: "session/request_permission",
          params: {
            sessionId:
              text === "permission-wrong-session"
                ? "other-session"
                : "fixture-session",
            toolCall: {
              toolCallId: "write-1",
              title: "Edit project file",
              status: "pending",
            },
            options:
              text === "permission-deny-only"
                ? [{ optionId: "deny", kind: "reject_once", name: "Deny" }]
                : text === "permission-persistent-only"
                  ? [
                      {
                        optionId: "always",
                        kind: "allow_always",
                        name: "Always",
                      },
                    ]
                  : [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
          },
        });
      }
      process.stderr.write("diagnostic secret must never become an event\n");
      update("Hello ");
      update(`world ${++counter}`);
      return result(message.id, { stopReason: "end_turn" });
    }
    case "session/cancel":
      if (process.argv.includes("--ignore-cancel")) return;
      if (pendingPrompt != null) {
        questionPrompt = undefined;
        result(pendingPrompt, {
          stopReason: process.argv.includes("--cancel-as-completed")
            ? "end_turn"
            : "cancelled",
        });
        pendingPrompt = undefined;
      }
      return;
    case "_session/steering":
      if (!process.argv.includes("--steering"))
        return send({
          id: message.id,
          error: { code: -32601, message: "Unsupported method" },
        });
      if (pendingPrompt == null)
        return result(message.id, {
          outcome: "promptRequired",
          reason: "noRunningTurn",
        });
      result(message.id, { outcome: "injected" });
      {
        const images = message.params.prompt.filter(
          (block) => block.type === "image",
        ).length;
        update(
          `steered: ${message.params.prompt[0].text}${images ? ` [${images} image]` : ""}`,
        );
      }
      result(pendingPrompt, { stopReason: "end_turn" });
      pendingPrompt = undefined;
      return;
    default:
      if (message.id != null)
        send({
          id: message.id,
          error: { code: -32601, message: "Unsupported method" },
        });
  }
});
