import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  passwordChecklist,
  passwordErrorCodes,
  validatePassword,
  type PasswordErrorCode,
} from "@/utils/passwordPolicy";

const RULES = [
  { key: "minLength", labelKey: "password.rules.minLength" },
  { key: "uppercase", labelKey: "password.rules.uppercase" },
  { key: "special", labelKey: "password.rules.special" },
] as const;

/**
 * Live checklist of the three password rules. Each line turns green when met.
 * The 72-character cap is not a checklist line; it shows as an error once exceeded.
 */
export function PasswordChecklist({ password }: { password: string }) {
  const { t } = useTranslation("validation");
  const state = passwordChecklist(password);
  const tooLong = validatePassword(password).errors.includes("too_long");

  return (
    <div className="space-y-1 text-start">
      <ul className="space-y-1" aria-live="polite">
        {RULES.map((rule) => {
          const met = state[rule.key];
          return (
            <li
              key={rule.key}
              className={cn(
                "flex items-center gap-1.5 text-sm",
                met ? "text-green-600" : "text-muted-foreground",
              )}
            >
              <Check
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  met ? "opacity-100" : "opacity-40",
                )}
                aria-hidden
              />
              <span>{t(rule.labelKey)}</span>
            </li>
          );
        })}
      </ul>
      {tooLong && (
        <p className="text-sm text-destructive">{t("password.errors.too_long")}</p>
      )}
    </div>
  );
}

/** Server (or matching client) error codes, one line each, in RTL-safe order. */
export function PasswordPolicyErrors({ errors }: { errors: unknown }) {
  const { t } = useTranslation("validation");
  const codes = passwordErrorCodes(errors);
  if (!codes.length) return null;

  return (
    <ul className="space-y-1 text-start">
      {codes.map((code: PasswordErrorCode) => (
        <li key={code} className="text-sm text-destructive">
          {t(`password.errors.${code}`)}
        </li>
      ))}
    </ul>
  );
}
