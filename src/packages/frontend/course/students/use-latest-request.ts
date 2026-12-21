/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { useMemo, useRef } from "react";

// For fetches that can overlap (several triggers refetch the same data): each
// fetch begins a request, and its result is applied only if no newer request
// began meanwhile, so an older, slower response never overwrites a newer one.
export function useLatestRequest(): {
  begin: () => number;
  isLatest: (request: number) => boolean;
} {
  const latest = useRef(0);
  return useMemo(
    () => ({
      begin: () => ++latest.current,
      isLatest: (request: number) => request === latest.current,
    }),
    [],
  );
}
