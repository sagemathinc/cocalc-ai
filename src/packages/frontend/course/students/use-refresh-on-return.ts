/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { useEffect, useRef } from "react";

// Calls refresh when the user comes back to this browser tab or window (it
// regains focus or becomes visible), at most once every minMs.  For data that
// changes outside this page, e.g. a course's payment status, which changes
// when a student buys a membership or gets a seat elsewhere.
export function useRefreshOnReturn({
  enabled,
  refresh,
  minMs,
  deps = [],
}: {
  enabled: boolean;
  refresh: () => unknown;
  minMs: number;
  deps?: unknown[];
}): { noteRefreshed: () => void } {
  const lastRef = useRef(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled) return;
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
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
