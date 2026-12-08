/**
 * The one rounding rule for every price, fee, exchange rate and total:
 * 2 decimal places, half up (none of these are ever negative).
 *
 * Work happens on integer hundredths so binary floating point can't tip a
 * value like 1.005 the wrong way, and sums like 2000 + 581.16 can't come out
 * as 2581.1600000000003 (the gateway amount and payment_sessions.amount must
 * compare equal).
 */

/** @param {number|string} value */
export function toCents(value) {
  return Math.round(Number((Number(value) * 100).toPrecision(15)));
}

/** @param {number|string} value */
export function roundMoney(value) {
  return toCents(value) / 100;
}

/** Sum of rounded amounts. */
export function addMoney(...values) {
  return values.reduce((sum, value) => sum + toCents(value), 0) / 100;
}

/** Rounded amount × rounded rate, rounded once more. */
export function multiplyMoney(amount, rate) {
  return Math.round((toCents(amount) * toCents(rate)) / 100) / 100;
}

/** Whether two amounts are equal after rounding. */
export function sameMoney(a, b) {
  return toCents(a) === toCents(b);
}
