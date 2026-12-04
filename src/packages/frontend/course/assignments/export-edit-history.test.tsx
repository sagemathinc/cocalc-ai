import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExportEditHistory } from "./export-edit-history";

beforeEach(() => {
  const getComputedStyle = window.getComputedStyle;
  jest
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => getComputedStyle(element));
});
afterEach(() => jest.restoreAllMocks());

it("exports from a named button that works from the keyboard", async () => {
  const onExport = jest.fn();
  render(<ExportEditHistory onExport={onExport} />);
  const user = userEvent.setup();
  const button = screen.getByRole("button", {
    name: "Export edit history for this assignment",
  });
  await user.tab();
  expect(button).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onExport).toHaveBeenCalledTimes(1);
});
