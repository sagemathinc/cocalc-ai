/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import StripePayment, {
  AddPaymentMethodButton,
  BillingSetupModal,
  FinishStripePayment,
} from "./stripe-payment";
import {
  createPaymentIntent,
  createSetupIntent,
  getCheckoutSession,
  getCustomerSession,
  getPaymentMethods,
  getStripeCustomer,
  processPaymentIntents,
  setStripeCustomer,
} from "./api";

const mockConfirmPayment = jest.fn();
// no waiting between two tries
jest.mock("awaiting", () => ({
  ...jest.requireActual("awaiting"),
  delay: async () => {},
}));

let mockStripeEnabled = false;
let mockAddressCountry = "US";
let mockAppearance = "light";
jest.mock("@cocalc/frontend/appearance/use-appearance", () => ({
  useAppearance: () => ({ resolved: mockAppearance }),
}));
let mockEmailVerificationRequired = false;

function freshAuthRequiredError() {
  const err: any = new Error("fresh auth is required");
  err.code = "fresh_auth_required";
  return err;
}

jest.mock("antd", () => {
  const Box = ({
    children,
    description,
    message,
    title,
  }: {
    children?: ReactNode;
    description?: ReactNode;
    message?: ReactNode;
    title?: ReactNode;
  }) => (
    <section>
      {title}
      {message}
      {description}
      {children}
    </section>
  );
  return {
    Alert: Box,
    Button: ({ children, disabled, onClick }: any) => (
      <button disabled={disabled} onClick={onClick} type="button">
        {children}
      </button>
    ),
    Card: Box,
    Divider: () => <hr />,
    Input: ({ id, value, onChange, placeholder, ...rest }: any) => (
      <input
        id={id}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        aria-describedby={rest["aria-describedby"]}
      />
    ),
    Tag: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Typography: {
      Text: ({ children, id }: { children?: ReactNode; id?: string }) => (
        <span id={id}>{children}</span>
      ),
    },
    Modal: Box,
    Progress: ({ percent }: { percent?: number }) => (
      <div>progress {percent}</div>
    ),
    Space: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Spin: () => <div>loading</div>,
    Table: ({ columns, dataSource }: any) => (
      <table>
        <tbody>
          {dataSource.map((row: any) => (
            <tr key={row.key}>
              {columns.map((column: any) => (
                <td key={column.key}>
                  {column.render
                    ? column.render(row[column.dataIndex], row)
                    : row[column.dataIndex]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ),
  };
});

jest.mock("@stripe/react-stripe-js", () => ({
  AddressElement: ({ onReady }: any) => {
    const React = jest.requireActual("react");
    React.useEffect(() => {
      onReady?.();
    }, [onReady]);
    return <div>Stripe address element</div>;
  },
  EmbeddedCheckout: () => <div>Stripe embedded checkout</div>,
  EmbeddedCheckoutProvider: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
  Elements: ({ children, options }: any) => (
    <div data-testid="stripe-elements" data-theme={options.appearance.theme}>
      {children}
    </div>
  ),
  PaymentElement: ({ onReady }: any) => {
    const React = jest.requireActual("react");
    React.useEffect(() => {
      onReady?.();
    }, []);
    return <div>Stripe payment element</div>;
  },
  useElements: () => ({
    getElement: (type: string) =>
      type === "address"
        ? {
            getValue: jest.fn().mockResolvedValue({
              complete: true,
              value: {
                address: {
                  city: "San Francisco",
                  country: mockAddressCountry,
                  line1: "1 Main St",
                  postal_code: "94105",
                  state: "CA",
                },
                name: "Ada Lovelace",
              },
            }),
          }
        : null,
  }),
  useStripe: () => ({
    confirmSetup: jest.fn(),
    confirmPayment: (...args) => mockConfirmPayment(...args),
  }),
}));

jest.mock("@cocalc/frontend/app-framework", () => ({
  useTypedRedux: () => mockStripeEnabled,
}));

jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  ...jest.requireActual("@cocalc/frontend/auth/fresh-auth"),
  FreshAuthModal: ({ onCancel, onSuccess, open }: any) =>
    open ? (
      <section>
        <div>Confirm security action</div>
        <button onClick={onCancel} type="button">
          Cancel fresh auth
        </button>
        <button
          onClick={async () => {
            await onSuccess();
          }}
          type="button"
        >
          Verify fresh auth
        </button>
      </section>
    ) : null,
}));

jest.mock("@cocalc/frontend/billing/stripe", () => ({
  loadStripe: () => null,
}));

jest.mock("@cocalc/frontend/components", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

jest.mock(
  "@cocalc/frontend/components/error",
  () =>
    ({ error }: { error?: string }) =>
      error ? <div role="alert">{error}</div> : null,
);

jest.mock("@cocalc/frontend/app/verify-email-banner", () => ({
  useEmailVerificationRequired: () => mockEmailVerificationRequired,
  VerifyEmailRequiredPanel: ({ description, title }: any) => (
    <section>
      <h2>{title}</h2>
      <div>{description}</div>
    </section>
  ),
}));

jest.mock("./cancel-payment-intent", () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock("./api", () => ({
  createPaymentIntent: jest.fn(),
  createSetupIntent: jest.fn(),
  getCheckoutSession: jest.fn(),
  getCustomerSession: jest.fn(),
  getPaymentMethods: jest.fn(),
  getStripeCustomer: jest.fn(),
  processPaymentIntents: jest.fn(),
  setStripeCustomer: jest.fn(),
}));

describe("StripePayment", () => {
  beforeEach(() => {
    mockAppearance = "light";
    mockStripeEnabled = false;
    mockEmailVerificationRequired = false;
    mockAddressCountry = "US";
    jest.mocked(createPaymentIntent).mockReset();
    jest.mocked(createSetupIntent).mockReset();
    jest
      .mocked(createSetupIntent)
      .mockResolvedValue({ clientSecret: "seti_test_secret" } as any);
    jest.mocked(getCheckoutSession).mockReset();
    jest.mocked(getCheckoutSession).mockResolvedValue({
      clientSecret: "cs_test_secret",
      sessionId: "cs_test",
    } as any);
    jest.mocked(getCustomerSession).mockReset();
    jest.mocked(getCustomerSession).mockResolvedValue({});
    jest.mocked(getPaymentMethods).mockReset();
    jest.mocked(processPaymentIntents).mockReset();
    jest.mocked(processPaymentIntents).mockResolvedValue({ count: 1 } as any);
    jest.mocked(getStripeCustomer).mockReset();
    jest.mocked(getStripeCustomer).mockResolvedValue({
      address: {},
      name: "Ada Lovelace",
    });
    jest.mocked(setStripeCustomer).mockReset();
    jest.mocked(setStripeCustomer).mockResolvedValue(undefined);
  });

  it("updates Stripe address appearance without remounting the form", async () => {
    mockStripeEnabled = true;
    const props = { onCancel: jest.fn(), requirePaymentMethod: false };
    const { rerender } = render(<BillingSetupModal {...props} />);
    const form = await screen.findByTestId("stripe-elements");
    expect(form).toHaveAttribute("data-theme", "stripe");
    mockAppearance = "dark";
    rerender(<BillingSetupModal {...props} />);
    expect(screen.getByTestId("stripe-elements")).toBe(form);
    expect(form).toHaveAttribute("data-theme", "night");
    expect(createSetupIntent).not.toHaveBeenCalled();
  });

  it("requires email verification before rendering purchase controls", () => {
    mockEmailVerificationRequired = true;

    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Basic membership, annual", amount: 72 }]}
        purpose="membership-change"
      />,
    );

    expect(
      screen.getByText("Verify your email before purchasing"),
    ).toBeTruthy();
    expect(screen.queryByText("Basic membership, annual")).toBeNull();
    expect(getPaymentMethods).not.toHaveBeenCalled();
  });

  it("renders the description and full line-item table by default", () => {
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Basic membership, annual", amount: 72 }]}
        purpose="membership-change"
      />,
    );

    expect(screen.getByText("Membership change")).toBeTruthy();
    expect(screen.getByText("Basic membership, annual")).toBeTruthy();
    expect(screen.getByText("Amount due (excluding tax)")).toBeTruthy();
  });

  it("can render only the amount due without the visible title", () => {
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Basic membership, annual", amount: 72 }]}
        purpose="membership-change"
        summaryMode="total-only"
        title={null}
      />,
    );

    expect(screen.queryByText("Membership change")).toBeNull();
    expect(screen.queryByText("Basic membership, annual")).toBeNull();
    expect(
      screen.getByText(/Amount due \(excluding tax\) \$72\.00/),
    ).toBeTruthy();
  });

  it("shows why payment methods could not be loaded instead of spinning", async () => {
    mockStripeEnabled = true;
    jest
      .mocked(getPaymentMethods)
      .mockRejectedValue(
        new Error(
          "Stripe provider access is seed-only; route billing through the billing authority",
        ),
      );
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, monthly", amount: 75 }]}
        purpose="membership-change"
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Unable to load your payment methods: .*seed-only/,
    );
    expect(screen.getByText("Choose Payment Method")).toBeTruthy();
  });

  it("keeps one-click purchase disabled while fresh-auth workflow is pending", async () => {
    mockStripeEnabled = true;
    jest
      .mocked(createPaymentIntent)
      .mockRejectedValueOnce(freshAuthRequiredError());
    jest.mocked(getPaymentMethods).mockResolvedValue({ data: [{}] } as any);
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, annual", amount: 1440 }]}
        purpose="membership-change"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Buy Now With 1-Click")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("Buy Now With 1-Click"));

    await waitFor(() => {
      expect(screen.getByText("Confirm security action")).toBeTruthy();
    });

    const button = screen
      .getByText("Buy Now With 1-Click")
      .closest("button") as HTMLButtonElement | null;
    expect(button?.disabled).toBe(true);
    expect(screen.getByText("loading")).toBeTruthy();
  });

  it("processes the returned one-click payment intent before finishing", async () => {
    mockStripeEnabled = true;
    const onFinished = jest.fn();
    jest.mocked(createPaymentIntent).mockResolvedValueOnce({
      payment_intent: "pi_123",
    } as any);
    jest.mocked(getPaymentMethods).mockResolvedValue({ data: [{}] } as any);
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, annual", amount: 1440 }]}
        purpose="membership-change"
        onFinished={onFinished}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Buy Now With 1-Click")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("Buy Now With 1-Click"));

    await waitFor(() => {
      expect(createPaymentIntent).toHaveBeenCalledWith({
        description: "Membership change",
        lineItems: [{ description: "Pro membership, annual", amount: 1440 }],
        purpose: "membership-change",
        metadata: undefined,
        idempotency_key: expect.any(String),
      });
      expect(processPaymentIntents).toHaveBeenCalledWith({
        payment_intent_id: "pi_123",
        strict: true,
      });
      expect(onFinished).toHaveBeenCalledWith(1440);
    });
  });

  it("says at once that a one-click payment was not completed", async () => {
    mockStripeEnabled = true;
    const onFinished = jest.fn();
    jest.mocked(createPaymentIntent).mockResolvedValueOnce({
      payment_intent: "pi_123",
    } as any);
    jest
      .mocked(processPaymentIntents)
      .mockRejectedValue(
        new Error(
          "payment intent pi_123 is not ready to process (status=requires_payment_method)",
        ),
      );
    jest.mocked(getPaymentMethods).mockResolvedValue({ data: [{}] } as any);
    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, annual", amount: 1440 }]}
        purpose="membership-change"
        onFinished={onFinished}
      />,
    );
    fireEvent.click(await screen.findByText("Buy Now With 1-Click"));
    const { textContent } = await screen.findByRole("alert");
    expect(textContent).toContain("Your payment was not completed");
    expect(textContent).not.toContain("gone through");
    expect(processPaymentIntents).toHaveBeenCalledTimes(1);
    expect(onFinished).not.toHaveBeenCalled();
  });

  describe("the key of a one-click purchase", () => {
    const keys = () =>
      jest
        .mocked(createPaymentIntent)
        .mock.calls.map(([{ idempotency_key }]) => idempotency_key);

    const purchase = (amount = 1440, onFinished?) => (
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, annual", amount }]}
        purpose="membership-change"
        onFinished={onFinished}
      />
    );

    async function buy(n: number) {
      const button = (await screen.findByText("Buy Now With 1-Click")).closest(
        "button",
      ) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() => {
        expect(createPaymentIntent).toHaveBeenCalledTimes(n);
        expect(button.disabled).toBe(false);
      });
    }

    beforeEach(() => {
      mockStripeEnabled = true;
      jest.mocked(getPaymentMethods).mockResolvedValue({ data: [{}] } as any);
      jest
        .mocked(createPaymentIntent)
        .mockResolvedValue({ payment_intent: "pi_123" } as any);
    });

    it.each([
      new Error("API server is down -- try again later"),
      Object.assign(new Error("unclear"), {
        billing_authority_status: "uncertain",
      }),
    ])(
      "stays the same after '%s', and changes when it is done",
      async (err) => {
        jest.mocked(createPaymentIntent).mockRejectedValueOnce(err);
        render(purchase());
        await buy(1);
        await buy(2);
        await buy(3);
        const [first, second, third] = keys();
        expect(first).toMatch(/^[0-9a-f-]{36}$/);
        expect(second).toBe(first);
        expect(third).not.toBe(first);
      },
    );

    it.each([
      Object.assign(new Error("address"), { code: "payment_not_started" }),
      Object.assign(new Error("failed"), {
        billing_authority_status: "failed",
      }),
    ])("changes after '%s', since nothing was charged", async (err) => {
      jest.mocked(createPaymentIntent).mockRejectedValueOnce(err);
      render(purchase());
      await buy(1);
      await buy(2);
      expect(keys()[1]).not.toBe(keys()[0]);
    });

    const status = (s: string) =>
      new Error(`payment intent pi_123 is not ready to process (status=${s})`);

    const open = [
      "requires_payment_method",
      "requires_action",
      "requires_confirmation",
    ];

    it.each(open)(
      "stays the same while the payment is open with %s, so that only this one is made",
      async (s) => {
        const onFinished = jest.fn();
        jest
          .mocked(processPaymentIntents)
          .mockRejectedValueOnce(status(s))
          .mockResolvedValueOnce({ count: 1 } as any);
        render(purchase(1440, onFinished));
        await buy(1);
        expect((await screen.findByRole("alert")).textContent).toContain(
          "Your payment was not completed",
        );
        expect(onFinished).not.toHaveBeenCalled();
        // the person finishes the payment elsewhere, and clicks again
        await buy(2);
        expect(keys()[1]).toBe(keys()[0]);
        expect(onFinished).toHaveBeenCalledTimes(1);
      },
    );

    it.each(open)(
      "changes when the payment with %s is canceled, which isn't a purchase",
      async (s) => {
        const onFinished = jest.fn();
        jest
          .mocked(processPaymentIntents)
          .mockRejectedValueOnce(status(s))
          .mockRejectedValueOnce(status("canceled"));
        render(purchase(1440, onFinished));
        await buy(1);
        await buy(2);
        await waitFor(() =>
          expect(screen.getByRole("alert").textContent).toContain(
            "This payment was canceled, and nothing was bought",
          ),
        );
        expect(onFinished).not.toHaveBeenCalled();
        await buy(3);
        const [first, second, third] = keys();
        expect(second).toBe(first);
        expect(third).not.toBe(first);
      },
    );

    it("changes with what is bought", async () => {
      jest.mocked(createPaymentIntent).mockRejectedValue(new Error("offline"));
      const { rerender } = render(purchase());
      await buy(1);
      rerender(purchase(20));
      await buy(2);
      expect(keys()[1]).not.toBe(keys()[0]);
    });
  });

  describe("paying with the card form", () => {
    const onFinished = jest.fn();

    async function pay(result) {
      mockStripeEnabled = true;
      onFinished.mockReset();
      mockConfirmPayment.mockReset().mockResolvedValue(result);
      render(
        <FinishStripePayment
          paymentIntent={{ id: "pi_123", client_secret: "s", status: "open" }}
          onFinished={onFinished}
        />,
      );
      fireEvent.click(await screen.findByText("Use this Payment Method"));
    }

    it.each(["card_error", "validation_error"])(
      "shows the reason of a %s at once",
      async (type) => {
        await pay({ error: { type, message: "Your card was declined." } });
        expect((await screen.findByRole("alert")).textContent).toBe(
          "Your card was declined.",
        );
        expect(processPaymentIntents).not.toHaveBeenCalled();
        expect(onFinished).not.toHaveBeenCalled();
      },
    );

    it("doesn't say that it was paid after another error", async () => {
      jest
        .mocked(processPaymentIntents)
        .mockRejectedValue(new Error("offline"));
      await pay({ error: { type: "api_connection_error", message: "Oops." } });
      const { textContent } = await screen.findByRole("alert");
      expect(textContent).toContain("could not be confirmed");
      expect(textContent).toContain("Oops.");
      expect(textContent).not.toContain("gone through");
    });

    it("says so when it was paid but not recorded yet", async () => {
      jest
        .mocked(processPaymentIntents)
        .mockRejectedValue(new Error("offline"));
      await pay({});
      expect((await screen.findByRole("alert")).textContent).toContain(
        "appears to have gone through",
      );
      expect(processPaymentIntents).toHaveBeenCalledTimes(2);
    });

    it("finishes when it was paid", async () => {
      await pay({});
      await waitFor(() => expect(onFinished).toHaveBeenCalled());
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("uses fresh auth before creating an embedded checkout session", async () => {
    mockStripeEnabled = true;
    jest.mocked(getPaymentMethods).mockResolvedValue({ data: [] } as any);
    jest
      .mocked(getCheckoutSession)
      .mockRejectedValueOnce(freshAuthRequiredError())
      .mockResolvedValueOnce({
        clientSecret: "cs_test_secret",
        sessionId: "cs_test",
      } as any);

    render(
      <StripePayment
        description="Membership change"
        lineItems={[{ description: "Pro membership, annual", amount: 1440 }]}
        purpose="membership-change"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Choose Payment Method")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("Choose Payment Method"));

    await waitFor(() => {
      expect(screen.getByText("Confirm security action")).toBeTruthy();
    });
    expect(screen.queryByText("Stripe embedded checkout")).toBeNull();

    fireEvent.click(screen.getByText("Verify fresh auth"));

    await waitFor(() => {
      expect(screen.getByText("Stripe embedded checkout")).toBeTruthy();
    });
    expect(getCheckoutSession).toHaveBeenCalledTimes(2);
    expect(getCheckoutSession).toHaveBeenLastCalledWith({
      description: "Membership change",
      lineItems: [{ description: "Pro membership, annual", amount: 1440 }],
      purpose: "membership-change",
      metadata: undefined,
      checkout_instance_id: expect.any(String),
    });
  });

  it("adds a payment method without requiring fresh auth", async () => {
    mockStripeEnabled = true;
    render(<AddPaymentMethodButton />);

    fireEvent.click(screen.getByText(/Add Payment Method/));
    await waitFor(() => {
      expect(screen.getByText("Stripe address element")).toBeTruthy();
    });
    fireEvent.click(await screen.findByText("Save Address"));

    await waitFor(() => {
      expect(screen.getByText("Stripe payment element")).toBeTruthy();
    });
    expect(setStripeCustomer).toHaveBeenCalledWith({
      address: {
        city: "San Francisco",
        country: "US",
        line1: "1 Main St",
        postal_code: "94105",
        state: "CA",
      },
      name: "Ada Lovelace",
    });
    expect(createSetupIntent).toHaveBeenCalledWith({
      description: "Add a new payment method.",
      billing_details: {
        address: {
          city: "San Francisco",
          country: "US",
          line1: "1 Main St",
          postal_code: "94105",
          state: "CA",
        },
        name: "Ada Lovelace",
      },
    });
    expect(getCustomerSession).not.toHaveBeenCalled();
    expect(screen.queryByText("Confirm security action")).toBeNull();
  });

  it("uses fresh auth when saving billing details before adding a payment method", async () => {
    mockStripeEnabled = true;
    jest
      .mocked(setStripeCustomer)
      .mockRejectedValueOnce(freshAuthRequiredError())
      .mockResolvedValueOnce(undefined);
    render(<AddPaymentMethodButton />);

    fireEvent.click(screen.getByText(/Add Payment Method/));
    await waitFor(() => {
      expect(screen.getByText("Stripe address element")).toBeTruthy();
    });
    fireEvent.click(await screen.findByText("Save Address"));

    await waitFor(() => {
      expect(screen.getByText("Confirm security action")).toBeTruthy();
    });
    expect(screen.queryByText("Stripe payment element")).toBeNull();

    fireEvent.click(screen.getByText("Verify fresh auth"));

    await waitFor(() => {
      expect(screen.getByText("Stripe payment element")).toBeTruthy();
    });
    expect(setStripeCustomer).toHaveBeenCalledTimes(2);
    expect(setStripeCustomer).toHaveBeenLastCalledWith({
      address: {
        city: "San Francisco",
        country: "US",
        line1: "1 Main St",
        postal_code: "94105",
        state: "CA",
      },
      name: "Ada Lovelace",
    });
    expect(createSetupIntent).toHaveBeenCalledWith({
      description: "Add a new payment method.",
      billing_details: {
        address: {
          city: "San Francisco",
          country: "US",
          line1: "1 Main St",
          postal_code: "94105",
          state: "CA",
        },
        name: "Ada Lovelace",
      },
    });
  });

  it("skips billing details when adding a payment method with saved address", async () => {
    mockStripeEnabled = true;
    jest.mocked(getStripeCustomer).mockResolvedValueOnce({
      address: {
        city: "San Francisco",
        country: "US",
        line1: "1 Main St",
        postal_code: "94105",
        state: "CA",
      },
      name: "Ada Lovelace",
    });

    render(<AddPaymentMethodButton />);

    fireEvent.click(screen.getByText(/Add Payment Method/));

    await waitFor(() => {
      expect(screen.getByText("Stripe payment element")).toBeTruthy();
    });
    expect(screen.queryByText("Stripe address element")).toBeNull();
    expect(setStripeCustomer).not.toHaveBeenCalled();
    expect(createSetupIntent).toHaveBeenCalledWith({
      description: "Add a new payment method.",
    });
  });

  it("uses fresh auth before adding a payment method with saved address", async () => {
    mockStripeEnabled = true;
    jest.mocked(getStripeCustomer).mockResolvedValueOnce({
      address: {
        city: "San Francisco",
        country: "US",
        line1: "1 Main St",
        postal_code: "94105",
        state: "CA",
      },
      name: "Ada Lovelace",
    });
    jest
      .mocked(createSetupIntent)
      .mockRejectedValueOnce(freshAuthRequiredError())
      .mockResolvedValueOnce({ clientSecret: "seti_test_secret" } as any);

    render(<AddPaymentMethodButton />);

    fireEvent.click(screen.getByText(/Add Payment Method/));

    await waitFor(() => {
      expect(screen.getByText("Confirm security action")).toBeTruthy();
    });
    expect(screen.queryByText("Stripe address element")).toBeNull();
    expect(screen.queryByText("Stripe payment element")).toBeNull();

    fireEvent.click(screen.getByText("Verify fresh auth"));

    await waitFor(() => {
      expect(screen.getByText("Stripe payment element")).toBeTruthy();
    });
    expect(createSetupIntent).toHaveBeenCalledTimes(2);
    expect(createSetupIntent).toHaveBeenLastCalledWith({
      description: "Add a new payment method.",
    });
  });

  it("requires email verification before adding a payment method", async () => {
    mockStripeEnabled = true;
    mockEmailVerificationRequired = true;

    render(<AddPaymentMethodButton />);

    fireEvent.click(screen.getByText(/Add Payment Method/));
    await waitFor(() => {
      expect(screen.getByText("Stripe address element")).toBeTruthy();
    });
    const saveAddress = (await screen.findByText("Save Address")).closest(
      "button",
    ) as HTMLButtonElement;
    await waitFor(() => {
      expect(saveAddress.disabled).toBe(false);
    });
    fireEvent.click(saveAddress);

    await waitFor(() => {
      expect(
        screen.getByText("Verify your email before adding a payment method"),
      ).toBeTruthy();
    });
    expect(createSetupIntent).not.toHaveBeenCalled();
  });

  it("can collect billing details without requiring another payment method", async () => {
    mockStripeEnabled = true;
    const onFinished = jest.fn();

    render(
      <BillingSetupModal
        onCancel={jest.fn()}
        onFinished={onFinished}
        requirePaymentMethod={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Stripe address element")).toBeTruthy();
    });
    fireEvent.click(await screen.findByText("Save Address"));

    await waitFor(() => {
      expect(onFinished).toHaveBeenCalled();
    });
    expect(screen.queryByText("Stripe payment element")).toBeNull();
    expect(createSetupIntent).not.toHaveBeenCalled();
    expect(getCustomerSession).not.toHaveBeenCalled();
  });

  it("asks an EU customer for a labelled VAT number and saves it with the address", async () => {
    mockStripeEnabled = true;
    mockAddressCountry = "DE";
    jest.mocked(getStripeCustomer).mockResolvedValue({
      address: { country: "DE" },
      name: "Uni",
      vat_id: { value: "DE1", type: "eu_vat", status: "pending" },
    });
    const onFinished = jest.fn();
    render(
      <BillingSetupModal
        onCancel={jest.fn()}
        onFinished={onFinished}
        requirePaymentMethod={false}
      />,
    );
    const input = (await screen.findByLabelText(
      "VAT number",
    )) as HTMLInputElement;
    expect(input.value).toBe("DE1");
    expect(input.getAttribute("aria-describedby")).toBe(
      "billing-vat-number-help",
    );
    fireEvent.change(input, { target: { value: "DE 123456789" } });
    fireEvent.click(await screen.findByText("Save Address"));
    await waitFor(() => {
      expect(setStripeCustomer).toHaveBeenCalledWith(
        expect.objectContaining({ vat_id: "DE 123456789" }),
      );
    });
  });

  it("does not show or send a VAT number for a US address", async () => {
    mockStripeEnabled = true;
    jest.mocked(getStripeCustomer).mockResolvedValue({
      address: { country: "US" },
      name: "Ada",
    });
    render(
      <BillingSetupModal
        onCancel={jest.fn()}
        onFinished={jest.fn()}
        requirePaymentMethod={false}
      />,
    );
    fireEvent.click(await screen.findByText("Save Address"));
    await waitFor(() => {
      expect(setStripeCustomer).toHaveBeenCalled();
    });
    expect(screen.queryByLabelText("VAT number")).toBeNull();
    expect(jest.mocked(setStripeCustomer).mock.calls[0][0]).not.toHaveProperty(
      "vat_id",
    );
  });

  it.each([
    ["billing_address_required", "Please enter your billing name and address"],
    ["business_tax_id_required", "CoCalc sells only to organizations"],
  ])(
    "shows the billing details form when checkout says %s, then retries",
    async (code, text) => {
      mockStripeEnabled = true;
      jest.mocked(getPaymentMethods).mockResolvedValue({ data: [] } as any);
      const err: any = new Error(text);
      err.code = code;
      jest
        .mocked(getCheckoutSession)
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({
          clientSecret: "cs_test_secret",
          sessionId: "cs_test",
        } as any);
      render(
        <StripePayment
          description="Membership change"
          lineItems={[{ description: "Pro membership, annual", amount: 1440 }]}
          purpose="membership-change"
        />,
      );
      fireEvent.click(await screen.findByText("Choose Payment Method"));
      await waitFor(() => {
        expect(screen.getByText("Stripe address element")).toBeTruthy();
      });
      expect(screen.getAllByText(new RegExp(text)).length).toBeGreaterThan(0);
      expect(getCheckoutSession).toHaveBeenCalledTimes(1);
      fireEvent.click(await screen.findByText("Save Address"));
      // The checkout reload is debounced.
      await waitFor(
        () => {
          expect(screen.getByText("Stripe embedded checkout")).toBeTruthy();
        },
        { timeout: 10_000 },
      );
      expect(getCheckoutSession).toHaveBeenCalledTimes(2);
    },
    20_000,
  );

  it("does not mount Stripe setup when Stripe billing is unavailable", async () => {
    mockStripeEnabled = false;

    render(
      <BillingSetupModal
        onCancel={jest.fn()}
        onFinished={jest.fn()}
        requirePaymentMethod
      />,
    );

    expect(
      screen.getByText(/Card billing is not configured on this site/),
    ).toBeTruthy();
    expect(getStripeCustomer).not.toHaveBeenCalled();
    expect(createSetupIntent).not.toHaveBeenCalled();
    expect(screen.queryByText("Stripe address element")).toBeNull();
    expect(screen.queryByText("Stripe payment element")).toBeNull();
  });
});
