/**
 * Custom-domain price as quoted by the server (GET /api/domains/check-custom,
 * GET /api/domains/tlds, order summaries). The client never computes a price:
 * it only displays these figures.
 *
 *   priceEGP = (wholesaleUSD + serviceFeeUSD) × usdToEgpRate
 */
export type DomainQuote = {
  /** name.com's own price. */
  wholesaleUSD: number;
  serviceFeeUSD: number;
  /** wholesaleUSD + serviceFeeUSD — what the USD toggle shows. */
  totalUSD: number;
  usdToEgpRate: number;
  /** What the client pays for the domain. */
  priceEGP: number;
};

const QUOTE_FIELDS = [
  "wholesaleUSD",
  "serviceFeeUSD",
  "totalUSD",
  "usdToEgpRate",
  "priceEGP",
] as const;

export function parseDomainQuote(data: unknown): DomainQuote | null {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  for (const field of QUOTE_FIELDS) {
    const value = row[field];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
  }
  return {
    wholesaleUSD: row.wholesaleUSD as number,
    serviceFeeUSD: row.serviceFeeUSD as number,
    totalUSD: row.totalUSD as number,
    usdToEgpRate: row.usdToEgpRate as number,
    priceEGP: row.priceEGP as number,
  };
}

/**
 * Display format for every price, fee and rate: always 2 decimal places,
 * matching the server's rounding (2 dp) so nothing shown is re-rounded.
 */
export function formatMoney(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Order summary from the server (order-summary / payments quote). */
export interface OrderSummary {
  package: string;
  planName: string;
  planPrice: number;
  currency: string;
  domainType: string;
  customDomain: string | null;
  /** EGP domain line; equals domainQuote.priceEGP, or 0 when none. */
  domainPrice: number;
  domainQuote: DomainQuote | null;
  total: number;
}

export function parseOrderSummary(data: unknown): OrderSummary | null {
  if (!data || typeof data !== "object") return null;
  const summary = data as OrderSummary;
  if (typeof summary.total !== "number") return null;
  return { ...summary, domainQuote: parseDomainQuote(summary.domainQuote) };
}
