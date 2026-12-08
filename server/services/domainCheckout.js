import { brokerModel } from "../models/brokerModel.js";
import {
  DOMAIN_HELD_MESSAGE,
  paymentModel,
} from "../models/paymentModel.js";
import { DOMAIN_HOLD_TTL_MS } from "../config/domains.js";
import {
  assertOfferedCustomDomainTld,
  getLiveDomainPrice,
} from "./domainPricing.js";
import { withDomainQuote } from "../utils/orderSummary.js";

/**
 * Re-check availability, lock the domain quote (wholesale USD ceiling, fee,
 * rate and EGP line), and confirm no other live payment_sessions hold (or
 * brokers.custom_domain claim) for this name. Call once at Reachi checkout
 * creation for a new custom-domain purchase. Throws
 * `reason: "rateUnavailable"` when there's no usable exchange rate, which
 * blocks the checkout.
 *
 * @param {string} domain
 * @param {{ excludeBrokerId?: string | null }} [options]
 * @returns {Promise<{ domain: string, quote: import("./domainPricing.js").DomainQuote, holdExpiresAt: string }>}
 */
export async function lockCustomDomainForCheckout(
  domain,
  { excludeBrokerId = null } = {},
) {
  const normalized = String(domain ?? "")
    .trim()
    .toLowerCase();

  await assertOfferedCustomDomainTld(normalized);

  const taken = await brokerModel.findByCustomDomain(normalized);
  if (taken && taken.id !== excludeBrokerId) {
    throw Object.assign(new Error("Custom domain already taken"), {
      status: 409,
      reason: "taken",
    });
  }

  const liveHold = await paymentModel.findLiveHoldByCustomDomain(normalized);
  if (liveHold) {
    throw Object.assign(new Error(DOMAIN_HELD_MESSAGE), {
      status: 409,
      reason: "held",
    });
  }

  const quote = await getLiveDomainPrice(normalized);

  return {
    domain: normalized,
    quote,
    holdExpiresAt: new Date(Date.now() + DOMAIN_HOLD_TTL_MS).toISOString(),
  };
}

/**
 * Whether this checkout is buying a new custom domain (vs renewing / keeping
 * one the broker already owns).
 */
export function isNewCustomDomainPurchase(summary, domainAlreadyOwned) {
  return (
    summary?.domainType === "custom" &&
    !!summary?.customDomain &&
    !domainAlreadyOwned
  );
}

/**
 * Apply a locked domain quote onto an order summary, so the summary, the
 * gateway amount and the stored session all use the locked figures.
 */
export function applyLockedDomainQuote(summary, lock) {
  return withDomainQuote({ ...summary, customDomain: lock.domain }, lock.quote);
}

/**
 * payment_sessions fields for a locked domain (all null without one).
 * domainQuotedPriceUsd is name.com's wholesale price only — it is sent to
 * name.com as the purchasePrice ceiling and must never include our fee.
 * domainQuotedPriceEgp is the full domain amount charged, fee included.
 */
export function domainLockSessionFields(lock) {
  return {
    domainQuotedPriceUsd: lock?.quote.wholesaleUSD ?? null,
    domainQuotedPriceEgp: lock?.quote.priceEGP ?? null,
    domainServiceFeeUsd: lock?.quote.serviceFeeUSD ?? null,
    domainUsdEgpRate: lock?.quote.usdToEgpRate ?? null,
    domainHoldExpiresAt: lock?.holdExpiresAt ?? null,
  };
}
