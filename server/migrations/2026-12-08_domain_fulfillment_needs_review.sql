-- Review before applying. Do NOT auto-apply.
--
-- Adds the `needs_review` value to payment_sessions.domain_fulfillment_status
-- (plain text column, no enum, so this is documentation only) and normalizes
-- the one paid session that was wrongly left on `failed`.
--
-- needs_review = the customer paid AND name.com holds the domain, but a later
-- step (account activation) failed. No refund is requested and the domain is
-- never bought again; the admin "Re-check" action resumes it.
--
-- Code reads legacy rows (status completed + fulfillment failed +
-- refund_status none) the same way, so applying part 2 is optional.
-- The live-hold unique index (payment_sessions_live_custom_domain_uniq) keeps
-- treating needs_review as a live hold, which is what we want: we own the name.

-- ---------- 1. Column documentation ----------
COMMENT ON COLUMN payment_sessions.domain_fulfillment_status IS
  'Post-payment domain pipeline on the session: none | pending | registering | registered | needs_review | failed. needs_review = paid + domain owned at name.com, later step failed; admin re-check resumes it (no refund, no re-purchase). failed = registration failed before purchase (refund flow).';

-- ---------- 2. Data fix: ahmed-kazlak.online (session 3a6da2c8-…) ----------
-- Paid 2026-12-08 03:49 UTC, domain bought at name.com, broker account
-- creation rolled back, row left on failed with refund_status none.
-- Preview:
SELECT id, status, domain_fulfillment_status, refund_status, broker_id,
       requested_custom_domain, refund_reason
FROM payment_sessions
WHERE id = '3a6da2c8-b88a-4604-a88c-51a1abc4fcf5';

-- Apply (expects exactly 1 row updated):
UPDATE payment_sessions
SET domain_fulfillment_status = 'needs_review',
    updated_at = now()
WHERE id = '3a6da2c8-b88a-4604-a88c-51a1abc4fcf5'
  AND status = 'completed'
  AND domain_fulfillment_status = 'failed'
  AND refund_status = 'none'
  AND broker_id IS NULL;
