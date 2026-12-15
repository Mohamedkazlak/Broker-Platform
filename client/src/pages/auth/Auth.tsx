import { useState, useEffect, useMemo } from "react";
import { useNavigate, useLocation, Link } from "react-router-dom";
import { ArrowLeft, Loader2, Building2 } from "lucide-react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/contexts/AuthContext";
import { useBroker } from "@/contexts/BrokerContext";
import { useToast } from "@/hooks/use-toast";
import { buildSubdomainRedirect } from "@/lib/sessionRelay";
import { supabase } from "@/integrations/supabase/client";
import { isSubdomainTenant } from "@/utils/tenant";
import { GovernorateSelect } from "@/components/forms/GovernorateSelect";
import { PhoneNumberInput } from "@/components/forms/PhoneNumberInput";
import { LanguageSwitcher } from "@/components/common/LanguageSwitcher";
import { isValidGovernorate } from "@/constants/governorates";
import { isValidPhoneNumber } from "@/utils/phoneNumber";
import { validatePassword } from "@/utils/passwordPolicy";
import { PasswordChecklist } from "@/components/forms/PasswordChecklist";
import {
  clearOnboardingDraft,
  getOnboardingDraft,
  saveOnboardingDraft,
  type OnboardingDraft,
} from "@/lib/onboardingDraft";
import { isPostPaymentPending } from "@/lib/postPayment";
import api from "@/lib/api";

/** The onboarding step an unfinished draft left off at. */
function resumePathForDraft(draft: OnboardingDraft): string {
  const paidPlan = draft.package && draft.package !== "free";
  if (!paidPlan) return "/select-plan";
  return draft.domain ? "/payment" : "/domain-setup";
}

export default function Auth() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, signIn, signOut } = useAuth();
  const { broker } = useBroker();
  const { toast } = useToast();
  const { t } = useTranslation("auth");
  const { t: tCommon } = useTranslation("common");
  const { t: tVal } = useTranslation("validation");

  const [isSignUp, setIsSignUp] = useState(location.pathname === "/register");
  const [isLoading, setIsLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [resumableDraft, setResumableDraft] = useState<OnboardingDraft | null>(
    null,
  );

  const [formData, setFormData] = useState({
    email: "",
    password: "",
    confirmPassword: "",
    firstName: "",
    lastName: "",
    platformName: "",
    phone: "",
    whatsapp: "",
    governorate: "",
  });
  const [phoneHasWhatsapp, setPhoneHasWhatsapp] = useState(false);

  // Explain the bounce when api.ts discarded a session the server rejected.
  useEffect(() => {
    if (!new URLSearchParams(location.search).has("session")) return;
    toast({
      title: t("toasts.sessionExpiredTitle"),
      description: t("toasts.sessionExpiredDescription"),
      variant: "destructive",
    });
    navigate(location.pathname, { replace: true });
  }, [location.search, location.pathname, navigate, toast, t]);

  // Offer to resume an unfinished signup, but never redirect away from an
  // explicit visit to /register: the draft outlives the browser session, so
  // jumping straight to its next step leaves a new visitor with no way to
  // reach the form and no idea whose signup they are finishing.
  useEffect(() => {
    if (location.pathname !== "/register") return;
    // Prefer post-payment over the logged-in early-return — payment can set
    // the session before profile/broker_id is ready and still land here.
    if (isPostPaymentPending()) {
      navigate("/branding-setup", { replace: true });
      return;
    }
    if (user) return;
    setResumableDraft(getOnboardingDraft());
  }, [location.pathname, user, navigate]);

  const discardDraft = () => {
    clearOnboardingDraft();
    setResumableDraft(null);
  };

  const loginSchema = useMemo(
    () =>
      z.object({
        email: z.string().email(tVal("auth.emailInvalid")),
        password: z.string().min(6, tVal("auth.passwordMin")),
      }),
    [tVal],
  );

  const signupSchema = useMemo(
    () =>
      z
        .object({
          email: z
            .string()
            .min(1, tVal("auth.emailRequired"))
            .email(tVal("auth.emailInvalid")),
          password: z.string().superRefine((value, ctx) => {
            const { errors: codes } = validatePassword(value);
            if (!codes.length) return;
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: codes
                .map((code) => tVal(`password.errors.${code}`))
                .join(" "),
            });
          }),
          confirmPassword: z
            .string()
            .min(1, tVal("auth.confirmPasswordRequired")),
          firstName: z
            .string()
            .min(1, tVal("auth.firstNameRequired"))
            .min(2, tVal("auth.firstNameMin")),
          lastName: z
            .string()
            .min(1, tVal("auth.lastNameRequired"))
            .min(2, tVal("auth.lastNameMin")),
          platformName: z
            .string()
            .min(1, tVal("auth.platformNameRequired"))
            .min(3, tVal("auth.platformNameMin")),
          phone: z
            .string()
            .min(1, tVal("auth.phoneRequired"))
            .refine(isValidPhoneNumber, tVal("auth.phoneMin")),
          whatsapp: z
            .string()
            .min(1, tVal("auth.whatsappRequired"))
            .refine(isValidPhoneNumber, tVal("auth.whatsappMin")),
          governorate: z
            .string()
            .min(1, tVal("auth.governorateRequired"))
            .refine(isValidGovernorate, tVal("auth.governorateInvalid")),
        })
        .refine((data) => data.password === data.confirmPassword, {
          message: tVal("auth.passwordMismatch"),
          path: ["confirmPassword"],
        }),
    [tVal],
  );

  useEffect(() => {
    setIsSignUp(location.pathname === "/register");
    setErrors({});
    setPhoneHasWhatsapp(false);
  }, [location.pathname]);

  // On a broker's own host (subdomain or custom domain) a signed-in user goes
  // straight to the dashboard on this same host.
  const onBrokerHost = isSubdomainTenant();
  useEffect(() => {
    if (user && onBrokerHost) {
      navigate("/dashboard");
    }
  }, [user, navigate, onBrokerHost]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => ({ ...prev, [name]: "" }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});
    setIsLoading(true);

    try {
      if (isSignUp) {
        const whatsappNumber = phoneHasWhatsapp
          ? formData.phone
          : formData.whatsapp;

        const result = signupSchema.safeParse({
          ...formData,
          whatsapp: whatsappNumber,
        });
        if (!result.success) {
          const fieldErrors: Record<string, string> = {};
          result.error.errors.forEach((err) => {
            if (err.path[0]) {
              fieldErrors[err.path[0] as string] = err.message;
            }
          });
          setErrors(fieldErrors);
          setIsLoading(false);
          return;
        }

        const email = formData.email.trim().toLowerCase();
        try {
          const { data: emailCheck } = await api.get("/auth/check-email", {
            params: { email },
          });
          if (emailCheck?.available === false) {
            setErrors({ email: tVal("auth.emailTaken") });
            toast({
              title: t("toasts.registerFailedTitle"),
              description: t("toasts.emailTakenDescription"),
              variant: "destructive",
            });
            setIsLoading(false);
            return;
          }
        } catch {
          // Non-fatal — complete-registration still enforces uniqueness.
        }

        // A leftover session from a previous broker on this origin (common
        // after redirecting to their subdomain then coming back to /register)
        // would steal select-plan into the upgrade path instead of this draft.
        if (user) {
          await signOut();
        }

        saveOnboardingDraft({
          formData: {
            email,
            password: formData.password,
            firstName: formData.firstName,
            lastName: formData.lastName,
            platformName: formData.platformName,
            phone: formData.phone,
            whatsapp: whatsappNumber,
            governorate: formData.governorate,
          },
        });

        toast({
          title: t("toasts.draftSavedTitle"),
          description: t("toasts.draftSavedDescription"),
        });
        navigate("/select-plan");
      } else {
        const result = loginSchema.safeParse({
          email: formData.email,
          password: formData.password,
        });
        if (!result.success) {
          setIsLoading(false);
          return;
        }

        const { error, subdomain: brokerSubdomain } = await signIn(
          formData.email,
          formData.password,
        );

        if (error) {
          toast({
            title: t("toasts.signInFailedTitle"),
            description: t("toasts.signInFailedDescription"),
            variant: "destructive",
          });
          setIsLoading(false);
          return;
        }

        if (brokerSubdomain) {
          // Same broker as the host being browsed: buildSubdomainRedirect keeps
          // the URL on this host. A different broker's account is sent to that
          // broker's own host, and its session is not left behind on this one.
          const redirectUrl = await buildSubdomainRedirect(
            brokerSubdomain,
            "/dashboard",
          );
          const foreignAccount =
            onBrokerHost && !!broker && broker.subdomain !== brokerSubdomain;
          if (foreignAccount) {
            await supabase.auth.signOut({ scope: "local" });
          }
          window.location.href = redirectUrl;
          return;
        }
        navigate("/dashboard");
      }
    } catch (error) {
      toast({
        title: t("toasts.genericErrorTitle"),
        description: t("toasts.genericErrorDescription"),
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  const signupPasswordValid = validatePassword(formData.password).valid;
  const requiredMark = <span className="text-destructive">*</span>;

  return (
    <div className="min-h-screen flex">
      {/* Left Panel - Image */}
      <div className="hidden lg:flex lg:w-1/2 relative">
        <img
          src="https://images.unsplash.com/photo-1600596542815-ffad4c1539a9?w=1200&auto=format&fit=crop&q=80"
          alt=""
          className="w-full h-full object-cover"
        />
        <div className="absolute inset-0 gradient-hero opacity-80" />
        <div className="absolute inset-0 flex flex-col justify-end p-12">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-12 h-12 rounded-xl bg-accent flex items-center justify-center">
              <Building2 className="w-6 h-6 text-accent-foreground" />
            </div>
            <span className="font-display text-2xl font-semibold text-primary-foreground">
              {broker?.platform_name || tCommon("brand.name")}
            </span>
          </div>
          <h2 className="font-display text-3xl font-bold text-primary-foreground mb-4">
            {t("leftPanel.heading")}
          </h2>
          <p className="text-primary-foreground/80 max-w-md">
            {t("leftPanel.description")}
          </p>
        </div>
      </div>

      {/* Right Panel - Form */}
      <div className="flex-1 flex flex-col justify-center px-6 py-12 lg:px-12 overflow-y-auto">
        <div className="w-full max-w-md mx-auto">
          <div className="flex items-center justify-between gap-4 mb-8">
            <Link
              to="/"
              className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors"
            >
              <ArrowLeft className="w-4 h-4 rtl:rotate-180" />
              {t("backToHome")}
            </Link>
            <LanguageSwitcher variant="outline" />
          </div>

          <div className="mb-8">
            <h1 className="font-display text-2xl font-bold text-foreground">
              {isSignUp ? t("signUp.title") : t("signIn.title")}
            </h1>
            <p className="text-muted-foreground mt-2">
              {isSignUp ? t("signUp.subtitle") : t("signIn.subtitle")}
            </p>
          </div>

          {isSignUp && user && (
            <div className="mb-8 rounded-lg border border-border bg-muted/40 p-4">
              <p className="text-sm font-medium text-foreground">
                {t("existingSession.title")}
              </p>
              <p className="text-sm text-muted-foreground mt-1">
                {t("existingSession.description", {
                  email: user.email,
                })}
              </p>
            </div>
          )}

          {isSignUp && resumableDraft && (
            <div className="mb-8 rounded-lg border border-border bg-muted/40 p-4">
              <p className="text-sm font-medium text-foreground">
                {t("resumeDraft.title")}
              </p>
              <p className="text-sm text-muted-foreground mt-1">
                {t("resumeDraft.description", {
                  email: resumableDraft.formData.email,
                })}
              </p>
              <div className="flex flex-wrap gap-2 mt-4">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => navigate(resumePathForDraft(resumableDraft))}
                >
                  {t("resumeDraft.continue")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={discardDraft}
                >
                  {t("resumeDraft.startOver")}
                </Button>
              </div>
            </div>
          )}

          <form
            onSubmit={handleSubmit}
            className="space-y-4"
            autoComplete={isSignUp ? "off" : "on"}
          >
            {isSignUp && (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="firstName">
                      {t("signUp.firstName")} {requiredMark}
                    </Label>
                    <Input
                      id="firstName"
                      name="firstName"
                      autoComplete="given-name"
                      value={formData.firstName}
                      onChange={handleChange}
                      className={errors.firstName ? "border-destructive" : ""}
                      required
                    />
                    {errors.firstName && (
                      <p className="text-sm text-destructive">
                        {errors.firstName}
                      </p>
                    )}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="lastName">
                      {t("signUp.lastName")} {requiredMark}
                    </Label>
                    <Input
                      id="lastName"
                      name="lastName"
                      autoComplete="family-name"
                      value={formData.lastName}
                      onChange={handleChange}
                      className={errors.lastName ? "border-destructive" : ""}
                      required
                    />
                    {errors.lastName && (
                      <p className="text-sm text-destructive">
                        {errors.lastName}
                      </p>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="platformName">
                    {t("signUp.platformName")} {requiredMark}
                  </Label>
                  <Input
                    id="platformName"
                    name="platformName"
                    autoComplete="organization"
                    value={formData.platformName}
                    onChange={handleChange}
                    placeholder={t("signUp.platformNamePlaceholder")}
                    className={errors.platformName ? "border-destructive" : ""}
                    required
                  />
                  {errors.platformName && (
                    <p className="text-sm text-destructive">
                      {errors.platformName}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="email">
                    {t("signUp.email")} {requiredMark}
                  </Label>
                  <Input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    value={formData.email}
                    onChange={handleChange}
                    className={errors.email ? "border-destructive" : ""}
                    required
                  />
                  {errors.email && (
                    <p className="text-sm text-destructive">{errors.email}</p>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="phone">
                    {t("signUp.phone")} {requiredMark}
                  </Label>
                  <PhoneNumberInput
                    id="phone"
                    value={formData.phone}
                    onChange={(value) => {
                      setFormData((prev) => ({
                        ...prev,
                        phone: value,
                        whatsapp: phoneHasWhatsapp ? value : prev.whatsapp,
                      }));
                      setErrors((prev) => ({ ...prev, phone: "" }));
                    }}
                    error={Boolean(errors.phone)}
                  />
                  {errors.phone && (
                    <p className="text-sm text-destructive">{errors.phone}</p>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <Checkbox
                    id="phoneHasWhatsapp"
                    checked={phoneHasWhatsapp}
                    onCheckedChange={(checked) => {
                      const hasWhatsapp = checked === true;
                      setPhoneHasWhatsapp(hasWhatsapp);
                      setFormData((prev) => ({
                        ...prev,
                        whatsapp: hasWhatsapp ? prev.phone : "",
                      }));
                      setErrors((prev) => ({
                        ...prev,
                        phoneHasWhatsapp: "",
                        whatsapp: "",
                      }));
                    }}
                    className="h-5 w-5 rounded-full"
                  />
                  <Label
                    htmlFor="phoneHasWhatsapp"
                    className="text-sm font-normal cursor-pointer"
                  >
                    {t("signUp.phoneHasWhatsapp")}
                  </Label>
                </div>

                {!phoneHasWhatsapp && (
                  <div className="space-y-2">
                    <Label htmlFor="whatsapp">
                      {t("signUp.whatsapp")} {requiredMark}
                    </Label>
                    <PhoneNumberInput
                      id="whatsapp"
                      value={formData.whatsapp}
                      onChange={(value) => {
                        setFormData((prev) => ({ ...prev, whatsapp: value }));
                        setErrors((prev) => ({ ...prev, whatsapp: "" }));
                      }}
                      error={Boolean(errors.whatsapp)}
                    />
                    {errors.whatsapp && (
                      <p className="text-sm text-destructive">
                        {errors.whatsapp}
                      </p>
                    )}
                  </div>
                )}

                <div className="space-y-2">
                  <Label htmlFor="governorate">
                    {t("signUp.governorate")} {requiredMark}
                  </Label>
                  <GovernorateSelect
                    id="governorate"
                    value={formData.governorate}
                    onChange={(value) => {
                      setFormData((prev) => ({ ...prev, governorate: value }));
                      setErrors((prev) => ({ ...prev, governorate: "" }));
                    }}
                    error={Boolean(errors.governorate)}
                  />
                  {errors.governorate && (
                    <p className="text-sm text-destructive">
                      {errors.governorate}
                    </p>
                  )}
                </div>
              </>
            )}

            {!isSignUp && (
              <div className="space-y-2">
                <Label htmlFor="email">{t("signIn.email")}</Label>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  value={formData.email}
                  onChange={handleChange}
                  className={errors.email ? "border-destructive" : ""}
                  required
                />
                {errors.email && (
                  <p className="text-sm text-destructive">{errors.email}</p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="password">
                {isSignUp ? t("signUp.password") : t("signIn.password")}{" "}
                {requiredMark}
              </Label>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete={isSignUp ? "new-password" : "current-password"}
                value={formData.password}
                onChange={handleChange}
                className={errors.password ? "border-destructive" : ""}
                required
              />
              {isSignUp && <PasswordChecklist password={formData.password} />}
              {errors.password && (
                <p className="text-sm text-destructive text-start">
                  {errors.password}
                </p>
              )}
            </div>

            {!isSignUp && (
              <div className="flex justify-end">
                <Link
                  to="/forgot-password"
                  className="text-sm font-medium text-primary hover:underline"
                >
                  {t("signIn.forgotPassword")}
                </Link>
              </div>
            )}

            {isSignUp && (
              <div className="space-y-2">
                <Label htmlFor="confirmPassword">
                  {t("signUp.confirmPassword")} {requiredMark}
                </Label>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  value={formData.confirmPassword}
                  onChange={handleChange}
                  className={errors.confirmPassword ? "border-destructive" : ""}
                  required
                />
                {errors.confirmPassword && (
                  <p className="text-sm text-destructive">
                    {errors.confirmPassword}
                  </p>
                )}
              </div>
            )}

            <Button
              type="submit"
              variant="hero"
              size="lg"
              className="w-full"
              disabled={isLoading || (isSignUp && !signupPasswordValid)}
            >
              {isLoading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isSignUp ? (
                t("signUp.submit")
              ) : (
                t("signIn.submit")
              )}
            </Button>
          </form>

          <p className="text-center text-muted-foreground mt-6">
            {isSignUp ? t("alreadyHaveAccount") : t("noAccountYet")}{" "}
            <Link
              to={isSignUp ? "/login" : "/register"}
              className="text-primary font-medium hover:underline"
            >
              {isSignUp ? t("signInLink") : t("createAccountLink")}
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
