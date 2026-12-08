/**
 * Custom-domain pricing: (name.com wholesale USD + service fee) × USD→EGP
 * rate, the shared rounding rule, and the name.com ceiling.
 * Run with:  node --test server/tests/domainPricing.test.js
 *
 * No database, name.com or exchange-rate API calls (fetch is stubbed).
 */
import "dotenv/config";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { CUSTOM_DOMAIN_SERVICE_FEE_USD } from "../config/domains.js";
import { priceCustomDomain } from "../services/domainPricing.js";
import { getUsdToEgpRate } from "../services/exchangeRate.js";
import {
  applyLockedDomainQuote,
  domainLockSessionFields,
} from "../services/domainCheckout.js";
import { registrationCeilingUsd } from "../services/domainFulfillment.js";
import { withDomainQuote } from "../utils/orderSummary.js";
import {
  addMoney,
  multiplyMoney,
  roundMoney,
  sameMoney,
} from "../utils/money.js";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
});

function lockFor(wholesaleUSD, rate, domain = "example.com") {
  return {
    domain,
    quote: priceCustomDomain(wholesaleUSD, rate),
    holdExpiresAt: "2026-12-08T05:00:00.000Z",
  };
}

test("service fee is the 0.50 USD config value", () => {
  assert.equal(CUSTOM_DOMAIN_SERVICE_FEE_USD, 0.5);
  assert.equal(priceCustomDomain(10.99, 50).serviceFeeUSD, 0.5);
});

test("client EGP = (wholesale USD + 0.50) × rate", () => {
  const quote = priceCustomDomain(10.99, 50.5812);

  assert.deepEqual(quote, {
    wholesaleUSD: 10.99,
    serviceFeeUSD: 0.5,
    totalUSD: 11.49,
    usdToEgpRate: 50.58,
    // 11.49 × 50.58 = 581.1642
    priceEGP: 581.16,
  });
});

test("shown breakdown multiplies out to exactly the EGP charged", () => {
  for (const [wholesale, rate] of [
    [10.99, 50.5812],
    [0.99, 49.995],
    [34.99, 48.7449],
    [12.5, 50.05],
  ]) {
    const q = priceCustomDomain(wholesale, rate);
    assert.equal(q.totalUSD, addMoney(q.wholesaleUSD, q.serviceFeeUSD));
    assert.equal(q.priceEGP, multiplyMoney(q.totalUSD, q.usdToEgpRate));
  }
});

test("one rounding rule: 2 dp, half up, immune to float error", () => {
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(50.5849), 50.58);
  assert.equal(roundMoney(50.585), 50.59);
  assert.equal(addMoney(0.1, 0.2), 0.3);
  assert.equal(addMoney(2000, 581.16), 2581.16);
  // 13.00 × 50.05 = 650.65 exactly; 10.50 × 50.05 = 525.525 → half up
  assert.equal(priceCustomDomain(12.5, 50.05).priceEGP, 650.65);
  assert.equal(priceCustomDomain(10, 50.05).priceEGP, 525.53);
  assert.ok(sameMoney("2581.16", 2581.16));
  assert.ok(!sameMoney(2581.15, 2581.16));
});

test("refuses to price without a usable rate or wholesale price", () => {
  for (const rate of [0, -1, NaN, null, undefined, "50"]) {
    assert.throws(
      () => priceCustomDomain(10.99, rate),
      (err) => err.reason === "rateUnavailable",
    );
  }
  for (const wholesale of [0, -5, NaN, null]) {
    assert.throws(() => priceCustomDomain(wholesale, 50));
  }
});

test("order total = plan price + domain EGP, same figures as the gateway", () => {
  const summary = applyLockedDomainQuote(
    {
      package: "max",
      planName: "Max Package",
      planPrice: 2000,
      currency: "EGP",
      domainType: "custom",
      customDomain: "example.com",
    },
    lockFor(10.99, 50.5812),
  );

  assert.equal(summary.domainPrice, 581.16);
  assert.equal(summary.domainQuote.priceEGP, 581.16);
  assert.equal(summary.total, 2581.16);
  assert.equal(summary.total.toFixed(2), "2581.16");
  assert.equal(
    addMoney(summary.planPrice.toFixed(2), summary.domainPrice.toFixed(2)),
    summary.total,
  );
});

test("no domain quote: domain line 0, total is the plan price", () => {
  const summary = withDomainQuote(
    { planPrice: 2000, customDomain: "owned.com" },
    null,
  );
  assert.equal(summary.domainPrice, 0);
  assert.equal(summary.domainQuote, null);
  assert.equal(summary.total, 2000);
});

test("session stores wholesale USD as the ceiling and fee-inclusive EGP", () => {
  const fields = domainLockSessionFields(lockFor(10.99, 50.5812));

  assert.deepEqual(fields, {
    domainQuotedPriceUsd: 10.99,
    domainQuotedPriceEgp: 581.16,
    domainServiceFeeUsd: 0.5,
    domainUsdEgpRate: 50.58,
    domainHoldExpiresAt: "2026-12-08T05:00:00.000Z",
  });

  assert.deepEqual(domainLockSessionFields(null), {
    domainQuotedPriceUsd: null,
    domainQuotedPriceEgp: null,
    domainServiceFeeUsd: null,
    domainUsdEgpRate: null,
    domainHoldExpiresAt: null,
  });
});

test("name.com purchasePrice ceiling excludes the service fee", () => {
  const lock = lockFor(10.99, 50.5812);
  const fields = domainLockSessionFields(lock);
  // payment_sessions row as stored (numeric columns come back as numbers).
  const session = {
    domain_quoted_price_usd: fields.domainQuotedPriceUsd,
    domain_quoted_price_egp: fields.domainQuotedPriceEgp,
    domain_service_fee_usd: fields.domainServiceFeeUsd,
    domain_usd_egp_rate: fields.domainUsdEgpRate,
  };

  const ceiling = registrationCeilingUsd(session);
  assert.equal(ceiling, 10.99);
  assert.notEqual(ceiling, lock.quote.totalUSD);
  assert.equal(registrationCeilingUsd({ domain_quoted_price_usd: null }), null);
  assert.equal(registrationCeilingUsd({ domain_quoted_price_usd: "0" }), null);
});

test("exchange rate: no fresh or cached rate blocks pricing", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T00:00:00Z") });

  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  await assert.rejects(getUsdToEgpRate(), (err) => {
    assert.equal(err.reason, "rateUnavailable");
    return true;
  });

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ result: "success", rates: { EGP: 50.5812 } }),
  });
  assert.equal(await getUsdToEgpRate(), 50.5812);

  // Refresh fails 2 hours later: the cached rate is still usable.
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  mock.timers.tick(2 * 60 * 60 * 1000);
  assert.equal(await getUsdToEgpRate(), 50.5812);

  // A day later the cached rate is too old: block, don't guess.
  mock.timers.tick(23 * 60 * 60 * 1000);
  await assert.rejects(getUsdToEgpRate(), (err) => {
    assert.equal(err.reason, "rateUnavailable");
    return true;
  });
});
