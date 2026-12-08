/**
 * Custom-domain config.
 *
 * Availability and live wholesale pricing come from name.com — see
 * server/services/nameComClient.js and server/services/domainPricing.js.
 * Client price: (name.com wholesale USD + CUSTOM_DOMAIN_SERVICE_FEE_USD)
 * × live USD→EGP rate. A domain is also "taken" if it already exists in
 * brokers.custom_domain, regardless of what the registrar says.
 *
 * Source of truth for what brokers may buy: getOfferedTlds() in
 * domainPricing.js — COMMON_CUSTOM_DOMAIN_TLDS in order ∩ name.com
 * registration prices, capped at FEATURED_CUSTOM_DOMAIN_TLD_LIMIT (50).
 * The preference list below may be longer; extras are only backups when
 * an earlier entry has no registration price. Off-list / full-catalog
 * TLDs are not sold.
 */

/**
 * Platform apex for broker subdomains (<slug>.<PLATFORM_BASE_DOMAIN>).
 * Migrated from myflats.store → brokersplatform.shop. Override with
 * PLATFORM_BASE_DOMAIN (or legacy PLATFORM_APEX_DOMAIN). Client mirror:
 * VITE_PLATFORM_BASE_DOMAIN.
 */
export const PLATFORM_BASE_DOMAIN = (
  process.env.PLATFORM_BASE_DOMAIN ||
  process.env.PLATFORM_APEX_DOMAIN ||
  "brokersplatform.shop"
)
  .trim()
  .toLowerCase();

export const DOMAIN_CURRENCY = "EGP";

/**
 * Our fee on every new custom-domain registration, in USD, added to
 * name.com's wholesale price before converting to EGP. Never part of the
 * name.com purchasePrice ceiling (payment_sessions.domain_quoted_price_usd).
 */
export const CUSTOM_DOMAIN_SERVICE_FEE_USD = 0.5;

/** How many featured TLDs brokers see and the server will sell. */
export const FEATURED_CUSTOM_DOMAIN_TLD_LIMIT = 50;

/**
 * Pending checkout hold on a custom domain before the Reachi session
 * expires (overridden by the gateway's expires_at when present).
 */
export const DOMAIN_HOLD_TTL_MS = 30 * 60 * 1000;

/**
 * Preferred extensions, in picker order. getOfferedTlds() keeps the first
 * FEATURED_CUSTOM_DOMAIN_TLD_LIMIT that name.com currently sells.
 */
export const COMMON_CUSTOM_DOMAIN_TLDS = [
  "com",
  "net",
  "org",
  "io",
  "co",
  "me",
  "online",
  "store",
  "app",
  "dev",
  "ai",
  "xyz",
  "info",
  "biz",
  "pro",
  "us",
  "uk",
  "co.uk",
  "ca",
  "de",
  "fr",
  "it",
  "es",
  "nl",
  "in",
  "eu",
  "au",
  "com.au",
  "eg",
  "tv",
  "cc",
  "site",
  "website",
  "tech",
  "cloud",
  "shop",
  "blog",
  "live",
  "club",
  "top",
  "space",
  "world",
  "digital",
  "agency",
  "studio",
  "design",
  "media",
  "news",
  "group",
  "company",
  "one",
  "link",
  "page",
  "work",
  "email",
  "life",
  "today",
  "art",
  "global",
  "solutions",
];

/**
 * Basic domain shape: label(.label)+.tld — purely a format gate, not a DNS
 * lookup. Multi-part suffixes like .co.uk are allowed; name.com is the source
 * of truth for whether that TLD is actually for sale.
 */
export const CUSTOM_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/;

export function isValidCustomDomainFormat(domain) {
  return CUSTOM_DOMAIN_PATTERN.test(
    String(domain ?? "")
      .trim()
      .toLowerCase(),
  );
}

/** The domain's last label, lowercased. Prefer catalog matching for multi-part TLDs. */
export function getDomainTld(domain) {
  return String(domain ?? "")
    .trim()
    .toLowerCase()
    .split(".")
    .pop();
}
