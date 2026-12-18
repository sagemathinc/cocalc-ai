/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GpuOfferPicker, VmKindChooser } from "./compute-vm-gpu-offer-picker";
import {
  filterGpuOffers,
  typicalStartMinutes,
  type GpuOffer,
} from "./compute-vm-gpu-offers";

function offer(over: Partial<GpuOffer>): GpuOffer {
  return {
    key: "k",
    label: "l",
    region: "US-1",
    machineType: "m",
    gpuLabel: "L40",
    gpuCount: 1,
    gpuMemoryGb: 48,
    hourlyUsd: 1,
    availability: "high",
    provider: "hyperstack" as any,
    providerLabel: "Provider A",
    area: "enam",
    typicalStartMinutes: 5,
    ...over,
  };
}

const OFFERS: GpuOffer[] = [
  offer({
    key: "a4000",
    gpuLabel: "RTX-A4000",
    gpuMemoryGb: 16,
    hourlyUsd: 0.16,
    region: "NORWAY-1",
    area: "weur",
    availability: "medium",
  }),
  offer({ key: "l40", gpuLabel: "L40", gpuMemoryGb: 48, hourlyUsd: 1.01 }),
  offer({
    key: "h100",
    gpuLabel: "NVIDIA® H100 NVLink",
    gpuMemoryGb: 80,
    hourlyUsd: 4.5,
    region: "eu-north1",
    area: "weur",
    providerLabel: "Provider B",
    typicalStartMinutes: 3,
  }),
  offer({
    key: "nopr",
    gpuLabel: "B200",
    gpuMemoryGb: 180,
    hourlyUsd: undefined,
    availability: "unknown",
  }),
];

describe("filterGpuOffers", () => {
  it("sorts by price, unpriced last, and filters by memory, area, price and start", () => {
    expect(filterGpuOffers(OFFERS, {}).map((o) => o.key)).toEqual([
      "a4000",
      "l40",
      "h100",
      "nopr",
    ]);
    expect(
      filterGpuOffers(OFFERS, { minGpuMemoryGb: 48 }).map((o) => o.key),
    ).toEqual(["l40", "h100", "nopr"]);
    expect(filterGpuOffers(OFFERS, { area: "weur" }).map((o) => o.key)).toEqual(
      ["a4000", "h100"],
    );
    expect(
      filterGpuOffers(OFFERS, { maxHourlyUsd: 2 }).map((o) => o.key),
    ).toEqual(["a4000", "l40"]);
    expect(
      filterGpuOffers(OFFERS, { maxStartMinutes: 3 }).map((o) => o.key),
    ).toEqual(["h100"]);
  });

  it("sorts by GPU memory or start time when asked", () => {
    expect(filterGpuOffers(OFFERS, {}, "memory")[0].key).toBe("nopr");
    expect(filterGpuOffers(OFFERS, {}, "start")[0].key).toBe("h100");
  });
});

describe("typicalStartMinutes", () => {
  it("is the provider's start time for an empty /home", () => {
    expect(typicalStartMinutes({ expectedStartMs: 5 * 60_000 })).toBe(5);
  });
  it("adds restoring /home, slower from storage on another continent", () => {
    expect(
      typicalStartMinutes({
        expectedStartMs: 3 * 60_000,
        homeGb: 12,
        area: "weur",
        storageArea: "weur",
      }),
    ).toBe(5);
    expect(
      typicalStartMinutes({
        expectedStartMs: 3 * 60_000,
        homeGb: 12,
        area: "weur",
        storageArea: "enam",
      }),
    ).toBe(9);
  });
  it("is unknown without the provider's start time", () => {
    expect(typicalStartMinutes({})).toBeUndefined();
  });
});

describe("GpuOfferPicker", () => {
  it("is a named radio group of machines, each fact in text, chosen with the keyboard", async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();
    render(
      <GpuOfferPicker offers={OFFERS} value="a4000" onChange={onChange} />,
    );
    const group = screen.getByRole("radiogroup", { name: "GPU machine" });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(4);
    expect(within(group).getByText("RTX-A4000")).toBeInTheDocument();
    expect(within(group).getByText("16 GB")).toBeInTheDocument();
    expect(within(group).getByText("Often available")).toBeInTheDocument();
    expect(
      within(group).getByText("Availability not reported"),
    ).toBeInTheDocument();
    expect(within(group).getAllByText("~5 min").length).toBeGreaterThan(0);
    // the price is text, and "H100" without the brand marks
    expect(within(group).getByText("$4.50/hour")).toBeInTheDocument();
    expect(within(group).getByText("H100 NVLink")).toBeInTheDocument();
    // locations are the standard Cloudflare regions, with the provider's name
    expect(within(group).getAllByText("Western Europe").length).toBe(2);
    expect(within(group).getByText("NORWAY-1")).toBeInTheDocument();
    radios[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ key: "l40" }),
    );
  });

  it("filters by GPU memory, and offers to clear filters when nothing matches", async () => {
    const user = userEvent.setup();
    render(<GpuOfferPicker offers={OFFERS.slice(0, 2)} onChange={jest.fn()} />);
    await user.click(screen.getByText("80 GB+"));
    expect(
      screen.getByText("No GPU machine matches these filters."),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Show all GPU machines" }),
    );
    expect(screen.getAllByRole("radio", { name: /RTX-A4000|L40/ }).length).toBe(
      2,
    );
  });
});

describe("GpuOfferPicker location filter", () => {
  it("lists the standard regions that have machines, in the usual order, with counts", async () => {
    const user = userEvent.setup();
    render(<GpuOfferPicker offers={OFFERS} onChange={jest.fn()} />);
    await user.click(screen.getByRole("combobox", { name: "Location" }));
    const options = screen
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    expect(options.length).toBeGreaterThan(0);
    const titles = Array.from(
      document.querySelectorAll(".ant-select-item-option-content"),
    ).map((e) => e.textContent);
    expect(titles).toEqual([
      "Anywhere",
      "Eastern North America (2)",
      "Western Europe (2)",
    ]);
  });
});

describe("VmKindChooser", () => {
  it("offers GPU and CPU as a named radio group; GPU is disabled without GPU machines", () => {
    const onChange = jest.fn();
    render(
      <VmKindChooser value="cpu" gpuAvailable={false} onChange={onChange} />,
    );
    const group = screen.getByRole("radiogroup", {
      name: "Kind of virtual machine",
    });
    const gpu = within(group).getByRole("radio", { name: /^GPU/ });
    expect(gpu).toBeDisabled();
    expect(within(group).getByRole("radio", { name: /^CPU/ })).toBeChecked();
    expect(
      screen.getByText("No GPU machines can be created right now."),
    ).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("radio", { name: /^CPU/ }));
  });
});
