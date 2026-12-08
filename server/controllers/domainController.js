import { brokerModel } from "../models/brokerModel.js";
import {
  DOMAIN_CURRENCY,
  isValidCustomDomainFormat,
} from "../config/domains.js";
import {
  assertOfferedCustomDomainTld,
  getLiveDomainPrice,
  getTldCatalog,
  searchTldCatalog,
} from "../services/domainPricing.js";

/**
 * GET /api/domains/tlds
 * Public catalog of the featured TLDs we sell (same 50 the picker shows),
 * each with the same breakdown as a live quote: 1-year wholesale USD,
 * service fee, rate, and the EGP client price.
 * Pass ?q= to search within that featured list only.
 */
export const listCustomDomainTlds = async (req, res, next) => {
  try {
    const query = String(req.query.q ?? "").trim();
    const tlds = query
      ? await searchTldCatalog(query)
      : await getTldCatalog();
    return res.json({ tlds, currency: DOMAIN_CURRENCY });
  } catch (error) {
    console.error("name.com TLD catalog failed:", error);
    const status =
      error.status && (error.status < 500 || error.reason === "rateUnavailable")
        ? error.status
        : 502;
    return res.status(status).json({
      status: "error",
      error: "Couldn't load domain extension prices right now",
      reason: error.reason,
    });
  }
};

/**
 * GET /api/domains/check-custom?domain=ahmed.com
 * Public, advisory-only. A domain is taken if it's already claimed by another
 * broker, or if name.com reports it as registered/unpurchasable. Premium
 * domains are refused. TLD must be in the featured catalog (fail closed if
 * the catalog can't load). Price is name.com's live wholesale USD plus our
 * service fee, converted to EGP at the current rate (see priceCustomDomain).
 * No usable exchange rate → `reason: "rateUnavailable"`, never a guess.
 *
 * getLiveDomainPrice() makes the single name.com availability call itself
 * (it needs `purchasable` / `premium` to know whether to even look at the
 * price), so there's no separate availability check here beyond it.
 */
export const checkCustomDomain = async (req, res, next) => {
  try {
    const domain = String(req.query.domain ?? "")
      .trim()
      .toLowerCase();

    if (!domain || !isValidCustomDomainFormat(domain)) {
      return res.json({ available: false, reason: "invalid" });
    }

    try {
      await assertOfferedCustomDomainTld(domain);
    } catch (catalogError) {
      if (catalogError.reason === "unsupportedTld") {
        return res.json({ available: false, reason: "unsupportedTld" });
      }
      console.error(
        "TLD catalog unavailable during availability check:",
        catalogError,
      );
      return res.json({ available: false, reason: "checkFailed" });
    }

    const existing = await brokerModel.findByCustomDomain(domain);
    if (existing) {
      return res.json({ available: false, reason: "taken" });
    }

    let quote;
    try {
      quote = await getLiveDomainPrice(domain);
    } catch (lookupError) {
      if (lookupError.reason === "taken") {
        return res.json({ available: false, reason: "taken" });
      }
      if (lookupError.reason === "premium") {
        return res.json({ available: false, reason: "premium" });
      }
      if (lookupError.reason === "rateUnavailable") {
        console.error(`No exchange rate to price ${domain}:`, lookupError);
        return res.json({ available: false, reason: "rateUnavailable" });
      }
      // A broken/timed-out call to name.com (or the exchange-rate API) must
      // never be read as "available" — fail closed and log so this doesn't
      // silently let someone "buy" a domain we never actually priced.
      console.error(`Live domain pricing failed for ${domain}:`, lookupError);
      return res.json({ available: false, reason: "checkFailed" });
    }

    return res.json({ available: true, ...quote, currency: DOMAIN_CURRENCY });
  } catch (error) {
    next(error);
  }
};
