/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import UnfundedDeletionDate from "./compute-unfunded-deletion";

const vm = (delivered_at?: string) => ({
  owner_account_id: "owner",
  metadata: {
    billing: {
      enforcement: {
        deletion: {
          days: 3,
          delete_at: new Date(Date.now() + 49 * 3600_000).toISOString(),
          notices: { start: { delivered_at } },
        },
      },
    },
  },
});
const told = vm(new Date().toISOString());

test("its owner sees when it is deleted and why, others only when", () => {
  const { rerender } = render(
    <UnfundedDeletionDate resource={told} accountId="owner" />,
  );
  const text = () => screen.getByText(/^Deletes/).textContent;
  expect(text()).toContain("2 days from now");
  expect(text()).toContain("your account can't pay for it");
  rerender(<UnfundedDeletionDate resource={told} accountId="other" />);
  expect(text()).toContain("2 days from now");
  expect(text()).not.toContain("pay");
});

test("nothing is shown if none is scheduled, or its owner wasn't told", () => {
  const { container } = render(
    <>
      <UnfundedDeletionDate resource={vm()} accountId="owner" />
      <UnfundedDeletionDate
        resource={{
          owner_account_id: "owner",
          metadata: { billing: { enforcement: { state: "ok" } } },
        }}
        accountId="owner"
      />
    </>,
  );
  expect(container.textContent).toBe("");
});
