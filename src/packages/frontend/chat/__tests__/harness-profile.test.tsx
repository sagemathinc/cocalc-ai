/** @jest-environment jsdom */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PROJECT_DOCS_OPEN_EVENT } from "@cocalc/frontend/docs/navigation";
import { useState } from "react";
import { redux } from "@cocalc/frontend/app-framework";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { harnessSessionControls } from "@cocalc/util/ai/harness-controls";
import { parseAcpHarnessProfile } from "@cocalc/util/ai/runtime";
import type { AcpHarnessRuntime } from "@cocalc/util/ai/runtime";
import {
  readHarnessCredentialSelection,
  writeHarnessCredentialSelection,
} from "../harness-credential-selection";
import {
  catalogRevisionMatches,
  claudeCredentialTrustWarning,
  HarnessRuntimeSummary,
  HarnessRuntimeControl,
  qualifiedHarnessRuntime,
} from "../harness-profile";
import { requestAgentSettings } from "../agent-settings-request";
import { listClaudeCredentials } from "../claude-payment-status";
import {
  createMemoryPaymentApiForTests,
  resetPaymentSelectionStoreForTests,
  seedPaymentSelectionForTests,
} from "../payment-selection-store";

beforeEach(() =>
  resetPaymentSelectionStoreForTests(createMemoryPaymentApiForTests()),
);

const draft = {
  id: "Pi",
  revision: "0.86.1",
  executable: "/home/user/bin/pi-acp",
  args: "--flag\nvalue with spaces",
};

// The runtime of an existing thread with a custom (version 1) ACP harness
// profile. Such profiles can no longer be created, but their threads still
// display.
function customRuntime(value: typeof draft, cwd: string): AcpHarnessRuntime {
  return {
    version: 1,
    kind: "acp",
    profile: parseAcpHarnessProfile({
      version: 1,
      kind: "acp",
      id: value.id,
      revision: value.revision,
      executable: value.executable,
      args: value.args === "" ? [] : value.args.split("\n"),
      cwd,
      executionPolicy: "full-access",
      credentialMode: "project-managed",
    }),
  };
}

const accountStore = {
  get: () => "account-a",
  getIn: () => "account-a",
  on: jest.fn(),
  removeListener: jest.fn(),
};

jest.mock("../claude-subscription-connect", () => ({
  ClaudeSubscriptionConnect: ({
    onConnected,
    leadingActions,
    trailingActions,
  }) => (
    <>
      {leadingActions}
      {trailingActions}
      <button
        onClick={() => onConnected("00000000-0000-4000-8000-000000000002")}
      >
        Complete subscription sign-in
      </button>
    </>
  ),
}));

test("reconnecting selects the returned subscription for this agent and keeps the account default", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  const list = jest
    .spyOn(webapp_client.conat_client.hub.system, "listExternalCredentials")
    .mockResolvedValue([]);
  writeHarnessCredentialSelection({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-a",
    credential: {
      version: 1,
      provider: "anthropic",
      mode: "account-subscription",
      credentialId: "00000000-0000-4000-8000-000000000001",
      claudeAiConnectors: false,
    },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-a"
      />,
    );
    await screen.findByRole("alert");
    const button = screen.getByRole("button", {
      name: "Complete subscription sign-in",
    });
    button.focus();
    await userEvent.setup().keyboard("{Enter}");
    const expected = {
      mode: "account-subscription",
      credentialId: "00000000-0000-4000-8000-000000000002",
      claudeAiConnectors: false,
    };
    expect(
      readHarnessCredentialSelection({
        accountId: "account-a",
        projectId: "project-a",
        threadKey: "thread-a",
      }),
    ).toMatchObject(expected);
    // The first choice became the account default; choosing for one agent
    // later never moves it, so agents following the default are unaffected.
    expect(
      readHarnessCredentialSelection({
        accountId: "account-a",
        forNewAgent: true,
      }),
    ).toMatchObject({
      mode: "account-subscription",
      credentialId: "00000000-0000-4000-8000-000000000001",
      claudeAiConnectors: false,
    });
    expect(document.activeElement).toBe(button);
  } finally {
    list.mockRestore();
    getStore.mockRestore();
  }
});

test("qualified Claude profiles contain only trusted catalog identity", () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  expect(runtime.profile).toEqual({
    version: 2,
    kind: "acp",
    id: "claude-code",
    revision: "0.119.0",
    cwd: "/home/user",
    executionPolicy: "full-access",
    credentialMode: "project-managed",
  });
  expect(runtime.profile).not.toHaveProperty("executable");
});

test("qualified runtime preserves first-turn model and effort separately from its profile", () => {
  const settings = {
    configOptions: [
      { id: "model", value: "sonnet" },
      { id: "effort", value: "high" },
    ],
  };
  const runtime = qualifiedHarnessRuntime(
    "claude-code",
    "/home/user",
    settings,
  );
  expect(runtime.settings).toEqual(settings);
  expect(runtime.profile).toEqual(
    qualifiedHarnessRuntime("claude-code", "/home/user").profile,
  );
  expect(runtime).not.toHaveProperty("harness_credential");
});

test("Claude project-key warning is shown only in its focused dialog", async () => {
  render(
    <HarnessRuntimeSummary
      runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
      projectId="project-a"
      threadKey="thread-a"
    />,
  );
  expect(
    screen.queryByText(/project secret can be read, copied, or used/),
  ).toBeNull();
  expect(claudeCredentialTrustWarning("account-api-key")).toMatch(
    /does not expose the account-stored key value.*reading or copying/,
  );
  expect(claudeCredentialTrustWarning("account-api-key")).toMatch(
    /project code can use the key through Claude's active relay/,
  );
  expect(
    screen.getByRole("radiogroup", { name: "Claude credential" }),
  ).toBeTruthy();
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: "Manage project secret" }),
  );
  expect(await screen.findByText("Claude Code project API key")).toBeTruthy();
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(
    screen.getByText(/project secret can be read, copied, or used/),
  ).toBeTruthy();
  expect(screen.getByLabelText("ANTHROPIC_API_KEY")).toBeTruthy();
});

test("Claude account-key selection links to the shared security model by keyboard", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  seedPaymentSelectionForTests({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-a",
    selection: {
      version: 1,
      provider: "claude-code",
      mode: "account-api-key",
      credential_id: "00000000-0000-4000-8000-000000000001",
    },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-a"
      />,
    );
    const link = screen.getByRole("link", {
      name: "Claude Code: setup, security model, and billing",
    });
    expect(link.getAttribute("href")).toMatch(/\/docs\/ai\/claude-code$/);
    link.focus();
    expect(document.activeElement).toBe(link);
    const opened = jest.fn((event: Event) => event.preventDefault());
    window.addEventListener(PROJECT_DOCS_OPEN_EVENT, opened);
    try {
      await userEvent.setup().keyboard("{Enter}");
      expect(opened).toHaveBeenCalledTimes(1);
      expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({
        projectId: "project-a",
        slug: "ai/claude-code",
      });
      expect(link.getAttribute("target")).toBeNull();
    } finally {
      window.removeEventListener(PROJECT_DOCS_OPEN_EVENT, opened);
    }
    await userEvent.setup().tab({ shift: true });
    await userEvent.setup().tab();
    expect(document.activeElement).toBe(link);
  } finally {
    getStore.mockRestore();
  }
});

test("Claude subscription selection exposes an explicit disconnect action", () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  seedPaymentSelectionForTests({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-a",
    selection: {
      version: 1,
      provider: "claude-code",
      mode: "account-subscription",
      credential_id: "00000000-0000-4000-8000-000000000001",
    },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-a"
      />,
    );
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(
      screen.getByRole("link", {
        name: /Claude Code: setup, security model, and billing/,
      }),
    ).toBeTruthy();
  } finally {
    getStore.mockRestore();
  }
});

test("Claude subscription shows the verified billing account and plan", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  const list = jest
    .spyOn(webapp_client.conat_client.hub.system, "listExternalCredentials")
    .mockResolvedValue([
      {
        id: "00000000-0000-4000-8000-000000000001",
        kind: "claude-subscription-home-v1",
        revoked: null,
        metadata: {
          plan: "max",
          cocalc_provider_identity: "subscriber@example.com",
        },
      },
    ] as any);
  seedPaymentSelectionForTests({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-a",
    selection: {
      version: 1,
      provider: "claude-code",
      mode: "account-subscription",
      credential_id: "00000000-0000-4000-8000-000000000001",
    },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-a"
      />,
    );
    expect(
      await screen.findByText("Claude Max - subscriber@example.com"),
    ).toBeTruthy();
  } finally {
    list.mockRestore();
    getStore.mockRestore();
  }
});

test("existing harness settings explain limitations before capability discovery", async () => {
  render(
    <HarnessRuntimeControl
      compact
      runtime={customRuntime(draft, "/home/user")}
    />,
  );
  const user = userEvent.setup();
  await user.tab();
  const trigger = screen.getByRole("button", { name: "ACP: Pi settings" });
  expect(document.activeElement).toBe(trigger);
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "ACP harness settings" });
  expect(
    screen.getByText(
      /Text and image prompts\. Live guidance works when the harness advertises it/,
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(/CoCalc does not pause for per-tool approval/),
  ).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

test("advertised model selector supports keyboard selection for future submissions", async () => {
  const runtime = customRuntime(draft, "/home/user");
  const longModelName =
    "customer/private-model-with-a-very-long-unbroken-version-and-configuration-name-2026";
  const onSettings = jest.fn();
  const reported = {
    profile: runtime.profile,
    controls: harnessSessionControls({
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "fast",
          options: [
            { value: "fast", name: longModelName },
            { value: "deep", name: "Deep" },
          ],
        },
      ],
    }),
  };
  const { rerender } = render(
    <HarnessRuntimeSummary
      runtime={runtime}
      reported={reported}
      onSettings={onSettings}
    />,
  );
  const user = userEvent.setup();
  const selector = screen.getByRole("combobox", { name: "Model" });
  await user.click(selector);
  expect(
    await screen.findByRole("option", { name: longModelName }),
  ).toBeTruthy();
  await screen.findByRole("option", { name: "Deep" });
  // rc-select reads legacy keyCode, which user-event/jsdom leaves at zero.
  fireEvent.keyDown(selector, { key: "ArrowDown", keyCode: 40 });
  fireEvent.keyDown(selector, { key: "Enter", keyCode: 13 });
  expect(onSettings).toHaveBeenCalledWith({
    configOptions: [{ id: "model", value: "deep" }],
  });
  expect(screen.getByText(/next submitted turn/)).toBeTruthy();
  rerender(
    <HarnessRuntimeSummary
      runtime={runtime}
      reported={{
        ...reported,
        profile: { ...runtime.profile, revision: "different" },
      }}
      onSettings={onSettings}
    />,
  );
  expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
});

test("discovery is explicit, keyboard accessible and does not select a model", async () => {
  const runtime = customRuntime(draft, "/home/user");
  const onSettings = jest.fn();
  const onDiscover = jest.fn(async () => ({
    profile: runtime.profile,
    controls: {
      configOptions: [
        {
          id: "model",
          name: "Model",
          currentValue: "local",
          options: [{ value: "local", name: "Local" }],
        },
      ],
    },
  }));
  const { rerender } = render(
    <HarnessRuntimeSummary
      runtime={runtime}
      onSettings={onSettings}
      onDiscover={onDiscover}
    />,
  );
  expect(onDiscover).not.toHaveBeenCalled();
  const user = userEvent.setup();
  await user.tab();
  const button = screen.getByRole("button", {
    name: "Load model and mode options",
  });
  expect(document.activeElement).toBe(button);
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("combobox", { name: "Model" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("");
  expect(onSettings).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
  rerender(
    <HarnessRuntimeSummary
      runtime={{
        ...runtime,
        settings: { configOptions: [{ id: "model", value: "local" }] },
      }}
      onSettings={onSettings}
      onDiscover={onDiscover}
    />,
  );
  expect(screen.getByRole("combobox", { name: "Model" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("");
  expect(document.activeElement).toBe(button);
});

const claudeControls = {
  configOptions: [
    {
      id: "mode",
      name: "Mode",
      currentValue: "manual",
      options: [{ value: "manual", name: "Manual" }],
    },
    {
      id: "model",
      name: "Model",
      currentValue: "opus",
      options: [
        { value: "opus", name: "Opus 5.5" },
        { value: "sonnet", name: "Sonnet" },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "fast",
      name: "Fast mode",
      currentValue: "off",
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    },
  ],
};

test("Claude speed uses compact Standard/Fast buttons and keeps refresh beside models", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const change = jest.fn();
  render(
    <HarnessRuntimeSummary
      runtime={runtime}
      reported={{ profile: runtime.profile, controls: claudeControls }}
      onSettings={change}
      onDiscover={jest.fn(async () => ({
        profile: runtime.profile,
        controls: claudeControls,
      }))}
    />,
  );
  const standard = screen.getByRole("radio", { name: "Standard" });
  const fast = screen.getByRole("radio", { name: "Fast" });
  expect(standard).toBeChecked();
  fast.focus();
  await userEvent.setup().keyboard(" ");
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({
      configOptions: expect.arrayContaining([{ id: "fast", value: "on" }]),
    }),
  );
  expect(screen.queryByRole("combobox", { name: "Fast mode" })).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  expect(screen.queryByText("Harness options loaded")).toBeNull();
  expect(screen.queryByText("Credentials")).toBeNull();
  expect(screen.queryByText("Launch policy")).toBeNull();
  expect(
    screen.getByText(
      "Claude integration version (ACP adapter, this app's pin)",
    ),
  ).toBeTruthy();
});

test("an unavailable saved model remains explicit and can be replaced from the discovered catalog", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const onSettings = jest.fn();
  const onDiscover = jest.fn(async () => ({
    profile: runtime.profile,
    controls: claudeControls,
  }));
  function Composer() {
    const [settings, setSettings] = useState({
      configOptions: [{ id: "model", value: "claude-opus-4-1" }],
    });
    return (
      <HarnessRuntimeControl
        compact
        runtime={{ ...runtime, settings }}
        onDiscover={onDiscover}
        onSettings={(next) => {
          onSettings(next);
          setSettings(next as typeof settings);
        }}
      />
    );
  }
  render(<Composer />);
  const model = await screen.findByRole("combobox", {
    name: "Claude Code Model",
  });
  expect(screen.getByText("claude-opus-4-1 (unavailable)")).toBeTruthy();
  expect(model.getAttribute("aria-invalid")).toBe("true");
  expect(onSettings).not.toHaveBeenCalled();
  model.focus();
  fireEvent.keyDown(model, { key: "ArrowDown", keyCode: 40 });
  await screen.findByRole("option", { name: "Opus 5.5" });
  fireEvent.keyDown(model, { key: "ArrowDown", keyCode: 40 });
  fireEvent.keyDown(model, { key: "Enter", keyCode: 13 });
  await waitFor(() =>
    expect(onSettings).toHaveBeenCalledWith({
      configOptions: [{ id: "model", value: "opus" }],
    }),
  );
  await waitFor(() =>
    expect(model.getAttribute("aria-expanded")).toBe("false"),
  );
  expect(model.parentElement?.textContent).toBe("Opus 5.5");
  expect(model.getAttribute("aria-invalid")).not.toBe("true");
  expect(document.activeElement).toBe(model);
});

test("discovery errors remove nested Error prefixes and leave retry available", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const onDiscover = jest
    .fn()
    .mockRejectedValueOnce(Error("Error: Error: Connection unavailable"))
    .mockResolvedValueOnce({
      profile: runtime.profile,
      controls: claudeControls,
    });
  render(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      onDiscover={onDiscover}
      onSettings={jest.fn()}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Connection unavailable",
  );
  const retry = await screen.findByRole("button", {
    name: "Model unavailable - retry",
  });
  retry.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(
    await screen.findByRole("combobox", { name: "Claude Code Model" }),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each([false, true])(
  "live controls supersede discovery errors, including late rejections (%s)",
  async (late) => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    let reject!: (error: Error) => void;
    const onDiscover = jest.fn(
      () => new Promise<never>((_resolve, fail) => (reject = fail)),
    );
    const props = { compact: true, runtime, onDiscover, onSettings: jest.fn() };
    const { rerender } = render(<HarnessRuntimeControl {...props} />);
    await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(1));
    const fail = async () => {
      await act(async () => {
        reject(Error("ACP discovery is busy; try again after it finishes"));
      });
    };
    if (!late) {
      await fail();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "ACP discovery is busy",
      );
      rerender(
        <HarnessRuntimeControl
          {...props}
          reported={{
            profile: { ...runtime.profile, revision: "old" },
            controls: claudeControls,
          }}
        />,
      );
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ACP discovery is busy",
      );
    }
    rerender(
      <HarnessRuntimeControl
        {...props}
        reported={{ profile: runtime.profile, controls: claudeControls }}
      />,
    );
    if (late) await fail();
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onDiscover).toHaveBeenCalledTimes(1);
    const model = screen.getByRole("combobox", { name: "Claude Code Model" });
    model.focus();
    expect(document.activeElement).toBe(model);
  },
);

test("failed refresh of current controls remains visible", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  render(
    <HarnessRuntimeControl
      runtime={runtime}
      reported={{ profile: runtime.profile, controls: claudeControls }}
      onDiscover={jest.fn().mockRejectedValue(Error("Discovery unavailable"))}
      onSettings={jest.fn()}
    />,
  );
  screen.getByRole("button", { name: "Refresh" }).focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Discovery unavailable",
  );
});

test("Claude credential warnings keep their guidance without a preview label", () => {
  for (const mode of [
    "project-secret",
    "account-api-key",
    "account-subscription",
  ] as const) {
    const warning = claudeCredentialTrustWarning(mode);
    expect(warning).not.toMatch(/preview|experimental/i);
    expect(warning).toMatch(/trusted/);
  }
  expect(claudeCredentialTrustWarning("account-subscription")).toMatch(
    /Credential isolation and subscription billing still require live qualification/,
  );
});

test("only custom ACP harness settings are labelled an experimental preview", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const { unmount } = render(
    <HarnessRuntimeControl
      runtime={runtime}
      onDiscover={jest.fn(async () => ({
        profile: runtime.profile,
        controls: claudeControls,
      }))}
    />,
  );
  // The Claude settings form itself, including its collapsed help, has no
  // preview label: Claude Code is not a preview (William, 2026-10-27).
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  expect(screen.queryByText("Experimental preview")).toBeNull();
  expect(document.body.textContent).not.toMatch(/preview/i);
  unmount();
  render(
    <HarnessRuntimeControl runtime={customRuntime(draft, "/home/user")} />,
  );
  expect(screen.getByText("Experimental preview")).toBeTruthy();
});

test("Claude composer automatically discovers model and effort without selecting a default", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const onDiscover = jest.fn(async () => ({
    profile: runtime.profile,
    controls: claudeControls,
  }));
  const onSettings = jest.fn();
  const { rerender } = render(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      onDiscover={onDiscover}
      onSettings={onSettings}
    />,
  );
  expect(
    await screen.findByRole("combobox", { name: "Claude Code Model" }),
  ).toBeTruthy();
  expect(screen.getByText("Opus 5.5")).toBeTruthy();
  expect(
    screen.getByRole("combobox", { name: "Claude Code Effort" }),
  ).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: /Mode$/ })).toBeNull();
  expect(screen.queryByText("Fast on")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onDiscover).toHaveBeenCalledTimes(1);
  expect(onSettings).not.toHaveBeenCalled();
  rerender(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      onDiscover={onDiscover}
      onSettings={onSettings}
    />,
  );
  expect(onDiscover).toHaveBeenCalledTimes(1);
  const user = userEvent.setup();
  const model = screen.getByRole("combobox", { name: "Claude Code Model" });
  await user.click(model);
  await screen.findByRole("option", { name: "Sonnet" });
  fireEvent.keyDown(model, { key: "ArrowDown", keyCode: 40 });
  fireEvent.keyDown(model, { key: "Enter", keyCode: 13 });
  expect(onSettings).toHaveBeenLastCalledWith({
    configOptions: [{ id: "model", value: "sonnet" }],
  });
});

test("Claude shows selected fast mode, hides explanations, and restores keyboard focus", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  render(
    <HarnessRuntimeControl
      compact
      runtime={{
        ...runtime,
        settings: { configOptions: [{ id: "fast", value: "on" }] },
      }}
      reported={{ profile: runtime.profile, controls: claudeControls }}
      onSettings={jest.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: "Fast on" })).toBeTruthy();
  const user = userEvent.setup();
  await user.tab();
  const trigger = screen.getByRole("button", { name: "Claude Code settings" });
  expect(document.activeElement).toBe(trigger);
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("dialog", { name: "Claude Code settings" }),
  ).toBeTruthy();
  const details = screen
    .getByText("How access, billing, and settings work")
    .closest("details")!;
  expect(details.open).toBe(false);
  const summary = details.querySelector("summary")!;
  summary.focus();
  expect(document.activeElement).toBe(summary);
  // jsdom does not implement the native Enter-to-toggle behavior of summary.
  await user.click(summary);
  expect(details.open).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

test("failed automatic discovery shows an honest unknown model and permits retry", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const onDiscover = jest
    .fn()
    .mockRejectedValueOnce(Error("Offline"))
    .mockResolvedValue({ profile: runtime.profile, controls: claudeControls });
  render(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      onDiscover={onDiscover}
      onSettings={jest.fn()}
    />,
  );
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Offline",
  );
  expect(onDiscover).toHaveBeenCalledTimes(1);
  await userEvent
    .setup()
    .click(
      await screen.findByRole("button", { name: "Model unavailable - retry" }),
    );
  expect(
    await screen.findByRole("combobox", { name: "Claude Code Model" }),
  ).toBeTruthy();
  expect(onDiscover).toHaveBeenCalledTimes(2);
});

test("changing payment refreshes options and discards the previous credential's late discovery", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  let resolve!: (value: any) => void;
  const pending = new Promise<any>((done) => {
    resolve = done;
  });
  const onDiscover = jest.fn().mockReturnValueOnce(pending).mockResolvedValue({
    profile: runtime.profile,
    controls: claudeControls,
  });
  try {
    render(
      <HarnessRuntimeControl
        compact
        runtime={runtime}
        projectId="project-a"
        threadKey="thread-a"
        onDiscover={onDiscover}
        onSettings={jest.fn()}
      />,
    );
    await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(1));
    act(() =>
      writeHarnessCredentialSelection({
        accountId: "account-a",
        projectId: "project-a",
        threadKey: "thread-a",
        credential: {
          version: 1,
          provider: "anthropic",
          mode: "account-api-key",
          credentialId: "00000000-0000-4000-8000-000000000001",
        },
      }),
    );
    await act(async () =>
      resolve({ profile: runtime.profile, controls: { configOptions: [] } }),
    );
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    expect(onDiscover).toHaveBeenCalledTimes(2);
  } finally {
    getStore.mockRestore();
  }
});

test("discovery errors are announced instead of supplying invented controls", async () => {
  const runtime = customRuntime(draft, "/home/user");
  const onSettings = jest.fn();
  const onDiscover = jest
    .fn()
    .mockRejectedValueOnce(Error("host unavailable"))
    .mockResolvedValueOnce({
      profile: runtime.profile,
      controls: {
        configOptions: [
          {
            id: "model",
            name: "Model",
            currentValue: "local",
            options: [{ value: "local", name: "Local" }],
          },
        ],
      },
    });
  render(
    <HarnessRuntimeSummary
      runtime={runtime}
      onSettings={onSettings}
      onDiscover={onDiscover}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Load model and mode options" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "host unavailable",
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  const button = screen.getByRole("button", {
    name: "Load model and mode options",
  });
  button.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(await screen.findByRole("combobox", { name: "Model" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("");
  expect(onDiscover).toHaveBeenCalledTimes(2);
  expect(onSettings).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
});

test("arguments remain structured and unknown runtimes do not display Codex controls", () => {
  const runtime = customRuntime(draft, "/home/user");
  expect(runtime.profile.args).toEqual(["--flag", "value with spaces"]);
  expect(() =>
    customRuntime({ ...draft, executable: "pi" }, "/home/user"),
  ).toThrow("absolute");
  const { rerender } = render(<HarnessRuntimeSummary runtime={runtime} />);
  expect(screen.getByText("ACP: Pi · Full project access")).toBeTruthy();
  rerender(<HarnessRuntimeSummary runtime={{ version: 200 }} />);
  expect(screen.getByRole("alert").textContent).toMatch("Invalid ACP");
});

test.each(["revision", "cwd"])(
  "profile %s changes discard pending discovery status and late results",
  async (field) => {
    const first = customRuntime(draft, "/home/user");
    const second = customRuntime(
      { ...draft, revision: field === "revision" ? "new" : draft.revision },
      field === "cwd" ? "/home/user/work" : "/home/user",
    );
    let resolve!: (value: unknown) => void;
    const pending = new Promise<any>((done) => {
      resolve = done;
    });
    const onDiscover = jest.fn(() => pending);
    const { rerender } = render(
      <HarnessRuntimeSummary
        runtime={first}
        onDiscover={onDiscover}
        onSettings={jest.fn()}
      />,
    );
    await userEvent
      .setup()
      .click(
        screen.getByRole("button", { name: "Load model and mode options" }),
      );
    expect(screen.getByRole("status").textContent).toBe("Loading...");
    rerender(
      <HarnessRuntimeSummary
        runtime={second}
        onDiscover={onDiscover}
        onSettings={jest.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("");
    await act(async () => {
      resolve({ profile: first.profile, controls: { configOptions: [] } });
      await pending;
    });
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

test("compact runtime settings open by keyboard and restore focus on Escape", async () => {
  render(
    <HarnessRuntimeControl
      compact
      runtime={customRuntime(draft, "/home/user")}
      onDiscover={jest.fn()}
    />,
  );
  const user = userEvent.setup();
  const button = screen.getByRole("button", { name: "ACP: Pi settings" });
  expect(
    screen.queryByRole("button", { name: "Load model and mode options" }),
  ).toBeNull();
  await user.tab();
  expect(document.activeElement).toBe(button);
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("dialog", { name: "ACP harness settings" }),
  ).toBeTruthy();
  const discovery = screen.getByRole("button", {
    name: "Load model and mode options",
  });
  discovery.focus();
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

test("the phone summary is one chip that opens the full settings", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  writeHarnessCredentialSelection({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-summary",
    credential: {
      version: 1,
      provider: "anthropic",
      mode: "account-subscription",
      credentialId: "00000000-0000-4000-8000-000000000001",
      claudeAiConnectors: false,
    },
  });
  try {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    render(
      <HarnessRuntimeControl
        compact
        summary
        runtime={{
          ...runtime,
          settings: {
            configOptions: [
              { id: "effort", value: "high" },
              { id: "fast", value: "on" },
            ],
          },
        }}
        reported={{ profile: runtime.profile, controls: claudeControls }}
        projectId="project-a"
        threadKey="thread-summary"
        onSettings={jest.fn()}
      />,
    );
    const chip = screen.getByRole("button", {
      name: "Claude Code settings: Opus 5.5 · High · Fast · Claude subscription",
    });
    // Nothing else competes for the line.
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText("Preview")).toBeNull();
    await userEvent.setup().click(chip);
    expect(
      await screen.findByRole("dialog", { name: "Claude Code settings" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("combobox").length).toBeGreaterThan(0);
  } finally {
    getStore.mockRestore();
  }
});

test("a model catalog saved under a superseded Claude pin is rediscovered", async () => {
  const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
  const onDiscover = jest.fn(async () => ({
    profile: runtime.profile,
    controls: claudeControls,
  }));
  const { unmount } = render(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      reported={{
        profile: { ...runtime.profile, revision: "0.81.1" },
        controls: claudeControls,
      }}
      onDiscover={onDiscover}
      onSettings={jest.fn()}
    />,
  );
  await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(1));
  unmount();
  // A current catalog is used as is.
  const current = jest.fn();
  render(
    <HarnessRuntimeControl
      compact
      runtime={runtime}
      reported={{ profile: runtime.profile, controls: claudeControls }}
      onDiscover={current}
      onSettings={jest.fn()}
    />,
  );
  expect(
    screen.getByRole("combobox", { name: "Claude Code Model" }),
  ).toBeTruthy();
  expect(current).not.toHaveBeenCalled();
});

test("an agent thread's config button stays a button without compact (an agents flyout header)", async () => {
  const { CodexConfigButton } = require("../codex");
  const runtime = customRuntime(draft, "/home/user");
  render(
    <CodexConfigButton
      threadKey="thread-flyout"
      chatPath="agents.chat"
      projectId="project-a"
      actions={{ getThreadMetadata: () => ({ agent_runtime: runtime }) } as any}
    />,
  );
  expect(screen.getByRole("button", { name: "ACP: Pi settings" })).toBeTruthy();
  // Not the settings form itself, which opens from the button.
  expect(screen.queryByText("Experimental preview")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Load model and mode options" }),
  ).toBeNull();
});

test("the payment list shows the latest subscription usage, not the usage when it first opened", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  const id = "00000000-0000-4000-8000-000000000001";
  const subscription = (weekUsed: number) => ({
    id,
    kind: "claude-subscription-home-v1",
    revoked: null,
    metadata: {
      plan: "max",
      claude_usage: {
        observed_at: new Date().toISOString(),
        windows: {
          seven_day: {
            utilization: weekUsed,
            resets_at: Math.floor(Date.now() / 1000) + 86_400,
          },
        },
      },
    },
  });
  const list = jest
    .spyOn(webapp_client.conat_client.hub.system, "listExternalCredentials")
    .mockResolvedValue([subscription(0.99)] as any);
  seedPaymentSelectionForTests({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-a",
    selection: {
      version: 1,
      provider: "claude-code",
      mode: "account-subscription",
      credential_id: id,
    },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-a"
      />,
    );
    const group = await screen.findByRole("radiogroup", {
      name: "Claude credential",
    });
    await waitFor(() => expect(group).toHaveTextContent("99%"));
    // A later turn changed the usage; the footer reloads the shared list
    // (as when its payment popover opens). The mounted settings follow.
    list.mockResolvedValue([subscription(0.09)] as any);
    await act(async () => {
      await listClaudeCredentials(true);
    });
    await waitFor(() => expect(group).toHaveTextContent("9%"));
    expect(group).not.toHaveTextContent("99%");
  } finally {
    list.mockRestore();
    getStore.mockRestore();
  }
});

test("a stored CoCalc Membership choice shows as selected", async () => {
  const getStore = jest
    .spyOn(redux, "getStore")
    .mockReturnValue(accountStore as any);
  const list = jest
    .spyOn(webapp_client.conat_client.hub.system, "listExternalCredentials")
    .mockResolvedValue([]);
  writeHarnessCredentialSelection({
    accountId: "account-a",
    projectId: "project-a",
    threadKey: "thread-membership",
    credential: { version: 1, provider: "anthropic", mode: "site-funded" },
  });
  try {
    render(
      <HarnessRuntimeSummary
        runtime={qualifiedHarnessRuntime("claude-code", "/home/user")}
        projectId="project-a"
        threadKey="thread-membership"
      />,
    );
    const membership = await screen.findByRole("radio", {
      name: /CoCalc Membership \(Claude Haiku 5\.5\)/,
    });
    expect((membership as HTMLInputElement).checked).toBe(true);
  } finally {
    list.mockRestore();
    getStore.mockRestore();
  }
});

describe("model catalogs across a release rollout", () => {
  const claudeProfile = () =>
    qualifiedHarnessRuntime("claude-code", "/home/user").profile;
  const pin = () => claudeProfile().revision;

  test("a custom profile needs its exact revision", () => {
    const { profile } = customRuntime(draft, "/home/user");
    expect(catalogRevisionMatches(profile, draft.revision, false)).toBe(true);
    expect(catalogRevisionMatches(profile, "0.99.0", true)).toBe(false);
  });

  test("a qualified profile accepts its pin, a newer host pin, and a live superseded one", () => {
    const profile = claudeProfile();
    expect(catalogRevisionMatches(profile, pin(), false)).toBe(true);
    // A host ahead of this client: its catalog describes what it runs.
    expect(catalogRevisionMatches(profile, "99.0.0", false)).toBe(true);
    // Stored catalogs count only from a strictly newer release, so a pin
    // this client never listed as superseded (e.g. 0.79.0) is still older.
    expect(catalogRevisionMatches(profile, "0.79.0", false)).toBe(false);
    expect(catalogRevisionMatches(profile, "0.0.1", false)).toBe(false);
    expect(catalogRevisionMatches(profile, "99.0.0-rc.1", false)).toBe(false);
    // A host behind this client: only a catalog it reported live counts.
    expect(catalogRevisionMatches(profile, "0.93.0", false)).toBe(false);
    expect(catalogRevisionMatches(profile, "0.93.0", true)).toBe(true);
    for (const live of [false, true]) {
      expect(catalogRevisionMatches(profile, "old", live)).toBe(false);
      expect(catalogRevisionMatches(profile, undefined, live)).toBe(false);
    }
  });

  test("a reported catalog from a newer host pin offers its models", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    render(
      <HarnessRuntimeControl
        compact
        runtime={runtime}
        reported={{
          profile: { ...runtime.profile, revision: "99.0.0" },
          controls: claudeControls,
        }}
        onSettings={jest.fn()}
      />,
    );
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
  });

  test("a stale catalog from a superseded pin is replaced by live discovery", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    const older = { ...runtime.profile, revision: "0.93.0" };
    const onDiscover = jest.fn(async () => ({
      profile: older,
      controls: claudeControls,
    }));
    render(
      <HarnessRuntimeControl
        compact
        runtime={runtime}
        reported={{ profile: older, controls: claudeControls }}
        onSettings={jest.fn()}
        onDiscover={onDiscover}
      />,
    );
    // The stored catalog is not used; the host is asked, and its live
    // answer is, though the host still runs the older pin.
    await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
  });
});

describe("the picker recovers when a turn reports another pin", () => {
  const older = () => ({
    ...qualifiedHarnessRuntime("claude-code", "/home/user").profile,
    revision: "0.93.0",
  });

  test("a live catalog from an unknown newer pin is used without a stored one", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    const onDiscover = jest.fn(async () => ({
      profile: { ...runtime.profile, revision: "99.0.0" },
      controls: claudeControls,
    }));
    render(
      <HarnessRuntimeControl
        compact
        runtime={runtime}
        onSettings={jest.fn()}
        onDiscover={onDiscover}
      />,
    );
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    expect(onDiscover).toHaveBeenCalledTimes(1);
  });

  test("an older report after a turn rediscovers once the composer is idle", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    const onDiscover = jest.fn(async () => ({
      profile: older(),
      controls: claudeControls,
    }));
    const props = { compact: true, runtime, onSettings: jest.fn() };
    const { rerender } = render(
      <HarnessRuntimeControl {...props} onDiscover={onDiscover} />,
    );
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    expect(onDiscover).toHaveBeenCalledTimes(1);
    // A turn runs (no discovery meanwhile) and reports the host's catalog.
    const reported = { profile: older(), controls: claudeControls };
    rerender(<HarnessRuntimeControl {...props} reported={reported} />);
    // Idle again: the stored older catalog is not used, the host is asked.
    rerender(
      <HarnessRuntimeControl
        {...props}
        reported={reported}
        onDiscover={onDiscover}
      />,
    );
    await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    // The same report again does not ask again.
    rerender(
      <HarnessRuntimeControl
        {...props}
        reported={{ ...reported }}
        onDiscover={onDiscover}
      />,
    );
    expect(onDiscover).toHaveBeenCalledTimes(2);
  });

  test("rediscovery after changed reports is rate limited, then resumes", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    let now = 1_000_000;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const onDiscover = jest
        .fn()
        .mockResolvedValueOnce({ profile: older(), controls: claudeControls })
        .mockRejectedValue(Error("Discovery unavailable"));
      const props = {
        compact: true,
        runtime,
        onSettings: jest.fn(),
        onDiscover,
      };
      const { rerender } = render(<HarnessRuntimeControl {...props} />);
      await screen.findByRole("combobox", { name: "Claude Code Model" });
      let i = 0;
      const report = async () => {
        i++;
        const controls = {
          ...claudeControls,
          configOptions: claudeControls.configOptions.map((option) =>
            option.id === "effort"
              ? { ...option, currentValue: i % 2 ? "high" : "default" }
              : { ...option, name: `${option.name} ${i}` },
          ),
        };
        rerender(
          <HarnessRuntimeControl
            {...props}
            reported={{ profile: older(), controls }}
          />,
        );
        await act(async () => {});
      };
      // A stream of changed reports: one initial discovery plus at most 3
      // automatic rediscoveries within the window.
      for (let n = 0; n < 6; n++) await report();
      await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(4));
      // The user can still retry by hand.
      await userEvent.setup().click(
        await screen.findByRole("button", {
          name: "Model unavailable - retry",
        }),
      );
      await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(5));
      // After the window, automatic recovery resumes for a new report.
      now += 61_000;
      onDiscover.mockResolvedValueOnce({
        profile: older(),
        controls: claudeControls,
      });
      await report();
      await waitFor(() => expect(onDiscover).toHaveBeenCalledTimes(6));
      expect(
        await screen.findByRole("combobox", { name: "Claude Code Model" }),
      ).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  test("a changed report at this client's pin is used directly", async () => {
    const runtime = qualifiedHarnessRuntime("claude-code", "/home/user");
    const onDiscover = jest.fn(async () => ({
      profile: runtime.profile,
      controls: claudeControls,
    }));
    const props = {
      compact: true,
      runtime,
      onSettings: jest.fn(),
      onDiscover,
    };
    const { rerender } = render(<HarnessRuntimeControl {...props} />);
    await screen.findByRole("combobox", { name: "Claude Code Model" });
    const controls = {
      ...claudeControls,
      configOptions: claudeControls.configOptions.map((option) =>
        option.id === "model"
          ? {
              ...option,
              options: option.options.map((choice) =>
                choice.value === "opus"
                  ? { ...choice, name: "Opus 5.6" }
                  : choice,
              ),
            }
          : option,
      ),
    };
    expect(screen.queryAllByText("Opus 5.6")).toHaveLength(0);
    rerender(
      <HarnessRuntimeControl
        {...props}
        reported={{ profile: runtime.profile, controls }}
      />,
    );
    expect(
      screen.getByRole("combobox", { name: "Claude Code Model" }),
    ).toBeTruthy();
    // The new report's catalog is shown, not the earlier discovery's.
    expect(screen.getAllByText("Opus 5.6").length).toBeGreaterThan(0);
    expect(onDiscover).toHaveBeenCalledTimes(1);
  });
});

test("a request for this conversation's settings opens them, once", async () => {
  const runtime = customRuntime(draft, "/home/user");
  const props = { compact: true, runtime, projectId: "project-a" };
  const { unmount } = render(
    <>
      <HarnessRuntimeControl {...props} threadKey="thread-a" />
      <HarnessRuntimeControl {...props} threadKey="thread-a" />
      <HarnessRuntimeControl {...props} threadKey="thread-b" />
    </>,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  let taken: boolean | undefined;
  act(() => {
    taken = requestAgentSettings("project-a", "thread-c");
  });
  expect(taken).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => {
    taken = requestAgentSettings("project-a", "thread-a");
  });
  expect(taken).toBe(true);
  expect(await screen.findAllByRole("dialog")).toHaveLength(1);
  unmount();
  expect(requestAgentSettings("project-a", "thread-a")).toBe(false);
});
