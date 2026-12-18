/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Form } from "antd";
import {
  CloudHomeRegionField,
  cloudHomeRegionOptions,
} from "./compute-vm-cloud-home-region";

describe("cloudHomeRegionOptions", () => {
  it("offers the nearest region first, then the verified ones in the usual order", () => {
    expect(cloudHomeRegionOptions(["weur", "enam"], "US-KS-2")).toEqual({
      nearest: "enam",
      options: [
        { label: "Nearest to the VM: Eastern North America", value: "" },
        { label: "Eastern North America", value: "enam" },
        { label: "Western Europe", value: "weur" },
      ],
    });
  });
});

describe("CloudHomeRegionField", () => {
  function Harness({
    regions,
    vmRegion,
    onValues,
  }: {
    regions: string[];
    vmRegion: string;
    onValues: (v: unknown) => void;
  }) {
    const [form] = Form.useForm();
    return (
      <Form form={form} onValuesChange={(_, all) => onValues(all)}>
        <CloudHomeRegionField regions={regions} vmRegion={vmRegion} />
      </Form>
    );
  }

  it("says the choice is permanent, and submits nothing for the default", async () => {
    const user = userEvent.setup();
    const onValues = jest.fn();
    render(
      <Harness
        regions={["enam", "weur"]}
        vmRegion="us-east1"
        onValues={onValues}
      />,
    );
    expect(
      screen.getByText(/can't be changed later, even if the VM moves/),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("combobox", { name: "Where /home is stored" }),
    );
    await user.click(
      document.querySelector('[title="Western Europe"]') as HTMLElement,
    );
    expect(onValues).toHaveBeenLastCalledWith({ cloud_home_region: "weur" });
    await user.click(
      screen.getByRole("combobox", { name: "Where /home is stored" }),
    );
    await user.click(
      document.querySelector(
        '[title="Nearest to the VM: Eastern North America"]',
      ) as HTMLElement,
    );
    expect(onValues).toHaveBeenLastCalledWith({ cloud_home_region: undefined });
  });

  it("warns when the nearest region's storage isn't available", () => {
    render(
      <Harness regions={["weur"]} vmRegion="AP-JP-1" onValues={jest.fn()} />,
    );
    expect(
      screen.getByText(
        "Cloud storage in Asia-Pacific isn't available right now",
      ),
    ).toBeInTheDocument();
  });
});
