/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Shown only on sites that enable site-funded Claude (docs feature
// "site-funded-claude").
export const CLAUDE_MEMBERSHIP_BODY = String.raw`
## Included Claude with CoCalc Membership is not available

CoCalc-funded Claude (**CoCalc Membership**) is not available. Claude Code runs
in the project's own container, and a membership-funded Claude turn fails with
"CoCalc-funded Claude is not available; use your own Claude subscription or API
key". Your membership's included AI allowance still pays for Codex.

To use Claude Code, choose your own Claude Pro/Max subscription, an Anthropic
API key stored in your account, or a project ANTHROPIC_API_KEY secret as the
payment method in Claude settings. An agent that was set to CoCalc Membership
needs a new payment method before its next turn. See
[Claude Code in CoCalc](/docs/ai/claude-code).
`;
