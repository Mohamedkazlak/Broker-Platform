-- Review before applying. Do NOT auto-apply.
--
-- Custom-domain pricing with a service fee:
--   client EGP = (name.com wholesale USD + service fee USD) × USD→EGP rate
-- Both inputs are locked on the payment session when checkout is created, so
-- the EGP charged can always be reproduced from the row.
--
-- Must be applied BEFORE deploying the code that writes these columns
-- (server/models/paymentModel.js inserts and selects them).
--
-- Existing rows keep NULL: they were priced before the fee existed, with no
-- stored rate.

ALTER TABLE payment_sessions
  ADD COLUMN IF NOT EXISTS domain_service_fee_usd numeric,
  ADD COLUMN IF NOT EXISTS domain_usd_egp_rate numeric;

COMMENT ON COLUMN payment_sessions.domain_quoted_price_usd IS
  'name.com wholesale USD locked at checkout and sent to name.com as the purchasePrice ceiling. Never includes our service fee.';
COMMENT ON COLUMN payment_sessions.domain_quoted_price_egp IS
  'Final EGP charged for the domain on this session (one-time): (domain_quoted_price_usd + domain_service_fee_usd) × domain_usd_egp_rate, rounded to 2 dp.';
COMMENT ON COLUMN payment_sessions.domain_service_fee_usd IS
  'Service fee (USD) added to the wholesale price at checkout (CUSTOM_DOMAIN_SERVICE_FEE_USD at the time).';
COMMENT ON COLUMN payment_sessions.domain_usd_egp_rate IS
  'USD→EGP rate (rounded to 2 dp) locked at checkout and used to compute domain_quoted_price_egp.';
