import { Router } from "express";
import {
  checkout,
  getCheckoutQuote,
  getCheckoutStatus,
} from "../controllers/paymentController.js";
import { customDomainCheckLimiter } from "../middleware/rateLimiter.js";

const router = Router();

// Public for the draft-signup path (no session yet); existing brokers call
// the same endpoint with a Bearer token — see resolveBrokerIdFromAuth.
router.post("/checkout", checkout);
router.get("/status", getCheckoutStatus);
// Draft-signup order summary. Hits name.com for custom domains, so it shares
// the domain-check limiter.
router.get("/quote", customDomainCheckLimiter, getCheckoutQuote);

export default router;
