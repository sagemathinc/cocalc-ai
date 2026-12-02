/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { SetPaymentModal } from "./agent-payments";

jest.mock("@cocalc/frontend/chat/claude-subscription-connect", () => ({
  ClaudeSubscriptionConnect: () => <button>Connect a subscription</button>,
}));

test("without a Claude credential, CoCalc-funded Claude is not offered", () => {
  render(
    <SetPaymentModal
      open
      agents={[
        {
          project_id: "project-a",
          thread_id: "thread-a",
          runtime: { kind: "claude-code" } as any,
        },
      ]}
      payments={{
        records: new Map(),
        defaults: {},
        credentials: [],
        loading: false,
        error: "",
        reload: jest.fn(),
      }}
      onClose={jest.fn()}
    />,
  );
  // Connecting a subscription stays possible...
  expect(screen.getByText("Connect a subscription")).toBeTruthy();
  // ...but Claude runs only in the project, where CoCalc-funded Claude is
  // not available, so there is no credential to choose, and the membership
  // is never offered.
  expect(
    screen.queryByLabelText("Claude credential for selected agents"),
  ).toBeNull();
  expect(screen.queryByText("CoCalc Membership (Claude Haiku 5.5)")).toBeNull();
});
