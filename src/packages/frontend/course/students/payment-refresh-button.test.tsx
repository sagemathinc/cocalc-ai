/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PaymentRefreshButton } from "./payment-refresh-button";

it("is named for what it does and refetches payment status", async () => {
  const refresh = jest.fn(async () => {});
  render(<PaymentRefreshButton refresh={refresh} />);
  const button = screen.getByRole("button", {
    name: "Refresh payment status",
  });
  await act(async () => {
    fireEvent.click(button);
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("works from the keyboard and keeps focus while it refreshes", async () => {
  let finish!: () => void;
  const refresh = jest.fn(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  render(<PaymentRefreshButton refresh={refresh} />);
  const user = userEvent.setup();
  await user.tab();
  const button = screen.getByRole("button", {
    name: "Refresh payment status",
  });
  expect(document.activeElement).toBe(button);
  await user.keyboard("{Enter}");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(button);
  await act(async () => finish());
  expect(document.activeElement).toBe(button);
});
