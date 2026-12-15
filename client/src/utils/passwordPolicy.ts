/**
 * Password rules for a password that is being created or changed.
 * Login does not use this — existing weaker passwords must still sign in.
 *
 * Must be kept in sync with server/utils/passwordPolicy.js.
 *
 * - at least 8 characters
 * - at least one ASCII uppercase letter (A-Z)
 * - at least one special character: anything that is not a letter, a digit,
 *   or whitespace. Spaces are allowed and do not count as special.
 * - at most 72 characters (Supabase Auth's limit)
 */

const MIN_LENGTH = 8;
const MAX_LENGTH = 72;

const HAS_UPPERCASE = /[A-Z]/;
// \p{L} is any letter (including Arabic). \p{Nd} is a decimal digit.
// \s is whitespace. A special character is everything outside those three.
const HAS_SPECIAL = /[^\p{L}\p{Nd}\s]/u;

export const PASSWORD_ERROR_CODES = [
  "too_short",
  "no_uppercase",
  "no_special",
  "too_long",
] as const;

export type PasswordErrorCode = (typeof PASSWORD_ERROR_CODES)[number];

const PASSWORD_ERROR_CODE_SET = new Set<string>(PASSWORD_ERROR_CODES);

export function validatePassword(password: unknown): {
  valid: boolean;
  errors: PasswordErrorCode[];
} {
  const value = typeof password === "string" ? password : "";
  const errors: PasswordErrorCode[] = [];

  if (value.length < MIN_LENGTH) errors.push("too_short");
  if (!HAS_UPPERCASE.test(value)) errors.push("no_uppercase");
  if (!HAS_SPECIAL.test(value)) errors.push("no_special");
  if (value.length > MAX_LENGTH) errors.push("too_long");

  return { valid: errors.length === 0, errors };
}

/** The three checklist lines. `minLength` is met at 8 even if the value is also too long. */
export function passwordChecklist(password: unknown): {
  minLength: boolean;
  uppercase: boolean;
  special: boolean;
} {
  const value = typeof password === "string" ? password : "";
  return {
    minLength: value.length >= MIN_LENGTH,
    uppercase: HAS_UPPERCASE.test(value),
    special: HAS_SPECIAL.test(value),
  };
}

export function passwordErrorCodes(errors: unknown): PasswordErrorCode[] {
  if (!Array.isArray(errors)) return [];
  return errors.filter(
    (code): code is PasswordErrorCode =>
      typeof code === "string" && PASSWORD_ERROR_CODE_SET.has(code),
  );
}

/** Joined translated messages for a toast. Null when none of the codes are ours. */
export function formatPasswordErrors(
  translate: (key: string) => string,
  errors: unknown,
): string | null {
  const codes = passwordErrorCodes(errors);
  if (!codes.length) return null;
  return codes.map((code) => translate(`password.errors.${code}`)).join(" ");
}
