export interface LineItem {
  amount: number; // amount in US Dollars
  description: string;
  tax?: boolean; // if true, this line item represents tax
  extra?: boolean; // if true, should render as an "extra" line item at the bottom, e.g., "Total" on a receipt. Mainly for rendering invoices, etc.
  bold?: boolean; // purely for rendering
}

// Error code of a purchase that failed before anything could be charged.
export const PAYMENT_NOT_STARTED = "payment_not_started";

export interface PaymentIntentSecret {
  clientSecret?: string;
  customerSessionClientSecret?: string;
  payment_intent?: string;
  hosted_invoice_url?: string;
}

export interface CheckoutSessionSecret {
  clientSecret: string;
  sessionId: string;
}

export interface CustomerSessionSecret {
  customerSessionClientSecret?: string;
}

export const PAYMENT_INTENT_REASONS = [
  "duplicate",
  "fraudulent",
  "requested_by_customer",
  "abandoned",
];

export type PaymentIntentCancelReason = (typeof PAYMENT_INTENT_REASONS)[number];

export interface CheckoutSessionOptions {
  // unique for open payments - short unique string describing where/what payment is
  purpose: string;
  // string to show to the user
  description: string;
  // what is being purchased
  lineItems: LineItem[];
  return_url?: string;
  // Stable for the lifetime of one embedded checkout component. A remount must
  // get a different Stripe session, since a client secret can only back one
  // Embedded Checkout object in a browser runtime.
  checkout_instance_id?: string;
  // optional extra metadata: MUST NOT use 'purpose', 'account_id',
  // 'confirm' or 'processed' as key.  as a key.
  metadata?: { [key: string]: string };
}

export interface StripeData {
  has_more: boolean;
  data: any[];
  object: "list";
  url?: string;
}

export interface PaymentMethodData extends StripeData {
  default_payment_method?: string;
}
