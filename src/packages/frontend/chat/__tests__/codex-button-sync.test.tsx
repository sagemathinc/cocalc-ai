/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CODEX_MODEL_CATALOG_TTL_MS,
  writeCachedCodexModelCatalog,
  writeCachedCodexUsageStatus,
} from "@cocalc/frontend/account/codex-usage";
import {
  CodexConfigButton,
  codexModelOptionsForCatalog,
  codexThreadConfigKey,
} from "../codex";
import {
  readCodexSubscriptionSelection,
  writeCodexSubscriptionSelection,
} from "../codex-subscription-selection";

const getCodexUsageStatus = jest.fn();
const getCodexPaymentSource = jest.fn();
let mockAccountId: string | undefined;
let projectToolsVersion = "tools-v1";
let mockWatchedFormValues: Record<string, unknown> = {};
let mockOnSubscriptionConnected: ((id: string) => void) | undefined;
let mockModelSelectOnChange: ((value: string) => void) | undefined;
const stableForm = {
  resetFields: jest.fn(),
  setFieldsValue: jest.fn(),
  getFieldsValue: jest.fn(() => ({})),
};

jest.mock("antd", () => {
  const React = require("react");
  const Radio = ({ children }: any) => <label>{children}</label>;
  Radio.Group = ({ children }: any) => <div>{children}</div>;
  Radio.Button = ({ children }: any) => <button>{children}</button>;
  return {
    __esModule: true,
    Alert: ({ children, description, title }: any) => (
      <div>
        {title}
        {description}
        {children}
      </div>
    ),
    Button: ({ children, onClick, "aria-label": ariaLabel }: any) => (
      <button onClick={onClick} aria-label={ariaLabel}>
        {children}
      </button>
    ),
    Collapse: ({ items }: any) => (
      <div>
        {items?.map((item: any) => (
          <div key={item.key}>{item.label}</div>
        ))}
      </div>
    ),
    Divider: () => <div />,
    Dropdown: ({ children, menu, onOpenChange }: any) => {
      const [open, setOpen] = React.useState(false);
      const child = React.Children.only(children);
      return (
        <span>
          {React.cloneElement(child, {
            onClick: (event: any) => {
              child.props.onClick?.(event);
              const nextOpen = !open;
              onOpenChange?.(nextOpen);
              setOpen(nextOpen);
            },
          })}
          {open ? (
            <div role="menu">
              {menu?.items?.map((item: any) => (
                <button
                  key={item.key}
                  disabled={item.disabled}
                  onClick={(event) => {
                    menu?.onClick?.({ domEvent: event, key: item.key });
                    setOpen(false);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </span>
      );
    },
    Input: ({ allowClear: _allowClear, onPressEnter, ...props }: any) => (
      <input
        {...props}
        onKeyDown={(event) => {
          if (event.key === "Enter") onPressEnter?.();
        }}
      />
    ),
    Modal: jest.requireActual("antd").Modal,
    Popover: ({ children, content }: any) => {
      const [open, setOpen] = React.useState(false);
      const child = React.Children.only(children);
      return (
        <span>
          {React.cloneElement(child, {
            onClick: (event: any) => {
              child.props.onClick?.(event);
              setOpen(!open);
            },
          })}
          {open ? <div role="dialog">{content}</div> : null}
        </span>
      );
    },
    Progress: ({ "aria-label": ariaLabel }: any) => (
      <div aria-label={ariaLabel} />
    ),
    Radio,
    Select: ({
      onChange,
      options,
      placeholder,
      value,
      "aria-label": ariaLabel,
    }: any) => {
      if (placeholder === "e.g., gpt-5.6-sol") {
        mockModelSelectOnChange = onChange;
      }
      return ariaLabel ? (
        <select
          aria-label={ariaLabel}
          value={String(value ?? "")}
          onChange={(event) => onChange?.(event.target.value)}
        >
          {options?.map((option: any) => (
            <option
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <div>{String(value ?? "")}</div>
      );
    },
    Space: Object.assign(({ children }: any) => <div>{children}</div>, {
      Compact: ({ children }: any) => <div>{children}</div>,
    }),
    Tag: ({ children }: any) => <span>{children}</span>,
    Tooltip: ({ children }: any) => <div>{children}</div>,
    Typography: {
      Text: ({ children }: any) => <span>{children}</span>,
    },
    Form: Object.assign(({ children }: any) => <div>{children}</div>, {
      useForm: () => [stableForm],
      useWatch: (name: string) => mockWatchedFormValues[name],
      Item: ({ children, label }: any) => (
        <div>
          {label}
          {children}
        </div>
      ),
    }),
  };
});

jest.mock("@cocalc/frontend/app-framework", () => {
  const React = require("react");
  const { TypedMap, createTypedMap } = require("@cocalc/util/redux/TypedMap");
  return {
    React,
    useEffect: React.useEffect,
    useMemo: React.useMemo,
    useState: React.useState,
    useAccountOtherSetting: () => undefined,
    useProjectMapField: () => projectToolsVersion,
    useTypedRedux: (store: string, key: string) =>
      store === "account" && key === "account_id" ? mockAccountId : undefined,
    TypedMap,
    createTypedMap,
  };
});

jest.mock("@cocalc/frontend/lite", () => ({
  lite: false,
}));

jest.mock("@cocalc/frontend/project/directory-selector", () => () => (
  <div>directory selector</div>
));

jest.mock("@cocalc/frontend/components/time-ago", () => ({
  TimeAgo: () => <span>later</span>,
}));

jest.mock("@cocalc/frontend/account/codex-credentials-panel", () => ({
  CodexCredentialsPanel: ({ onSubscriptionConnected }: any) => {
    mockOnSubscriptionConnected = onSubscriptionConnected;
    return null;
  },
  CodexUsageMeters: ({ compact, status, stale, updating }: any) => (
    <div>
      {compact ? "compact usage meters" : "usage meters"}
      {status?.available ? " usage loaded" : ""}
      {stale ? " stale" : ""}
      {updating ? " updating" : ""}
    </div>
  ),
}));

jest.mock("@cocalc/frontend/account/lite-ai-settings", () => () => null);

// The actual field's keyboard, popover, and Form binding have separate coverage.
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        projects: {
          getCodexUsageStatus: (...args: any[]) => getCodexUsageStatus(...args),
        },
        system: {
          getCodexPaymentSource: (...args: any[]) =>
            getCodexPaymentSource(...args),
          getCodexUsageStatus: (...args: any[]) => getCodexUsageStatus(...args),
        },
      },
    },
  },
}));

jest.mock("../use-codex-payment-source", () => ({
  getCodexPaymentSourceShortLabel: (source: string) =>
    source === "site-api-key" ? "Membership" : "ChatGPT",
  getCodexPaymentSourceOptions: (...args: any[]) =>
    jest
      .requireActual("../use-codex-payment-source")
      .getCodexPaymentSourceOptions(...args),
  getCodexPaymentSourceTooltip: () => "ChatGPT",
  getCodexModelPayer: (...args: any[]) =>
    jest
      .requireActual("../use-codex-payment-source")
      .getCodexModelPayer(...args),
  displayedCodexPaymentSource: (...args: any[]) =>
    jest
      .requireActual("../use-codex-payment-source")
      .displayedCodexPaymentSource(...args),
}));

describe("CodexConfigButton", () => {
  const getComputedStyle = window.getComputedStyle;
  beforeAll(() => {
    // JSDOM cannot measure the scrollbar pseudo-element used by real Modals.
    jest
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element) => getComputedStyle(element));
  });
  afterAll(() => {
    jest.mocked(window.getComputedStyle).mockRestore();
  });
  beforeEach(() => {
    jest.requireMock("@cocalc/frontend/lite").lite = false;
    mockAccountId = undefined;
    getCodexPaymentSource.mockReset();
    stableForm.resetFields.mockClear();
    stableForm.setFieldsValue.mockClear();
    stableForm.getFieldsValue.mockClear();
    stableForm.getFieldsValue.mockReturnValue({});
    mockWatchedFormValues = {};
    mockModelSelectOnChange = undefined;
    getCodexUsageStatus.mockReset();
    getCodexUsageStatus.mockResolvedValue({ available: true });
    projectToolsVersion = "tools-v1";
    window.localStorage.clear();
  });

  it("opens the compact mobile settings button with the keyboard and restores focus on Escape", async () => {
    const user = userEvent.setup();
    render(
      <CodexConfigButton
        compact="icon"
        threadKey="thread-mobile"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{ model: "gpt-6-astra", reasoning: "medium" }}
        actions={
          { getCodexConfig: () => undefined, setCodexConfig: jest.fn() } as any
        }
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "Codex settings",
      exact: true,
    });
    expect(trigger.textContent).toBe("");
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", {
      name: "Agent settings",
    });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Agent settings" }),
      ).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("shows model and thinking level in the phone summary and opens settings", async () => {
    render(
      <CodexConfigButton
        compact="summary"
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{ model: "gpt-6-astra", reasoning: "medium" }}
        actions={
          { getCodexConfig: () => undefined, setCodexConfig: jest.fn() } as any
        }
      />,
    );
    const button = await screen.findByRole("button", {
      name: /Codex settings: gpt-6-astra medium/i,
    });
    expect(button.textContent?.toLowerCase()).toBe("gpt-6-astra medium");
    fireEvent.click(button);
    expect(await screen.findByText("Runtime")).toBeTruthy();
    expect(
      screen.getByRole("combobox", { name: "Payment source" }),
    ).toBeTruthy();
  });

  it("keeps the preferred model visible during an automatic membership fallback", async () => {
    render(
      <CodexConfigButton
        compact="mobile-composer"
        threadKey="thread-auto"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{
          model: "gpt-6-sol",
          reasoning: "high",
          paymentSource: "auto",
        }}
        paymentSource={
          {
            source: "site-api-key",
            siteFundedCodex: {
              enabled: true,
              policy: { model: "gpt-5.6-luna", reasoning: "medium" },
            },
            hasSubscription: true,
            hasProjectApiKey: false,
            hasAccountApiKey: false,
            hasSiteApiKey: true,
            sharedHomeMode: "disabled",
          } as any
        }
        actions={
          { getCodexConfig: () => undefined, setCodexConfig: jest.fn() } as any
        }
      />,
    );
    expect(
      await screen.findByRole("button", {
        name: /Agent settings: gpt-6-sol, high/i,
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /gpt-5\.6-luna/i })).toBeNull();
  });

  it("shows payment on the mobile composer and saves a specific subscription", async () => {
    const user = userEvent.setup();
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;
    render(
      <CodexConfigButton
        compact="mobile-composer"
        threadKey="thread-mobile"
        chatPath="foo.chat"
        projectId="project-1"
        actions={actions}
        threadConfig={{ model: "gpt-6-astra", reasoning: "medium" }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          credentialId: "credential-one",
          subscriptions: [
            { id: "credential-one", label: "Personal" },
            { id: "credential-two", label: "Work" },
          ],
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );
    const trigger = await screen.findByRole("button", {
      name: /Agent settings: gpt-6-astra, medium, Personal/i,
    });
    await user.click(trigger);
    const payment = screen.getByRole("combobox", { name: "Payment source" });
    expect(screen.getByRole("option", { name: "Personal" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Work" })).toBeTruthy();
    await user.selectOptions(payment, "subscription:credential-two");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(actions.setCodexConfig).not.toHaveBeenCalled();

    await user.click(trigger);
    expect((payment as HTMLSelectElement).value).not.toBe(
      "subscription:credential-two",
    );
    await user.selectOptions(payment, "subscription:credential-two");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(actions.setCodexConfig).toHaveBeenCalledWith(
      "thread-mobile",
      expect.objectContaining({ paymentSource: "subscription" }),
    );
  });

  it.each([
    [undefined, false],
    [undefined, true],
    ["composer", false],
    ["composer", true],
    ["mobile-composer", false],
    ["mobile-composer", true],
  ] as const)(
    "Lite %s selects and submits subscription B (default revoked: %s)",
    async (compact, revoked) => {
      jest.requireMock("@cocalc/frontend/lite").lite = true;
      mockAccountId = "local-account";
      const user = userEvent.setup();
      const a = "00000000-0000-4000-8000-000000000001";
      const b = "00000000-0000-4000-8000-000000000002";
      const scope = {
        accountId: mockAccountId,
        projectId: "project-1",
        threadKey: "lite-thread",
      };
      writeCodexSubscriptionSelection({ ...scope, credentialId: a });
      const actions = {
        getCodexConfig: jest.fn(() => undefined),
        setCodexConfig: jest.fn(),
      } as any;
      render(
        <CodexConfigButton
          compact={compact}
          threadKey={scope.threadKey}
          chatPath="foo.chat"
          projectId={scope.projectId}
          actions={actions}
          threadConfig={{ paymentSource: "subscription" }}
          paymentSource={{
            source: revoked ? "none" : "subscription",
            hasSubscription: !revoked,
            credentialId: revoked ? undefined : a,
            subscriptions: [
              ...(revoked
                ? []
                : [
                    {
                      id: a,
                      label: "Personal",
                      updatedAt: "2026-09-26T00:00:00Z",
                    },
                  ]),
              { id: b, label: "Work", updatedAt: "2026-09-26T00:00:00Z" },
            ],
            hasProjectApiKey: false,
            hasAccountApiKey: false,
            hasSiteApiKey: false,
            sharedHomeMode: "disabled",
          }}
        />,
      );
      expect(readCodexSubscriptionSelection(scope)).toBe(a);
      expect(actions.setCodexConfig).not.toHaveBeenCalled();
      if (compact !== "mobile-composer") {
        const trigger = await screen.findByRole("button", {
          name:
            compact === "composer"
              ? /^Change payment source/
              : "Change Codex payment source",
        });
        trigger.focus();
        await user.keyboard("{Enter}");
        const choice = screen.getByRole("button", {
          name: "Work",
          exact: true,
        });
        choice.focus();
        await user.keyboard("{Enter}");
      } else {
        const trigger = await screen.findByRole("button", {
          name: /Agent settings:/,
        });
        trigger.focus();
        await user.keyboard("{Enter}");
        const payment = screen.getByRole("combobox", {
          name: "Payment source",
        });
        payment.focus();
        expect(document.activeElement).toBe(payment);
        await user.selectOptions(payment, `subscription:${b}`);
        await user.click(screen.getByRole("button", { name: "Save" }));
      }
      expect(actions.setCodexConfig).toHaveBeenCalledWith(
        scope.threadKey,
        expect.objectContaining({ paymentSource: "subscription" }),
      );
      const credentialId = readCodexSubscriptionSelection(scope);
      expect(credentialId).toBe(b);
      getCodexPaymentSource.mockResolvedValue({
        source: "subscription",
        credentialId: b,
      });
      const { fetchCodexPaymentSourceForSubmit } = jest.requireActual(
        "../use-codex-payment-source",
      );
      await expect(
        fetchCodexPaymentSourceForSubmit({
          projectId: scope.projectId,
          preference: "subscription",
          credentialId,
        }),
      ).resolves.toMatchObject({ credentialId: b });
      expect(getCodexPaymentSource).toHaveBeenCalledWith({
        project_id: scope.projectId,
        preference: "subscription",
        credential_id: b,
      });
    },
  );

  it.each([
    ["Choose ChatGPT plan", { subscriptions: [{ id: "b" }, { id: "c" }] }],
    ["ChatGPT not connected", { subscriptions: [] }],
    ["ChatGPT not checked", undefined],
  ])("shows %s when the chosen subscription cannot be used", (label, list) => {
    render(
      <CodexConfigButton
        compact="composer"
        threadKey="thread-gone"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          { getCodexConfig: jest.fn(), setCodexConfig: jest.fn() } as any
        }
        threadConfig={{ paymentSource: "subscription" }}
        paymentSource={list && ({ source: "none", ...list } as any)}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: `Change payment source. Current source: ${label}`,
      }),
    ).toBeTruthy();
  });

  it("shows a subscription chosen elsewhere, and uses the one signed in to here", async () => {
    mockAccountId = "00000000-0000-4000-8000-0000000000ff";
    const [a, b, c] = [1, 2, 3].map(
      (n) => `00000000-0000-4000-8000-00000000000${n}`,
    );
    const scope = {
      accountId: mockAccountId,
      projectId: "project-1",
      threadKey: "thread-elsewhere",
    };
    writeCodexSubscriptionSelection({ ...scope, credentialId: a });
    const actions = {
      getCodexConfig: jest.fn(),
      setCodexConfig: jest.fn(),
    } as any;
    render(
      <CodexConfigButton
        compact="composer"
        {...scope}
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{ paymentSource: "subscription" }}
        paymentSource={
          {
            source: "subscription",
            subscriptions: [
              { id: a, label: "Personal" },
              { id: b, label: "Work" },
            ],
          } as any
        }
      />,
    );
    const source = (name: string) =>
      screen.findByRole("button", {
        name: `Change payment source. Current source: ${name}`,
      });
    await source("Personal");
    act(() => writeCodexSubscriptionSelection({ ...scope, credentialId: b }));
    (await source("Work")).click();
    fireEvent.click(
      await screen.findByRole("button", { name: "Manage subscriptions" }),
    );
    expect(mockOnSubscriptionConnected).toBeDefined();
    act(() => mockOnSubscriptionConnected!(c));
    expect(readCodexSubscriptionSelection(scope)).toBe(c);
    expect(actions.setCodexConfig).toHaveBeenCalledWith(
      scope.threadKey,
      expect.objectContaining({ paymentSource: "subscription" }),
    );
  });

  it("offers direct runtime controls in the composer rail", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;
    render(
      <CodexConfigButton
        compact="composer"
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{
          model: "gpt-6-sol",
          reasoning: "medium",
          serviceTier: "fast",
          paymentSource: "subscription",
          workingDirectory: "/home/user/work",
        }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
        actions={actions}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: /Working directory: .*\/home\/user\/work/,
      }),
    );
    expect(
      screen.getByRole("textbox", { name: "Working directory" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Change model. Current model: gpt-6-sol",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "gpt-6-astra" }));
    expect(actions.setCodexConfig).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ model: "gpt-6-astra" }),
    );
    expect(
      screen.getByRole("button", { name: "Change speed. Current speed: Fast" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "More agent settings" }),
    ).toBeTruthy();
  });

  it("labels settings changed during an active turn as next-turn settings", async () => {
    const actions = {
      getCodexConfig: () => undefined,
      setCodexConfig: jest.fn(),
    } as any;
    const { rerender } = render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{ model: "gpt-5.4", reasoning: "medium" }}
        actions={actions}
        turnRunning
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText("Next turn")).toBeNull();
      expect(stableForm.setFieldsValue).toHaveBeenCalled();
    });

    rerender(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        threadConfig={{ model: "gpt-5.4", reasoning: "high" }}
        actions={actions}
        turnRunning
      />,
    );

    expect(await screen.findByText("Next turn")).toBeTruthy();
  });

  it("uses the authenticated catalog and preserves only the selected unavailable model", () => {
    const options = codexModelOptionsForCatalog(
      [
        {
          model: "gpt-5.6-luna",
          displayName: "GPT-5.6 Luna",
          description: "Fast account model",
          reasoning: [
            {
              id: "extra_high",
              description: "Account-supported deep reasoning",
              default: true,
            },
          ],
          serviceTiers: [
            {
              id: "fast",
              label: "Fast",
              description: "Higher speed",
            },
          ],
          default: true,
        },
        {
          model: "gpt-daybreak-blue-latest",
          displayName: "Daybreak Blue",
          description: "Defensive cybersecurity model",
          specialty: "cybersecurity",
          reasoning: [],
          serviceTiers: [],
        },
      ],
      "gpt-5.4",
    );

    expect(options[0]).toMatchObject({
      value: "gpt-5.6-luna",
      reasoning: [
        {
          id: "extra_high",
          description: "Account-supported deep reasoning",
          default: true,
        },
      ],
      serviceTiers: ["fast"],
    });
    expect(options.find(({ value }) => value === "gpt-5.4")).toMatchObject({
      disabled: true,
      description: expect.stringContaining(
        "Not available with the connected ChatGPT account",
      ),
    });
    const daybreak = options.find(
      ({ value }) => value === "gpt-daybreak-blue-latest",
    );
    expect(daybreak).toMatchObject({
      description: expect.stringContaining("Cybersecurity model"),
    });
    expect(daybreak?.disabled).toBeUndefined();
    expect(options).toHaveLength(3);
  });

  it("offers GPT-6.2 Sol first before discovery and respects account availability afterward", () => {
    expect(codexModelOptionsForCatalog()[0].value).toBe("gpt-6.2-sol");
    expect(
      codexModelOptionsForCatalog().find(({ default: isDefault }) => isDefault)
        ?.value,
    ).toBe("gpt-6.2-sol");
    const initial = codexModelOptionsForCatalog().find(
      ({ value }) => value === "gpt-6-astra",
    );
    expect(initial).toMatchObject({
      value: "gpt-6-astra",
      serviceTiers: ["fast"],
    });
    expect(initial?.disabled).not.toBe(true);

    const catalog = [
      {
        model: "gpt-5.6-luna",
        displayName: "Luna",
        reasoning: [],
        serviceTiers: [],
      },
    ];
    expect(
      codexModelOptionsForCatalog(catalog).some(
        ({ value }) => value === "gpt-6-astra",
      ),
    ).toBe(false);
    expect(
      codexModelOptionsForCatalog(catalog, "gpt-6-astra").find(
        ({ value }) => value === "gpt-6-astra",
      ),
    ).toMatchObject({ disabled: true });
    expect(
      codexModelOptionsForCatalog([
        {
          model: "gpt-6-astra",
          displayName: "Astra",
          reasoning: [
            { id: "high", description: "Account default", default: true },
          ],
          serviceTiers: [],
        },
      ])[0],
    ).toMatchObject({
      value: "gpt-6-astra",
      reasoning: [{ id: "high", default: true }],
      serviceTiers: [],
    });
  });

  it("opens the compact picker from the fresh account catalog without a request", async () => {
    writeCachedCodexModelCatalog({
      projectId: "project-1",
      runtimeVersion: "tools-v1",
      subscriptionRevision: "subscription-v1",
      models: [
        {
          model: "gpt-daybreak-blue-latest",
          displayName: "Daybreak Blue",
          description: "Defensive cybersecurity model",
          specialty: "cybersecurity",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          subscriptionRevision: "subscription-v1",
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.mouseEnter(screen.getByTitle("Change Codex model"));
    fireEvent.click(screen.getByTitle("Change Codex model"));
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", {
          name: "gpt-daybreak-blue-latest",
        }),
      ).toHaveLength(2);
    });
    expect(getCodexUsageStatus).not.toHaveBeenCalled();
  });

  it("reloads the catalog after the project tools version changes", async () => {
    const props = {
      threadKey: "thread-1",
      chatPath: "foo.chat",
      projectId: "project-1",
      actions: {
        getCodexConfig: jest.fn(() => undefined),
        setCodexConfig: jest.fn(),
      } as any,
      threadConfig: null,
      paymentSource: {
        source: "subscription" as const,
        hasSubscription: true,
        subscriptionRevision: "subscription-v1",
        hasProjectApiKey: false,
        hasAccountApiKey: false,
        hasSiteApiKey: false,
        sharedHomeMode: "disabled" as const,
      },
    };
    writeCachedCodexModelCatalog({
      projectId: "project-1",
      runtimeVersion: "tools-v1",
      subscriptionRevision: "subscription-v1",
      models: [
        {
          model: "old-runtime-model",
          displayName: "Old runtime model",
          description: "Only advertised by the old runtime",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      models: [
        {
          model: "new-runtime-model",
          displayName: "New runtime model",
          description: "Advertised by the restarted runtime",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });
    const view = render(<CodexConfigButton {...props} />);

    const modelButton = screen.getByTitle("Change Codex model");
    fireEvent.mouseEnter(modelButton);
    fireEvent.click(modelButton);
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: "old-runtime-model" }),
      ).toHaveLength(2);
    });
    expect(getCodexUsageStatus).not.toHaveBeenCalled();

    projectToolsVersion = "tools-v2";
    view.rerender(<CodexConfigButton {...props} />);

    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: true,
        refresh_models: false,
        timeout: 60_000,
      });
    });
    await waitFor(() => {
      expect(
        screen.queryAllByRole("button", { name: "old-runtime-model" }),
      ).toHaveLength(0);
      expect(
        screen.getAllByRole("button", { name: "new-runtime-model" }),
      ).toHaveLength(2);
    });
  });

  it("reloads the catalog after the ChatGPT credential changes", async () => {
    const basePaymentSource = {
      source: "subscription" as const,
      hasSubscription: true,
      hasProjectApiKey: false,
      hasAccountApiKey: false,
      hasSiteApiKey: false,
      sharedHomeMode: "disabled" as const,
    };
    const props = {
      threadKey: "thread-1",
      chatPath: "foo.chat",
      projectId: "project-1",
      actions: {
        getCodexConfig: jest.fn(() => undefined),
        setCodexConfig: jest.fn(),
      } as any,
      threadConfig: null,
    };
    writeCachedCodexModelCatalog({
      projectId: "project-1",
      runtimeVersion: "tools-v1",
      subscriptionRevision: "subscription-v1",
      models: [
        {
          model: "old-account-model",
          displayName: "Old account model",
          description: "Only advertised for the previous credential",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      models: [
        {
          model: "new-account-model",
          displayName: "New account model",
          description: "Advertised for the replacement credential",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });
    const view = render(
      <CodexConfigButton
        {...props}
        paymentSource={{
          ...basePaymentSource,
          subscriptionRevision: "subscription-v1",
        }}
      />,
    );

    const modelButton = screen.getByTitle("Change Codex model");
    fireEvent.mouseEnter(modelButton);
    fireEvent.click(modelButton);
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: "old-account-model" }),
      ).toHaveLength(2);
    });
    expect(getCodexUsageStatus).not.toHaveBeenCalled();

    view.rerender(
      <CodexConfigButton
        {...props}
        paymentSource={{
          ...basePaymentSource,
          subscriptionRevision: "subscription-v2",
        }}
      />,
    );

    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: true,
        refresh_models: false,
        timeout: 60_000,
      });
    });
    await waitFor(() => {
      expect(
        screen.queryAllByRole("button", { name: "old-account-model" }),
      ).toHaveLength(0);
      expect(
        screen.getAllByRole("button", { name: "new-account-model" }),
      ).toHaveLength(2);
    });
  });

  it("keeps an expired same-scope catalog during a failed refresh", async () => {
    const dynamicModel = {
      model: "newly-advertised-model",
      displayName: "Newly advertised model",
      description: "Account-only model",
      reasoning: [],
      serviceTiers: [],
      default: true,
    };
    writeCachedCodexModelCatalog({
      projectId: "project-1",
      runtimeVersion: "tools-v1",
      subscriptionRevision: "subscription-v1",
      models: [dynamicModel],
      cachedAt: Date.now() - CODEX_MODEL_CATALOG_TTL_MS,
    });
    let rejectUsageStatus: (error: Error) => void = () => undefined;
    getCodexUsageStatus.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectUsageStatus = reject;
      }),
    );
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          subscriptionRevision: "subscription-v1",
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    const modelButton = screen.getByTitle("Change Codex model");
    fireEvent.click(modelButton);

    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    expect(
      screen.getAllByRole("button", { name: "newly-advertised-model" }),
    ).toHaveLength(2);
    await act(async () => {
      rejectUsageStatus(new Error("model/list failed"));
      await Promise.resolve();
    });
    expect(
      screen.getAllByRole("button", { name: "newly-advertised-model" }),
    ).toHaveLength(2);
  });

  it("starts only one catalog request when pointer open follows hover", async () => {
    let resolveUsageStatus: (status: any) => void = () => undefined;
    getCodexUsageStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUsageStatus = resolve;
      }),
    );
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          subscriptionRevision: "subscription-v1",
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    const modelButton = screen.getByTitle("Change Codex model");
    fireEvent.mouseEnter(modelButton);
    expect(getCodexUsageStatus).not.toHaveBeenCalled();
    fireEvent.click(modelButton);

    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalledTimes(1));
    fireEvent.click(modelButton);
    fireEvent.click(modelButton);
    expect(getCodexUsageStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveUsageStatus({
        available: true,
        models: [
          {
            model: "account-model",
            displayName: "Account model",
            reasoning: [],
            serviceTiers: [],
          },
        ],
      });
      await Promise.resolve();
    });
    fireEvent.click(modelButton);
    fireEvent.click(modelButton);
    expect(getCodexUsageStatus).toHaveBeenCalledTimes(1);
  });

  it("preserves a stored catalog model before discovery runs", async () => {
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={{
          model: "gpt-daybreak-blue-latest",
          paymentSource: "subscription",
        }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("gpt-daybreak-blue-latest")).toBeTruthy();
    });
    expect(stableForm.setFieldsValue).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-daybreak-blue-latest" }),
    );
    expect(getCodexUsageStatus).not.toHaveBeenCalled();
  });

  it("forces catalog discovery from the settings refresh button", async () => {
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    getCodexUsageStatus.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: true,
        refresh_models: true,
        timeout: 60_000,
      });
    });
  });

  it("forces catalog discovery from the compact model picker", async () => {
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          subscriptionRevision: "subscription-v1",
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByTitle("Change Codex model"));
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    getCodexUsageStatus.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: true,
        refresh_models: true,
        timeout: 60_000,
      });
    });
  });

  it("marks the configured model unavailable after account discovery", async () => {
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      models: [
        {
          model: "gpt-5.6-luna",
          displayName: "GPT-5.6 Luna",
          description: "Fast account model",
          reasoning: [],
          serviceTiers: [],
        },
      ],
    });
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={{ model: "gpt-5.4", paymentSource: "subscription" }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    const modelButton = screen.getByTitle("Change Codex model");
    fireEvent.click(modelButton);
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    await waitFor(() => {
      expect(
        screen
          .getAllByRole("button", { name: "gpt-5.4" })
          .some((button) => (button as HTMLButtonElement).disabled),
      ).toBe(true);
      expect(
        (
          screen.getByRole("button", {
            name: "gpt-5.6-luna",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await waitFor(() => {
      expect(
        screen.getByText(/Model unavailable for this ChatGPT account/),
      ).toBeTruthy();
    });
  });

  it("reconciles only invalid capability fields when the catalog arrives", async () => {
    let resolveUsageStatus: (status: any) => void = () => undefined;
    getCodexUsageStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveUsageStatus = resolve;
      }),
    );
    stableForm.getFieldsValue.mockReturnValue({
      model: "gpt-5.4",
      reasoning: "extra_high",
      serviceTier: "fast",
      workingDirectory: "keep-my-edit",
    });
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "extra_high",
          serviceTier: "fast",
          paymentSource: "subscription",
        }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    stableForm.setFieldsValue.mockClear();
    resolveUsageStatus({
      available: true,
      models: [
        {
          model: "gpt-5.4",
          displayName: "GPT-5.4",
          description: "Account model",
          reasoning: [
            {
              id: "low",
              description: "Fast responses",
              default: true,
            },
          ],
          serviceTiers: [],
        },
      ],
    });

    await waitFor(() => {
      expect(stableForm.setFieldsValue).toHaveBeenCalledWith({
        reasoning: "low",
        serviceTier: "standard",
      });
    });
    expect(stableForm.setFieldsValue).not.toHaveBeenCalledWith(
      expect.objectContaining({ workingDirectory: expect.anything() }),
    );
  });

  it("warns when discovery excludes an unsaved model selection", async () => {
    let resolveUsageStatus: (status: any) => void = () => undefined;
    getCodexUsageStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveUsageStatus = resolve;
      }),
    );
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          subscriptionRevision: "subscription-v1",
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    await waitFor(() => expect(mockModelSelectOnChange).toBeDefined());
    await act(async () => {
      mockWatchedFormValues.model = "gpt-5.4";
      mockModelSelectOnChange?.("gpt-5.4");
      resolveUsageStatus({
        available: true,
        models: [
          {
            model: "account-default-model",
            displayName: "Account default",
            description: "Only model advertised for this account",
            reasoning: [],
            serviceTiers: [],
            default: true,
          },
        ],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.getAllByText(/Model unavailable for this ChatGPT account/),
      ).toBeTruthy();
    });
  });

  it("adopts the discovered default for an untouched new thread", async () => {
    let resolveUsageStatus: (status: any) => void = () => undefined;
    getCodexUsageStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveUsageStatus = resolve;
      }),
    );
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    await waitFor(() => expect(getCodexUsageStatus).toHaveBeenCalled());
    stableForm.setFieldsValue.mockClear();
    resolveUsageStatus({
      available: true,
      models: [
        {
          model: "gpt-5.6-sol",
          displayName: "GPT-5.6 Sol",
          description: "Static fallback that remains available",
          reasoning: [],
          serviceTiers: [],
        },
        {
          model: "account-default-model",
          displayName: "Account default",
          description: "Default for this account",
          reasoning: [],
          serviceTiers: [],
          default: true,
        },
      ],
    });

    await waitFor(() => {
      expect(stableForm.setFieldsValue).toHaveBeenCalledWith(
        expect.objectContaining({ model: "account-default-model" }),
      );
    });
  });

  it("updates the closed top bar when thread config arrives after mount", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    const { rerender } = render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={null}
      />,
    );

    expect(screen.queryByTitle("Change Codex access mode")).toBeNull();

    rerender(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "high",
          sessionMode: "full-access",
          allowWrite: true,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/gpt-5.4/)).not.toBeNull();
      expect(screen.getByText(/High/)).not.toBeNull();
    });
    expect(screen.queryByText(/Full access/)).toBeNull();
  });

  it("does not overwrite the open dialog when thread config refreshes", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    const { rerender } = render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "medium",
          sessionMode: "workspace-write",
        }}
      />,
    );

    await waitFor(() => {
      expect(stableForm.setFieldsValue).toHaveBeenCalledWith(
        expect.objectContaining({
          reasoning: "medium",
        }),
      );
    });
    const callsBeforeOpen = stableForm.setFieldsValue.mock.calls.length;

    fireEvent.click(screen.getByText("Codex"));

    rerender(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "high",
          sessionMode: "workspace-write",
        }}
      />,
    );

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(stableForm.setFieldsValue).toHaveBeenCalledTimes(callsBeforeOpen);
    expect(stableForm.setFieldsValue).not.toHaveBeenCalledWith(
      expect.objectContaining({
        reasoning: "high",
      }),
    );
  });

  it("prefills the modal session id from the latest live assistant row", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      getMessagesInThread: jest.fn(() => [
        {
          acp_thread_id: "thr-live-1",
        },
      ]),
      setCodexConfig: jest.fn(),
    } as any;

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={null}
      />,
    );

    await waitFor(() => {
      expect(stableForm.setFieldsValue).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "thr-live-1",
        }),
      );
    });
  });

  it("explains the new-thread requirement without changing an established session", async () => {
    const user = userEvent.setup();
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          paymentSource: "subscription",
          sessionId: "thr-established",
        }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: true,
          siteAiUsageLimitPositive: true,
          siteFundedCodex: {
            enabled: true,
            policy: {
              model: "gpt-5.4-mini",
              reasoning: "medium",
              serviceTier: "standard",
            },
          },
          sharedHomeMode: "disabled",
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("gpt-5.4")).toBeTruthy();
    });
    fireEvent.click(screen.getByTitle("Change Codex payment source"));
    const membership = screen.getByRole("button", {
      name: "CoCalc Membership",
    });
    membership.focus();
    expect(document.activeElement).toBe(membership);
    await user.keyboard("{Enter}");
    const help = await screen.findByRole("dialog", {
      name: "Start a new thread to use CoCalc Membership",
    });
    expect(help.textContent).toContain("context size");
    expect(help.textContent).toContain("before sending your first message");
    expect(help.textContent).toContain("gpt-5.4-mini with medium reasoning");
    expect(actions.setCodexConfig).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(help.contains(document.activeElement)).toBe(true),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: "Start a new thread to use CoCalc Membership",
        }),
      ).toBeNull(),
    );
    const paymentButton = screen.getByRole("button", {
      name: "Change Codex payment source",
    });
    await waitFor(() => expect(document.activeElement).toBe(paymentButton));

    await user.click(paymentButton);
    await user.click(screen.getByRole("button", { name: "CoCalc Membership" }));
    await user.click(await screen.findByRole("button", { name: "Got it" }));

    fireEvent.click(screen.getByText("Codex"));
    fireEvent.click(
      screen.getByRole("button", { name: "Help: Payment source" }),
    );
    expect(document.body.textContent).toContain(
      "Established sessions may restrict switching to membership funding",
    );
    fireEvent.click(screen.getByRole("button", { name: "Help: Runtime" }));
    await waitFor(() => {
      expect(
        screen.getByText("compact usage meters usage loaded"),
      ).toBeTruthy();
    });
    expect(actions.setCodexConfig).not.toHaveBeenCalled();
  });

  it("uses a custom subscription label and opens credential management in place", async () => {
    const user = userEvent.setup();
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={{ paymentSource: "subscription" }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          credentialId: "credential-security",
          subscriptions: [
            {
              id: "credential-security",
              label: "Security review",
              email: "private@example.com",
              updatedAt: "2026-09-19T00:00:00Z",
            },
          ],
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    const source = await screen.findByRole("button", {
      name: "Change Codex payment source",
    });
    expect(source.textContent).toBe("Security review");
    expect(screen.queryByText("private@example.com")).toBeNull();

    await user.click(source);
    await user.click(
      screen.getByRole("button", { name: "Manage subscriptions" }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "Codex Payment & Credentials",
      }),
    ).toBeTruthy();
  });

  it.each([
    ["a new personal thread", "subscription", undefined],
    ["an existing membership thread", "site-api-key", "thr-membership"],
  ] as const)(
    "allows Membership selection in %s",
    async (_, source, sessionId) => {
      const actions = {
        getCodexConfig: jest.fn(() => undefined),
        setCodexConfig: jest.fn(),
      } as any;
      render(
        <CodexConfigButton
          threadKey="thread-1"
          chatPath="foo.chat"
          actions={actions}
          threadConfig={{ model: "gpt-5.4", paymentSource: source, sessionId }}
          paymentSource={{
            source,
            hasSubscription: true,
            hasProjectApiKey: false,
            hasAccountApiKey: false,
            hasSiteApiKey: true,
            siteAiUsageLimitPositive: true,
            siteFundedCodex: { enabled: true },
            sharedHomeMode: "disabled",
          }}
        />,
      );
      fireEvent.click(screen.getByTitle("Change Codex payment source"));
      fireEvent.click(
        screen.getByRole("button", { name: "CoCalc Membership" }),
      );
      expect(actions.setCodexConfig).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({ paymentSource: "site-api-key" }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each([
    { hasSiteApiKey: false },
    { siteAiUsageLimitPositive: false },
    { siteFundedCodex: { enabled: false } },
  ])(
    "does not offer unavailable Membership as new-thread guidance (%j)",
    async (unavailable) => {
      const user = userEvent.setup();
      const actions = {
        getCodexConfig: jest.fn(),
        setCodexConfig: jest.fn(),
      } as any;
      render(
        <CodexConfigButton
          threadKey="thread-1"
          chatPath="foo.chat"
          actions={actions}
          threadConfig={{
            model: "gpt-5.4",
            paymentSource: "subscription",
            sessionId: "existing",
          }}
          paymentSource={{
            source: "subscription",
            hasSubscription: true,
            hasProjectApiKey: false,
            hasAccountApiKey: false,
            hasSiteApiKey: true,
            siteAiUsageLimitPositive: true,
            siteFundedCodex: { enabled: true },
            sharedHomeMode: "disabled",
            ...unavailable,
          }}
        />,
      );
      fireEvent.click(screen.getByTitle("Change Codex payment source"));
      const membership = screen.getByRole("button", {
        name: "CoCalc Membership",
      });
      expect(membership).toBeDisabled();
      await user.click(membership);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(actions.setCodexConfig).not.toHaveBeenCalled();
    },
  );

  it("loads and exposes the connected ChatGPT email when Plan is hovered", async () => {
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      account: {
        account: {
          type: "chatgpt",
          email: "member@example.com",
        },
      },
    });

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={{ paymentSource: "subscription" }}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: true,
          siteAiUsageLimitPositive: true,
          siteFundedCodex: { enabled: true },
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.mouseEnter(screen.getByLabelText("Change Codex payment source"));

    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: false,
        refresh_models: false,
        timeout: 60_000,
      });
      expect(
        screen.getByLabelText(
          "Change Codex payment source. Connected ChatGPT account: member@example.com",
        ),
      ).toBeTruthy();
    });
  });

  it("upgrades a Membership session to ChatGPT without losing its context", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.6-sol",
          paymentSource: "site-api-key",
          sessionId: "thr-established",
        }}
        paymentSource={
          {
            source: "site-api-key",
            hasSubscription: true,
            hasProjectApiKey: false,
            hasAccountApiKey: false,
            hasSiteApiKey: true,
            siteAiUsageLimitPositive: true,
            siteFundedCodex: {
              enabled: true,
              policy: {
                model: "gpt-5.6-luna",
                reasoning: "low",
                serviceTier: "standard",
              },
              status: {
                pools: [],
                account: {
                  accountId: "account-1",
                  committed5hMicrousd: 50_000,
                  committed7dMicrousd: 100_000,
                  activeReservedMicrousd: 0,
                  limit5hMicrousd: 200_000,
                  limit7dMicrousd: 500_000,
                  remaining5hMicrousd: 150_000,
                  remaining7dMicrousd: 400_000,
                  reset5hAt: "2026-08-04T04:00:00.000Z",
                  reset7dAt: "2026-08-10T23:00:00.000Z",
                },
              },
            },
            sharedHomeMode: "disabled",
          } as any
        }
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("gpt-5.6-luna")).toBeTruthy();
    });
    expect(screen.queryByText("Standard")).toBeNull();
    fireEvent.click(screen.getByTitle("Change Codex payment source"));
    fireEvent.click(screen.getByText("ChatGPT Plan"));

    expect(actions.setCodexConfig).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({
        model: "gpt-5.6-luna",
        paymentSource: "subscription",
        reasoning: "low",
        serviceTier: "standard",
        sessionId: "thr-established",
      }),
    );

    fireEvent.click(screen.getByText("Codex"));
    fireEvent.click(screen.getByRole("button", { name: "Help: Runtime" }));
    expect(screen.getByLabelText("5-hour limit: 75% remaining")).toBeTruthy();
    expect(screen.getByLabelText("7-day limit: 80% remaining")).toBeTruthy();
  });

  it("uses a stable thread config key independent of object identity", () => {
    expect(
      codexThreadConfigKey({
        model: "gpt-5.4",
        reasoning: "medium",
        sessionMode: "workspace-write",
      }),
    ).toBe(
      codexThreadConfigKey({
        sessionMode: "workspace-write",
        reasoning: "medium",
        model: "gpt-5.4",
      }),
    );
    expect(
      codexThreadConfigKey({
        model: "gpt-5.4",
        reasoning: "medium",
        sessionMode: "workspace-write",
      }),
    ).not.toBe(
      codexThreadConfigKey({
        model: "gpt-5.4",
        reasoning: "high",
        sessionMode: "workspace-write",
      }),
    );
  });

  it("hides cloud access mode controls and explains full access", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "medium",
          sessionMode: "workspace-write",
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("gpt-5.4")).not.toBeNull();
    });

    expect(screen.queryByTitle("Change Codex access mode")).toBeNull();
    expect(screen.queryByText("Workspace write")).toBeNull();
    expect(screen.queryByText("Read only")).toBeNull();

    fireEvent.click(screen.getByText("Codex"));
    fireEvent.click(
      screen.getByRole("button", { name: "Help: Full project access" }),
    );
    expect(document.body.textContent).toContain(
      "Codex has full access to this project",
    );
    expect(screen.queryByText("Read only")).toBeNull();
    expect(actions.setCodexConfig).not.toHaveBeenCalled();
  });

  it("uses separate compact-mode targets for settings and expanding controls", async () => {
    window.localStorage.setItem("cocalc.chat.codexControlsCollapsed", "1");

    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    const { unmount } = render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "medium",
          sessionMode: "workspace-write",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    expect(screen.getByText("Runtime")).toBeTruthy();
    unmount();
    window.localStorage.setItem("cocalc.chat.codexControlsCollapsed", "1");

    render(
      <CodexConfigButton
        threadKey="thread-2"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "medium",
          sessionMode: "workspace-write",
        }}
      />,
    );

    fireEvent.click(screen.getByLabelText("Expand Codex controls"));

    await waitFor(() => {
      expect(screen.getByText("gpt-5.4")).toBeTruthy();
    });
    expect(screen.queryByTitle("Change Codex access mode")).toBeNull();
  });

  it("collapses expanded controls from the in-pill chevron without opening settings", async () => {
    const actions = {
      getCodexConfig: jest.fn(() => undefined),
      setCodexConfig: jest.fn(),
    } as any;

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={actions}
        threadConfig={{
          model: "gpt-5.4",
          reasoning: "medium",
          sessionMode: "workspace-write",
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("gpt-5.4")).toBeTruthy();
    });

    fireEvent.click(screen.getByLabelText("Hide Codex controls"));

    expect(screen.queryByText("Codex configuration for this chat")).toBeNull();
    expect(screen.getByLabelText("Expand Codex controls")).toBeTruthy();
  });

  it("omits the obsolete external usage link from payment settings", async () => {
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("ChatGPT")).not.toBeNull();
    });
    fireEvent.click(screen.getByText("ChatGPT"));

    expect(screen.queryByText("Open ChatGPT Codex Usage")).toBeNull();
  });

  it("shows compact ChatGPT usage in the settings summary", async () => {
    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    fireEvent.click(screen.getByRole("button", { name: "Help: Runtime" }));

    await waitFor(() => {
      expect(getCodexUsageStatus).toHaveBeenCalledWith({
        project_id: "project-1",
        include_models: true,
        refresh_models: false,
        timeout: 60_000,
      });
      expect(
        screen.getByText("compact usage meters usage loaded"),
      ).toBeTruthy();
    });
    expect(screen.getByText("Runtime")).toBeTruthy();
  });

  it("shows cached compact ChatGPT usage while refreshing live usage", async () => {
    let resolveLiveUsage: (status: unknown) => void = () => {};
    const liveUsagePromise = new Promise((resolve) => {
      resolveLiveUsage = resolve;
    });
    getCodexUsageStatus.mockReturnValue(liveUsagePromise);
    writeCachedCodexUsageStatus({
      status: {
        available: true,
        checkedAt: "2026-06-20T00:00:00.000Z",
        paymentSource: {
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        },
        rateLimits: {
          rateLimits: {
            primary: {
              usedPercent: 42,
              windowDurationMins: 300,
            },
          },
        },
      } as any,
    });

    render(
      <CodexConfigButton
        threadKey="thread-1"
        chatPath="foo.chat"
        projectId="project-1"
        actions={
          {
            getCodexConfig: jest.fn(() => undefined),
            setCodexConfig: jest.fn(),
          } as any
        }
        threadConfig={null}
        paymentSource={{
          source: "subscription",
          hasSubscription: true,
          hasProjectApiKey: false,
          hasAccountApiKey: false,
          hasSiteApiKey: false,
          sharedHomeMode: "disabled",
        }}
      />,
    );

    fireEvent.click(screen.getByText("Codex"));
    fireEvent.click(screen.getByRole("button", { name: "Help: Runtime" }));

    await waitFor(() => {
      expect(
        screen.getByText("compact usage meters usage loaded stale updating"),
      ).toBeTruthy();
    });

    resolveLiveUsage({ available: true, fresh: true });

    await waitFor(() => {
      expect(
        screen.getByText("compact usage meters usage loaded"),
      ).toBeTruthy();
    });
  });
});
