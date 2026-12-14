/** @jest-environment jsdom */

import { act, render } from "@testing-library/react";
import { useRef } from "react";
import {
  defaultFrameContext,
  FrameContext,
} from "@cocalc/frontend/frame-editors/frame-tree/frame-context";
import {
  isShownElement,
  useIsActiveInFrame,
  useRefreshOnReturn,
} from "./use-refresh-on-return";

let noteRefreshed: () => void = () => {};

function Harness({
  enabled,
  refresh,
  isActive,
}: {
  enabled: boolean;
  refresh: () => void;
  isActive?: () => boolean;
}) {
  ({ noteRefreshed } = useRefreshOnReturn({
    enabled,
    refresh,
    minMs: 60_000,
    isActive,
  }));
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

it("of several mounted panels (inactive tabs stay mounted), only the active one refreshes", () => {
  const active = jest.fn();
  const hiddenA = jest.fn();
  const hiddenB = jest.fn();
  render(
    <>
      <Harness enabled refresh={hiddenA} isActive={() => false} />
      <Harness enabled refresh={active} isActive={() => true} />
      <Harness enabled refresh={hiddenB} isActive={() => false} />
    </>,
  );
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(active).toHaveBeenCalledTimes(1);
  expect(hiddenA).not.toHaveBeenCalled();
  expect(hiddenB).not.toHaveBeenCalled();
});

it("after unmount or disable, focus and visibility events refresh nothing", () => {
  const refresh = jest.fn();
  const { rerender, unmount } = render(<Harness enabled refresh={refresh} />);
  rerender(<Harness enabled={false} refresh={refresh} />);
  act(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(refresh).not.toHaveBeenCalled();
  rerender(<Harness enabled refresh={refresh} />);
  unmount();
  act(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(refresh).not.toHaveBeenCalled();
});

it("isShownElement: false for a missing or detached element (jsdom has no layout)", () => {
  expect(isShownElement(null)).toBe(false);
  expect(isShownElement(document.createElement("div"))).toBe(false);
});

describe("useIsActiveInFrame: only the editor the user sees refetches", () => {
  // jsdom has no layout: treat an attached element as laid out
  let restore: () => void;
  beforeEach(() => {
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetParent",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get() {
        return this.isConnected ? this.parentNode : null;
      },
    });
    restore = () => {
      if (original) {
        Object.defineProperty(HTMLElement.prototype, "offsetParent", original);
      }
    };
  });
  afterEach(() => restore());

  function Panel({
    refresh,
    hidden,
  }: {
    refresh: () => void;
    hidden?: boolean;
  }) {
    const ref = useRef<HTMLDivElement>(null);
    const isActive = useIsActiveInFrame(ref);
    useRefreshOnReturn({ enabled: true, refresh, minMs: 60_000, isActive });
    return (
      <div ref={ref} style={hidden ? { visibility: "hidden" } : undefined} />
    );
  }

  function inFrame(isVisible: boolean, children) {
    return (
      <FrameContext.Provider value={{ ...defaultFrameContext, isVisible }}>
        {children}
      </FrameContext.Provider>
    );
  }

  it("a course file in an inactive or background tab (FrameContext isVisible false) doesn't refetch", () => {
    const background = jest.fn();
    const visible = jest.fn();
    render(
      <>
        {inFrame(false, <Panel refresh={background} />)}
        {inFrame(true, <Panel refresh={visible} />)}
      </>,
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(background).not.toHaveBeenCalled();
    expect(visible).toHaveBeenCalledTimes(1);
  });

  it("an element under visibility:hidden doesn't refetch", () => {
    const refresh = jest.fn();
    render(inFrame(true, <Panel refresh={refresh} hidden />));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});
