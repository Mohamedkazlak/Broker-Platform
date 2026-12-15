import crypto from "crypto";
import { brokerModel } from "../models/brokerModel.js";
import { paymentModel } from "../models/paymentModel.js";
import {
  applyPlanChange,
  resolvePlanChange,
} from "../services/subscription.js";
import {
  applyLockedDomainQuote,
  domainLockSessionFields,
  isNewCustomDomainPurchase,
  lockCustomDomainForCheckout,
} from "../services/domainCheckout.js";
import { assertOfferedCustomDomainTld } from "../services/domainPricing.js";
import { isValidCustomDomainFormat } from "../config/domains.js";
import { sameMoney } from "../utils/money.js";
import {
  buildOrderSummary,
  buildRegistrationOrderSummary,
} from "../utils/orderSummary.js";
import {
  assertRegistrationFormData,
  provisionBrokerAccount,
  resolveDomainFields,
  signInWithPassword,
} from "./authController.js";
import { PLANS_BY_ID } from "../config/plans.js";
import { requireAppUrl } from "../config/reachiPayment.js";
import {
  createPaymentSession,
  verifyWebhookSignature,
} from "../services/reachiPaymentClient.js";
import {
  encryptRegistrationPayload,
  decryptRegistrationPayload,
} from "../utils/registrationPayload.js";
import { createClaimToken, hashClaimToken } from "../utils/claimToken.js";
import { resolveBrokerIdFromAuth } from "../utils/resolveBrokerFromAuth.js";
import { startDomainFulfillment } from "../services/domainFulfillment.js";

/** Only the onboarding payment page is a valid return destination. */
const RETURN_PATH_PATTERN = /^\/[a-z]{2}\/payment$/;

function buildReturnUrl(returnPath) {
  if (typeof returnPath !== "string" || !RETURN_PATH_PATTERN.test(returnPath)) {
    throw Object.assign(new Error("Invalid returnPath"), { status: 400 });
  }
  // Always the main host (NEXT_PUBLIC_APP_URL), whichever host started the
  // checkout: the gateway only has to know that one origin. The client then
  // forwards the buyer to their broker's own host once the result is known.
  return `${requireAppUrl()}${returnPath}`;
}

const CONNECTING_DOMAIN_STATUSES = new Set([
  "registering",
  "dns_pending",
  "attaching",
  "verifying",
]);

/**
 * Client-facing checkout status. Once the payment is confirmed the client
 * must never be sent back to the pay form:
 *   processing        paid; domain purchase / account activation running
 *   completed         paid and the account is active (domainPhase says
 *                     whether the custom domain is live yet)
 *   needs_attention   paid and the domain is ours, but setup stopped; an
 *                     admin finishes it (no refund, no second purchase)
 *   failed            domain registration failed and the payment is refunded
 *
 * domainPhase (custom-domain checkouts only):
 *   buying | connecting | active | attention
 */
export function toStatusDto(session, broker = null) {
  if (!session) return null;

  const fulfillment = session.domain_fulfillment_status || "none";
  const refundRequested =
    !!session.refund_status && session.refund_status !== "none";
  let status = session.status;
  let failureReason = null;

  if (session.status === "completed") {
    if (fulfillment === "pending" || fulfillment === "registering") {
      status = "processing";
    } else if (
      fulfillment === "needs_review" ||
      (fulfillment === "failed" && !refundRequested)
    ) {
      status = "needs_attention";
    } else if (fulfillment === "failed") {
      status = "failed";
      failureReason =
        session.refund_reason ||
        "We couldn't set up your custom domain. Your payment is being refunded.";
    }
  } else if (session.status === "refunded" && fulfillment === "failed") {
    status = "failed";
    failureReason =
      session.refund_reason ||
      "We couldn't set up your custom domain. Your payment was refunded.";
  }

  return {
    orderId: session.order_id,
    status,
    package: session.package,
    amount: Number(session.amount),
    currency: session.currency,
    failureReason,
    domainFulfillmentStatus: fulfillment,
    customDomain: session.requested_custom_domain ?? null,
    domainPhase: domainPhaseFor(status, session, broker),
  };
}

function domainPhaseFor(status, session, broker) {
  if (!sessionNeedsDomainFulfillment(session)) return null;
  if (status === "processing") return "buying";
  if (status === "needs_attention") return "attention";
  if (status !== "completed") return null;

  const domainStatus = broker?.domain_status ?? null;
  if (domainStatus === "active") return "active";
  if (domainStatus === "needs_review" || domainStatus === "failed") {
    return "attention";
  }
  if (!domainStatus || CONNECTING_DOMAIN_STATUSES.has(domainStatus)) {
    return "connecting";
  }
  return "attention";
}

function sessionNeedsDomainFulfillment(session) {
  return (
    !!session?.requested_custom_domain &&
    session.domain_fulfillment_status &&
    session.domain_fulfillment_status !== "none"
  );
}

/**
 * POST /api/payments/checkout
 *
 * Draft signup (no account yet, mirrors Instapay's draft path):
 *   Body: { formData, package, packageCategory, domain, returnPath }
 * Existing broker upgrade (Authorization Bearer):
 *   Body: { returnPath }
 *
 * Creates a payment_sessions row + a payment.reachi.ai checkout session and
 * hands back { payUrl, claimToken } for the client to redirect to. Nothing
 * about the broker/account changes here — only the webhook (source of truth)
 * does that once payment actually clears.
 */
export const checkout = async (req, res, next) => {
  try {
    const brokerId = await resolveBrokerIdFromAuth(req);

    // Must be awaited, not just returned: a bare `return checkoutForX(...)`
    // hands back a pending promise before this try/catch is done running,
    // so a later rejection (e.g. Reachi rejecting our return_url) skips this
    // catch entirely and falls through to the generic error handler, which
    // only reads `err.statusCode` (not our `err.status`) and — in
    // production — masks everything as an opaque 500. Awaiting keeps the
    // rejection inside this try block so the real status/message make it
    // back to the client.
    if (brokerId) {
      await checkoutForBroker(req, res, brokerId);
    } else {
      await checkoutForDraft(req, res);
    }
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        status: "error",
        error: error.message,
        reason: error.reason,
        errors: error.errors,
        ...(error.summary ? { summary: error.summary } : {}),
      });
    }
    next(error);
  }
};

/**
 * The buyer confirms the total they were shown. If the server's locked total
 * differs (name.com price or exchange rate moved since the summary loaded),
 * refuse with the new summary instead of charging an amount they never saw.
 * The server's figure is always the one charged — this only blocks.
 */
function assertExpectedTotal(expectedTotal, summary) {
  if (expectedTotal === undefined || expectedTotal === null) return;
  if (!sameMoney(expectedTotal, summary.total)) {
    throw Object.assign(
      new Error("The price changed. Please review the new total."),
      { status: 409, reason: "priceChanged", summary },
    );
  }
}

async function checkoutForBroker(req, res, brokerId) {
  const broker = await brokerModel.findById(brokerId);
  if (!broker) {
    return res.status(404).json({ status: "error", error: "Broker not found" });
  }

  // An upgrade / downgrade names the plan (and optionally the domain) it is
  // paying for; without one this is the normal "pay for the plan already on my
  // row" case.
  const change = await resolvePlanChange(broker, {
    package: req.body?.package,
    packageCategory: req.body?.packageCategory,
    domain: req.body?.domain,
  });

  if (!change) {
    if (broker.package === "free") {
      return res.status(400).json({
        status: "error",
        error: "The Free plan doesn't require payment",
      });
    }

    if (broker.subscription_status === "active") {
      return res
        .status(400)
        .json({ status: "error", error: "Subscription is already active" });
    }
  }

  const returnUrl = buildReturnUrl(req.body?.returnPath);
  const targetDomainType = change?.domain_type ?? broker.domain_type;
  const targetCustomDomain = change?.custom_domain ?? broker.custom_domain;
  const domainAlreadyOwned =
    targetDomainType === "custom" &&
    !!targetCustomDomain &&
    targetCustomDomain === broker.custom_domain;

  let summary = change
    ? change.summary
    : await buildOrderSummary(broker, { domainAlreadyOwned });

  let domainLock = null;
  if (isNewCustomDomainPurchase(summary, domainAlreadyOwned)) {
    domainLock = await lockCustomDomainForCheckout(summary.customDomain, {
      excludeBrokerId: brokerId,
    });
    summary = applyLockedDomainQuote(summary, domainLock);
  }
  assertExpectedTotal(req.body?.expectedTotal, summary);

  const orderId = `bp_${crypto.randomUUID()}`;
  const { token, hash } = createClaimToken();

  const created = await paymentModel.create({
    orderId,
    brokerId,
    package: change?.package ?? broker.package,
    packageCategory: change?.packageCategory ?? broker.package_category,
    amount: summary.total,
    currency: summary.currency,
    claimTokenHash: hash,
    // Plan change and new-domain draft holds: webhook / fulfillment read these.
    requestedDomainType: change?.domain_type ?? (domainLock ? "custom" : null),
    requestedSubdomain: change?.subdomain ?? null,
    requestedCustomDomain: domainLock?.domain ?? change?.custom_domain ?? null,
    ...domainLockSessionFields(domainLock),
    domainFulfillmentStatus: domainLock ? "pending" : "none",
  });

  let session;
  try {
    session = await createPaymentSession({
      orderId,
      amount: summary.total.toFixed(2),
      currency: summary.currency,
      description: summary.planName,
      customer: {
        name: `${broker.first_name ?? ""} ${broker.last_name ?? ""}`.trim(),
        email: broker.email,
        phone: broker.phone_number,
      },
      returnUrl,
      items: buildLineItems(summary),
    });
  } catch (error) {
    await paymentModel.update(created.id, { status: "failed" });
    throw error;
  }

  const holdExpiresAt = session.expires_at ?? domainLock?.holdExpiresAt ?? null;
  await paymentModel.update(created.id, {
    session_id: session.session_id,
    pay_url: session.pay_url,
    expires_at: session.expires_at,
    ...(domainLock ? { domain_hold_expires_at: holdExpiresAt } : {}),
  });

  res.json({ status: "success", payUrl: session.pay_url, claimToken: token });
}

async function checkoutForDraft(req, res) {
  const {
    formData,
    package: pkg,
    packageCategory,
    domain,
    returnPath,
    expectedTotal,
  } = req.body ?? {};

  assertRegistrationFormData(formData);

  const plan = PLANS_BY_ID[pkg];
  if (!plan || pkg === "free") {
    return res
      .status(400)
      .json({ status: "error", error: "This plan doesn't require payment" });
  }

  const normalizedEmail = String(formData.email).trim().toLowerCase();
  const existingEmail = await brokerModel.findByEmail(normalizedEmail);
  if (existingEmail) {
    return res.status(409).json({
      status: "error",
      error: "An account with this email already exists",
    });
  }

  const returnUrl = buildReturnUrl(returnPath);
  const domainFields = await resolveDomainFields(formData, pkg, domain);
  let summary = await buildRegistrationOrderSummary(pkg, domainFields);

  let domainLock = null;
  if (isNewCustomDomainPurchase(summary, false)) {
    domainLock = await lockCustomDomainForCheckout(summary.customDomain);
    summary = applyLockedDomainQuote(summary, domainLock);
  }
  assertExpectedTotal(expectedTotal, summary);

  const orderId = `bp_${crypto.randomUUID()}`;
  const { token, hash } = createClaimToken();

  const registrationPayload = encryptRegistrationPayload({
    formData: { ...formData, email: normalizedEmail },
    package: pkg,
    packageCategory,
    domain,
    domainFields,
  });

  const created = await paymentModel.create({
    orderId,
    brokerId: null,
    package: pkg,
    packageCategory,
    amount: summary.total,
    currency: summary.currency,
    registrationPayload,
    claimTokenHash: hash,
    requestedDomainType: domainFields.domain_type,
    requestedSubdomain: domainFields.subdomain,
    requestedCustomDomain: domainLock?.domain ?? domainFields.custom_domain,
    ...domainLockSessionFields(domainLock),
    domainFulfillmentStatus: domainLock ? "pending" : "none",
  });

  let session;
  try {
    session = await createPaymentSession({
      orderId,
      amount: summary.total.toFixed(2),
      currency: summary.currency,
      description: summary.planName,
      customer: {
        name: `${formData.firstName ?? ""} ${formData.lastName ?? ""}`.trim(),
        email: normalizedEmail,
        phone: formData.phone,
      },
      returnUrl,
      items: buildLineItems(summary),
    });
  } catch (error) {
    await paymentModel.update(created.id, { status: "failed" });
    throw error;
  }

  const holdExpiresAt = session.expires_at ?? domainLock?.holdExpiresAt ?? null;
  await paymentModel.update(created.id, {
    session_id: session.session_id,
    pay_url: session.pay_url,
    expires_at: session.expires_at,
    ...(domainLock ? { domain_hold_expires_at: holdExpiresAt } : {}),
  });

  res.json({ status: "success", payUrl: session.pay_url, claimToken: token });
}

/**
 * The plan + domain a completed session paid for. Sessions created before plan
 * changes existed have no requested_* values, so they fall back to the broker's
 * own — making approval a plain activation.
 */
async function planChangeFromSession(session) {
  const broker = await brokerModel.findById(session.broker_id);
  const domainType = session.requested_domain_type ?? broker.domain_type;
  const customDomain =
    session.requested_custom_domain ?? broker.custom_domain ?? null;
  const wantsCustom = domainType === "custom" && !!customDomain;

  return {
    package: session.package ?? broker.package,
    packageCategory: session.package_category ?? broker.package_category,
    domain_type: wantsCustom ? "custom" : "subdomain",
    subdomain: session.requested_subdomain ?? broker.subdomain,
    custom_domain: wantsCustom ? customDomain : null,
  };
}

function buildLineItems(summary) {
  const items = [
    {
      name: summary.planName,
      quantity: 1,
      amount: summary.planPrice.toFixed(2),
    },
  ];
  if (summary.customDomain && summary.domainPrice > 0) {
    items.push({
      name: `Custom domain (${summary.customDomain})`,
      quantity: 1,
      amount: summary.domainPrice.toFixed(2),
    });
  }
  return items;
}

/**
 * GET /api/payments/quote?package=&domainType=&customDomain=
 * Public order summary for the signup draft (no account yet), priced on the
 * server exactly like checkout: plan price + live domain quote (wholesale +
 * service fee at the current rate). Signed-in brokers use
 * GET /api/brokers/:id/order-summary instead.
 */
export const getCheckoutQuote = async (req, res, next) => {
  try {
    const pkg = String(req.query.package ?? "");
    const plan = PLANS_BY_ID[pkg];
    if (!plan || pkg === "free") {
      return res
        .status(400)
        .json({ status: "error", error: "This plan doesn't require payment" });
    }

    const domainType =
      req.query.domainType === "custom" ? "custom" : "subdomain";
    const customDomain = String(req.query.customDomain ?? "")
      .trim()
      .toLowerCase();

    if (domainType === "custom") {
      if (!plan.customDomain) {
        return res.status(400).json({
          status: "error",
          error: "Custom domains are not available on this plan",
          reason: "planNotEligible",
        });
      }
      if (!isValidCustomDomainFormat(customDomain)) {
        return res.status(400).json({
          status: "error",
          error: "Enter a valid custom domain",
          reason: "invalid",
        });
      }
      await assertOfferedCustomDomainTld(customDomain);
    }

    const summary = await buildRegistrationOrderSummary(pkg, {
      domain_type: domainType,
      custom_domain: domainType === "custom" ? customDomain : null,
    });
    res.json({ status: "success", summary });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ status: "error", error: error.message, reason: error.reason });
    }
    next(error);
  }
};

/**
 * GET /api/payments/status?token=...
 * Public claim-token poll — mirrors GET /api/instapay/status. The webhook is
 * what actually flips `status`; this just lets the return page watch for it.
 */
export const getCheckoutStatus = async (req, res, next) => {
  try {
    const token = String(req.query.token ?? "").trim();
    if (!token) {
      return res
        .status(400)
        .json({ status: "error", error: "Claim token is required" });
    }

    const session = await paymentModel.findByClaimTokenHash(
      hashClaimToken(token),
    );
    if (!session) {
      return res
        .status(404)
        .json({ status: "error", error: "Payment session not found" });
    }

    let subdomain = null;
    let authSession = null;
    let broker = null;

    if (session.broker_id) {
      broker = await brokerModel.findById(session.broker_id).catch((err) => {
        console.error("Payment status: broker lookup failed:", err);
        return null;
      });
      subdomain = broker?.subdomain ?? null;
    }

    const dto = toStatusDto(session, broker);

    // Auth handoff once the account exists and the job is no longer touching
    // it: no domain buy, registered, or flagged for admin. Never mid-purchase.
    const handOffReady =
      !sessionNeedsDomainFulfillment(session) ||
      ["registered", "needs_review", "failed"].includes(
        session.domain_fulfillment_status,
      );

    if (broker) {
      if (
        session.status === "completed" &&
        handOffReady &&
        session.registration_payload
      ) {
        // Draft signup that just got provisioned — hand off a signed-in
        // session the same way Instapay's claim poll does.
        try {
          const decrypted = decryptRegistrationPayload(
            session.registration_payload,
          );
          authSession = await signInWithPassword(
            decrypted.formData.email,
            decrypted.formData.password,
          );
          await paymentModel.update(session.id, { registration_payload: null });
        } catch (handOffErr) {
          console.error("Reachi payment session-handoff failed:", handOffErr);
        }
      }
    }

    res.json({
      status: "success",
      data: {
        ...dto,
        subdomain,
        session: authSession,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/payments/webhook — payment.reachi.ai is the only caller. Must be
 * mounted with a raw-body parser (see server.js) so the HMAC signature can be
 * verified against the exact bytes sent, and BEFORE express.json().
 *
 * Idempotent by session_id: retries (up to 5, per the gateway's own backoff)
 * are safe to replay because a session already in a terminal status is a
 * silent no-op.
 */
export const handleWebhook = async (req, res) => {
  const rawBody = req.body; // Buffer, thanks to express.raw() on this route
  const signature = req.headers["x-reachi-signature"];

  if (
    !Buffer.isBuffer(rawBody) ||
    !verifyWebhookSignature(rawBody, signature)
  ) {
    return res.status(400).json({ error: "Invalid signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  const { event, session_id, order_id, amount } = payload;

  try {
    const session =
      (session_id && (await paymentModel.findBySessionId(session_id))) ||
      (order_id && (await paymentModel.findByOrderId(order_id)));

    if (!session) {
      // Nothing we recognize — acknowledge so Reachi doesn't retry forever,
      // but don't pretend anything happened.
      console.error("Reachi webhook for unknown session:", {
        session_id,
        order_id,
      });
      return res.status(200).json({ received: true });
    }

    // Already handled (retry) — no-op, respond 2xx. Include refunded so a
    // later payment.refunded cannot overwrite fields we set ourselves.
    if (
      session.status === "completed" ||
      session.status === "failed" ||
      session.status === "refunded" ||
      session.status === "cancelled" ||
      session.status === "expired"
    ) {
      return res.status(200).json({ received: true });
    }

    if (event === "payment.completed") {
      if (!sameMoney(amount, session.amount)) {
        console.error("Reachi webhook amount mismatch:", {
          session_id,
          expected: session.amount,
          received: amount,
        });
        return res.status(400).json({ error: "Amount mismatch" });
      }

      const completedAt = payload.completed_at ?? new Date().toISOString();
      const transactionId = payload.transaction_id ?? null;

      // Custom-domain checkout: mark paid, do NOT activate yet — background
      // job buys the domain first, then activates (Phase 3).
      if (sessionNeedsDomainFulfillment(session)) {
        await paymentModel.update(session.id, {
          status: "completed",
          domain_fulfillment_status: "pending",
          transaction_id: transactionId,
          completed_at: completedAt,
        });
        startDomainFulfillment(session.id);
        return res.status(200).json({ received: true });
      }

      let brokerId = session.broker_id;
      // Monthly recurring amount is plan price only — one-time domain fee
      // stays on payment_sessions.domain_quoted_price_egp.
      const planPrice = PLANS_BY_ID[session.package]?.price ?? 0;

      if (brokerId) {
        await applyPlanChange(brokerId, await planChangeFromSession(session), {
          billingAmount: planPrice,
        });
      } else {
        // Draft signup — provision the account now that payment cleared.
        const decrypted = decryptRegistrationPayload(
          session.registration_payload,
        );
        const normalizedEmail = decrypted.formData.email.trim().toLowerCase();

        // Guard against a double-click having created two sessions for the
        // same draft: if the account already exists, just link this session
        // to it rather than trying (and failing) to create it again.
        const existingBroker = await brokerModel.findByEmail(normalizedEmail);
        if (existingBroker) {
          brokerId = existingBroker.id;
        } else {
          const provisioned = await provisionBrokerAccount({
            formData: decrypted.formData,
            package: decrypted.package,
            packageCategory: decrypted.packageCategory,
            domain: decrypted.domain,
            domainFields: decrypted.domainFields,
            billingAmount: planPrice,
          });
          brokerId = provisioned.broker.id;
        }
      }

      await paymentModel.update(session.id, {
        status: "completed",
        broker_id: brokerId,
        transaction_id: transactionId,
        completed_at: completedAt,
      });
      return res.status(200).json({ received: true });
    }

    if (event === "payment.failed") {
      if (session.broker_id && !sessionNeedsDomainFulfillment(session)) {
        await brokerModel.update(session.broker_id, {
          subscription_status: "past_due",
        });
      }
      await paymentModel.update(session.id, {
        status: "failed",
        ...(session.domain_fulfillment_status === "pending"
          ? { domain_fulfillment_status: "failed" }
          : {}),
      });
      return res.status(200).json({ received: true });
    }

    if (event === "payment.cancelled" || event === "payment.expired") {
      const status = event === "payment.cancelled" ? "cancelled" : "expired";
      await paymentModel.update(session.id, {
        status,
        ...(session.domain_fulfillment_status === "pending"
          ? { domain_fulfillment_status: "failed" }
          : {}),
      });
      return res.status(200).json({ received: true });
    }

    if (event === "payment.refunded") {
      // Do not overwrite refund_status / fulfillment we already set, and do
      // not flip an untouched upgrade broker to past_due when registration
      // failed before activate.
      if (session.refund_status && session.refund_status !== "none") {
        return res.status(200).json({ received: true });
      }
      if (
        session.broker_id &&
        !sessionNeedsDomainFulfillment(session) &&
        session.domain_fulfillment_status !== "failed"
      ) {
        await brokerModel.update(session.broker_id, {
          subscription_status: "past_due",
        });
      }
      await paymentModel.update(session.id, {
        status: "refunded",
        ...(session.domain_fulfillment_status === "pending"
          ? { domain_fulfillment_status: "failed" }
          : {}),
      });
      return res.status(200).json({ received: true });
    }

    // Unrecognized event type — acknowledge, nothing to do.
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Reachi webhook processing failed:", error);
    // Non-2xx so payment.reachi.ai retries — this must have failed before
    // anything was durably recorded.
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};
