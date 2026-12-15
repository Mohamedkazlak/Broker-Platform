import { createClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "../config/supabase.js";
import { brokerModel } from "../models/brokerModel.js";
import { profileModel } from "../models/profileModel.js";
import { instapayModel } from "../models/instapayModel.js";
import { isValidGovernorate } from "../constants/governorates.js";
import { validateSubdomainFormat } from "../utils/subdomainValidator.js";
import {
  assertPasswordPolicy,
  PASSWORD_POLICY_MESSAGE,
  validatePassword,
} from "../utils/passwordPolicy.js";
import { generateDefaultSubdomain } from "../utils/subdomainGenerator.js";
import { PLANS_BY_ID, resolvePackageCategory } from "../config/plans.js";
import { isValidCustomDomainFormat } from "../config/domains.js";
import { assertOfferedCustomDomainTld } from "../services/domainPricing.js";
import { buildRegistrationOrderSummary } from "../utils/orderSummary.js";
import { addBillingDays } from "../services/billingMonitor.js";

/** Shared anon client for password sign-in (no per-request allocation). */
const anonAuthClient = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY,
  {
    auth: { persistSession: false },
  },
);

/**
 * GET /api/auth/check-email?email=...
 * Public — advisory check so the register form can reject taken emails before
 * the user starts onboarding (no DB write yet).
 */
export const checkEmail = async (req, res, next) => {
  try {
    const email = String(req.query.email ?? "")
      .trim()
      .toLowerCase();
    if (!email || !email.includes("@")) {
      return res
        .status(400)
        .json({ status: "error", error: "Valid email is required" });
    }

    const existing = await brokerModel.findByEmail(email);
    if (existing) {
      return res.json({ available: false, reason: "taken" });
    }

    const pending = await instapayModel.findPendingByEmail(email);
    if (pending) {
      return res.json({ available: false, reason: "taken" });
    }

    res.json({ available: true });
  } catch (error) {
    next(error);
  }
};

export { buildRegistrationOrderSummary };

/**
 * Resolve subdomain / custom domain fields for a new broker row.
 */
export async function resolveDomainFields(formData, pkg, domain) {
  const plan = PLANS_BY_ID[pkg];

  if (pkg === "free") {
    const subdomain = await generateDefaultSubdomain(
      formData.firstName,
      brokerModel.findIdBySubdomain.bind(brokerModel),
    );
    return {
      domain_type: "subdomain",
      subdomain,
      custom_domain: null,
    };
  }

  if (!domain?.domain_type) {
    throw Object.assign(new Error("Domain choice is required for paid plans"), {
      status: 400,
    });
  }

  if (domain.domain_type === "subdomain") {
    const result = validateSubdomainFormat(domain.subdomain);
    if (!result.valid) {
      throw Object.assign(new Error("Invalid subdomain"), {
        status: 400,
        reason: result.reason,
      });
    }
    const existing = await brokerModel.findIdBySubdomain(result.normalized);
    if (existing) {
      throw Object.assign(new Error("Subdomain already taken"), {
        status: 409,
        reason: "taken",
      });
    }
    return {
      domain_type: "subdomain",
      subdomain: result.normalized,
      custom_domain: null,
    };
  }

  if (domain.domain_type === "custom") {
    if (!plan?.customDomain) {
      throw Object.assign(
        new Error("Custom domains are not available on this plan"),
        { status: 400 },
      );
    }
    const customDomain = String(domain.custom_domain ?? "")
      .trim()
      .toLowerCase();
    if (!customDomain) {
      throw Object.assign(new Error("Custom domain is required"), {
        status: 400,
      });
    }
    if (!isValidCustomDomainFormat(customDomain)) {
      throw Object.assign(new Error("Enter a valid custom domain"), {
        status: 400,
        reason: "invalid",
      });
    }
    await assertOfferedCustomDomainTld(customDomain);
    const taken = await brokerModel.findByCustomDomain(customDomain);
    if (taken) {
      throw Object.assign(new Error("Custom domain already taken"), {
        status: 409,
        reason: "taken",
      });
    }
    // Paid custom-domain brokers still need a platform subdomain for routing.
    const subdomain = await generateDefaultSubdomain(
      formData.firstName,
      brokerModel.findIdBySubdomain.bind(brokerModel),
    );
    return {
      domain_type: "custom",
      subdomain,
      custom_domain: customDomain,
    };
  }

  throw Object.assign(new Error("Invalid domain_type"), { status: 400 });
}

/**
 * Validate registration form fields shared by complete-registration and Instapay.
 */
export function assertRegistrationFormData(formData) {
  if (!formData) {
    throw Object.assign(new Error("Missing form data"), { status: 400 });
  }

  const { email, password, firstName, lastName, platformName, governorate } =
    formData;

  if (
    !email ||
    typeof password !== "string" ||
    !firstName ||
    !lastName ||
    !platformName ||
    !governorate
  ) {
    throw Object.assign(
      new Error(
        "Missing required fields: email, password, firstName, lastName, platformName, governorate",
      ),
      { status: 400 },
    );
  }

  // Reject before the caller encrypts the draft or creates the Supabase user.
  assertPasswordPolicy(password);

  if (!isValidGovernorate(governorate)) {
    throw Object.assign(new Error("Invalid governorate"), { status: 400 });
  }
}

/**
 * Create auth.users + brokers + profiles and return a signed-in session.
 * Used by complete-registration (card/free) and Instapay admin approval.
 */
export async function provisionBrokerAccount({
  formData,
  package: pkg,
  packageCategory,
  domain,
  domainFields: preResolvedDomain,
  billingAmount,
}) {
  assertRegistrationFormData(formData);

  const plan = PLANS_BY_ID[pkg];
  if (!plan) {
    throw Object.assign(new Error("Invalid plan selected"), { status: 400 });
  }

  const category = resolvePackageCategory(pkg, packageCategory);

  const {
    email,
    password,
    firstName,
    lastName,
    platformName,
    phone,
    whatsapp,
    governorate,
  } = formData;

  const normalizedEmail = String(email).trim().toLowerCase();
  const existingEmail = await brokerModel.findByEmail(normalizedEmail);
  if (existingEmail) {
    throw Object.assign(
      new Error("An account with this email already exists"),
      {
        status: 409,
      },
    );
  }

  const domainFields =
    preResolvedDomain ?? (await resolveDomainFields(formData, pkg, domain));
  // Monthly recurring amount only — one-time domain fee lives on the
  // payment_sessions row (domain_quoted_price_egp), not on brokers.
  const amount = typeof billingAmount === "number" ? billingAmount : plan.price;

  let createdAuthUserId = null;
  let createdBrokerId = null;
  try {
    const { data: authData, error: authError } =
      await supabaseAdmin.auth.admin.createUser({
        email: normalizedEmail,
        password,
        email_confirm: true,
      });

    if (authError) {
      if (
        authError.message?.toLowerCase().includes("already") ||
        authError.status === 422
      ) {
        throw Object.assign(
          new Error("An account with this email already exists"),
          { status: 409 },
        );
      }
      throw authError;
    }

    const userId = authData.user.id;
    createdAuthUserId = userId;

    const nextBilling =
      pkg !== "free" ? addBillingDays(new Date()).toISOString() : null;

    const broker = await brokerModel.create({
      first_name: firstName,
      last_name: lastName,
      platform_name: platformName,
      subdomain: domainFields.subdomain,
      domain_type: domainFields.domain_type,
      custom_domain: domainFields.custom_domain,
      email: normalizedEmail,
      phone_number: phone || "",
      whatsapp_number: whatsapp || "",
      governorate,
      password: "managed-by-supabase-auth",
      package: pkg,
      package_category: category,
      package_limit: plan.packageLimit,
      subscription_status: "active",
      next_billing_date: nextBilling,
      billing_amount: pkg === "free" ? 0 : amount,
    });
    createdBrokerId = broker.id;

    await profileModel.create({
      id: userId,
      broker_id: broker.id,
      full_name: `${firstName} ${lastName}`,
      email: normalizedEmail,
      phone_number: phone || null,
    });

    const { data: signInData, error: signInError } =
      await anonAuthClient.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });

    if (signInError) throw signInError;

    // No order re-quote here: after a paid custom-domain buy the name is ours,
    // so a live name.com availability check would fail and roll back the
    // account we just created.
    return {
      session: signInData.session,
      broker,
    };
  } catch (error) {
    if (createdAuthUserId) {
      try {
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      } catch (rollbackErr) {
        console.error(
          "Failed to roll back auth user after registration error:",
          rollbackErr,
        );
      }
    }
    if (createdBrokerId) {
      try {
        const { error: brokerRollbackError } = await supabaseAdmin
          .from("brokers")
          .delete()
          .eq("id", createdBrokerId);
        if (brokerRollbackError) throw brokerRollbackError;
      } catch (rollbackErr) {
        console.error(
          "Failed to roll back broker after registration error:",
          rollbackErr,
        );
      }
    }
    throw error;
  }
}

/**
 * Sign in with email/password (used to hand a session to Instapay claim polling).
 */
export async function signInWithPassword(email, password) {
  const { data, error } = await anonAuthClient.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
  return data.session;
}

/**
 * POST /api/auth/complete-registration
 *
 * Creates auth.users + brokers + profiles in one shot when onboarding finishes
 * (free plan selected, or paid card payment succeeds). Until this runs, nothing
 * is persisted — the client holds a draft in localStorage.
 *
 * Instapay signups do NOT use this endpoint; the account is provisioned when
 * an admin approves the receipt.
 *
 * Body: { formData, package, packageCategory?, domain?, paymentOutcome? }
 *   - free: domain optional (auto-generated)
 *   - paid: domain required; paymentOutcome must be "succeed"
 *   - packageCategory: which ladder they signed up through; ignored unless the
 *     plan is actually offered under it (see resolvePackageCategory)
 */
export const completeRegistration = async (req, res, next) => {
  try {
    const {
      formData,
      package: pkg,
      packageCategory,
      domain,
      paymentOutcome,
    } = req.body ?? {};

    if (!PLANS_BY_ID[pkg]) {
      return res
        .status(400)
        .json({ status: "error", error: "Invalid plan selected" });
    }

    if (pkg !== "free" && paymentOutcome !== "succeed") {
      return res.status(400).json({
        status: "error",
        error: "Paid plans require a successful payment before registration",
      });
    }

    const { session, broker } = await provisionBrokerAccount({
      formData,
      package: pkg,
      packageCategory,
      domain,
    });

    res.status(201).json({
      status: "success",
      session,
      broker: {
        id: broker.id,
        platform_name: broker.platform_name,
        subdomain: broker.subdomain,
        package: broker.package,
        subscription_status: broker.subscription_status,
      },
      redirect: pkg === "free" ? "dashboard" : "branding-setup",
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        status: "error",
        error: error.message,
        reason: error.reason,
        errors: error.errors,
      });
    }
    next(error);
  }
};

/**
 * POST /api/auth/change-password
 * Authenticated. Updates the signed-in user's Supabase password.
 * Does not write brokers.password (that column stays a placeholder).
 */
export const changePassword = async (req, res, next) => {
  try {
    const result = validatePassword(req.body?.password);
    if (!result.valid) {
      return res.status(400).json({
        status: "error",
        error: PASSWORD_POLICY_MESSAGE,
        errors: result.errors,
      });
    }

    const { error } = await supabaseAdmin.auth.admin.updateUserById(
      req.user.id,
      { password: req.body.password },
    );

    if (error) {
      console.error("Failed to update password:", error.message);
      return res.status(400).json({
        status: "error",
        error: "Could not update password",
      });
    }

    res.json({ status: "success" });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/reset-password
 * Authenticated with the recovery session from the email code.
 * Checks the password rules, then sets the password on the auth user.
 * Does not write brokers.password (that column stays a placeholder).
 * The password is never logged.
 */
export const resetPassword = async (req, res, next) => {
  try {
    const result = validatePassword(req.body?.password);
    if (!result.valid) {
      return res.status(400).json({
        status: "error",
        error: PASSWORD_POLICY_MESSAGE,
        errors: result.errors,
      });
    }

    const { error } = await supabaseAdmin.auth.admin.updateUserById(
      req.user.id,
      { password: req.body.password },
    );

    if (error) {
      console.error("Failed to reset password:", error.message);
      return res.status(400).json({
        status: "error",
        error: "Could not update password",
      });
    }

    // supabase-js 2.98 exposes auth.admin.signOut(jwt, scope). 'others' ends
    // every session except the recovery session this request used. A failure
    // here does not undo the password change.
    try {
      const { error: signOutError } = await supabaseAdmin.auth.admin.signOut(
        req.accessToken,
        "others",
      );
      if (signOutError) {
        console.error("Failed to end other sessions:", signOutError.message);
      }
    } catch (signOutError) {
      console.error(
        "Failed to end other sessions:",
        signOutError instanceof Error ? signOutError.message : "unknown error",
      );
    }

    res.json({ status: "success" });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/login
 * Signs in a user and returns session tokens.
 */
export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        status: "error",
        error: "Email and password are required",
      });
    }

    const { data, error } = await anonAuthClient.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return res.status(401).json({
        status: "error",
        error: "Invalid email or password",
      });
    }

    let broker = null;
    try {
      const brokerData = await profileModel.findBrokerForLoginRedirect(
        data.user.id,
      );
      if (brokerData) {
        broker = {
          id: brokerData.id,
          platform_name: brokerData.platform_name,
          subdomain: brokerData.subdomain,
        };
      }
    } catch (brokerErr) {
      console.error("Error fetching broker for login redirect:", brokerErr);
      // Non-fatal — login still succeeds without broker redirect info
    }

    res.json({
      status: "success",
      session: data.session,
      user: data.user,
      broker,
    });
  } catch (error) {
    next(error);
  }
};
