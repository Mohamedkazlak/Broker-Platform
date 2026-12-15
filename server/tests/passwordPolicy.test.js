/**
 * Password policy for new and changed passwords.
 * Run with:  node --test server/tests/passwordPolicy.test.js
 *
 * Pure function only — no database and no Supabase calls.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { validatePassword } from "../utils/passwordPolicy.js";

test("valid password", () => {
  assert.deepEqual(validatePassword("Abcdefg!"), {
    valid: true,
    errors: [],
  });
  // Spaces are allowed when a real special character is also present.
  assert.deepEqual(validatePassword("Abc def!"), {
    valid: true,
    errors: [],
  });
});

test("too short", () => {
  assert.deepEqual(validatePassword("Ab!"), {
    valid: false,
    errors: ["too_short"],
  });
});

test("no uppercase", () => {
  assert.deepEqual(validatePassword("abcdefg!"), {
    valid: false,
    errors: ["no_uppercase"],
  });
});

test("no special character", () => {
  assert.deepEqual(validatePassword("Abcdefgh"), {
    valid: false,
    errors: ["no_special"],
  });
});

test("too long", () => {
  const atCap = `A${"a".repeat(70)}!`;
  assert.equal(atCap.length, 72);
  assert.deepEqual(validatePassword(atCap), { valid: true, errors: [] });

  const over = `${atCap}b`;
  assert.equal(over.length, 73);
  assert.deepEqual(validatePassword(over), {
    valid: false,
    errors: ["too_long"],
  });
});

test("spaces only as the special character", () => {
  assert.deepEqual(validatePassword("Abcdefg "), {
    valid: false,
    errors: ["no_special"],
  });
});

test("arabic letters are not A-Z and are not special characters", () => {
  const password = "كلمةسرطويلة";
  assert.ok(password.length >= 8);
  assert.equal(/[A-Z]/.test(password), false);
  assert.deepEqual(validatePassword(password), {
    valid: false,
    errors: ["no_uppercase", "no_special"],
  });
});
