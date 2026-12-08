import { PLANS_BY_ID } from "../config/plans.js";
import { DOMAIN_CURRENCY } from "../config/domains.js";
import { quoteDomainForOrder } from "../services/domainPricing.js";
import { addMoney } from "./money.js";

/**
 * Compute an order total from server-side config only: the plan price plus
 * the custom-domain price (live name.com quote + service fee for a new
 * registration, or nothing when the broker already owns the name). Never
 * trusts client input.
 *
 * Takes a broker-shaped object, so it works both for a broker row as it stands
 * and for a hypothetical one (a requested plan change) built by spreading the
 * requested package / domain over the current row.
 *
 * `domainQuote` is the full breakdown (wholesale USD, service fee, rate, EGP)
 * the checkout summary shows; null when no domain is being bought.
 *
 * @param {object} order
 * @param {{ domainAlreadyOwned?: boolean }} [options]
 */
export async function buildOrderSummary(order, { domainAlreadyOwned = false } = {}) {
  const plan = PLANS_BY_ID[order.package] ?? null;
  const planPrice = plan?.price ?? 0;
  const isCustom = order.domain_type === "custom" && !!order.custom_domain;
  const domainQuote = isCustom
    ? await quoteDomainForOrder(order.custom_domain, {
        alreadyOwned: domainAlreadyOwned,
      })
    : null;

  return withDomainQuote(
    {
      package: order.package,
      planName: plan?.name ?? order.package,
      planPrice,
      currency: plan?.currency ?? DOMAIN_CURRENCY,
      domainType: order.domain_type,
      customDomain: isCustom ? order.custom_domain : null,
    },
    domainQuote,
  );
}

/**
 * Set the domain line and total on a summary from a domain quote (or none).
 * The only place an order total is computed.
 */
export function withDomainQuote(summary, domainQuote) {
  const domainPrice = domainQuote?.priceEGP ?? 0;
  return {
    ...summary,
    domainPrice,
    domainQuote: domainQuote ?? null,
    total: addMoney(summary.planPrice, domainPrice),
  };
}

/**
 * Same totals as buildOrderSummary, from a registration domain payload.
 */
export async function buildRegistrationOrderSummary(pkg, domain) {
  const isCustom = domain?.domain_type === "custom" && !!domain?.custom_domain;
  return buildOrderSummary({
    package: pkg,
    domain_type: domain?.domain_type ?? "subdomain",
    custom_domain: isCustom ? domain.custom_domain : null,
  });
}
