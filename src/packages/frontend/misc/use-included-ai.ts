/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { isIncludedAiEnabled } from "@cocalc/util/ai/included-ai";

// Whether this site funds AI (site-funded Codex is on). When it is off, AI
// copy must say that AI uses the user's own subscription or API key.
export function useIncludedAiEnabled(): boolean {
  return isIncludedAiEnabled(
    useTypedRedux("customize", "site_funded_codex_enabled"),
  );
}
