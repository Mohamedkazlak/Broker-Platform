import { Router } from "express";
import {
  changePassword,
  checkEmail,
  completeRegistration,
  login,
  resetPassword,
} from "../controllers/authController.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

router.get("/check-email", checkEmail);
router.post("/complete-registration", completeRegistration);
router.post("/change-password", requireAuth, changePassword);
router.post("/reset-password", requireAuth, resetPassword);
router.post("/login", login);

export default router;
