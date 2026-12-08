/**
 * Post-payment status mapping for custom-domain checkouts, and Render's
 * "already added" detection.
 * Run with:  node --test server/tests/domainFulfillmentStatus.test.js
 *
 * Pure functions only — no database, name.com, or Render calls.
 */
import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";

import { toStatusDto } from "../controllers/paymentController.js";
import { isAlreadyAttachedError } from "../services/renderClient.js";

function session(overrides = {}) {
  return {
    order_id: "bp_test",
    status: "completed",
    package: "max",
    amount: "1500",
    currency: "EGP",
    requested_custom_domain: "example.online",
    domain_fulfillment_status: "registered",
    refund_status: "none",
    refund_reason: null,
    ...overrides,
  };
}

test("paid + buying the domain stays processing", () => {
  for (const fulfillment of ["pending", "registering"]) {
    const dto = toStatusDto(
      session({ domain_fulfillment_status: fulfillment }),
    );
    assert.equal(dto.status, "processing");
    assert.equal(dto.domainPhase, "buying");
  }
});

test("needs_review after a name.com buy is needs_attention, never failed", () => {
  const dto = toStatusDto(
    session({
      domain_fulfillment_status: "needs_review",
      refund_reason:
        "example.online is registered at name.com but setup stopped",
    }),
  );
  assert.equal(dto.status, "needs_attention");
  assert.equal(dto.domainPhase, "attention");
  assert.equal(dto.failureReason, null);
});

test("legacy failed row with no refund requested is needs_attention", () => {
  const dto = toStatusDto(
    session({
      domain_fulfillment_status: "failed",
      refund_reason: "owned at name.com but activate failed",
    }),
  );
  assert.equal(dto.status, "needs_attention");
});

test("registration failure with a refund still reports failed", () => {
  const requested = toStatusDto(
    session({
      domain_fulfillment_status: "failed",
      refund_status: "requested",
    }),
  );
  assert.equal(requested.status, "failed");

  const refunded = toStatusDto(
    session({
      status: "refunded",
      domain_fulfillment_status: "failed",
      refund_status: "refunded",
    }),
  );
  assert.equal(refunded.status, "failed");
});

test("registered: domainPhase follows the broker's domain_status", () => {
  const cases = [
    [null, "connecting"],
    ["registering", "connecting"],
    ["dns_pending", "connecting"],
    ["verifying", "connecting"],
    ["needs_review", "attention"],
    ["active", "active"],
  ];
  for (const [domainStatus, phase] of cases) {
    const dto = toStatusDto(session(), { domain_status: domainStatus });
    assert.equal(dto.status, "completed");
    assert.equal(dto.domainPhase, phase, `domain_status=${domainStatus}`);
  }
});

test("checkouts without a domain purchase have no domainPhase", () => {
  const dto = toStatusDto(
    session({
      requested_custom_domain: null,
      domain_fulfillment_status: "none",
    }),
  );
  assert.equal(dto.status, "completed");
  assert.equal(dto.domainPhase, null);
});

test("isAlreadyAttachedError: 409 or an explicit 'already' message only", () => {
  assert.equal(isAlreadyAttachedError({ status: 409 }, null), true);
  assert.equal(
    isAlreadyAttachedError(
      { status: 400 },
      { message: "custom domain already exists" },
    ),
    true,
  );
  assert.equal(
    isAlreadyAttachedError({ status: 404 }, { message: "service not found" }),
    false,
  );
  assert.equal(
    isAlreadyAttachedError(
      { status: 400 },
      { message: "service does not exist" },
    ),
    false,
  );
  assert.equal(
    isAlreadyAttachedError({ status: 500 }, { message: "already exists" }),
    false,
  );
});
