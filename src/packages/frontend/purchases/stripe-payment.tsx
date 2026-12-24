/*
- Define what you want to buy and how.
- See an itemized invoice.
- Commit to making that purchase (or delete it)
- Invoice is then finalized and payments attempted if you have a default payment method.
- If you do not have a payment method, get shown a StripeElements UI to enter or select one
- Once payment succeeds, process the invoice, which means getting the thing and also adding/removing credit from user's account.
- In case of pay-as-you-go and subscriptions, if payment doesn't succeed long enough, take action.
*/

import {
  EmbeddedCheckout,
  EmbeddedCheckoutProvider,
  Elements,
  PaymentElement,
  useStripe,
  useElements,
} from "@stripe/react-stripe-js";
import {
  type CheckoutSessionSecret,
  type LineItem,
  type CustomerSessionSecret,
  PAYMENT_NOT_STARTED,
} from "@cocalc/util/stripe/types";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  createPaymentIntent,
  createSetupIntent,
  getCheckoutSession,
  getCustomerSession,
  getPaymentMethods,
  getStripeCustomer,
  processPaymentIntents,
} from "./api";
import { Alert, Button, Card, Modal, Progress, Space, Spin } from "antd";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { loadStripe } from "@cocalc/frontend/billing/stripe";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { Tooltip } from "@cocalc/frontend/components";
import ShowError from "@cocalc/frontend/components/error";
import { delay } from "awaiting";
import { reuseInFlight } from "@cocalc/util/reuse-in-flight";
import { debounce } from "lodash";
import { appBasePath } from "@cocalc/frontend/customize/app-base-path";
import { moneyToStripe, stripeToMoney } from "@cocalc/util/money";
import { Icon } from "@cocalc/frontend/components/icon";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { useAppearance } from "@cocalc/frontend/appearance/use-appearance";
import {
  useEmailVerificationRequired,
  VerifyEmailRequiredPanel,
} from "@cocalc/frontend/app/verify-email-banner";
import { LineItemsTable, moneyToString } from "./line-items";
import { AddressButton, StripeAddressElement } from "./address";
import {
  BILLING_ADDRESS_REQUIRED_MESSAGE,
  BUSINESS_TAX_ID_REQUIRED_MESSAGE,
  requiresBusinessTaxId,
} from "@cocalc/util/stripe/business-tax-id";

// Whether a checkout error asks for billing details the user can enter here.
function billingDetailsNeededFor(err): "address" | "vat" | null {
  const code = `${err?.code ?? ""}`;
  const message = `${err?.message ?? err ?? ""}`;
  if (
    code == "billing_address_required" ||
    message.includes(BILLING_ADDRESS_REQUIRED_MESSAGE)
  ) {
    return "address";
  }
  if (
    code == "business_tax_id_required" ||
    message.includes(BUSINESS_TAX_ID_REQUIRED_MESSAGE)
  ) {
    return "vat";
  }
  return null;
}
import CancelPaymentIntent from "./cancel-payment-intent";
import { uuid } from "@cocalc/util/misc";

const PAYMENT_UPDATE_DEBOUNCE = 2000;
const PAYMENT_INTENT_PROCESSING_TIMEOUT_MS = 75_000;
const PAYMENT_INTENT_PROCESSING_POLL_MS = 6_000;

function hasUsableBillingDetails(customer: any): boolean {
  const address = customer?.address ?? {};
  return (
    !!`${customer?.name ?? ""}`.trim() &&
    !!`${address.country ?? ""}`.trim() &&
    !!`${address.postal_code ?? ""}`.trim()
  );
}

function retryDelayFromError(err: unknown, fallbackMs: number): number {
  const match = `${err}`.match(/try again in (\d+) seconds/i);
  if (match?.[1]) {
    return (Number(match[1]) + 1) * 1000;
  }
  return fallbackMs;
}

// The server says that the payment still needs something from the person: the
// card was declined, or the bank wants a confirmation. Waiting doesn't help.
function isNotPaid(err: unknown): boolean {
  return /status=requires_(payment_method|action|confirmation)\b/.test(
    `${err}`,
  );
}

const NOT_PAID =
  "Your payment was not completed: your card was declined, or your bank wants you to confirm the payment. You can finish or cancel it in the payment status panel. Please do that before you try again.";

function isCanceled(err: unknown): boolean {
  return /status=canceled\b/.test(`${err}`);
}

const CANCELED =
  "This payment was canceled, and nothing was bought. You can try again.";

// Whether it is certain that this purchase didn't charge anything and won't.
function isNothingCharged(err: any): boolean {
  return (
    err?.code === PAYMENT_NOT_STARTED ||
    ["failed", "canceled", "expired"].includes(err?.billing_authority_status)
  );
}

// The key of the current purchase. It stays the same while we don't know how
// the purchase ended, so that another try can't charge a second time.
function usePurchaseKey() {
  const current = useRef<{ purchase: string; key: string } | null>(null);
  return {
    get: (purchase: object): string => {
      const s = JSON.stringify(purchase);
      if (current.current?.purchase !== s) {
        current.current = { purchase: s, key: uuid() };
      }
      return current.current.key;
    },
    reset: () => {
      current.current = null;
    },
  };
}

async function processCreatedPaymentIntent(payment_intent?: string) {
  if (!payment_intent) {
    throw Error("payment intent was not returned by checkout");
  }
  const deadline = Date.now() + PAYMENT_INTENT_PROCESSING_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    try {
      await processPaymentIntents({
        payment_intent_id: payment_intent,
        strict: true,
      });
      return;
    } catch (err) {
      if (isCanceled(err)) {
        throw Object.assign(Error(CANCELED), { code: PAYMENT_NOT_STARTED });
      }
      if (isNotPaid(err)) {
        // It can still be paid, so this has no code: until it is canceled,
        // another try leads to this payment, not to a second one.
        throw Error(NOT_PAID);
      }
      lastError = err;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      await delay(
        Math.min(
          retryDelayFromError(err, PAYMENT_INTENT_PROCESSING_POLL_MS),
          remainingMs,
        ),
      );
    }
  }
  throw Error(
    `Your payment appears to have gone through, but CoCalc has not yet recorded it. Please close this dialog and check the payment status panel. ${lastError}`,
  );
}

interface StripePaymentProps {
  description?: string;
  lineItems?: LineItem[];
  purpose: string;
  metadata?: { [key: string]: string };
  // onFinished gets called with the total (before taxes) once purchase is confirmed by user
  //   - this means the paymentIntent was created when total > 0
  //   - if total = 0, this means user confirmed "I want to make this purchase using credit"; the
  //     caller then needs to actually allocate the thing they want to purchase.
  onFinished?: (total: number) => void | Promise<void>;
  onSubmittingChange?: (submitting: boolean) => void;
  summaryMode?: "full" | "total-only";
  style?;
  title?: ReactNode | null;
  disabled?: boolean;
}

export default function StripePayment(props: StripePaymentProps) {
  const emailVerificationRequired = useEmailVerificationRequired();
  const safeLineItems = props.lineItems ?? [];
  if (safeLineItems.length == 0) {
    // no payment needed.
    return null;
  }
  if (emailVerificationRequired) {
    return (
      <VerifyEmailRequiredPanel
        compact
        title="Verify your email before purchasing"
        description="Please verify your email address before making purchases, adding account credit, or changing paid services."
      />
    );
  }
  return <StripePaymentInner {...props} />;
}

function StripePaymentInner({
  description = "",
  lineItems = [],
  purpose = "add-credit",
  metadata,
  onFinished,
  onSubmittingChange,
  summaryMode = "full",
  style,
  title = description,
  disabled,
}: StripePaymentProps) {
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [requiresPayment, setRequiresPayment] = useState<boolean>(false);
  const [hasPaymentMethods, setHasPaymentMethods] = useState<boolean | null>(
    null,
  );
  const stripeEnabled = !!useTypedRedux("customize", "stripe_enabled");
  // Cloudflare's country for this browser: tell EU and UK visitors about the
  // VAT number requirement before they reach payment.
  const visitorCountry = useTypedRedux("customize", "country");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const safeLineItems = lineItems ?? [];
  const purchaseKey = usePurchaseKey();

  useEffect(() => {
    if (!stripeEnabled) {
      setHasPaymentMethods(false);
      return;
    }
    (async () => {
      try {
        const x = await getPaymentMethods({ limit: 1 });
        setHasPaymentMethods(x.data.length > 0);
      } catch (err) {
        // Never leave the purchase spinning forever: show why it failed.
        setHasPaymentMethods(false);
        setError(`Unable to load your payment methods: ${err}`);
      }
    })();
  }, [stripeEnabled]);

  useEffect(() => {
    setRequiresPayment(false);
  }, [JSON.stringify(safeLineItems)]);

  let totalStripe = 0;
  for (const lineItem of safeLineItems) {
    totalStripe += moneyToStripe(lineItem.amount);
  }

  const showOneClick =
    stripeEnabled &&
    (hasPaymentMethods === true || hasPaymentMethods == null) &&
    !requiresPayment &&
    totalStripe > 0;

  const amountDue = stripeToMoney(totalStripe).toNumber();
  const amountDueLineItem: LineItem = {
    description: "Amount due (excluding tax)",
    amount: amountDue,
    extra: true,
    bold: true,
  };
  const displayedLineItems = safeLineItems.concat(amountDueLineItem);

  return (
    <Card style={{ textAlign: "left" }}>
      {title != null && title !== "" && (
        <div style={{ margin: "0 0 5px 15px" }}>
          <b>{title}</b>
        </div>
      )}
      {summaryMode === "total-only" ? (
        <div
          style={{
            fontSize: "12pt",
            fontWeight: "bold",
            marginBottom: "12px",
            textAlign: "center",
          }}
        >
          Amount due (excluding tax) {moneyToString(amountDue)}
        </div>
      ) : (
        <LineItemsTable lineItems={displayedLineItems} />
      )}
      {stripeEnabled &&
        totalStripe > 0 &&
        requiresBusinessTaxId(visitorCountry) && (
          <Alert
            showIcon
            type="info"
            style={{ margin: "10px 0" }}
            title={BUSINESS_TAX_ID_REQUIRED_MESSAGE}
            description="Add the VAT number under Name and Address before paying."
          />
        )}
      <div>
        <div style={{ textAlign: "center" }}>
          <Space>
            {hasPaymentMethods == null && <BigSpin style={{ width: "100%" }} />}
            {showOneClick && hasPaymentMethods != null && (
              <Tooltip title="Attempt to finish this purchase (including computing and adding tax) using any payment methods you have on file.">
                <ConfirmButton
                  isSubmitting={loading}
                  label={
                    "Buy Now With 1-Click" /* amazon's patent expired in 2017 */
                  }
                  showAddress
                  onClick={async () => {
                    try {
                      setLoading(true);
                      onSubmittingChange?.(true);
                      await runFreshAuthAction(async () => {
                        const purchase = {
                          description,
                          lineItems: safeLineItems,
                          purpose,
                          metadata,
                        };
                        const paymentIntent = await createPaymentIntent({
                          ...purchase,
                          idempotency_key: purchaseKey.get(purchase),
                        });
                        await processCreatedPaymentIntent(
                          paymentIntent.payment_intent,
                        );
                        purchaseKey.reset();
                        await onFinished?.(
                          stripeToMoney(totalStripe).toNumber(),
                        );
                      });
                    } catch (err) {
                      if (isNothingCharged(err)) {
                        purchaseKey.reset();
                      }
                      setError(`${err}`);
                    } finally {
                      onSubmittingChange?.(false);
                      setLoading(false);
                    }
                  }}
                />
              </Tooltip>
            )}
            {!requiresPayment && hasPaymentMethods != null && (
              <ConfirmButton
                notPrimary={showOneClick}
                disabled={loading || (!stripeEnabled && totalStripe > 0)}
                showAddress={stripeEnabled && !showOneClick && totalStripe > 0}
                label={
                  totalStripe > 0
                    ? stripeEnabled
                      ? "Choose Payment Method"
                      : "Stripe payments unavailable"
                    : "Purchase With 1-Click Using Account Credit"
                }
                onClick={async () => {
                  if (totalStripe <= 0) {
                    // no need to do stripe part at all -- just do next step of whatever purchase is happening.
                    onFinished?.(0);
                    setRequiresPayment(true);
                    return;
                  }
                  if (!stripeEnabled) {
                    setError(
                      "Stripe payments are not configured on this site. This purchase can only be completed if account credit covers the full amount.",
                    );
                    return;
                  }
                  try {
                    setLoading(true);
                    await runFreshAuthAction(async () => {
                      setRequiresPayment(true);
                    });
                  } catch (err) {
                    setError(`${err}`);
                  } finally {
                    setLoading(false);
                  }
                }}
              />
            )}
          </Space>
          {!stripeEnabled && totalStripe > 0 && (
            <Alert
              showIcon
              style={{ margin: "15px auto", maxWidth: "600px" }}
              type="warning"
              title="Stripe payments are not configured on this site."
              description="This purchase can only be completed here if account credit covers the full amount."
            />
          )}
        </div>
        <ShowError
          style={{ margin: "15px 0" }}
          error={error}
          setError={setError}
        />
      </div>
      {requiresPayment && !disabled && (
        <div style={{ textAlign: "center" }}>
          <StripeCheckout
            {...{
              lineItems,
              description,
              purpose,
              metadata,
              onFinished,
              style,
              totalStripe,
              hasPaymentMethods,
            }}
          />
          <Button
            onClick={() => setRequiresPayment(false)}
            style={{ marginTop: "15px" }}
          >
            Cancel
          </Button>
        </div>
      )}
      <FreshAuthModal {...freshAuthModalProps} />
    </Card>
  );
}

function StripeCheckout({
  lineItems,
  description,
  purpose,
  metadata,
  onFinished,
  style,
  totalStripe,
  hasPaymentMethods,
}) {
  const [secret, setSecret] = useState<CheckoutSessionSecret | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [progressPhase, setProgressPhase] = useState<
    "loading-form" | "confirming" | null
  >(null);
  const checkoutInstanceId = useRef(uuid()).current;
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  // The server asked for a billing address (customers in or near the EU and
  // UK) or an EU/UK VAT number before checkout.
  const [billingDetailsNeeded, setBillingDetailsNeeded] = useState<
    "address" | "vat" | null
  >(null);

  const updateSecret = useCallback(
    debounce(
      reuseInFlight(async ({ lineItems, description, purpose }) => {
        try {
          setError("");
          setLoading(true);
          setProgressPhase("loading-form");
          let secret;
          let attempts = 3;
          for (let i = 0; i < attempts; i++) {
            try {
              const completed = await runFreshAuthAction(async () => {
                secret = await getCheckoutSession({
                  lineItems,
                  description,
                  purpose,
                  metadata,
                  checkout_instance_id: checkoutInstanceId,
                });
              });
              if (!completed) {
                setLoading(false);
                return;
              }
              break;
            } catch (err) {
              console.warn("issue getting stripe checkout session", err);
              const needed = billingDetailsNeededFor(err);
              if (needed != null) {
                setBillingDetailsNeeded(needed);
                setLoading(false);
                setProgressPhase(null);
                return;
              }
              if (i >= attempts - 1) {
                throw err;
              } else {
                await delay(PAYMENT_UPDATE_DEBOUNCE);
              }
            }
          }
          setSecret(secret);
          // give stripe iframe extra time to load:
          setTimeout(() => {
            setLoading(false);
            setProgressPhase(null);
          }, 3000);
        } catch (err) {
          setError(`${err}`);
          setLoading(false);
          setProgressPhase(null);
        }
      }),
      PAYMENT_UPDATE_DEBOUNCE,
      { leading: true, trailing: true },
    ),
    [metadata, runFreshAuthAction],
  );

  useEffect(() => {
    updateSecret({ lineItems, description, purpose });
  }, [lineItems, description, purpose]);

  if (billingDetailsNeeded != null) {
    return (
      <Space vertical size="middle" style={{ width: "100%", ...style }}>
        <Alert
          showIcon
          type="info"
          title={
            billingDetailsNeeded == "vat"
              ? BUSINESS_TAX_ID_REQUIRED_MESSAGE
              : BILLING_ADDRESS_REQUIRED_MESSAGE
          }
          description={
            billingDetailsNeeded == "vat"
              ? "Add your organization's VAT number below, then continue to payment."
              : "CoCalc uses this for receipts, invoices and tax. Customers in the EU and the UK also need their organization's VAT number."
          }
        />
        <StripeAddressElement
          showCancel={false}
          onFinished={() => {
            setBillingDetailsNeeded(null);
            updateSecret({ lineItems, description, purpose });
          }}
        />
      </Space>
    );
  }

  if (error) {
    return (
      <>
        <ShowError style={style} error={error} setError={setError} />
        <FreshAuthModal {...freshAuthModalProps} />
      </>
    );
  }

  if (secret == null) {
    return (
      <>
        <PaymentProgress
          title="Preparing secure checkout"
          description="CoCalc is opening the Stripe payment form. This usually takes a few seconds."
          targetSeconds={8}
          style={style}
        />
        <FreshAuthModal {...freshAuthModalProps} />
      </>
    );
  }

  return (
    <div>
      {progressPhase === "loading-form" && (
        <PaymentProgress
          title="Preparing secure checkout"
          description="CoCalc is opening the Stripe payment form. This usually takes a few seconds."
          targetSeconds={8}
        />
      )}
      {progressPhase === "confirming" && (
        <PaymentProgress
          title="Confirming your payment"
          description="Stripe has your payment details. CoCalc is waiting for final confirmation and will activate your purchase automatically, usually within 30 seconds."
          targetSeconds={30}
        />
      )}
      {!loading && !hasPaymentMethods && (
        <CheckoutNote>
          Secure checkout is handled by Stripe. After payment, CoCalc confirms
          your purchase automatically; this usually takes under 30 seconds.
        </CheckoutNote>
      )}
      <EmbeddedCheckoutProvider
        options={{
          fetchClientSecret: async () => secret.clientSecret,
          onComplete: async () => {
            try {
              setError("");
              setLoading(true);
              setProgressPhase("confirming");
              await processPaymentIntents({
                checkout_session_id: secret.sessionId,
                strict: true,
              });
              onFinished?.(stripeToMoney(totalStripe).toNumber());
            } catch (err) {
              setError(`${err}`);
            } finally {
              setLoading(false);
              setProgressPhase(null);
            }
          },
        }}
        stripe={loadStripe()}
      >
        <EmbeddedCheckout className="cc-stripe-embedded-checkout" />
      </EmbeddedCheckoutProvider>
      <FreshAuthModal {...freshAuthModalProps} />
    </div>
  );
}

export function FinishStripePayment(props: {
  paymentIntent;
  style?;
  onFinished?;
}) {
  const emailVerificationRequired = useEmailVerificationRequired();
  if (emailVerificationRequired) {
    return (
      <VerifyEmailRequiredPanel
        compact
        title="Verify your email before completing payment"
        description="Please verify your email address before completing purchases."
        style={props.style}
      />
    );
  }
  return <FinishStripePaymentInner {...props} />;
}

function FinishStripePaymentInner({
  paymentIntent,
  style,
  onFinished,
}: {
  paymentIntent;
  style?;
  onFinished?;
}) {
  const { resolved } = useAppearance();
  const [error, setError] = useState<string>("");
  const [customerSession, setCustomerSession] =
    useState<CustomerSessionSecret | null>(null);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  useEffect(() => {
    (async () => {
      try {
        await runFreshAuthAction(async () => {
          setCustomerSession(await getCustomerSession());
        });
      } catch (err) {
        setError(`${err}`);
      }
    })();
  }, [paymentIntent, runFreshAuthAction]);

  if (error) {
    return (
      <>
        <ShowError style={style} error={error} setError={setError} />
        <FreshAuthModal {...freshAuthModalProps} />
      </>
    );
  }

  if (customerSession == null) {
    return <BigSpin style={style} />;
  }

  return (
    <Elements
      options={{
        ...customerSession,
        clientSecret: paymentIntent.client_secret,
        appearance: {
          theme: resolved === "dark" ? "night" : "stripe",
        },
        loader: "never",
      }}
      stripe={loadStripe()}
    >
      <PaymentForm
        style={style}
        onFinished={onFinished}
        paymentIntent={paymentIntent}
      />
      <FreshAuthModal {...freshAuthModalProps} />
    </Elements>
  );
}

function PaymentForm({ style, onFinished, paymentIntent }) {
  const finalized =
    paymentIntent.status == "succeeded" || paymentIntent.status == "canceled";
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const stripe = useStripe();
  const elements = useElements();
  const [ready, setReady] = useState<boolean>(false);

  const handleSubmit = async (e) => {
    e.preventDefault();

    if (!stripe || !elements) {
      // Stripe.js hasn't yet loaded.
      // Make sure to disable form submission until Stripe.js has loaded.
      return;
    }

    try {
      setIsSubmitting(true);

      const { error } = await stripe.confirmPayment({
        elements,
        redirect: "if_required",
        confirmParams: {
          // because we use strict auth cookies, this can't be a page that requires
          // sign in.
          return_url: `${window.location.origin}${appBasePath}`,
        },
      });

      if (error?.type === "card_error" || error?.type === "validation_error") {
        // Not paid, so there is nothing to process. The person can correct it
        // and try again.
        setMessage(error.message ?? NOT_PAID);
        return;
      }

      try {
        await processPaymentIntents({
          payment_intent_id: paymentIntent.id,
          strict: true,
        });
      } catch (err) {
        console.warn("issue processing payment", err);
        // would usually be due to throttling, but could be network went down or
        // cocalc went down at exactly the wrong time.
        console.log("try again in 15s...");
        await delay(15000);
        try {
          await processPaymentIntents({
            payment_intent_id: paymentIntent.id,
            strict: true,
          });
        } catch (err) {
          console.warn("still failing to process payment", err);
          setMessage(
            isCanceled(err)
              ? CANCELED
              : isNotPaid(err)
                ? NOT_PAID
                : error
                  ? `Your payment could not be confirmed. Please check the payment status panel before you try again. ${error.message ?? ""}`
                  : `Your payment appears to have gone through, but CoCalc has not yet recorded it. Please close this dialog and check the payment status panel. ${err}`,
          );
          return;
          // still failing -- a backend maintenance task does
          // handle any missed payments within a few minutes.
          // And also there is the "payment status" panel.
        }
      }
      if (!error) {
        setSuccess(true);
        onFinished?.();
        return;
      }
      setMessage("An unexpected error occurred.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div style={style}>
      {!ready && <BigSpin />}
      {isSubmitting && (
        <PaymentProgress
          title="Confirming your payment"
          description="Stripe has your payment details. CoCalc is waiting for final confirmation and will finish this purchase automatically."
          targetSeconds={30}
        />
      )}
      <PaymentElement
        onReady={() => {
          setReady(true);
        }}
        options={{
          layout: "tabs",
        }}
      />
      {ready && (
        <ConfirmButton
          label={<>Use this Payment Method</>}
          showAddress
          disabled={
            success ||
            finalized ||
            isSubmitting ||
            !stripe ||
            !elements ||
            !ready
          }
          onClick={handleSubmit}
          success={success}
          isSubmitting={isSubmitting}
          cancellablePaymentIntentId={!finalized ? paymentIntent.id : undefined}
          cancelText="Close"
          onCancel={() => {
            onFinished?.();
          }}
        />
      )}
      {/* Show error message */}
      <ShowError
        error={message}
        style={{ marginTop: "10px" }}
        setError={setMessage}
      />
    </div>
  );
}

function CheckoutNote({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        color: UI_COLORS.secondary,
        fontSize: "10pt",
        margin: "0 auto 12px",
        maxWidth: "620px",
        textAlign: "center",
      }}
    >
      {children}
    </div>
  );
}

function PaymentProgress({
  title,
  description,
  targetSeconds,
  style,
}: {
  title: string;
  description: string;
  targetSeconds: number;
  style?;
}) {
  const [percent, setPercent] = useState(8);

  useEffect(() => {
    const started = Date.now();
    setPercent(8);
    const interval = setInterval(() => {
      const elapsed = Date.now() - started;
      const next = Math.min(95, 8 + (elapsed / (targetSeconds * 1000)) * 87);
      setPercent(Math.round(next));
    }, 500);
    return () => clearInterval(interval);
  }, [targetSeconds, title]);

  return (
    <Card
      size="small"
      style={{
        ...style,
        background: UI_COLORS.infoBg,
        borderColor: UI_COLORS.border,
        margin: "12px auto",
        maxWidth: "640px",
        textAlign: "left",
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: "6px" }}>{title}</div>
      <Progress percent={percent} showInfo={false} status="active" />
      <div style={{ color: UI_COLORS.secondary, marginTop: "6px" }}>
        {description}
      </div>
    </Card>
  );
}

export function ConfirmButton({
  disabled,
  onClick,
  success,
  isSubmitting,
  label,
  notPrimary,
  onCancel,
  showAddress,
  cancellablePaymentIntentId,
  cancelText,
}: {
  disabled?: boolean;
  onClick;
  success?: boolean;
  isSubmitting?: boolean;
  label;
  notPrimary?: boolean;
  onCancel?: Function;
  showAddress?: boolean;
  cancelText?: string;
  // if given, also include button to cancel the given payment intent
  cancellablePaymentIntentId?: string;
}) {
  return (
    <div style={{ marginTop: "15px", display: "flex" }}>
      <div style={{ margin: "auto" }}>
        <Space wrap>
          {onCancel != null && (
            <Button
              size="large"
              onClick={() => onCancel()}
              style={{ height: "44px" }}
            >
              {cancelText ?? "Cancel"}
            </Button>
          )}
          <Button
            size="large"
            style={
              {
                minWidth: "150px",
                height: "44px",
                maxWidth: "100%",
              } /* button sized to match stripe's */
            }
            type={notPrimary ? undefined : "primary"}
            disabled={disabled || isSubmitting}
            onClick={onClick}
          >
            {!success && (
              <>
                {label}
                {isSubmitting && <Spin style={{ marginLeft: "15px" }} />}
              </>
            )}
            {success && <>Purchase Successfully Completed!</>}
          </Button>
          {showAddress && (
            <AddressButton
              disabled={disabled || isSubmitting}
              size="large"
              style={{ height: "44px" }}
            />
          )}
          {!!cancellablePaymentIntentId && (
            <CancelPaymentIntent
              paymentIntentId={cancellablePaymentIntentId}
              disabled={disabled || isSubmitting}
              size="large"
              style={{ height: "44px" }}
              onCancel={onCancel}
            />
          )}
        </Space>
      </div>
    </div>
  );
}

export function BigSpin({ style, tip = "Loading" }: { style?; tip?: string }) {
  return (
    <div style={{ ...style, textAlign: "center" }}>
      <Spin
        description={tip}
        size="large"
        styles={{ section: { color: UI_COLORS.link } }}
      >
        <div
          style={{
            padding: 50,
            background: UI_COLORS.inset,
            borderRadius: 4,
          }}
        />
      </Spin>
    </div>
  );
}

export function AddPaymentMethodButton({
  style,
  onFinished,
}: {
  style?;
  onFinished?;
}) {
  const [show, setShow] = useState<boolean>(false);
  const button = (
    <Button onClick={() => setShow(!show)}>
      <Icon name="plus-circle" /> Add Payment Method
    </Button>
  );
  if (!show) {
    return button;
  }
  return (
    <div
      style={{
        display: "inline-block",
        maxWidth: "450px",
        width: "100%",
        ...style,
      }}
    >
      {button}
      {show && (
        <AddPaymentMethodModal
          onCancel={() => setShow(false)}
          onFinished={() => {
            setShow(false);
            onFinished?.();
          }}
        />
      )}
    </div>
  );
}

export function AddPaymentMethodModal({
  onCancel,
  onFinished,
}: {
  onCancel: () => void;
  onFinished?: () => void;
}) {
  return (
    <BillingSetupModal
      onCancel={onCancel}
      onFinished={onFinished}
      requirePaymentMethod
      title="Add Payment Method"
    />
  );
}

export function BillingSetupModal({
  onCancel,
  onFinished,
  requirePaymentMethod,
  title = requirePaymentMethod ? "Add Payment Method" : "Billing Details",
}: {
  onCancel: () => void;
  onFinished?: () => void;
  requirePaymentMethod: boolean;
  title?: ReactNode;
}) {
  const [addressSaved, setAddressSaved] = useState<boolean>(false);
  const [billingDetails, setBillingDetails] = useState<any>(null);
  const [checkingAddress, setCheckingAddress] =
    useState<boolean>(requirePaymentMethod);
  const [addressCheckError, setAddressCheckError] = useState<string>("");
  const stripeEnabled = !!useTypedRedux("customize", "stripe_enabled");

  useEffect(() => {
    let active = true;

    if (!stripeEnabled || !requirePaymentMethod) {
      setAddressSaved(false);
      setCheckingAddress(false);
      setAddressCheckError("");
      return;
    }

    setCheckingAddress(true);
    setAddressCheckError("");
    (async () => {
      try {
        const customer = await getStripeCustomer();
        if (active) {
          setAddressSaved(hasUsableBillingDetails(customer));
        }
      } catch (err) {
        if (active) {
          setAddressCheckError(`${err}`);
        }
      } finally {
        if (active) {
          setCheckingAddress(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [requirePaymentMethod, stripeEnabled]);

  const finishAddress = (details?: any) => {
    if (requirePaymentMethod) {
      setBillingDetails(details ?? null);
      setAddressSaved(true);
    } else {
      onFinished?.();
    }
  };
  return (
    <Modal open title={title} onCancel={onCancel} onOk={onCancel} footer={[]}>
      {!stripeEnabled ? (
        <Alert
          showIcon
          type="warning"
          title="Card billing is not configured on this site."
          description="Billing details and payment methods can only be managed after an administrator configures Stripe billing."
        />
      ) : checkingAddress ? (
        <BigSpin tip="Checking billing details..." />
      ) : addressCheckError ? (
        <ShowError error={addressCheckError} setError={setAddressCheckError} />
      ) : !addressSaved ? (
        <Space vertical size="middle" style={{ width: "100%" }}>
          <Alert
            showIcon
            type="info"
            title="Enter your billing name and address first."
            description="CoCalc uses this for receipts, invoices, and tax calculation."
          />
          <StripeAddressElement onFinished={finishAddress} showCancel={false} />
        </Space>
      ) : (
        <CollectPaymentMethod
          billingDetails={billingDetails}
          onFinished={onFinished}
        />
      )}
    </Modal>
  );
}

function CollectPaymentMethod(props: {
  billingDetails?: any;
  style?;
  onFinished?;
}) {
  const emailVerificationRequired = useEmailVerificationRequired();
  if (emailVerificationRequired) {
    return (
      <VerifyEmailRequiredPanel
        compact
        title="Verify your email before adding a payment method"
        description="Please verify your email address before adding payment methods or starting membership trials."
        style={props.style}
      />
    );
  }
  return <CollectPaymentMethodInner {...props} />;
}

function CollectPaymentMethodInner({
  billingDetails,
  style,
  onFinished,
}: {
  billingDetails?: any;
  style?;
  onFinished?;
}) {
  const { resolved } = useAppearance();
  const [error, setError] = useState<string>("");
  const [secret, setSecret] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const stripeEnabled = !!useTypedRedux("customize", "stripe_enabled");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const load = async () => {
    try {
      setLoading(true);
      setError("");
      await runFreshAuthAction(async () => {
        const intent = await createSetupIntent({
          description: "Add a new payment method.",
          ...(billingDetails ? { billing_details: billingDetails } : {}),
        });
        setSecret(intent);
      });
    } catch (err) {
      setError(`${err}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (stripeEnabled) {
      load();
    }
  }, [stripeEnabled]);

  if (!stripeEnabled) {
    return (
      <Alert
        showIcon
        style={style}
        type="warning"
        title="Card billing is not configured on this site."
        description="Payment methods can only be added after an administrator configures Stripe billing."
      />
    );
  }

  if (loading) {
    return (
      <>
        <BigSpin style={style} tip="Loading payment form..." />
        <FreshAuthModal {...freshAuthModalProps} />
      </>
    );
  }

  if (error) {
    return (
      <ShowError
        style={style}
        error={error}
        setError={(error) => {
          setError(error);
          load();
        }}
      />
    );
  }

  if (secret == null) {
    return (
      <>
        <BigSpin style={style} tip="Loading payment form..." />
        <FreshAuthModal {...freshAuthModalProps} />
      </>
    );
  }

  return (
    <>
      <Elements
        options={{
          ...secret,
          appearance: {
            theme: resolved === "dark" ? "night" : "stripe",
          },
          loader: "never",
        }}
        stripe={loadStripe()}
      >
        <FinishCollectingPaymentMethod
          style={style}
          onFinished={onFinished}
          setError={setError}
        />
      </Elements>
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}

function FinishCollectingPaymentMethod({ style, onFinished, setError }) {
  const stripe = useStripe();
  const elements = useElements();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    setTimeout(() => setLoading(false), 3000);
  }, []);

  if (!stripe || !elements) {
    return <BigSpin style={style} tip="Loading payment form..." />;
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!stripe || !elements) {
      // Stripe.js hasn't yet loaded.
      // Make sure to disable form submission until Stripe.js has loaded.
      return;
    }
    try {
      setIsSubmitting(true);
      const { error } = await stripe.confirmSetup({
        elements,
        redirect: "if_required",
        confirmParams: {
          return_url: `${window.location.origin}${appBasePath}`,
        },
      });
      if (!error) {
        onFinished?.();
      } else {
        setError(error.message ?? "");
      }
    } catch (err) {
      setError(`${err}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div style={style}>
      {loading && <BigSpin tip="Loading payment form..." />}
      <PaymentElement />
      <ConfirmButton
        disabled={loading}
        isSubmitting={isSubmitting}
        onClick={handleSubmit}
        label={"Save Payment Method"}
      />
    </div>
  );
}
