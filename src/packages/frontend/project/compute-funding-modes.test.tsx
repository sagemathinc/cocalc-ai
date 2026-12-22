/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import ComputeFundingSelect from "./compute-funding-select";

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: { conat_client: { hub: { computeFunding: {} } } },
}));

const source = {
  kind: "course",
  pool_id: "pool-1",
  grant_id: "grant-1",
  payer_account_id: "payer-1",
  label: "Math 101",
  lane: "prepaid",
  state: "active",
  available_for_new_resources: true,
  starts_at: "2020-01-01T00:00:00Z",
  ends_at: "2099-01-01T00:00:00Z",
  available_usd: "50",
  spent_usd: "0",
  reserved_usd: "0",
};
const api = {
  listSources: async () => ({
    as_of: new Date().toISOString(),
    sources: [source],
  }),
} as any;
const modes = [
  { value: "site-funded", label: "Site-funded", allowed: true },
  {
    value: "account-prepaid",
    label: "My account",
    allowed: false,
    reason: "No membership",
  },
];

async function choose(label: string) {
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Funding" }));
  const option = (await screen.findAllByTitle(label))
    .map((el) => el.closest(".ant-select-item-option"))
    .find(Boolean) as HTMLElement;
  expect(option).not.toHaveClass("ant-select-item-option-disabled");
  fireEvent.click(option);
}

it("offers the account's funding modes and course funding in one picker", async () => {
  const onChange = jest.fn();
  const onModeChange = jest.fn();
  const onLaneChange = jest.fn();
  function Form() {
    const [value, setValue] = useState<any>();
    const [mode, setMode] = useState("site-funded");
    return (
      <ComputeFundingSelect
        api={api}
        modes={modes}
        mode={mode}
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
        onModeChange={(next) => {
          setMode(next);
          onModeChange(next);
        }}
        onLaneChange={onLaneChange}
      />
    );
  }
  render(<Form />);

  const picker = screen.getByRole("combobox", { name: "Funding" });
  expect(screen.queryByText("Use my own funding")).toBeNull();
  await waitFor(() =>
    expect(picker.closest(".ant-select")).toHaveTextContent("Site-funded"),
  );
  await choose("Math 101 ($50.00 available to start)");
  expect(onChange).toHaveBeenLastCalledWith({
    kind: "course",
    pool_id: "pool-1",
    grant_id: "grant-1",
    payer_account_id: "payer-1",
  });
  expect(onLaneChange).toHaveBeenLastCalledWith("account-prepaid");
  await choose("Site-funded");
  expect(onChange).toHaveBeenLastCalledWith(undefined);
  expect(onModeChange).toHaveBeenLastCalledWith("site-funded");
});

it("(control) without modes it is the course picker it was", async () => {
  render(<ComputeFundingSelect api={api} />);
  expect(
    screen.getByRole("combobox", { name: "Course funding" }),
  ).toBeInTheDocument();
  expect(await screen.findByText("Use my own funding")).toBeInTheDocument();
});
