import { brokerModel } from "../models/brokerModel.js";
import { paymentModel } from "../models/paymentModel.js";
import { PLANS_BY_ID } from "../config/plans.js";
import { applyPlanChange } from "./subscription.js";
import {
  assertOfferedCustomDomainTld,
  getLiveWholesaleQuote,
} from "./domainPricing.js";
import {
  expireDateFromRegistration,
  getDomain,
  registerDomain,
} from "./nameComClient.js";
import { connectRegisteredDomain } from "./domainProvisioning.js";
import { handleRegistrationFailure } from "./domainFailure.js";
import { alertAdmins } from "./adminAlert.js";
import { decryptRegistrationPayload } from "../utils/registrationPayload.js";
import { generateDefaultSubdomain } from "../utils/subdomainGenerator.js";
import { provisionBrokerAccount } from "../controllers/authController.js";

/**
 * Session fulfillment states an admin re-check may resume. `failed` only
 * counts while refund_status is still none (the claim enforces that): those
 * are legacy rows where the domain was bought but activation failed.
 */
export const RESUMABLE_FULFILLMENT_STATUSES = ["needs_review", "failed"];

/**
 * Background job after card payment for a custom-domain checkout.
 *
 * 1. Atomically claim pending → registering (only the winner continues).
 * 2. Re-check availability / USD ceiling; buy at name.com.
 * 3. Only then activate the broker (applyPlanChange / provisionBrokerAccount).
 * 4. Mark session registered, then connect DNS + Render (no second buy).
 * 5. Failure before the buy: handleRegistrationFailure (full refund).
 *    Failure after the buy: session → needs_review + urgent admin alert.
 *    Never refund and never buy again once name.com holds the domain.
 *
 * Never throws to the webhook caller — all errors are persisted on the session.
 *
 * @param {string} paymentSessionId  payment_sessions.id
 */
export async function fulfillPaidCustomDomainSession(paymentSessionId) {
  const label = `[domain-fulfillment] session=${paymentSessionId}`;

  try {
    const claimed = await paymentModel.claimDomainFulfillment(paymentSessionId);
    if (!claimed) {
      console.log(`${label} claim lost or not claimable — exiting`);
      return;
    }

    await runClaimedFulfillment(claimed, label);
  } catch (err) {
    console.error(`${label} unhandled:`, err);
    try {
      const session = await paymentModel.findById(paymentSessionId);
      if (
        session &&
        session.domain_fulfillment_status === "registering" &&
        session.refund_status === "none"
      ) {
        await settleAfterUnexpectedError(session, err, label);
      }
    } catch (persistErr) {
      console.error(`${label} failed to persist failure:`, persistErr);
    }
  }
}

/**
 * Resume after we already own the domain at name.com (sweep path).
 * Does NOT buy. Activates the broker if needed, marks registered, connects.
 *
 * @param {object} session
 */
export async function continueFulfillmentAfterOwned(session) {
  const label = `[domain-fulfillment] continue-owned session=${session.id}`;
  const domain = sessionDomain(session);
  if (!domain) {
    await handleRegistrationFailure(session, "missing requested_custom_domain");
    return;
  }

  let current = session;
  if (current.domain_fulfillment_status === "pending") {
    const claimed = await paymentModel.claimDomainFulfillment(session.id);
    if (!claimed) {
      console.log(`${label} could not claim pending session — exiting`);
      return;
    }
    current = claimed;
  }

  if (current.domain_fulfillment_status === "registered") {
    startConnect(current.broker_id, domain, label);
    return;
  }

  const registered = await activateOwnedSession(current, domain, label);
  if (registered) startConnect(registered.broker_id, domain, label);
}

/**
 * Admin re-check for a paid session flagged needs_review (or a legacy
 * `failed` row with no refund requested). Confirms name.com ownership, then
 * finishes account activation. Never buys and never refunds; DNS / Render are
 * left to the caller so it can report the result synchronously.
 *
 * @param {object} session
 * @returns {Promise<object>} the registered session row
 */
export async function resumeOwnedDomainSession(session) {
  const label = `[domain-fulfillment] admin-resume session=${session.id}`;
  const domain = sessionDomain(session);
  if (!domain) {
    throw Object.assign(new Error("Session has no requested custom domain"), {
      status: 400,
    });
  }

  const lookup = await getDomain(domain);
  if (!lookup.owned) {
    throw Object.assign(
      new Error(
        `${domain} is not in our name.com account, so nothing was bought for this session. Review it manually.`,
      ),
      { status: 409 },
    );
  }

  const claimed = await paymentModel.claimOwnedDomainFulfillment(
    session.id,
    RESUMABLE_FULFILLMENT_STATUSES,
  );
  if (!claimed) {
    throw Object.assign(
      new Error(
        "This session is already being processed or no longer needs review",
      ),
      { status: 409 },
    );
  }

  const registered = await activateOwnedSession(claimed, domain, label, {
    nameComDomain: lookup.domain,
  });
  if (!registered) {
    const latest = await paymentModel.findById(session.id);
    throw Object.assign(
      new Error(latest?.refund_reason || "Account activation failed"),
      { status: 502 },
    );
  }
  return registered;
}

/**
 * The purchasePrice ceiling sent to name.com: the wholesale USD locked at
 * checkout. Our service fee is part of domain_quoted_price_egp only and must
 * never raise this. Null when the session has no usable ceiling.
 */
export function registrationCeilingUsd(session) {
  const ceiling = Number(session?.domain_quoted_price_usd);
  return Number.isFinite(ceiling) && ceiling > 0 ? ceiling : null;
}

async function runClaimedFulfillment(session, label) {
  const domain = sessionDomain(session);
  if (!domain) {
    await handleRegistrationFailure(session, "missing requested_custom_domain");
    return;
  }

  const ceiling = registrationCeilingUsd(session);
  if (ceiling === null) {
    await handleRegistrationFailure(
      session,
      "missing or invalid domain_quoted_price_usd ceiling",
    );
    return;
  }

  let registration;
  try {
    await assertOfferedCustomDomainTld(domain);

    const taken = await brokerModel.findByCustomDomain(domain);
    if (taken && taken.id !== session.broker_id) {
      await handleRegistrationFailure(session, "domain taken");
      return;
    }

    let live;
    try {
      live = await getLiveWholesaleQuote(domain);
    } catch (err) {
      const reason =
        err?.reason === "taken"
          ? "domain taken"
          : err?.reason === "premium"
            ? "premium domain not available"
            : err?.message || "availability/price check failed";
      await handleRegistrationFailure(session, reason);
      return;
    }

    if (live.wholesaleUSD > ceiling) {
      await handleRegistrationFailure(
        session,
        `price above ceiling (live ${live.wholesaleUSD} USD > ${ceiling} USD)`,
      );
      return;
    }

    registration = await registerDomain(domain, ceiling);
  } catch (err) {
    await handleRegistrationFailure(
      session,
      err?.message || "name.com registration failed",
    );
    return;
  }

  const registered = await activateOwnedSession(session, domain, label, {
    nameComDomain: registration?.domain,
    nameComOrder: registration?.order,
  });
  if (!registered) return;

  console.log(
    `${label} registered domain=${domain} broker=${registered.broker_id}`,
  );
  startConnect(registered.broker_id, domain, label);
}

/**
 * Activate the broker for a session whose domain we hold, then mark the
 * session registered. Any failure flags needs_review instead of throwing.
 *
 * @returns {Promise<object|null>} registered session, or null when flagged
 */
async function activateOwnedSession(session, domain, label, nameCom = {}) {
  let brokerId;
  try {
    brokerId = await activateBrokerForSession(session, domain);
  } catch (err) {
    console.error(`${label} activate failed after name.com buy:`, err);
    await flagOwnedForReview(
      session,
      domain,
      `account activation failed: ${err?.message || err}`,
      label,
    );
    return null;
  }

  await saveNameComDetails(brokerId, nameCom, label);

  try {
    return await paymentModel.update(session.id, {
      domain_fulfillment_status: "registered",
      broker_id: brokerId,
      refund_reason: null,
    });
  } catch (err) {
    console.error(`${label} could not mark session registered:`, err);
    await flagOwnedForReview(
      { ...session, broker_id: brokerId },
      domain,
      `broker activated but session update failed: ${err?.message || err}`,
      label,
    );
    return null;
  }
}

/**
 * name.com holds the domain but a later step failed. Persist needs_review on
 * the session (and broker, when one exists) and page an admin. The reason is
 * stored in refund_reason, the session's existing free-text reason column;
 * refund_status stays none.
 */
async function flagOwnedForReview(session, domain, reason, label) {
  const message =
    `${domain} is registered at name.com but setup stopped: ${reason}`.slice(
      0,
      500,
    );
  console.error(`${label} ${message}`);

  await paymentModel.update(session.id, {
    domain_fulfillment_status: "needs_review",
    ...(session.broker_id ? { broker_id: session.broker_id } : {}),
    refund_reason: message,
  });

  if (session.broker_id) {
    try {
      const broker = await brokerModel.findById(session.broker_id);
      if (sameDomain(broker?.custom_domain, domain)) {
        await brokerModel.update(session.broker_id, {
          domain_status: "needs_review",
          domain_last_error: message,
        });
      }
    } catch (err) {
      console.error(`${label} could not flag broker needs_review:`, err);
    }
  }

  alertAdmins(
    `Session ${session.id} paid and owns ${domain} at name.com, but setup stopped: ${reason}. No refund, no re-purchase — use Re-check on the admin Domain issues page.`,
    { urgent: true },
  );
}

/**
 * The job crashed while registering. Only refund when name.com confirms we
 * do not own the domain; if the lookup itself fails, leave the session for
 * the recovery sweep, which repeats the same ownership check.
 */
async function settleAfterUnexpectedError(session, err, label) {
  const domain = sessionDomain(session);
  const reason = err?.message || "domain fulfillment failed";

  if (!domain) {
    await handleRegistrationFailure(session, reason);
    return;
  }

  let owned;
  try {
    owned = (await getDomain(domain)).owned;
  } catch (lookupErr) {
    console.error(
      `${label} ownership lookup failed; leaving for recovery sweep:`,
      lookupErr,
    );
    return;
  }

  if (owned) {
    await flagOwnedForReview(session, domain, reason, label);
    return;
  }
  await handleRegistrationFailure(session, reason);
}

async function activateBrokerForSession(session, domain) {
  const planPrice = PLANS_BY_ID[session.package]?.price ?? 0;

  if (session.broker_id) {
    const change = await planChangeFromSession(session, domain);
    await applyPlanChange(session.broker_id, change, {
      billingAmount: planPrice,
    });
    await brokerModel.update(session.broker_id, {
      domain_type: "custom",
      custom_domain: domain,
      domain_status: "registering",
      domain_last_error: null,
    });
    return session.broker_id;
  }

  const decrypted = decryptRegistrationPayload(session.registration_payload);
  const normalizedEmail = decrypted.formData.email.trim().toLowerCase();
  const existingRow = await brokerModel.findByEmail(normalizedEmail);
  if (existingRow) {
    const existingBroker = await brokerModel.findById(existingRow.id);
    const change = {
      package: session.package,
      packageCategory: session.package_category,
      domain_type: "custom",
      subdomain: existingBroker.subdomain,
      custom_domain: domain,
    };
    await applyPlanChange(existingBroker.id, change, {
      billingAmount: planPrice,
    });
    await brokerModel.update(existingBroker.id, {
      domain_type: "custom",
      custom_domain: domain,
      domain_status: "registering",
      domain_last_error: null,
    });
    return existingBroker.id;
  }

  // The platform subdomain was picked at checkout; someone may have taken it
  // while this session waited (e.g. for an admin re-check).
  let subdomain = decrypted.domainFields?.subdomain;
  if (!subdomain || (await brokerModel.findIdBySubdomain(subdomain))) {
    subdomain = await generateDefaultSubdomain(
      decrypted.formData.firstName,
      brokerModel.findIdBySubdomain.bind(brokerModel),
    );
  }

  const provisioned = await provisionBrokerAccount({
    formData: decrypted.formData,
    package: decrypted.package,
    packageCategory: decrypted.packageCategory,
    domain: decrypted.domain,
    domainFields: {
      ...decrypted.domainFields,
      subdomain,
      domain_type: "custom",
      custom_domain: domain,
    },
    billingAmount: planPrice,
  });

  await brokerModel.update(provisioned.broker.id, {
    domain_status: "registering",
    domain_last_error: null,
  });

  return provisioned.broker.id;
}

async function planChangeFromSession(session, domain) {
  const broker = await brokerModel.findById(session.broker_id);
  return {
    package: session.package ?? broker.package,
    packageCategory: session.package_category ?? broker.package_category,
    domain_type: "custom",
    subdomain: session.requested_subdomain ?? broker.subdomain,
    custom_domain: domain,
  };
}

/** Expiry / order id are nice-to-have; the daily expiry sync fills gaps. */
async function saveNameComDetails(brokerId, { nameComDomain, nameComOrder }, label) {
  const updates = {};
  const expiresAt = expireDateFromRegistration({ domain: nameComDomain });
  if (expiresAt) updates.domain_expires_at = expiresAt;
  if (nameComOrder != null) updates.name_com_order_id = String(nameComOrder);
  if (!Object.keys(updates).length) return;

  try {
    await brokerModel.update(brokerId, updates);
  } catch (err) {
    console.warn(
      `${label} could not save name.com expiry/order:`,
      err?.message || err,
    );
  }
}

function startConnect(brokerId, domain, label) {
  if (!brokerId) {
    console.error(`${label} no broker_id after register — cannot connect domain`);
    return;
  }
  // Fire-and-forget; connectRegisteredDomain persists its own failures on the
  // broker row (dns_pending retry or needs_review).
  connectRegisteredDomain(brokerId, domain).catch((err) => {
    console.error(`${label} DNS/Render pipeline crashed:`, err);
  });
}

function sessionDomain(session) {
  return String(session?.requested_custom_domain ?? "")
    .trim()
    .toLowerCase();
}

function sameDomain(a, b) {
  return (
    String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase()
  );
}

/**
 * Kick fulfillment without awaiting (webhook-safe).
 * @param {string} paymentSessionId
 */
export function startDomainFulfillment(paymentSessionId) {
  setImmediate(() => {
    fulfillPaidCustomDomainSession(paymentSessionId).catch((err) => {
      console.error(
        `[domain-fulfillment] background job crashed session=${paymentSessionId}:`,
        err,
      );
    });
  });
}
