import { lazy, Suspense, useEffect, useState } from "react";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Outlet } from "react-router-dom";
import { BrokerProvider, useBroker } from "@/contexts/BrokerContext";
import { AuthProvider } from "@/contexts/AuthContext";
import { AdminAuthProvider } from "@/contexts/AdminAuthContext";
import ScrollToTop from "@/components/common/ScrollToTop";
import ProtectedRoute from "@/components/common/ProtectedRoute";
import OnboardingRoute from "@/components/common/OnboardingRoute";
import RequireAdmin from "@/components/admin/RequireAdmin";
import {
  buildMainSiteUrl,
  ensureBrokerCustomDomain,
  getTenant,
  hasResolvedCustomDomain,
  isPlatformHost,
} from "@/utils/tenant";
import type { SupportedLanguage } from "@/i18n";
import { MarketingAnimatedLayout } from "@/components/layout/MarketingAnimatedLayout";
import BrokerNotFound from "@/pages/error/BrokerNotFound";

const Platform = lazy(() => import("./pages/public/Platform"));
const About = lazy(() => import("./pages/public/About"));
const Contact = lazy(() => import("./pages/public/Contact"));
const Pricing = lazy(() => import("./pages/public/Pricing"));
const Auth = lazy(() => import("./pages/auth/Auth"));
const ForgotPassword = lazy(() => import("./pages/auth/ForgotPassword"));
const Subscription = lazy(() => import("./pages/dashboard/Subscription"));
const SelectPlan = lazy(() => import("./pages/onboarding/SelectPlan"));
const DomainSetup = lazy(() => import("./pages/onboarding/DomainSetup"));
const Payment = lazy(() => import("./pages/onboarding/Payment"));
const InstapayPayment = lazy(
  () => import("./pages/onboarding/InstapayPayment"),
);
const InstapayReceipt = lazy(
  () => import("./pages/onboarding/InstapayReceipt"),
);
const InstapayPending = lazy(
  () => import("./pages/onboarding/InstapayPending"),
);
const BrandingSetup = lazy(() => import("./pages/onboarding/BrandingSetup"));

const Index = lazy(() => import("./pages/public/Index"));
const Properties = lazy(() => import("./pages/property/Properties"));
const PropertyDetails = lazy(() => import("./pages/property/PropertyDetails"));
const Dashboard = lazy(() => import("./pages/dashboard/Dashboard"));
const DashboardAddProperty = lazy(
  () => import("./pages/dashboard/DashboardAddProperty"),
);
const DashboardProperties = lazy(
  () => import("./pages/dashboard/DashboardProperties"),
);
const DashboardInsights = lazy(
  () => import("./pages/dashboard/DashboardInsights"),
);
const DashboardRevenue = lazy(
  () => import("./pages/dashboard/DashboardRevenue"),
);
const DashboardSettings = lazy(
  () => import("./pages/dashboard/DashboardSettings"),
);
const NotFound = lazy(() => import("./pages/error/NotFound"));

// Admin shell (main host only — never wired into the subdomain relay).
const AdminLayout = lazy(() => import("./components/admin/AdminLayout"));
const AdminLogin = lazy(() => import("./pages/admin/AdminLogin"));
const AdminDashboard = lazy(() => import("./pages/admin/AdminDashboard"));
const AdminBrokers = lazy(() => import("./pages/admin/AdminBrokers"));
const AdminBrokerDetail = lazy(() => import("./pages/admin/AdminBrokerDetail"));
const AdminPayments = lazy(() => import("./pages/admin/AdminPayments"));
const AdminMessages = lazy(() => import("./pages/admin/AdminMessages"));
const AdminPlaceholder = lazy(() => import("./pages/admin/AdminPlaceholder"));
const AdminDomains = lazy(() => import("./pages/admin/AdminDomains"));

const queryClient = new QueryClient();

interface AppProps {
  lang: SupportedLanguage;
}

const routeFallback = (
  <div className="min-h-[35vh] w-full animate-pulse bg-muted/40" aria-hidden />
);

/** Visible shell while a custom domain waits on /api/tenant/resolve. */
const customDomainBootFallback = (
  <div className="flex min-h-[100dvh] w-full items-center justify-center bg-background">
    <div
      className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent"
      aria-label="Loading"
    />
  </div>
);

/**
 * Layout route for tenant subdomains. Blocks rendering of any subdomain
 * page until the broker lookup is finished, and shows the dedicated
 * BrokerNotFound page when the subdomain isn't registered to any broker.
 */
const SubdomainGuard = () => {
  const { broker, isLoading, error } = useBroker();

  if (isLoading) return routeFallback;
  if (!broker || error) return <BrokerNotFound />;

  return <Outlet />;
};

/**
 * A new broker signs up on the platform, not on another broker's site, so a
 * broker host sends /register to the main host's /register.
 */
const RegisterOnMainHost = ({ lang }: { lang: SupportedLanguage }) => {
  useEffect(() => {
    window.location.replace(buildMainSiteUrl(`/${lang}/register`));
  }, [lang]);
  return routeFallback;
};

/**
 * Wraps the admin route tree in its own auth context. Only mounted on the main
 * host — deliberately kept out of the broker subdomain relay/routing.
 */
const AdminRoot = () => (
  <AdminAuthProvider>
    <Outlet />
  </AdminAuthProvider>
);

const App = ({ lang }: AppProps) => {
  const [customReady, setCustomReady] = useState(
    () =>
      typeof window === "undefined" ||
      isPlatformHost(window.location.hostname) ||
      hasResolvedCustomDomain(window.location.hostname),
  );

  useEffect(() => {
    if (customReady) return;
    let cancelled = false;
    ensureBrokerCustomDomain().finally(() => {
      if (!cancelled) setCustomReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [customReady]);

  const tenant = getTenant();
  const isBrokerSite =
    tenant.type === "subdomain" ||
    (tenant.type === "custom" && !!tenant.subdomain);
  const customDomainMissing =
    tenant.type === "custom" && !tenant.pendingCustom && !tenant.subdomain;

  if (!customReady || tenant.pendingCustom) return customDomainBootFallback;

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <BrokerProvider>
          <AuthProvider>
            <Toaster />
            <Sonner />
            <BrowserRouter basename={`/${lang}`}>
              <ScrollToTop />
              <Suspense fallback={routeFallback}>
                {customDomainMissing ? (
                  <BrokerNotFound />
                ) : (
                  <Routes>
                    {isBrokerSite ? (
                      <Route element={<SubdomainGuard />}>
                        <Route path="/home" element={<Index />} />
                        <Route path="/properties" element={<Properties />} />
                        <Route
                          path="/properties/:id"
                          element={<PropertyDetails />}
                        />
                        <Route path="/dashboard" element={<ProtectedRoute />}>
                          <Route index element={<Dashboard />} />
                          <Route
                            path="properties"
                            element={<DashboardProperties />}
                          />
                          <Route
                            path="properties/new"
                            element={<DashboardAddProperty />}
                          />
                          <Route
                            path="properties/edit/:id"
                            element={<DashboardAddProperty />}
                          />
                          <Route
                            path="insights"
                            element={<DashboardInsights />}
                          />
                          <Route
                            path="revenue"
                            element={<DashboardRevenue />}
                          />
                          <Route
                            path="settings"
                            element={<DashboardSettings />}
                          />
                          <Route
                            path="subscription"
                            element={<Subscription />}
                          />
                        </Route>
                        <Route path="/" element={<Index />} />
                        {/* Sign-in, sign-up and onboarding: the same pages the main host
                        serves, so a broker's own host (subdomain or custom
                        domain) never has to send visitors to the platform host. */}
                        <Route element={<MarketingAnimatedLayout />}>
                          <Route
                            path="/register"
                            element={<RegisterOnMainHost lang={lang} />}
                          />
                          <Route path="/login" element={<Auth />} />
                          <Route
                            path="/forgot-password"
                            element={<ForgotPassword />}
                          />
                          <Route element={<OnboardingRoute />}>
                            <Route
                              path="/select-plan"
                              element={<SelectPlan />}
                            />
                            <Route
                              path="/domain-setup"
                              element={<DomainSetup />}
                            />
                            <Route path="/payment" element={<Payment />} />
                            <Route
                              path="/payment/instapay"
                              element={<InstapayPayment />}
                            />
                            <Route
                              path="/payment/instapay/receipt"
                              element={<InstapayReceipt />}
                            />
                            <Route
                              path="/payment/instapay/pending"
                              element={<InstapayPending />}
                            />
                            <Route
                              path="/branding-setup"
                              element={<BrandingSetup />}
                            />
                          </Route>
                        </Route>
                        <Route path="*" element={<NotFound />} />
                      </Route>
                    ) : (
                      <>
                        {/* Platform admin — main host only, own auth context */}
                        <Route path="/admin" element={<AdminRoot />}>
                          <Route path="login" element={<AdminLogin />} />
                          <Route element={<RequireAdmin />}>
                            <Route element={<AdminLayout />}>
                              <Route index element={<AdminDashboard />} />
                              <Route
                                path="brokers"
                                element={<AdminBrokers />}
                              />
                              <Route
                                path="brokers/:brokerId"
                                element={<AdminBrokerDetail />}
                              />
                              <Route
                                path="payments"
                                element={<AdminPayments />}
                              />
                              <Route
                                path="messages"
                                element={<AdminMessages />}
                              />
                              <Route
                                path="properties"
                                element={
                                  <AdminPlaceholder section="properties" />
                                }
                              />
                              <Route
                                path="domains"
                                element={<AdminDomains />}
                              />
                            </Route>
                          </Route>
                        </Route>

                        <Route element={<MarketingAnimatedLayout />}>
                          <Route index element={<Platform />} />
                          <Route path="pricing" element={<Pricing />} />
                          <Route path="about" element={<About />} />
                          <Route path="contact" element={<Contact />} />
                          <Route path="register" element={<Auth />} />
                          <Route path="login" element={<Auth />} />
                          <Route
                            path="forgot-password"
                            element={<ForgotPassword />}
                          />
                          <Route
                            path="subscription"
                            element={<Subscription />}
                          />
                          {/* Onboarding: draft signup (no DB yet) or authenticated upgrade */}
                          <Route element={<OnboardingRoute />}>
                            <Route
                              path="select-plan"
                              element={<SelectPlan />}
                            />
                            <Route
                              path="domain-setup"
                              element={<DomainSetup />}
                            />
                            <Route path="payment" element={<Payment />} />
                            <Route
                              path="payment/instapay"
                              element={<InstapayPayment />}
                            />
                            <Route
                              path="payment/instapay/receipt"
                              element={<InstapayReceipt />}
                            />
                            <Route
                              path="payment/instapay/pending"
                              element={<InstapayPending />}
                            />
                            <Route
                              path="branding-setup"
                              element={<BrandingSetup />}
                            />
                          </Route>
                          <Route path="*" element={<NotFound />} />
                        </Route>
                      </>
                    )}
                  </Routes>
                )}
              </Suspense>
            </BrowserRouter>
          </AuthProvider>
        </BrokerProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
};

export default App;
