/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { type RefObject, useCallback, useEffect, useRef } from "react";
import { useFrameContext } from "@cocalc/frontend/frame-editors/frame-tree/frame-context";

// Calls refresh when the user comes back to this browser tab or window (it
// regains focus or becomes visible), at most once every minMs.  For data that
// changes outside this page, e.g. a course's payment status, which changes
// when a student buys a membership or gets a seat elsewhere.
export function useRefreshOnReturn({
  enabled,
  refresh,
  minMs,
  isActive,
  deps = [],
}: {
  enabled: boolean;
  refresh: () => unknown;
  minMs: number;
  // Whether this view is the one the user sees.  Inactive editor tabs stay
  // mounted (hidden), and all of them get the window's focus events; only the
  // visible one should refetch.
  isActive?: () => boolean;
  deps?: unknown[];
}): { noteRefreshed: () => void } {
  const lastRef = useRef(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  useEffect(() => {
    if (!enabled) return;
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      if (isActiveRef.current != null && !isActiveRef.current()) return;
      if (Date.now() - lastRef.current < minMs) return;
      lastRef.current = Date.now();
      void refreshRef.current();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [enabled, minMs, ...deps]);

  return {
    noteRefreshed: () => {
      lastRef.current = Date.now();
    },
  };
}

// For isActive: whether an element is in the document and displayed.  A
// display:none ancestor (inactive tabs inside an editor) gives no
// offsetParent; visibility:hidden (inactive editor tabs of a project) is
// checked separately, since it keeps the offsetParent.
export function isShownElement(element: HTMLElement | null): boolean {
  if (element == null || !element.isConnected || element.offsetParent == null) {
    return false;
  }
  return getComputedStyle(element).visibility !== "hidden";
}

// Whether the editor this component is in is the one the user sees: its
// frame tab is visible (FrameContext.isVisible, false for an inactive or
// backgrounded file tab) and the element itself is shown.
export function useIsActiveInFrame(
  element: RefObject<HTMLElement | null>,
): () => boolean {
  const { isVisible } = useFrameContext();
  const visibleRef = useRef(isVisible);
  visibleRef.current = isVisible;
  return useCallback(
    () => visibleRef.current && isShownElement(element.current),
    [element],
  );
}
