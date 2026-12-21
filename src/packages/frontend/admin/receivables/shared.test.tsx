import { render, screen } from "@testing-library/react";

import {
  formatReceivableAmount,
  formatReceivablesError,
  IndependentStateAlerts,
  StateTriplet,
} from "./shared";

describe("receivables independent states", () => {
  it("labels workflow, collection, and fulfillment independently", () => {
    render(
      <StateTriplet
        order={{
          workflow_state: "awaiting_payment",
          collection_state: "overdue",
          fulfillment_state: "provisioned",
        }}
      />,
    );

    expect(screen.getByText(/Workflow:/)).toBeVisible();
    expect(screen.getByText("Awaiting payment")).toBeVisible();
    expect(screen.getByText(/Collection:/)).toBeVisible();
    expect(screen.getByText("Overdue")).toBeVisible();
    expect(screen.getByText(/Fulfillment:/)).toBeVisible();
    expect(screen.getByText("Provisioned")).toBeVisible();
  });

  it("warns when provisioned service remains unpaid", () => {
    render(
      <IndependentStateAlerts
        order={{
          collection_state: "open",
          fulfillment_state: "provisioned",
        }}
      />,
    );

    expect(
      screen.getByText(
        "Service is provisioned, but collection is not complete",
      ),
    ).toBeVisible();
  });

  it("warns when paid service remains unfulfilled", () => {
    render(
      <IndependentStateAlerts
        order={{
          collection_state: "paid",
          fulfillment_state: "not_provisioned",
        }}
      />,
    );

    expect(
      screen.getByText("Payment is complete, but service is not provisioned"),
    ).toBeVisible();
  });

  it("turns staged feature-flag errors into an actionable admin message", () => {
    expect(
      formatReceivablesError(
        "commercial receivables capability 'stripeSend' is disabled by site settings",
      ),
    ).toContain("Admin → Site Settings");
  });
});

describe("receivable amounts by currency", () => {
  it("shows each currency separately and never sums across currencies", () => {
    const diagnostics = {
      amounts: { open_amount: "3900.00" },
      amounts_by_currency: {
        usd: {
          invoice_outstanding: "3900.00",
          invoice_overdue: "0",
          fulfilled_invoice_outstanding: "0",
          uninvoiced_pipeline: "0",
          paid_unfulfilled_order_value: "0",
          open_order_value: "3900.00",
        },
        gbp: {
          invoice_outstanding: "16666.00",
          invoice_overdue: "100.00",
          fulfilled_invoice_outstanding: "0",
          uninvoiced_pipeline: "0",
          paid_unfulfilled_order_value: "0",
          open_order_value: "16666.00",
        },
      },
    };
    const open = formatReceivableAmount(diagnostics, "invoice_outstanding");
    expect(open).toContain("£16,666.00");
    expect(open).toContain("$3,900.00");
    expect(open).not.toContain("20,566");
    expect(formatReceivableAmount(diagnostics, "invoice_overdue")).toBe(
      "£100.00",
    );
  });

  it("falls back to the legacy USD amounts from older servers", () => {
    expect(
      formatReceivableAmount(
        { amounts: { open_amount: "3900.00" } },
        "invoice_outstanding",
      ),
    ).toBe("$3,900.00");
  });
});
