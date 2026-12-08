/**
 * Checkout lock for a new custom domain, with name.com, the exchange-rate
 * API and the database mocked: the stored ceiling is name.com's wholesale
 * price (no fee), the EGP line includes the fee, and a missing rate blocks
 * checkout while the fee-free ceiling path keeps working.
 * Run with:
 *   node --test --experimental-test-module-mocks server/tests/domainCheckoutLock.test.js
 */
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

const WHOLESALE_USD = 10.99;
let rate = 50.5812;

const moduleUrl = (path) => new URL(path, import.meta.url).href;

mock.module(moduleUrl("../services/nameComClient.js"), {
  exports: {
    checkDomainAvailability: async () => ({
      purchasable: true,
      premium: false,
      priceUsd: WHOLESALE_USD,
    }),
    listTldRegistrationPrices: async () => [
      { tld: "com", priceUsd: WHOLESALE_USD },
    ],
  },
});

mock.module(moduleUrl("../services/exchangeRate.js"), {
  exports: {
    getUsdToEgpRate: async () => {
      if (rate === null) {
        throw Object.assign(new Error("no rate"), {
          status: 503,
          reason: "rateUnavailable",
        });
      }
      return rate;
    },
  },
});

mock.module(moduleUrl("../models/brokerModel.js"), {
  exports: { brokerModel: { findByCustomDomain: async () => null } },
});

mock.module(moduleUrl("../models/paymentModel.js"), {
  exports: {
    DOMAIN_HELD_MESSAGE: "held",
    paymentModel: { findLiveHoldByCustomDomain: async () => null },
  },
});

const {
  applyLockedDomainQuote,
  domainLockSessionFields,
  lockCustomDomainForCheckout,
} = await import("../services/domainCheckout.js");
const { getLiveWholesaleQuote, getTldCatalog } = await import(
  "../services/domainPricing.js"
);

beforeEach(() => {
  rate = 50.5812;
});

test("lock stores wholesale as the name.com ceiling, fee only in EGP", async () => {
  const lock = await lockCustomDomainForCheckout("Example.com");
  const fields = domainLockSessionFields(lock);

  assert.equal(lock.domain, "example.com");
  assert.equal(fields.domainQuotedPriceUsd, WHOLESALE_USD);
  assert.notEqual(fields.domainQuotedPriceUsd, lock.quote.totalUSD);
  assert.equal(fields.domainServiceFeeUsd, 0.5);
  assert.equal(fields.domainUsdEgpRate, 50.58);
  assert.equal(fields.domainQuotedPriceEgp, 581.16);
});

test("card, catalog row, summary and gateway amount agree", async () => {
  const [catalogRow] = await getTldCatalog();
  const lock = await lockCustomDomainForCheckout("example.com");
  const summary = applyLockedDomainQuote(
    {
      planPrice: 2000,
      domainType: "custom",
      customDomain: "example.com",
    },
    lock,
  );

  assert.equal(catalogRow.priceEGP, lock.quote.priceEGP);
  assert.equal(catalogRow.totalUSD, lock.quote.totalUSD);
  assert.equal(summary.domainPrice, lock.quote.priceEGP);
  assert.equal(summary.total.toFixed(2), "2581.16");
});

test("no exchange rate blocks checkout; the ceiling path doesn't need one", async () => {
  rate = null;

  await assert.rejects(lockCustomDomainForCheckout("example.com"), (err) => {
    assert.equal(err.reason, "rateUnavailable");
    return true;
  });
  await assert.rejects(getTldCatalog(), (err) => {
    assert.equal(err.reason, "rateUnavailable");
    return true;
  });

  assert.deepEqual(await getLiveWholesaleQuote("example.com"), {
    wholesaleUSD: WHOLESALE_USD,
  });
});
