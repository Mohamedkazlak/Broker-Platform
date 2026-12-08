import {
  checkDomainAvailability,
  listTldRegistrationPrices,
} from "./nameComClient.js";
import { getUsdToEgpRate } from "./exchangeRate.js";
import {
  COMMON_CUSTOM_DOMAIN_TLDS,
  CUSTOM_DOMAIN_SERVICE_FEE_USD,
  FEATURED_CUSTOM_DOMAIN_TLD_LIMIT,
} from "../config/domains.js";
import { addMoney, multiplyMoney, roundMoney } from "../utils/money.js";

const TLD_CATALOG_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

let catalogCache = null;
let catalogCachedAt = 0;

function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * @typedef {object} DomainQuote
 * @property {number} wholesaleUSD  name.com's price, exactly as name.com sent
 *   it. This alone is the purchasePrice ceiling; it never includes our fee.
 * @property {number} serviceFeeUSD CUSTOM_DOMAIN_SERVICE_FEE_USD
 * @property {number} totalUSD      wholesale + fee
 * @property {number} usdToEgpRate  rate the EGP figure was computed with
 * @property {number} priceEGP      what the client pays for the domain
 */

/**
 * The client price for a new custom domain:
 *   priceEGP = (wholesale USD + service fee USD) × USD→EGP rate
 * Every figure is rounded with roundMoney (2 dp, half up), and the EGP
 * amount is computed from the rounded USD total and rounded rate, so the
 * breakdown we show multiplies out to exactly what we charge.
 *
 * @param {number} wholesaleUSD
 * @param {number} usdToEgpRate
 * @returns {DomainQuote}
 */
export function priceCustomDomain(wholesaleUSD, usdToEgpRate) {
  if (!isPositiveNumber(wholesaleUSD)) {
    throw new Error(`Invalid wholesale domain price: ${String(wholesaleUSD)}`);
  }
  if (!isPositiveNumber(usdToEgpRate)) {
    throw Object.assign(
      new Error(`Invalid USD→EGP rate: ${String(usdToEgpRate)}`),
      { status: 503, reason: "rateUnavailable" },
    );
  }

  const serviceFeeUSD = roundMoney(CUSTOM_DOMAIN_SERVICE_FEE_USD);
  const rate = roundMoney(usdToEgpRate);
  const totalUSD = addMoney(wholesaleUSD, serviceFeeUSD);

  return {
    wholesaleUSD,
    serviceFeeUSD,
    totalUSD,
    usdToEgpRate: rate,
    priceEGP: multiplyMoney(totalUSD, rate),
  };
}

/**
 * Live availability + wholesale price for one domain from name.com. No
 * exchange rate involved — this is what the purchasePrice ceiling and the
 * post-payment re-check use.
 *
 * Deliberately never falls back to a guessed/flat price on failure. Premium
 * domains are refused.
 *
 * @param {string} domain e.g. "ahmed.com"
 * @returns {Promise<{ wholesaleUSD: number }>}
 * @throws with `.reason = "taken"` when name.com reports the domain isn't
 *   purchasable; `.reason = "premium"` when name.com marks it premium; a
 *   plain error otherwise (availability check failed or no price returned).
 */
export async function getLiveWholesaleQuote(domain) {
  const { purchasable, premium, priceUsd } =
    await checkDomainAvailability(domain);

  if (premium) {
    throw Object.assign(
      new Error(`${domain} is a premium domain and is not available`),
      { status: 409, reason: "premium" },
    );
  }

  if (!purchasable) {
    throw Object.assign(
      new Error(`${domain} is not currently purchasable at name.com`),
      { status: 409, reason: "taken" },
    );
  }

  if (!isPositiveNumber(priceUsd)) {
    throw Object.assign(
      new Error(`name.com didn't return a purchase price for ${domain}`),
      { status: 502 },
    );
  }

  return { wholesaleUSD: priceUsd };
}

/**
 * Live client quote for a custom domain: name.com wholesale + service fee,
 * converted at the current USD→EGP rate.
 *
 * Availability and price both come from the same name.com call. Throws
 * `.reason = "rateUnavailable"` when no fresh or cached rate exists.
 *
 * @param {string} domain
 * @returns {Promise<DomainQuote>}
 */
export async function getLiveDomainPrice(domain) {
  const { wholesaleUSD } = await getLiveWholesaleQuote(domain);
  return priceCustomDomain(wholesaleUSD, await getUsdToEgpRate());
}

/**
 * Keep only the featured common extensions, in picker order, that name.com
 * sells. This is the source of truth for what brokers see and may buy.
 */
function toOfferedCatalog(tlds) {
  const byTld = new Map(tlds.map((row) => [row.tld, row]));
  return COMMON_CUSTOM_DOMAIN_TLDS.map((tld) => byTld.get(tld))
    .filter(Boolean)
    .slice(0, FEATURED_CUSTOM_DOMAIN_TLD_LIMIT);
}

/**
 * Longest catalog TLD that is a suffix of `domain` (so example.co.uk matches
 * co.uk, not uk).
 */
export function findCatalogTld(domain, catalog) {
  const normalized = String(domain ?? "")
    .trim()
    .toLowerCase();
  if (!normalized || !Array.isArray(catalog) || catalog.length === 0) {
    return null;
  }

  const tlds = catalog
    .map((row) => row.tld)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  return (
    tlds.find((tld) => normalized === tld || normalized.endsWith(`.${tld}`)) ??
    null
  );
}

async function loadFullTldCatalog() {
  const rows = await listTldRegistrationPrices();
  const seen = new Set();
  const tlds = [];

  for (const row of rows) {
    if (seen.has(row.tld)) continue;
    seen.add(row.tld);
    tlds.push({ tld: row.tld, wholesaleUSD: row.priceUsd });
  }

  return tlds;
}

/**
 * Every TLD name.com currently sells, with 1-year wholesale USD prices.
 * Cached so getOfferedTlds() can intersect with COMMON_CUSTOM_DOMAIN_TLDS
 * without re-paging name.com. Holds USD only: EGP is computed per request
 * with the current rate, so the catalog can't drift from live quotes.
 *
 * @returns {Promise<Array<{ tld: string, wholesaleUSD: number }>>}
 */
export async function getFullTldCatalog() {
  const isStale = Date.now() - catalogCachedAt > TLD_CATALOG_TTL_MS;

  if (catalogCache && !isStale) {
    return catalogCache;
  }

  try {
    const tlds = await loadFullTldCatalog();
    catalogCache = tlds;
    catalogCachedAt = Date.now();
    return catalogCache;
  } catch (error) {
    if (catalogCache) {
      console.error(
        "Failed to refresh name.com TLD catalog, serving stale cached value:",
        error,
      );
      return catalogCache;
    }
    throw error;
  }
}

/**
 * The featured TLDs we sell (up to FEATURED_CUSTOM_DOMAIN_TLD_LIMIT), with
 * wholesale USD only. Needs no exchange rate, so domain validation keeps
 * working when the rate API is down.
 *
 * @returns {Promise<Array<{ tld: string, wholesaleUSD: number }>>}
 */
export async function getOfferedTlds() {
  return toOfferedCatalog(await getFullTldCatalog());
}

async function priceTldRows(rows) {
  if (rows.length === 0) return [];
  const rate = await getUsdToEgpRate();
  return rows.map((row) => ({
    tld: row.tld,
    ...priceCustomDomain(row.wholesaleUSD, rate),
  }));
}

/**
 * The featured TLDs brokers see, each priced like a live quote (wholesale +
 * service fee, converted at the current rate).
 *
 * @returns {Promise<Array<{ tld: string } & DomainQuote>>}
 */
export async function getTldCatalog() {
  return priceTldRows(await getOfferedTlds());
}

/**
 * Fail closed: domain TLD must be in the same featured catalog the picker
 * shows. Catalog load failures and an empty offer list both reject.
 *
 * @param {string} domain
 */
export async function assertOfferedCustomDomainTld(domain) {
  let catalog;
  try {
    catalog = await getOfferedTlds();
  } catch (error) {
    console.error("TLD catalog unavailable while validating domain:", error);
    throw Object.assign(
      new Error("Couldn't load domain extension prices right now"),
      { status: 502, reason: "catalogUnavailable" },
    );
  }

  if (!catalog.length || !findCatalogTld(domain, catalog)) {
    throw Object.assign(
      new Error("That domain extension isn't supported"),
      { status: 400, reason: "unsupportedTld" },
    );
  }
}

/**
 * Search only the featured catalog (same 50 the picker shows). Exact
 * matches first, then prefix.
 *
 * @param {string} query
 * @returns {Promise<Array<{ tld: string } & DomainQuote>>}
 */
export async function searchTldCatalog(query) {
  const needle = String(query ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "");
  const offered = await getOfferedTlds();
  if (!needle) return priceTldRows(offered);

  const exact = [];
  const prefix = [];

  for (const row of offered) {
    if (row.tld === needle) exact.push(row);
    else if (row.tld.startsWith(needle)) prefix.push(row);
  }

  return priceTldRows([...exact, ...prefix]);
}

/**
 * Price a custom domain for an order. New registrations use the live
 * availability quote (and fail if the name isn't for sale). Domains the
 * broker already holds are a one-time purchase already paid — renewals and
 * plan-change checkouts charge nothing for the domain, so there's no quote.
 *
 * @param {string} domain
 * @param {{ alreadyOwned?: boolean }} [options]
 * @returns {Promise<DomainQuote | null>}
 */
export async function quoteDomainForOrder(
  domain,
  { alreadyOwned = false } = {},
) {
  if (alreadyOwned) return null;
  return getLiveDomainPrice(domain);
}
