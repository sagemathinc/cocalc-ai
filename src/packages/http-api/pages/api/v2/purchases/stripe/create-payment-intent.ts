import getAccountId from "@cocalc/http-api/lib/account/get-account";
import {
  billingAuthorityErrorAttrs,
  executeBillingHttpCommand,
} from "@cocalc/server/purchases/billing-authority/client";
import getParams from "@cocalc/http-api/lib/api/get-params";
import userIsInGroup from "@cocalc/server/accounts/is-in-group";
import {
  getCurrentAuthSession,
  requireFreshAuth,
} from "@cocalc/server/auth/auth-sessions";
import { requireDangerousSessionAuth } from "@cocalc/server/conat/api/dangerous-session-auth";
import throttle from "@cocalc/util/api/throttle";
import { isValidUUID } from "@cocalc/util/misc";
import { assertPaymentCheckoutAllowed } from "@cocalc/server/launch/kill-switches";
import { assertInteractivePaymentPurpose } from "@cocalc/server/purchases/stripe/util";

export default async function handle(req, res) {
  try {
    res.json(await get(req));
  } catch (err) {
    res.json({
      error: `${err.message}`,
      ...(err?.code != null ? { code: err.code } : {}),
      ...billingAuthorityErrorAttrs(err),
    });
    return;
  }
}

// With the same key, a purchase that is sent again (no answer, or not one that
// the browser understands) is the same purchase, for us and for Stripe.
function repeatable(account_id: string, idempotency_key?: string) {
  if (idempotency_key == null) return {};
  return {
    idempotency_key,
    idempotencyKeyPrefix: `interactive-payment:${account_id}:${idempotency_key}`,
  };
}

async function get(req) {
  if (req.header("Authorization")) {
    throw Error("API keys are not allowed to modify Stripe billing details");
  }
  const {
    user_account_id,
    lineItems,
    purpose,
    description,
    metadata,
    idempotency_key,
  } = getParams(req);
  if (idempotency_key != null && !isValidUUID(idempotency_key)) {
    throw Error("idempotency_key must be a uuid");
  }
  await assertPaymentCheckoutAllowed();
  let result;
  if (user_account_id) {
    // admin version
    const admin_account_id = await getAccountId(req);
    if (admin_account_id == null) {
      throw Error("must be signed in");
    }
    throttle({
      account_id: admin_account_id,
      endpoint: "purchases/stripe/create-payment-intent",
    });
    if (!(await userIsInGroup(admin_account_id, "admin"))) {
      throw Error("only admins can create a payment");
    }
    const session = await getCurrentAuthSession({
      req,
      account_id: admin_account_id,
    });
    await requireDangerousSessionAuth({
      account_id: admin_account_id,
      session_hash: session.session_hash,
      require_second_factor: true,
      allow_actor_impersonation: false,
    });
    result = await executeBillingHttpCommand("create-payment-intent", {
      account_id: user_account_id,
      actor_account_id: admin_account_id,
      lineItems,
      description,
      purpose,
      metadata,
      ...repeatable(user_account_id, idempotency_key),
    });
  } else {
    const account_id = await getAccountId(req);
    if (account_id == null) {
      throw Error("must be signed in");
    }
    throttle({
      account_id,
      endpoint: "purchases/stripe/create-payment-intent",
    });
    await requireFreshAuth({
      req,
      account_id,
      allow_actor_impersonation: true,
    });
    assertInteractivePaymentPurpose(purpose);
    result = await executeBillingHttpCommand("create-payment-intent", {
      account_id,
      description,
      lineItems,
      purpose,
      metadata,
      requireAddress: true,
      ...repeatable(account_id, idempotency_key),
    });
  }
  return { success: true, ...(result ?? {}) };
}
