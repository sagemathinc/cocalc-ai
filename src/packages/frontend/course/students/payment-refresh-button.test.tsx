/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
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
