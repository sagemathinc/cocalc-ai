/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/**
 * What is known of a turn that its agent never ended:
 * - open: only that. Its process stopped, for a reason not known here (a person
 *   may have stopped or restarted the project to stop the agent).
 * - ended: the agent's program ended on its own, by a signal or a fault. Nobody
 *   pressed Stop, and CoCalc didn't end it (it ends agents itself, before it
 *   stops a project).
 * - stopped: a person pressed Stop, and the agent didn't confirm it.
 */
export type SessionOpenTurn = "open" | "ended" | "stopped";

/** For a turn whose agent's program ended on its own (SessionOpenTurn). */
export const AGENT_ENDED_GUIDANCE =
  "Nobody pressed Stop: your program ended (a signal or a fault). Tool calls cut off then may show as rejected or interrupted by the user, with an instruction to wait; no person wrote that. Check what the cut-off commands did before you repeat any of them, then go on with your work. If the person's latest message says otherwise, follow that.";
