import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { isAxiosError } from "axios";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CreditCard,
  Globe,
  Loader2,
  PartyPopper,
  Smartphone,
  XCircle,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import api from "@/lib/api";
import {
  clearSubscriptionRenewal,
  isPostPaymentPending,
  isSubscriptionRenewal,
  markPostPaymentPending,
  markSubscriptionRenewal,
} from "@/lib/postPayment";
import { useToast } from "@/hooks/use-toast";
import {
  clearOnboardingDraft,
  getOnboardingDraft,
  hasOnboardingDraft,
  updateOnboardingDraft,
} from "@/lib/onboardingDraft";
import {
  clearPlanChangeDraft,
  getPlanChangeDraft,
  planChangeRequestBody,
  planChangeSummaryParams,
  savePlanChangeDraft,
} from "@/lib/planChange";
import {
  clearPendingCheckoutDomain,
  getPendingCheckoutDomain,
} from "@/lib/pendingCheckoutDomain";
import { buildSubdomainRedirect } from "@/lib/sessionRelay";
import {
  clearReachiClaimToken,
  createBrokerCheckoutSession,
  createDraftCheckoutSession,
  getReachiClaimToken,
  pollPaymentStatus,
  saveReachiClaimToken,
  type DomainPhase,
  type PaymentStatusPayload,
} from "@/lib/reachiPayment";
import {
  formatMoney,
  parseOrderSummary,
  type OrderSummary,
} from "@/lib/domainPricing";
import { DomainQuoteBreakdown } from "@/components/pricing/DomainQuoteBreakdown";
import { formatPasswordErrors } from "@/utils/passwordPolicy";

function apiError(err: unknown): {
  reason?: string;
  summary?: unknown;
  error?: string;
  errors?: unknown;
} {
  return isAxiosError(err) ? (err.response?.data ?? {}) : {};
}

type PaymentMethod = "card" | "instapay" | null;

/** Shown instead of the pay form once a custom-domain payment is confirmed. */
interface DomainScreen {
  kind: "connecting" | "attention";
  domain: string | null;
  /** The broker account exists, so the dashboard is usable meanwhile. */
  hasAccount: boolean;
}

const CONNECTING_DOMAIN_STATUSES = new Set([
  "registering",
  "dns_pending",
  "attaching",
  "verifying",
]);

const POLL_MS = 4000;
// Bounded, not infinite — if the payment_sessions tracking row never flips
// (its own update can lag or fail even after the webhook already applied the
// real change to the broker) the UI must not spin forever. Custom-domain
// checkouts also buy at name.com before activate, so allow ~5 min.
const MAX_POLL_ATTEMPTS = 75;

export default function Payment() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { profile } = useAuth();
  const { toast } = useToast();
  const { t, i18n } = useTranslation("onboarding");
  const { t: tPricing } = useTranslation("pricing");
  const { t: tVal } = useTranslation("validation");

  const brokerId = profile?.broker_id;
  const isDraftFlow = !brokerId && hasOnboardingDraft();

  // Upgrade / downgrade of a live subscription: this pays for the plan held in
  // the draft, and success sends them back to the dashboard rather than on
  // through onboarding. `?renew=1` (the past-due retry link) pays for the plan
  // they already have, so it drops any upgrade they started and walked away
  // from — and, like a plan change, lands on the dashboard they already have
  // instead of branding setup.
  const [planChange] = useState(() => {
    if (searchParams.get("renew")) {
      clearPlanChangeDraft();
      markSubscriptionRenewal();
      return null;
    }
    return getPlanChangeDraft();
  });
  const isPlanChange = !!brokerId && !!planChange;
  const isRenewal = !!brokerId && isSubscriptionRenewal();
  // First checkout of a custom domain. Not an upgrade: payment re-checks the
  // name and prices it. Dropped once the subscription is already active.
  const [pendingDomain, setPendingDomain] = useState(() =>
    isPlanChange || isRenewal ? null : getPendingCheckoutDomain(),
  );
  // Captured at the moment payment clears, because that also clears the
  // renewal flag — the success screen still has to know where to send them.
  const [completedAsRenewal, setCompletedAsRenewal] = useState(false);
  const sendToDashboard = isPlanChange || completedAsRenewal;

  // Are we back from the payment.reachi.ai checkout page (return_url)? That
  // status is UX-only — the poll below (driven by the claim token) is what
  // actually confirms payment, since only the webhook is authoritative.
  const returnStatus = useRef(searchParams.get("status")).current;
  const isReturningFromGateway = returnStatus !== null;
  // A reload (or coming back later in the same tab) strips the gateway query
  // params, but the claim token survives in sessionStorage: check that order
  // first so a paid customer never lands on the pay form again.
  const resumingFromToken = useRef(
    !isReturningFromGateway && !!getReachiClaimToken(),
  ).current;
  const isCheckingPayment = isReturningFromGateway || resumingFromToken;

  const [isLoading, setIsLoading] = useState(true);
  const [summary, setSummary] = useState<OrderSummary | null>(null);
  const [currentPackage, setCurrentPackage] = useState<string | null>(null);
  const [method, setMethod] = useState<PaymentMethod>(null);
  const [processing, setProcessing] = useState(false);
  const [confirming, setConfirming] = useState(isCheckingPayment);
  const [domainScreen, setDomainScreen] = useState<DomainScreen | null>(null);
  const [pollNonce, setPollNonce] = useState(0);
  const [domainSetup, setDomainSetup] = useState(false);
  const [failed, setFailed] = useState(false);
  const [domainFailed, setDomainFailed] = useState(false);
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [stuck, setStuck] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState(false);
  const domainSetupRef = useRef(false);

  // Strip ?status=...&order_id=...&session_id=...&sig= as soon as we've read
  // them so a refresh mid-poll doesn't re-trigger this branch. Deliberately
  // setSearchParams (query-string only) rather than navigate(pathname) — the
  // router's basename is `/${lang}` and window.location.pathname already
  // includes it, so navigating to that full pathname would prepend the
  // basename a second time (/ar/payment -> /ar/ar/payment, a dead route).
  useEffect(() => {
    if (isReturningFromGateway) {
      setSearchParams(new URLSearchParams(), { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll payment status by claim token once we're back from the gateway.
  useEffect(() => {
    if (!isCheckingPayment || paymentSuccess) return;

    const claimToken = getReachiClaimToken();
    if (!claimToken) {
      // Lost the token (different browser/device, or storage cleared) — we
      // can't confirm anything here; send them back to try again.
      setConfirming(false);
      setFailed(true);
      setMethod("card");
      return;
    }

    if (returnStatus === "failed" || returnStatus === "expired") {
      // Still worth a couple of polls in case the webhook already landed
      // (e.g. user double-backed), but don't wait long.
      setConfirming(false);
      setFailed(true);
      setMethod("card");
      clearReachiClaimToken();
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let sawDomainProcessing = false;

    const resolveSuccess = async (
      subdomain: string | null,
      domainPhase?: DomainPhase | null,
      customDomain?: string | null,
    ) => {
      if (subdomain) {
        sessionStorage.setItem("broker_subdomain", subdomain);
      }
      clearOnboardingDraft();
      clearPlanChangeDraft();
      clearPendingCheckoutDomain();
      clearReachiClaimToken();
      // Branding setup is a first-signup step. A plan change or a renewal of
      // a plan they already had goes straight back to the dashboard.
      const renewal = isSubscriptionRenewal();
      if (renewal) {
        clearSubscriptionRenewal();
        setCompletedAsRenewal(true);
      }
      if (!isPlanChange && !renewal) markPostPaymentPending();
      setConfirming(false);

      // Account is live but the custom domain isn't yet: say so instead of
      // dropping them on a dashboard whose domain doesn't load.
      if (domainPhase === "connecting" || domainPhase === "attention") {
        setDomainScreen({
          kind: domainPhase,
          domain: customDomain ?? null,
          hasAccount: true,
        });
        return;
      }

      // After a custom-domain job finishes, land in the dashboard without
      // requiring a refresh or an extra click.
      if (domainSetupRef.current || sawDomainProcessing) {
        const sub = subdomain || sessionStorage.getItem("broker_subdomain");
        if (sub) {
          window.location.href = await buildSubdomainRedirect(
            sub,
            "/dashboard",
            i18n.language,
          );
          return;
        }
        navigate("/dashboard", { replace: true });
        return;
      }

      setPaymentSuccess(true);
    };

    const applyHandOffSession = async (
      session: PaymentStatusPayload["session"],
    ) => {
      if (session?.access_token && session?.refresh_token) {
        await supabase.auth.setSession({
          access_token: session.access_token,
          refresh_token: session.refresh_token,
        });
      }
    };

    const poll = async () => {
      try {
        const payload = await pollPaymentStatus(claimToken);
        if (cancelled) return;
        setPollError(false);

        if (payload.status === "completed") {
          await applyHandOffSession(payload.session);
          await resolveSuccess(
            payload.subdomain,
            payload.domainPhase,
            payload.customDomain,
          );
          return;
        }

        if (payload.status === "needs_attention") {
          // Paid, and the domain is ours — an admin finishes the setup. Never
          // send them back to pay.
          await applyHandOffSession(payload.session);
          if (payload.subdomain) {
            await resolveSuccess(
              payload.subdomain,
              "attention",
              payload.customDomain,
            );
            return;
          }
          // No account yet: keep the claim token so "Check again" (or a
          // reload) picks up the account once the admin re-check creates it.
          setConfirming(false);
          setDomainScreen({
            kind: "attention",
            domain: payload.customDomain ?? null,
            hasAccount: false,
          });
          return;
        }

        if (payload.status === "processing") {
          // Domain buy + activate still running — keep polling; do not use
          // the broker-row shortcut (plan may match before domain is ready).
          sawDomainProcessing = true;
          domainSetupRef.current = true;
          setDomainSetup(true);
          attempts += 1;
          if (attempts >= MAX_POLL_ATTEMPTS) {
            // Payment is confirmed; only the domain side is slow.
            setConfirming(false);
            setDomainScreen({
              kind: "connecting",
              domain: payload.customDomain ?? null,
              hasAccount: false,
            });
            return;
          }
          timer = setTimeout(poll, POLL_MS);
          return;
        }

        if (resumingFromToken && payload.status === "pending") {
          // Left the gateway without paying — show the order as normal.
          setConfirming(false);
          return;
        }

        if (payload.status === "failed" || payload.status === "expired") {
          clearReachiClaimToken();
          setConfirming(false);
          setFailureReason(payload.failureReason ?? null);
          const isDomainFulfillmentFail =
            sawDomainProcessing ||
            domainSetupRef.current ||
            payload.domainFulfillmentStatus === "failed";
          if (isDomainFulfillmentFail) {
            setDomainSetup(false);
            setDomainFailed(true);
            return;
          }
          setDomainSetup(false);
          setFailed(true);
          setMethod("card");
          return;
        }

        // Our own tracking row (payment_sessions) is still "pending". For an
        // existing broker without a custom-domain buy, if the webhook already
        // applied the change on the broker row, treat it as success.
        if (brokerId && !sawDomainProcessing) {
          try {
            const { data: brokerRes } = await api.get(`/brokers/${brokerId}`);
            const b = brokerRes?.data;
            const matchesTarget =
              isPlanChange && planChange
                ? b?.package === planChange.package
                : b?.subscription_status === "active";
            if (matchesTarget) {
              await resolveSuccess(b?.subdomain ?? null);
              return;
            }
          } catch (brokerCheckErr) {
            console.error("Broker fallback check failed:", brokerCheckErr);
            // Fall through and keep polling — this was just the extra check.
          }
        }

        attempts += 1;
        if (attempts >= MAX_POLL_ATTEMPTS) {
          // Neither signal confirmed it in a reasonable time — stop spinning
          // forever and let the user go check for themselves instead.
          setConfirming(false);
          setStuck(true);
          return;
        }

        timer = setTimeout(poll, POLL_MS);
      } catch (err) {
        console.error("Payment status poll failed:", err);
        if (cancelled) return;
        setPollError(true);
        attempts += 1;
        if (attempts >= MAX_POLL_ATTEMPTS) {
          setConfirming(false);
          setStuck(true);
          return;
        }
        timer = setTimeout(poll, POLL_MS);
      }
    };

    poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    isCheckingPayment,
    resumingFromToken,
    returnStatus,
    paymentSuccess,
    isPlanChange,
    planChange,
    brokerId,
    i18n.language,
    navigate,
    pollNonce,
  ]);

  useEffect(() => {
    // While we're confirming a just-completed gateway redirect, hold off —
    // once that resolves (success renders its own card; failure falls
    // through here) we need the order summary regardless.
    if (
      paymentSuccess ||
      isPostPaymentPending() ||
      confirming ||
      stuck ||
      domainFailed ||
      domainScreen
    )
      return;

    let active = true;

    (async () => {
      try {
        if (isDraftFlow) {
          const draft = getOnboardingDraft();
          if (!draft?.package || draft.package === "free" || !draft.domain) {
            navigate("/select-plan", { replace: true });
            return;
          }

          // Priced on the server, exactly like the checkout that follows.
          const { data } = await api.get("/payments/quote", {
            params: {
              package: draft.package,
              domainType: draft.domain.domain_type,
              customDomain: draft.domain.custom_domain,
            },
          });
          if (!active) return;
          setSummary(parseOrderSummary(data?.summary));
          setIsLoading(false);
          return;
        }

        if (!brokerId) {
          navigate("/register", { replace: true });
          return;
        }

        // Already paid for a custom domain that isn't live yet (e.g. opened
        // /payment on another tab or device): show its status, not the form.
        // A first-checkout custom domain is quoted only while the subscription
        // is still unpaid. The server checks the name and sets the price.
        let quoteChoice = isPlanChange && planChange ? planChange : null;
        if (!isPlanChange && !isRenewal) {
          try {
            const { data: brokerRes } = await api.get(`/brokers/${brokerId}`);
            const b = brokerRes?.data;
            if (b?.subscription_status === "active") {
              clearPendingCheckoutDomain();
              if (active) setPendingDomain(null);
            } else if (pendingDomain) {
              quoteChoice = pendingDomain;
            }
            const domainStatus: string | null = b?.domain_status ?? null;
            if (
              b?.subscription_status === "active" &&
              b?.domain_type === "custom" &&
              b?.custom_domain &&
              domainStatus &&
              domainStatus !== "active"
            ) {
              if (!active) return;
              if (b.subdomain) {
                sessionStorage.setItem("broker_subdomain", b.subdomain);
              }
              setDomainScreen({
                kind: CONNECTING_DOMAIN_STATUSES.has(domainStatus)
                  ? "connecting"
                  : "attention",
                domain: b.custom_domain,
                hasAccount: true,
              });
              setIsLoading(false);
              return;
            }
          } catch (brokerCheckErr) {
            console.error("Broker domain check failed:", brokerCheckErr);
            if (pendingDomain) throw brokerCheckErr;
          }
        }

        // With a plan change in flight the quote is for the plan they're
        // moving to; the server re-validates and re-prices it either way.
        const { data } = await api.get(`/brokers/${brokerId}/order-summary`, {
          params: quoteChoice
            ? planChangeSummaryParams(quoteChoice)
            : undefined,
        });
        if (!active) return;
        const s = parseOrderSummary(data?.summary);
        if (s?.package === "free") {
          navigate("/select-plan", { replace: true });
          return;
        }
        setSummary(s);
        setCurrentPackage(data?.planChange?.currentPackage ?? null);
        setIsLoading(false);
      } catch (err) {
        console.error("Error loading order summary:", err);
        if (!active) return;
        const rateUnavailable = apiError(err).reason === "rateUnavailable";
        toast({
          title: rateUnavailable
            ? t("payment.toasts.rateUnavailableTitle")
            : t("payment.toasts.loadFailedTitle"),
          description: rateUnavailable
            ? t("payment.toasts.rateUnavailableDescription")
            : t("payment.toasts.loadFailedDescription"),
          variant: "destructive",
        });
        setIsLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [
    isDraftFlow,
    isPlanChange,
    isRenewal,
    planChange,
    pendingDomain,
    brokerId,
    paymentSuccess,
    confirming,
    stuck,
    domainFailed,
    domainScreen,
    navigate,
    t,
    toast,
  ]);

  const amount = (value: number) =>
    t("payment.amount", { amount: formatMoney(value) });

  const goToDashboard = async () => {
    const sub = sessionStorage.getItem("broker_subdomain");
    if (sub) {
      window.location.href = await buildSubdomainRedirect(
        sub,
        "/dashboard",
        i18n.language,
      );
      return;
    }
    navigate("/dashboard");
  };

  const goChooseAnotherPlan = () => {
    setDomainFailed(false);
    setFailureReason(null);
    navigate("/select-plan");
  };

  const goMaxWithSubdomain = () => {
    setDomainFailed(false);
    setFailureReason(null);

    const draft = getOnboardingDraft();
    if (draft) {
      updateOnboardingDraft({
        package: "max",
        domain: {
          domain_type: "subdomain",
          subdomain: draft.domain?.subdomain,
        },
      });
      navigate("/domain-setup");
      return;
    }

    if (brokerId) {
      const existing = getPlanChangeDraft();
      savePlanChangeDraft({
        package: "max",
        packageCategory: existing?.packageCategory ?? "personal",
        domain: {
          domain_type: "subdomain",
          subdomain: existing?.domain?.subdomain,
        },
      });
      navigate("/domain-setup");
      return;
    }

    navigate("/select-plan");
  };

  const handleCheckout = async () => {
    if (processing || !summary) return;
    setProcessing(true);
    setFailed(false);

    try {
      const returnPath = window.location.pathname;
      let payUrl: string;
      let claimToken: string | null;

      if (isDraftFlow) {
        const draft = getOnboardingDraft();
        if (!draft?.package || !draft.domain) {
          navigate("/select-plan", { replace: true });
          setProcessing(false);
          return;
        }
        ({ payUrl, claimToken } = await createDraftCheckoutSession({
          formData: draft.formData,
          package: draft.package,
          packageCategory: draft.packageCategory,
          domain: draft.domain,
          returnPath,
          expectedTotal: summary.total,
        }));
      } else {
        const checkoutChoice =
          isPlanChange && planChange
            ? planChange
            : !isRenewal && pendingDomain
              ? pendingDomain
              : null;
        ({ payUrl, claimToken } = await createBrokerCheckoutSession(
          returnPath,
          summary.total,
          checkoutChoice ? planChangeRequestBody(checkoutChoice) : undefined,
        ));
      }

      if (claimToken) {
        saveReachiClaimToken(claimToken);
      }

      // Full browser navigation to the gateway — everything from here (card
      // form, 3DS) happens on payment.reachi.ai.
      window.location.href = payUrl;
    } catch (err) {
      console.error(
        "Error starting checkout:",
        err instanceof Error ? err.message : "request failed",
      );
      const { reason, summary: latest, errors } = apiError(err);
      const passwordMessage = formatPasswordErrors(tVal, errors);
      const refreshed =
        reason === "priceChanged" ? parseOrderSummary(latest) : null;
      if (passwordMessage) {
        toast({
          title: t("payment.toasts.errorTitle"),
          description: passwordMessage,
          variant: "destructive",
        });
      } else if (refreshed) {
        // Nothing was charged: show the new figures and let them confirm.
        setSummary(refreshed);
        toast({
          title: t("payment.toasts.priceChangedTitle"),
          description: t("payment.toasts.priceChangedDescription"),
        });
      } else if (reason === "rateUnavailable") {
        toast({
          title: t("payment.toasts.rateUnavailableTitle"),
          description: t("payment.toasts.rateUnavailableDescription"),
          variant: "destructive",
        });
      } else {
        toast({
          title: t("payment.toasts.errorTitle"),
          description: t("payment.toasts.errorDescription"),
          variant: "destructive",
        });
      }
      setProcessing(false);
    }
  };

  const checkAgain = () => {
    setDomainScreen(null);
    setConfirming(true);
    setPollNonce((n) => n + 1);
  };

  if (confirming) {
    return (
      <div className="min-h-screen bg-background py-20 px-4">
        <div className="container mx-auto max-w-lg">
          <Card className="shadow-lg">
            <CardContent className="pt-10 pb-8 text-center space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
              </div>
              <div className="space-y-2">
                <h1 className="font-display text-3xl font-bold">
                  {domainSetup
                    ? t("payment.confirming.domainHeading")
                    : t("payment.confirming.heading")}
                </h1>
                <p className="text-muted-foreground">
                  {domainSetup
                    ? t("payment.confirming.domainSubheading")
                    : t("payment.confirming.subheading")}
                </p>
              </div>
              {pollError && (
                <p className="text-sm text-destructive">
                  {t("payment.confirming.pollError")}
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (domainScreen) {
    const isAttention = domainScreen.kind === "attention";
    const domain = domainScreen.domain || t("payment.domainStatus.yourDomain");
    return (
      <div className="min-h-screen bg-background py-20 px-4">
        <div className="container mx-auto max-w-lg">
          <Card className="shadow-lg">
            <CardContent className="pt-10 pb-8 text-center space-y-6">
              <div
                className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${
                  isAttention ? "bg-amber-100" : "bg-primary/10"
                }`}
              >
                {isAttention ? (
                  <AlertTriangle className="h-8 w-8 text-amber-600" />
                ) : (
                  <Globe className="h-8 w-8 text-primary" />
                )}
              </div>
              <div className="space-y-2">
                <p className="flex items-center justify-center gap-1.5 text-sm font-medium text-emerald-600">
                  <CheckCircle2 className="h-4 w-4" />
                  {t("payment.domainStatus.paymentConfirmed")}
                </p>
                <h1 className="font-display text-3xl font-bold">
                  {isAttention
                    ? t("payment.domainStatus.attention.heading")
                    : t("payment.domainStatus.connecting.heading")}
                </h1>
                <p className="text-muted-foreground">
                  {isAttention
                    ? t("payment.domainStatus.attention.description", {
                        domain,
                      })
                    : t("payment.domainStatus.connecting.description", {
                        domain,
                      })}
                </p>
                <p className="text-sm text-muted-foreground">
                  {domainScreen.hasAccount
                    ? t("payment.domainStatus.accountReady")
                    : isAttention
                      ? t("payment.domainStatus.attention.noAccount")
                      : t("payment.domainStatus.connecting.noAccount")}
                </p>
              </div>
              {domainScreen.hasAccount ? (
                <Button
                  variant="hero"
                  size="lg"
                  className="w-full"
                  onClick={() => goToDashboard()}
                >
                  {t("payment.domainStatus.goToDashboard")}
                </Button>
              ) : (
                <Button
                  variant="hero"
                  size="lg"
                  className="w-full"
                  onClick={checkAgain}
                >
                  {t("payment.domainStatus.checkAgain")}
                </Button>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (domainFailed) {
    return (
      <div className="min-h-screen bg-background py-20 px-4">
        <div className="container mx-auto max-w-lg">
          <Card className="shadow-lg">
            <CardContent className="pt-10 pb-8 text-center space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-destructive/10">
                <XCircle className="h-8 w-8 text-destructive" />
              </div>
              <div className="space-y-2">
                <h1 className="font-display text-3xl font-bold">
                  {t("payment.domainFailed.heading")}
                </h1>
                <p className="text-muted-foreground">
                  {failureReason || t("payment.domainFailed.reasonFallback")}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t("payment.domainFailed.refundNote")}
                </p>
              </div>
              <div className="space-y-3">
                <Button
                  variant="hero"
                  size="lg"
                  className="w-full"
                  onClick={goChooseAnotherPlan}
                >
                  {t("payment.domainFailed.choosePlan")}
                </Button>
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full"
                  onClick={goMaxWithSubdomain}
                >
                  {t("payment.domainFailed.maxSubdomain")}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (stuck) {
    return (
      <div className="min-h-screen bg-background py-20 px-4">
        <div className="container mx-auto max-w-lg">
          <Card className="shadow-lg">
            <CardContent className="pt-10 pb-8 text-center space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
                <Clock className="h-8 w-8 text-primary" />
              </div>
              <div className="space-y-2">
                <h1 className="font-display text-3xl font-bold">
                  {t("payment.stuck.heading")}
                </h1>
                <p className="text-muted-foreground">
                  {t("payment.stuck.subheading")}
                </p>
              </div>
              {brokerId ? (
                <Button
                  variant="hero"
                  size="lg"
                  className="w-full"
                  onClick={() => goToDashboard()}
                >
                  {t("payment.stuck.checkDashboard")}
                </Button>
              ) : (
                <Button
                  variant="hero"
                  size="lg"
                  className="w-full"
                  onClick={() => window.location.reload()}
                >
                  {t("payment.stuck.retry")}
                </Button>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (paymentSuccess) {
    return (
      <div className="min-h-screen bg-background py-20 px-4">
        <div className="container mx-auto max-w-lg">
          <Card className="border-accent/30 shadow-lg">
            <CardContent className="pt-10 pb-8 text-center space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100">
                <PartyPopper className="h-8 w-8 text-emerald-600" />
              </div>
              <div className="space-y-2">
                <h1 className="font-display text-3xl font-bold">
                  {isPlanChange
                    ? t("payment.planChange.successTitle")
                    : sendToDashboard
                      ? t("payment.renewal.successTitle")
                      : t("payment.success.title")}
                </h1>
                <p className="text-muted-foreground">
                  {isPlanChange
                    ? t("payment.planChange.successDescription")
                    : sendToDashboard
                      ? t("payment.renewal.successDescription")
                      : t("payment.success.description")}
                </p>
              </div>
              <Button
                variant="hero"
                size="lg"
                className="w-full"
                onClick={() =>
                  sendToDashboard
                    ? goToDashboard()
                    : navigate("/branding-setup")
                }
              >
                {sendToDashboard
                  ? t("payment.planChange.backToDashboard")
                  : t("payment.success.continue")}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  // After the result screens: they never load the order summary, so a
  // still-true isLoading here must not hide them behind a spinner.
  if (isLoading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!summary) return null;

  return (
    <div className="min-h-screen bg-background py-20 px-4">
      <div className="container mx-auto max-w-lg">
        <div className="text-center mb-10">
          <h1 className="font-display text-4xl font-bold mb-4">
            {isPlanChange
              ? t("payment.planChange.heading")
              : t("payment.heading")}
          </h1>
          <p className="text-muted-foreground">
            {isPlanChange && currentPackage
              ? t("payment.planChange.subheading", {
                  from: tPricing(`plans.${currentPackage}.name`, {
                    defaultValue: currentPackage,
                  }),
                  to: tPricing(`plans.${summary.package}.name`, {
                    defaultValue: summary.planName,
                  }),
                })
              : t("payment.subheading")}
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <CreditCard className="w-5 h-5" />
              {t("payment.orderSummary")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {summary.customDomain && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Globe className="w-4 h-4" />
                    <span>
                      {t("payment.domainLine", {
                        domain: summary.customDomain,
                      })}
                    </span>
                  </span>
                  {!summary.domainQuote && (
                    <span className="font-medium tabular-nums">
                      {amount(summary.domainPrice)}
                    </span>
                  )}
                </div>
                {summary.domainQuote && (
                  <DomainQuoteBreakdown
                    quote={summary.domainQuote}
                    className="ps-6"
                  />
                )}
              </div>
            )}

            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">
                {t("payment.planLine", {
                  name: tPricing(`plans.${summary.package}.name`, {
                    defaultValue: summary.planName,
                  }),
                })}
              </span>
              <span className="font-medium tabular-nums">
                {amount(summary.planPrice)}
              </span>
            </div>

            <div className="border-t pt-4 flex items-center justify-between">
              <span className="font-semibold">{t("payment.total")}</span>
              <span className="font-display text-xl font-bold">
                {amount(summary.total)}
              </span>
            </div>
          </CardContent>
        </Card>

        {method === null && (
          <div className="mt-8 space-y-3">
            <p className="text-sm font-medium text-center text-muted-foreground mb-4">
              {t("payment.chooseMethod")}
            </p>
            <Button
              variant="hero"
              size="lg"
              className="w-full"
              onClick={() => setMethod("card")}
            >
              <CreditCard className="w-4 h-4 me-2" />
              {t("payment.methods.card")}
            </Button>
            {summary.package === "max" &&
            summary.domainType === "custom" &&
            summary.customDomain ? (
              <p className="text-sm text-center text-muted-foreground">
                {t("payment.customDomainCardOnly")}
              </p>
            ) : (
              <Button
                variant="outline"
                size="lg"
                className="w-full"
                onClick={() =>
                  navigate(
                    isRenewal
                      ? "/payment/instapay?renew=1"
                      : "/payment/instapay",
                  )
                }
              >
                <Smartphone className="w-4 h-4 me-2" />
                {t("payment.methods.instapay")}
              </Button>
            )}
          </div>
        )}

        {method === "card" && (
          <>
            {failed && (
              <div className="mt-6 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-center">
                <div className="flex justify-center mb-2">
                  <XCircle className="w-8 h-8 text-destructive" />
                </div>
                <p className="font-semibold text-destructive">
                  {t("payment.failed.title")}
                </p>
                <p className="text-sm text-muted-foreground mt-1">
                  {failureReason || t("payment.failed.description")}
                </p>
              </div>
            )}

            <div className="mt-8 space-y-3">
              <Button
                variant="hero"
                size="lg"
                className="w-full"
                disabled={processing}
                onClick={handleCheckout}
              >
                {processing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin me-2" />
                    {t("payment.processing")}
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4 me-2" />
                    {failed
                      ? t("payment.failed.retry")
                      : t("payment.payButton")}
                  </>
                )}
              </Button>
              <Button
                variant="ghost"
                className="w-full"
                disabled={processing}
                onClick={() => {
                  setMethod(null);
                  setFailed(false);
                  setFailureReason(null);
                }}
              >
                {t("payment.backToMethods")}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
