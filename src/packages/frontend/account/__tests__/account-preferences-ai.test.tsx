import { render, screen } from "@testing-library/react";
import { AccountPreferencesAI } from "../account-preferences-ai";

const useTypedRedux = jest.fn();

jest.mock("@cocalc/frontend/app-framework", () => ({
  useTypedRedux: (...args: any[]) => useTypedRedux(...args),
}));

jest.mock("@cocalc/frontend/antd-bootstrap", () => ({
  Panel: ({ children, header }: any) => (
    <section>
      <h2>{header}</h2>
      {children}
    </section>
  ),
}));

jest.mock("antd", () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  Button: ({ children, onClick }: any) => (
    <button onClick={onClick}>{children}</button>
  ),
  Modal: ({ children, open }: any) => (open ? <div>{children}</div> : null),
  Typography: {
    Title: ({ children }: any) => <div>{children}</div>,
    Paragraph: ({ children }: any) => <div>{children}</div>,
  },
}));

let mockLite = false;
jest.mock("@cocalc/frontend/lite", () => ({
  get lite() {
    return mockLite;
  },
}));

jest.mock("../other-settings", () => ({
  OtherSettings: () => <div>OtherSettings</div>,
}));

jest.mock("../codex-credentials-panel", () => ({
  CodexCredentialsPanel: () => <div>CodexCredentialsPanel</div>,
}));

jest.mock("../codex-defaults-panel", () => ({
  CodexDefaultsPanel: () => <div>CodexDefaultsPanel</div>,
}));

jest.mock("../codex-subagent-concurrency", () => ({
  CodexSubagentConcurrencyField: () => <div>CodexSubagentConcurrencyField</div>,
}));

jest.mock("../codex-sessions-panel", () => ({
  __esModule: true,
  default: () => <div>CodexSessionsPanel</div>,
}));

jest.mock("../lite-ai-settings", () => ({
  __esModule: true,
  default: () => <div>LiteAISettings</div>,
}));

jest.mock("../agent-messaging-settings", () => ({
  AgentMessagingSettings: () => <div>Agent messaging controls</div>,
}));

jest.mock("../agent-memory-settings", () => ({
  AgentMemoryPanel: () => <div>Agent memory controls</div>,
}));
jest.mock("../agent-location-setting", () => ({
  AGENT_LOCATION_LABEL: "Let agents use my approximate location",
  AgentLocationSetting: () => <div>Agent location controls</div>,
}));

jest.mock("@cocalc/frontend/misc/ai-usage-status", () => ({
  AIUsageStatus: () => <div>AIUsageStatus</div>,
}));

describe("AccountPreferencesAI", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useTypedRedux.mockImplementation((store: string, key: string) => {
      if (store === "account" && key === "other_settings") {
        return {};
      }
      if (store === "account" && key === "stripe_customer") {
        return null;
      }
      if (store === "customize" && key === "platform_mode") {
        return "launchpad";
      }
      return undefined;
    });
  });

  it("offers the location switch in Lite too", () => {
    mockLite = true;
    try {
      render(<AccountPreferencesAI />);
      expect(screen.getByText("LiteAISettings")).toBeTruthy();
      expect(screen.getByText("Agent location controls")).toBeTruthy();
    } finally {
      mockLite = false;
    }
  });

  it("explains bring-your-own AI in non-lite AI preferences", () => {
    render(<AccountPreferencesAI />);

    expect(screen.getByText("Your AI subscription")).toBeTruthy();
    expect(
      screen.getByText(/AI in CoCalc uses your own subscription or API key/i),
    ).toBeTruthy();
    expect(screen.getByText(/Configure Claude Code/)).toBeTruthy();
    expect(screen.getByText("AIUsageStatus")).toBeTruthy();
    // Agent messaging controls moved to Settings > Connectors.
    expect(
      screen.queryByRole("heading", { name: "Agent messaging" }),
    ).toBeNull();
    expect(screen.queryByText("Agent messaging controls")).toBeNull();
    expect(
      screen.queryByRole("switch", { name: /agents|communication/i }),
    ).toBeNull();
  });
});
