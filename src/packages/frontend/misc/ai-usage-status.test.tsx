import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AIUsageStatus, CompactUsageBar } from "./ai-usage-status";

const mockOpenAccountSettings = jest.fn();
const mockGetAIUsage = jest.fn();

jest.mock("@cocalc/frontend/account/settings-routing", () => ({
  openAccountSettings: (...args) => mockOpenAccountSettings(...args),
}));

let mockIncludedAi = true;
jest.mock("./use-included-ai", () => ({
  useIncludedAiEnabled: () => mockIncludedAi,
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: { purchases: { getAIUsage: (...args) => mockGetAIUsage(...args) } },
    },
  },
}));
import { UI_COLORS } from "@cocalc/util/appearance-palette";

it.each([0, 50, 100])("states %s percent used explicitly", (used) => {
  render(
    <CompactUsageBar label="5h" window={{ window: "5h", used, limit: 100 }} />,
  );
  expect(screen.getByText(`${used}% used`)).toBeVisible();
  expect(screen.getByRole("meter", { name: "5h AI usage" })).toHaveAttribute(
    "aria-valuenow",
    `${used}`,
  );
  if (!used) {
    for (const segment of screen.getByRole("meter").children) {
      expect(segment).toHaveStyle({ background: UI_COLORS.inset });
    }
  }
});

it("does not label missing usage as zero", () => {
  render(<CompactUsageBar label="7d" />);
  expect(screen.getByText("Unavailable")).toBeVisible();
  expect(screen.queryByRole("meter")).toBeNull();
});

it("without included AI, says so and opens the AI settings page", async () => {
  mockGetAIUsage.mockResolvedValue({
    windows: [
      { window: "5h", used: 0, limit: 0 },
      { window: "7d", used: 0, limit: 0 },
    ],
  });
  render(<AIUsageStatus variant="full" showHelp={false} />);
  expect(
    await screen.findByText(
      /AI in CoCalc uses your own subscription or API key/,
    ),
  ).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Open AI settings" }),
  );
  expect(mockOpenAccountSettings).toHaveBeenCalledWith({ page: "ai" });
});

describe("follows the site's site-funded Codex setting", () => {
  const withAllowance = {
    windows: [
      { window: "5h", used: 10, limit: 100 },
      { window: "7d", used: 20, limit: 400 },
    ],
  };
  afterEach(() => {
    mockIncludedAi = true;
  });

  it("OFF: says AI is your own subscription, even with tier limits", async () => {
    mockIncludedAi = false;
    mockGetAIUsage.mockResolvedValue(withAllowance);
    render(<AIUsageStatus variant="full" showHelp={false} />);
    expect(
      await screen.findByText(
        /AI in CoCalc uses your own subscription or API key/,
      ),
    ).toBeVisible();
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("ON: shows the included usage", async () => {
    mockGetAIUsage.mockResolvedValue(withAllowance);
    render(<AIUsageStatus variant="full" showHelp={false} />);
    expect(await screen.findByText("5-hour limit")).toBeVisible();
    expect(
      screen.queryByText(/AI in CoCalc uses your own subscription or API key/),
    ).toBeNull();
  });
});
