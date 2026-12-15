import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, Building2, Loader2 } from "lucide-react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useBroker } from "@/contexts/BrokerContext";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { LanguageSwitcher } from "@/components/common/LanguageSwitcher";
import { validatePassword } from "@/utils/passwordPolicy";
import {
  PasswordChecklist,
  PasswordPolicyErrors,
} from "@/components/forms/PasswordChecklist";
import api from "@/lib/api";
import { cn } from "@/lib/utils";

type Step = "email" | "code" | "password";

const RESEND_SECONDS = 60;
/** Supabase recovery emails for this project send an 8-digit code. */
const CODE_LENGTH = 8;
const CODE_PATTERN = new RegExp(`^\\d{${CODE_LENGTH}}$`);

function isRateLimitError(error: { status?: number; code?: string } | null) {
  if (!error) return false;
  return (
    error.status === 429 ||
    error.code === "over_email_send_rate_limit" ||
    error.code === "over_request_rate_limit"
  );
}

/**
 * Email code, then a new password. The password is posted to Express so the
 * server policy runs. Do not call supabase.auth.updateUser from this page.
 */
export default function ForgotPassword() {
  const navigate = useNavigate();
  const { broker } = useBroker();
  const { toast } = useToast();
  const { t } = useTranslation("auth");
  const { t: tCommon } = useTranslation("common");
  const { t: tVal } = useTranslation("validation");

  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [emailError, setEmailError] = useState("");
  const [codeError, setCodeError] = useState("");
  const [confirmError, setConfirmError] = useState("");
  const [passwordErrors, setPasswordErrors] = useState<unknown>([]);
  const [formError, setFormError] = useState("");
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resendIn, setResendIn] = useState(0);

  const accessTokenRef = useRef<string | null>(null);
  const signedOutRef = useRef(false);
  const mountedRef = useRef(true);

  const emailSchema = useMemo(
    () =>
      z.object({
        email: z.string().email(tVal("auth.emailInvalid")),
      }),
    [tVal],
  );

  const passwordValid = validatePassword(password).valid;

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = window.setTimeout(() => {
      setResendIn((seconds) => seconds - 1);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [resendIn]);

  // A verified code creates a recovery session so the next step can send the
  // access token. Leave that session behind if the visitor abandons the page.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (accessTokenRef.current && !signedOutRef.current) {
        void supabase.auth.signOut({ scope: "local" });
      }
    };
  }, []);

  const requestCode = async (targetEmail: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(targetEmail);
    // Only a rate limit gets its own message. Every other result, including
    // "no such user", is reported the same way so the form does not reveal
    // whether the email is registered. No redirect URL: the email carries a code.
    if (isRateLimitError(error)) {
      return "rate_limited" as const;
    }
    return "sent" as const;
  };

  const handleSendCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setEmailError("");
    const normalized = email.trim().toLowerCase();
    const parsed = emailSchema.safeParse({ email: normalized });
    if (!parsed.success) {
      setEmailError(
        parsed.error.errors[0]?.message ?? tVal("auth.emailInvalid"),
      );
      return;
    }

    setSending(true);
    try {
      const result = await requestCode(normalized);
      if (result === "rate_limited") {
        setEmailError(t("forgotPassword.rateLimited"));
        return;
      }
      setEmail(normalized);
      setCode("");
      setCodeError("");
      setStep("code");
      setResendIn(RESEND_SECONDS);
    } catch {
      // A network failure is not proof the address is missing. Same message.
      setEmail(normalized);
      setCode("");
      setCodeError("");
      setStep("code");
      setResendIn(RESEND_SECONDS);
    } finally {
      setSending(false);
    }
  };

  const handleResend = async () => {
    if (resendIn > 0 || sending) return;
    setSending(true);
    setCodeError("");
    try {
      const result = await requestCode(email);
      if (result === "rate_limited") {
        setCodeError(t("forgotPassword.rateLimited"));
        return;
      }
      setCode("");
      setResendIn(RESEND_SECONDS);
    } catch {
      setCode("");
      setResendIn(RESEND_SECONDS);
    } finally {
      setSending(false);
    }
  };

  const handleVerifyCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setCodeError("");
    if (!CODE_PATTERN.test(code)) {
      setCodeError(t("forgotPassword.codeIncomplete"));
      return;
    }

    setVerifying(true);
    try {
      const { data, error } = await supabase.auth.verifyOtp({
        email,
        token: code,
        type: "recovery",
      });
      if (error || !data.session?.access_token) {
        setCodeError(
          error
            ? t("forgotPassword.codeInvalid")
            : t("forgotPassword.genericError"),
        );
        return;
      }
      accessTokenRef.current = data.session.access_token;
      if (!mountedRef.current) {
        signedOutRef.current = true;
        await supabase.auth.signOut({ scope: "local" });
        return;
      }
      setPassword("");
      setConfirmPassword("");
      setPasswordErrors([]);
      setConfirmError("");
      setFormError("");
      setStep("password");
    } catch {
      setCodeError(t("forgotPassword.genericError"));
    } finally {
      setVerifying(false);
    }
  };

  const leaveToLogin = async () => {
    if (accessTokenRef.current && !signedOutRef.current) {
      signedOutRef.current = true;
      await supabase.auth.signOut({ scope: "local" });
    }
    navigate("/login");
  };

  const handleSavePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    setConfirmError("");
    setFormError("");
    setPasswordErrors([]);

    if (!passwordValid) return;
    if (!confirmPassword) {
      setConfirmError(tVal("auth.confirmPasswordRequired"));
      return;
    }
    if (password !== confirmPassword) {
      setConfirmError(tVal("auth.passwordMismatch"));
      return;
    }

    const accessToken = accessTokenRef.current;
    if (!accessToken) {
      setFormError(t("forgotPassword.genericError"));
      return;
    }

    setSaving(true);
    try {
      await api.post(
        "/auth/reset-password",
        { password },
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );

      signedOutRef.current = true;
      const { error: signOutError } = await supabase.auth.signOut({
        scope: "local",
      });
      if (signOutError) {
        signedOutRef.current = false;
        setFormError(t("forgotPassword.genericError"));
        return;
      }

      toast({
        title: t("forgotPassword.resetSuccessTitle"),
        description: t("forgotPassword.resetSuccessDescription"),
      });
      navigate("/login", { replace: true });
    } catch (err: unknown) {
      const data = (err as { response?: { data?: { errors?: unknown } } })
        .response?.data;
      const codes = Array.isArray(data?.errors) ? data.errors : [];
      if (codes.length) {
        setPasswordErrors(codes);
      } else {
        setFormError(t("forgotPassword.genericError"));
      }
    } finally {
      setSaving(false);
    }
  };

  const steps: { id: Step; label: string }[] = [
    { id: "email", label: t("forgotPassword.stepEmail") },
    { id: "code", label: t("forgotPassword.stepCode") },
    { id: "password", label: t("forgotPassword.stepPassword") },
  ];

  return (
    <div className="min-h-screen flex">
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

      <div className="flex-1 flex flex-col justify-center px-6 py-12 lg:px-12 overflow-y-auto">
        <div className="w-full max-w-md mx-auto">
          <div className="flex items-center justify-between gap-4 mb-8">
            {step === "password" ? (
              <button
                type="button"
                onClick={() => void leaveToLogin()}
                className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft className="w-4 h-4 rtl:rotate-180" />
                {t("forgotPassword.backToSignIn")}
              </button>
            ) : (
              <Link
                to="/login"
                className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft className="w-4 h-4 rtl:rotate-180" />
                {t("forgotPassword.backToSignIn")}
              </Link>
            )}
            <LanguageSwitcher variant="outline" />
          </div>

          <ol className="mb-8 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {steps.map((item) => (
              <li
                key={item.id}
                aria-current={item.id === step ? "step" : undefined}
                className={cn(
                  item.id === step
                    ? "font-medium text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {item.label}
              </li>
            ))}
          </ol>

          {step === "email" && (
            <>
              <div className="mb-8">
                <h1 className="font-display text-2xl font-bold text-foreground">
                  {t("forgotPassword.title")}
                </h1>
                <p className="text-muted-foreground mt-2">
                  {t("forgotPassword.subtitle")}
                </p>
              </div>
              <form onSubmit={handleSendCode} className="space-y-4" noValidate>
                <div className="space-y-2">
                  <Label htmlFor="email">
                    {t("forgotPassword.emailLabel")}
                  </Label>
                  <Input
                    id="email"
                    name="email"
                    type="email"
                    dir="ltr"
                    autoComplete="email"
                    autoFocus
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setEmailError("");
                    }}
                    className={cn(
                      "text-start",
                      emailError && "border-destructive",
                    )}
                    required
                  />
                  {emailError && (
                    <p className="text-sm text-destructive text-start">
                      {emailError}
                    </p>
                  )}
                </div>
                <Button
                  type="submit"
                  variant="hero"
                  size="lg"
                  className="w-full"
                  disabled={sending}
                >
                  {sending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    t("forgotPassword.sendCode")
                  )}
                </Button>
              </form>
            </>
          )}

          {step === "code" && (
            <>
              <div className="mb-8">
                <h1 className="font-display text-2xl font-bold text-foreground">
                  {t("forgotPassword.codeTitle")}
                </h1>
                <p className="text-muted-foreground mt-2">
                  {t("forgotPassword.codeSubtitle")}
                </p>
              </div>
              <p
                className="mb-6 rounded-lg border border-border bg-muted/40 p-4 text-sm text-foreground"
                role="status"
              >
                {t("forgotPassword.codeSent")}
              </p>
              <form onSubmit={handleVerifyCode} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="code">{t("forgotPassword.codeLabel")}</Label>
                  <Input
                    id="code"
                    name="code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    dir="ltr"
                    autoFocus
                    maxLength={CODE_LENGTH}
                    pattern="[0-9]*"
                    value={code}
                    onChange={(event) => {
                      setCode(
                        event.target.value
                          .replace(/\D/g, "")
                          .slice(0, CODE_LENGTH),
                      );
                      setCodeError("");
                    }}
                    className={cn(
                      "text-center tracking-[0.25em] font-mono text-lg",
                      codeError && "border-destructive",
                    )}
                    required
                  />
                  {codeError && (
                    <p className="text-sm text-destructive text-start">
                      {codeError}
                    </p>
                  )}
                </div>
                <Button
                  type="submit"
                  variant="hero"
                  size="lg"
                  className="w-full"
                  disabled={verifying}
                >
                  {verifying ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    t("forgotPassword.verifyCode")
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full"
                  disabled={resendIn > 0 || sending}
                  onClick={() => void handleResend()}
                >
                  {sending ? (
                    t("forgotPassword.resending")
                  ) : resendIn > 0 ? (
                    <span aria-live="polite">
                      {t("forgotPassword.resendIn", { seconds: resendIn })}
                    </span>
                  ) : (
                    t("forgotPassword.resend")
                  )}
                </Button>
                <button
                  type="button"
                  className="w-full text-sm text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    setStep("email");
                    setCode("");
                    setCodeError("");
                    setResendIn(0);
                  }}
                >
                  {t("forgotPassword.useDifferentEmail")}
                </button>
              </form>
            </>
          )}

          {step === "password" && (
            <>
              <div className="mb-8">
                <h1 className="font-display text-2xl font-bold text-foreground">
                  {t("forgotPassword.passwordTitle")}
                </h1>
                <p className="text-muted-foreground mt-2">
                  {t("forgotPassword.passwordSubtitle")}
                </p>
              </div>
              <form
                onSubmit={handleSavePassword}
                className="space-y-4"
                autoComplete="off"
              >
                <div className="space-y-2">
                  <Label htmlFor="password">
                    {t("forgotPassword.newPassword")}
                  </Label>
                  <Input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    autoFocus
                    value={password}
                    onChange={(event) => {
                      setPassword(event.target.value);
                      setPasswordErrors([]);
                      setFormError("");
                    }}
                    required
                  />
                  <PasswordChecklist password={password} />
                  <PasswordPolicyErrors errors={passwordErrors} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="confirmPassword">
                    {t("forgotPassword.confirmPassword")}
                  </Label>
                  <Input
                    id="confirmPassword"
                    name="confirmPassword"
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(event) => {
                      setConfirmPassword(event.target.value);
                      setConfirmError("");
                    }}
                    className={confirmError ? "border-destructive" : ""}
                    required
                  />
                  {confirmError && (
                    <p className="text-sm text-destructive text-start">
                      {confirmError}
                    </p>
                  )}
                </div>
                {formError && (
                  <p
                    className="text-sm text-destructive text-start"
                    role="alert"
                  >
                    {formError}
                  </p>
                )}
                <Button
                  type="submit"
                  variant="hero"
                  size="lg"
                  className="w-full"
                  disabled={saving || !passwordValid}
                >
                  {saving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    t("forgotPassword.submit")
                  )}
                </Button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
