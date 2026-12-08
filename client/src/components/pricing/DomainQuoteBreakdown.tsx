import { useTranslation } from "react-i18next";
import { formatMoney, type DomainQuote } from "@/lib/domainPricing";

/**
 * Domain / service fee / exchange rate / domain total, exactly as the server
 * quoted them. Shared by the domain card and the checkout summary so both
 * show the same figures.
 */
export function DomainQuoteBreakdown({
  quote,
  className = "",
}: {
  quote: DomainQuote;
  className?: string;
}) {
  const { t } = useTranslation("onboarding");

  const rows = [
    {
      label: t("domainPrice.domain"),
      value: t("domainPrice.usd", { amount: formatMoney(quote.wholesaleUSD) }),
    },
    {
      label: t("domainPrice.serviceFee"),
      value: t("domainPrice.usd", { amount: formatMoney(quote.serviceFeeUSD) }),
    },
    {
      label: t("domainPrice.exchangeRate"),
      value: t("domainPrice.exchangeRateValue", {
        rate: formatMoney(quote.usdToEgpRate),
      }),
    },
    {
      label: t("domainPrice.domainTotal"),
      value: t("domainPrice.egp", { amount: formatMoney(quote.priceEGP) }),
      strong: true,
    },
  ];

  return (
    <dl className={`space-y-1 text-sm ${className}`}>
      {rows.map((row) => (
        <div key={row.label} className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd
            className={`tabular-nums ${row.strong ? "font-medium text-foreground" : ""}`}
          >
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
