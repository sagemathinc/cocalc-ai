/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import UnfundedDeletionDate from "./compute-unfunded-deletion";

const hours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString();
const vm = (deletes_at: string | null, expires_at?: string) => ({
  owner_account_id: "owner",
  deletes_at,
  expires_at,
});

test("its owner sees when it is deleted and why, others only when", () => {
  const { rerender } = render(
    <UnfundedDeletionDate resource={vm(hours(49))} accountId="owner" />,
  );
  const text = () => screen.getByText(/^Deletes/).textContent;
  expect(text()).toContain("2 days from now");
  expect(text()).toContain("your account can't pay for it");
  rerender(
    <UnfundedDeletionDate
      resource={vm(hours(49), hours(100))}
      accountId="other"
    />,
  );
  expect(text()).toContain("2 days from now");
  expect(text()).not.toContain("pay");
});

test("nothing is shown if none is scheduled, or only its own deadline", () => {
  const deadline = hours(49);
  const { container } = render(
    <>
      <UnfundedDeletionDate resource={vm(null)} accountId="owner" />
      <UnfundedDeletionDate
        resource={vm(deadline, deadline)}
        accountId="owner"
      />
    </>,
  );
  expect(container.textContent).toBe("");
});
