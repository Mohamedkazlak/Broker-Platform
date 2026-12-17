import { useState, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { useBroker } from "@/contexts/BrokerContext";
import { supabase } from "@/integrations/supabase/client";
import api from "@/lib/api";
import { buildSubdomainRedirect } from "@/lib/sessionRelay";
import { useSubdomainAvailability } from "@/hooks/useSubdomainAvailability";
import {
  ArrowLeft,
  Save,
  User,
  Building2,
  Lock,
  Palette,
  Share2,
  Check,
  Loader2,
} from "lucide-react";
import {
  BrandingFields,
  type BrandingFiles,
} from "@/components/settings/BrandingFields";
import {
  SocialMediaFields,
  type SocialFormValues,
} from "@/components/settings/SocialMediaFields";
import { AccountDetails } from "@/components/settings/AccountDetails";
import {
  PasswordChecklist,
  PasswordPolicyErrors,
} from "@/components/forms/PasswordChecklist";
import { formatPasswordErrors, validatePassword } from "@/utils/passwordPolicy";
import {
  hasBrandingAccess,
  isPaidPlan,
  uploadBrokerBranding,
} from "@/lib/brokerBranding";
import {
  normalizeSocialForm,
  socialLinksFromBroker,
  socialLinksToDb,
  type SocialPlatform,
} from "@/lib/socialLinks";
import { dismissSocialLinksNudge } from "@/lib/socialLinksNudge";
import { GovernorateSelect } from "@/components/forms/GovernorateSelect";
import { PhoneNumberInput } from "@/components/forms/PhoneNumberInput";
import { isValidGovernorate } from "@/constants/governorates";
import { isValidPhoneNumber } from "@/utils/phoneNumber";
import { LanguageSwitcher } from "@/components/common/LanguageSwitcher";
import { getActiveCustomDomain } from "@/utils/tenant";

function socialFormFromBroker(
  broker: {
    social_facebook_url?: string | null;
    social_instagram_url?: string | null;
    social_whatsapp_url?: string | null;
    social_tiktok_url?: string | null;
  } | null,
): SocialFormValues {
  const links = socialLinksFromBroker(broker);
  return {
    facebook: links.facebook ?? "",
    instagram: links.instagram ?? "",
    whatsapp: links.whatsapp ?? "",
    tiktok: links.tiktok ?? "",
  };
}

const DashboardSettings = () => {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { profile, user } = useAuth();
  const { broker } = useBroker();
  const { t, i18n } = useTranslation("dashboard");
  const { t: tCommon } = useTranslation("common");
  const { t: tVal } = useTranslation("validation");

  const fullNameParts = (profile?.full_name || "").split(" ");

  const [personalForm, setPersonalForm] = useState({
    first_name: fullNameParts[0] || "",
    last_name: fullNameParts.slice(1).join(" ") || "",
    email: profile?.email || user?.email || "",
    phone: broker?.phone_number || "",
    whatsapp: broker?.whatsapp_number || "",
    governorate: broker?.governorate || "",
  });

  const [platformForm, setPlatformForm] = useState({
    platform_name: broker?.platform_name || "",
    domain: broker?.subdomain || "",
  });
  const [currentSubdomain, setCurrentSubdomain] = useState(
    broker?.subdomain || "",
  );

  useEffect(() => {
    if (!broker?.subdomain) return;
    setCurrentSubdomain(broker.subdomain);
    setPlatformForm((prev) => ({
      ...prev,
      domain: broker.subdomain,
    }));
  }, [broker?.subdomain]);

  // A broker with an active custom domain never sees its platform subdomain:
  // the field is replaced by the custom domain, and no subdomain is submitted.
  const activeCustomDomain = getActiveCustomDomain(broker);
  const canCustomizeSubdomain =
    isPaidPlan(broker?.package) && !activeCustomDomain;
  const canCustomizeBranding = hasBrandingAccess(broker?.package);
  const canCustomizeSocial = hasBrandingAccess(broker?.package);

  const normalizedDomain = platformForm.domain.trim().toLowerCase();
  const isOwnSubdomain =
    normalizedDomain.length > 0 && normalizedDomain === currentSubdomain;
  const { status: liveSubdomainStatus } = useSubdomainAvailability(
    canCustomizeSubdomain && !isOwnSubdomain ? platformForm.domain : "",
  );
  const subdomainStatus = isOwnSubdomain ? "current" : liveSubdomainStatus;
  const subdomainChanged =
    canCustomizeSubdomain && normalizedDomain !== currentSubdomain;
  const canSavePlatform =
    !canCustomizeSubdomain ||
    !subdomainChanged ||
    subdomainStatus === "available";

  const [passwordForm, setPasswordForm] = useState({
    new_password: "",
    confirm_password: "",
  });
  const [passwordErrors, setPasswordErrors] = useState<string[]>([]);
  const newPasswordValid = validatePassword(passwordForm.new_password).valid;

  const [brandingFiles, setBrandingFiles] = useState<BrandingFiles>({
    hero: null,
    icon: null,
  });
  const [heroBackgroundUrl, setHeroBackgroundUrl] = useState(
    broker?.hero_background_url ?? null,
  );
  const [platformIconUrl, setPlatformIconUrl] = useState(
    broker?.platform_icon_url ?? null,
  );

  const [socialForm, setSocialForm] = useState<SocialFormValues>(() =>
    socialFormFromBroker(broker),
  );
  const [socialErrors, setSocialErrors] = useState<
    Partial<Record<SocialPlatform, string>>
  >({});

  useEffect(() => {
    if (!broker) return;
    setSocialForm(socialFormFromBroker(broker));
  }, [
    broker?.social_facebook_url,
    broker?.social_instagram_url,
    broker?.social_whatsapp_url,
    broker?.social_tiktok_url,
  ]);

  const [savingPersonal, setSavingPersonal] = useState(false);
  const [savingPlatform, setSavingPlatform] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [savingBranding, setSavingBranding] = useState(false);
  const [savingSocial, setSavingSocial] = useState(false);

  const handleSavePersonal = async () => {
    if (
      !personalForm.governorate ||
      !isValidGovernorate(personalForm.governorate)
    ) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: t("settings.toasts.governorateRequired"),
        variant: "destructive",
      });
      return;
    }

    if (
      !isValidPhoneNumber(personalForm.phone) ||
      !isValidPhoneNumber(personalForm.whatsapp)
    ) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: t("settings.toasts.phoneInvalid"),
        variant: "destructive",
      });
      return;
    }

    setSavingPersonal(true);
    try {
      const fullName =
        `${personalForm.first_name} ${personalForm.last_name}`.trim();

      if (user) {
        const { error } = await supabase
          .from("profiles")
          .update({ full_name: fullName, email: personalForm.email })
          .eq("id", user.id)
          .select("id, broker_id, email, full_name, phone_number")
          .maybeSingle();

        if (error) throw error;
      }

      if (broker && broker.id !== "demo-broker-id") {
        const { error } = await supabase
          .from("brokers")
          .update({
            phone_number: personalForm.phone,
            whatsapp_number: personalForm.whatsapp,
            governorate: personalForm.governorate,
            email: personalForm.email,
          })
          .eq("id", broker.id)
          .select("id")
          .maybeSingle();

        if (error) throw error;
      }

      toast({ title: t("settings.toasts.personalUpdated") });
    } catch (err: any) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSavingPersonal(false);
    }
  };

  const handleSavePlatform = async () => {
    if (canCustomizeSubdomain && !normalizedDomain) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: t("settings.subdomain.required"),
        variant: "destructive",
      });
      return;
    }

    if (subdomainChanged && subdomainStatus !== "available") {
      const messageKey =
        subdomainStatus === "taken" ||
        subdomainStatus === "reserved" ||
        subdomainStatus === "invalid"
          ? (`settings.subdomain.${subdomainStatus}` as const)
          : "settings.subdomain.unavailable";
      toast({
        title: t("settings.toasts.errorSaving"),
        description: t(messageKey),
        variant: "destructive",
      });
      return;
    }

    setSavingPlatform(true);
    try {
      if (subdomainChanged) {
        const { data } = await api.get("/brokers/check-subdomain", {
          params: { subdomain: normalizedDomain },
        });
        if (!data?.available) {
          const reason = data?.reason;
          const messageKey =
            reason === "taken" || reason === "reserved" || reason === "invalid"
              ? (`settings.subdomain.${reason}` as const)
              : "settings.subdomain.unavailable";
          toast({
            title: t("settings.toasts.errorSaving"),
            description: t(messageKey),
            variant: "destructive",
          });
          return;
        }
      }

      if (broker && broker.id !== "demo-broker-id") {
        await api.patch(`/brokers/${broker.id}`, {
          platform_name: platformForm.platform_name,
          ...(canCustomizeSubdomain ? { subdomain: normalizedDomain } : {}),
        });
      }

      if (subdomainChanged) {
        toast({ title: t("settings.toasts.platformUpdated") });
        const url = await buildSubdomainRedirect(
          normalizedDomain,
          "/dashboard/settings",
          i18n.language,
        );
        window.location.href = url;
        return;
      }

      toast({ title: t("settings.toasts.platformUpdated") });
    } catch (err: any) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSavingPlatform(false);
    }
  };

  const handleSaveBranding = async () => {
    if (!broker || broker.id === "demo-broker-id") return;
    if (!canCustomizeBranding) return;
    if (!brandingFiles.hero && !brandingFiles.icon) {
      toast({
        title: t("settings.branding.noChanges"),
        variant: "destructive",
      });
      return;
    }

    setSavingBranding(true);
    try {
      const urls = await uploadBrokerBranding(
        broker.id,
        brandingFiles,
        {
          heroBackgroundUrl,
          platformIconUrl,
        },
        broker.package,
      );
      setHeroBackgroundUrl(urls.heroBackgroundUrl);
      setPlatformIconUrl(urls.platformIconUrl);
      setBrandingFiles({ hero: null, icon: null });
      toast({ title: t("settings.toasts.brandingUpdated") });
    } catch (err: any) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSavingBranding(false);
    }
  };

  const handleSocialChange = (platform: SocialPlatform, value: string) => {
    setSocialForm((prev) => ({ ...prev, [platform]: value }));
    setSocialErrors((prev) => {
      if (!prev[platform]) return prev;
      const next = { ...prev };
      delete next[platform];
      return next;
    });
  };

  const handleSaveSocial = async () => {
    if (!broker || broker.id === "demo-broker-id") return;
    if (!canCustomizeSocial) return;

    const { links, errors } = normalizeSocialForm(socialForm);
    if (Object.keys(errors).length > 0) {
      const mapped: Partial<Record<SocialPlatform, string>> = {};
      for (const platform of Object.keys(errors) as SocialPlatform[]) {
        mapped[platform] = t("settings.socialMedia.errors.invalid");
      }
      setSocialErrors(mapped);
      toast({
        title: t("settings.toasts.errorSaving"),
        description: t("settings.socialMedia.errors.fixInvalid"),
        variant: "destructive",
      });
      return;
    }

    setSavingSocial(true);
    try {
      await api.patch(`/brokers/${broker.id}`, socialLinksToDb(links));
      setSocialForm({
        facebook: links.facebook ?? "",
        instagram: links.instagram ?? "",
        whatsapp: links.whatsapp ?? "",
        tiktok: links.tiktok ?? "",
      });
      setSocialErrors({});
      dismissSocialLinksNudge(broker.id);
      toast({ title: t("settings.toasts.socialUpdated") });
    } catch (err: any) {
      toast({
        title: t("settings.toasts.errorSaving"),
        description: err?.response?.data?.error || err.message,
        variant: "destructive",
      });
    } finally {
      setSavingSocial(false);
    }
  };

  const handleChangePassword = async () => {
    const policy = validatePassword(passwordForm.new_password);
    if (!policy.valid) {
      setPasswordErrors(policy.errors);
      return;
    }
    if (passwordForm.new_password !== passwordForm.confirm_password) {
      toast({
        title: t("settings.toasts.passwordsDontMatch"),
        variant: "destructive",
      });
      return;
    }

    setSavingPassword(true);
    try {
      await api.post("/auth/change-password", {
        password: passwordForm.new_password,
      });

      setPasswordErrors([]);
      setPasswordForm({ new_password: "", confirm_password: "" });
      toast({ title: t("settings.toasts.passwordUpdated") });
    } catch (err: unknown) {
      const data = (
        err as { response?: { data?: { error?: string; errors?: unknown } } }
      ).response?.data;
      const codes = Array.isArray(data?.errors) ? data.errors : [];
      setPasswordErrors(codes.filter((code) => typeof code === "string"));
      toast({
        title: t("settings.toasts.errorPassword"),
        description:
          formatPasswordErrors(tVal, data?.errors) ||
          data?.error ||
          (err instanceof Error ? err.message : undefined),
        variant: "destructive",
      });
    } finally {
      setSavingPassword(false);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto px-4 py-8 space-y-8">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate("/dashboard")}
              aria-label={tCommon("actions.cancel")}
            >
              <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
            </Button>
            <div>
              <h1 className="font-display text-2xl font-bold text-foreground">
                {t("settings.heading")}
              </h1>
              <p className="text-sm text-muted-foreground">
                {t("settings.subheading")}
              </p>
            </div>
          </div>
          <LanguageSwitcher variant="outline" />
        </div>

        <AccountDetails />

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <User className="h-5 w-5 text-primary" />
              <CardTitle className="text-lg">
                {t("settings.personalHeading")}
              </CardTitle>
            </div>
            <CardDescription>
              {t("settings.personalDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="first_name">{t("settings.firstName")}</Label>
                <Input
                  id="first_name"
                  value={personalForm.first_name}
                  onChange={(e) =>
                    setPersonalForm((p) => ({
                      ...p,
                      first_name: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="last_name">{t("settings.lastName")}</Label>
                <Input
                  id="last_name"
                  value={personalForm.last_name}
                  onChange={(e) =>
                    setPersonalForm((p) => ({
                      ...p,
                      last_name: e.target.value,
                    }))
                  }
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="email">{t("settings.email")}</Label>
              <Input
                id="email"
                type="email"
                value={personalForm.email}
                onChange={(e) =>
                  setPersonalForm((p) => ({ ...p, email: e.target.value }))
                }
              />
            </div>
            <div className="grid grid-cols-1 gap-4">
              <div className="space-y-2">
                <Label htmlFor="phone">{t("settings.phone")}</Label>
                <PhoneNumberInput
                  id="phone"
                  value={personalForm.phone}
                  onChange={(value) =>
                    setPersonalForm((p) => ({ ...p, phone: value }))
                  }
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="whatsapp">{t("settings.whatsapp")}</Label>
                <PhoneNumberInput
                  id="whatsapp"
                  value={personalForm.whatsapp}
                  onChange={(value) =>
                    setPersonalForm((p) => ({ ...p, whatsapp: value }))
                  }
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="governorate">{t("settings.governorate")}</Label>
              <GovernorateSelect
                id="governorate"
                value={personalForm.governorate}
                onChange={(value) =>
                  setPersonalForm((p) => ({ ...p, governorate: value }))
                }
              />
            </div>
            <div className="flex justify-end">
              <Button onClick={handleSavePersonal} disabled={savingPersonal}>
                <Save className="h-4 w-4 me-2" />
                {savingPersonal
                  ? tCommon("actions.saving")
                  : tCommon("actions.saveChanges")}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Building2 className="h-5 w-5 text-primary" />
              <CardTitle className="text-lg">
                {t("settings.platformHeading")}
              </CardTitle>
            </div>
            <CardDescription>
              {canCustomizeSubdomain || activeCustomDomain
                ? t("settings.platformDescription")
                : t("settings.subdomain.upgradeDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="platform_name">
                {t("settings.platformName")}
              </Label>
              <Input
                id="platform_name"
                value={platformForm.platform_name}
                onChange={(e) =>
                  setPlatformForm((p) => ({
                    ...p,
                    platform_name: e.target.value,
                  }))
                }
              />
            </div>
            {activeCustomDomain ? (
              <div className="space-y-2">
                <Label htmlFor="domain">{t("settings.domain")}</Label>
                <Input
                  id="domain"
                  dir="ltr"
                  className="text-start"
                  value={activeCustomDomain}
                  disabled
                  readOnly
                />
                <p className="text-sm text-muted-foreground">
                  {t("settings.customDomain.hint")}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="domain">{t("settings.domain")}</Label>
                <div className="flex items-center gap-2" dir="ltr">
                  <Input
                    id="domain"
                    dir="ltr"
                    className="text-start"
                    value={platformForm.domain}
                    disabled={!canCustomizeSubdomain}
                    onChange={(e) =>
                      setPlatformForm((p) => ({
                        ...p,
                        domain: e.target.value
                          .toLowerCase()
                          .replace(/[^a-z0-9-]/g, ""),
                      }))
                    }
                  />
                  <span
                    className="text-sm text-muted-foreground font-medium whitespace-nowrap"
                    dir="ltr"
                  >
                    {t("settings.subdomain.suffix")}
                  </span>
                </div>
                {canCustomizeSubdomain ? (
                  <SubdomainStatusLine status={subdomainStatus} />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t("settings.subdomain.lockedHint")}
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!canCustomizeSubdomain && !activeCustomDomain && (
                <Button variant="outline" asChild>
                  <Link to="/dashboard/subscription">
                    {t("settings.subdomain.upgradeCta")}
                  </Link>
                </Button>
              )}
              <Button
                onClick={handleSavePlatform}
                disabled={savingPlatform || !canSavePlatform}
              >
                <Save className="h-4 w-4 me-2" />
                {savingPlatform
                  ? tCommon("actions.saving")
                  : tCommon("actions.saveChanges")}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Palette className="h-5 w-5 text-primary" />
              <CardTitle className="text-lg">
                {t("settings.branding.heading")}
              </CardTitle>
            </div>
            <CardDescription>
              {canCustomizeBranding
                ? t("settings.branding.description")
                : t("settings.branding.upgradeDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <BrandingFields
              heroPreviewUrl={heroBackgroundUrl}
              iconPreviewUrl={platformIconUrl}
              disabled={!canCustomizeBranding}
              onChange={setBrandingFiles}
            />
            {!canCustomizeBranding && (
              <Button variant="outline" asChild>
                <Link to="/dashboard/subscription">
                  {t("settings.branding.upgradeCta")}
                </Link>
              </Button>
            )}
            {canCustomizeBranding && (
              <div className="flex justify-end">
                <Button onClick={handleSaveBranding} disabled={savingBranding}>
                  <Save className="h-4 w-4 me-2" />
                  {savingBranding
                    ? tCommon("actions.saving")
                    : tCommon("actions.saveChanges")}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Share2 className="h-5 w-5 text-primary" />
              <CardTitle className="text-lg">
                {t("settings.socialMedia.heading")}
              </CardTitle>
            </div>
            <CardDescription>
              {canCustomizeSocial
                ? t("settings.socialMedia.description")
                : t("settings.socialMedia.upgradeDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <SocialMediaFields
              values={socialForm}
              errors={socialErrors}
              disabled={!canCustomizeSocial}
              onChange={handleSocialChange}
            />
            {!canCustomizeSocial && (
              <Button variant="outline" asChild>
                <Link to="/dashboard/subscription">
                  {t("settings.socialMedia.upgradeCta")}
                </Link>
              </Button>
            )}
            {canCustomizeSocial && (
              <div className="flex justify-end">
                <Button onClick={handleSaveSocial} disabled={savingSocial}>
                  <Save className="h-4 w-4 me-2" />
                  {savingSocial
                    ? tCommon("actions.saving")
                    : tCommon("actions.saveChanges")}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Lock className="h-5 w-5 text-primary" />
              <CardTitle className="text-lg">
                {t("settings.passwordHeading")}
              </CardTitle>
            </div>
            <CardDescription>
              {t("settings.passwordDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="new_password">{t("settings.newPassword")}</Label>
              <Input
                id="new_password"
                type="password"
                value={passwordForm.new_password}
                onChange={(e) => {
                  setPasswordErrors([]);
                  setPasswordForm((p) => ({
                    ...p,
                    new_password: e.target.value,
                  }));
                }}
              />
              <PasswordChecklist password={passwordForm.new_password} />
              <PasswordPolicyErrors errors={passwordErrors} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirm_password">
                {t("settings.confirmPassword")}
              </Label>
              <Input
                id="confirm_password"
                type="password"
                value={passwordForm.confirm_password}
                onChange={(e) =>
                  setPasswordForm((p) => ({
                    ...p,
                    confirm_password: e.target.value,
                  }))
                }
              />
            </div>
            <div className="flex justify-end">
              <Button
                onClick={handleChangePassword}
                disabled={savingPassword || !newPasswordValid}
              >
                <Lock className="h-4 w-4 me-2" />
                {savingPassword
                  ? t("settings.updating")
                  : t("settings.changePassword")}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

function SubdomainStatusLine({ status }: { status: string }) {
  const { t } = useTranslation("dashboard");

  if (status === "checking") {
    return (
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        {t("settings.subdomain.checking")}
      </p>
    );
  }
  if (status === "current") {
    return (
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Check className="w-3.5 h-3.5" />
        {t("settings.subdomain.current")}
      </p>
    );
  }
  if (status === "available") {
    return (
      <p className="flex items-center gap-1.5 text-sm text-green-600">
        <Check className="w-3.5 h-3.5" />
        {t("settings.subdomain.available")}
      </p>
    );
  }
  if (status === "taken" || status === "reserved" || status === "invalid") {
    return (
      <p className="text-sm text-destructive">
        {t(`settings.subdomain.${status}`)}
      </p>
    );
  }
  return null;
}

export default DashboardSettings;
