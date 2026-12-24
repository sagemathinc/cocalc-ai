import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CodexCredentialsPanel,
  CodexUsageMeters,
  reconcileCredentialOrder,
  scrollCodexCredentialsModalToTop,
  sortCredentialIdsByLastUsed,
} from "./codex-credentials-panel";
import {
  readCachedCodexModelCatalog,
  writeCachedCodexModelCatalog,
} from "./codex-usage";
import { encodeRuntimeSponsorDenial } from "@cocalc/util/runtime-sponsor-denial";

const getCodexPaymentSource = jest.fn();
const getCodexUsageStatus = jest.fn();
const codexDeviceAuthStart = jest.fn();
const codexDeviceAuthStatus = jest.fn();
const codexDeviceAuthCancel = jest.fn();
const getCodexCredentialSelectionCapability = jest.fn();
const mockClipboardWriteText = jest.fn();
const listExternalCredentials = jest.fn();
const updateCodexSubscriptionLabel = jest.fn();
const revokeExternalCredential = jest.fn();
const codexUploadAuthFileV2 = jest.fn();
let mockLite = true;
let mockRunQuota: unknown = undefined;
const ensureProjectRunningForCodex = jest.fn();

describe("Codex subscription credential ordering", () => {
  const older = {
    id: "older",
    updated: new Date("2026-09-19T02:00:00Z"),
    last_used: new Date("2026-09-18T12:00:00Z"),
  } as any;
  const newer = {
    id: "newer",
    updated: new Date("2026-09-18T12:00:00Z"),
    last_used: new Date("2026-09-19T01:00:00Z"),
  } as any;

  it("sorts an expanded table by last use rather than label update time", () => {
    expect(sortCredentialIdsByLastUsed([older, newer])).toEqual([
      "newer",
      "older",
    ]);
  });

  it("preserves the visible order across refreshed row data", () => {
    expect(
      reconcileCredentialOrder(["older", "newer"], [newer, older]),
    ).toEqual(["older", "newer"]);
  });
});

describe("Codex credential modal scrolling", () => {
  it("scrolls only the modal containing the credential panel", () => {
    const modalBody = document.createElement("div");
    modalBody.className = "ant-modal-body";
    const root = document.createElement("div");
    modalBody.appendChild(root);
    const scrollTo = jest.fn();
    modalBody.scrollTo = scrollTo;

    scrollCodexCredentialsModalToTop(root);

    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
  });
});

jest.mock("antd", () => {
  const Button = ({ children, disabled, href, loading, onClick }: any) =>
    href ? (
      <a href={href}>{children}</a>
    ) : (
      <button type="button" disabled={disabled || loading} onClick={onClick}>
        {children}
      </button>
    );
  const Div = ({ children, message, title, description }: any) => (
    <div>
      {title}
      {message}
      {description}
      {children}
    </div>
  );
  const Collapse = ({
    activeKey,
    children,
    defaultActiveKey,
    items,
    onChange,
  }: any) => {
    const keyValue = activeKey ?? defaultActiveKey ?? [];
    const activeKeys = Array.isArray(keyValue) ? keyValue : [keyValue];
    return (
      <div>
        {items?.map((item: any) => {
          const active = activeKeys.includes(item.key);
          return (
            <div key={item.key}>
              <button
                type="button"
                aria-expanded={active}
                onClick={() => {
                  const nextKeys = active
                    ? activeKeys.filter((key: string) => key !== item.key)
                    : [...activeKeys, item.key];
                  onChange?.(nextKeys);
                }}
              >
                {item.label}
              </button>
              {active ? item.children : null}
            </div>
          );
        })}
        {children}
      </div>
    );
  };
  const TextArea = ({ value }: any) => <div>{value}</div>;
  const Input = ({ size: _size, onPressEnter, ...props }: any) => (
    <input
      {...props}
      onKeyDown={(event) => {
        if (event.key === "Enter") onPressEnter?.(event);
      }}
    />
  );
  Input.TextArea = TextArea;
  const Progress = ({ percent }: any) => (
    <div role="progressbar" aria-valuenow={percent} />
  );
  const Select = ({
    "aria-label": ariaLabel,
    onChange,
    options,
    value,
  }: any) => (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    >
      {options?.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
  return {
    Alert: Div,
    Button,
    Collapse,
    Input,
    Popconfirm: Div,
    Progress,
    Select,
    Space: Div,
    Table: ({ footer, dataSource, columns }: any) => (
      <div>
        <table>
          <tbody>
            {dataSource.map((row: any) => (
              <tr key={row.id}>
                {columns.map((column: any) => (
                  <td key={column.key}>{column.render(undefined, row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {footer?.()}
      </div>
    ),
    Tag: Div,
    Typography: {
      Text: ({ children, style }: any) => <span style={style}>{children}</span>,
    },
    message: { error: jest.fn(), success: jest.fn() },
  };
});

jest.mock("@cocalc/frontend/antd-bootstrap", () => ({
  Panel: ({ children }: any) => <div>{children}</div>,
}));

jest.mock("@cocalc/frontend/chat/codex-submit-preflight", () => ({
  ensureProjectRunningForCodex: (...args: any[]) =>
    ensureProjectRunningForCodex(...args),
}));

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: {},
  useAsyncEffect: (fn: any, deps: any[]) => {
    const React = require("react");
    React.useEffect(() => {
      let mounted = true;
      void fn(() => mounted);
      return () => {
        mounted = false;
      };
    }, deps);
  },
  useTypedRedux: () => undefined,
}));

jest.mock("@cocalc/frontend/components", () => ({
  Icon: () => null,
  Loading: () => <div>loading</div>,
}));

jest.mock("@cocalc/frontend/components/password", () => () => null);
jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  FreshAuthModal: () => <div data-testid="fresh-auth-modal" />,
  useFreshAuthAction: () => ({
    freshAuthModalProps: {},
    runFreshAuthAction: async (action: () => Promise<void>) => {
      await action();
      return true;
    },
  }),
}));
jest.mock("@cocalc/frontend/components/time-ago", () => ({
  TimeAgo: ({ date }: any) => (
    <span>{date instanceof Date ? "time-ago-date" : "time-ago"}</span>
  ),
}));
jest.mock("@cocalc/frontend/lite", () => ({
  get lite() {
    return mockLite;
  },
}));
jest.mock("@cocalc/frontend/project/use-project-run-quota", () => ({
  useProjectRunQuota: () => ({ runQuota: mockRunQuota }),
}));
jest.mock("@cocalc/frontend/projects/select-project", () => ({
  SelectProject: () => null,
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        projects: {
          codexUploadAuthFileV2: (...args: any[]) =>
            codexUploadAuthFileV2(...args),
          codexDeviceAuthStart: (...args: any[]) =>
            codexDeviceAuthStart(...args),
          codexDeviceAuthStartV2: (...args: any[]) =>
            codexDeviceAuthStart(...args),
          codexDeviceAuthStatus: (...args: any[]) =>
            codexDeviceAuthStatus(...args),
          codexDeviceAuthCancel: (...args: any[]) =>
            codexDeviceAuthCancel(...args),
          getCodexCredentialSelectionCapability: (...args: any[]) =>
            getCodexCredentialSelectionCapability(...args),
        },
        system: {
          listExternalCredentials: (...args: any[]) =>
            listExternalCredentials(...args),
          updateCodexSubscriptionLabel: (...args: any[]) =>
            updateCodexSubscriptionLabel(...args),
          revokeExternalCredential: (...args: any[]) =>
            revokeExternalCredential(...args),
          getCodexPaymentSource: (...args: any[]) =>
            getCodexPaymentSource(...args),
          getCodexUsageStatus: (...args: any[]) => getCodexUsageStatus(...args),
          getOpenAiApiKeyStatus: async () => ({}),
        },
      },
    },
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("CodexCredentialsPanel", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    mockLite = true;
    mockRunQuota = undefined;
    window.localStorage.clear();
    listExternalCredentials.mockResolvedValue([]);
    updateCodexSubscriptionLabel.mockResolvedValue({ updated: true });
    getCodexCredentialSelectionCapability.mockResolvedValue({
      version: 2,
      credentialLifecycle: true,
    });
    ensureProjectRunningForCodex.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: mockClipboardWriteText },
    });
  });

  it("lists Lite subscriptions and supports keyboard Add and targeted reconnect", async () => {
    const user = userEvent.setup();
    const rows = ["Personal", "Work"].map((label, i) => ({
      id: `credential-${i}`,
      metadata: { label },
      updated: new Date(),
    }));
    listExternalCredentials.mockResolvedValue(rows);
    getCodexPaymentSource.mockResolvedValue({
      source: "subscription",
      credentialId: rows[0].id,
      subscriptions: rows.map((row) => ({
        id: row.id,
        label: row.metadata.label,
      })),
    });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      reason: "Not checked",
    });
    codexDeviceAuthStart.mockResolvedValue({
      id: "login",
      state: "failed",
      output: "",
    });
    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);
    const toggle = await screen.findByRole("button", {
      name: "Codex subscription credentials (2)",
    });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const work = screen.getByRole("row", { name: /Work/ });
    const reconnect = within(work).getByRole("button", { name: "Reconnect" });
    reconnect.focus();
    expect(document.activeElement).toBe(reconnect);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(codexDeviceAuthStart).toHaveBeenLastCalledWith({
        project_id: "project-1",
        credential_id: "credential-1",
      }),
    );
    const add = screen.getByRole("button", { name: "Add" });
    add.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(codexDeviceAuthStart).toHaveBeenLastCalledWith({
        project_id: "project-1",
        create: true,
      }),
    );
    expect(listExternalCredentials).toHaveBeenCalledWith({
      provider: "openai",
      kind: "codex-subscription-auth-json",
      scope: "account",
    });
  });

  it("saves a Lite subscription label on keyboard blur", async () => {
    const user = userEvent.setup();
    listExternalCredentials.mockResolvedValue([
      {
        id: "credential-a",
        metadata: { label: "Personal" },
        updated: new Date(),
      },
    ]);
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);
    const toggle = await screen.findByRole("button", {
      name: "Codex subscription credentials (1)",
    });
    toggle.focus();
    await user.keyboard("{Enter}");
    const label = screen.getByRole("textbox", {
      name: "Label for ChatGPT subscription",
    });
    label.focus();
    expect(document.activeElement).toBe(label);
    await user.clear(label);
    await user.type(label, "Office");
    await user.tab();
    await waitFor(() =>
      expect(updateCodexSubscriptionLabel).toHaveBeenCalledWith({
        id: "credential-a",
        label: "Office",
      }),
    );
    expect(document.activeElement).not.toBe(label);
  });

  it.each(["Add", "Reconnect"])(
    "preserves %s intent through the auth-file fallback with an existing default",
    async (action) => {
      const user = userEvent.setup();
      const row = {
        id: "credential-a",
        metadata: { label: "Personal" },
        updated: new Date(),
      };
      listExternalCredentials.mockResolvedValue([row]);
      getCodexPaymentSource.mockResolvedValue({
        source: "subscription",
        credentialId: row.id,
        subscriptions: [{ id: row.id, label: "Personal" }],
      });
      getCodexUsageStatus.mockResolvedValue({ available: false });
      codexDeviceAuthStart.mockRejectedValueOnce(
        new Error("Device login unavailable; use upload"),
      );
      codexUploadAuthFileV2.mockResolvedValue({
        ok: true,
        bytes: 100,
        credentialId: action === "Add" ? "credential-b" : row.id,
      });
      const onSubscriptionConnected = jest.fn();
      render(
        <CodexCredentialsPanel
          embedded
          defaultProjectId="project-1"
          onSubscriptionConnected={onSubscriptionConnected}
        />,
      );
      const toggle = await screen.findByRole("button", {
        name: "Codex subscription credentials (1)",
      });
      toggle.focus();
      await user.keyboard("{Enter}");
      const mutation = screen.getByRole("button", {
        name: action,
        exact: true,
      });
      mutation.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(codexDeviceAuthStart).toHaveBeenCalled());
      await user.click(
        screen.getByRole("button", {
          name: "Advanced ChatGPT sign-in options",
        }),
      );
      const uploadButton = screen.getByRole("button", {
        name: "Upload local auth.json",
      });
      uploadButton.focus();
      expect(document.activeElement).toBe(uploadButton);
      const file = new File(['{"tokens":{}}'], "auth.json", {
        type: "application/json",
      });
      Object.defineProperty(file, "text", {
        value: async () => '{"tokens":{}}',
      });
      await user.upload(screen.getByLabelText("ChatGPT auth.json file"), file);
      await waitFor(() =>
        expect(codexUploadAuthFileV2).toHaveBeenCalledWith({
          project_id: "project-1",
          filename: "auth.json",
          content: '{"tokens":{}}',
          ...(action === "Add" ? { create: true } : { credential_id: row.id }),
        }),
      );
      expect(await screen.findByText(/Auth file uploaded/)).toBeTruthy();
      expect(onSubscriptionConnected.mock.calls).toEqual([
        [action === "Add" ? "credential-b" : row.id],
      ]);
    },
  );

  it("explains the project requirement instead of disabling ChatGPT sign-in", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "none" });

    render(<CodexCredentialsPanel embedded />);

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    const signIn = screen.getByText(
      "Sign in with ChatGPT",
    ) as HTMLButtonElement;
    expect(signIn.disabled).toBe(false);
    expect(
      screen.getByText(/Device sign-in needs a project to run Codex/),
    ).toBeTruthy();

    await act(async () => {
      signIn.click();
    });

    expect(
      screen.getByText(
        "No project available. Create or open a project, then retry.",
      ),
    ).toBeTruthy();
    expect(codexDeviceAuthStart).not.toHaveBeenCalled();
  });

  it("clears the previous payment source label immediately when the project changes", async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    getCodexPaymentSource
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      account: {
        account: {
          type: "chatgpt",
          email: "user@example.com",
          planType: "pro",
        },
      },
      rateLimits: {
        rateLimits: {
          primary: { usedPercent: 42, windowDurationMins: 300 },
          secondary: {
            usedPercent: 7,
            windowDurationMins: 10_080,
            resetsAt: 1_800_000_000,
          },
        },
      },
    });

    const { rerender } = render(
      <CodexCredentialsPanel embedded defaultProjectId="project-1" />,
    );

    await act(async () => {
      first.resolve({ source: "subscription" });
      await first.promise;
    });

    await waitFor(() => {
      expect(screen.getAllByText("ChatGPT Plan").length).toBeGreaterThan(0);
      expect(screen.getByText("Current Codex payment source:")).toBeTruthy();
      expect(screen.queryByText("Open ChatGPT Codex Usage")).toBeNull();
      expect(screen.queryByText("user@example.com")).toBeNull();
      expect(screen.getByText("5-hour limit")).toBeTruthy();
      expect(screen.getByText("58%")).toBeTruthy();
      expect(screen.getAllByText("Remaining").length).toBeGreaterThan(0);
      expect(screen.getByText("7-day limit")).toBeTruthy();
      expect(screen.getByText("93%")).toBeTruthy();
      expect(screen.getByText("time-ago-date")).toBeTruthy();
    });

    rerender(<CodexCredentialsPanel embedded defaultProjectId="project-2" />);

    await waitFor(() => {
      expect(screen.queryByText("Current Codex payment source:")).toBeNull();
      expect(screen.getByText("loading")).toBeTruthy();
    });

    await act(async () => {
      second.resolve({ source: "none" });
      await second.promise;
    });

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });
  });

  it("shows a visible reauth CTA for stale ChatGPT subscriptions", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason:
        "account/rateLimits/read: codex account authentication required to read rate limits",
    });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      verificationUrl: "https://chatgpt.com/device",
      userCode: "ABCD-EFGH",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Refresh your ChatGPT sign-in")).toBeTruthy();
      expect(screen.getByText("Sign-in needs refresh")).toBeTruthy();
      expect(screen.queryByText("Connect Codex with ChatGPT")).toBeNull();
      expect(screen.getByText("Sign in again with ChatGPT")).toBeTruthy();
      expect(
        screen.getByText((text) =>
          text.includes("could not authenticate the stored ChatGPT sign-in"),
        ),
      ).toBeTruthy();
      expect(
        screen.queryByText((text) => text.includes("account/rateLimits/read")),
      ).toBeNull();
    });

    await act(async () => {
      screen.getByText("Sign in again with ChatGPT").click();
    });

    expect(codexDeviceAuthStart).toHaveBeenCalledWith({
      project_id: "project-1",
      create: true,
    });
    expect(getCodexCredentialSelectionCapability).toHaveBeenCalledWith({
      project_id: "project-1",
    });
    await waitFor(() => {
      expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
    });
  });

  it("gives up a sign-in still waiting for its code when the panel closes", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "codex account authentication required to read rate limits",
    });
    codexDeviceAuthCancel.mockResolvedValue(true);
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      verificationUrl: "https://chatgpt.com/device",
      userCode: "ABCD-EFGH",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });
    const { unmount } = render(
      <CodexCredentialsPanel embedded defaultProjectId="project-1" />,
    );
    await act(async () => {
      (await screen.findByText(/^Sign in (again )?with ChatGPT$/)).click();
    });
    await screen.findByText("ABCD-EFGH");
    expect(codexDeviceAuthCancel).not.toHaveBeenCalled();

    unmount();
    await waitFor(() => expect(codexDeviceAuthCancel).toHaveBeenCalled());
    expect(codexDeviceAuthCancel).toHaveBeenCalledWith({
      project_id: "project-1",
      id: "auth-1",
    });
  });

  it("does not cancel anything when the panel closes without a pending sign-in", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "codex account authentication required to read rate limits",
    });
    const { unmount } = render(
      <CodexCredentialsPanel embedded defaultProjectId="project-1" />,
    );
    await screen.findByText(/^Sign in (again )?with ChatGPT$/);
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(codexDeviceAuthCancel).not.toHaveBeenCalled();
  });

  it("reports the subscription signed in to by code, once", async () => {
    jest.useFakeTimers();
    getCodexPaymentSource.mockResolvedValue({
      source: "none",
      subscriptions: [],
    });
    const status = {
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    };
    codexDeviceAuthStart.mockResolvedValue({ ...status, state: "pending" });
    codexDeviceAuthStatus.mockResolvedValue({ ...status, state: "pending" });
    const onSubscriptionConnected = jest.fn();
    render(
      <CodexCredentialsPanel
        embedded
        defaultProjectId="project-1"
        onSubscriptionConnected={onSubscriptionConnected}
      />,
    );
    await act(async () => {});
    await act(async () => {
      screen.getByRole("button", { name: "Sign in with ChatGPT" }).click();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
    });
    expect(codexDeviceAuthStatus).toHaveBeenCalled();
    expect(onSubscriptionConnected).not.toHaveBeenCalled();
    // Two checks on their way at once both see that it is done.
    const done = deferred<any>();
    codexDeviceAuthStatus.mockReturnValue(done.promise);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3200);
    });
    await act(async () => {
      done.resolve({
        ...status,
        state: "completed",
        syncedToRegistry: true,
        credentialId: "credential-new",
      });
    });
    expect(onSubscriptionConnected.mock.calls).toEqual([["credential-new"]]);
  });

  it("one button copies the code and opens ChatGPT, then says what it is waiting for", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "codex account authentication required to read rate limits",
    });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      verificationUrl: "https://chatgpt.com/device",
      userCode: "ABCD-EFGH",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });
    const open = jest.spyOn(window, "open").mockReturnValue(null);
    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);
    await waitFor(() =>
      expect(screen.getByText("Sign in again with ChatGPT")).toBeTruthy(),
    );
    await act(async () => {
      screen.getByText("Sign in again with ChatGPT").click();
    });
    const button = await screen.findByRole("button", {
      name: "Copy code and open ChatGPT sign-in",
    });
    expect(screen.queryByText(/Waiting for you to approve/)).toBeNull();
    await act(async () => {
      button.click();
    });
    expect(open).toHaveBeenCalledWith(
      "https://chatgpt.com/device",
      "_blank",
      "noopener",
    );
    expect(
      screen.getByText(/Waiting for you to approve on OpenAI/),
    ).toBeTruthy();
    open.mockRestore();
  });

  it("does not start sign-in on a host without credential lifecycle support", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      paymentSource: { source: "subscription" },
      reason: "authentication required",
    });
    getCodexCredentialSelectionCapability.mockResolvedValue({ version: 1 });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    fireEvent.click(await screen.findByText("Sign in again with ChatGPT"));

    await screen.findByText((text) =>
      text.includes("must be updated before ChatGPT subscriptions"),
    );
    expect(codexDeviceAuthStart).not.toHaveBeenCalled();
  });

  it("starts the project before ChatGPT sign-in", async () => {
    // Sign-in runs Codex in the project's root filesystem, which a project
    // that has never started does not have yet.
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      paymentSource: { source: "subscription" },
      reason: "authentication required",
    });
    codexDeviceAuthStart.mockResolvedValue({ id: "auth-1", state: "pending" });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    fireEvent.click(await screen.findByText("Sign in again with ChatGPT"));

    await waitFor(() => expect(codexDeviceAuthStart).toHaveBeenCalled());
    expect(ensureProjectRunningForCodex).toHaveBeenCalledWith(
      expect.objectContaining({ project_id: "project-1" }),
    );
    expect(
      ensureProjectRunningForCodex.mock.invocationCallOrder[0],
    ).toBeLessThan(codexDeviceAuthStart.mock.invocationCallOrder[0]);
  });

  it("explains a project that cannot start instead of starting sign-in", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      paymentSource: { source: "subscription" },
      reason: "authentication required",
    });
    ensureProjectRunningForCodex.mockRejectedValue(
      new Error("project did not start"),
    );

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    fireEvent.click(await screen.findByText("Sign in again with ChatGPT"));

    await screen.findByText((text) => text.includes("project did not start"));
    expect(codexDeviceAuthStart).not.toHaveBeenCalled();
  });

  it("explains how to recover when starting device auth times out", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason:
        "account/rateLimits/read: codex account authentication required to read rate limits",
    });
    codexDeviceAuthStart.mockRejectedValue(
      new Error("Request timed out after 60 seconds"),
    );

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Sign in again with ChatGPT")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("Sign in again with ChatGPT"));

    await waitFor(() => {
      expect(
        screen.getByText((text) =>
          text.includes("CoCalc will not retry automatically"),
        ),
      ).toBeTruthy();
    });
    expect(codexDeviceAuthStart).toHaveBeenCalledTimes(1);
  });

  it("does not call an unverified stored credential connected", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "Live usage check timed out",
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Connection not verified")).toBeTruthy();
      expect(
        screen.getByText("Could not verify your ChatGPT sign-in"),
      ).toBeTruthy();
      expect(screen.queryByText("ChatGPT is connected")).toBeNull();
    });
  });

  it("says a project without internet access cannot use a ChatGPT plan, and how to upgrade", async () => {
    mockLite = false;
    mockRunQuota = { network: false };
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "Live usage check timed out",
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(
        screen.getByText(/^This project has no internet access/),
      ).toBeTruthy();
    });
    const upgrade = screen.getByText("Upgrade your membership");
    expect(upgrade.closest("a")?.getAttribute("href")).toMatch(
      /\/settings\/membership$/,
    );
  });

  it("does not show the no-internet notice when the project has internet access", async () => {
    mockLite = false;
    mockRunQuota = { network: true };
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason: "Live usage check timed out",
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Connection not verified")).toBeTruthy();
    });
    expect(
      screen.queryByText(/^This project has no internet access/),
    ).toBeNull();
  });

  it("explains sponsored-slot denial without exposing its raw payload or suggesting sign-in", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockRejectedValue(
      new Error(
        encodeRuntimeSponsorDenial({
          code: "runtime_sponsor_slots_exhausted",
          sponsor_account_id: "sponsor-1",
          limit: 2,
          current: 3,
          active_projects: [],
        }),
      ),
    );

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    expect(
      await screen.findByText("Start the project to check Codex usage"),
    ).toBeTruthy();
    expect(screen.getByText(/has no free running-project slots/)).toBeTruthy();
    expect(screen.queryByText(/COCALC_RUNTIME_SPONSOR_DENIAL/)).toBeNull();
    expect(
      screen.queryByText("Could not verify your ChatGPT sign-in"),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Sign in again with ChatGPT" }),
    ).toBeNull();
  });

  it("explains how to recover when the installed Codex is too old", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus.mockResolvedValue({
      available: false,
      checkedAt: "2026-06-10T00:00:00.000Z",
      paymentSource: { source: "subscription" },
      reason:
        "codex app-server exited unexpectedly: Error: Unknown feature flag: background_paginated_rollout_migration",
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(
        screen.getByText(
          "CoCalc Plus must be upgraded to update Codex. Upgrade and restart CoCalc Plus, then try again.",
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/Unknown feature flag/)).toBeNull();
  });

  it("refreshes Codex usage without reloading the whole payment panel", async () => {
    const refreshedUsage = deferred<any>();
    getCodexPaymentSource.mockResolvedValue({ source: "subscription" });
    getCodexUsageStatus
      .mockResolvedValueOnce({
        available: true,
        checkedAt: "2026-06-10T00:00:00.000Z",
        paymentSource: { source: "subscription" },
        account: {
          account: {
            type: "chatgpt",
            email: "user@example.com",
            planType: "pro",
          },
        },
        rateLimits: {
          rateLimits: {
            primary: { usedPercent: 42, windowDurationMins: 300 },
            secondary: { usedPercent: 7, windowDurationMins: 10_080 },
          },
        },
      })
      .mockReturnValueOnce(refreshedUsage.promise);

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("5-hour limit")).toBeTruthy();
      expect(screen.getByText("58%")).toBeTruthy();
      expect(screen.getByText("7-day limit")).toBeTruthy();
      expect(screen.getByText("93%")).toBeTruthy();
    });
    expect(getCodexPaymentSource).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.getByText("Refresh usage").click();
      await Promise.resolve();
    });

    expect(getCodexPaymentSource).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("loading")).toBeNull();
    expect(screen.getByText("58%")).toBeTruthy();

    await act(async () => {
      refreshedUsage.resolve({
        available: true,
        checkedAt: "2026-06-10T00:00:01.000Z",
        paymentSource: { source: "subscription" },
        account: {
          account: {
            type: "chatgpt",
            email: "user@example.com",
            planType: "pro",
          },
        },
        rateLimits: {
          rateLimits: {
            primary: { usedPercent: 43, windowDurationMins: 300 },
            secondary: { usedPercent: 8, windowDurationMins: 10_080 },
          },
        },
      });
      await refreshedUsage.promise;
    });

    await waitFor(() => {
      expect(screen.getByText("57%")).toBeTruthy();
      expect(screen.getByText("92%")).toBeTruthy();
    });
  });

  it("clears stale device auth state when the project changes", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });

    const { rerender } = render(
      <CodexCredentialsPanel embedded defaultProjectId="project-1" />,
    );

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    await waitFor(() => {
      expect(
        screen.getByText((text) =>
          text.includes("Finish signing in with ChatGPT"),
        ),
      ).toBeTruthy();
    });

    rerender(<CodexCredentialsPanel embedded defaultProjectId="project-2" />);

    await waitFor(() => {
      expect(
        screen.queryByText((text) =>
          text.includes("Finish signing in with ChatGPT"),
        ),
      ).toBeNull();
      expect(screen.getByText("loading")).toBeTruthy();
    });
  });

  it("notifies parent state when device auth completes", async () => {
    jest.useFakeTimers();
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });
    codexDeviceAuthStatus.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      create: true,
      registryCreated: false,
      codexHome: "/tmp/.codex",
      state: "completed",
      output: "",
      startedAt: 1,
      updatedAt: 2,
    });
    const onPaymentSourceChanged = jest.fn();
    writeCachedCodexModelCatalog({
      projectId: "project-1",
      runtimeVersion: "tools-v1",
      subscriptionRevision: "subscription-v1",
      models: [
        {
          model: "old-account-model",
          displayName: "Old account model",
          description: "Must be invalidated after sign-in.",
          reasoning: [],
          serviceTiers: [],
        },
      ],
    });

    render(
      <CodexCredentialsPanel
        embedded
        defaultProjectId="project-1"
        onPaymentSourceChanged={onPaymentSourceChanged}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    await waitFor(() => {
      expect(
        screen.getByText((text) =>
          text.includes("Finish signing in with ChatGPT"),
        ),
      ).toBeTruthy();
    });

    await act(async () => {
      jest.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(onPaymentSourceChanged).toHaveBeenCalled();
      expect(
        screen.getByText((text) =>
          text.includes("Existing ChatGPT subscription refreshed"),
        ),
      ).toBeTruthy();
      expect(
        screen.getByText((text) =>
          text.includes("sign in to a different ChatGPT account"),
        ),
      ).toBeTruthy();
    });
    expect(
      readCachedCodexModelCatalog({
        projectId: "project-1",
        runtimeVersion: "tools-v1",
        subscriptionRevision: "subscription-v1",
      }),
    ).toBeUndefined();
  });

  it("keeps polling and does not notify parent while device auth is syncing", async () => {
    jest.useFakeTimers();
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });
    codexDeviceAuthStatus
      .mockResolvedValueOnce({
        id: "auth-1",
        projectId: "project-1",
        accountId: "account-1",
        codexHome: "/tmp/.codex",
        state: "syncing",
        output: "",
        startedAt: 1,
        updatedAt: 2,
      })
      .mockResolvedValueOnce({
        id: "auth-1",
        projectId: "project-1",
        accountId: "account-1",
        codexHome: "/tmp/.codex",
        state: "completed",
        output: "",
        startedAt: 1,
        updatedAt: 3,
        syncedToRegistry: true,
      });
    const onPaymentSourceChanged = jest.fn();

    render(
      <CodexCredentialsPanel
        embedded
        defaultProjectId="project-1"
        onPaymentSourceChanged={onPaymentSourceChanged}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    await act(async () => {
      jest.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText(/Saving ChatGPT sign-in/)).toBeTruthy();
    });
    expect(onPaymentSourceChanged).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(onPaymentSourceChanged).toHaveBeenCalled();
    });
  });

  it("keeps advanced sign-in options closed when embedded sign-in starts", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      verificationUrl: "https://chatgpt.com/device",
      userCode: "ABCD-EFGH",
      output: "",
      startedAt: 1,
      updatedAt: 1,
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });
    expect(screen.queryByText("Start device login")).toBeNull();

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    await waitFor(() => {
      expect(screen.queryByText("Start device login")).toBeNull();
      expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
      expect(
        screen.getByText((text) =>
          text.includes("Finish signing in with ChatGPT"),
        ),
      ).toBeTruthy();
    });
  });

  it("shows the device login panel while waiting for the start RPC", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    const started = deferred<any>();
    codexDeviceAuthStart.mockReturnValue(started.promise);

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    expect(
      screen.getByText((text) =>
        text.includes("Getting your one-time sign-in code"),
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Start device login")).toBeNull();

    await act(async () => {
      started.resolve({
        id: "auth-1",
        projectId: "project-1",
        accountId: "account-1",
        codexHome: "/tmp/.codex",
        state: "pending",
        verificationUrl: "https://chatgpt.com/device",
        userCode: "ABCD-EFGH",
        output: "",
        startedAt: 1,
        updatedAt: 1,
      });
      await started.promise;
    });

    await waitFor(() => {
      expect(screen.getByText("ABCD-EFGH")).toBeTruthy();
    });
  });

  it("shows device login instructions parsed from raw Codex output", async () => {
    getCodexPaymentSource.mockResolvedValue({ source: "none" });
    codexDeviceAuthStart.mockResolvedValue({
      id: "auth-1",
      projectId: "project-1",
      accountId: "account-1",
      codexHome: "/tmp/.codex",
      state: "pending",
      output:
        "Open https://chatgpt.com/device and enter this one-time code\nWXYZ-1234",
      startedAt: 1,
      updatedAt: 1,
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    await waitFor(() => {
      expect(screen.getByText("Codex is not connected yet.")).toBeTruthy();
    });

    await act(async () => {
      screen.getByText("Sign in with ChatGPT").click();
    });

    await waitFor(() => {
      expect(screen.getByText("WXYZ-1234")).toBeTruthy();
      expect(screen.getByText("Copy URL")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("1. Copy this one-time code"));
    await waitFor(() => {
      expect(mockClipboardWriteText).toHaveBeenCalledWith("WXYZ-1234");
    });
  });
  it("checks usage for the exact subscription selected by the user", async () => {
    getCodexPaymentSource.mockResolvedValue({
      source: "subscription",
      hasSubscription: true,
      credentialId: "credential-a",
      subscriptions: [
        {
          id: "credential-a",
          label: "Normal",
          updatedAt: "2026-09-19T00:00:00Z",
        },
        {
          id: "credential-b",
          label: "Security review",
          updatedAt: "2026-09-19T00:00:00Z",
        },
      ],
    });
    getCodexUsageStatus.mockResolvedValue({
      available: true,
      checkedAt: "2026-09-19T00:00:00Z",
      paymentSource: { source: "subscription" },
    });

    render(<CodexCredentialsPanel embedded defaultProjectId="project-1" />);

    const selector = await screen.findByRole("combobox", {
      name: "Codex usage payment source",
    });
    await waitFor(() =>
      expect(getCodexUsageStatus).toHaveBeenCalledWith(
        expect.objectContaining({ credential_id: "credential-a" }),
      ),
    );

    fireEvent.change(selector, {
      target: { value: "subscription:credential-b" },
    });
    await waitFor(() =>
      expect(getCodexUsageStatus).toHaveBeenLastCalledWith(
        expect.objectContaining({ credential_id: "credential-b" }),
      ),
    );
  });
});

describe("CodexUsageMeters", () => {
  it("shows compact reset times in the top-right card row", () => {
    render(
      <CodexUsageMeters
        compact
        status={
          {
            rateLimits: {
              rateLimits: {
                primary: {
                  usedPercent: 42,
                  windowDurationMins: 300,
                  resetsAt: 1_800_000_000,
                },
                secondary: {
                  usedPercent: 7,
                  windowDurationMins: 10_080,
                  resetsAt: 1_800_000_001,
                },
              },
            },
          } as any
        }
      />,
    );

    expect(screen.getByText("5-hour limit")).toBeTruthy();
    expect(screen.getByText("58%")).toBeTruthy();
    expect(screen.getByText("7-day limit")).toBeTruthy();
    expect(screen.getByText("93%")).toBeTruthy();
    expect(screen.getByText("58%").style.whiteSpace).toBe("nowrap");
    expect(screen.getAllByText("time-ago-date")).toHaveLength(2);
  });

  it("marks cached compact usage as stale while it updates", () => {
    render(
      <CodexUsageMeters
        compact
        stale
        updating
        status={
          {
            rateLimits: {
              rateLimits: {
                primary: {
                  usedPercent: 42,
                  windowDurationMins: 300,
                  resetsAt: 1_800_000_000,
                },
              },
            },
          } as any
        }
      />,
    );

    expect(screen.getByText("5-hour limit")).toBeTruthy();
    expect(screen.getByText("58%")).toBeTruthy();
    expect(screen.getByLabelText("Updating Codex usage")).toBeTruthy();
    expect(screen.getByText("Updating...")).toBeTruthy();
  });
});
