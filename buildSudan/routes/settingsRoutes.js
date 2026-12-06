import { Router } from "express";
import {
  adminLogin,
  engineerLogin,
  loginClientUser,
  registerClientUser,
  resendClientVerification,
  updateClientProfile,
  updateEngineerPassword,
  verifyClientEmail,
} from "../controllers/settingsController.js";
import { requireEngineerAuth } from "../middleware/engineerAuth.js";
import { requireClientAuth } from "../middleware/clientAuth.js";
import { requireLegacyClientAccess } from "../middleware/legacyClientAccess.js";

const router = Router();

router.post("/public/register", registerClientUser);
router.post("/public/login", loginClientUser);
router.post("/public/verify-email", verifyClientEmail);
router.post("/public/resend-verification", resendClientVerification);
router.post("/public/engineer/login", engineerLogin);
router.put("/public/profile", requireLegacyClientAccess, updateClientProfile);
router.put("/client/profile", requireClientAuth, (req, res, next) => {
  req.body = { ...req.body, username: req.buildSudanClient.username };
  return updateClientProfile(req, res, next);
});
router.put("/engineer/password", requireEngineerAuth, updateEngineerPassword);
router.post("/admin/login", adminLogin);

export default router;
