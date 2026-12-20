/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Whether this site funds AI (site-funded Codex, which a membership's
// included AI usage pays for), and the wording that follows from it. When it
// is off, AI in CoCalc runs only on the user's own subscription or API key,
// and nothing may suggest that CoCalc pays or that a membership includes AI.

export const AI_BRING_YOUR_OWN_TEXT =
  "AI in CoCalc uses your own subscription or API key.";

// The value a membership tier shows for its AI usage when it includes none
// (or when the site does not fund AI at all).
export const AI_BRING_YOUR_OWN_TIER_VALUE = "None: bring your own subscription";

// The site setting as the browser receives it (customize / public config).
export function isIncludedAiEnabled(siteFundedCodexEnabled: unknown): boolean {
  return siteFundedCodexEnabled === true || siteFundedCodexEnabled === "true";
}
