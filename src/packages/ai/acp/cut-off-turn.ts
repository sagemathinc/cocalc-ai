/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/**
 * What is known of a turn that its agent never ended:
 * - open: only that, for a reason not known here (a restart of CoCalc, the
 *   host or the project, say, or its agent answered with an error, such as a
 *   refused sign-in). No Stop is recorded.
 * - ended: the agent's program ended on its own, by a signal or a fault. CoCalc
 *   had received no Stop, and didn't end it (it ends agents itself, before it
 *   stops a project).
 * - stopped: a person pressed Stop: the agent didn't confirm it, or its program
 *   had ended before that.
 * - withdrawn: the sender of the turn's message took it back.
 * - unknown: something that a newer version recorded.
 */
export type SessionOpenTurn =
  | "open"
  | "ended"
  | "stopped"
  | "withdrawn"
  | "unknown";

// Going on is the rule; asking stays for the one action where it matters. The
// second sentence is against a loop of restarts.
const CUT_OFF_CARE =
  "If you can't tell whether a costly, destructive or externally visible action took effect, ask before you repeat that one. If a cut-off command may itself have been the cause, don't run it again the same way.";

/** For a turn that was cut off, with no Stop recorded (SessionOpenTurn "open").
 * It says only that none is recorded, not that nobody wanted one. */
export const NO_STOP_RECORDED_GUIDANCE = `CoCalc has recorded no Stop for it. Tool calls cut off then may show as rejected or interrupted by the user, with an instruction to wait: that text is written automatically. Check what the cut-off commands did before you repeat any of them, then go on with your work, unless the person's latest message says otherwise. ${CUT_OFF_CARE}`;

/** The same, for a turn that a restart of its program or its service cut off. */
export const RESTARTED_GUIDANCE = `Your previous turn was cut off because your program or the service it runs on stopped or was restarted. ${NO_STOP_RECORDED_GUIDANCE}`;

/** For a turn whose agent's program ended on its own (SessionOpenTurn). */
export const AGENT_ENDED_GUIDANCE = `Your program ended during that turn (a signal or a fault), and CoCalc had received no Stop for it. Tool calls cut off then may show as rejected or interrupted by the user, with an instruction to wait: that text is automatic, and no person wrote it. Check what the cut-off commands did before you repeat any of them, then go on with your work, unless the person's latest message says otherwise. ${CUT_OFF_CARE}`;
