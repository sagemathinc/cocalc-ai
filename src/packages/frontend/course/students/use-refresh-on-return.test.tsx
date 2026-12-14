/** @jest-environment jsdom */

import { act, render } from "@testing-library/react";
import { useRefreshOnReturn } from "./use-refresh-on-return";

let noteRefreshed: () => void = () => {};

function Harness({
  enabled,
  refresh,
}: {
  enabled: boolean;
  refresh: () => void;
}) {
  ({ noteRefreshed } = useRefreshOnReturn({ enabled, refresh, minMs: 60_000 }));
  return null;
}

describe("useRefreshOnReturn", () => {
  afterEach(() => jest.useRealTimers());

  it("refreshes when the user comes back to the tab, at most once a minute", () => {
    jest.useFakeTimers();
    const refresh = jest.fn();
    render(<Harness enabled refresh={refresh} />);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(61_000);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does nothing while disabled or when the tab is hidden", () => {
    const refresh = jest.fn();
    const { rerender } = render(<Harness enabled={false} refresh={refresh} />);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(refresh).not.toHaveBeenCalled();
    const visibility = jest
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    rerender(<Harness enabled refresh={refresh} />);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).not.toHaveBeenCalled();
    visibility.mockRestore();
  });
});

it("a fetch that just ran (e.g. on mount) suppresses the next return refetch", () => {
  const refresh = jest.fn();
  render(<Harness enabled refresh={refresh} />);
  noteRefreshed();
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(refresh).not.toHaveBeenCalled();
});
