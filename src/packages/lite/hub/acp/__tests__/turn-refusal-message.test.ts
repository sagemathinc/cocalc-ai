/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { agentTurnRefusalMessage } from "../turn-refusal-message";

describe("agentTurnRefusalMessage", () => {
  it("explains a network refusal in words, without callHub's transport details", () => {
    const err = new Error(
      "network_stale - callHub: subject='hub.host.d0102bef-c8f8-4f63-9c70-450162bac80b.api', name='agent.authorizeRpcExecution', code='unknown'",
    );
    const message = agentTurnRefusalMessage(err);
    expect(message).toMatch(
      /^This agent turn could not run: its Agent Network changed after the message was sent/,
    );
    expect(message).toContain("ask the sender to send it again");
    expect(message).toContain("(network_stale)");
    expect(message).not.toContain("callHub");
    expect(message).not.toContain("hub.host.");
  });

  it.each([
    ["network_paused", "is paused"],
    ["network_closed", "is closed"],
    ["not_a_member", "no longer in the Agent Network"],
  ])("explains %s", (code, words) => {
    expect(
      agentTurnRefusalMessage(new Error(`${code} - callHub: x`)),
    ).toContain(words);
  });

  it("keeps any other error as it was", () => {
    expect(agentTurnRefusalMessage(new Error("the model refused"))).toBe(
      "This agent turn could not run: the model refused",
    );
    expect(agentTurnRefusalMessage("boom")).toBe(
      "This agent turn could not run: boom",
    );
  });
});
