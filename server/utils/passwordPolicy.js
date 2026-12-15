/**
 * Password rules for a password that is being created or changed.
 * Login does not use this — existing weaker passwords must still sign in.
 *
 * Must be kept in sync with client/src/utils/passwordPolicy.ts.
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

export const PASSWORD_POLICY_MESSAGE =
  "Password does not meet the requirements";

/**
 * @param {unknown} password
 * @returns {{ valid: boolean, errors: Array<"too_short" | "no_uppercase" | "no_special" | "too_long"> }}
 */
export function validatePassword(password) {
  const value = typeof password === "string" ? password : "";
  /** @type {Array<"too_short" | "no_uppercase" | "no_special" | "too_long">} */
  const errors = [];

  if (value.length < MIN_LENGTH) errors.push("too_short");
  if (!HAS_UPPERCASE.test(value)) errors.push("no_uppercase");
  if (!HAS_SPECIAL.test(value)) errors.push("no_special");
  if (value.length > MAX_LENGTH) errors.push("too_long");

  return { valid: errors.length === 0, errors };
}

/**
 * Throws a 400 the auth controllers already turn into
 * `{ status: "error", error, errors }`.
 *
 * @param {unknown} password
 */
export function assertPasswordPolicy(password) {
  const result = validatePassword(password);
  if (result.valid) return;
  throw Object.assign(new Error(PASSWORD_POLICY_MESSAGE), {
    status: 400,
    errors: result.errors,
  });
}
