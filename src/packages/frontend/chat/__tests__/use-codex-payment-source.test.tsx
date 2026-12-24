import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  invalidateCodexPaymentSources,
  useCodexPaymentSource,
} from "../use-codex-payment-source";
import { webapp_client } from "@cocalc/frontend/webapp-client";

jest.mock("@cocalc/frontend/lite", () => ({
  lite: false,
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        system: {
          getCodexPaymentSource: jest.fn(),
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

function TestComponent({
  projectId,
  preference,
}: {
  projectId?: string;
  preference?: "auto" | "subscription";
}) {
  const { paymentSource, error, loading, refresh } = useCodexPaymentSource({
    projectId,
    preference,
    enabled: true,
    pollMs: 60_000,
  });
  return (
    <div>
      <span data-testid="source">{paymentSource?.source ?? ""}</span>
      <span data-testid="error">{error}</span>
      <span data-testid="loading">{loading ? "yes" : "no"}</span>
      <button onClick={refresh}>refresh</button>
    </div>
  );
}

describe("useCodexPaymentSource", () => {
  const getCodexPaymentSourceMock = webapp_client.conat_client.hub.system
    .getCodexPaymentSource as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("clears the old project source while a new project is loading", async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    getCodexPaymentSourceMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { rerender } = render(<TestComponent projectId="project-1" />);

    await act(async () => {
      first.resolve({ source: "subscription" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("subscription");
    });

    rerender(<TestComponent projectId="project-2" />);

    expect(screen.getByTestId("source").textContent).toBe("");
    expect(screen.getByTestId("error").textContent).toBe("");

    await act(async () => {
      second.resolve({ source: "project-api-key" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("project-api-key");
    });
  });

  it("does not expose an old membership result while a subscription lookup is pending", async () => {
    const subscription = deferred<any>();
    getCodexPaymentSourceMock
      .mockResolvedValueOnce({ source: "site-api-key" })
      .mockReturnValueOnce(subscription.promise);
    const { rerender } = render(
      <TestComponent projectId="project-preference" preference="auto" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("site-api-key");
    });

    rerender(
      <TestComponent
        projectId="project-preference"
        preference="subscription"
      />,
    );
    expect(screen.getByTestId("source").textContent).toBe("");
    expect(screen.getByTestId("loading").textContent).toBe("yes");

    await act(async () => subscription.resolve({ source: "subscription" }));
    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("subscription");
    });
  });

  it("keeps the last known source during a transient refresh failure", async () => {
    getCodexPaymentSourceMock
      .mockResolvedValueOnce({ source: "subscription" })
      .mockRejectedValueOnce(new Error("network down"));

    render(<TestComponent projectId="project-transient" />);

    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("subscription");
    });

    await act(async () => {
      screen.getByRole("button", { name: "refresh" }).click();
    });

    await waitFor(() => {
      expect(screen.getByTestId("error").textContent).toContain("network down");
    });
    expect(screen.getByTestId("source").textContent).toBe("subscription");
  });

  it("reloads when something was connected, and drops an answer from before", async () => {
    const before = deferred<any>();
    getCodexPaymentSourceMock
      .mockReturnValueOnce(before.promise)
      .mockResolvedValueOnce({ source: "subscription" });
    render(<TestComponent projectId="project-connected" />);
    await act(async () => invalidateCodexPaymentSources());
    await waitFor(() => {
      expect(screen.getByTestId("source").textContent).toBe("subscription");
    });
    await act(async () => before.resolve({ source: "none" }));
    expect(screen.getByTestId("source").textContent).toBe("subscription");
    // Nor is it kept for the next chat that asks.
    cleanup();
    getCodexPaymentSourceMock.mockReturnValue(new Promise(() => {}));
    render(<TestComponent projectId="project-connected" />);
    expect(screen.getByTestId("source").textContent).toBe("subscription");
  });
});
