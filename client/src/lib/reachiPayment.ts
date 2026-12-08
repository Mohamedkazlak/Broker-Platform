import api from "@/lib/api";
import type {
  OnboardingDomainChoice,
  OnboardingFormData,
  PackageCategory,
  PlanId,
} from "@/lib/onboardingDraft";

/** Claim token lets the return page poll payment status without a login. */
const CLAIM_TOKEN_KEY = "reachi_payment_claim_token";

export function saveReachiClaimToken(token: string) {
  sessionStorage.setItem(CLAIM_TOKEN_KEY, token);
}

export function getReachiClaimToken(): string | null {
  return sessionStorage.getItem(CLAIM_TOKEN_KEY);
}

export function clearReachiClaimToken() {
  sessionStorage.removeItem(CLAIM_TOKEN_KEY);
}

interface CheckoutResponse {
  status: string;
  payUrl: string;
  claimToken: string | null;
}

interface DraftCheckoutParams {
  formData: OnboardingFormData;
  package: PlanId;
  packageCategory?: PackageCategory;
  domain: OnboardingDomainChoice;
  returnPath: string;
  /** Total the buyer was shown; the server refuses (priceChanged) if its locked total differs. */
  expectedTotal: number;
}

interface PlanChangeParams {
  package: PlanId;
  packageCategory?: PackageCategory;
  domain?: OnboardingDomainChoice;
}

/**
 * Existing, authenticated broker paying for a plan. With no `planChange` that
 * means the plan already on their row (finishing onboarding, or paying again
 * after a lapse); with one it's an upgrade / downgrade, which only takes effect
 * when the webhook confirms the payment.
 */
export async function createBrokerCheckoutSession(
  returnPath: string,
  expectedTotal: number,
  planChange?: PlanChangeParams,
) {
  const { data } = await api.post<CheckoutResponse>("/payments/checkout", {
    returnPath,
    expectedTotal,
    ...(planChange ?? {}),
  });
  return data;
}

/** Draft signup (no account yet) paying to complete registration. */
export async function createDraftCheckoutSession(params: DraftCheckoutParams) {
  const { data } = await api.post<CheckoutResponse>(
    "/payments/checkout",
    params,
  );
  return data;
}

/**
 * Custom-domain checkouts only: where the domain is after payment cleared.
 * `attention` = paid and the domain is ours, but an admin has to finish setup.
 */
export type DomainPhase = "buying" | "connecting" | "active" | "attention";

export interface PaymentStatusPayload {
  orderId: string;
  status:
    | "pending"
    | "processing"
    | "completed"
    | "needs_attention"
    | "failed"
    | "expired"
    | "refunded";
  package: string;
  amount: number;
  currency: string;
  subdomain: string | null;
  failureReason?: string | null;
  domainFulfillmentStatus?: string;
  customDomain?: string | null;
  domainPhase?: DomainPhase | null;
  session?: { access_token: string; refresh_token: string } | null;
}

export async function pollPaymentStatus(claimToken: string) {
  const { data } = await api.get<{ data: PaymentStatusPayload }>(
    "/payments/status",
    { params: { token: claimToken } },
  );
  return data.data;
}
