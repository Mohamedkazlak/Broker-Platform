/**
 * Domain choice for a broker who already has an account and is paying for
 * the first time. The custom domain is not written onto the broker until
 * payment clears. This stores only the plan id and the domain name. The
 * server re-checks that name and computes the price.
 */

import type { OnboardingDomainChoice } from "./onboardingDraft";
import type { PackageCategory, PlanId } from "./plans";

const KEY = "pending_checkout_domain";

export interface PendingCheckoutDomain {
  package: PlanId;
  packageCategory?: PackageCategory;
  domain: OnboardingDomainChoice;
}

export function savePendingCheckoutDomain(choice: PendingCheckoutDomain): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(choice));
  } catch {
    /* private mode / quota */
  }
}

export function getPendingCheckoutDomain(): PendingCheckoutDomain | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingCheckoutDomain;
    if (
      !parsed?.package ||
      parsed.domain?.domain_type !== "custom" ||
      !parsed.domain.custom_domain
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearPendingCheckoutDomain(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
