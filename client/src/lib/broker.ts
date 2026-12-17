import { supabase } from "@/integrations/supabase/client";
import { isPendingSubdomain } from "@/utils/subdomain";
import { getCurrentSubdomain } from "@/utils/tenant";
import type { PackageCategory, PlanId } from "@/lib/plans";

export interface Broker {
  id: string;
  first_name: string;
  last_name: string;
  platform_name: string;
  subdomain: string;
  custom_domain?: string | null;
  domain_status?: string | null;
  is_active?: boolean | null;
  email: string;
  phone_number: string;
  whatsapp_number: string;
  governorate: string | null;
  package: PlanId;
  package_category: PackageCategory;
  package_limit: number;
  hero_background_url: string | null;
  platform_icon_url: string | null;
  social_facebook_url: string | null;
  social_instagram_url: string | null;
  social_whatsapp_url: string | null;
  social_tiktok_url: string | null;
  created_at: string;
  updated_at: string;
}

// Extract subdomain from hostname.
// Delegates to the single source of truth in `@/utils/tenant` so this stays
// in sync with the apex/reserved-label rules used everywhere else in the app
// (e.g. Render's default `<service>.onrender.com` host is correctly treated
// as the main site, not a broker subdomain).
export function getSubdomainFromHost(): string | null {
  return getCurrentSubdomain();
}

// Columns granted to anon/authenticated and exposed by brokers_public.
// select("*") fails once password, billing, and provisioning columns are revoked.
export const BROKER_PUBLIC_COLUMNS =
  "id, platform_name, subdomain, custom_domain, domain_status, is_active, email, phone_number, whatsapp_number, governorate, package, hero_background_url, platform_icon_url, social_facebook_url, social_instagram_url, social_whatsapp_url, social_tiktok_url";

// Fetch broker by subdomain
export async function getBrokerBySubdomain(
  subdomain: string,
): Promise<Broker | null> {
  const { data, error } = await supabase
    .from("brokers")
    .select(BROKER_PUBLIC_COLUMNS)
    .eq("subdomain", subdomain)
    .maybeSingle();

  if (error) {
    console.error("Error fetching broker:", error);
    return null;
  }

  if (data && isPendingSubdomain(data.subdomain)) return null;

  return data as unknown as Broker | null;
}
